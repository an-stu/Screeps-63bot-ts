/**
 * 市场价格与商品利润计算（原 modules/strategy_marketPrice.js，global.StrategyMarketPrice）。
 *
 * 对外三件事：
 *  · `getSellPrice()`：各商品的建议售价（含库存压力折扣与利润线修正）；
 *  · `getResTypeHistory(resType)` / `getRecentDailyHigh()`：14 天成交量加权均价、日高近似；
 *  · `calculateAllCommoditiesProfit()`：全商品成本/市价/利润率分析与可视化。
 * 所有价格都带 TTL 缓存，避免每 tick 拉 history 与重算合成链。
 */

/** 压缩商品（bar）——压缩过的不再展开为原矿。 */
const COMPRESSION_SET = new Set<string>([RESOURCE_UTRIUM_BAR, RESOURCE_LEMERGIUM_BAR, RESOURCE_KEANIUM_BAR,
    RESOURCE_ZYNTHIUM_BAR, RESOURCE_GHODIUM_MELT, RESOURCE_OXIDANT, RESOURCE_REDUCTANT, RESOURCE_PURIFIER, RESOURCE_BATTERY]);
/** 基础资源（不再展开合成链的叶子）。 */
const BASE_RESTYPE = new Set<string>([RESOURCE_ENERGY, "U", "L", "K", "Z", "X", "O", "H", "ops"]);
/** 四条基础商品线（蓝/黄/粉/绿），用于按利润线均匀定价。 */
const BLUE: string[] = [RESOURCE_DEVICE, RESOURCE_CIRCUIT, RESOURCE_MICROCHIP, RESOURCE_TRANSISTOR, RESOURCE_SWITCH, RESOURCE_WIRE];
const YELLOW: string[] = [RESOURCE_MACHINE, RESOURCE_HYDRAULICS, RESOURCE_FRAME, RESOURCE_FIXTURES, RESOURCE_TUBE, RESOURCE_ALLOY];
const PINK: string[] = [RESOURCE_ESSENCE, RESOURCE_EMANATION, RESOURCE_SPIRIT, RESOURCE_EXTRACT, RESOURCE_CONCENTRATE, RESOURCE_CONDENSATE];
const GREEN: string[] = [RESOURCE_ORGANISM, RESOURCE_ORGANOID, RESOURCE_MUSCLE, RESOURCE_TISSUE, RESOURCE_PHLEGM, RESOURCE_CELL];
/** 0 级 / 1 级矿（deposit 系列）。 */
const BASE_DEPOSITS = [RESOURCE_SILICON, RESOURCE_BIOMASS, RESOURCE_METAL, RESOURCE_MIST];
const L1_DEPOSITS = [RESOURCE_WIRE, RESOURCE_ALLOY, RESOURCE_CONDENSATE, RESOURCE_CELL];
/** 商品 → 对应的 0 级矿。 */
const DEPO_MAP: { [res: string]: string } = (function buildDepoMap(): { [res: string]: string } {
    const mp: { [res: string]: string } = {};
    BLUE.forEach((e: string) => mp[e] = RESOURCE_SILICON);
    YELLOW.forEach((e: string) => mp[e] = RESOURCE_METAL);
    PINK.forEach((e: string) => mp[e] = RESOURCE_MIST);
    GREEN.forEach((e: string) => mp[e] = RESOURCE_BIOMASS);
    return mp;
}());

/** 贱卖比例（库存超目标时按此打折）。 */
const PRICE_TOLERANCE = 0.1;
/** 开始打折的目标库存量。 */
const TARGET_STORE_CNT = 100000;
const DEPO_SET = new Set<string>(BLUE.concat(YELLOW, PINK, GREEN));
/** 挖矿成本相对能量价的倍数（市场买价虚高，不复用市场价）。 */
const DEFAULT_DEPO_MUL = 3;
/** 兜底价格：市场算不出来时按此价格（低于它按它算）。 */
const DEFAULT_PRICE: { [res: string]: number } = (function buildDefaultPrice(): { [res: string]: number } {
    if (Game.shard.name === "shard3") {
        return { energy: 0.5, U: 1.5, L: 0.5, K: 0.7, Z: 0.3, X: 4, O: 0.5, H: 1.1, ops: 1 };
    }
    if (Game.shard.name === "Screeps.Cc") {
        return { energy: 1, U: 0.3, L: 0.3, K: 0.3, Z: 0.3, X: 0.95, O: 0.1, H: 0.1, ops: 1 };
    }
    return { energy: 1.5, U: 1.8, L: 1, K: 1, Z: 1, X: 8, O: 1.8, H: 1, ops: 1 };
}());

