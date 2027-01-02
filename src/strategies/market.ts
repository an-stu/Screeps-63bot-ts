/**
 * 市场买卖策略（原 modules/strategy_market.js，global.StrategyMarket）。
 *
 * 两条节奏：
 *  · `exec(room)` 慢通道：卖商品/能量/矿物、按需买入，用 marketSlowPass 按房间错峰；
 *  · `autoBuy()`：每 100 tick（main.js shouldRun(100,19)）收敛买单 + 买能量/矿物/原料。
 *
 * 阈值旋钮全在 `Memory.marketSettings`（slowPassTicks / mineralKeep / dealPremium /
 * baseDepositKeep / scanMarginPct / commodityBuyCap / chainCpuPremium ...），改完即时生效。
 * 两条硬教训：同房同资源只许一张买单（重复单各自冻结信用点、白付 5% 创建费）；
 * 低能量时不要反复 cancel + create（撤销不退创建费）。
 */

/** 房间该资源存量少于该值 → 为该房挂买单（房间级目标量）。 */
const RES_BUY_AMOUNT_ROOM: { [res: string]: number } = {};
/** 房间级买单价格上限（含交易成本后的到手单价，超过就等）。 */
const RES_BUY_MAX_PRICE_ROOM: { [res: string]: number } = {};
/** 全局该资源存量少于该值才买入，避免与 autoSellMineral 自买自卖。 */
const RES_BUY_MIN_HOLD_ROOM: { [res: string]: number } = {};

/** 买入配置（三个表必须两两对应）。 */
(function initResBuySettings(): void {
    // deposit 0/1 级品：能捡便宜就捡（价上限 0.01），全局 30 万以上不买
    for (const e of [RESOURCE_BIOMASS, RESOURCE_SILICON, RESOURCE_METAL, RESOURCE_MIST,
        RESOURCE_WIRE, RESOURCE_ALLOY, RESOURCE_CONDENSATE, RESOURCE_CELL]) {
        RES_BUY_MAX_PRICE_ROOM[e] = 0.01;
        RES_BUY_MIN_HOLD_ROOM[e] = 300000; // 0.3m
        RES_BUY_AMOUNT_ROOM[e] = 100000;
    }
    // 化合物：lab 反应原料，每房 1.2 万、价 3（X 单独提到 6）
    ["O", "L", "H", "X", "K", "Z", "U"].forEach((e: string) => {
        RES_BUY_AMOUNT_ROOM[e] = 12000;
        RES_BUY_MAX_PRICE_ROOM[e] = 3;
        RES_BUY_MIN_HOLD_ROOM[e] = 100000; // 0.1m
    });
    RES_BUY_MAX_PRICE_ROOM.X = 6;
    // OPs 由 autoBuyRoomOps 按房间缺口单独采购（旧价上限 1 永远买不到）。
}());

/** 房间 ops 缺口补齐：目标存量与可接受单价（Memory.marketSettings 可覆盖）。 */
const OPS_BUY_TARGET_DEFAULT = 3000;
// 默认单价上限（含运费折算）：ops 均价约 265~365，旧默认 1000 会直接吃 522~664 的高价卖单。
const OPS_BUY_MAX_PRICE_DEFAULT = 350;
function opsBuyTarget(): number {
    const v = Number(Memory.marketSettings && Memory.marketSettings.opsBuyTarget);
    return v > 0 ? v : OPS_BUY_TARGET_DEFAULT;
}
function opsBuyMaxPrice(): number {
    const v = Number(Memory.marketSettings && Memory.marketSettings.opsBuyMaxPrice);
    return v > 0 ? v : OPS_BUY_MAX_PRICE_DEFAULT;
}

/** 四条商品线（蓝/黄/粉/绿），键名与 getSeriesMap 对应。 */
const BLUE: string[] = [RESOURCE_DEVICE, RESOURCE_CIRCUIT, RESOURCE_MICROCHIP, RESOURCE_TRANSISTOR, RESOURCE_SWITCH, RESOURCE_WIRE];
const YELLOW: string[] = [RESOURCE_MACHINE, RESOURCE_HYDRAULICS, RESOURCE_FRAME, RESOURCE_FIXTURES, RESOURCE_TUBE, RESOURCE_ALLOY];
const PINK: string[] = [RESOURCE_ESSENCE, RESOURCE_EMANATION, RESOURCE_SPIRIT, RESOURCE_EXTRACT, RESOURCE_CONCENTRATE, RESOURCE_CONDENSATE];
const GREEN: string[] = [RESOURCE_ORGANISM, RESOURCE_ORGANOID, RESOURCE_MUSCLE, RESOURCE_TISSUE, RESOURCE_PHLEGM, RESOURCE_CELL];

/** 基础矿物（采集侧来料；autoBuyMineral / autoSellMineral 共用这一份名单）。 */
const BASIC_MARKET_MINERALS: string[] = ["U", "L", "K", "Z", "X", "O", "H"];
/** 商品交易优先房（老交易中枢）：terminal 空位够就优先在这里挂商品单。 */
const COMMODITY_MARKET_ROOM = "E41S23";
/** 该房升级期单独按 80 万能量目标屯（历史特例，其余房按 12 万 / 10 万）。 */
const HIGH_ENERGY_UPGRADE_ROOM = "E53S21";
/** exec 里走 autoSell 的资源（能量 + 电池）。 */
const SELL_RES_TYPES: string[] = [RESOURCE_ENERGY, RESOURCE_BATTERY];
/** shard3 高价小批售卖的 T3 强化化合物名单（10 种）。 */
const T3_BOOST_SELL_LIST: string[] = [
    "XKHO2", "XGHO2", "XLHO2", "XZHO2", "XUH2O",
    "XUHO2", "XGH2O", "XZH2O", "XKH2O", "XLH2O",
];
/** 战斗类 T3（远程/减伤/治疗/移速/近战/拆墙，按 BOOSTS 战斗动作划分）；其余 4 种为经济类普通 T3。 */
const COMBAT_T3_SELL_SET: Set<string> = new Set<string>(["XKHO2", "XGHO2", "XLHO2", "XZHO2", "XUH2O", "XZH2O"]);
/** T3 卖单每批硬上限 6000（用户：一次 3k 或 6k，不把价格打下来）。 */
const T3_BOOST_SELL_MAX_BATCH = 6000;

function t3BoostSellBatchSize(): number {
    const v = Number(Memory.marketSettings && Memory.marketSettings.t3SellBatch);
    if (!(v > 0)) return 3000;
    return Math.min(T3_BOOST_SELL_MAX_BATCH, Math.max(500, Math.floor(v / 50) * 50));
}

/** 慢通道周期（tick）：默认 80，`Memory.marketSettings.slowPassTicks` 可调；shard3 低 bucket 自动拉长周期省 CPU，shard2 不限速。 */
function marketSlowPassTicks(): number {
    const v = Memory.marketSettings && Memory.marketSettings.slowPassTicks;
    if (v > 0) return v;
    if (Game.shard?.name === "shard3") {
        const b = Game.cpu.bucket;
        if (b < 5000) return 320;
        if (b < 8000) return 160;
    }
    return 80;
}

/**
 * 慢通道相位闸：exec 每房每 40 tick 调一次，故 slot=(Game.time/40) 是每房独立递增的计数器；
 * 旧写法 `(Game.time + hash) % 80` 与「只在 time%10==0 执行」互斥，2026-11 实测 13 个自有房里
 * 只有 E55S39 命中，其余房间的买入/矿物卖出/商品 deal 全部静默失效。
 */
function isGclRoom(room: any): boolean {
    return !!(room && typeof room.flags === "function" && room.flags("GCLRoom")?.length);
}

function marketSlowPass(room: any, ticks?: number): boolean {
    const period = Math.max(1, Math.round((ticks || marketSlowPassTicks()) / 40));
    if (period <= 1) return true;
    const slot = Math.floor(Game.time / 40);
    return (slot % period) === (((room.hashCode() % period) + period) % period);
}

/** 只有带 terminal 房间名的才是终端单（CPU unlock 之类账户单没有 roomName）。 */
function isTerminalMarketOrder(order: any): boolean {
    return typeof order.roomName === "string" && /^[WE]\d+[NS]\d+$/.test(order.roomName);
}

/** 房间有自己且激活的 terminal 才能交易。 */
function activeMarketTerminal(room: any): boolean {
    return room.my && room.terminal?.my && room.terminal.isActive();
}

/**
 * Terminal Node 连通性（2026-12-16 游戏更新）：非相邻房的 market.deal 需要活跃
 * 节点链，断链订单 deal 会返回 ERR_NO_PATH。选单时先剔除不可达订单，避免
 * 最便宜/出价最高的断链订单一直挡在前面。旧引擎/测试环境没有该 API 时视为连通。
 */
function marketTerminalLinked(roomName: any, otherRoomName: any): boolean {
    return typeof Utils === "undefined" || !Utils.terminalLinked
        ? true : Utils.terminalLinked(roomName, otherRoomName);
}

/** 市场单最小深度门槛（过滤 1 单位异常砸盘/拉盘灰尘单）：L3+ 高级品允许 1，其余至少 minBase。 */
function marketMinQuoteDepth(resType: string, minBase = 100): number {
    const lv = (COMMODITIES as any)?.[resType]?.level || 0;
    return lv >= 3 ? 1 : minBase;
}

/** 是否为可成交的外部终端订单（排除自家订单、自有房、非终端单、零量/零价/断链单）。 */
function isValidExternalOrder(o: any, myRoomName?: string, minAmount = 1): boolean {
    if (!o || !(o.amount >= minAmount) || !(o.price > 0)) return false;
    if (!isTerminalMarketOrder(o)) return false;
    if (Game.market?.orders && Game.market.orders[o.id]) return false;
    if (Game.rooms?.[o.roomName]?.my) return false;
    if (myRoomName && !marketTerminalLinked(myRoomName, o.roomName)) return false;
    return true;
}

/** 递归计算合成 1 单位 product 需要多少单位指定 raw deposit（无成环保护上限 60）。 */
function depositPerUnitOf(product: string, deposit: string, visited = new Set<string>()): number {
    if (product === deposit) return 1;
    if (visited.has(product)) return 0;
    const r: any = (COMMODITIES as any)?.[product];
    if (!r || !r.components || !r.amount) return 0;
    if (BASE_TERMINAL_SET.has(product) || /_bar$|melt$|oxidant$|reductant$|purifier$|battery$/.test(product)) return 0;
    const next = new Set<string>(visited);
    next.add(product);
    let sum = 0;
    for (const [comp, qty] of Object.entries(r.components) as [string, number][]) {
        sum += (qty / r.amount) * depositPerUnitOf(comp, deposit, next);
    }
    return sum;
}

/** 矿物每房保留量（默认 2 万；用户 2026-11-07：超出的 mineral 直接挂卖）。 */
function mineralSellReserve(): number {
    return Number(Memory.marketSettings?.mineralKeep) || 20000;
}

/** 每房 power 保留量（默认 15 万；只有超过保留线的部分才自动挂卖）。 */
function powerSellKeep(): number {
    const v = Number(Memory.marketSettings?.powerSellKeep);
    return v > 0 ? v : 150000;
}

/** power 自动挂卖最小批量（默认 1000，低于此不建单免得给碎量付手续费）。 */
function powerSellMinAmount(): number {
    const v = Number(Memory.marketSettings?.powerSellMinAmount);
    return v > 0 ? v : 1000;
}

/**
 * 选商品交易房：优先老中枢 E41S23，其次有自己工厂的房，最后任意可用房。
 * 可用 = 有 storage、terminal 是自己的且激活、terminal 空位 ≥ 5 万。
 */
function selectCommodityMarketRoom(rooms: any): any {
    const usable = (r: any): boolean => r.my && r.storage && r.terminal?.my && r.terminal.isActive()
        && r.terminal.store.getFreeCapacity() >= 50000;
    return rooms.find((r: any) => r.name === COMMODITY_MARKET_ROOM && usable(r))
        || rooms.find((r: any) => r.factory?.my && usable(r)) || rooms.find(usable);
}

/** 四个商品系列 → 资源列表（键名会写进 Memory 的 series 与日志）。 */
function getSeriesMap(): any {
    return {
        blue: BLUE,
        yellow: YELLOW,
        pink: PINK,
        green: GREEN,
    };
}

/** 强制售价覆盖表（当前为空；历史手动干预开关，保留接口）。 */
const ON_SALE: any = {};

/** 全账号库存快照（exec 里 300 tick 刷新一次）。 */
const allRoomRes: any = { updateTime: 0 };
/** 建议售价缓存 TTL（tick）。 */
const MARKET_SELL_PRICE_TTL = 1000;
/** 市场订单缓存 TTL（tick，与 autoBuy 的 100 tick 节奏重合）。 */
const MARKET_ORDER_TTL = 100;
/** 压缩 bar 的利润率门槛（%）：用户 2026-10-20「低于 40% 不考虑」。 */
const COMPRESS_MIN_MARGIN = 40;
/** 利润率扫描间隔（tick）：订单缓存 TTL 只有 100，扫太勤只是白烧 CPU。 */
const COMPRESS_SCAN_INTERVAL = 500;
/** 原矿 → 压缩 bar（一根 bar = 5 原矿 + 2 能量，见 COMMODITIES）。 */
const COMPRESS_BAR_MAP: { [raw: string]: string } = {
    U: "utrium_bar", L: "lemergium_bar", K: "keanium_bar",
    Z: "zynthium_bar", O: "oxidant", H: "reductant", X: "purifier",
};
/** deposit 原矿 → 对应 0 级商品（与 StationFactory 的 BASE_COMMODITIES_MAP 对齐）。 */
const DEPOSIT_TO_L0: { [deposit: string]: string } = {
    [RESOURCE_SILICON]: RESOURCE_WIRE,
    [RESOURCE_BIOMASS]: RESOURCE_CELL,
    [RESOURCE_METAL]: RESOURCE_ALLOY,
    [RESOURCE_MIST]: RESOURCE_CONDENSATE,
};
const DEPOSIT_LIST: string[] = [RESOURCE_SILICON, RESOURCE_METAL, RESOURCE_BIOMASS, RESOURCE_MIST];
/** L0 商品挂卖/成交时留在本房周转的最低库存。 */
const L0_WORKING_RESERVE = 1200;
/** 低频选品默认间隔（tick）：平时不重算排名、不翻烧饼，稳定生产缓存商品。 */
const FACTORY_PICK_INTERVAL_DEFAULT = 3000;
/** 单笔商品 deal 的数量上限（防一笔吃穿对手单）。 */
const MARKET_MAX_COMMODITY_DEAL = 10000;
/** 单笔商品 deal 的数量下限（L0~L4 用；L5 另按 1 算）。 */
const MARKET_MIN_COMMODITY_DEAL = 100;
/** 建议售价 + 最佳商品缓存（updateTime = -1e9 保证首轮必算）。 */
let sellPriceCache: any = { updateTime: -1e9, prices: {}, bestCommodities: {} };
/** 订单缓存：`type:resource` → { time, orders }。 */
const orderCache: any = {};

/** pixel 全局旋钮（其它模块/手动调用读取，名与旧版一致）。 */
global.MIN_PIXEL_HAS_CR = 50000000;
global.MAX_PIXEL_AMOUNT = 100;

/**
 * 扫货节拍：autoBuy 只在 `Game.time % 100 == 81` 被调（main.js shouldRun(100,19)），
 * 旧实现用 `% 500 == 0` 限频、两个同余式互斥 ⇒ 扫货从未执行过；改为每 5 批跑一次。
 */
function scanUnderpricedDue(): boolean {
    return Math.floor(Game.time / 100) % 5 === 0;
}

/**
 * 单笔定价决策（用户 11-12：不追价、不反复重挂）：
 * 目标价 = max(对手最高买价×1.02, 历史均价×0.9)，且不超过 cap；无单建一次单，
 * 有单只在现价超过硬上限时撤单重挂到上限（大单每次重挂付 5% 创建费，价格战打不起）。
 * 返回 { action: "create" | "recreate" | "none", price }。
 */
function commodityBuyDecision(ourPrice: any, buyHigh: any, histPrice: any, cap: any): any {
    let target = Math.max((buyHigh || 0) * 1.02, (histPrice || 0) * 0.9, 0.01);
    if (cap > 0) target = Math.min(target, cap);
    if (!(target >= 0.01)) return { action: "none", price: 0 };
    if (ourPrice === undefined || ourPrice === null) return { action: "create", price: target };
    if (cap > 0 && ourPrice > cap * 1.001) return { action: "recreate", price: target };
    return { action: "none", price: ourPrice };
}

/**
 * 每资源出价硬上限（默认无；用户 2026-11-30 解除 alloy ≤10 的限制，正常按市场价买）。
 * `Memory.marketSettings.commodityBuyCap` 可按资源显式设置，例如 { alloy: 8 }。
 */
const DEFAULT_COMMODITY_BUY_CAP: { [res: string]: number } = {};
/**
 * 完整生产链的 CPU 开销加成（用户 11-12：不能只看原料自产成本）。
 * 默认按链成本 10% 计，`Memory.marketSettings.chainCpuPremium` 覆盖（0 = 不计）。
 */
const DEFAULT_CHAIN_CPU_PREMIUM = 0.1;
/**
 * 展开到这些资源就终止：官方 COMMODITIES 里 bar↔矿物、energy↔battery 互为配方，
 * 不设终止集会在矿物与 bar 之间无限循环、成本变垃圾。八种矿物 + energy + ops + power。
 */
const BASE_TERMINAL_SET = new Set<any>(["energy", "ops", "power", "U", "L", "K", "Z", "O", "H", "X", "G"]);
/** 可采购的 T0 原料（0 级矿）。 */
const T0_RES_TYPES: string[] = ["silicon", "metal", "biomass", "mist"];
/** 可采购的 T1 原料（0 级矿压出来的一级品）。 */
const T1_RES_TYPES: string[] = ["wire", "alloy", "cell", "condensate"];

/**
 * 把商品递归展开成「可采购的 T0/T1 原料 + 其他成本」：
 *  · t01：链上需要的 T0/T1 原料数量；
 *  · otherCost：其余原料（基础矿物/能量，按 priceOf 计价）之和；
 *  · opsCost：**每一级**合成的 ops 消耗之和（完整链，不只最终产品）；
 *  · missing：缺价或配方异常（成环 / 超 300 层），整条链作废。
 * 用显式栈代替递归（guard 300 防异常配方成环），缺价时宁可不买也不按 0 算成本。
 */
function expandCommodityChain(allCommodities: any, product: string, amount: number,
    priceOf: any, opsPrice: number, t01Set: any): any {
    const t01: any = {};
    let otherCost = 0;
    let opsCost = 0;
    let missing = false;
    const stack: any[] = [{ res: product, amount }];
    let guard = 0;
    while (stack.length && guard++ < 300) {
        const cur = stack.pop();
        const recipe = allCommodities[cur.res];
        if (t01Set.has(cur.res)) {
            t01[cur.res] = (t01[cur.res] || 0) + cur.amount;
            continue;
        }
        if (BASE_TERMINAL_SET.has(cur.res) || !recipe || !recipe.components) {
            const p = priceOf(cur.res) || 0;
            if (!(p > 0)) missing = true;   // 缺价：宁可跳过整条链，也不能按 0 算成本
            otherCost += cur.amount * p;
            continue;
        }
        const cycles = cur.amount / (recipe.amount || 1);
        if (recipe.level > 0 && recipe.cooldown && opsPrice > 0) {
            opsCost += cycles * 100 / Math.max(1, Math.floor(1000 / recipe.cooldown)) * opsPrice;
        }
        for (const comp in recipe.components) {
            stack.push({ res: comp, amount: recipe.components[comp] * cycles });
        }
    }
    if (guard >= 300) missing = true;       // 异常配方/环：整条链作废
    return { t01, otherCost, opsCost, missing };
}

/** chainCost 内部单单位中间品机会成本（含可买价/自制价与进口能量预留），memo 防重复展开。 */
function chainMakeUnitValue(r: any, n: number, energy: number, ops: number, memo: Map<string, number>): number {
    let sum = r.level ? 100 * ops / n : 0;
    for (const [k, amount] of Object.entries(r.components) as [string, number][]) {
        sum += amount * (chainInputUnitValue(k, energy, ops, memo)
            + (k !== RESOURCE_ENERGY && (COMMODITIES as any)[k] && !BASE_TERMINAL_SET.has(k) ? energy : 0));
    }
    return sum / r.amount;
}

