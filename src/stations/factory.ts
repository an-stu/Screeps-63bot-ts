/**
 * 工厂站（原 modules/station_factory.js，global.StationFactory）。
 *
 * 三阶段状态机：clear（清空）→ fill（进料）→ produce（合成）。
 * 合成分两类：
 *  · 无等级：基础商品（silicon/biomass/metal/mist → wire/cell/alloy/condensate）与压缩 bar；
 *  · 有等级：需要 PC（OPERATE_FACTORY）上电的高级商品。
 * 同时负责压缩/解压电池（energy ↔ battery）与跨片能量调配。
 */

/** 合成房每级商品最多保留量（官方 shard 与私服/测试服不同）。 */
const MAX_COMMODITY_KEEP: { [level: number]: number } = Game.shard.name.startsWith("shard")
    ? { 5: 1000, 4: 200, 3: 200, 2: 200, 1: 500 }
    : { 5: 1e6, 4: 50, 3: 125, 2: 500, 1: 2500 };

/** 非卖商品（不按“少就造”策略补）。 */
const BASE_COMMODITY_SET = new Set<string>([RESOURCE_COMPOSITE, RESOURCE_CRYSTAL, RESOURCE_LIQUID]);

const STAT_CLEAR = "clear";
const STAT_FILL = "fill";
const STAT_PRODUCE = "produce";
const FACTORY_SLEEP_TIME = 20;
const FACTORY_MIN_ENERGY = 50000; // 用户 2026-12-08：本房工厂门槛从 10 万降到 5 万
/** 无等级合成的批次。 */
const BASE_BATCH_SIZE = 30;
/** 压缩原矿时每房每种至少保留量（lab 做化合物还要用）。 */
const BASE_COMPRESSION_RESERVE = 2000;
/** 压缩商品的批次。 */
const BAR_BATCH_SIZE = 6;

// 原来写成 7000000（注释 0.7m）：roomMassStoreCnt 上限 = storage 100 万 + terminal 30 万
// = 130 万，700 万永远不可达 ⇒ 压缩电池分支是死代码。
const MINIMUM_COMPRESSION_REQUIRES_ENERGY_CNT = 700000; // 压缩电池的阈值 0.7m
// 跨片导出压电池（Memory.crossShardEnergy）的本房能量下限（用户 2026-12-18：150k → 300k）
const MINIMUM_EXPORT_COMPRESSION_REQUIRES_ENERGY_CNT = 300000;
const MINIMUM_DECOMPRESSION_REQUIRES_ENERGY_CNT = 130000; // 解压的阈值 0.13m
const MAXIMUM_BATTERY_CNT = 100000;

/** 压缩资源列表。 */
const COMPRESSION_LIST: ResourceConstant[] = [
    RESOURCE_UTRIUM_BAR, RESOURCE_LEMERGIUM_BAR, RESOURCE_KEANIUM_BAR, RESOURCE_ZYNTHIUM_BAR,
    RESOURCE_GHODIUM_MELT, RESOURCE_OXIDANT, RESOURCE_REDUCTANT, RESOURCE_PURIFIER, RESOURCE_BATTERY,
];
/** 需要合成的压缩资源（不含 battery）。 */
const BASE_COMPRESSION_LIST: ResourceConstant[] = [
    RESOURCE_UTRIUM_BAR, RESOURCE_LEMERGIUM_BAR, RESOURCE_KEANIUM_BAR, RESOURCE_ZYNTHIUM_BAR,
    RESOURCE_GHODIUM_MELT, RESOURCE_OXIDANT, RESOURCE_REDUCTANT, RESOURCE_PURIFIER,
];
/** bar -> 原矿。 */
const BASE_COMPRESSION_MAP: { [bar: string]: string } = {
    [RESOURCE_UTRIUM_BAR]: "U",
    [RESOURCE_LEMERGIUM_BAR]: "L",
    [RESOURCE_KEANIUM_BAR]: "K",
    [RESOURCE_ZYNTHIUM_BAR]: "Z",
    [RESOURCE_GHODIUM_MELT]: "G",
    [RESOURCE_OXIDANT]: "O",
    [RESOURCE_REDUCTANT]: "H",
    [RESOURCE_PURIFIER]: "X",
};
const COMPRESSION_MAP = COMPRESSION_LIST.reduce((all: { [res: string]: boolean }, res) => {
    all[res] = true;
    return all;
}, {});