/** 价格整体刷新间隔（tick，约 1.5 小时）。 */
const MAX_DELAY = 86400 / 16;
const HISTORY_CACHE_TTL = Game.shard?.name === "shard3" ? 5000 : 1000;
const MARKET_PRICE_MAP_TTL = Game.shard?.name === "shard3" ? 5000 : 1000;
const COMMODITY_ANALYSIS_TTL = 5000;

const historyCache: { [key: string]: { time: number; data: any[] } } = {};
let marketPriceMapCache: any = { time: -1e9, prices: {} };
let commodityAnalysisCache: any = { time: -1e9, result: null };

/**
 * 最近 days 天的「日高」参考价。
 *
 * Game.market.getHistory 只提供 avgPrice / stddevPrice，没有真正的 high；
 * 这里用 avgPrice + stddevPrice 近似日高，取最近 days 天的最大值。
 * 没有历史返回 0，调用方应回退到均价。
 */
function recentDailyHighFromHistory(history: any[], days = 1): number {
    if (!history || !history.length) return 0;
    const n = Math.max(1, Math.floor(days) || 1);
    const recent = history.slice(-n);
    let high = 0;
    for (const entry of recent) {
        const price = (entry.avgPrice || 0) + (entry.stddevPrice || 0);
        if (price > high) high = price;
    }
    return high;
}