function chainInputUnitValue(k: string, energy: number, ops: number, memo: Map<string, number>): number {
    if (memo.has(k)) return memo.get(k)!;
    memo.set(k, Infinity);
    const prices = StrategyMarketPrice;
    let value = prices.getResTypeHistory(k) || 0;
    if ((COMMODITIES as any)[k]?.level || global.LEVEL0_DEPOSITS?.includes(k)) {
        const minAmt = marketMinQuoteDepth(k, 20);
        for (const o of pro.getAllOrdersCacheList(k, ORDER_BUY))
            if (isValidExternalOrder(o, undefined, minAmt)) value = Math.max(value, o.price);
    }
    if ((COMMODITIES as any)[k] && !BASE_TERMINAL_SET.has(k)) {
        const r: any = (COMMODITIES as any)[k];
        value = Math.max(value, chainMakeUnitValue(r, Math.max(1, Math.floor(1000 / r.cooldown)), energy, ops, memo));
    }
    memo.set(k, value > 0 ? value : Infinity);
    return memo.get(k)!;
}

const pro: any = {
    /** 把 b 里的正数资源累加进 store（原地改并返回 store）。 */
    addStore(store: any, b: any): any {
        for (const v in b) if (b[v] > 0) store[v] = (store[v] || 0) + b[v];
        return store;
    },

    /** 房间 storage + terminal 的资源合计（factory 不计入，压货统计只认这两处）。 */
    getStorageTerminalRes(room: any): any {
        const store: any = {};
        if (room.storage) pro.addStore(store, room.storage.store);
        if (room.terminal) pro.addStore(store, room.terminal.store);
        return store;
    },

    /** 全账号普通房的库存合计（exec 里 300 tick 才刷一次）。 */
    getMyAllRoomRes(): any {
        const rooms: any[] = ManagerRooms.getNormalRoom().filter((e: any) => e.storage || e.terminal);
        return rooms.reduce((all: any, room: any) => pro.addStore(all, pro.getStorageTerminalRes(room)), {});
    },

    // 链条成本要计入「中间产物也可直接卖掉」的机会成本：
    // 每个节点取两者中更贵者，绝不相加。
    chainCost(key: string, cycles = 1): any {
        const prices = StrategyMarketPrice;
        const energy = prices.getResTypeHistory(RESOURCE_ENERGY);
        const ops = prices.getResTypeHistory(RESOURCE_OPS);
        if (!(energy > 0 && ops > 0 && cycles >= 1)) return;
        const r = (COMMODITIES as any)[key];
        if (!r) return;
        return chainMakeUnitValue(r, cycles, energy, ops, new Map<string, number>());
    },

    /** 单单位组件在 chainCost 口径下的机会成本（供链补料买价上限计算）。 */
    chainUnitValue(k: string, memo?: Map<string, number>): number {
        const prices = StrategyMarketPrice;
        const energy = prices.getResTypeHistory(RESOURCE_ENERGY) || 0;
        const ops = prices.getResTypeHistory(RESOURCE_OPS) || 0;
        if (!(energy > 0 && ops > 0)) return 0;
        return chainInputUnitValue(k, energy, ops, memo || new Map<string, number>());
    },
    // 按可成交的买单（而非最低卖价）给一批货估值；
    // 缺价原料不能算免费，也不计入自家订单。
    factoryQuote(room: any, key: string, cycles = 1): any {
        const recipe: any = (COMMODITIES as any)[key];
        const prices = global.StrategyMarketPrice;
        if (!(cycles >= 1) || !Number.isFinite(cycles)) return;
        if (!recipe?.level || !prices?.calculateAllCommoditiesProfit || !Game.market?.getAllOrders) return;
        const info = prices.calculateAllCommoditiesProfit().commodities[key];
        const energy = prices.getResTypeHistory(RESOURCE_ENERGY);
        const ops = prices.getResTypeHistory(RESOURCE_OPS);
        if (!(info?.totalCost > 0 && info.marketPrice > 0 && energy > 0 && ops > 0)) return;
        if (Object.values(info.componentDetails || {}).some((part: any) => !(part.price > 0))) return;
        const bid = (k: string): any[] => pro.getAllOrdersCacheList(k, ORDER_BUY)
            .filter((o: any) => isValidExternalOrder(o, room.name, marketMinQuoteDepth(k, 20)));
        let cost = 100 * ops / cycles;
        for (const [k, n] of Object.entries(recipe.components) as [string, number][]) {
            let value = prices.getResTypeHistory(k);
            if ((COMMODITIES as any)[k]?.level || global.LEVEL0_DEPOSITS?.includes(k))
                for (const o of bid(k)) value = Math.max(value || 0, o.price);
            if (!(value > 0)) return;
            // 每个外购部件最多计 1 单位能量的运费。
            cost += n * (value + (k === RESOURCE_ENERGY ? 0 : energy));
        }
        cost = Math.max(cost / recipe.amount, info.totalCost);
        if ((Game.shard.name === "shard2" || Game.shard.name === "shard3") && recipe.level >= 3) {
            cost = Math.max(cost, pro.chainCost(key, cycles));
            if (!Number.isFinite(cost)) return;
        }
        const margin = Math.max(15, Number(Memory.marketSettings?.commodityMinMargin) || 15);
        const floor = cost * (1 + margin / 100);
        let net = 0;
        let depth = 0;
        for (const o of bid(key)) {
            const amount = Math.min(o.amount, recipe.amount * cycles);
            const unit = o.price - Game.market.calcTransactionCost(amount, room.name, o.roomName) * energy / amount;
            if (unit > net) { net = unit; depth = o.amount; }
        }
        // 个别量小但异常高的买单不足以成为囤货理由。
        const conservative = Math.min(net, info.marketPrice);
        return { floor, net, depth, cost, profit: conservative - cost,
            viable: conservative >= floor && depth >= recipe.amount };
    },

    /** shard2 低频选品间隔（默认 3000 tick，Memory.marketSettings.factoryPickInterval 可调，最小 500）。 */
    factoryPlanInterval(): number {
        const v = Number(Memory.marketSettings && Memory.marketSettings.factoryPickInterval);
        return Number.isFinite(v) && v >= 500 && v <= 200000 ? Math.floor(v) : FACTORY_PICK_INTERVAL_DEFAULT;
    },

    /** 当前有效的低频生产计划（v2 且未超过选品间隔；shard2/shard3 优先经 chainPlan 取缓存确保已初始化）。 */
    activeFactoryChain(): any {
        if ((Game.shard.name === "shard2" || Game.shard.name === "shard3") && global.StationFactory?.chainPlan) {
            const fresh = global.StationFactory.chainPlan();
            if (fresh && fresh.v === 2) return fresh;
        }
        const plan = Memory.factoryChain;
        if (!plan || plan.v !== 2 || !Number.isFinite(plan.tick)) return undefined;
        return Game.time - plan.tick < pro.factoryPlanInterval() ? plan : undefined;
    },

    /**
     * 低频计划主卖商品（`plan.sell`）专门售卖：在 `exec` 的 `shouldRunMarketRoom` 闸门之前调用，
     * 每轮最多吃 5 笔净价 ≥ `factoryQuote.floor`（全链成本 + 最低毛利率）的可达外部买单。
     * 线上实测 shard3 的 `organism` 因 `shouldRunMarketRoom` `%30` 条件与房间轮换错位而长期不被 `exec` 处理。
     */
    dealPlannedCommodities(room: any): void {
        if (!room?.my || !room.terminal?.my || !room.terminal.store || room.terminal.cooldown) return;
        const plan = pro.activeFactoryChain();
        const sellList: string[] = plan?.sell || [];
        if (!sellList.length) return;
        const energyPrice = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY) || 0;
        let totalDeals = 0;
        let lastDealInfo: any = null;
        for (const resType of sellList) {
            if (resType === RESOURCE_ENERGY && isGclRoom(room)) continue;
            const level = (COMMODITIES as any)[resType]?.level || 0;
            const minDeal = level >= 3 ? 1 : MARKET_MIN_COMMODITY_DEAL;
            let availLeft = room.terminal.store[resType] || 0;
            if (availLeft < minDeal) continue;
            const quote = pro.factoryQuote(room, resType);
            if (!quote || !(quote.floor > 0)) continue;
            const maxPrice = quote.floor;
            const dealsList: any[] = [];
            for (const o of pro.getAllOrdersCacheList(resType, ORDER_BUY)) {
                if (!(o.amount > 0) || !isTerminalMarketOrder(o) || Game.market.orders[o.id] || Game.rooms[o.roomName]?.my
                    || !marketTerminalLinked(room.name, o.roomName)) continue;
                dealsList.push(o);
            }
            dealsList.sort((a: any, b: any) => b.price - a.price);
            const doneIds: { [id: string]: number } = {};
            let dealsMade = 0;
            let energyLeft = room.terminal.store[RESOURCE_ENERGY] || 0;
            for (const cand of dealsList) {
                if (dealsMade >= 5 || availLeft < minDeal) break;
                const already = doneIds[cand.id] || 0;
                if (cand.amount - already < minDeal) continue;
                const live = Game.market.getOrderById ? Game.market.getOrderById(cand.id) : cand;
                if (!live || live.type !== ORDER_BUY || live.resourceType !== resType
                    || !(live.price >= cand.price) || !(live.amount >= minDeal)) continue;
                let amount = Math.min(live.amount - already, cand.amount - already, availLeft, MARKET_MAX_COMMODITY_DEAL);
                if (amount < minDeal) continue;
                let txReal = Game.market.calcTransactionCost(amount, room.name, live.roomName);
                if (txReal > energyLeft - 2000 && txReal > 0) {
                    amount = Math.floor(amount * Math.max(0, energyLeft - 2000) / txReal);
                    txReal = Game.market.calcTransactionCost(amount, room.name, live.roomName);
                }
                if (amount < minDeal || energyLeft - txReal < 2000) continue;
                const netUnit = (live.price * amount - txReal * energyPrice) / amount;
                if (netUnit < maxPrice) continue;
                if (Game.market.deal(live.id, amount, room.name) === OK) {
                    dealsMade++;
                    totalDeals++;
                    doneIds[cand.id] = already + amount;
                    availLeft -= amount;
                    energyLeft -= txReal;
                    if (Game.shard.name === "shard2" && Memory.commodityWatch?.[resType])
                        Memory.commodityWatch[resType].lastDeal = { tick: Game.time, net: netUnit, amount, room: live.roomName };
                    const sales = Memory.marketSales = Memory.marketSales || [];
                    sales.push([Game.time, resType, amount, Math.round(netUnit)]);
                    if (sales.length > 50) sales.splice(0, sales.length - 50);
                    lastDealInfo = { r: resType, amt: amount, price: Math.round(netUnit) };
                    Logger.log("Market", `[planSell] ${room.name} ${resType} ${amount} 价格${netUnit.toFixed(1)} 底线${maxPrice.toFixed(1)}`);
                } else {
                    doneIds[cand.id] = cand.amount;
                }
            }
        }
        if (totalDeals > 0) Memory.diagPlanSell = { t: Game.time, n: totalDeals, last: lastDealInfo };
    },

    /** 该资源是否为当前链急需（或任一计划内 L5 的直接/链上组件）、不该被普通商品 deal 单独卖掉的中间品。 */
    chainReservedForSale(resType: string): boolean {
        if (Game.shard.name !== "shard2" && Game.shard.name !== "shard3") return false;
        const plan = pro.activeFactoryChain();
        if (!plan) return false;
        const sellList: string[] = plan.sell || [];
        if (sellList.includes(resType)) return false;
        if (plan.chainInputs && plan.chainInputs[resType]) {
            if (plan.needUnits && plan.needUnits[resType] > 0) return true;
            // 即使短期库存垫够，只要它是任意 viable L5 的直接/上游组件就锁住不单独外卖
            if (sellList.some((p: string) => (COMMODITIES as any)?.[p]?.components?.[resType])) return true;
            const lv = (COMMODITIES as any)?.[resType]?.level || 0;
            if (lv >= 3 && sellList.some((p: string) => depositPerUnitOf(p, resType) > 0)) return true;
        }
        return false;
    },

    /** 从 roomName 出发吃外部可达买单的最高到手净单价（扣除能量路费与能量成本，默认过滤小额异常单）。 */
    netBidUnit(resType: string, roomName: string, amountHint?: number, minOrderAmount?: number): number {
        if (!Game.market || !Game.market.getAllOrders) return 0;
        const energy = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY) || 0;
        const minAmt = minOrderAmount !== undefined ? minOrderAmount : marketMinQuoteDepth(resType, 100);
        let best = 0;
        for (const o of pro.getAllOrdersCacheList(resType, ORDER_BUY)) {
            if (!isValidExternalOrder(o, roomName, minAmt)) continue;
            const a = Math.max(1, Math.min(o.amount, amountHint || o.amount));
            const unit = o.price - Game.market.calcTransactionCost(a, roomName, o.roomName) * energy / a;
            if (unit > best) best = unit;
        }
        return best;
    },

    /** 向 roomName 买货的最低到手单价（最低外部可达卖单 + 路费能量成本；排除自家单与小额异常单）。 */
    deliveredAskUnit(resType: string, roomName: string, minOrderAmount?: number): number {
        if (!Game.market || !Game.market.getAllOrders) return 0;
        const energy = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY) || 0;
        const minAmt = minOrderAmount !== undefined ? minOrderAmount : marketMinQuoteDepth(resType, 100);
        let best = 0;
        for (const o of pro.getAllOrdersCacheList(resType, ORDER_SELL)) {
            if (!isValidExternalOrder(o, roomName, minAmt)) continue;
            const a = Math.max(1, Math.min(o.amount, 100));
            const txUnit = Game.market.calcTransactionCost(a, roomName, o.roomName) / a * energy;
            const p = o.price + txUnit;
            if (!best || p < best) best = p;
        }
        return best;
    },

    /**
     * deposit → L0 商品（如 metal ↔ alloy）按「每批净收益」比价：
     *  · 卖原矿：按一批合金消耗的原矿量卖掉可得 `rawBatchRevenue`（可达买单净价与挂卖净期望取高者）；
     *  · 合成 L0 卖掉：卖出一批 L0 得 `l0BatchRevenue`，但要额外付出 bar（自压成本与买 bar 到手价取低者）
     *    和能量成本 `otherCostPerBatch`。
     * `netProfitPerBatch = l0BatchRevenue - rawBatchRevenue - otherCostPerBatch > 0` 时合成 L0 更赚（makeL0），
     * 否则卖原矿更赚。`floorUnit`（每单位 L0 全成本含原矿机会成本）保证卖掉 L0 不会比直接卖原料更亏。
     */
    depositL0Quote(room: any, deposit: string): any {
        if (!room?.name || !COMMODITIES) return undefined;
        room.__l0Quotes = room.__l0Quotes || {};
        if (room.__l0Quotes[deposit] !== undefined) return room.__l0Quotes[deposit];
        const useGlobalCache = Game.shard?.name === "shard3";
        const cache: any = useGlobalCache ? (global._l0QuoteCache = global._l0QuoteCache || {}) : undefined;
        const cacheKey = `${room.name}|${deposit}`;
        const ttl = Game.cpu.bucket < 5000 ? 600 : 300;
        const cached = cache && cache[cacheKey];
        if (cached && Game.time - cached.t < ttl) {
            room.__l0Quotes[deposit] = cached.out;
            return cached.out;
        }
        const l0 = DEPOSIT_TO_L0[deposit];
        const r = l0 ? (COMMODITIES as any)[l0] : undefined;
        if (!r || !r.components) return undefined;
        const prices = StrategyMarketPrice;
        const energyPrice = prices.getResTypeHistory(RESOURCE_ENERGY) || 0;
        const hasOrders = !!(Game.market && Game.market.getAllOrders);
        const bidRaw = pro.netBidUnit(deposit, room.name, r.components[deposit] || 100);
        const bidL0 = pro.netBidUnit(l0, room.name, r.amount || 20);
        const listRaw = hasOrders ? pro.getMineralSellPrice(deposit) : 0;
        const listL0 = hasOrders ? pro.getMineralSellPrice(l0) : 0;
        const histRaw = prices.getResTypeHistory(deposit) || 0;
        const histL0 = prices.getResTypeHistory(l0) || 0;
        // 估值以“现在真能成交的买单净价”为准；只有完全没有可达买单时才退回挂卖净期望/历史价，
        // 避免把虚高历史均价的挂单期望价（如 cell 3098 vs 实际买单 1632）当成可成交价导致误判合成更赚。
        const rawNetUnit = bidRaw > 0 ? bidRaw : (listRaw > 0 ? listRaw * 0.95 : histRaw);
        const l0NetUnit = bidL0 > 0 ? bidL0 : (listL0 > 0 ? listL0 * 0.95 : histL0);

        let otherCostPerBatch = 0;
        let barCostPerUnit = 0;
        let inputsMissing = false;
        for (const [k, n] of Object.entries(r.components) as [string, number][]) {
            if (k === deposit) continue;
            let unit = 0;
            if (k === RESOURCE_ENERGY) {
                unit = energyPrice;
            } else {
                const cr: any = (COMMODITIES as any)[k];
                const buyUnit = pro.deliveredAskUnit(k, room.name);
                if (cr?.components && !cr.level) {
                    const rawMin = Object.keys(cr.components).find((x: string) => x !== RESOURCE_ENERGY);
                    if (rawMin) {
                        const rawMinVal = pro.netBidUnit(rawMin, room.name) || prices.getResTypeHistory(rawMin) || 0;
                        const perRaw = cr.components[rawMin] / cr.amount;
                        const perE = (cr.components[RESOURCE_ENERGY] || 0) / cr.amount;
                        const makeUnit = rawMinVal > 0 ? perRaw * rawMinVal + perE * energyPrice : 0;
                        unit = makeUnit > 0 && buyUnit > 0 ? Math.min(makeUnit, buyUnit) : (makeUnit || buyUnit);
                    }
                }
                if (!(unit > 0)) unit = buyUnit || prices.getResTypeHistory(k) || 0;
                if (cr?.components && !cr.level) barCostPerUnit = unit;
                if (!(unit > 0) && n > 0) inputsMissing = true;
            }
            otherCostPerBatch += (n || 0) * unit;
        }
        const outQty = r.amount || 1;
        const rawQty = r.components[deposit] || 0;
        const rawBatchRevenue = rawQty * rawNetUnit;
        const l0BatchRevenue = outQty * l0NetUnit;
        const totalCostPerBatch = rawBatchRevenue + otherCostPerBatch;
        const unitCost = totalCostPerBatch / outQty;
        const netProfitPerBatch = l0BatchRevenue - totalCostPerBatch;
        const valid = rawNetUnit > 0 && l0NetUnit > 0 && !inputsMissing && energyPrice > 0;
        const l0NetPerRaw = rawQty > 0 ? (l0BatchRevenue - otherCostPerBatch) / rawQty : 0;
        // 需合成后单位净得至少高于含原矿机会成本的全成本 5%，才判定 L0 合成比直卖原矿更赚。
        const out = {
            deposit, l0, valid, makeL0: valid && netProfitPerBatch > 0 && l0NetUnit >= unitCost * 1.05,
            rawQty, outQty,
            rawNetUnit, l0NetUnit, l0NetPerRaw, unitCost, floorUnit: unitCost,
            rawBatchRevenue, l0BatchRevenue, otherCostPerBatch, barCostPerUnit,
            netProfitPerBatch,
        };
        room.__l0Quotes[deposit] = out;
        if (cache) cache[cacheKey] = { t: Game.time, out };
        return out;
    },

    /**
     * 计算 1 单位 raw deposit 的最高可实现边际价值（直卖原矿 / 造 L0 / 走本分片 L5 完整链取高），
     * 并用市场可达大额卖单价格封顶（如果市场上能更便宜买到，就没必要花高额孵化能量去挖）。
     */
    depositUnitValue(room: any, deposit: string): any {
        const prices = global.StrategyMarketPrice;
        if (!room?.name || !prices?.getResTypeHistory) return undefined;
        const energyPrice = prices.getResTypeHistory(RESOURCE_ENERGY) || 0;
        if (!(energyPrice > 0)) return undefined;
        const q = pro.depositL0Quote(room, deposit);
        const rawBid = q?.rawNetUnit || 0;
        const l0PerRaw = (q?.valid && q.l0NetPerRaw > 0) ? q.l0NetPerRaw : 0;
        let chainPerRaw = 0;
        let chainProduct = "";
        const l5Map: { [dep: string]: string } = {
            [RESOURCE_SILICON]: RESOURCE_DEVICE,
            [RESOURCE_METAL]: RESOURCE_MACHINE,
            [RESOURCE_MIST]: RESOURCE_ESSENCE,
            [RESOURCE_BIOMASS]: RESOURCE_ORGANISM,
        };
        const hasOpfFlag = (r: any): boolean => {
            if (!r) return false;
            if (typeof r.flags === "function" && r.flags("OPF").length > 0) return true;
            if (global.ManagerFlags?.getFlagsByPrefix) {
                return ManagerFlags.getFlagsByPrefix("OPF").some((f: any) => f?.pos?.roomName === r.name);
            }
            return false;
        };
        const l5Room = (global.ManagerRooms?.getNormalRoom && global.StrategyFactoryPowerCreep?.getPowerFactoryLevel)
            ? ManagerRooms.getNormalRoom().find((r: any) => r?.factory && r?.terminal?.my
                && ((StrategyFactoryPowerCreep.getPowerFactoryLevel(r) || 0) === 5 || (hasOpfFlag(r) && r.factory?.level === 5)))
            : undefined;
        const prod = l5Map[deposit];
        if (l5Room && prod && pro.factoryQuote) {
            const fq = pro.factoryQuote(l5Room, prod);
            const rawPer = depositPerUnitOf(prod, deposit);
            if (fq?.viable && fq.profit > 0 && rawPer > 0) {
                // 折算时按 0.7 保守系数留给工厂槽位/CPU/盘口波动风险，且不低于纯原料利润分摊
                chainPerRaw = Math.max(0, (fq.profit / rawPer) * 0.7);
                chainProduct = prod;
            }
        }
        const askCap = pro.deliveredAskUnit(deposit, room.name, 500);
        const grossValue = Math.max(rawBid, l0PerRaw, chainPerRaw > 0 ? Math.max(rawBid, l0PerRaw) + chainPerRaw : 0);
        // 市场完全无报价/无历史时不做“价值为 0”误判，交由调用方回退到静态上限
        if (!(grossValue > 0)) return undefined;
        // 市场 replacement cap：市场上能买到大量原矿时，绝不花超过买价 1.15 倍的能量去挖
        const value = askCap > 0 ? Math.min(grossValue, askCap * 1.15) : grossValue;
        return { deposit, energyPrice, value, grossValue, rawBid, l0PerRaw, chainPerRaw, chainProduct, askCap };
    },

    /**
     * 按当前市场价值反推某个 deposit 仍能保持 ≥30% 孵化能量毛利的最高 cooldown。
     * 无市场数据（如单测/私服冷启动）时返回 undefined，交由调用方回退到 hardCap。
     */
    depositProfitableCooldown(room: any, deposit: string, pathTime = 150, walkable = 1, hardCap = 100): number | undefined {
        const trip = pathTime > 0 ? Math.min(400, pathTime) : 150;
        const shareKey = walkable >= 2 ? 2 : 1;
        const cacheKey = `${room?.name || ""}|${deposit}|${Math.round(trip / 50)}|${shareKey}|${hardCap}`;
        const cache: any = (global._depCdCache = global._depCdCache || {});
        const ttl = Game.shard?.name === "shard3" ? (Game.cpu.bucket < 5000 ? 1000 : 500) : 200;
        const hit = cache[cacheKey];
        if (hit && Game.time - hit.t < ttl) return hit.maxCd;
        // shard3 极端低桶时跳过重型 deposit 市场重算，直接回退静态上限，避免拖垮 bucket。
        if (Game.shard?.name === "shard3" && Game.cpu.bucket < 1000) return undefined;
        const info = pro.depositUnitValue(room, deposit);
        if (!info || !(info.energyPrice > 0) || !(info.value >= 0)) {
            cache[cacheKey] = { t: Game.time, maxCd: undefined };
            return undefined;
        }
        const safetyMargin = Math.max(1.1, Number(Memory.marketSettings?.depositProfitMargin) || 1.3);
        // harDeposits: 22W/6C/22M = 3600 E；carrierDeposits: 25C/25M = 2500 E（多矿位共享摊销）
        const carrierShare = walkable >= 2 ? 1250 : 2500;
        const workingTicks = Math.max(200, 1450 - 2 * trip);
        const maxEnergyPerDeposit = info.value / (info.energyPrice * safetyMargin);
        let maxCd = 0;
        if (maxEnergyPerDeposit > 0) {
            const minYield = (3600 + carrierShare) / maxEnergyPerDeposit;
            const minHarvests = minYield / 22;
            maxCd = minHarvests > 0 ? Math.floor(workingTicks / minHarvests) - 1 : hardCap;
        }
        maxCd = Math.max(0, Math.min(hardCap, maxCd));
        cache[cacheKey] = { t: Game.time, maxCd };
        Memory.depositProfitInfo = Memory.depositProfitInfo || {};
        Memory.depositProfitInfo[deposit] = {
            t: Game.time, value: Math.round(info.value * 100) / 100,
            rawBid: Math.round(info.rawBid * 100) / 100,
            l0PerRaw: Math.round(info.l0PerRaw * 100) / 100,
            chainPerRaw: Math.round(info.chainPerRaw * 100) / 100,
            askCap: Math.round(info.askCap * 100) / 100,
            maxCd,
        };
        return maxCd;
    },

    /** 建议售价表（最佳商品价 + ON_SALE 强制价），带 MARKET_SELL_PRICE_TTL 缓存。 */
    getOnSellPrice(): any {
        if (Game.time - sellPriceCache.updateTime < MARKET_SELL_PRICE_TTL) return sellPriceCache.prices;
        // 获取最佳商品
        const bestCommodities = pro.getBestCommoditiesToSell();
        const out: any = {};
        for (const resType in bestCommodities) out[resType] = bestCommodities[resType].price;
        // 合并强制售卖的商品
        for (const k in ON_SALE) out[k] = ON_SALE[k];
        sellPriceCache = { prices: out, bestCommodities, updateTime: Game.time };
        return out;
    },

    /** 外部最低卖单价（过滤自家单、自有房、非终端单与小额异常单）；没有返回 0。 */
    minSellPrice(resType: any, minOrderAmount = 100): number {
        const list: any[] = pro.getAllOrdersCacheList(resType, ORDER_SELL);
        let best = 0;
        for (const o of list) {
            if (!isValidExternalOrder(o, undefined, minOrderAmount)) continue;
            if (!best || o.price < best) best = o.price;
        }
        return best;
    },

    /** 外部最高买单价（过滤自家单、自有房、非终端单与小额异常单）；没有返回 0。 */
    maxBuyPrice(resType: any, minOrderAmount = 100): number {
        const list: any[] = pro.getAllOrdersCacheList(resType, ORDER_BUY);
        let best = 0;
        for (const o of list) {
            if (!isValidExternalOrder(o, undefined, minOrderAmount)) continue;
            if (o.price > best) best = o.price;
        }
        return best;
    },

    /**
     * 定时扫描「自己压 bar vs 市场买（compressBars）」以及「压 bar 卖 vs 直卖原矿+能量（compressBarsBid）」的毛利率，
     * 写进 `Memory.marketSettings`。一根 bar = 5 原矿 + 2 能量，见 COMPRESS_BAR_MAP。
     */
    scanCompressMargin(): void {
        Memory.marketSettings = Memory.marketSettings || {};
        const ms: any = Memory.marketSettings;
        if (ms.compressScanAt && Game.time - ms.compressScanAt < COMPRESS_SCAN_INTERVAL) return;
        ms.compressScanAt = Game.time;
        const energy = pro.minSellPrice(RESOURCE_ENERGY, 1000);
        const energyBid = pro.maxBuyPrice(RESOURCE_ENERGY, 1000) || StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY) || 0;
        const out: any = {};
        const bidOut: any = {};
        const detail: any = {};
        for (const raw in COMPRESS_BAR_MAP) {
            const bar = COMPRESS_BAR_MAP[raw];
            const barAsk = pro.minSellPrice(bar, 100);
            const rawAsk = pro.minSellPrice(raw, 100);
            const barBid = pro.maxBuyPrice(bar, 100);
            const rawBid = pro.maxBuyPrice(raw, 100);
            if (barAsk > 0 && rawAsk > 0 && energy > 0) {
                const cost = rawAsk * 5 + energy * 2;
                out[bar] = Math.round((barAsk - cost) / barAsk * 1000) / 10;   // 自压省钱率（相对买 bar）
                detail[bar] = { ask: Math.round(barAsk * 100) / 100, cost: Math.round(cost * 100) / 100 };
            }
            if (barBid > 0 && rawBid > 0 && energyBid > 0) {
                const oppCost = rawBid * 5 + energyBid * 2;
                bidOut[bar] = Math.round((barBid - oppCost) / oppCost * 1000) / 10; // 压成 bar 直卖的真实毛利率
            }
        }
        ms.compressBars = out;
        ms.compressBarsBid = bidOut;
        ms.compressBarsDetail = detail;
        // 门槛也写进 Memory：工厂侧只读这一个值，不再自己维护常量（避免两侧阈值漂移）
        ms.compressMinMargin = COMPRESS_MIN_MARGIN;
    },

    /** 市场订单（带 MARKET_ORDER_TTL 缓存，按 `type:resource` 分键）。 */
    getAllOrdersCacheList(resourceType: any, type: any): any[] {
        const key = type + ":" + resourceType;
        const cached = orderCache[key];
        const isL3Buy = type === ORDER_BUY && (COMMODITIES as any)[resourceType]?.level >= 3;
        let ttl = MARKET_ORDER_TTL;
        if (isL3Buy) {
            // shard2 效率优先固定 10t；shard3 按 bucket 分档拉长 TTL 减少 getAllOrders 消耗
            if (Game.shard.name === "shard2") ttl = 10;
            else if (Game.shard.name === "shard3") ttl = Game.cpu.bucket >= 8000 ? 10 : (Game.cpu.bucket >= 5000 ? MARKET_ORDER_TTL : 300);
        }
        if (cached && Game.time - cached.time < ttl) return cached.orders;
        const orders: any[] = Game.market.getAllOrders({ type, resourceType }) || [];
        orderCache[key] = { time: Game.time, orders };
        return orders;
    },

    /**
     * 每 100 tick 的市场主 pass（main.js shouldRun(100,19)，即 Game.time%100==81）。
     * 内部不再限频（早年 `%100==0` 检查与调用偏移互斥，autoBuyMineral 从未执行过）；
     * 订单缓存 TTL 也是 100，所以矿物按 2 个/次轮转、组件隔次执行，把 CPU 尖峰摊平。
     */
    autoBuy(): void {
        // 每 500 tick 重算一次「自己压 bar」的毛利率（工厂侧据此过滤，低于 40% 不压）
        pro.scanCompressMargin();
        _.values(Game.market.orders).filter((e: any) => isTerminalMarketOrder(e) && !e.remainingAmount)
            .forEach((e: any) => Game.market.cancelOrder(e.id));
        // 先清一遍历史遗留的重复买单；本轮建单路径跑完后还会再收敛一次。
        pro.convergeBuyOrders();
        // 能量不充裕时进入低采购模式：只保留 energy 买单，商品/中间产物买单全部撤掉。
        if (!StationHive.isEnergyAbundant()) pro.pauseCommodityBuys();
        if (Game.shard.name.startsWith("shard")) {
            // 非 shard2 全局兜底清撤我们 L0 分支挂出的 L0 卖单（尤其 shard3 存量 cell 卖单，无需等各房 slow pass）。
            if (Game.shard.name !== "shard2") {
                const l0Set = new Set<string>(Object.keys(DEPOSIT_TO_L0).map((d: string) => DEPOSIT_TO_L0[d]));
                const tracked = Memory.l0AutoSellIds || {};
                _.values(Game.market.orders).forEach((o: any) => {
                    if (o.type !== ORDER_SELL || !o.remainingAmount || !l0Set.has(o.resourceType)) return;
                    if (!Game.rooms[o.roomName]?.my) return;
                    if (tracked[o.id] || o.resourceType === RESOURCE_CELL) Game.market.cancelOrder(o.id);
                });
            }
            pro.autoBuyChainComponents();
            if (Game.market.credits > 2000000 && Memory.stats.buyEnergy) {
                pro.autoBuyEnergy();
            }
            // RCL<8 的升级房持续大量买能量，不依赖 buyEnergy 开关。
            pro.autoBuyLowRclEnergy();
            // T0/T1 商品扫货：市场价低于合成价值时挂大额买单（隔 500 tick 一次）
            pro.scanUnderpricedCommodities();
            // 不买 power（用户 2026-10-08）：这一路只负责撤销自家 power 买单。
            pro.autoBuyPower();
        }
        const batch = Math.floor(Game.time / 100) % 4;
        for (let i = 0; i < 2; i++) pro.autoBuyMineral(BASIC_MARKET_MINERALS[(batch * 2 + i) % BASIC_MARKET_MINERALS.length]);
        // 利润套利：买入利润率超阈值商品的展开基础原料，供工厂合成后售卖
        if (batch % 2 === 0) pro.autoBuyHighProfitComponents();
        // 所有建单路径跑完后再收敛一次：结束时必须只剩一张同房同资源买单
        // （autoBuyLowRclEnergy 会先撤后建，只靠开头那次会留一个双单窗口）。
        pro.convergeBuyOrders();
    },

    /**
     * 同房同资源只保留一张买单（只留剩余量最大的那张）。
     * 多张买单各自冻结信用点、互相压价，而且每张都付过 5% 创建费；
     * 线上 E55S31 出现过两张创建时间戳完全一致的 energy 买单，故统一收敛。
     */
    convergeBuyOrders(): void {
        const bestBuy: any = {};
        _.values(Game.market.orders).forEach((e: any) => {
            if (!isTerminalMarketOrder(e) || e.type !== ORDER_BUY || !e.remainingAmount) return;
            const key = e.roomName + "|" + e.resourceType;
            const cur = bestBuy[key];
            if (!cur || e.remainingAmount > cur.remainingAmount) bestBuy[key] = e;
        });
        const keepBuyIds = new Set<any>(_.values(bestBuy).map((e: any) => e.id));
        _.values(Game.market.orders).forEach((e: any) => {
            if (!isTerminalMarketOrder(e) || e.type !== ORDER_BUY || !e.remainingAmount || keepBuyIds.has(e.id)) return;
            Logger.log("Market", `[cancel] duplicate buy ${e.roomName} ${e.resourceType} ${e.id}`);
            Game.market.cancelOrder(e.id);
        });
    },

    /**
     * 低能量模式：撤掉所有非 energy 买单（Game 上的 tick 标记防同 tick 重复）。
     * 用户 2026-12-04：全量市场，所有分片一律生效。
     */
    pauseCommodityBuys(): void {
        const game: any = Game;
        if (game._pauseCommodityBuysTick === Game.time) return;
        game._pauseCommodityBuysTick = Game.time;
        _.values(Game.market.orders).forEach((order: any) => {
            if (isTerminalMarketOrder(order) && order.type === ORDER_BUY && order.remainingAmount
                && order.resourceType !== RESOURCE_ENERGY) {
                Game.market.cancelOrder(order.id);
            }
        });
    },

    /** 本轮是否处于低能量暂停采购（建单路径据此让路，避免 cancel + create 白付 5%）。 */
    commodityBuysPaused(): boolean {
        const game: any = Game;
        return game._pauseCommodityBuysTick === Game.time;
    },

    /**
     * 利润驱动买入：挑利润率 ≥ `Memory.marketSettings.highProfitMargin`（默认 1000%）的商品，
     * 把其展开原料买到有 OPF 工厂的房间（工厂逐级合成，成品由 getOnSellPrice 挂卖）。
     * 按利润率而非等级挑选——同级商品差异巨大（level5 organism +1694% vs essence +431%）；
     * 真正决定买不买的是按当前订单算的 realMargin，历史利润率只用于排序。
     */
    autoBuyHighProfitComponents(): void {
        if (!global.StrategyMarketPrice || !global.StrategyFactoryPowerCreep) return;
        // 动态平衡：能量不充裕时停止追买原料，先让能源经济回血。
        if (!StationHive.isEnergyAbundant()) return;
        const threshold = Number(Memory.marketSettings && Memory.marketSettings.highProfitMargin || 1000);
        // 只买“便宜”的原料：成交价最多比历史均价高 highProfitBuyPremium（默认 2%）。
        // 单笔最多 highProfitOrderMax（默认 1 万），不再挂 2 万+ 的 resting order。
        let buyPremium = Number(Memory.marketSettings && Memory.marketSettings.highProfitBuyPremium);
        if (!(buyPremium >= 0 && buyPremium <= 1)) buyPremium = 0.02;
        let orderMax = Number(Memory.marketSettings && Memory.marketSettings.highProfitOrderMax);
        if (!(orderMax > 0)) orderMax = 10000;
        const analysis = StrategyMarketPrice.calculateAllCommoditiesProfit();
        if (!analysis || !analysis.commodities) return;
        // 按利润率降序，只保留达标商品
        const candidates: any[] = Object.keys(analysis.commodities)
            .map((k: string) => [k, analysis.commodities[k]])
            .filter(([, d]: any) => d.profitMargin >= threshold && d.marketPrice > 0)
            .sort((a: any, b: any) => b[1].profitMargin - a[1].profitMargin);
        // 工厂房间：有 OPF 旗子且 power creep 在位、能运营工厂的房间
        const factoryRooms: any[] = ManagerFlags.getFlagsByPrefix("OPF")
            .map((f: any) => Game.rooms[f.pos.roomName])
            .filter((r: any) => r && r.my && r.storage && r.terminal
                && StrategyFactoryPowerCreep.getPowerFactoryLevel(r));
        // 诊断日志：历史利润率 vs 现价真实利润率、买入动作、跳过原因
        const diag: any = {
            t: Game.time,
            credits: Game.market.credits,
            threshold,
            candidates: candidates.slice(0, 3).map(([k, d]: any) => k + ":" + Math.round(d.profitMargin)),
            factoryRooms: factoryRooms.map((r: any) => r.name),
            real: [],
            actions: [],
            skipped: [],
            canceled: [],
            noCheap: [],
        };
        Memory.diagBuy = diag;
        if (!factoryRooms.length) return;

        const bestPriceOf = (resType: any, type: any, fallback: any, roomName?: string): number => {
            const minAmt = marketMinQuoteDepth(resType, 100);
            const list: any[] = pro.getAllOrdersCacheList(resType, type)
                .filter((o: any) => isValidExternalOrder(o, roomName, minAmt));
            if (!list.length) return fallback || 0;
            const energyP = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY) || 0;
            if (type === ORDER_SELL) {
                return list.reduce((min: number, o: any) => {
                    const tx = roomName ? pro.getTxCostUnit(roomName, o.roomName) * energyP : 0;
                    return Math.min(min, o.price + tx);
                }, Infinity);
            }
            return list.reduce((max: number, o: any) => {
                const tx = roomName ? pro.getTxCostUnit(roomName, o.roomName) * energyP : 0;
                return Math.max(max, o.price - tx);
            }, 0);
        };
        const keepComponents: any = {};       // 仍有高利润商品需要的原料
        const skippedCandidates: any[] = [];  // 被判定为低利润/无买单的商品
        const refRoomName = factoryRooms[0].name;

        // 每个商品最多挑前 2 个利润最高的处理，控制买入品种数量
        candidates.slice(0, 2).forEach(([resType, data]: any) => {
            const needLevel = data.level;
            const components = data.components || {};
            // === 真实利润：原料按当前可达卖单到手价、成品按当前可达买单净价（排除自家单与灰尘单） ===
            let cost = 0;
            for (const comp in components) {
                const fallback = (data.componentDetails && data.componentDetails[comp]
                    ? data.componentDetails[comp].price : 0)
                    || StrategyMarketPrice.getResTypeHistory(comp);
                const p = bestPriceOf(comp, ORDER_SELL, fallback, refRoomName);
                if (!(p > 0)) { cost = 0; break; }
                cost += components[comp] * p;
            }
            const salePrice = bestPriceOf(resType, ORDER_BUY, 0, refRoomName);
            const realMargin = cost > 0 && salePrice > 0 ? (salePrice - cost) / cost * 100 : 0;
            diag.real.push([resType, Math.round(data.profitMargin), Math.round(realMargin),
                Math.round(salePrice), Math.round(cost)]);
            const skipReason = !(salePrice > 0) ? "no-buy-order"
                : (!(cost > 0) ? "no-cost"
                    : (realMargin < threshold ? "low-margin" : ""));
            if (skipReason) {
                diag.skipped.push([resType, skipReason, Math.round(realMargin)]);
                skippedCandidates.push([resType, components]);
                if (skipReason === "low-margin") {
                    Logger.log("Market", `[buyHighProfit] skip ${resType}: real ${Math.round(realMargin)}% < ${threshold}%`);
                }
                return;
            }
            for (const comp in components) keepComponents[comp] = true;
            factoryRooms.forEach((room: any) => {
                const level = StrategyFactoryPowerCreep.getPowerFactoryLevel(room) || 0;
                if (needLevel > level) return; // 该房间工厂等级不足以合成
                // 原料缺口：备 10 批（按单批 amount 折算），已有存量扣减
                for (const comp in components) {
                    const need = components[comp] * 10;
                    const have = StationCarry.roomMassStoreCnt(room, comp);
                    const gap = Math.max(0, need - have);
                    if (gap < 1000) continue;
                    let price = StrategyMarketPrice.getResTypeHistory(comp);
                    if (!price || price <= 0) price = 0.01;
                    // 原料买入用**挂买单**（用户 11-04）：deal 吃卖单要付路费，
                    // 挂买单让卖方送上门。挂单价跟到当前最高买价附近即可。
                    const maxBuyPrice = price * (1 + buyPremium);
                    const sellList: any[] = pro.getAllOrdersCacheList(comp, ORDER_SELL).filter((o: any) => o.amount > 0);
                    if (!sellList.length) continue;
                    const minSellPrice = sellList.reduce((min: number, o: any) => Math.min(min, o.price), Infinity);
                    if (minSellPrice > maxBuyPrice) {
                        diag.noCheap.push([comp, Math.round(minSellPrice), Math.round(maxBuyPrice)]);
                        continue;
                    }
                    // 已有该房间该原料买单则跳过（防止重复挂单）
                    const hasBuyOrder = _.values(Game.market.orders).some((e: any) => e.remainingAmount > 0
                        && e.resourceType === comp && e.type === ORDER_BUY && e.roomName === room.name);
                    if (hasBuyOrder) continue;
                    const amount = Math.min(gap, orderMax);
                    const isBuy = pro.buySome(room, comp, maxBuyPrice, amount);
                    if (isBuy) diag.actions.push([room.name, comp, amount, resType]);
                }
            });
        });
        // 低利润/无买单的商品：只撤销投机性商品原料买单。
        // 绝不撤销能量、常规基础矿物、G、ops 以及当前链计划所需原料/bar 的买单（避免误撤正常采购白烧 5% 创建费）。
        const chainPlan = pro.activeFactoryChain();
        const protectedBuyRes = new Set<string>([
            RESOURCE_ENERGY, RESOURCE_OPS, RESOURCE_GHODIUM, ...BASIC_MARKET_MINERALS,
        ]);
        skippedCandidates.forEach(([resType, components]: any) => {
            for (const comp in components) {
                if (keepComponents[comp] || protectedBuyRes.has(comp)
                    || chainPlan?.chainInputs?.[comp] || chainPlan?.needBars?.[comp]) continue;
                _.values(Game.market.orders).forEach((o: any) => {
                    if (o.type !== ORDER_BUY || o.resourceType !== comp || !o.remainingAmount) return;
                    if (!factoryRooms.some((r: any) => r.name === o.roomName)) return;
                    if (Game.market.cancelOrder(o.id) === OK) {
                        diag.canceled.push([o.roomName, comp, o.remainingAmount, resType]);
                        Logger.log("Market", `[buyHighProfit] cancel ${o.roomName} ${comp} ${o.remainingAmount} (${resType} low profit)`);
                    }
                });
            }
        });
        // 诊断数组收敛，避免 Memory 随轮次膨胀
        diag.real = diag.real.slice(0, 2);
        diag.actions = diag.actions.slice(0, 8);
        diag.skipped = diag.skipped.slice(0, 5);
        diag.canceled = diag.canceled.slice(0, 8);
        diag.noCheap = diag.noCheap.slice(0, 8);
    },

    /**
     * shard2 / shard3 低频主链补料买入（在 autoBuy 每次 100-tick 采购 pass 调一次）：
     * 只买 L1+ 链上中间品（如 machine 链的 frame/hydraulics/fixtures/tube、organism 链的直接组件），
     * 且 `deal` 到手单价不超过 `plan.maxBuyPrice[comp]`（主成品保守售价扣除其它投入后的可承受上限），
     * 因此买得进就买、买贵了不买，不冻结信用点、不要求单品自身利润率 ≥1000%、不被别处缺能（isEnergyAbundant）拖死。
     */
    autoBuyChainComponents(factoryRooms?: any[]): void {
        if ((Game.shard.name !== "shard2" && Game.shard.name !== "shard3") || !global.StationFactory?.chainPlan) return;
        if (Game.market.credits < 1000000) return;
        const plan = global.StationFactory.chainPlan();
        if (!plan || plan.v !== 2 || !plan.localTargets || !plan.maxBuyPrice) return;
        const rooms: any[] = factoryRooms || ManagerFlags.getFlagsByPrefix("OPF")
            .map((f: any) => Game.rooms[f.pos.roomName])
            .filter((r: any) => r && r.my && r.storage && r.terminal && global.StrategyFactoryPowerCreep?.getPowerFactoryLevel?.(r));
        const actions: any[] = [];
        const skips: any[] = [];
        for (const room of rooms) {
            // 只看本房能量底线（5 万），不用账号级 isEnergyAbundant 把 shard3 整片拖住。
            if (StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY) < 50000) continue;
            const lt = plan.localTargets[room.name];
            if (!lt || actions.length >= 8) continue;
            for (const comp of Object.keys(lt)) {
                const targetQty = lt[comp];
                if (!(targetQty > 0) || comp === RESOURCE_ENERGY || comp === RESOURCE_OPS) continue;
                const cLevel = (COMMODITIES as any)[comp]?.level || 0;
                if (cLevel < 1 || (plan.sell || []).includes(comp)) continue;
                const cap = plan.maxBuyPrice[comp];
                if (!(cap > 0)) continue;
                const have = StationCarry.roomMassStoreCnt(room, comp) + (room.factory?.store?.[comp] || 0);
                const gap = Math.floor(targetQty - have);
                const minGap = cLevel >= 3 ? 1 : cLevel === 2 ? 3 : 10;
                if (gap < minGap) continue;
                const amount = Math.min(gap, cLevel >= 3 ? 10 : 80);
                if (pro.buySome(room, comp, cap, amount)) {
                    actions.push([room.name, comp, amount, Math.round(cap)]);
                    if (actions.length >= 8) break;
                } else {
                    skips.push([room.name, comp, gap, Math.round(cap)]);
                }
            }
        }
        Memory.diagChainBuy = { t: Game.time, actions: actions.slice(0, 16), skips: skips.slice(0, 12) };
    },

    /**
     * 自动买 deposit 基础品：先按「含路费单价」挑最便宜的卖单直接 deal，
     * 没成交再补一张 1500 的低价买单（跟到他人最高买价与上限 60% 的较大者）。
     */
    autoBuyDepo(resType: any, maxPrice: any, maxCnt = 10000): any {
        const market: any = Game.market;
        const room: any = _.shuffle(ManagerRooms.getNormalRoom().filter((e: any) => e.storage && e.terminal && e.terminal.my)).head();// 随机一个房间
        if (!room || !room.terminal) return undefined;
        if (!market.dealed) market.dealed = {};
        if (!room.terminal.cooldown && !room.terminal._send) {
            const sellList: any[] = pro.getAllOrdersCacheList(resType, ORDER_SELL);
            let minPrice = 1e300;
            let minOrder: any;
            const energyPrice = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY);
            const termE = room.terminal.store[RESOURCE_ENERGY] || 0;
            const freeCap = room.terminal.store.getFreeCapacity ? room.terminal.store.getFreeCapacity(resType) : 0;
            for (const order of sellList) {
                if (market.dealed[order.id]) continue;
                if (!isValidExternalOrder(order, room.name, 1)) continue;
                const a = Math.min(order.amount, maxCnt, freeCap || order.amount);
                if (!(a > 0)) continue;
                const energyNeed = market.calcTransactionCost(a, room.name, order.roomName);
                const price = (energyNeed * energyPrice + a * order.price) / a;
                if (price < minPrice && termE - energyNeed >= 2000) {
                    minOrder = order;
                    minPrice = price;
                }
            }
            if (minOrder && minPrice <= maxPrice) {
                const buyAmount = Math.min(minOrder.amount, maxCnt, freeCap || minOrder.amount);
                const code = market.deal(minOrder.id, buyAmount, room.name);
                if (code === OK) {
                    Logger.log("Market", "buy depo: ", resType, buyAmount, minPrice, minOrder.id, code, room.name);
                    market.dealed[minOrder.id] = true;
                    return true;
                }
            }
        }

        // 这里是自动下单的（有效买价封顶 maxPrice / 1.05，计入 5% 创建费）
        const buyCnt = 1500;
        const effectiveCap = maxPrice / 1.05;
        const order = _.values(Game.market.orders).filter((e: any) => e.remainingAmount && e.resourceType === resType
            && e.type === ORDER_BUY && e.remainingAmount <= buyCnt).maxBy((e: any) => e.price);
        const otherOrder = StrategyMarket.getAllOrdersCacheList(resType, ORDER_BUY)
            .filter((e: any) => isValidExternalOrder(e, undefined, 100)).maxBy((e: any) => e.price);
        const buyPrice = Math.min(effectiveCap, Math.max(otherOrder ? otherOrder.price : 0, effectiveCap * 0.6));
        if (order) {
            if (buyPrice > order.price * 1.01 && buyPrice < effectiveCap) Game.market.changeOrderPrice(order.id, buyPrice + 0.001);
        } else if (buyPrice > 0.001 && buyPrice <= effectiveCap) {
            Game.market.createOrder({
                type: ORDER_BUY,
                resourceType: resType,
                price: buyPrice,
                totalAmount: buyCnt,
                roomName: room.name,
            });
        }
        return undefined;
    },

    /**
     * 能量买单维护：本房库存低于目标就抬价续买，其余房按均价挂新单。
     * 抬价按缺口分档（1.005 / 1.01 / 1.025），封顶历史均价×5；
     * 总单量用 max(30000, 240000-存量)：存量在 240k~250k 时相减为负，createOrder 会报非法参数。
     */
    autoBuyEnergy(): void {
        const myRoomSet = ManagerRooms.getNormalRoom().map((e: any) => e.name).toSet();
        const myRooms = _.values(Game.market.orders).filter((e: any) => e.remainingAmount && e.resourceType === "energy")
            .map((e: any) => e.roomName).filter((e: any) => myRoomSet.has(e)).toSet();
        if (!Memory.market) Memory.market = {}; // 记录价格
        const changed: any = {}; // 记录哪些是改过价格的

        const avg = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY);
        let maxOrderPrice = StrategyMarket.getAllOrdersCacheList(RESOURCE_ENERGY, ORDER_BUY).maxBy((e: any) => e.price);
        maxOrderPrice = maxOrderPrice && maxOrderPrice.price || avg;
        _.values(Game.market.orders).filter((e: any) => e.remainingAmount && e.resourceType === "energy" && e.type === ORDER_BUY)
            .forEach((e: any) => {
                if (myRoomSet.has(e.roomName)) {
                    const energyCnt = StationCarry.roomMassStoreCnt(Game.rooms[e.roomName], RESOURCE_ENERGY);
                    const myRoomLevel = (Game.rooms[e.roomName] as any)?.level;
                    if ((energyCnt < 210000 && myRoomLevel === 8) || (energyCnt < 250000 && myRoomLevel < 8)) {
                        const newPrice = Math.min(e.price * (energyCnt > 170000 ? 1.005 : (energyCnt > 120000 ? 1.01 : 1.025)), avg * 5);
                        Game.market.changeOrderPrice(e.id, newPrice);
                        Memory.market[e.roomName] = newPrice;
                    }
                    changed[e.roomName] = true;
                }
            });
        for (const roomName in Memory.market) {
            if (!Game.rooms[roomName]) delete Memory.market[roomName];
        }
        ManagerRooms.getNormalRoom().filter((e: any) => !myRooms.has(e.name) && e.terminal).map((room: any) => {
            const energyCnt = StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY);
            const powerCnt = StationCarry.roomMassStoreCnt(room, RESOURCE_POWER);
            if ((energyCnt < 220000 && powerCnt >= 6000) || (energyCnt < 210000 && room.level === 8) || (energyCnt < 250000 && room.level < 8)) {
                const price = Math.min(Memory.market[room.name] || avg, maxOrderPrice * 1.1);// 限定最大值，从价格开始
                Game.market.createOrder({
                    type: ORDER_BUY,
                    resourceType: RESOURCE_ENERGY,
                    price: price * (energyCnt > 150000 ? 0.90 : 0.94),
                    totalAmount: Math.max(30000, 240000 - energyCnt),
                    roomName: room.name,
                });
            }
        });
    },

    /**
     * RCL<8 房间持续买能量（不依赖 Memory.stats.buyEnergy）：credits ≥ 500 万才开。
     * 覆盖三类房：升级中、RCL8 但能量见底、还挂着 energy 买单的旧房（旧单必须收掉）。
     * 升级中 target 只给 12 万（用户 11-05：300k 会把 storage/terminal 灌满、容器全满），
     * 挂单价跟到「外部最高买价×1.05 / 外部最低卖价×1.02」取高者，否则永远没人卖给你。
     */
    autoBuyLowRclEnergy(): void {
        if (Game.market.credits < 5000000) return;
        const ownOrders: any = Game.market.orders;
        const ownIds = new Set<any>(Object.keys(ownOrders));
        const energyOrderRooms = new Set<any>(_.values(ownOrders)
            .filter((o: any) => o.remainingAmount > 0 && o.resourceType === RESOURCE_ENERGY && o.type === ORDER_BUY)
            .map((o: any) => o.roomName));
        const fortressEnergyTarget = (room: any): number => {
            const stFree = room.storage?.store?.getFreeCapacity?.();
            const tmFree = room.terminal?.store?.getFreeCapacity?.();
            const curE = StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY);
            if (stFree == null && tmFree == null) return 900000;
            const totalFree = (stFree ?? 0) + (tmFree ?? 0);
            return Math.max(300000, Math.min(1150000, curE + Math.max(0, totalFree - 100000)));
        };
        const rooms: any[] = ManagerRooms.getNormalRoom().filter((e: any) => e.my && e.terminal?.my && e.terminal.isActive()
            && ((e.level < 8 && e.controller && e.controller.progress < e.controller.progressTotal)
                || StationCarry.roomMassStoreCnt(e, RESOURCE_ENERGY) < 50000
                || (e.memory?.meleeDefense?.enabled === true && Game.market.credits >= 50000000
                    && StationCarry.roomMassStoreCnt(e, RESOURCE_ENERGY) < fortressEnergyTarget(e))
                || energyOrderRooms.has(e.name)));
        if (!rooms.length) return;
        // getAllOrders 也包含我们自己的单；比自家单高 5% 会在每次缓存刷新时自我抬价。
        const isExternalQuote = (o: any): boolean => o.amount > 0 && o.price > 0 && !ownIds.has(o.id);
        const maxBuy = StrategyMarket.getAllOrdersCacheList(RESOURCE_ENERGY, ORDER_BUY)
            .reduce((max: number, o: any) => isExternalQuote(o) ? Math.max(max, o.price) : max, 0);
        const avg = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY);
        // 挂单价要有竞争力才有人卖：跟到最高买价×1.05 或最低卖价×1.02，取较高者，
        // 再与历史均价取大（信用点 83.8B 远超门槛，能量才是升级瓶颈）。
        const sellOrders: any[] = StrategyMarket.getAllOrdersCacheList(RESOURCE_ENERGY, ORDER_SELL)
            .filter(isExternalQuote);
        const sellLow = sellOrders.reduce((min: number, o: any) => Math.min(min, o.price), Infinity);
        const desiredPrice = Math.max(
            Math.max(maxBuy * 1.05, isFinite(sellLow) ? sellLow * 1.02 : 0),
            avg);
        // **RCL<8 升级中房间 target = 120k**（用户 11-05：能量不要买太多，容器都满了；
        // 减少量，确保正常运营）。启用了 meleeDefense 的要塞房（如断链后刚恢复终端节点
        // 的 W31N51）且信用点充裕（≥50M）时按 storage+terminal 剩余容量尽量囤满（预留 100k
        // 给 boost/矿物/终端周转，上限 1.15M），并直接吃进大额连通卖单（单笔最多 100k）。
        rooms.forEach((room: any) => {
            const isFortress = room.memory?.meleeDefense?.enabled === true;
            const activelyUpgrading = room.level < 8 && room.controller
                && room.controller.progress < room.controller.progressTotal;
            const target = (isFortress && Game.market.credits >= 50000000) ? fortressEnergyTarget(room)
                : (activelyUpgrading ? 120000 : (room.name === HIGH_ENERGY_UPGRADE_ROOM && room.level < 8 ? 800000 : 100000));
            let energyCnt = StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY);
            // 终端节点连通且 terminal 有付运费底火时，直接 deal 价格合理的卖单加速恢复。
            if ((isFortress || energyCnt < 50000) && Game.market.credits >= 50000000
                && !room.terminal.cooldown && (room.terminal.store?.[RESOURCE_ENERGY] || 0) >= 1000
                && energyCnt < target) {
                const maxDealPrice = Math.max((avg || 0) * 1.35, 100);
                const freeCap = room.terminal.store?.getFreeCapacity?.() ?? 0;
                const maxDealAmt = isFortress ? 100000 : 25000;
                const reachable: any[] = sellOrders
                    .filter((o: any) => o.amount >= 1000 && isTerminalMarketOrder(o)
                        && o.price <= maxDealPrice && marketTerminalLinked(room.name, o.roomName))
                    .sort((a: any, b: any) => a.price - b.price);
                if (freeCap >= 1000 && reachable.length) {
                    const tmE = room.terminal.store?.[RESOURCE_ENERGY] || 0;
                    for (const o of reachable.slice(0, 10)) {
                        let amt = Math.min(o.amount, target - energyCnt, Math.floor(freeCap * 0.9), maxDealAmt);
                        const cost = Game.market.calcTransactionCost ? Game.market.calcTransactionCost(amt, room.name, o.roomName) : 0;
                        if (cost > 0 && cost >= amt) continue;
                        if (cost > tmE && cost > 0) amt = Math.floor(amt * tmE / cost * 0.95);
                        if (amt >= 1000) {
                            const code = Game.market.deal(o.id, amt, room.name);
                            if (code === OK) {
                                const actualCost = Game.market.calcTransactionCost
                                    ? Game.market.calcTransactionCost(amt, room.name, o.roomName) : 0;
                                energyCnt += Math.max(0, amt - actualCost);
                                break;
                            }
                        }
                    }
                }
            }
            const orders = _.values(ownOrders).filter((e: any) => e.remainingAmount > 0
                && e.resourceType === RESOURCE_ENERGY && e.type === ORDER_BUY && e.roomName === room.name);
            // 同房间只保留一个 energy buy 单；历史遗留/重复单会互相干扰计价。
            orders.slice(1).forEach((e: any) => Game.market.cancelOrder(e.id));
            const order = orders[0];
            if (energyCnt >= target) {
                // 房间已经补到目标存量：撤掉剩余买单，避免恢复后继续吃信用点。
                if (order) Game.market.cancelOrder(order.id);
                return;
            }
            if (order) {
                const missing = target - energyCnt;
                // 旧单远大于目标时先撤销，下轮按当前缺口重建，避免 E53S21 升 RCL8 后
                // 继续留着一张 70 万的巨单。
                if (order.remainingAmount > missing * 1.25 + 1000) {
                    Game.market.cancelOrder(order.id);
                } else {
                    if (order.remainingAmount < missing * 0.95) {
                        Game.market.extendOrder(order.id, Math.ceil(missing - order.remainingAmount));
                    }
                    if (desiredPrice > 0 && order.price < desiredPrice * 0.995) {
                        Game.market.changeOrderPrice(order.id, desiredPrice);
                    }
                    return;
                }
            }
            if (!(desiredPrice > 0)) return;
            const amount = Math.max(30000, target - energyCnt);
            Game.market.createOrder({
                type: ORDER_BUY,
                resourceType: RESOURCE_ENERGY,
                price: desiredPrice,
                totalAmount: amount,
                roomName: room.name,
            });
        });
    },

    /**
     * **T0/T1 扫货**：按「完整链」算利润率（含每一级 ops、原料、买卖 5% 费与 CPU 加成），
     * 链利润 ≥ `Memory.marketSettings.scanMarginPct`（默认 1000%，用户 11-12 改）才建单买原料。
     * 隔 500 tick 一次（用户 11-04：隔长时间算一次）；只管挂单不管 deal（deal 吃卖单要付路费）。
     */
    scanUnderpricedCommodities(): void {
        if (!scanUnderpricedDue() || pro.commodityBuysPaused()) return;
        if (Game.market.credits < 1000000) return;
        const tradeRoom = selectCommodityMarketRoom(ManagerRooms.getNormalRoom());
        if (!tradeRoom) return;

        const marginPct = Number(Memory.marketSettings && Memory.marketSettings.scanMarginPct) || 1000;
        // 预热能量价格缓存；实际取价统一走下面的 priceOf/histOf。
        StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY);
        // ops 也是成本：工厂每轮生产消耗 100/floor(1000/cooldown) 点 ops，
        // COMMODITIES.components 只含能量与原料，不计入会高估利润。
        const opsPrice = StrategyMarketPrice.getResTypeHistory(RESOURCE_OPS) || 0;

        // 只买 T0/T1 原料（T1 = 0 级矿压出来的一级品）
        const t01Set = new Set<any>(T0_RES_TYPES.concat(T1_RES_TYPES));
        let cpuPremium = Number(Memory.marketSettings && Memory.marketSettings.chainCpuPremium);
        if (!(cpuPremium >= 0)) cpuPremium = DEFAULT_CHAIN_CPU_PREMIUM;
        const priceOf = (r: any): number => StrategyMarketPrice.getResTypeHistory(r) || 0;
        const histOf = (r: any): number => StrategyMarketPrice.getResTypeHistory(r) || 0.01;
        const results: any[] = [];

        for (const product in COMMODITIES) {
            const recipe: any = (COMMODITIES as any)[product];
            if (!recipe.components) continue;
            // 官方 COMMODITIES 里 level 从 1 开始（bar/T1 为 undefined）：level ≥ 1 才参与核算。
            if (!(recipe.level >= 1)) continue;

            // 产品收入取保守值：min(外部可达买单最高价, 历史均价)，再扣 5% 卖出费（排除自家单与灰尘单）。
            const buyList: any[] = pro.getAllOrdersCacheList(product, ORDER_BUY)
                .filter((o: any) => isValidExternalOrder(o, tradeRoom.name, marketMinQuoteDepth(product, 20)));
            const buyHigh = buyList.length ? buyList.maxBy((o: any) => o.price).price : 0;
            const histSale = histOf(product);
            const salePrice = buyHigh ? (histSale ? Math.min(buyHigh, histSale) : buyHigh) : histSale;
            if (salePrice <= 0) continue;
            const revenue = recipe.amount * salePrice * 0.95;
            if (revenue <= 0) continue;

            // 一条命令递归展开整条链：T0/T1 原料数量 + 其余原料成本 + 每一级的 ops
            const exp = expandCommodityChain(COMMODITIES, product, recipe.amount, priceOf, opsPrice, t01Set);
            if (exp.missing) continue;                    // 链上有缺价原料：利润不可信，跳过
            if (!Object.keys(exp.t01).length) continue;   // 链里没有 T0/T1 原料
            const otherCost = exp.otherCost * 1.05;       // 其余原料含 5% 买入费
            const opsCost = exp.opsCost;
            let t01Cost = 0;
            for (const m in exp.t01) t01Cost += exp.t01[m] * histOf(m) * 1.05;
            const totalCost = (otherCost + t01Cost + opsCost) * (1 + cpuPremium);
            if (!(totalCost > 0)) continue;
            const margin = (revenue - totalCost) / totalCost * 100;
            results.push({ product, margin, revenue, otherCost,
                opsCost, t01: exp.t01, t01Cost });
        }

        // 按利润率降序；两条上限分开算：
        //  - capByComp（建新单）：保持整条链利润率 ≥ marginPct 时的最高原料价；
        //  - beCapByComp（已有单允许的最高价）：盈亏平衡价（利润率 0）。
        // 另有按资源的硬上限 commodityBuyCap（默认无；可用 Memory 显式设置）。
        const buyCaps: any = Object.assign({}, DEFAULT_COMMODITY_BUY_CAP,
            (Memory.marketSettings && Memory.marketSettings.commodityBuyCap) || {});
        results.sort((a: any, b: any) => b.margin - a.margin);
        const capByComp: any = {};
        const beCapByComp: any = {};
        const marginByComp: any = {};
        for (const r of results) {
            // 允许的「原料总成本（含买入费）」：revenue/(1+margin) 为含 CPU 的总成本上限
            const allowedMat = r.revenue / (1 + marginPct / 100) / (1 + cpuPremium) - r.opsCost;
            const beMat = r.revenue / (1 + cpuPremium) - r.opsCost;
            const allMat = r.otherCost + r.t01Cost;
            for (const m in r.t01) {
                const q = r.t01[m];
                if (!(q > 0)) continue;
                const feeUnit = 1.05;
                // 该原料的历史成本从总成本里扣掉，反推它自己的上限
                const beCap = (beMat - (allMat - q * histOf(m) * feeUnit)) / (q * feeUnit);
                if (beCap > (beCapByComp[m] || 0)) beCapByComp[m] = beCap;
                if (r.margin < marginPct) continue;
                const cap = (allowedMat - (allMat - q * histOf(m) * feeUnit)) / (q * feeUnit);
                if (cap > (capByComp[m] || 0)) {
                    capByComp[m] = cap;
                    marginByComp[m] = r.margin;
                }
            }
        }
        // 逐原料建单/纠偏：加全局库存上限与单笔信用点上限，防止无休止囤货或冻结巨额信用点。
        const maxStock = Number(Memory.marketSettings?.scanMaxStock) > 0
            ? Number(Memory.marketSettings.scanMaxStock) : 100000;
        const maxOrderCredits = Number(Memory.marketSettings?.scanMaxOrderCredits) > 0
            ? Number(Memory.marketSettings.scanMaxOrderCredits)
            : Math.min(20000000, Game.market.credits * 0.05);
        const allMyRes = pro.getMyAllRoomRes();
        const scanComps: any = {};
        for (const comp in capByComp) scanComps[comp] = true;
        for (const comp in buyCaps) if (Number(buyCaps[comp]) > 0) scanComps[comp] = true;
        _.values(Game.market.orders).forEach((o: any) => {
            if (o.type === ORDER_BUY && o.remainingAmount > 0 && o.roomName === tradeRoom.name
                && (t01Set.has(o.resourceType) || Number(buyCaps[o.resourceType]) > 0)) {
                scanComps[o.resourceType] = true;
            }
        });
        for (const comp in scanComps) {
            const our = _.values(Game.market.orders).find((o: any) => o.remainingAmount > 0
                && o.resourceType === comp && o.type === ORDER_BUY && o.roomName === tradeRoom.name);
            const chainCap = our ? beCapByComp[comp] : capByComp[comp];
            const resCap = Number(buyCaps[comp]) > 0 ? Number(buyCaps[comp]) : 0;
            // 若已有单在挂但连盈亏平衡上限都 ≤0（已亏损），直接撤掉止损
            if (our && chainCap !== undefined && chainCap <= 0 && !resCap) {
                Game.market.cancelOrder(our.id);
                Logger.log("Market", `[scanUnderpriced] cancel losing ${comp} @ ${our.price.toFixed(2)}`);
                continue;
            }
            const cap = chainCap && resCap ? Math.min(chainCap, resCap) : (chainCap || resCap);
            if (!(cap > 0)) continue;
            // 竞争对手最高买价（严格排除全部自家单、自有房、非终端单、灰尘单）
            const buyList: any[] = pro.getAllOrdersCacheList(comp, ORDER_BUY)
                .filter((o: any) => isValidExternalOrder(o, tradeRoom.name, 100));
            const buyHigh = buyList.length ? buyList.maxBy((o: any) => o.price).price : 0;
            const histPrice = StrategyMarketPrice.getResTypeHistory(comp) || 0.01;
            const decision = commodityBuyDecision(our ? our.price : undefined, buyHigh, histPrice, cap);
            if (decision.action === "none") continue;
            if (decision.action === "recreate") {
                Game.market.cancelOrder(our.id);
                Logger.log("Market", `[scanUnderpriced] recreate ${comp} ${our.price.toFixed(2)} -> ${decision.price.toFixed(2)} (cap ${cap.toFixed(2)})`);
            }
            const openQty = _.values(Game.market.orders)
                .filter((o: any) => o.type === ORDER_BUY && o.resourceType === comp && o.remainingAmount > 0 && (!our || o.id !== our.id))
                .reduce((s: number, o: any) => s + o.remainingAmount, 0);
            const stockLeft = maxStock - (allMyRes[comp] || 0) - openQty;
            const creditCapQty = decision.price > 0 ? Math.floor(maxOrderCredits / decision.price) : 0;
            const totalAmount = Math.min(50000, Math.floor(stockLeft), creditCapQty);
            if (totalAmount < 1000) continue;
            const result = Game.market.createOrder({
                type: ORDER_BUY,
                resourceType: comp,
                price: decision.price,
                totalAmount,
                roomName: tradeRoom.name,
            } as any);
            if (result === OK && decision.action === "create") {
                Logger.log("Market", `[scanUnderpriced] ${comp} buy ${totalAmount} @ ${decision.price.toFixed(2)} (chain margin ${Math.round(marginByComp[comp] || 0)}%)`);
            }
        }
        if (results.length && results[0].margin > marginPct) {
            Logger.log("Market", `[scanUnderpriced] best: ${results[0].product} margin ${Math.round(results[0].margin)}%`);
        }
    },

    /**
     * deposit 基础品（silicon/metal/biomass/mist）与对应 L0 商品（wire/alloy/cell/condensate）
     * 按「净收益比价」二选一处理（`depositL0Quote`）：
     *  · 卖原矿更赚：本房卖原矿（保留 `baseDepositKeep`，默认 10 万，-1 永不卖），并撤掉本房 L0 卖单；
     *  · 合成 L0 卖掉更赚：本房优先把原矿合成 L0 卖（撤掉本房原矿卖单），L0 卖价不低于全成本底线
     *    `floorUnit`（含原矿机会成本与 bar/能量投入），保留 `l0Keep` 周转库存供链上/本房使用。
     */
    autoSellDeposit(room: any): void {
        if (!room.storage || !room.terminal || !room.terminal.my) return;
        if (!marketSlowPass(room)) return;
        const keep = Number(Memory.marketSettings && Memory.marketSettings.baseDepositKeep !== undefined
            ? Memory.marketSettings.baseDepositKeep
            : -1);
        const plan = pro.activeFactoryChain();
        const allMyOrders = _.values(Game.market.orders);
        const ordersOf = (resType: string): any[] => allMyOrders.filter((e: any) => e.remainingAmount > 0
            && e.resourceType === resType && e.type === ORDER_SELL && e.roomName === room.name);
        const cancelAll = (list: any[], reason: string): void => {
            list.forEach((o: any) => {
                if (Game.market.cancelOrder(o.id) === OK)
                    Logger.log("Market", `[cancelDeposit] ${room.name} ${o.resourceType} ${reason} ${o.id}`);
            });
        };
        const refillTerminal = (resType: string): void => {
            const storeCnt = room.storage.store[resType] || 0;
            if (storeCnt <= 0 || room.terminal.store.getFreeCapacity(resType) < 1000) return;
            const carrier = room.creeps("carrier").filter((e: any) => e.isFree() && e.storeEmpty() && e.ticksToLive > 90).head();
            if (!carrier) return;
            const amount = Math.min(storeCnt, room.terminal.store.getFreeCapacity(resType), 20000);
            carrier.addTask([
                UtilsTask.task(room.terminal, "fillRes", undefined, { resType, resCount: amount }),
                UtilsTask.task(room.storage, "carryRes", undefined, { resType, resCount: amount }),
            ]);
        };
        const sellOrdersClean = (resType: string): any[] => {
            const mine = _.values(Game.market.orders).filter((e: any) => e.resourceType === resType && e.type === ORDER_SELL && e.roomName === room.name);
            mine.filter((e: any) => !e.remainingAmount).forEach((e: any) => Game.market.cancelOrder(e.id));
            let active = mine.filter((e: any) => e.remainingAmount > 0);
            if (active.length > 1) {
                active.slice(1).forEach((e: any) => Game.market.cancelOrder(e.id));
                active = [active[0]];
            }
            return active;
        };

        for (const deposit of DEPOSIT_LIST) {
            const l0 = DEPOSIT_TO_L0[deposit];
            const q = pro.depositL0Quote(room, deposit);
            // L0 挂卖只在 shard2 按 metal/alloy 比价策略执行；shard3 等非 shard2 一律不挂 L0 卖单，
            // 并撤掉本房 L0 卖单（L0 如 cell 留作 organism 等高级链原料合成高级品卖更高利润）。
            if (Game.shard.name === "shard2" && q && q.makeL0) {
                cancelAll(ordersOf(deposit), "l0 more profitable or keep<0");
                const l0TargetLocal = plan?.localTargets?.[room.name]?.[l0] || 0;
                const l0Keep = Math.max(L0_WORKING_RESERVE, l0TargetLocal);
                const totalL0 = (room.storage.store[l0] || 0) + (room.terminal.store[l0] || 0);
                const sellL0 = totalL0 - l0Keep;
                if (sellL0 < 100) {
                    cancelAll(ordersOf(l0), "below l0 keep");
                    continue;
                }
                // 先吃扣除路费后仍高于成本底线的可达买单，立即回款。
                if (!room.terminal.cooldown && !room.terminal._send) {
                    const availTerm = Math.min(room.terminal.store[l0] || 0, sellL0);
                    if (availTerm >= 20) {
                        const energyPrice = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY) || 0;
                        let bestOrder: any = null;
                        let bestNet = 0;
                        for (const o of pro.getAllOrdersCacheList(l0, ORDER_BUY)) {
                            if (!(o.amount > 0) || !(o.price > 0) || !isTerminalMarketOrder(o)) continue;
                            if (Game.market.orders[o.id] || Game.rooms[o.roomName]?.my) continue;
                            if (!marketTerminalLinked(room.name, o.roomName)) continue;
                            const amount = Math.min(o.amount, availTerm);
                            const tx = Game.market.calcTransactionCost(amount, room.name, o.roomName);
                            const unitNet = (o.price * amount - tx * energyPrice) / amount;
                            if (unitNet >= q.floorUnit * 1.01 && unitNet > bestNet) {
                                bestNet = unitNet; bestOrder = o;
                            }
                        }
                        if (bestOrder) {
                            const live = Game.market.getOrderById ? Game.market.getOrderById(bestOrder.id) : bestOrder;
                            if (live && live.type === ORDER_BUY && live.resourceType === l0
                                && live.price >= bestOrder.price && live.amount > 0) {
                                let amount = Math.min(live.amount, availTerm);
                                let tx = Game.market.calcTransactionCost(amount, room.name, live.roomName);
                                const termE = room.terminal.store[RESOURCE_ENERGY] || 0;
                                if (tx > termE && tx > 0) amount = Math.floor(amount * termE / tx * 0.95);
                                tx = Game.market.calcTransactionCost(amount, room.name, live.roomName);
                                if (amount >= 20 && tx <= termE && (amount * live.price - tx * energyPrice) / amount >= q.floorUnit) {
                                    if (Game.market.deal(live.id, amount, room.name) === OK) {
                                        Logger.log("Market", `[dealL0] ${room.name} ${l0} ${amount} @net ${bestNet.toFixed(2)} (> floor ${q.floorUnit.toFixed(1)})`);
                                        return;
                                    }
                                }
                            }
                        }
                    }
                }
                const active = sellOrdersClean(l0);
                refillTerminal(l0);
                // 挂单成交要扣 5% 挂单费：底价必须至少为 floorUnit / 0.95 * 1.02（原 *1.02 扣费后倒亏 3.1%）。
                const l0ListFloor = q.floorUnit / 0.95;
                const l0TargetPrice = Math.round(Math.max(l0ListFloor * 1.02, pro.getMineralSellPrice(l0)) * 1000) / 1000;
                if (active.length === 1) {
                    const ord = active[0];
                    if (ord.price < l0ListFloor || l0TargetPrice > ord.price * 1.05) {
                        const deltaFee = Math.max(0, l0TargetPrice - ord.price) * ord.remainingAmount * 0.05;
                        if (Game.market.credits >= deltaFee * 4 && Game.market.changeOrderPrice) {
                            Game.market.changeOrderPrice(ord.id, l0TargetPrice);
                        }
                    }
                } else if (!active.length && sellL0 >= 1000) {
                    const code = Game.market.createOrder({
                        type: ORDER_SELL, resourceType: l0 as MarketResourceConstant, price: l0TargetPrice, totalAmount: sellL0, roomName: room.name,
                    });
                    if (code === OK) {
                        const created = _.values(Game.market.orders).find((o: any) => o.resourceType === l0
                            && o.type === ORDER_SELL && o.roomName === room.name && o.price === l0TargetPrice && o.remainingAmount > 0);
                        if (created) { Memory.l0AutoSellIds = Memory.l0AutoSellIds || {}; Memory.l0AutoSellIds[created.id] = Game.time; }
                        Logger.log("Market", `[sellL0] ${room.name} ${l0} ${sellL0} @ ${l0TargetPrice} (floor net ${q.floorUnit.toFixed(1)}, raw net ${q.rawNetUnit.toFixed(1)})`);
                    }
                }
                continue;
            }

            // 原矿更赚或非 shard2：撤掉本房 L0 卖单（非 shard2 只撤本策略单与 cell 卖单，保留手动其它单）。
            const tracked = Memory.l0AutoSellIds || {};
            const l0Cancel = Game.shard.name !== "shard2"
                ? ordersOf(l0).filter((o: any) => tracked[o.id] || o.resourceType === RESOURCE_CELL)
                : ordersOf(l0);
            cancelAll(l0Cancel, Game.shard.name !== "shard2" ? "no L0 sell off-shard2" : "raw more profitable");
            if (keep < 0) {
                // 用户确认不单卖原矿：撤掉存量原矿卖单，全部留给 L5 合成链
                cancelAll(ordersOf(deposit), "keep<0 no raw deposit sell");
                continue;
            }
            const total = (room.storage.store[deposit] || 0) + (room.terminal.store[deposit] || 0);
            const sellAmount = total - keep;
            if (sellAmount < 100) {
                cancelAll(ordersOf(deposit), "below keep");
                continue;
            }
            // 原矿溢出先吃净价 >= 历史均价*0.95 的可达买单（免 5% 挂单费立即回款）
            if (!room.terminal.cooldown && !room.terminal._send) {
                const availTerm = Math.min(room.terminal.store[deposit] || 0, sellAmount);
                if (availTerm >= 100) {
                    const energyPrice = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY) || 0;
                    const rawFloor = Math.max((StrategyMarketPrice.getResTypeHistory(deposit) || 0) * 0.95, 0.01);
                    let bestOrder: any = null;
                    let bestNet = 0;
                    for (const o of pro.getAllOrdersCacheList(deposit, ORDER_BUY)) {
                        if (!isValidExternalOrder(o, room.name, 100)) continue;
                        const amount = Math.min(o.amount, availTerm);
                        const tx = Game.market.calcTransactionCost(amount, room.name, o.roomName);
                        const unitNet = (o.price * amount - tx * energyPrice) / amount;
                        if (unitNet >= rawFloor && unitNet > bestNet) {
                            bestNet = unitNet; bestOrder = o;
                        }
                    }
                    if (bestOrder) {
                        const live = Game.market.getOrderById ? Game.market.getOrderById(bestOrder.id) : bestOrder;
                        if (live && live.type === ORDER_BUY && live.resourceType === deposit
                            && live.price >= bestOrder.price && live.amount >= 100) {
                            let amount = Math.min(live.amount, availTerm);
                            let tx = Game.market.calcTransactionCost(amount, room.name, live.roomName);
                            const termE = room.terminal.store[RESOURCE_ENERGY] || 0;
                            if (tx > termE - 2000 && tx > 0) amount = Math.floor(amount * Math.max(0, termE - 2000) / tx);
                            tx = Game.market.calcTransactionCost(amount, room.name, live.roomName);
                            if (amount >= 100 && tx <= termE - 2000 && (amount * live.price - tx * energyPrice) / amount >= rawFloor) {
                                if (Game.market.deal(live.id, amount, room.name) === OK) {
                                    Logger.log("Market", `[dealDeposit] ${room.name} ${deposit} ${amount} @net ${bestNet.toFixed(2)}`);
                                    return;
                                }
                            }
                        }
                    }
                }
            }
            const active = sellOrdersClean(deposit);
            refillTerminal(deposit);
            const rawPrice = pro.getMineralSellPrice(deposit);
            if (active.length === 1) {
                const ord = active[0];
                if (rawPrice > ord.price * 1.1 && Game.market.changeOrderPrice) {
                    const deltaFee = (rawPrice - ord.price) * ord.remainingAmount * 0.05;
                    if (Game.market.credits >= deltaFee * 4) Game.market.changeOrderPrice(ord.id, rawPrice);
                }
            } else if (!active.length) {
                const code = Game.market.createOrder({
                    type: ORDER_SELL, resourceType: deposit as MarketResourceConstant, price: rawPrice, totalAmount: sellAmount, roomName: room.name,
                });
                if (code === OK) Logger.log("Market", `[sellDeposit] ${room.name} ${deposit} ${sellAmount} @ ${rawPrice}`);
            }
        }
    },

    /**
     * 尝试按「含路费单价 ≤ maxPrice」直接 deal 最便宜卖单；成功返回 true。
     * 用 `Game.market.dealed` 记已成交单，避免同一 tick 反复吃同一张单
     * （吃空后剩余量不变会重复调用）。
     */
    buySome(room: any, resType: any, maxPrice: any, maxCnt = 10000): any {
        const market: any = Game.market;
        if (!room?.terminal?.my || room.terminal.cooldown || room.terminal._send) return undefined;
        if (!(maxPrice > 0) || !(maxCnt > 0)) return undefined;
        if (!market.dealed) market.dealed = {};
        const sellList: any[] = pro.getAllOrdersCacheList(resType, ORDER_SELL);
        let minPrice = 1e300;
        let minOrder: any;
        const energyPrice = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY);
        const termE = room.terminal.store?.[RESOURCE_ENERGY] ?? Infinity;
        const freeCap = room.terminal.store?.getFreeCapacity ? room.terminal.store.getFreeCapacity(resType) : Infinity;
        if (freeCap < 1) return undefined;
        for (const order of sellList) {
            if (market.dealed[order.id]) continue;
            if (!isValidExternalOrder(order, room.name, 1)) continue;
            const a = Math.min(order.amount, maxCnt, freeCap);
            if (!(a > 0)) continue;
            const energyNeed = market.calcTransactionCost(a, room.name, order.roomName);
            if (termE - energyNeed < 2000) continue;
            const price = (energyNeed * energyPrice + a * order.price) / a;
            if (price < minPrice) {
                minOrder = order;
                minPrice = price;
            }
        }
        if (minOrder && minPrice <= maxPrice) {
            let buyAmount = Math.min(minOrder.amount, maxCnt, freeCap);
            const tx = market.calcTransactionCost(buyAmount, room.name, minOrder.roomName);
            if (tx > termE - 2000 && tx > 0) {
                buyAmount = Math.floor(buyAmount * Math.max(0, termE - 2000) / tx);
            }
            if (buyAmount < 1) return undefined;
            const code = market.deal(minOrder.id, buyAmount, room.name);
            if (code === OK) {
                Logger.log("Market", "buy some: ", resType, buyAmount, minPrice, minOrder.id, code, room.name);
                market.dealed[minOrder.id] = true;
                return true;
            }
        }
        return undefined;
    },

    /**
     * **不再买 power**（用户 2026-10-08 指示）：这里反过来做收敛，撤掉账号下所有 power 买单。
     * `Game.market.orders` 只含自己的单，远期历史遗留或将来误建的单都会被这条常规路径清掉。
     */
    autoBuyPower(): void {
        _.values(Game.market.orders).forEach((e: any) => {
            if (e.type !== ORDER_BUY || !e.remainingAmount || e.resourceType !== RESOURCE_POWER) return;
            Game.market.cancelOrder(e.id);
        });
    },

    /**
     * 按「外部最高买价 + 小幅加价」为缺货房挂买单（受 priceCap 价格封顶与 globalCap 全局存量封顶约束）。
     * 只改自己的买单、价格显著变动才 changeOrderPrice（抬价按增量收 5% 信用点）。
     */
    /**
     * 房间 ops 不足（总量低于目标）时从市场卖单直接 deal 补齐。
     * 不受 80k storage 能量门槛和全局 ops 持仓上限影响，只有 terminal 能量能付运费、
     * 信用点足够、单价不超过 opsBuyMaxPrice 才买；每次最多成交 3 单。
     */
    autoBuyRoomOps(room: any): boolean {
        const ms = Memory.marketSettings || {};
        if (ms.opsBuyEnabled === false) return false;
        if (!room || !room.my || !room.terminal || !room.terminal.my) return false;
        const terminal = room.terminal;
        if (typeof terminal.isActive === "function" && !terminal.isActive()) return false;
        if (terminal.cooldown || terminal._send) return false;
        let gap = opsBuyTarget() - StationCarry.roomMassStoreCnt(room, RESOURCE_OPS);
        if (gap <= 0) return false;
        const freeCap = terminal.store.getFreeCapacity ? terminal.store.getFreeCapacity(RESOURCE_OPS) : 0;
        gap = Math.min(gap, freeCap, 10000);
        if (gap < 1) return false;
        if (Game.market.credits < 100000) return false;
        let termE = terminal.store[RESOURCE_ENERGY] || 0;
        if (termE <= 2000) return false;
        const maxPrice = opsBuyMaxPrice();
        const energyPrice = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY) || 0;
        const sellList: any[] = pro.getAllOrdersCacheList(RESOURCE_OPS, ORDER_SELL) || [];
        const dealed: any = (Game.market as any)._dealedOrder || ((Game.market as any)._dealedOrder = {});
        const candidates: any[] = [];
        for (const order of sellList) {
            if (!order || dealed[order.id] || !isValidExternalOrder(order, room.name, 1)) continue;
            if (!(order.price > 0) || order.price > maxPrice) continue;
            const maxA = Math.min(order.amount, gap, 10000);
            if (maxA < 1) continue;
            const txUnit = pro.getTxCostUnit(room.name, order.roomName);
            const effective = order.price + txUnit * energyPrice;
            if (effective > maxPrice) continue;
            candidates.push({ order, maxA, txUnit, effective });
        }
        if (!candidates.length) return false;
        candidates.sort((a: any, b: any) => a.effective - b.effective || b.maxA - a.maxA);
        let bought = 0;
        let deals = 0;
        for (const c of candidates) {
            if (gap < 1 || deals >= 3) break;
            if (dealed[c.order.id]) continue;
            let amount = Math.min(c.maxA, gap);
            const tx = c.txUnit * amount;
            if (tx > termE - 2000) amount = c.txUnit > 0 ? Math.floor((termE - 2000) / c.txUnit) : amount;
            if (amount < 1) continue;
            const code = Game.market.deal(c.order.id, amount, room.name);
            if (code === OK) {
                Logger.log("Market", "buy ops: ", amount, c.effective.toFixed(1), c.order.id, room.name, "(need " + gap + ")");
                dealed[c.order.id] = true;
                gap -= amount;
                termE -= c.txUnit * amount;
                bought += amount;
                deals++;
            }
        }
        return bought > 0;
    },

    autoBuySome(resType: any, buyCnt = 6000, priceCap?: number, globalCap?: number): void {
        const normalRooms = ManagerRooms.getNormalRoom();
        const myRoomSet = new Set(normalRooms.map((e: any) => e.name));
        const myBuyRemain: any = {};
        let totalOpenBuy = 0;
        _.values(Game.market.orders).forEach((e: any) => {
            if (e.type !== ORDER_BUY || !e.remainingAmount || e.resourceType !== resType) return;
            if (!myRoomSet.has(e.roomName)) return;
            myBuyRemain[e.roomName] = (myBuyRemain[e.roomName] || 0) + e.remainingAmount;
            totalOpenBuy += e.remainingAmount;
        });
        const hist = StrategyMarketPrice.getResTypeHistory(resType) || 0;
        const energyHist = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY) || 0;
        const extMaxBuy = StrategyMarket.getAllOrdersCacheList(resType, ORDER_BUY)
            .filter((e: any) => isValidExternalOrder(e, undefined, 100))
            .map((e: any) => e.price).maxBy((e: any) => e) || 0;
        const bump = Math.min(energyHist * 0.05, hist > 0 ? hist * 0.05 : energyHist * 0.05, 1);
        let maxPrice = extMaxBuy + bump;
        if (priceCap !== undefined && priceCap > 0) maxPrice = Math.min(maxPrice, priceCap);
        if (!(maxPrice > 0)) return;
        if (!pro.commodityBuysPaused()) {
            _.values(Game.market.orders).forEach((e: any) => {
                if (e.type !== ORDER_BUY || !e.remainingAmount || e.resourceType !== resType) return;
                if (priceCap !== undefined && priceCap > 0 && e.price >= priceCap) return;
                if (Math.abs(e.price - maxPrice) < Math.max(0.01, e.price * 0.01)) return;
                if (maxPrice > e.price && Game.market.credits < (maxPrice - e.price) * e.remainingAmount * 0.05 * 4) return;
                Game.market.changeOrderPrice(e.id, maxPrice);
            });
        }
        if (pro.commodityBuysPaused()) return;
        let globalLeft = Infinity;
        if (globalCap !== undefined && globalCap > 0) {
            const globalHave = normalRooms.map((e: any) => StationCarry.roomMassStoreCnt(e, resType)).sum();
            globalLeft = Math.floor(globalCap - globalHave - totalOpenBuy);
            if (globalLeft < 100) return;
        }
        normalRooms.filter((e: any) => !myBuyRemain[e.name] && e.terminal && e.terminal.my).forEach((room: any) => {
            if (globalLeft < 100) return;
            const resCnt = StationCarry.roomMassStoreCnt(room, resType);
            if (resCnt <= 3000) {
                const amt = Math.min(buyCnt, globalLeft);
                const dealCap = priceCap !== undefined && priceCap > 0 ? Math.min(maxPrice * 1.05, priceCap * 1.05) : maxPrice * 1.05;
                const isBuy = pro.buySome(room, resType, dealCap, amt);
                if (!isBuy) Game.market.createOrder({
                    type: ORDER_BUY,
                    resourceType: resType,
                    price: maxPrice,
                    totalAmount: amt,
                    roomName: room.name,
                });
                globalLeft -= amt;
            }
        });
    },

    /** 统一的基础矿物全局目标需求（autoBuyMineral 与 autoSellMineral 共用同一条线，彻底消除自买自卖）。 */
    mineralTargetNeed(resType: string): number {
        const normalRooms = ManagerRooms.getNormalRoom();
        const labRooms: any[] = StationHive.isEnergyAbundant()
            ? normalRooms.filter((e: any) => e.memory?.stationLab?.centerLabs?.length >= 2)
            : [];
        let labNeed = 0;
        if (labRooms.length) {
            const hold = global.BOOST_RES_HOLD || {};
            for (const prod in hold) {
                const comps = (global.LAB_REACTIONS && global.LAB_REACTIONS[prod]) || [];
                if (comps[0] === resType || comps[1] === resType) labNeed += hold[prod] / 2;
            }
            labNeed = Math.min(labNeed, 300000);
        }
        return normalRooms.length * 6000 + 10000 + labNeed;
    },

    /**
     * 基础矿物买入：全局存量 < mineralTargetNeed(resType) 才买，定价以历史均价为锚封顶，
     * 并在多房缺货时分摊剩余缺口（不给每个缺货房重复下满额 3 万单）。
     * bar 仅在链需求缺口或 OPF 房库存不足时补买，且严格传入 priceCap 与 globalCap。
     */
    autoBuyMineral(resType: any): void {
        const normalRooms = ManagerRooms.getNormalRoom();
        if (!global._resCnt) global._resCnt = { tick: -1 };
        if (global._resCnt.tick !== Game.time || global._resCnt[resType] == null) {
            global._resCnt[resType] = normalRooms.map((e: any) => StationCarry.roomMassStoreCnt(e, resType)).sum();
            global._resCnt.tick = Game.time;
        }
        const need = pro.mineralTargetNeed(resType);
        const labRooms = StationHive.isEnergyAbundant()
            ? normalRooms.filter((e: any) => e.memory?.stationLab?.centerLabs?.length >= 2) : [];
        if (global._resCnt[resType] >= need) return;

        const myRoomSet = new Set(normalRooms.map((e: any) => e.name));
        const myBuyRemain: any = {};
        let totalOpenBuy = 0;
        _.values(Game.market.orders).forEach((e: any) => {
            if (e.type !== ORDER_BUY || !e.remainingAmount || e.resourceType !== resType) return;
            if (!myRoomSet.has(e.roomName)) return;
            myBuyRemain[e.roomName] = (myBuyRemain[e.roomName] || 0) + e.remainingAmount;
            totalOpenBuy += e.remainingAmount;
        });
        const hist = StrategyMarketPrice.getResTypeHistory(resType) || 0;
        const energyHist = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY) || 0;
        const extMaxBuy = StrategyMarket.getAllOrdersCacheList(resType, ORDER_BUY)
            .filter((e: any) => isValidExternalOrder(e, undefined, 100))
            .map((e: any) => e.price).maxBy((e: any) => e) || 0;
        // 避免无封顶 +0.1*energy 抬价（energy 50~80 时会把便宜矿抬高 +5~8 cr）
        const bump = Math.min(energyHist * 0.05, hist > 0 ? hist * 0.05 : energyHist * 0.05, 1);
        let maxPrice = extMaxBuy + bump;
        if (need > normalRooms.length * 6000 + 10000 && global._resCnt[resType] < labRooms.length * 6000 && hist > 0) {
            maxPrice = Math.max(maxPrice, hist * 0.95);
        }
        if (hist > 0) maxPrice = Math.min(maxPrice, hist * 1.1);
        if (!(maxPrice > 0)) return;
        _.values(Game.market.orders).forEach((e: any) => {
            if (e.type !== ORDER_BUY || !e.remainingAmount || e.resourceType !== resType) return;
            if (Math.abs(e.price - maxPrice) < Math.max(0.01, e.price * 0.01)) return;
            Game.market.changeOrderPrice(e.id, maxPrice);
        });

        if (pro.commodityBuysPaused()) return;

        let remainingDeficit = Math.floor(need - global._resCnt[resType] - totalOpenBuy);
        normalRooms.filter((e: any) => e.terminal && e.terminal.my).forEach((room: any) => {
            if (remainingDeficit < 500 || myBuyRemain[room.name] > 0) return;
            const resCnt = StationCarry.roomMassStoreCnt(room, resType);
            if (resCnt <= 6000) {
                const amt = Math.min(remainingDeficit, 30000);
                const isBuy = pro.buySome(room, resType, maxPrice * 1.05, amt);
                if (!isBuy) Game.market.createOrder({
                    type: ORDER_BUY,
                    resourceType: resType,
                    price: maxPrice,
                    totalAmount: amt,
                    roomName: room.name,
                });
                remainingDeficit -= amt;
            }
        });

        // 能量充裕且工厂链/OPF 确实需要该 bar 时才小批补买，严格受 bar 合成成本与全局库存上限约束。
        if (StationHive.isEnergyAbundant()) {
            const barResType = COMPRESS_BAR_MAP[resType];
            const plan = pro.activeFactoryChain();
            const opfRooms = global.StrategyFactoryPowerCreep?.getPowerFactoryLevel
                ? normalRooms.filter((r: any) => (StrategyFactoryPowerCreep.getPowerFactoryLevel(r) || 0) > 0).length : 0;
            const needBar = (plan?.needBars?.[barResType] || 0) > 0 || opfRooms > 0;
            if (barResType && needBar) {
                const barPriceCap = (maxPrice * 5 + 2 * energyHist) / 1.05; // 计入 5% 创建费，保证买入不贵于自压
                const barGlobalCap = Math.max(3000, opfRooms * 1500, plan?.needBars?.[barResType] || 0);
                StrategyMarket.autoBuySome(barResType, 3000, barPriceCap, barGlobalCap);
            }
        }
    },

    /**
     * pixel 买单维护（当前调用点已注释，保留接口）：credits ≥ 5000 万才参与，
     * 市场买单价超过 credits/10 万就不跟；抬价 = 与对手价差的 1.414 倍（上限 100），
     * 再加随机量，避免被别人盯着跟价。
     */
    autoBuyPixel(): void {
        if (Game.market.credits < global.MIN_PIXEL_HAS_CR) return;// 如果没什么钱的时候不买
        const myMax = _.values(Game.market.orders)
            .filter((e: any) => e.remainingAmount <= 100 && e.remainingAmount > 0 && e.resourceType === PIXEL)
            .maxBy((e: any) => e.price);
        const marketMax = Game.market.getAllOrders({ type: ORDER_BUY, resourceType: PIXEL } as any)
            .filter((e: any) => e.id !== (myMax ? myMax.id : null) && e.amount).maxBy((e: any) => e.price);
        const maxPrice = Game.market.credits / 100000;
        if (marketMax && marketMax.price > maxPrice) return;// 如果价格太高不买
        if (myMax && !marketMax) return;// 如果只剩下自己的订单不做操作
        if (!marketMax) return;// 市场完全没有 pixel 买单时（源注释：当前为死代码，
        // 一旦重新启用：myMax 与 marketMax 同空会在下行 marketMax.price 抛错）
        const gap = Math.min(Math.max(0, (marketMax.price || 0) - (pro.lastPixelPrice || marketMax.price)) * 1.414, 100);
        if (!myMax || myMax.price <= (marketMax.price || 0) + gap + 0.01) {// 如果自己是最高价不改价格
            const price = (marketMax ? marketMax.price : 0) + gap + Math.random() * gap + 0.001;
            if (myMax) {
                Game.market.changeOrderPrice(myMax.id, price);
            } else {
                Game.market.createOrder({
                    type: ORDER_BUY,
                    resourceType: PIXEL,
                    price, totalAmount: 13,
                } as any);
            }
        }
        pro.lastPixelPrice = (marketMax.price || 0);
    },

    /**
     * 手动挂卖单（add by an_w）：不传 resType/amount/price 时按房内最大库存自动填；
     * 价格默认历史均价 ×1.1，返回 createOrder 的返回码。
     */
    sell(roomName: any, price: any, resType: any, amount: any): any {
        const room: any = Game.rooms[roomName];
        if (!room || !room.terminal || !room.terminal.my) return undefined;
        if (resType === RESOURCE_ENERGY && isGclRoom(room)) return undefined;
        if (!resType) {
            resType = Object.keys(room.terminal.store).filter((e: any) => e !== RESOURCE_ENERGY).maxBy((e: string) => room.storage.store[e]);
        }
        if (!amount) {
            amount = room.storage.store[resType] > 50000 ? 50000 : room.terminal.store[resType] / 2;
        }
        if (!price) {
            price = StrategyMarketPrice.getResTypeHistory(resType) * 1.1;
        }
        const code = Game.market.createOrder({
            type: ORDER_SELL,
            resourceType: resType,
            price,
            totalAmount: amount,
            roomName,
        });
        return code;
    },

    /**
     * 单资源卖单维护：同房同资源只留一张卖单，而存量 ≥ 60 万才卖、< 60 万就撤单。
     * 能量：超量越多折扣越大（最高 25%），但不低于历史均价 85% 且不低于 2（防互相破价）；
     * 不主动砸盘，价格低于他人最低卖单时贴单，且封顶历史均价×3（防被异常买单带飞）。
     * 其他资源直接按历史均价挂。返回当前挂单价。
     */
    autoSell(resType: any, room: any): any {
        // GCL 房永不卖能量：撤掉残留能量卖单并拒绝挂新单
        if (resType === RESOURCE_ENERGY && isGclRoom(room)) {
            for (const o of _.values(Game.market.orders) as any[]) {
                if (o && o.type === ORDER_SELL && o.resourceType === RESOURCE_ENERGY && o.roomName === room.name) {
                    Game.market.cancelOrder(o.id);
                }
            }
            return undefined;
        }
        // 能量：RCL<8 的房间（升级/恢复期）不自动卖能量，保证升级能源不流失
        if (resType === RESOURCE_ENERGY && room.level < 8) return undefined;
        // 获取该房间该资源类型的所有售卖订单
        let orders = _.values(Game.market.orders).filter((e: any) =>
            e.remainingAmount > 0 &&
            e.resourceType === resType &&
            e.type === ORDER_SELL &&
            e.roomName === room.name
        );

        // 如果订单数量超过1个，取消所有订单
        if (orders.length > 1) {
            orders.forEach((e: any) => {
                Game.market.cancelOrder(e.id);
                Logger.log("Market", `[cancel] ${room.name} ${resType} order ${e.id}`);
            });
            // 取消后重新获取订单（数量应该为0）
            orders = [];
        }

        // 计算价格：先取房间中该资源的存量
        const resCnt = StationCarry.roomMassStoreCnt(room, resType);
        let maxPrice: number;
        if (resType === RESOURCE_ENERGY) {
            // 能量卖价：超量越多折扣越大（最高 25%），但设硬底价防止与别人互相破价
            const buyOrders: any[] = pro.getAllOrdersCacheList(RESOURCE_ENERGY, ORDER_BUY);
            // 他人卖单（排除自己的订单），用于"贴单不砸盘"
            const sellOrders: any[] = pro.getAllOrdersCacheList(RESOURCE_ENERGY, ORDER_SELL)
                .filter((e: any) => !Game.market.orders[e.id]);
            const historyAvg = StrategyMarketPrice.getResTypeHistory(resType) || 0;

            // 参考价：市场最高买价优先，无买价时用历史均价。但买价可能被异常高单
            // （如 680 的能量买单）污染，必须以历史均价为锚：不超过均价的 3 倍。
            let reference = buyOrders.length > 0 ? _.max(buyOrders, "price").price : historyAvg;
            if (historyAvg > 0 && reference > historyAvg * 3) reference = historyAvg * 3;
            if (reference <= 0) reference = historyAvg;
            // 他人最低卖价（若有），用于"贴单不砸盘"
            const lowestSell = sellOrders.length > 0 ? sellOrders.minBy((e: any) => e.price).price : undefined;
            const excess = Math.max(0, resCnt - 400000);
            const discount = Math.min(0.25, excess / 2000000 * 0.25);
            maxPrice = Math.max(reference * (1 - discount), 0.001);

            // 不主动破价：计算价低于他人最低卖单时贴单价，但同样封顶历史均价×3，
            // 绝不让我们的卖单跟着市场噪音飞到天价
            if (lowestSell !== undefined && maxPrice < lowestSell) {
                const cap = historyAvg > 0 ? historyAvg * 3 : lowestSell;
                maxPrice = Math.min(lowestSell, cap);
            }
            // 硬底价：不低于历史均价的 85%（且不低于 2），防止双方互踩导致价格无限下跌
            maxPrice = Math.max(maxPrice, historyAvg * 0.85, 2);
        } else {
            // 其他资源使用历史价格
            maxPrice = StrategyMarketPrice.getResTypeHistory(resType) || 0.1;
        }

        // 检查是否需要创建/修改订单
        if (resCnt >= 600000) {
            // 资源充足，需要确保有一个售卖订单
            if (orders.length === 1) {
                // 只有一个订单，修改价格
                const order = orders[0];
                Game.market.changeOrderPrice(order.id, maxPrice);
                Logger.log("Market", `[update] ${room.name} ${resType} order ${order.id} price to ${maxPrice}`);
            } else if (orders.length === 0) {
                // 没有订单，创建新订单
                const sellAmount = resCnt - 400000;
                if (sellAmount > 0) {
                    const result = Game.market.createOrder({
                        type: ORDER_SELL,
                        resourceType: resType,
                        price: maxPrice,
                        totalAmount: sellAmount,
                        roomName: room.name,
                    });
                    if (result === OK) {
                        Logger.log("Market", `[sell] ${room.name} ${resType} ${sellAmount} with price ${maxPrice}`);
                    } else {
                        Logger.log("Market", `[error] Failed to create order in ${room.name} for ${resType}, error: ${result}`);
                    }
                }
            }
            // 如果 orders.length > 1 的情况已经在前面处理了
        } else {
            // 资源不足，如果有订单则取消
            if (orders.length > 0) {
                orders.forEach((e: any) => {
                    Game.market.cancelOrder(e.id);
                    Logger.log("Market", `[cancel] ${room.name} ${resType} order ${e.id} due to insufficient resources`);
                });
            }
        }

        // 返回当前价格，供其他函数使用
        return maxPrice;
    },

    /**
     * 基础矿物挂卖：每房保留 `Memory.marketSettings.mineralKeep`（默认 2 万）后挂 surplus。
     * 按 marketSlowPass 每房约 80 tick 一次（7 种矿物 × 订单查询是 CPU 大头）；
     * 全局存量不足「每房 6000 + 1 万」时不卖，避免卖出后又触发 autoBuyMineral 自买自卖。
     * 存量回落到保留量以下会撤掉残留卖单（撤单用 <=，建单要求 > keep 且 ≥1000，不会抖动）。
     */
    autoSellMineral(room: any): void {
        if (!room.storage || !room.terminal || !room.terminal.my) return;
        // 基础矿物：采集侧已无存量上限（station_minetral 0.78.217 改「有矿就采」），
        // 多余的矿物在这里直接挂卖单泄压。
        const sellable = BASIC_MARKET_MINERALS;
        // 每房保留量（用户 2026-11-07：「多余的 mineral 直接挂卖单售卖 >20k」）：
        // 历史 30000（太容易边采边卖）→ 150000（采集侧有 20k 上限）→ 20000（采集侧已不限量）。
        const keep = mineralSellReserve();
        for (const resType of sellable) {
            const storeCnt = room.storage.store[resType] || 0;
            const termCnt = room.terminal.store[resType] || 0;
            const total = storeCnt + termCnt;
            if (total <= keep) {
                // 存量回落到保留量以下：把本房残留卖单撤掉，否则旧单继续成交、矿物被卖到 keep 以下。
                const belowKeep = _.values(Game.market.orders).filter((e: any) =>
                    e.resourceType === resType && e.type === ORDER_SELL
                    && e.roomName === room.name && e.remainingAmount > 0);
                belowKeep.forEach((e: any) => {
                    Game.market.cancelOrder(e.id);
                    Logger.log("Market", `[cancel] ${room.name} ${resType} below keep ${e.id}`);
                });
                continue;
            }
            // 全局存量不足买入线时保留，避免卖出后又触发 autoBuyMineral 自买自卖
            if (!global._resCnt) global._resCnt = { tick: -1 };
            if (global._resCnt.tick !== Game.time) {
                global._resCnt.tick = Game.time;
                for (const r of sellable) global._resCnt[r] = ManagerRooms.getNormalRoom().map((e: any) => StationCarry.roomMassStoreCnt(e, r)).sum();
            }
            // autoBuyMineral 也会写 global._resCnt；它只填当次轮到的资源，
            // 当前资源缺失时单独补算，避免因此跳过本可卖出的矿物。
            if (global._resCnt[resType] == null) {
                global._resCnt[resType] = ManagerRooms.getNormalRoom().map((e: any) => StationCarry.roomMassStoreCnt(e, resType)).sum();
            }
            if ((global._resCnt[resType] || 0) < pro.mineralTargetNeed(resType)) continue;
            const sellAmount = total - keep;
            // 清理已完全成交的残留订单（remainingAmount = 0），防止占位/重复挂单
            const myOrders = _.values(Game.market.orders).filter((e: any) =>
                e.resourceType === resType && e.type === ORDER_SELL && e.roomName === room.name);
            myOrders.filter((e: any) => !e.remainingAmount).forEach((e: any) => {
                Game.market.cancelOrder(e.id);
                Logger.log("Market", `[cancel] ${room.name} ${resType} spent order ${e.id}`);
            });
            let orders = myOrders.filter((e: any) => e.remainingAmount > 0);
            if (orders.length > 1) {
                // 只保留一张卖单，取消多余的
                orders.slice(1).forEach((e: any) => {
                    Game.market.cancelOrder(e.id);
                    Logger.log("Market", `[cancel] ${room.name} ${resType} extra order ${e.id}`);
                });
                orders = [orders[0]];
            }
            // 持续补货 terminal：卖单成交从 terminal 扣货，storage 有矿就搬过去。
            // terminal 空间被 balanceTerminalResource 的各资源 3000 占满时，
            // 先把一种其他矿物搬回 storage，腾位置给待卖矿物。
            if (storeCnt > 0) {
                const carrier = room.creeps("carrier").filter((e: any) => e.isFree() && e.storeEmpty() && e.ticksToLive > 90).head();
                if (carrier) {
                    if (room.terminal.store.getFreeCapacity(resType) < 1000) {
                        // 找一个非 energy 非本资源的 terminal 存量搬回 storage 腾位
                        const victim = _.keys(room.terminal.store).find((r: any) => r !== RESOURCE_ENERGY && r !== resType
                            && (room.terminal.store[r] || 0) > 0);
                        if (victim && room.storage.store.getFreeCapacity(victim) > 0) {
                            const amount = Math.min(room.terminal.store[victim], room.storage.store.getFreeCapacity(victim), 3000);
                            carrier.addTask([
                                UtilsTask.task(room.storage, "fillRes", undefined, { resType: victim, resCount: amount }),
                                UtilsTask.task(room.terminal, "carryRes", undefined, { resType: victim, resCount: amount }),
                            ]);
                        }
                    } else {
                        const amount = Math.min(storeCnt, room.terminal.store.getFreeCapacity(resType), 20000);
                        carrier.addTask([
                            UtilsTask.task(room.terminal, "fillRes", undefined, { resType, resCount: amount }),
                            UtilsTask.task(room.storage, "carryRes", undefined, { resType, resCount: amount }),
                        ]);
                    }
                }
            }
            // 一次挂足量卖单：挂单量 = 全部可卖量（像能量卖单一样不管 terminal 现存量，
            // terminal 由上面的搬运任务持续补货）。
            if (orders.length === 0 && sellAmount >= 1000) {
                const price = pro.getMineralSellPrice(resType);
                const code = Game.market.createOrder({
                    type: ORDER_SELL,
                    resourceType: resType,
                    price,
                    totalAmount: sellAmount,
                    roomName: room.name,
                } as any);
                if (code === OK) Logger.log("Market", `[sellMineral] ${room.name} ${resType} ${sellAmount} @ ${price}`);
            }
        }
    },

    /**
     * 房间 power 超过每房保留线（默认 15 万）时自动挂卖 excess：
     *  - 只动本房自己的 power 卖单，同房同资源只留一张；回落到保留线以下立即撤单；
     *  - 价格按历史均价/最高买价/最低卖价综合定价，不砸盘也不追异常天价；
     *  - 挂单后把 storage 里的 excess 搬到 terminal，保证买家成交时有货可扣。
     * 开关/阈值：Memory.marketSettings.powerSellEnabled / powerSellKeep / powerSellMinAmount /
     * powerSellPremium（默认 1）/ powerSellMinPrice。
     */
    autoSellPower(room: any): void {
        if (!room || !room.storage || !room.terminal || !room.terminal.my) return;
        const ms: any = Memory.marketSettings || {};
        if (ms.powerSellEnabled === false) return;
        const keep = powerSellKeep();
        const minAmount = powerSellMinAmount();
        const total = StationCarry.roomMassStoreCnt(room, RESOURCE_POWER);
        const excess = Math.max(0, total - keep);
        const roomOrders = () => _.values(Game.market.orders).filter((e: any) =>
            e && e.type === ORDER_SELL && e.resourceType === RESOURCE_POWER && e.roomName === room.name);
        roomOrders().filter((e: any) => !e.remainingAmount).forEach((e: any) => {
            Game.market.cancelOrder(e.id);
            Logger.log("Market", `[cancel] ${room.name} power spent order ${e.id}`);
        });
        let orders = roomOrders().filter((e: any) => e.remainingAmount > 0);
        if (orders.length > 1) {
            orders.slice(1).forEach((e: any) => {
                Game.market.cancelOrder(e.id);
                Logger.log("Market", `[cancel] ${room.name} power extra order ${e.id}`);
            });
            orders = [orders[0]];
        }
        const cancelAll = (reason: string): void => {
            orders.forEach((e: any) => {
                Game.market.cancelOrder(e.id);
                Logger.log("Market", `[cancel] ${room.name} power order ${e.id} ${reason}`);
            });
            orders = [];
        };
        if (excess < minAmount) {
            if (orders.length) cancelAll(`excess=${excess}<${minAmount}`);
            return;
        }
        // 剩余挂单量不能超过当前 excess，否则成交后会把 15 万保留线打穿。
        if (orders.length === 1 && orders[0].remainingAmount > excess) {
            cancelAll(`order>excess ${orders[0].remainingAmount}>${excess}`);
            orders = [];
        }
        // storage → terminal 补现货（仅在 free carrier 时派单，避免长期占用补能车）。
        const termPower = room.terminal.store[RESOURCE_POWER] || 0;
        const storePower = room.storage.store[RESOURCE_POWER] || 0;
        if (storePower > 0 && termPower < excess) {
            const need = excess - termPower;
            const freeCap = typeof room.terminal.store.getFreeCapacity === "function"
                ? room.terminal.store.getFreeCapacity(RESOURCE_POWER) : Math.max(0, 300000 - termPower);
            const amount = Math.min(storePower, need, freeCap);
            if (amount >= 100 && typeof room.creeps === "function") {
                const carrier = room.creeps("carrier").find((c: any) =>
                    c && c.isFree?.() && c.storeEmpty?.() && c.ticksToLive > 90);
                if (carrier) {
                    carrier.addTask([
                        UtilsTask.task(room.terminal, "fillRes", undefined,
                            { resType: RESOURCE_POWER, resCount: amount }),
                        UtilsTask.task(room.storage, "carryRes", undefined,
                            { resType: RESOURCE_POWER, resCount: amount }),
                    ]);
                }
            }
        }
        const price = pro.getPowerSellPrice();
        if (!(price > 0)) return;
        if (orders.length === 1) {
            const ord = orders[0];
            const oldPrice = Number(ord.price) || 0;
            if (!(oldPrice > 0) || Math.abs(price - oldPrice) / Math.max(1, oldPrice) >= 0.01) {
                const deltaFee = Math.abs(price - oldPrice) * (ord.remainingAmount || 0) * 0.05;
                if (!Number.isFinite(Game.market.credits) || Game.market.credits >= deltaFee * 2) {
                    if (Game.market.changeOrderPrice(ord.id, price) === OK) {
                        Logger.log("Market", `[updatePower] ${room.name} power order ${ord.id} price ${oldPrice}->${price}`);
                    }
                }
            }
            return;
        }
        const amount = Math.floor(excess);
        if (amount < minAmount) return;
        const fee = price * amount * 0.05;
        if (Number.isFinite(Game.market.credits) && Game.market.credits < fee) return;
        const code = Game.market.createOrder({
            type: ORDER_SELL,
            resourceType: RESOURCE_POWER,
            price,
            totalAmount: amount,
            roomName: room.name,
        });
        if (code === OK) Logger.log("Market", `[sellPower] ${room.name} ${amount} @ ${price}`);
    },

    /**
     * power 卖单价：以历史均价与最高外部买价+手续费为底，不主动低于当前最低卖价砸盘；
     * 异常高挂单最多跟到历史价 1.5 倍，避免跟着畸形盘口挂死。
     */
    getPowerSellPrice(): number {
        const ms: any = Memory.marketSettings || {};
        const history = StrategyMarketPrice.getResTypeHistory(RESOURCE_POWER) || 0;
        const maxBuy = pro.maxBuyPrice(RESOURCE_POWER, 100);
        const minAsk = pro.minSellPrice(RESOURCE_POWER, 100);
        const mult = Number(ms.powerSellPremium) >= 1 ? Number(ms.powerSellPremium) : 1;
        let price = Math.max(history * mult, maxBuy * 1.06, 0.01);
        if (minAsk > 0) {
            const askCap = history > 0 ? history * 1.5 : minAsk;
            price = Math.max(price, Math.min(minAsk, askCap));
        }
        const floor = Number(ms.powerSellMinPrice);
        if (floor > 0) price = Math.max(price, floor);
        return Math.round(price * 1000) / 1000;
    },

    /** 矿物挂单价：排除自家单与小额灰尘单，不低于历史均价 95% 且覆盖 5% 挂单费（优于直接吃买单）。 */
    getMineralSellPrice(resType: any): number {
        const history = StrategyMarketPrice.getResTypeHistory(resType);
        const minAmt = marketMinQuoteDepth(resType, 100);
        const buyOrders: any[] = pro.getAllOrdersCacheList(resType, ORDER_BUY)
            .filter((e: any) => isValidExternalOrder(e, undefined, minAmt));
        const maxBuy = buyOrders.length ? buyOrders.maxBy((e: any) => e.price).price : 0;
        // 挂卖需覆盖 5% 挂单费：maxBuy / 0.95 ≈ maxBuy * 1.053（用 1.06 留微小余量）
        return Math.max(history * 0.95, maxBuy * 1.06, 0.01);
    },

    /**
     * T3 卖单目标价：max(历史均价 × 倍率, 外部最低卖价)。
     * 战斗 T3 默认 3 倍（t3CombatSellPremium 可调），普通 T3 默认 2 倍（t3SellPremium 可调）。
     * 永不挂低于当前市场最低卖价的单去压盘口；排除自家单和 <100 的灰尘单。
     */
    t3BoostSellTargetPrice(resType: string): number {
        const ms: any = Memory.marketSettings || {};
        const combat = COMBAT_T3_SELL_SET.has(resType);
        const rawP = Number(combat ? ms.t3CombatSellPremium : ms.t3SellPremium);
        const premium = rawP >= 1 ? rawP : (combat ? 3 : 2);
        const avg = StrategyMarketPrice.getResTypeHistory(resType) || 0;
        const asks = pro.getAllOrdersCacheList(resType, ORDER_SELL).filter((o: any) =>
            o && (o.amount || 0) >= 100 && o.price > 0 && !Game.market.orders[o.id] && isTerminalMarketOrder(o));
        const minAsk = asks.length ? Math.min(...asks.map((o: any) => o.price)) : 0;
        return Math.max(0.001, Math.round(Math.max(avg * premium, minAsk, 0.001) * 1000) / 1000);
    },

    /**
     * shard3 T3 强化高价小批售卖（用户 2026-12-24：供不应求，一次 3k 或 6k，不要把价格打下来）。
     * 规则：
     *  · 只挂 ORDER_SELL 小单（每批默认 3000、硬上限 6000，Memory.marketSettings.t3SellBatch 可调 3000/6000），
     *    且不主动 deal 扫买盘（避免把高价买盘档位吃空把 best bid 打下去）；
     *  · 每种 T3 全 shard3 同时在挂最多 t3SellMaxOrders（默认 2）张小单，成交后再冷却补挂；
     *  · 改价只升不降：已有卖单高于目标价绝不动，目标价高出 ≥1% 才上调（省 5% 增量费）；
     *  · 只卖超出每房保留线 t3SellKeep（默认 100000，余量足够多才卖）的富余，且要求 terminal 现货够整批才挂，
     *    保证买家成交时 terminal 有货可扣。
     */
    autoSellT3Boost(): void {
        if (Game.shard?.name !== "shard3") return;
        const ms: any = Memory.marketSettings || {};
        if (ms.t3SellEnabled === false) return;
        const interval = Number(ms.t3SellCheckTicks) >= 50 ? Math.floor(Number(ms.t3SellCheckTicks)) : 200;
        const st: any = Memory.t3BoostSell || (Memory.t3BoostSell = { lastRun: -1e9, cooldownUntil: {} });
        if (Game.time - (st.lastRun || 0) < interval) return;
        st.lastRun = Game.time;

        const batch = t3BoostSellBatchSize();
        const maxOrders = Number(ms.t3SellMaxOrders) > 0 ? Math.min(6, Math.floor(Number(ms.t3SellMaxOrders))) : 2;
        const keep = Number(ms.t3SellKeep) > 0 ? Number(ms.t3SellKeep) : 100000;
        const cooldown = Number(ms.t3SellCooldown) >= 100 ? Math.floor(Number(ms.t3SellCooldown)) : 1200;

        const myByRes: { [res: string]: any[] } = {};
        for (const o of Object.values(Game.market.orders) as any[]) {
            if (!o || o.type !== ORDER_SELL || !(o.remainingAmount > 0) || !isTerminalMarketOrder(o)) continue;
            if (!T3_BOOST_SELL_LIST.includes(o.resourceType)) continue;
            if (o.remainingAmount < 100) { Game.market.cancelOrder(o.id); continue; }
            (myByRes[o.resourceType] || (myByRes[o.resourceType] = [])).push(o);
        }

        const offset = Math.floor(Game.time / interval) % T3_BOOST_SELL_LIST.length;
        const orderList = T3_BOOST_SELL_LIST.map((_: string, i: number) => T3_BOOST_SELL_LIST[(i + offset) % T3_BOOST_SELL_LIST.length]);
        let priceChanged = false;
        let created = false;
        const rooms: any[] = ManagerRooms.getNormalRoom().filter((r: any) =>
            r && r.my && activeMarketTerminal(r) && !(global.StrategyResourceBalance?.exitFlag?.(r)));

        for (const resType of orderList) {
            if (created) break;
            const mine = myByRes[resType] || [];
            const targetPrice = pro.t3BoostSellTargetPrice(resType);

            if (!priceChanged) {
                for (const ord of mine) {
                    if (ord.price > 0 && targetPrice >= ord.price * 1.01) {
                        const deltaFee = (targetPrice - ord.price) * ord.remainingAmount * 0.05;
                        if (Game.market.credits >= deltaFee * 4
                            && Game.market.changeOrderPrice(ord.id, targetPrice) === OK) {
                            priceChanged = true;
                            break;
                        }
                    }
                }
            }
            if (mine.length >= maxOrders) continue;
            if (Game.time < (st.cooldownUntil[resType] || 0)) continue;

            const myRoomSet = new Set(mine.map((o: any) => o.roomName));
            const candidates = rooms.filter((room: any) => {
                if (myRoomSet.has(room.name) || room.terminal.cooldown) return false;
                if ((room.terminal.store[resType] || 0) < batch) return false;
                return StationCarry.roomMassStoreCnt(room, resType) - keep >= batch;
            });
            if (!candidates.length) continue;
            candidates.sort((a: any, b: any) => (b.terminal.store[resType] || 0) - (a.terminal.store[resType] || 0));

            const room = candidates[0];
            const fee = targetPrice * batch * 0.05;
            if (Game.market.credits < fee * 4) continue;
            const code = Game.market.createOrder({
                type: ORDER_SELL, resourceType: resType, price: targetPrice,
                totalAmount: batch, roomName: room.name,
            } as any);
            if (code === OK) {
                st.cooldownUntil[resType] = Game.time + cooldown;
                created = true;
                Logger.log("Market", `[sellT3] ${room.name} ${resType} ${batch} @ ${targetPrice} (高价小批)`);
            }
        }
    },

    /**
     * 每单位资源的交易能耗成本（只依赖房间名与距离，跨 tick 不变）。
     * 放 global 缓存，避免每次 exec 每房重复 calcTransactionCost（市场模块 CPU 大头之一）。
     */
    getTxCostUnit(fromRoom: any, toRoom: any): number {
        const map: any = (global._marketTxCost = global._marketTxCost || {});
        const key = fromRoom + ">" + toRoom;
        if (map[key] !== undefined) return map[key];
        return map[key] = Game.market.calcTransactionCost(100, fromRoom, toRoom) / 100;
    },

    /**
     * shard3 的二次节流（20 CPU 紧张）：bucket 越低越稀疏地跑，穷到底时整 tick 跳过。
     * 其他分片（250 CPU）不限；MIN_CPU 紧急模式由 main 层的 CPU 特性控制。
     */
    shouldRunMarketRoom(): boolean {
        if (!isSaveCpu || Game.shard?.name !== "shard3") return true;
        const { time, cpu: { bucket } } = Game;
        // bucket<5000 时旧闸门要求命中 870 tick 的公倍数交叉点；
        // 现在每三个这样的轮次只跑一次（2/4 房间批仍能全部轮转）。
        if (bucket < 5000) return time % 870 === 0 && Math.floor(time / 870) % 3 === 1;
        return !((bucket < 8000 && time % 10 !== 0)
            || (bucket < 9000 && time % 5 !== 0)
            || (bucket < 9500 && time % 3 !== 0));
    },

    /**
     * 房间级市场慢通道：卖商品（按利润率排序，L3+ 以近日高为底线）→ 卖能量/电池 →
     * 卖矿物/deposit → 按需买入。一次最多成交一笔商品、一笔买入就 return，摊平 CPU。
     * 节流：doCommodityDeal 每房约 100 tick 一次、能量挂单 280 tick、买入 100 tick
     * （bucket 低时再由 shouldRunMarketRoom 压一层）。
     */
    exec(room: any, salesOnly = false): void {
        // T3 高价小批售卖独立每轮驱动（内部按 t3SellCheckTicks 节流）：shard3 低 bucket 时 autoBuy/shouldRunMarketRoom
        // 会压到数百 tick 一次，放里面会导致 T3 卖单长期不挂。
        if (Game.shard?.name === "shard3") pro.autoSellT3Boost();
        if (global.StrategyResourceBalance?.exitFlag?.(room)) return;
        if (!activeMarketTerminal(room)) return;
        // plan.sell 低频主卖高级品：shard2 每轮必卖；shard3 高 bucket 同样每轮必卖，低 bucket 按周期节流省 CPU。
        if (Game.shard.name === "shard2"
            || (Game.shard.name === "shard3" && (Game.cpu.bucket >= 8000
                || marketSlowPass(room, Game.cpu.bucket >= 5000 ? 80 : 240)))) {
            pro.dealPlannedCommodities(room);
        }
        // main.js 已按批（shouldRun(10)+batch）调度；只有 shard3 再加一层 bucket 节流。
        if (!pro.shouldRunMarketRoom()) return;
        if (Game.time - 300 > allRoomRes.updateTime) {
            allRoomRes.res = pro.getMyAllRoomRes();
            allRoomRes.updateTime = Game.time;
        }
        const market: any = Game.market;
        if (!market._dealedOrder) market._dealedOrder = {}; // 如果已经交易过了
        const dealed: any = market._dealedOrder;

        // shard2 有高阶商品时每 10 tick 检查一次；shard3 在 bucket 充裕（≥8000）时也加快到 10 tick，其他仍按房间轮转。
        // 注意：此节流只包住商品 deal 段，后面的能量/矿物挂单与买入不受影响。
        const doCommodityDeal = !room.terminal._send && !room.terminal.cooldown
            && (Game.shard.name === "shard2" || (Game.shard.name === "shard3" && Game.cpu.bucket >= 8000) || marketSlowPass(room));
        const sellPrice = pro.getOnSellPrice();
        const bestCommodities = sellPriceCache.bestCommodities || {};
        const energyPrice = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY);
        // 交易成本只与距离、数量线性相关，同一目标房间按单位成本缓存一次
        const txCost = (amount: any, toRoom: any): number => pro.getTxCostUnit(room.name, toRoom) * amount;

        // 按利润率排序，优先卖出利润率高的商品
        const sortedCommodities: any[] = Object.keys(sellPrice)
            .filter((resType: string) => bestCommodities[resType] || ON_SALE[resType]) // 只考虑最佳商品和强制售卖
            .map((resType: string) => {
                return {
                    resType,
                    price: sellPrice[resType],
                    profitMargin: bestCommodities[resType] ? bestCommodities[resType].profitMargin : 0,
                    series: bestCommodities[resType] ? bestCommodities[resType].series : "强制",
                };
            })
            .sort((a: any, b: any) => b.profitMargin - a.profitMargin); // 按利润率降序排序

        const planSell: { [k: string]: boolean } = {};
        if (Game.shard.name === "shard2" || Game.shard.name === "shard3") {
            const plan = pro.activeFactoryChain();
            (plan?.sell || []).forEach((k: string) => { planSell[k] = true; });
        }
        // 尝试卖出每个商品（按房间错开每 100 tick 一次，省 CPU）
        for (const item of sortedCommodities) {
            if (!doCommodityDeal) break;
            const resType = item.resType;
            if (planSell[resType]) continue; // 主卖品已在 dealPlannedCommodities 中处理，避免重复成交
            if (pro.chainReservedForSale(resType)) continue;
            let available = room.terminal.store[resType] || 0;
            // L5 商品的买单量通常只有 1~18 个（单价几千万），用 100 个的最小成交量
            // 会让 organism / machine / device / essence 永远吃不到单（实测 0 成交）。
            // L3/L4 先给下游留料，剩余的允许匹配小额高价买单。
            const commodityLevel = ((COMMODITIES as any)[resType] && (COMMODITIES as any)[resType].level) || 0;
            const minDeal = commodityLevel >= 3 ? 1 : MARKET_MIN_COMMODITY_DEAL;
            if (commodityLevel === 3 || commodityLevel === 4) {
                // 卖中间产物前先预留两个下游批次。
                available -= 2 * (global.FACTORY_RES_MAX_NEED?.[resType] || 0);
            }
            if (available < minDeal) continue;

            let maxPrice = sellPrice[resType];
            // L0~L2：历史均价 × (1+溢价)，溢价默认 10%（Memory.marketSettings.dealPremium）。
            // L3+：一律以「近日高点」为底线 —— 用户 10-31「t5 等高级商品要求近日高点，不要低了」，
            // 容忍系数从 0.96 提到 1.0：买单价必须 ≥ 近日日高，宁可压库存也不贱卖。
            // 历史缺失时退回「均价×(1+dealPremium)」的旧底线。
            const historyAvg = StrategyMarketPrice.getResTypeHistory(resType);
            if (commodityLevel >= 3) {
                const quote = pro.factoryQuote(room, resType);
                if (!quote || !(historyAvg > 0) || !quote.depth) continue;
                maxPrice = Math.max(maxPrice, quote.floor, historyAvg);
            }
            const dealPremium = Number(Memory.marketSettings && Memory.marketSettings.dealPremium || 0.1);
            let dailyHigh = 0;
            let dailyTolerance = 0;
            if (commodityLevel >= 3 && StrategyMarketPrice.getRecentDailyHigh) {
                dailyHigh = StrategyMarketPrice.getRecentDailyHigh(resType);
                let tol = Number(Memory.marketSettings && Memory.marketSettings.dailyHighTolerance);
                if (!(tol >= 0 && tol <= 1)) tol = 1.0;
                dailyTolerance = tol;
                if (dailyHigh > 0) maxPrice = Math.max(maxPrice, dailyHigh * tol);
                else if (historyAvg > 0) maxPrice = Math.max(maxPrice, historyAvg * (1 + dealPremium));
            } else if (historyAvg > 0) {
                maxPrice = Math.max(maxPrice, historyAvg * (1 + dealPremium));
            }
            if (commodityLevel >= 3 && (Game.shard.name === "shard2" || Game.shard.name === "shard3")) {
                // 保留日高门槛；再用近几日的软高点兜底，
                // 避免单日低成交量把底价拉回去。
                const days: number[] = (StrategyMarketPrice.getHistory?.(resType) || [])
                    .filter((d: any) => d.volume > 0 && d.avgPrice > 0 && d.stddevPrice <= d.avgPrice)
                    .slice(-7).map((d: any) => d.avgPrice).sort((a: number, b: number) => a - b);
                if (days.length >= 4) maxPrice = Math.max(maxPrice, days[Math.floor((days.length - 1) * 0.75)]);
            }
            if (commodityLevel >= 3) {
                Memory.diagSell = {
                    t: Game.time, r: resType, hi: Math.round(dailyHigh),
                    tol: dailyTolerance, max: Math.round(maxPrice),
                };
            }
            const buyList: any[] = pro.getAllOrdersCacheList(resType, ORDER_BUY);
            let maxOrder: any;
            let bestPrice = 0;

            // 寻找最佳购买订单
            for (const order of buyList) {
                if (!(order.amount > 0) || !isTerminalMarketOrder(order) || Game.market.orders[order.id] || Game.rooms[order.roomName]?.my
                    || !marketTerminalLinked(room.name, order.roomName)) continue;
                const amount = Math.min(order.amount, available, MARKET_MAX_COMMODITY_DEAL);
                if (amount < minDeal) continue;
                const energyNeed = Game.market.calcTransactionCost(amount, room.name, order.roomName);
                const totalPrice = -energyNeed * energyPrice + amount * order.price;
                const price = totalPrice / amount;

                if (price >= bestPrice && price >= maxPrice) {
                    maxOrder = order;
                    bestPrice = price;
                }
            }

            // 如果找到合适的订单且价格可接受
            if (Game.shard.name === "shard2" && commodityLevel >= 3) {
                const watch = Memory.commodityWatch ||= {};
                const previous = watch[resType];
                const top = buyList.filter((o: any) => o.amount > 0 && isTerminalMarketOrder(o) && !Game.market.orders[o.id]
                    && !Game.rooms[o.roomName]?.my && marketTerminalLinked(room.name, o.roomName)).sort((a: any, b: any) => b.price - a.price)[0];
                watch[resType] = { tick: Game.time, room: room.name, floor: Math.ceil(maxPrice),
                    bid: top?.price, depth: top?.amount, buyer: top?.roomName, id: top?.id, lastDeal: previous?.lastDeal,
                    changed: previous?.id !== top?.id || previous?.bid !== top?.price ? Game.time : previous?.changed };
            }
            if (maxOrder && bestPrice >= maxPrice) {
                let sellAmount = Math.min(
                    maxOrder.amount,
                    available,
                    MARKET_MAX_COMMODITY_DEAL
                );
                if (commodityLevel >= 3) {
                    const live: any = Game.market.getOrderById(maxOrder.id);
                    if (!live || live.type !== ORDER_BUY || live.resourceType !== resType || live.roomName !== maxOrder.roomName
                        || Game.market.orders[live.id] || !(live.price >= maxOrder.price) || !(live.amount >= minDeal)) continue;
                    sellAmount = Math.min(sellAmount, live.amount);
                }
                let transactionEnergy = txCost(sellAmount, maxOrder.roomName);
                const terminalEnergy = room.terminal.store[RESOURCE_ENERGY] || 0;
                if (transactionEnergy > terminalEnergy && transactionEnergy > 0) {
                    sellAmount = Math.floor(sellAmount * terminalEnergy / transactionEnergy * 0.95);
                }
                if (sellAmount < minDeal) continue;
                transactionEnergy = Game.market.calcTransactionCost(sellAmount, room.name, maxOrder.roomName);
                if (transactionEnergy > terminalEnergy || commodityLevel >= 3 && terminalEnergy - transactionEnergy < 2000) continue;
                bestPrice = (maxOrder.price * sellAmount - transactionEnergy * energyPrice) / sellAmount;
                if (bestPrice < maxPrice) continue;

                if (resType === RESOURCE_ENERGY && isGclRoom(room)) return;
                const code = Game.market.deal(maxOrder.id, sellAmount, room.name);
                if (code === OK) {
                    if (Game.shard.name === "shard2" && Memory.commodityWatch?.[resType])
                        Memory.commodityWatch[resType].lastDeal = { tick: Game.time, net: bestPrice, amount: sellAmount, room: maxOrder.roomName };
                    if (commodityLevel >= 5) {
                        Memory.diagSell.ok = true;
                        Memory.diagSell.amt = sellAmount;
                        Memory.diagSell.price = Math.round(bestPrice);
                    }
                    const sales = Memory.marketSales = Memory.marketSales || [];
                    sales.push([Game.time, resType, sellAmount, Math.round(bestPrice)]);
                    if (sales.length > 50) sales.splice(0, sales.length - 50);
                    Logger.log("Market", `[售卖] ${room.name} ${resType} ${sellAmount} 价格${bestPrice.toFixed(3)} ` +
                        `利润率${item.profitMargin.toFixed(1)}% ${item.series}系列`);
                    maxOrder.amount -= sellAmount;
                    return; // 交易后停止本轮交易
                }
            }
        }

        if (salesOnly) return;
        // 卖能量或电池
        // 原来的 `Game.time % 290 == 0` 只落在 exec 的第 1 个 batch 上，实际每个房间要
        // 4*290 tick 才轮一次；改用 marketSlowPass(280) 后每房稳定 280 tick 一次，
        // 并按 hash 分散到 7 个相位。
        if (marketSlowPass(room, 280)) SELL_RES_TYPES.forEach((e: any) => { pro.autoSell(e, room); });
        // 基础矿物：能采就采，超出保留量自动挂卖单（矿物采集已不再因存量暂停）
        if (pro.autoSellMineral(room)) return;
        pro.autoSellDeposit(room);
        // 房间 power 超保留线自动挂卖 excess
        pro.autoSellPower(room);
        // ops 不足时房间直接从市场补（独立于下面的低能量/全局 ops 持仓闸门）
        if (pro.autoBuyRoomOps(room)) return;

        // 买入低频化：遍历 RES_BUY_AMOUNT_ROOM 每个资源都要查市场卖单，是 CPU 大头。
        // 买入只需每 100 tick 一次（与矿物挂单同频），库存缺口变化慢，不必每 20 tick 全量扫描。
        if (StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY) < 80000) return;
        if (!marketSlowPass(room)) return;
        // 买东西（低价捡漏）
        if (Game.market.credits > 100000 && !room.terminal.cooldown && !room.terminal._send) {
            const termE = room.terminal.store[RESOURCE_ENERGY] || 0;
            for (const resType in RES_BUY_AMOUNT_ROOM) {
                if (resType === RESOURCE_OPS) continue;
                const roomHave = StationCarry.roomMassStoreCnt(room, resType);
                const gap = RES_BUY_AMOUNT_ROOM[resType] - roomHave;
                if (gap > 0 && (allRoomRes.res[resType] || 0) < RES_BUY_MIN_HOLD_ROOM[resType]) {
                    const freeCap = room.terminal.store.getFreeCapacity ? room.terminal.store.getFreeCapacity(resType) : 0;
                    if (freeCap < 1) continue;
                    const sellList: any[] = pro.getAllOrdersCacheList(resType, ORDER_SELL);
                    let minPrice = 1e30;
                    let minOrder: any;
                    for (const order of sellList) {
                        if (dealed[order.id]) continue;
                        if (!isValidExternalOrder(order, room.name, 1)) continue;
                        const a = Math.min(order.amount, 10000, gap, freeCap);
                        if (!(a > 0)) continue;
                        const energyNeed = txCost(a, order.roomName);
                        if (termE - energyNeed < 2000) continue;
                        const price = (energyNeed * energyPrice + a * order.price) / a;
                        if (price < minPrice) {
                            minOrder = order;
                            minPrice = price;
                        }
                    }
                    if (minOrder && minPrice < RES_BUY_MAX_PRICE_ROOM[resType]) {
                        let buyAmount = Math.min(minOrder.amount, 10000, gap, freeCap);
                        const tx = txCost(buyAmount, minOrder.roomName);
                        if (tx > termE - 2000 && tx > 0) buyAmount = Math.floor(buyAmount * Math.max(0, termE - 2000) / tx);
                        if (buyAmount >= 1) {
                            const code = Game.market.deal(minOrder.id, buyAmount, room.name);
                            if (code === OK) {
                                Logger.log("Market", "buy res: ", resType, buyAmount, minPrice, minOrder.id, code, room.name);
                                dealed[minOrder.id] = true;
                            }
                            return;// 交易后直接停止本轮交易
                        }
                    }
                }
            }
        }
    },
};