global.BASE_DEPOSITS = [RESOURCE_SILICON, RESOURCE_BIOMASS, RESOURCE_METAL, RESOURCE_MIST];
global.LEVEL0_DEPOSITS = [RESOURCE_WIRE, RESOURCE_CELL, RESOURCE_ALLOY, RESOURCE_CONDENSATE];
const BASE_COMMODITIES_MAP: { [deposit: string]: string } = {
    [RESOURCE_SILICON]: RESOURCE_WIRE,
    [RESOURCE_BIOMASS]: RESOURCE_CELL,
    [RESOURCE_METAL]: RESOURCE_ALLOY,
    [RESOURCE_MIST]: RESOURCE_CONDENSATE,
};

/** 按等级分类的商品（被别的策略引用）。 */
global.HIGH_LEVEL_COMMODITIES = _.keys(COMMODITIES).reduce((out: any, k: string) => {
    const level = (COMMODITIES as any)[k].level;
    if (level) {
        if (!out[level]) out[level] = {};
        out[level][k] = (COMMODITIES as any)[k];
    }
    return out;
}, {});

/** 转移所需的最大数量（按等级商品的一批 1000 单位折算）。 */
global.FACTORY_RES_MAX_NEED = {};
global.BALANCE_POWER_FACTORY_MAP = {};
global.BALANCE_POWER_FACTORY_LIST = {};
(function buildBalanceMaps() {
    for (let level = 1; level <= 5; level++) {
        const arr: any[] = [];
        const visited: any = {};
        for (const resType in (HIGH_LEVEL_COMMODITIES as any)[level]) {
            const commodity: any = (COMMODITIES as any)[resType];
            const batch = Math.ceil(1000 / commodity.cooldown);
            for (const t in commodity.components) {
                const amount = commodity.components[t] * batch;
                if ((visited[t] || 0) < amount) {
                    arr.push([t, amount]);
                    visited[t] = amount;
                    FACTORY_RES_MAX_NEED[t] = Math.max((FACTORY_RES_MAX_NEED[t] || 0), amount);
                }
            }
        }
        // bar 至少备 1500 根
        const barNeedCnt = 1500;
        [RESOURCE_UTRIUM_BAR, RESOURCE_KEANIUM_BAR, RESOURCE_LEMERGIUM_BAR, RESOURCE_ZYNTHIUM_BAR].forEach(e => {
            const r = arr.find(t => t[0] === (e as any));
            if (r) r[1] = Math.max(r[1], barNeedCnt);
            else arr.push([e, barNeedCnt]);
            visited[e] = r ? r[1] : barNeedCnt;
        });
        BALANCE_POWER_FACTORY_LIST[level] = arr;
        BALANCE_POWER_FACTORY_MAP[level] = visited;
    }
}());

(function buildCrossShardKeepMap() { // 跨 shard 传送时保留个数
    const res = [
        ["wire", "switch", "transistor", "microchip", "circuit", "device"],
        ["alloy", "tube", "fixtures", "frame", "hydraulics", "machine"],
        ["condensate", "concentrate", "extract", "spirit", "emanation", "essence"],
        ["cell", "phlegm", "tissue", "muscle", "organoid", "organism"],
    ];
    const resKeeperCnt: { [i: number]: number } = { 5: 30, 4: 30, 3: 80, 2: 120, 1: 500, 0: 1000 };
    const level = 6;
    const arr: any[] = [];
    const visited: any = {};
    for (const resTypes of res) {
        for (let i = 0; i < resTypes.length; i++) {
            arr.push([resTypes[i], resKeeperCnt[i]]);
            visited[resTypes[i]] = resKeeperCnt[i];
        }
    }
    BALANCE_POWER_FACTORY_LIST[level] = arr;
    BALANCE_POWER_FACTORY_MAP[level] = visited;
}());

/** 登记本 tick 已给工厂派过搬运（每房只派一次）。 */
Creep.prototype.registerFactoryCarry = function (this: any): void {
    this.mainRoom()._carryFactory = true;
};