const pro: any = {
    _lastTick: -1e9,
    _depoResPrice: {},      // 商品成交价
    _depoResPriceStddev: {}, // 商品成交价方差
    _depoMinSellPrice: {},
    _depoNeedPerCommodity: {}, // 每单位商品需要多少基础商品
    _depoCostPerCommodity: {}, // 每单位基础商品的额外成本
    _depoSellPrice: {},        // 最终售价
    _depoMaxProfit: {},        // 基础矿的最大利润（可用于倒买倒卖）

    getSellPrice(): any {
        pro.updatePrice();
        return pro._depoSellPrice;
    },

    /** 自动收矿出价：0 级按最大利润一半，1 级按对应矿利润的 2.5 倍。 */
    getAutoBuyDepoPrice(): any {
        pro.updatePrice();
        const priceMap: any = {};
        [RESOURCE_BIOMASS, RESOURCE_SILICON, RESOURCE_METAL, RESOURCE_MIST].forEach((e: string) => {
            priceMap[e] = pro._depoMaxProfit[e] / 2;
        });
        [RESOURCE_WIRE, RESOURCE_ALLOY, RESOURCE_CONDENSATE, RESOURCE_CELL].forEach((e: string) => {
            priceMap[e] = pro._depoMaxProfit[DEPO_MAP[e]] * 2.5;
        });
        return priceMap;
    },

    updatePrice(): void {
        if (pro._lastTick >= Game.time) return;
        pro.updateDepoPrice();
        pro.updateDepoHistroyPrice();
        pro.updateSellPrice();
        pro._lastTick = Game.time + MAX_DELAY;
    },

    /** 重算各商品建议售价（含库存压力折扣，只卖有赚的）。 */
    updateSellPrice(show = false): void {
        const profitMap: any = {};
        pro._depoSellPrice = {};
        if (show) Logger.log("Price", "基础价格:", "商品", "均价", "最低售价", "利润", "售价比");

        const myRooms = _.values(Game.rooms).filter((e: any) => e.my) as any[];
        // 本账号各 1 级矿库存 / 目标库存，作为降价压力（0 级矿按四条线映射）
        const depoRatioMap: any = L1_DEPOSITS.map((e: string) =>
            [DEPO_MAP[e], myRooms.map((room: any) => StationCarry.roomMassStoreCnt(room, e)).sum() / TARGET_STORE_CNT]).toMap();

        const energyPrice = pro.getResTypeHistory(RESOURCE_ENERGY);
        const defaultDepoPrice = DEFAULT_DEPO_MUL * energyPrice;
        for (const k in DEPO_MAP) {
            const storeRatio = Math.min(Math.sqrt(depoRatioMap[DEPO_MAP[k]]), 1.414) - 1;
            const minSellPrice = pro._depoResPrice[k] * (1 - PRICE_TOLERANCE * storeRatio);
            const profit = minSellPrice / pro._depoNeedPerCommodity[k] - pro._depoCostPerCommodity[k];
            if (show) Logger.log("Price", k, pro._depoResPrice[k], minSellPrice, profit, 1 - PRICE_TOLERANCE * storeRatio);
            profitMap[k] = profit;
            pro._depoMinSellPrice[k] = minSellPrice;
            if (profit > defaultDepoPrice * 1.5) pro._depoSellPrice[k] = minSellPrice; // 必须有的赚才卖
        }

        if (show) Logger.log("Price", "修正价格:", "商品", "售价", "均价差距比", "利润");
        // 同一矿线下按最高利润统一定价，避免低利润商品被高价挂死
        [BLUE, YELLOW, PINK, GREEN].forEach((series: string[]) => {
            let maxProfit = 0;
            series.forEach((e: string) => { if (maxProfit < profitMap[e]) maxProfit = profitMap[e]; });
            pro._depoMaxProfit[DEPO_MAP[series[0]]] = maxProfit;
            series.forEach((e: string) => {
                if (maxProfit > profitMap[e]) {
                    pro._depoSellPrice[e] = (maxProfit + pro._depoCostPerCommodity[e]) * pro._depoNeedPerCommodity[e];
                    if (show) Logger.log("Price", e, pro._depoSellPrice[e], pro._depoSellPrice[e] / (pro._depoResPrice[e] || 1), maxProfit);
                } else {
                    if (show) Logger.log("Price", e, pro._depoSellPrice[e], pro._depoSellPrice[e] / (pro._depoResPrice[e] || 1), maxProfit);
                }
            });
        });
    },

    /** 市场历史（带缓存；不传资源表示全部）。 */
    getHistory(resType?: string): any[] {
        const key = resType || "*";
        const cached = historyCache[key];
        if (cached && Game.time - cached.time < HISTORY_CACHE_TTL) return cached.data;
        // 私服/无成交的市场返回 {}（官方服返回数组）⇒ 统一成数组，调用方一律 forEach
        let data: any = Game.market.getHistory(resType as any);
        if (data && !Array.isArray(data)) data = Object.values(data);
        if (!Array.isArray(data)) data = [];
        historyCache[key] = { time: Game.time, data };
        return data;
    },

    /** 用 14 天历史估算 1 级商品的成交均价与方差（过滤剧烈波动日）。 */
    updateDepoHistroyPrice(): void {
        const historyOrders = pro.getHistory();
        const amount: any = {};
        const priceSum: any = {};
        const stddevDays: any = {};
        const stddev: any = {};
        historyOrders.forEach((e: any) => {
            if (!DEPO_SET.has(e.resourceType)) return;
            if (e.stddevPrice > e.avgPrice * 0.4) return;
            priceSum[e.resourceType] = (priceSum[e.resourceType] || 0) + e.avgPrice * e.volume;
            amount[e.resourceType] = (amount[e.resourceType] || 0) + e.volume;
            stddevDays[e.resourceType] = (stddevDays[e.resourceType] || 0) + 1;
            stddev[e.resourceType] = (stddev[e.resourceType] || 0) + e.stddevPrice;
        });

        const depoResPrice: any = {};
        const depoResPriceStddev: any = {};
        for (const resType in priceSum) {
            depoResPrice[resType] = priceSum[resType] / amount[resType];
            depoResPriceStddev[resType] = stddev[resType] / stddevDays[resType];
        }
        pro._depoResPrice = depoResPrice;
        pro._depoResPriceStddev = depoResPriceStddev;
    },

    /** 全资源成交量加权均价（过滤 stddev 过大的日子；能量例外）。 */
    getMarketPriceMap(force = false): any {
        if (!force && Game.time - marketPriceMapCache.time < MARKET_PRICE_MAP_TTL) return marketPriceMapCache.prices;
        const totals: any = {};
        const volumes: any = {};
        pro.getHistory().forEach((entry: any) => {
            if (!entry.resourceType || !entry.avgPrice || entry.avgPrice <= 0) return;
            if (entry.stddevPrice > entry.avgPrice && entry.stddevPrice >= 1
                && entry.resourceType !== RESOURCE_ENERGY) return;
            const volume = Math.max(1, entry.volume || 0);
            totals[entry.resourceType] = (totals[entry.resourceType] || 0) + entry.avgPrice * volume;
            volumes[entry.resourceType] = (volumes[entry.resourceType] || 0) + volume;
        });
        const prices: any = {};
        for (const resourceType in totals) prices[resourceType] = totals[resourceType] / volumes[resourceType];
        marketPriceMapCache = { time: Game.time, prices };
        return prices;
    },

    /** 基础资源价格（市场价与兜底价取大）。 */
    getBaseResTypeHistory(): any {
        const marketPrices = pro.getMarketPriceMap();
        const out: any = {};
        for (const resType of BASE_RESTYPE) {
            out[resType] = Math.max(marketPrices[resType] || 0, DEFAULT_PRICE[resType] || 0);
        }
        return out;
    },

    /** 单资源平均价（无历史时退兜底价）。 */
    getResTypeHistory(resType: string): number {
        return pro.getMarketPriceMap()[resType] || DEFAULT_PRICE[resType] || 0;
    },

    /** 最近 days 天的日高近似（avg + stddev 的最大值）。 */
    getRecentDailyHigh(resType: string, days = 1): number {
        return recentDailyHighFromHistory(pro.getHistory(resType) || [], days);
    },

    /** 计算商品合成链的基础资源成本（每单位商品需要多少基础矿、多少钱）。 */
    updateDepoPrice(): void {
        const price = pro.getBaseResTypeHistory();
        const energyPrice = pro.getResTypeHistory(RESOURCE_ENERGY);
        const defaultDepoPrice = DEFAULT_DEPO_MUL * energyPrice;
        const getPrice = function (resType: string): number {
            const data = price[resType];
            // G 由 UL + ZK 合成（U+L+K+Z），原写法误写成 L+U+O+K
            if (resType === "G") return getPrice("U") + getPrice("L") + getPrice("K") + getPrice("Z");
            if (BASE_DEPOSITS.includes(resType as any)) return defaultDepoPrice;
            return data;
        };
        const getAllPrice = function (resMap: any): number {
            return _.sum(_.keys(resMap).map((e: string) => getPrice(e) * resMap[e]));
        };
        const getResCnt = function (resType: string, cnt: number, resMap: any): any {
            const amount = (COMMODITIES as any)[resType].amount;
            for (const base in (COMMODITIES as any)[resType].components) {
                const t = (COMMODITIES as any)[resType].components[base] * cnt / amount;
                if ((COMMODITIES as any)[base] && !COMPRESSION_SET.has(resType)) {
                    getResCnt(base, t, resMap);
                } else {
                    resMap[base] = (resMap[base] || 0) + t;
                }
            }
            // 有等级的商品每个 OPF 窗口（1000 tick）还要烧 100 ops；
            // 用 floor（保守估产）与 calculateAllCommoditiesProfit / chainCost 口径保持一致。
            if ((COMMODITIES as any)[resType].level) {
                const batch = Math.max(1, Math.floor(1000 / (COMMODITIES as any)[resType].cooldown));
                resMap.ops = (resMap.ops || 0) + (100 / batch) / amount;
            }
            return resMap;
        };
        pro._depoNeedPerCommodity = {};
        pro._depoCostPerCommodity = {};
        [BLUE, YELLOW, PINK, GREEN].forEach((series: string[]) => {
            series.forEach((sellDepo: string) => {
                const mp: any = {}; // 单个资源需要多少
                const basePrice = getAllPrice(getResCnt(sellDepo, 1, mp)); // 基础价格
                const depo = _.keys(mp).filter((e: string) => BASE_DEPOSITS.includes(e as any)).head();
                pro._depoNeedPerCommodity[sellDepo] = mp[depo];
                pro._depoCostPerCommodity[sellDepo] = basePrice / mp[depo];
            });
        });
    },
};