/**
 * 每个系列挑利润率最高的两种高级商品（level ≥ `minSellCommodityLevel`，默认 3）。
 * 只卖三级以上：level 1/2 利润太薄，卖掉不如留着继续合成（旧判据 level>0 会贱卖
 * tissue 等本该继续合成的低级品）；`Memory.marketSettings.commodityMinMargin` 控门槛。
 */
pro.getBestCommoditiesToSell = function (showDetail: any = false): any {
    // 首先获取所有商品的利润分析
    const allCommodities = StrategyMarketPrice.calculateAllCommoditiesProfit(false, false).commodities;
    const seriesMap = getSeriesMap();
    const bestCommodities: any = {};

    const minimumMargin = Number(Memory.marketSettings && Memory.marketSettings.commodityMinMargin || 15);
    // 按系列筛选有利润的高级商品
    for (const seriesName in seriesMap) {
        const series: any = seriesMap[seriesName];
        const seriesItems: any[] = [];

        // 收集该系列所有商品的利润信息
        series.forEach((resType: any) => {
            if (allCommodities[resType]) {
                const data = allCommodities[resType];
                seriesItems.push({
                    resType,
                    profit: data.profit,
                    profitMargin: data.profitMargin,
                    level: data.level,
                    minimumSellPrice: data.minimumSellPrice,
                    suggestedPrice: data.suggestedPrice,
                    marketPrice: data.marketPrice,
                });
            }
        });

        // 按利润率降序排序
        seriesItems.sort((a: any, b: any) => b.profitMargin - a.profitMargin);

        // shard2 / shard3 覆盖该系列全部三个高阶产品，其他分片保留前两种。
        // 可用 Memory.marketSettings.minSellCommodityLevel 调（默认 3）。
        const minLevel = Number(Memory.marketSettings && Memory.marketSettings.minSellCommodityLevel || 3);
        const selected = seriesItems.filter((item: any) => item.level >= minLevel && item.profit > 0
            && item.profitMargin >= minimumMargin).slice(0, (Game.shard.name === "shard2" || Game.shard.name === "shard3") ? 3 : 2);

        // 添加到最佳商品列表
        selected.forEach((item: any) => {
            bestCommodities[item.resType] = {
                price: item.minimumSellPrice,
                profitMargin: item.profitMargin,
                marketPrice: item.marketPrice,
                level: item.level,
                series: seriesName,
            };

            if (showDetail) {
                Logger.log("Market", `[最佳] ${seriesName}系列: ${item.resType} - 利润 ${item.profit.toFixed(3)} (${item.profitMargin.toFixed(1)}%)`);
            }
        });
    }

    // shard2 / shard3 低频主链计划：急需中间品不外卖；选定的主卖商品（如 machine、organism）确保进售价表。
    if (Game.shard.name === "shard2" || Game.shard.name === "shard3") {
        const plan = pro.activeFactoryChain();
        if (plan) {
            for (const k of Object.keys(bestCommodities)) {
                if (pro.chainReservedForSale(k)) delete bestCommodities[k];
            }
            for (const key of plan.sell || []) {
                if (bestCommodities[key]) continue;
                const data = allCommodities[key];
                if (data) {
                    bestCommodities[key] = {
                        price: data.minimumSellPrice,
                        profitMargin: data.profitMargin || 100,
                        marketPrice: data.marketPrice,
                        level: data.level || 5,
                        series: "低频主链",
                    };
                }
            }
        }
    }

    return bestCommodities;
};