const pro = {
    stationName: "stationFactory",

    /** 该房是否有可用的、ops 充足的工厂 PC。 */
    checkPowerCreep(room: any, pc: any): boolean {
        if (!pc || !pc.ticksToLive) return false;
        const mainRoom = pc.mainRoom();
        if (mainRoom && mainRoom.name === room.name) return !(pc.store[RESOURCE_OPS] < 100);
        return false;
    },

    /** 是否需要给工厂上 OP（只有高级商品且能量充裕才消耗 ops）。 */
    needPower(room: any): boolean {
        // 用户 2026-12-08：不用账号级 isEnergyAbundant —— 任一房缺能会把所有
        // 有 PC 的工厂一起拖住（E34S29 20 万能量也不工作）。上电只看本房条件。
        if (!room.factory || room.factory.cooldown) return false;
        const sm = room.memory[pro.stationName];
        return !!(sm && sm.produce
            && sm.stat === STAT_PRODUCE && (COMMODITIES as any)[sm.produce.produceResType].level
            && !sm.powered);
    },

    /** 检查无等级合成缺哪些料（缺压缩资源时递归先压 bar）。 */
    checkNoLevelRes(room: any, res: string, amount: number): any {
        const array: any[] = [];
        const commodity: any = (COMMODITIES as any)[res];
        const produceTimes = Math.ceil(amount / commodity.amount);
        for (const t in commodity.components) {
            const existCnt = StationCarry.roomMassStoreCnt(room, t);
            const resNeedAll = commodity.components[t] * produceTimes;
            if (existCnt >= resNeedAll) {
                array.push([t, resNeedAll]);
            } else if (COMPRESSION_MAP[t]) {
                return pro.checkNoLevelRes(room, t, produceTimes * commodity.amount);
            } else {
                return undefined;
            }
        }
        return { produceResType: res, needs: array };
    },

    /** 电池压缩/解压决策（含跨片能量调配门槛）。 */
    energyCheck(room: any): any {
        const energyCnt = StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY);
        const batteryCnt = StationCarry.roomMassStoreCnt(room, RESOURCE_BATTERY);
        // 跨片能量策略（Memory.crossShardEnergy.enabled === true）：
        //   · 源片被要货：本房能量超过 30 万就把富余压成电池导出（不等 70 万门槛）；
        //   · 目标片缺能：解压阈值抬到 targetPerRoom（默认 40 万）。
        const exportNeed = global.StrategyCrossShardSupply && StrategyCrossShardSupply.batteryExportNeed
            ? StrategyCrossShardSupply.batteryExportNeed() : 0;
        if (exportNeed > 0 && batteryCnt < exportNeed + 1000
            && energyCnt > Math.min(MINIMUM_COMPRESSION_REQUIRES_ENERGY_CNT,
                MINIMUM_EXPORT_COMPRESSION_REQUIRES_ENERGY_CNT)) {
            return { produceResType: RESOURCE_BATTERY, needs: [[RESOURCE_ENERGY, 6000]], export: true };
        }
        const deficit = global.StrategyCrossShardSupply && StrategyCrossShardSupply.energyDeficit
            ? StrategyCrossShardSupply.energyDeficit() : 0;
        let decompressBelow = MINIMUM_DECOMPRESSION_REQUIRES_ENERGY_CNT;
        if (deficit > 0) {
            const target = Number(Memory.crossShardEnergy && Memory.crossShardEnergy.targetPerRoom);
            decompressBelow = Math.max(decompressBelow, Number.isFinite(target) && target > 0 ? target : 400000);
        }
        if (energyCnt > MINIMUM_COMPRESSION_REQUIRES_ENERGY_CNT && batteryCnt < MAXIMUM_BATTERY_CNT) {
            // FACTORY_CAPACITY=50000（官方文档）：6000 的进料需求远在容量内。
            return { produceResType: RESOURCE_BATTERY, needs: [[RESOURCE_ENERGY, 6000]] };
        }
        if (energyCnt < decompressBelow && batteryCnt >= 300) {
            return { produceResType: RESOURCE_ENERGY, needs: [[RESOURCE_BATTERY, 300]] };
        }
        return undefined;
    },

    // Plan against actual shard inventory, consuming shared inputs only once.
    // Stop at raw resources: inverse mineral/battery recipes are not supply.
    chainPlan(): any {
        if (Game.shard.name !== "shard2" || !global.StrategyMarket?.factoryQuote ||
            !global.ManagerRooms?.getNormalRoom || !global.StrategyFactoryPowerCreep) return undefined;
        const gameAny = Game as any;
        if (gameAny._factoryPlan) return gameAny._factoryPlan;
        if (Memory.factoryChain?.tick <= Game.time && Game.time - Memory.factoryChain.tick < 10)
            return gameAny._factoryPlan = Memory.factoryChain;
        const rooms = ManagerRooms.getNormalRoom().filter((r: any) => r.factory && r.terminal && r.storage);
        const final = rooms.find((r: any) => StrategyFactoryPowerCreep.getPowerFactoryLevel(r) === 5);
        if (!final) return undefined;
        const stock: any = {};
        const need: any = {};
        const score: any = {};
        const products: any[] = [];
        for (const r of rooms) {
            for (const store of [r.storage.store, r.terminal.store, r.factory.store])
                for (const k in store) if (store[k] > 0) stock[k] = (stock[k] || 0) + store[k];
        }
        const raw = new Set(["energy", "ops", "G", "U", "L", "K", "Z", "O", "H", "X", ...BASE_DEPOSITS]);
        const consume = (key: string, n: number, weight: number): void => {
            const used = Math.min(n, stock[key] || 0);
            stock[key] = (stock[key] || 0) - used;
            const missing = n - used;
            const r = (COMMODITIES as any)[key];
            if (!missing || !r || raw.has(key)) return;
            const count = Math.ceil(missing / r.amount);
            stock[key] += count * r.amount - missing;
            need[key] = (need[key] || 0) + count;
            score[key] = Math.max(score[key] || 0, weight);
            for (const [k, qty] of Object.entries(r.components) as [string, number][]) consume(k, count * qty, weight);
        };
        for (const key of Object.keys((HIGH_LEVEL_COMMODITIES as any)[5] || {})) {
            const q = StrategyMarket.factoryQuote(final, key);
            if (!q?.viable) continue;
            const r = (COMMODITIES as any)[key];
            const target = Math.min(4, Math.max(2, q.depth));
            products.push({
                key, target, profit: Math.floor(q.profit), cost: Math.ceil(q.cost),
                net: Math.floor(q.net), weight: q.profit * r.amount / r.cooldown,
            });
        }
        products.sort((a: any, b: any) => b.weight - a.weight);
        for (const p of products) consume(p.key, p.target, p.weight);
        const plan = { tick: Game.time, products, need, score };
        Memory.factoryChain = plan;
        return gameAny._factoryPlan = plan;
    },

    // Only rank batches we can actually fill. Basic components keep their
    // existing stock targets and may supply a profitable downstream batch.
    rankedBatch(room: any, level: number): any {
        if (!global.StrategyMarket?.factoryQuote || level < 3) return undefined;
        const stock = (k: string): number => StationCarry.roomMassStoreCnt(room, k);
        const plan = pro.chainPlan();
        let best: any;
        for (const [key, r] of Object.entries((HIGH_LEVEL_COMMODITIES as any)[level] || {}) as [string, any][]) {
            if (BASE_COMMODITY_SET.has(key) || stock(key) >= MAX_COMMODITY_KEEP[level]) continue;
            const parts = Object.entries(r.components) as [string, number][];
            const cycles = Math.min(Math.ceil(1000 / r.cooldown), ...parts.map(([k, n]) => Math.floor(stock(k) / n)));
            if (!cycles) continue;
            let q = StrategyMarket.factoryQuote(room, key, cycles);
            if (!q?.viable) continue;
            const limit = level === 5 && plan ? stock(key) + (plan.need[key] || 0) * r.amount :
                Math.min(MAX_COMMODITY_KEEP[level], Math.max(2 * (FACTORY_RES_MAX_NEED[key] || 0), q.depth));
            // A second unit can wait for the next high bid rather than
            // paying for another full OPF activation on a one-unit order.
            const depth = level === 5 && plan ? Math.max(2, q.depth) : q.depth;
            const count = Math.min(cycles, Math.floor(Math.min(depth, limit - stock(key)) / r.amount));
            if (count < 1) continue;
            if (count < cycles) q = StrategyMarket.factoryQuote(room, key, count);
            if (!q?.viable) continue;
            const score = q.profit * r.amount / r.cooldown;
            if (!best || score > best.score) best = {
                score, produceResType: key,
                needs: parts.map(([k, n]) => [k, n * count]), net: q.net, cost: q.cost, plannedAt: Game.time,
            };
        }
        return best;
    },

    /** 高级商品合成（需要 PC 上电；只要求本房能量 ≥FACTORY_MIN_ENERGY，当前 5 万）。 */
    highLevel(room: any): any {
        // 动态平衡：只有本房能量达到 FACTORY_MIN_ENERGY 才做高级商品合成。
        // 原来还叠加了账号级 isEnergyAbundant()，会把「别处一房缺能」变成
        // 「本房工厂停产」——本房能量充足就应当继续生产。
        if (StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY) < FACTORY_MIN_ENERGY) return undefined;
        const flag: any = room.find(FIND_FLAGS, { filter: (e: any) => e.name.indexOf("OPF") >= 0 }).head();
        if (!flag) return undefined;
        const split = flag.getNameSplit();
        if (split.length <= 1) {
            Logger.log("Factory", "Error: " + flag.name + " is not OPF_{PC.NAME}");
            return undefined;
        }
        const pc = StrategyFactoryPowerCreep.getPowerCreep(room);
        const level = StrategyFactoryPowerCreep.getPowerFactoryLevel(room);
        if (!pro.checkPowerCreep(room, pc)) return undefined;

        if (!level || room.factory?.level && room.factory.level !== level) return undefined;
        const plan = pro.chainPlan();
        const ranked = pro.rankedBatch(room, level);
        if (ranked && (!plan || level === 5)) return ranked;
        let keys: string[] = _.keys((HIGH_LEVEL_COMMODITIES as any)[level]); // 按数量少的开始合成
        if (room.terminal) keys = keys.sort((a, b) => (room.terminal.store[a] || 0) - (room.terminal.store[b] || 0));

        if (plan) keys.sort((a, b) => (plan.score[b] || 0) - (plan.score[a] || 0));
        for (const resType of keys) {
            if (ranked && (!plan?.need[resType] || plan.score[resType] < ranked.score)) return ranked;
            let maxCnt = MAX_COMMODITY_KEEP[level];
            // Only replenish an intermediate if a downstream recipe has
            // a profitable outlet. Do not produce a rejected final product.
            if (level >= 3 && !BASE_COMMODITY_SET.has(resType) && global.StrategyMarket?.factoryQuote) {
                if (level === 5) continue;
                maxCnt = Math.min(maxCnt, Math.max(plan?.need[resType] || 0, 2 * (FACTORY_RES_MAX_NEED[resType] || 0)));
                if (StationCarry.roomMassStoreCnt(room, resType) >= maxCnt) continue;
                const outlet = plan?.need[resType] || Object.entries((HIGH_LEVEL_COMMODITIES as any)[5] || {})
                    .some(([product, r]: [string, any]) => r.components[resType] && StrategyMarket.factoryQuote(room, product)?.viable);
                if (!outlet) continue;
            }
            if (BASE_COMMODITY_SET.has(resType)) maxCnt = 1000;
            if (StationCarry.roomMassStoreCnt(room, resType) >= maxCnt) continue;
            const array: any[] = [];
            const com: any = (HIGH_LEVEL_COMMODITIES as any)[level][resType];
            const cooldown = com.cooldown;
            let produceTimes = Math.ceil(1000 / cooldown);
            const possible = Math.min(...Object.entries(com.components)
                .map(([k, n]: [string, any]) => Math.floor(StationCarry.roomMassStoreCnt(room, k) / n)));
            if (possible > 0) produceTimes = Math.min(produceTimes, possible);
            if (plan?.need[resType]) produceTimes = Math.min(produceTimes, plan.need[resType]);
            if (plan && level < 3 && !plan.need[resType] && !BASE_COMMODITY_SET.has(resType)
                && StationCarry.roomMassStoreCnt(room, resType) >= 2 * (FACTORY_RES_MAX_NEED[resType] || 0)) continue;
            const keys2: string[] = _.keys(com.components);
            keys2.sort((a, b) => ((COMMODITIES as any)[b].level || 0) - ((COMMODITIES as any)[a].level || 0));
            let isNext = false;
            for (const t of keys2) {
                const existCnt = StationCarry.roomMassStoreCnt(room, t);
                const resNeedAll = com.components[t] * produceTimes;
                if (existCnt >= resNeedAll) {
                    array.push([t, resNeedAll]);
                } else if (COMPRESSION_MAP[t]) {
                    const batch = (COMMODITIES as any)[t];
                    const available = Math.min(BAR_BATCH_SIZE, ...Object.entries(batch.components).map(([k, n]: [string, any]) =>
                        Math.floor((StationCarry.roomMassStoreCnt(room, k) - (k === RESOURCE_ENERGY ? 0 : BASE_COMPRESSION_RESERVE)) / n)));
                    const bar = available > 0 && pro.checkNoLevelRes(room, t, available * batch.amount);
                    if (bar) return bar;
                    isNext = true;
                } else if ((COMMODITIES as any)[t] && (COMMODITIES as any)[t].level) {
                    isNext = true;
                } else {
                    isNext = true;
                }
            }
            if (isNext) continue;
            return { produceResType: resType, needs: array };
        }
        return undefined;
    },

    /** 无等级合成：基础商品 + 压缩 bar（含利润率门槛）+ 电池。 */
    noLevel(room: any): any {
        // 动态平衡：只有本房能量达到 FACTORY_MIN_ENERGY 才做基础商品/压缩合成（同 highLevel）。
        if (StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY) < FACTORY_MIN_ENERGY) return undefined;
        // G melt is required by every L5 chain. Only use surplus G in
        // idle factories and bound the batch by the actual chain shortfall.
        if (Game.shard.name === "shard2" && room.factory && room.terminal && !(Game as any)._meltPlanned) {
            const plan = pro.chainPlan();
            const melt = (COMMODITIES as any)[RESOURCE_GHODIUM_MELT];
            const free = StationCarry.roomMassStoreCnt(room, RESOURCE_GHODIUM) - BASE_COMPRESSION_RESERVE;
            const count = Math.min(plan?.need[RESOURCE_GHODIUM_MELT] || 0, Math.floor(free / melt.components.G), BAR_BATCH_SIZE);
            if (count > 0) {
                const order = pro.checkNoLevelRes(room, RESOURCE_GHODIUM_MELT, count * melt.amount);
                if (order) { (Game as any)._meltPlanned = true; return order; }
            }
        }
        for (const com of BASE_DEPOSITS) {
            if (StationCarry.roomMassStoreCnt(room, com) >= BASE_BATCH_SIZE
                && StationCarry.roomMassStoreCnt(room, BASE_COMMODITIES_MAP[com]) < Math.max(3000, 2 * (FACTORY_RES_MAX_NEED[BASE_COMMODITIES_MAP[com]] || 0))) {
                const produce = BASE_COMMODITIES_MAP[com];
                const out = pro.checkNoLevelRes(room, produce, BASE_BATCH_SIZE * (COMMODITIES as any)[produce].amount);
                if (out) return out;
            }
        }
        for (const resType of BASE_COMPRESSION_LIST) {
            const rawType = BASE_COMPRESSION_MAP[resType];
            const barCnt = StationCarry.roomMassStoreCnt(room, resType);
            const rawCnt = StationCarry.roomMassStoreCnt(room, rawType);
            // 压缩：**按「保留量以上的原矿」算批量**，而不是要求原矿 ≥ 6000。
            // 旧判据要求 ≥6000，而 13 个房每种原矿正好各 3,000 ⇒ 这条分支从未触发过。
            // 利润率门槛由 StrategyMarket.scanCompressMargin 每 500 tick 扫一次写进
            // Memory，工厂只读、不自己维护常量（两侧各写一个数迟早漂移）。
            // 还没扫过 ⇒ 一律不压：宁可等一轮，也不按猜的价格烧能量。
            const msC = Memory.marketSettings;
            const minMargin = msC ? msC.compressMinMargin : undefined;
            const margin = msC && msC.compressBars ? msC.compressBars[resType] : undefined;
            if (!(minMargin > 0) || !(margin >= minMargin)) continue;
            if (barCnt < 1500) {
                // components 是「一批（amount 根）」的用量，换算成**每根**才和 bar 数对齐
                const perBar = (COMMODITIES as any)[resType].components[rawType] / (COMMODITIES as any)[resType].amount;
                const makeable = Math.floor((rawCnt - BASE_COMPRESSION_RESERVE) / perBar);
                const batch = (COMMODITIES as any)[resType].amount;
                const bars = Math.min(600, Math.floor(makeable / batch) * batch);
                if (bars >= batch) {
                    const out = pro.checkNoLevelRes(room, resType, bars);
                    if (out) return out;
                }
            } else if (barCnt > 30000 && rawCnt < BASE_COMPRESSION_RESERVE
                && StationCarry.roomMassStoreCnt(room, "energy") > 300000) {
                // 解压（bar → 原矿）：**尽量不做**。只在「堆了 3 万根 bar、原矿见底、
                // 且能量极充裕」时才允许；真正缺料的生产链由 checkNoLevelRes 的
                // 「缺料就先压 bar」递归兜住。
                const out = pro.checkNoLevelRes(room, rawType, 15000);
                if (out) return out;
            }
        }
        return undefined;
    },

    /** 决定下一批要生产什么（电池 → 无等级 → 有等级）。 */
    getProduceType(room: any): any {
        if (global.StationDefense?.conserving?.(room))
            return StationCarry.roomMassStoreCnt(room, RESOURCE_BATTERY) >= 300
                ? { produceResType: RESOURCE_ENERGY, needs: [[RESOURCE_BATTERY, 300]] } : undefined;
        const energy = pro.energyCheck(room);
        if (energy && (energy.export || energy.produceResType === RESOURCE_ENERGY || Game.shard.name !== "shard2")) return energy;
        const high = pro.highLevel(room);
        if (high) return high;
        return energy || pro.noLevel(room);
    },

    /** 生成进料/清理任务。 */
    generatorFillTask(room: any): any[] {
        if (room._carryFactory || !room.factory) return [];
        const sm = room.memory[pro.stationName];
        if (!sm) return [];
        // A long cooldown must not lock the previous output in the factory.
        if (Game.shard.name === "shard2" && sm.stat === STAT_PRODUCE && room.terminal &&
            room.terminal.store.getFreeCapacity() > 0) {
            const key = sm.produce?.produceResType;
            const qty = room.factory.store[key] || 0;
            if (qty > 0 && (COMMODITIES as any)[key]?.level >= 3 && sm.lastCooldown > Game.time + 10) {
                const ops = { resType: key, resCount: Math.min(qty, room.terminal.store.getFreeCapacity()) };
                return [UtilsTask.task(room.terminal, "fillRes", "registerFactoryCarry", { ...ops }),
                    UtilsTask.task(room.factory, "carryRes", "registerFactoryCarry", { ...ops })];
            }
        }
        if (sm.stat === STAT_FILL) {
            const tasks: any[] = [];
            for (const resCntPair of sm.produce.needs) {
                const factoryCnt = room.factory.store[resCntPair[0]] || 0;
                if (factoryCnt < resCntPair[1]) {
                    tasks.push(UtilsTask.task(room.factory, "fillRes", "registerFactoryCarry", { resType: resCntPair[0] }));
                    tasks.push(...StationCarry.generatorMassStoreCarry(room, resCntPair[0], resCntPair[1] - factoryCnt));
                }
            }
            return tasks;
        }
        if (sm.stat === STAT_CLEAR) {
            if (room.factory.store.getUsedCapacity() === 0) return [];
            return [UtilsTask.task(room.storage, "fillAllTask", "registerFactoryCarry"),
                UtilsTask.task(room.factory, "carryAllTask", "registerFactoryCarry")];
        }
        return [];
    },

    /** 每 tick 工厂状态机。 */
    exec(room: any): void {
        if (!room.factory) return;
        let sm = room.memory[pro.stationName];
        if (!sm) sm = room.memory[pro.stationName] = {};
        if (!sm.lastCooldown) sm.lastCooldown = Game.time;
        if (!sm.stat) sm.stat = STAT_CLEAR;
        if (global.StationDefense?.conserving?.(room) && sm.produce && sm.produce.produceResType !== RESOURCE_ENERGY)
            sm.stat = STAT_CLEAR;
        // 用户 2026-12-08：不再用账号级 isEnergyAbundant 重置 FILL/PRODUCE；
        // 本房阈值由 noLevel/highLevel 的 FACTORY_MIN_ENERGY 控制。
        if (sm.lastCooldown <= Game.time) {
            if (sm.stat === STAT_CLEAR) { // 清理阶段
                sm.powered = false;
                if (room.factory.store.getAllResTypeCount() === 0) {
                    // Restrict new batches on the CPU-constrained shard only.
                    if (Game.shard.name === "shard3" && (Game.cpu.bucket < 5000 ||
                        Game.cpu.bucket < 8000 && (Game as any)._factoryStarted)) {
                        sm.lastCooldown = Game.time + FACTORY_SLEEP_TIME + 1;
                        return;
                    }
                    const needProduce = pro.getProduceType(room);
                    if (!needProduce) {
                        sm.lastCooldown = Game.time + FACTORY_SLEEP_TIME;
                    } else {
                        (Game as any)._factoryStarted = true;
                        sm.produce = needProduce;
                        sm.stat = STAT_FILL;
                    }
                }
            } else if (sm.stat === STAT_FILL) { // 搬运阶段
                sm.powered = false;
                if (!sm.produce) {
                    sm.stat = STAT_CLEAR;
                    return;
                }
                let fullCnt = 0;
                for (const resCntPair of sm.produce.needs) {
                    const factoryCnt = room.factory.store[resCntPair[0]] || 0;
                    if (factoryCnt >= resCntPair[1]) fullCnt += 1;
                    if (!room._carryFactory && StationCarry.roomMassStoreCnt(room, resCntPair[0]) + factoryCnt < resCntPair[1]) {
                        sm.stat = STAT_CLEAR;
                        return;
                    }
                }
                if (sm.produce.needs.length === fullCnt) sm.stat = STAT_PRODUCE;
            } else if (sm.stat === STAT_PRODUCE) { // 反应阶段
                // Loaded batches finish even when new production is paused.
                if (room.factory.cooldown > 0) { sm.lastCooldown = Game.time + room.factory.cooldown; return; }
                const resType = sm.produce.produceResType;
                const code = room.factory.produce(resType);
                const needsPower = code !== OK && (COMMODITIES as any)[resType].level
                    && (code === ERR_BUSY || code === ERR_INVALID_TARGET && !room.factory.level);
                if (code !== OK && !needsPower && code !== ERR_TIRED) {
                    sm.lastFailure = { tick: Game.time, resource: resType, code };
                    sm.stat = STAT_CLEAR;
                    sm.lastCooldown = Game.time + FACTORY_SLEEP_TIME;
                    return;
                }
                if (needsPower) {
                    const pc = StrategyFactoryPowerCreep.getPowerCreep(room);
                    const level = StrategyFactoryPowerCreep.getPowerFactoryLevel(room);
                    if (!pro.checkPowerCreep(room, pc) || (COMMODITIES as any)[resType].level !== level) {
                        // check 一下是不是当前的
                        sm.lastCooldown = Game.time;
                        sm.stat = STAT_CLEAR;
                        return;
                    }
                    const effect = room.factory.effects && room.factory.effects.head();
                    if (!effect && sm.powered) { // 如果已经 power 过了，并且没反应完
                        sm.lastCooldown = Game.time;
                        sm.stat = STAT_CLEAR;
                        return;
                    }
                    if (!sm.powered) {
                        sm.produce.waitPowerSince ??= Game.time;
                        if (Game.time - sm.produce.waitPowerSince > 1100) {
                            sm.lastFailure = { tick: Game.time, resource: resType, code };
                            sm.stat = STAT_CLEAR;
                        }
                        return;
                    }
                }
                if (code === OK) {
                    sm.lastProduced = { tick: Game.time, resource: resType, amount: (COMMODITIES as any)[resType].amount };
                    delete sm.lastFailure;
                    if ((COMMODITIES as any)[resType].level) sm.powered = true; // 高级商品改为 powered
                    sm.lastCooldown = Game.time + (COMMODITIES as any)[resType].cooldown;
                    const type = _.keys((COMMODITIES as any)[resType].components)[0];
                    if (room.factory.store[type] === (COMMODITIES as any)[resType].components[type]) {
                        sm.lastCooldown = Game.time;
                        sm.stat = STAT_CLEAR;
                    }
                } else if (code === ERR_TIRED) {
                    sm.lastCooldown = Game.time + 20; // 冷却中，过 20 tick 再试，避免每 tick 空转
                } else {
                    sm.stat = STAT_CLEAR;
                }
            }
        }
    },
};

global.StationFactory = pro;

export { pro as stationFactory };