/**
 * 计算所有商品的价格与利润（含成本展开、利润率、建议价），带缓存。
 * @param _showDetail 保留参数（历史接口）
 * @param outputToConsole 是否把分析表打到 console
 */
pro.calculateAllCommoditiesProfit = function (_showDetail = false, outputToConsole = false, force = false): any {
    if (!force && commodityAnalysisCache.result && Game.time - commodityAnalysisCache.time < COMMODITY_ANALYSIS_TTL) {
        if (outputToConsole) printCommodityAnalysis(commodityAnalysisCache.result.html);
        return commodityAnalysisCache.result;
    }
    const marketPrices = pro.getMarketPriceMap(force);
    const basePrices = pro.getBaseResTypeHistory();
    const energyPrice = basePrices[RESOURCE_ENERGY] || marketPrices[RESOURCE_ENERGY] || 0;
    const depositFallback = DEFAULT_DEPO_MUL * energyPrice;
    const minimumMargin = Math.max(0, Number((Memory.marketSettings && Memory.marketSettings.commodityMinMargin) || 15)) / 100;
    const allCommodities: any = {};

    const add = (map: any, key: string, amount: number): number => (map[key] = (map[key] || 0) + amount);
    // 递归展开合成链：叶子记进 components，中间产物记进 steps（反应次数）
    const expand = function (resourceType: string, amount: number, components: any, steps: any,
        visited: Set<string>, depth: number): number {
        if (visited.has(resourceType)) return depth;
        const commodity = (COMMODITIES as any)[resourceType];
        if (resourceType === RESOURCE_GHODIUM || BASE_RESTYPE.has(resourceType)
            || BASE_DEPOSITS.includes(resourceType as any) || !commodity) {
            add(components, resourceType, amount);
            return depth;
        }
        const nextVisited = new Set<string>(visited);
        nextVisited.add(resourceType);
        const cycles = amount / (commodity.amount || 1);
        add(steps, resourceType, cycles);
        let maxDepth = depth;
        for (const component in commodity.components) {
            maxDepth = Math.max(maxDepth, expand(component, commodity.components[component] * cycles,
                components, steps, nextVisited, depth + 1));
        }
        // 有等级的商品按冷却折算 ops 消耗
        if (commodity.level > 0 && commodity.cooldown) {
            const cyclesPerPower = Math.max(1, Math.floor(1000 / commodity.cooldown));
            add(components, RESOURCE_OPS, cycles * 100 / cyclesPerPower);
        }
        return maxDepth;
    };
    const componentPrice = function (resourceType: string): number {
        if (resourceType === RESOURCE_GHODIUM) {
            // G 是反应原料，不是 melt 的反向工厂配方。
            const reagents = ["U", "L", "K", "Z"].map((k: string) => basePrices[k]);
            return Math.max(marketPrices[resourceType] || 0,
                reagents.every((v: number) => v > 0) ? reagents.reduce((a: number, b: number) => a + b, 0) : 0);
        }
        if (BASE_DEPOSITS.includes(resourceType as any)) return marketPrices[resourceType] || depositFallback;
        return basePrices[resourceType] || marketPrices[resourceType] || 0;
    };

    for (const resourceType of BLUE.concat(YELLOW, PINK, GREEN)) {
        const commodity = (COMMODITIES as any)[resourceType];
        if (!commodity) continue;
        const components: any = {};
        const steps: any = {};
        const reactionDepth = expand(resourceType, 1, components, steps, new Set<string>(), 0);
        let totalCost = 0;
        const componentDetails: any = {};
        for (const component in components) {
            const price = componentPrice(component);
            const cost = components[component] * price;
            totalCost += cost;
            componentDetails[component] = { amount: components[component], price, cost };
        }
        const marketPrice = marketPrices[resourceType] || 0;
        const profit = marketPrice - totalCost;
        const profitMargin = totalCost > 0 ? profit / totalCost * 100 : 0;
        const minimumSellPrice = totalCost * (1 + minimumMargin);
        allCommodities[resourceType] = {
            level: commodity.level || 0, totalCost, marketPrice, profit, profitMargin,
            minimumSellPrice,
            suggestedPrice: Math.max(marketPrice, minimumSellPrice),
            components, componentDetails, steps, reactionDepth,
        };
    }
    const sortedCommodities = Object.entries(allCommodities)
        .sort((a: any, b: any) => a[1].level - b[1].level || b[1].profitMargin - a[1].profitMargin);
    const htmlOutput = generateCompactCommoditiesHTML(sortedCommodities, energyPrice);
    const result = { commodities: allCommodities, html: htmlOutput, updatedAt: Game.time, minimumMargin: minimumMargin * 100 };
    commodityAnalysisCache = { time: Game.time, result };
    // 把利润率达标的商品写进 Memory，供市场策略直接读
    Memory.marketCommodityAnalysis = {
        tick: Game.time, minimumMargin: minimumMargin * 100,
        top: sortedCommodities.filter((entry: any) => entry[1].level > 0 && entry[1].profitMargin >= minimumMargin * 100)
            .sort((a: any, b: any) => b[1].profitMargin - a[1].profitMargin).slice(0, 12)
            .map((entry: any) => ({
                resourceType: entry[0], level: entry[1].level, cost: entry[1].totalCost,
                market: entry[1].marketPrice, margin: entry[1].profitMargin,
            })),
    };
    if (outputToConsole) printCommodityAnalysis(htmlOutput);
    return result;
};