/** 打印最佳售卖商品列表（console 用，每个系列利润率最高的两种 + 强制售卖商品）。 */
pro.showBestCommodities = function (): void {
    const bestCommodities = pro.getBestCommoditiesToSell(true);
    const sellPrice = pro.getOnSellPrice();

    Logger.log("Market", "=".repeat(80));
    Logger.log("Market", "最佳售卖商品列表 (每个系列利润率最高的两种)");
    Logger.log("Market", "=".repeat(80));

    const seriesMap = getSeriesMap();
    for (const seriesName in seriesMap) {
        Logger.log("Market", `\n${seriesName}系列:`);

        const seriesItems: any[] = Object.keys(bestCommodities)
            .filter((resType: any) => bestCommodities[resType].series === seriesName)
            .map((resType: any) => ({
                resType,
                price: sellPrice[resType],
                profitMargin: bestCommodities[resType].profitMargin,
            }))
            .sort((a: any, b: any) => b.profitMargin - a.profitMargin);

        if (seriesItems.length === 0) {
            Logger.log("Market", "  暂无有利润的商品");
        } else {
            seriesItems.forEach((item: any, index: number) => {
                Logger.log("Market", `  ${index + 1}. ${item.resType.padEnd(15)} - 售价 ${item.price.toFixed(3)} ` +
                    `利润率 ${item.profitMargin.toFixed(1)}%`);
            });
        }
    }

    // 显示强制售卖的商品
    const forcedItems = Object.keys(ON_SALE);
    if (forcedItems.length > 0) {
        Logger.log("Market", "\n强制售卖商品:");
        forcedItems.forEach((resType: any) => {
            Logger.log("Market", `  ${resType.padEnd(15)} - 固定售价 ${ON_SALE[resType]}`);
        });
    }

    Logger.log("Market", "=".repeat(80));
};

global.StrategyMarket = pro;

export { pro as strategyMarket };

