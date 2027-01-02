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

    /**
     * shard2 低频生产计划（默认每 `factoryPlanInterval` = 3000 tick 重评一次，间隔内完全缓存不变）：
     *  · 按 `factoryQuote` 全链保守净收益/冷却周期排序选「最赚」的 L5 成品（top 3 作为主目标，也给 L5 轮换/填缝顺序）；
     *  · 自顶向下按层（L5→L0 商品）展开配方树，逐级累积批次需求后按可自由支配现货扣减；
     *    抵扣库存只算 storage+terminal（卡在 factory 里没搬出来的尾货不算现货），并为中间品保留周转垫，
     *    避免“别处漂着几个中间品就把整条上游需求截断”或卡厂尾货虚增库存导致 L5 断料；
     *  · 输出 `needUnits`/`needCycles`/`targetStock`/`score`/`chainInputs`（链物料标记）、
     *    `sell`（主卖成品列表）、`maxBuyPrice`（链内补料买价上限）与 `localTargets`（各 OPF 房本地缓冲目标，供跨房调拨）。
     */
    chainPlan(): any {
        if ((Game.shard.name !== "shard2" && Game.shard.name !== "shard3")
            || !global.StrategyMarket?.factoryQuote ||
            !global.ManagerRooms?.getNormalRoom || !global.StrategyFactoryPowerCreep) return undefined;
        const gameAny = Game as any;
        const interval = global.StrategyMarket.factoryPlanInterval ? StrategyMarket.factoryPlanInterval() : 3000;
        if (gameAny._factoryPlan && gameAny._factoryPlan.v === 2 && Game.time - gameAny._factoryPlan.tick < interval)
            return gameAny._factoryPlan;
        if (Memory.factoryChain && Memory.factoryChain.v === 2 && Game.time - Memory.factoryChain.tick < interval)
            return gameAny._factoryPlan = Memory.factoryChain;

        const rooms = ManagerRooms.getNormalRoom().filter((r: any) => r.factory && r.terminal && r.storage);
        const hasOpfFlag = (r: any): boolean => {
            if (!r) return false;
            if (typeof r.flags === "function" && r.flags("OPF").length > 0) return true;
            if (global.ManagerFlags?.getFlagsByPrefix) {
                return ManagerFlags.getFlagsByPrefix("OPF").some((f: any) => f?.pos?.roomName === r.name);
            }
            return false;
        };
        const effectiveLevel = (r: any): number =>
            StrategyFactoryPowerCreep.getPowerFactoryLevel(r) || (hasOpfFlag(r) ? (r.factory?.level || 0) : 0);
        // PC 临时阵亡/续命期间（如 P8 51m respawn 冷却）仅在房间确有 OPF 旗帜时仍认 factory.level===5
        const finalRooms = rooms.filter((r: any) => effectiveLevel(r) === 5);
        if (!finalRooms.length) return undefined;
        const final = finalRooms[0];
        const availStock: any = {};
        for (const r of ManagerRooms.getNormalRoom()) {
            if (r.storage) for (const k in r.storage.store) if (r.storage.store[k] > 0)
                availStock[k] = (availStock[k] || 0) + r.storage.store[k];
            if (r.terminal) for (const k in r.terminal.store) if (r.terminal.store[k] > 0)
                availStock[k] = (availStock[k] || 0) + r.terminal.store[k];
        }

        const allL5: any[] = [];
        const qMap: any = {};
        for (const key of Object.keys((HIGH_LEVEL_COMMODITIES as any)[5] || {})) {
            const q = StrategyMarket.factoryQuote(final, key);
            if (!q?.viable) continue;
            const r = (COMMODITIES as any)[key];
            qMap[key] = q;
            allL5.push({
                key, target: Math.max(10, Math.min(28, (q.depth || 1) * 3)),
                profit: Math.floor(q.profit), cost: Math.ceil(q.cost),
                net: Math.floor(q.net), weight: q.profit * r.amount / r.cooldown,
            });
        }
        allL5.sort((a: any, b: any) => b.weight - a.weight);
        const l5Order = allL5.map((p: any) => p.key);
        // 纳入全部 viable 的 L5 商品（最多 4 种），避免第 4 个高利润 L5（如 shard3 的 machine）
        // 掉出计划导致其中间品 hydraulics/frame 被零散外卖。
        const products = allL5.slice(0, 4);
        const sell = products.map((p: any) => p.key);

        const L0_SELLABLE = new Set<string>([RESOURCE_WIRE, RESOURCE_ALLOY, RESOURCE_CONDENSATE, RESOURCE_CELL]);
        const isExpandable = (k: string): boolean => {
            const r = (COMMODITIES as any)[k];
            return !!(r && r.components && (r.level || L0_SELLABLE.has(k)));
        };
        const targetCycles: any = {};
        const needCycles: any = {};
        const needUnits: any = {};
        const targetStock: any = {};
        const score: any = {};
        const chainInputs: any = {};
        const needBars: any = {};
        const keepReserveUnits = (k: string, level: number): number => {
            const r = (COMMODITIES as any)[k];
            if (!level) return 200;
            return r.amount * (level <= 2 ? 3 : 2);
        };

        for (const p of products) {
            targetCycles[p.key] = Math.max(targetCycles[p.key] || 0, Math.ceil(p.target / (COMMODITIES as any)[p.key].amount));
            targetStock[p.key] = p.target;
            score[p.key] = p.weight;
        }

        for (let level = 5; level >= 0; level--) {
            const keys: string[] = level === 0
                ? Array.from(L0_SELLABLE)
                : Object.keys((HIGH_LEVEL_COMMODITIES as any)[level] || {});
            for (const k of keys) {
                if (!(level === 0 ? L0_SELLABLE.has(k) : (COMMODITIES as any)[k]?.level === level)) continue;
                const targetC = targetCycles[k] || 0;
                if (targetC <= 0) continue;
                const r = (COMMODITIES as any)[k];
                const usable = Math.max(0, (availStock[k] || 0) - keepReserveUnits(k, level));
                const haveC = Math.floor(usable / r.amount);
                const needC = Math.max(0, targetC - haveC);
                needCycles[k] = needC;
                needUnits[k] = needC * r.amount;
                targetStock[k] = targetC * r.amount;
                for (const [comp, qty] of Object.entries(r.components) as [string, number][]) {
                    if (comp !== RESOURCE_ENERGY) chainInputs[comp] = true;
                    if (needC && COMPRESSION_MAP[comp]) needBars[comp] = (needBars[comp] || 0) + qty * needC;
                    if (!needC || comp === RESOURCE_ENERGY || !isExpandable(comp)) continue;
                    const cr = (COMMODITIES as any)[comp];
                    const compCycles = Math.ceil((qty * needC) / cr.amount);
                    targetCycles[comp] = (targetCycles[comp] || 0) + compCycles;
                    score[comp] = Math.max(score[comp] || 0, score[k] || 1);
                }
            }
        }

        // 各 OPF 房本地缓冲目标：本房等级上属于链上的产品，其直接组件备足数批本地生产用量。
        // PC 临时阵亡期间只要房里有 OPF 旗帜仍保留备料目标，无 OPF 旗帜的升级厂（如 E48S41）绝不盲送。
        const localTargets: any = {};
        for (const room of rooms) {
            const L = effectiveLevel(room);
            if (!L) continue;
            const lt: any = {};
            for (const pKey of Object.keys((HIGH_LEVEL_COMMODITIES as any)[L] || {})) {
                const onChain = L === 5 ? l5Order.includes(pKey) : !!chainInputs[pKey];
                if (!onChain) continue;
                const rp = (COMMODITIES as any)[pKey];
                const winCycles = Math.max(2, Math.ceil(1000 / rp.cooldown));
                // L5 本地备料按主目标连续产出一轮的量（至少 4~6 批），避免只备 2 批料导致做一批就停料重进 fill；
                // L1~L4 保持小批周转目标（4 批左右），随时按库存滚动补。
                const localB = L === 5
                    ? Math.min(12, Math.max(5, Math.ceil((products.find((x: any) => x.key === pKey)?.target || 10) / 2)))
                    : Math.min(Math.max(2, winCycles), Math.max(4, Math.ceil((needCycles[pKey] || 2) / 2)));
                for (const [c, q] of Object.entries(rp.components) as [string, number][]) {
                    if (c === RESOURCE_ENERGY) continue;
                    const amt = q * localB;
                    const cap = ((COMMODITIES as any)[c]?.level || 0) >= 3 ? 1000 : 30000;
                    lt[c] = Math.max(lt[c] || 0, Math.min(cap, amt));
                }
            }
            localTargets[room.name] = lt;
        }

        // 补料买价上限：沿整条 L5→L1 依赖树递归累计用量，确保买任何中间品替换自制后
        // 主成品仍满足 commodityMinMargin 且不超过链机会成本的 1.05 倍（真正增厚利润）。
        const maxBuyPrice: any = {};
        if (global.StrategyMarket.chainUnitValue) {
            const margin = Math.max(15, Number(Memory.marketSettings?.commodityMinMargin) || 15) / 100;
            const memoIn = new Map<string, number>();
            const expandReq = (nodeKey: string, factor: number, out: { [k: string]: number }, depth = 0): void => {
                if (depth > 8) return;
                const rec = (COMMODITIES as any)[nodeKey];
                if (!rec || !rec.components || !rec.level) return;
                for (const [k, n] of Object.entries(rec.components) as [string, number][]) {
                    if (k === RESOURCE_ENERGY || !(n > 0)) continue;
                    const cr = (COMMODITIES as any)[k];
                    if (!cr || !cr.level) continue;
                    const qPer = factor * n / (rec.amount || 1);
                    out[k] = (out[k] || 0) + qPer;
                    expandReq(k, qPer, out, depth + 1);
                }
            };
            for (const p of products) {
                const q0 = qMap[p.key];
                const conservative = q0.cost + q0.profit;
                const slack = Math.max(0, conservative / (1 + margin) - q0.cost);
                const reqMap: { [k: string]: number } = {};
                expandReq(p.key, 1, reqMap);
                for (const [k, qPer] of Object.entries(reqMap)) {
                    if (!(qPer > 0)) continue;
                    const baseVal = StrategyMarket.chainUnitValue(k, memoIn);
                    if (!(baseVal > 0) || !Number.isFinite(baseVal)) continue;
                    const allow = Math.min(baseVal * 1.05, baseVal + slack / qPer);
                    maxBuyPrice[k] = maxBuyPrice[k] ? Math.min(maxBuyPrice[k], allow) : allow;
                }
            }
        }

        const targetUnits: any = {};
        for (const p of products) targetUnits[p.key] = p.target;
        const initStock: any = {};
        for (const k of Object.keys(targetStock)) initStock[k] = availStock[k] || 0;
        const plan = {
            v: 2, tick: Game.time, interval, products, l5Order, sell,
            targetUnits, targetStock, needCycles, needUnits, need: needUnits, score, chainInputs, needBars,
            initStock, maxBuyPrice, localTargets,
        };
        Memory.factoryChain = plan;
        return gameAny._factoryPlan = plan;
    },

    /**
     * 低频选品保持不变的前提下，按当前实时全 shard storage+terminal 库存相对选品时的净增量
     * 折算「剩余链净需求」：库存目标补足后不再因缓存的 needUnits>0 继续超产中间品；被下游消耗后
     * 现货回落又会自动恢复补产（价格低频、库存闭环）。
     */
    chainRemainingNeed(plan: any, key: string): number {
        if (!plan) return 0;
        const baseNeed = plan.needUnits?.[key] || 0;
        if (baseNeed <= 0) return 0;
        const g = Game as any;
        if (!g._chainStockNow || g._chainStockNow.tick !== Game.time) {
            const map: any = {};
            if (global.ManagerRooms?.getNormalRoom) {
                for (const r of ManagerRooms.getNormalRoom()) {
                    if (r.storage) for (const k in r.storage.store) if (r.storage.store[k] > 0) map[k] = (map[k] || 0) + r.storage.store[k];
                    if (r.terminal) for (const k in r.terminal.store) if (r.terminal.store[k] > 0) map[k] = (map[k] || 0) + r.terminal.store[k];
                }
            }
            g._chainStockNow = { tick: Game.time, map };
        }
        const producedSincePlan = Math.max(0, (g._chainStockNow.map[key] || 0) - (plan.initStock?.[key] || 0));
        return Math.max(0, baseNeed - producedSincePlan);
    },

    /**
     * shard2 高级工厂选产（level 1~5）：
     *  · tier-1：低频计划链需要的物料（含 `hydraulics`/`frame` 这类单卖 `factoryQuote` 不 viable、
     *    但主链 `machine` 整体很赚的中间品——不再用单品 viable 卡死链上游）；
     *  · tier-2：tier-1 本房暂时凑不齐料时，用本房能立即凑料且 `factoryQuote` viable 的商品填缝，工厂不停；
     *  · 所有返回批次的 `needs` 都按本房 storage+terminal 现货算满批数，保证 `STAT_FILL` 不会凑不齐退回 `clear`。
     */
    chainHighLevel(room: any, level: number): any {
        const stock = (k: string): number => StationCarry.roomMassStoreCnt(room, k);
        const plan = pro.chainPlan();
        const ltRoom = plan?.localTargets?.[room.name] || {};

        if (level === 5) {
            const cands: any[] = [];
            for (const key of Object.keys((HIGH_LEVEL_COMMODITIES as any)[5] || {})) {
                if (BASE_COMMODITY_SET.has(key)) continue;
                const r = (COMMODITIES as any)[key];
                const cyclesPer1000 = Math.max(1, Math.ceil(1000 / r.cooldown));
                const possible = Math.min(cyclesPer1000, ...Object.entries(r.components).map(([k, n]: [string, any]) => Math.floor(stock(k) / n)));
                if (possible < 1) continue;
                const q = StrategyMarket.factoryQuote(room, key, possible);
                if (!q?.viable) continue;
                const idx = (plan?.l5Order || []).indexOf(key);
                const tU = plan?.targetStock?.[key] || 8;
                const localU = stock(key);
                const weight = q.profit * r.amount / r.cooldown;
                // group 0：低频计划内且本房库存未达目标（严格按 l5Order 收益排名优先）；
                // group 1：其它可盈利填缝（含库存已超目标、但需求仍在的商品，须库存低于 capB 才做，避免像 181 个 organism 那样越压越多）。
                const capB = Math.min(MAX_COMMODITY_KEEP[5], Math.max(tU, 20));
                if (idx < 0 && localU >= capB) continue;
                const group = idx >= 0 && localU < tU ? 0 : 1;
                cands.push({ key, group, idx, weight, count: possible, tU, localU, r });
            }
            cands.sort((a: any, b: any) => a.group - b.group
                || (a.group === 0 ? a.idx - b.idx : b.weight - a.weight));
            for (const c of cands) {
                const count = c.group === 0
                    ? Math.min(c.count, Math.max(1, Math.ceil((c.tU - c.localU) / c.r.amount)))
                    : Math.min(c.count, 1);
                if (count < 1) continue;
                const needs = (Object.entries(c.r.components) as [string, number][]).map(([k, n]) => [k, n * count]);
                return { produceResType: c.key, needs, score: c.weight, plannedAt: Game.time };
            }
            return undefined;
        }

        // level 1~4
        const tier1: any[] = [];
        const tier2: any[] = [];
        for (const key of Object.keys((HIGH_LEVEL_COMMODITIES as any)[level] || {})) {
            const r = (COMMODITIES as any)[key];
            const cyclesPer1000 = Math.max(1, Math.ceil(1000 / r.cooldown));
            const possible = Math.min(cyclesPer1000, ...Object.entries(r.components).map(([k, n]: [string, any]) => Math.floor(stock(k) / n)));
            const chainNeed = pro.chainRemainingNeed(plan, key);
            const onChain = !!plan?.chainInputs?.[key];
            const localGoal = ltRoom[key] || (BASE_COMMODITY_SET.has(key) ? r.amount * 10 : Math.max(2 * (FACTORY_RES_MAX_NEED[key] || 0), r.amount));
            const isBasic = BASE_COMMODITY_SET.has(key);

            const makeBatch = (maxB: number, score: number): any => {
                if (possible < 1 || maxB < 1) return null;
                const count = Math.min(possible, maxB);
                const needs = (Object.entries(r.components) as [string, number][]).map(([k, n]) => [k, n * count]);
                return { produceResType: key, needs, score };
            };

            const localShort = localGoal - stock(key);
            if (chainNeed > 0 || (onChain && localShort > 0)) {
                const capU = chainNeed > 0 ? Math.max(chainNeed, localShort) : localShort;
                const maxB = Math.max(1, Math.ceil(capU / r.amount));
                const score = (plan?.score?.[key] || 1) + (chainNeed > 0 ? 1e6 : 0);
                tier1.push({ key, possible, score, make: () => makeBatch(maxB, score) });
                continue;
            }
            const capKeep = isBasic ? Math.max(localGoal, r.amount * 10)
                : Math.min(MAX_COMMODITY_KEEP[level], Math.max(2 * (FACTORY_RES_MAX_NEED[key] || 0), 2 * r.amount));
            if (stock(key) >= capKeep) continue;
            if (!isBasic) {
                if (!global.StrategyMarket?.factoryQuote) continue;
                if (level >= 2) {
                    const q = StrategyMarket.factoryQuote(room, key);
                    if (!q?.viable) continue;
                }
            }
            tier2.push({ key, possible, make: () => makeBatch(Math.max(1, Math.ceil((capKeep - stock(key)) / r.amount)), 0) });
        }

        tier1.sort((a: any, b: any) => b.score - a.score || stock(a.key) - stock(b.key));
        for (const item of tier1) {
            const out = item.make();
            if (out) return out;
        }
        tier2.sort((a: any, b: any) => stock(a.key) - stock(b.key));
        for (const item of tier2) {
            const out = item.make();
            if (out) return out;
        }
        // 全部 tier-1 都因本房缺料凑不齐一批时：按 tier-1 优先级给缺 bar 的链货小批压 bar（≤2 周期=200 根，约 40 tick 冷却），
        // 非 bar 组件至少够 1 批才压，避免为远期死配方囤一堆 bar。
        if (plan) {
            for (const item of tier1) {
                const com = (COMMODITIES as any)[item.key];
                let nonBarReady = true;
                for (const [k, n] of Object.entries(com.components) as [string, number][]) {
                    if (k !== RESOURCE_ENERGY && !COMPRESSION_MAP[k] && stock(k) < n) { nonBarReady = false; break; }
                }
                if (!nonBarReady) continue;
                for (const t of Object.keys(com.components)) {
                    if (!COMPRESSION_MAP[t] || stock(t) >= com.components[t]) continue;
                    const batch = (COMMODITIES as any)[t];
                    const available = Math.min(2, ...Object.entries(batch.components).map(([k, n]: [string, any]) =>
                        Math.floor((stock(k) - (k === RESOURCE_ENERGY ? 0 : BASE_COMPRESSION_RESERVE)) / n)));
                    const bar = available > 0 && pro.checkNoLevelRes(room, t, available * batch.amount);
                    if (bar) return bar;
                }
            }
        }
        return undefined;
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
        if (Game.shard.name === "shard2" || Game.shard.name === "shard3") return pro.chainHighLevel(room, level);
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
        // ghodium_melt 不在 compressBars 利润率扫描表里（COMPRESS_BAR_MAP 不含 G），链需求由 plan.needBars 单独驱动；
        // 小批（≤2 周期 = 200 根）压自房 G 余量，供 L3 产 liquid 用。
        if ((Game.shard.name === "shard2" || Game.shard.name === "shard3") && room.factory && room.terminal && !(Game as any)._meltPlanned) {
            const plan = pro.chainPlan();
            const melt = (COMMODITIES as any)[RESOURCE_GHODIUM_MELT];
            const free = StationCarry.roomMassStoreCnt(room, RESOURCE_GHODIUM) - BASE_COMPRESSION_RESERVE;
            const localMelt = StationCarry.roomMassStoreCnt(room, RESOURCE_GHODIUM_MELT);
            const meltShortUnits = Math.max(0, (plan?.needBars?.[RESOURCE_GHODIUM_MELT] || 0) - localMelt);
            const cycles = Math.min(Math.ceil(meltShortUnits / melt.amount), Math.floor(free / melt.components.G), 2);
            if (cycles > 0) {
                const order = pro.checkNoLevelRes(room, RESOURCE_GHODIUM_MELT, cycles * melt.amount);
                if (order) { (Game as any)._meltPlanned = true; return order; }
            }
        }
        const planL0 = (Game.shard.name === "shard2" || Game.shard.name === "shard3") && global.StrategyMarket?.depositL0Quote
            ? pro.chainPlan() : undefined;
        for (const com of BASE_DEPOSITS) {
            const produce = BASE_COMMODITIES_MAP[com];
            const recipe: any = (COMMODITIES as any)[produce];
            const l0Stock = StationCarry.roomMassStoreCnt(room, produce);
            const rawAvail = StationCarry.roomMassStoreCnt(room, com);
            const perCycle = recipe?.components?.[com] || 100;
            const maxCycles = Math.min(BASE_BATCH_SIZE, Math.floor(rawAvail / perCycle));
            if (maxCycles < 1) continue;
            let allowMake = l0Stock < Math.max(3000, 2 * (FACTORY_RES_MAX_NEED[produce] || 0));
            if (Game.shard.name === "shard2" && global.StrategyMarket?.depositL0Quote) {
                // 使用闭环扣减的剩余链需求（无 chainPlan 时视为 0），避免在 3000 tick 缓存期内超产 L0
                const chainNeed = planL0 ? pro.chainRemainingNeed(planL0, produce) : 0;
                const q = StrategyMarket.depositL0Quote(room, com);
                const wantMake = chainNeed > 0 || !!(q && q.makeL0);
                const cap = q?.makeL0
                    ? Math.max(6000, 4 * (FACTORY_RES_MAX_NEED[produce] || 0))
                    : Math.max(2000, chainNeed + 1000);
                allowMake = wantMake && l0Stock < cap;
            } else if (Game.shard.name === "shard3" && planL0) {
                // shard3 不直卖 L0：仅在主链需要时按需造，保留小额周转垫，避免把原矿无条件压成 3000 各种死 L0
                const chainNeed = pro.chainRemainingNeed(planL0, produce);
                const onChain = !!planL0.chainInputs?.[produce];
                const cap = Math.max(1500, 2 * (FACTORY_RES_MAX_NEED[produce] || 0), chainNeed + 1000);
                allowMake = (chainNeed > 0 || onChain) && l0Stock < cap;
            }
            if (allowMake) {
                const out = pro.checkNoLevelRes(room, produce, maxCycles * recipe.amount);
                if (out) return out;
            }
        }
        let barOrder: string[] = BASE_COMPRESSION_LIST.slice();
        let isOpfRoom = false;
        if ((Game.shard.name === "shard2" || Game.shard.name === "shard3") && planL0) {
            const bs = planL0.score || {};
            const cin = planL0.chainInputs || {};
            const margins = (Memory.marketSettings && Memory.marketSettings.compressBars) || {};
            barOrder = barOrder.sort((a: string, b: string) => (cin[b] ? 1 : 0) - (cin[a] ? 1 : 0)
                || (bs[b] || 0) - (bs[a] || 0) || (margins[b] || 0) - (margins[a] || 0));
            isOpfRoom = !!(global.StrategyFactoryPowerCreep?.getPowerFactoryLevel?.(room));
        }
        for (const resType of barOrder) {
            // OPF 房填缝压 bar 只压链上需要的 bar，不压非链 bar 霸占高级工厂槽位（非 OPF 普通房压全品种 bar）。
            if (isOpfRoom && planL0 && !planL0.chainInputs?.[resType]) continue;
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
            const bidMargin = msC && msC.compressBarsBid ? msC.compressBarsBid[resType] : undefined;
            const chainNeedsBar = !!(planL0 && (planL0.chainInputs?.[resType] || (planL0.needBars?.[resType] || 0) > barCnt));
            // 链上急需的 bar 放行小批压制；非链投机性压 bar 需自压省钱率达标且直卖不亏（bidMargin>=0 或未采样）。
            const profitOk = (minMargin > 0 && margin >= minMargin && (bidMargin === undefined || bidMargin >= 0));
            if (!chainNeedsBar && !profitOk) continue;
            if (barCnt < (chainNeedsBar ? Math.max(1500, planL0?.needBars?.[resType] || 0) : 1500)) {
                // components 是「一批（amount 根）」的用量，换算成**每根**才和 bar 数对齐
                const perBar = (COMMODITIES as any)[resType].components[rawType] / (COMMODITIES as any)[resType].amount;
                const makeable = Math.floor((rawCnt - BASE_COMPRESSION_RESERVE) / perBar);
                const batch = (COMMODITIES as any)[resType].amount;
                const maxBars = !profitOk && chainNeedsBar ? 200 : (isOpfRoom ? 300 : 600);
                const bars = Math.min(maxBars, Math.floor(makeable / batch) * batch);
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
        // 电池解压（battery→energy）只在能量真低（<8 万）时插队优先；其余先跑高级链生产，避免高级工厂光解压电池不干链货。
        const energyFirst = energy && (energy.export || (Game.shard.name !== "shard2" && Game.shard.name !== "shard3")
            || (energy.produceResType === RESOURCE_ENERGY && StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY) < 80000));
        if (energyFirst) return energy;
        const high = pro.highLevel(room);
        if (high) return high;
        return energy || pro.noLevel(room);
    },

    /** 生成进料/清理任务。 */
    generatorFillTask(room: any): any[] {
        if (room._carryFactory || !room.factory) return [];
        // 已有 carrier 背着工厂任务（还在路上或搬运中）时不重复派车；regFun 是爬开干时才执行，
        // 仅靠 _carryFactory 会在路上每 tick 再派一只新 carrier 重复抢同一批任务。
        if (typeof room.creeps === "function" && room.creeps("carrier").some((c: any) =>
            (c?.memory?.tasks || []).some((t: any) => t && t.regFun === "registerFactoryCarry"))) return [];
        const sm = room.memory[pro.stationName];
        if (!sm) return [];
        // A long cooldown must not lock the previous output in the factory.
        if ((Game.shard.name === "shard2" || Game.shard.name === "shard3") && sm.stat === STAT_PRODUCE && room.terminal &&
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
            // 清货到 terminal（空间充足时）：跨房 terminal.send 与 market.deal 都只从 terminal 走，
            // 清进 storage 会导致 frame/machine 等躺在 storage 里既发不出也卖不掉。
            const sink = (room.terminal && room.terminal.store.getFreeCapacity() > 5000) ? room.terminal : room.storage;
            return [UtilsTask.task(sink, "fillAllTask", "registerFactoryCarry"),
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
        // shard2 / shard3 要求工厂尽可能不停：空闲/失败重试只歇 3 tick（原 20 tick），中间品到位后马上接活。
        // shard3 低桶时放宽到 24t 并限制同 tick 最多一次 getProduceType 链规划，
        // 避免 14 座空工厂每 3t 同时扫商品/市场造成 2~3 CPU 尖峰（生产中/清货不受影响）。
        const shard3Low = Game.shard.name === "shard3" && Game.cpu.bucket < 4000;
        const sleepTime = (Game.shard.name === "shard2" || Game.shard.name === "shard3")
            ? (shard3Low ? 24 : 3) : FACTORY_SLEEP_TIME;
        if (sm.lastCooldown <= Game.time) {
            if (sm.stat === STAT_CLEAR) { // 清理阶段
                sm.powered = false;
                if (room.factory.store.getAllResTypeCount() === 0) {
                    // shard3 低 bucket 保护（用户要求尽可能拉满 L5）：仅在 bucket<1000 紧急态全停；
                    // 1000~3000 时每 tick 限启 1 座且优先 OPF 高级工厂；>=3000 全部放行，避免卡死 14 座工厂。
                    if (Game.shard.name === "shard3" && (Game.cpu.bucket < 1000 ||
                        (Game.cpu.bucket < 3000 && ((Game as any)._factoryStarted || !(room.factory?.level > 0))))) {
                        sm.lastCooldown = Game.time + (shard3Low ? sleepTime : FACTORY_SLEEP_TIME + 1);
                        return;
                    }
                    if (shard3Low) {
                        if ((Game as any)._factoryPlanTick === Game.time) {
                            const h = typeof room.hashCode === "function" ? room.hashCode() : 0;
                            sm.lastCooldown = Game.time + 2 + (Math.abs(h) % 3);
                            return;
                        }
                        (Game as any)._factoryPlanTick = Game.time;
                    }
                    const needProduce = pro.getProduceType(room);
                    if (!needProduce) {
                        sm.lastCooldown = Game.time + sleepTime;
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
                    sm.lastCooldown = Game.time + sleepTime;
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
                    // 任一组件已不够再做一批才清厂（旧代码用 === 判断首个组件，恰好剩 1 批料就提前清厂重做）。
                    const comps = (COMMODITIES as any)[resType].components;
                    const missingBatch = Object.keys(comps).some((k: string) => (room.factory.store[k] || 0) < comps[k]);
                    if (missingBatch) {
                        sm.lastCooldown = Game.time + sleepTime;
                        sm.stat = STAT_CLEAR;
                    }
                } else if (code === ERR_TIRED) {
                    sm.lastCooldown = Game.time + ((Game.shard.name === "shard2" || Game.shard.name === "shard3") ? 3 : 20); // 冷却中短歇再试
                } else {
                    sm.stat = STAT_CLEAR;
                }
            }
        }
    },
};

global.StationFactory = pro;

export { pro as stationFactory };