/** 输出分析表：优先 console.logUnsafe（HTML），退回纯文本日志。 */
function printCommodityAnalysis(html: string): void {
    const consoleAny: any = console;
    if (typeof consoleAny.logUnsafe == "function") consoleAny.logUnsafe(html);
    else Logger.log("Price", html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " "));
}

/** 生成紧凑的商品利润分析表格（按「有利润/持平/亏损」分组）。 */
function generateCompactCommoditiesHTML(sortedCommodities: any[], energyPrice: number): string {
    const profitable: any[] = [];
    const neutral: any[] = [];
    const unprofitable: any[] = [];
    sortedCommodities.forEach(([resType, data]: any) => {
        if (data.profit > 0) profitable.push({ resType, data });
        else if (data.profit === 0) neutral.push({ resType, data });
        else unprofitable.push({ resType, data });
    });
    const totalProfit = profitable.reduce((sum: number, item: any) => sum + item.data.profit, 0);

    let html = '<div style="font-family:Consolas,Monaco,\'Courier New\',monospace;background:#1a1a1a;color:#e0e0e0;padding:2px;border-radius:2px;font-size:11px;line-height:1.1;">';
    html += '<div style="display:flex;justify-content:space-between;margin-bottom:2px;padding-bottom:1px;border-bottom:1px solid #333;">';
    html += '<span style="color:#4FC3F7;font-weight:bold;">📊 商品利润分析</span>';
    html += '<span style="color:#BBB;">能量:' + energyPrice.toFixed(2) + '|总计:' + sortedCommodities.length + '</span>';
    html += "</div>";
    html += generateSingleLineTable(profitable, "profit", "✓", "有利润");
    html += generateSingleLineTable(neutral, "neutral", "○", "持平");
    html += generateSingleLineTable(unprofitable, "loss", "✗", "亏损");
    html += '<div style="margin-top:3px;padding:2px;background:#252525;border-radius:1px;font-size:10px;display:flex;justify-content:space-between;">';
    html += "<span>盈利:" + profitable.length + "种</span>";
    html += '<span style="color:#4CAF50">总利润:' + totalProfit.toFixed(2) + "</span>";
    html += "<span>持平:" + neutral.length + "种</span>";
    html += '<span style="color:#F44336">亏损:' + unprofitable.length + "种</span>";
    html += "</div>";
    html += "</div>";
    return html;
}

/** 单行表格：每个商品一行（等级/名称/成本/市价/利润/利润率/建议价）。 */
function generateSingleLineTable(items: any[], status: string, statusIcon: string, statusText: string): string {
    if (items.length === 0) return "";
    const statusColor = status === "profit" ? "#4CAF50" : status === "neutral" ? "#FFC107" : "#F44336";
    const bgColor = status === "profit" ? "rgba(76, 175, 80, 0.05)"
        : status === "neutral" ? "rgba(255, 193, 7, 0.05)" : "rgba(244, 67, 54, 0.05)";
    let html = '<div style="margin:1px 0 2px 0;">';
    html += '<div style="color:' + statusColor + ";font-size:10px;margin-bottom:1px;padding-left:2px;\">"
        + statusIcon + " " + statusText + " (" + items.length + "种)</div>";
    html += '<div style="display:flex;align-items:center;background:#333;margin:1px 0;padding:2px 4px;border-radius:1px;font-size:10px;color:#AAA;border-bottom:1px solid #444;">';
    html += '<div style="width:15px;text-align:center;">Lv</div>';
    html += '<div style="width:85px;">商品</div>';
    html += '<div style="width:50px;text-align:right;">成本</div>';
    html += '<div style="width:50px;text-align:right;">市价</div>';
    html += '<div style="width:50px;text-align:right;">利润</div>';
    html += '<div style="width:55px;text-align:right;">利润率</div>';
    html += '<div style="width:50px;text-align:right;">建议价</div>';
    html += '<div style="width:15px;text-align:center;">状态</div>';
    html += "</div>";
    items.forEach((item: any) => {
        const resColor = (global as any).RES_COLOR_MAP?.[item.resType] || "#9E9E9E";
        const profitColor = item.data.profit >= 0 ? "#4CAF50" : "#F44336";
        const marginColor = item.data.profitMargin >= 0 ? "#4CAF50" : "#F44336";
        const priceColor = item.data.marketPrice > item.data.totalCost ? "#4CAF50" : "#F44336";
        html += '<div style="display:flex;align-items:center;background:' + bgColor
            + ";margin:1px 0;padding:2px 4px;border-radius:1px;border-left:2px solid " + resColor + ';">';
        html += '<div style="width:15px;text-align:center;font-size:9px;color:#888;">' + (item.data.level || 0) + "</div>";
        html += '<div style="width:85px;color:' + resColor
            + ';font-weight:bold;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + item.resType + "</div>";
        html += '<div style="width:50px;text-align:right;font-size:10px;">' + item.data.totalCost.toFixed(1) + "</div>";
        html += '<div style="width:50px;text-align:right;font-size:10px;color:' + priceColor + '">' + item.data.marketPrice.toFixed(1) + "</div>";
        html += '<div style="width:50px;text-align:right;font-size:10px;color:' + profitColor + '">' + item.data.profit.toFixed(1) + "</div>";
        html += '<div style="width:55px;text-align:right;font-size:10px;color:' + marginColor + '">' + item.data.profitMargin.toFixed(1) + "%</div>";
        html += '<div style="width:50px;text-align:right;font-size:10px;color:#BBB">' + item.data.suggestedPrice.toFixed(1) + "</div>";
        html += '<div style="width:15px;text-align:center;color:' + statusColor + ';font-size:10px;">' + statusIcon + "</div>";
        html += "</div>";
    });
    html += "</div>";
    return html;
}

/** 取单个商品的利润分析。 */
pro.getCommodityAnalysis = function (resourceType: string, force = false): any {
    return pro.calculateAllCommoditiesProfit(false, false, force).commodities[resourceType];
};
/** 打印完整利润分析表。 */
pro.showProfitAnalysis = function (force = false): any {
    const result = pro.calculateAllCommoditiesProfit(true, true, force);
    return result;
};

global.StrategyMarketPrice = pro;

export { pro as strategyMarketPrice };
