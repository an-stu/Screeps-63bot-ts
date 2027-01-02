/**
 * 房间内的资源平衡策略（原 modules/strategy_resourceBalance.js，global.StrategyResourceBalance）。
 *
 * 三层工作：
 *  · terminal 内部归位（balanceTerminalResource）：把 terminal 各资源拉向 RES_BALANCE_ROOM；
 *  · 房间之间调拨（balanceWithOtherRoom）：补 roomRequire、能量急救、ops 特例、爆仓泄压；
 *  · 清空 storage（roomStorageEmpty / sendEmptyRoom）：由 `storageEmpty` 系列旗触发 ——
 *    后缀为空 = 送最近的房，`_random` = 随机房，`_<房名>` = 指定房。
 *
 * 所有跨房发送都先过 freightBudget，按发送端 terminal 的能量夹数量，避免把运费预算抽干。
 * 本文件只挂一个 global（StrategyResourceBalance）；global.StationFactory 与
 * BALANCE_POWER_FACTORY_LIST / BALANCE_POWER_FACTORY_MAP 只读取，不在这里赋值。
 */

// 终端护墙低于这个血量且房里有敌爬时，把贵重资源转去安全房间。
const TERMINAL_EVAC_RAMPART_HITS = 5000000;
const TERMINAL_EVAC_ENERGY_KEEP = 20000;

/** T3 强化剂最值钱，其次 bar/商品，最后基础矿物。 */
function isGclRoom(room: any): boolean {
    return !!(room && typeof room.flags === "function" && room.flags("GCLRoom")?.length);
}

function evacRank(res: string): number {
    if (res === RESOURCE_POWER || res === RESOURCE_OPS) return 4;
    if (/^X[A-Z]*H2O$|^X[A-Z]*O2$/.test(res)) return 5;
    if (/_bar$/.test(res)) return 3;
    return 1;
}
// 启用了本地主防（meleeDefense）的要塞房高额囤料目标（主防 T3 优先囤足多轮战损，兼顾治疗、远程与修墙/建造 LH 系列）
const EMERGENCY_DEFENSE_BOOSTS: { [res: string]: number } = {
    XUH2O: 18000, // 主防攻击（16× 37A meleeSentry）
    XGHO2: 6000,  // 主防减伤
    XZHO2: 9000,  // 主防移速
    XLHO2: 12000, // 治疗 T3
    XKHO2: 6000,  // 远程 T3
    XLH2O: 12000, // 修墙/建造 T3（W31N51 实测原先为 0）
    LH2O: 6000,   // 修墙/建造 T2（W31N51 实测原先为 0）
    LH: 12000,    // 修墙/建造 T1（shard2 全局 320k+ 充裕）
};
const EMERGENCY_DEFENSE_BOOST_KEEP = 900; // 发送方至少保留自身 1× 缓冲余量

/** storage 剩余容量低于该值（1 万）即视为爆仓，开始向外泄压。 */
const STORAGE_MIN_CAP_CNT = 10000;

/** 爆仓泄压的「未满格也可发」资源池：能量 + 8 种基础/中间资源。 */
const NOT_FULL_SEND_RES_SET: Set<string> = [RESOURCE_ENERGY as string, "U", "L", "K", "Z", "X", "O", "H", "G"].toSet();

/** 运费预算：发送端 terminal 至少保留这么多能量（运费 + 留给市场 deal 的底火）。 */
const FREIGHT_ENERGY_FLOOR = 2000;
// ==== 能量调度政策（用户 2026-12-17）====
// 能量过多时先增加消耗（RCL8 多修墙见 StationDefense.getRepairWorkerLimit，
// 非满级多 upgrade 见 StationUpgrade.spawnUpgrader）；满级且墙满（没有了修墙
// 缺口）的富余能量 → terminal.send 给需要能量的房间（离得近 + 比市场便宜才发）
// 或直接卖给出价最高的买单。所有比价都用能量历史均价 P 折算。
const ENERGY_UPGRADE_TARGET = 200000;      // 非满级升级房的能量目标（storage+terminal）
const ENERGY_SURPLUS_KEEP = 150000;        // 满级且墙满房的留存线，超出部分可外送/出售
const ENERGY_TRANSFER_MAX_FRAC = 0.5;      // 送能量运费占比上限（再远直接放弃 send）
const ENERGY_SELL_NET_FLOOR = 0.5;         // 卖富余能量：净价 ≥ 参考价 × 此值 才成交
const ENERGY_SURPLUS_MIN_SEND = 5000;      // 富余外送/出售的最小批量

/** terminal 目标存量里的化合物名单（T1~T3 强化资源），统一按 3000 持有。 */
const RES_BALANCE_COMPOUNDS = ["O", "L", "H", "X", "K", "Z", "U", "OH", "GH2O", "LH2O", "GH", "LH", "ZHO2",
    "KH2O", "GHO2", "UHO2", "UH2O", "XLHO2", "XGHO2", "XZHO2", "XZH2O", "XUH2O", "XKHO2", "XGH2O"];

/** 没有 trade 旗、但也按交易房处理的房名（level 6 的商品一并进入富集范围）。 */
const TRADE_ROOM_NAME = "E21N9";

/** 「清空 storage」旗标前缀，三个语义见文件头。 */
const FLAG_STORAGE_EMPTY = "storageEmpty";

/** `storageEmpty_random` 的后缀哨兵。 */
const RANDOM_ROOM = "random";

/** terminal 目标存量：能量 5 万，其余常用资源 3000（未列出的按 RES_HOLD_ROOM 的 3000 兜底）。 */
const RES_BALANCE_ROOM: { [resType: string]: number } = (function (): { [resType: string]: number } {
    const obj: { [resType: string]: number } = {};
    RES_BALANCE_COMPOUNDS.forEach((e: any) => {
        obj[e] = 3000;
    });
    obj[RESOURCE_ENERGY] = 50000;
    obj[RESOURCE_POWER] = 3000;
    obj[RESOURCE_BATTERY] = 3000;
    obj[RESOURCE_GHODIUM] = 3000;
    obj[RESOURCE_OPS] = 3000;

    // 商品
    obj[RESOURCE_SILICON] = 3000;
    obj[RESOURCE_BIOMASS] = 3000;
    obj[RESOURCE_METAL] = 3000;
    obj[RESOURCE_MIST] = 3000;

    // 压缩 bar
    obj[RESOURCE_UTRIUM_BAR] = 3000;
    obj[RESOURCE_LEMERGIUM_BAR] = 3000;
    obj[RESOURCE_ZYNTHIUM_BAR] = 3000;
    obj[RESOURCE_KEANIUM_BAR] = 3000;
    obj[RESOURCE_GHODIUM_MELT] = 3000;
    obj[RESOURCE_OXIDANT] = 3000;
    obj[RESOURCE_REDUCTANT] = 3000;
    obj[RESOURCE_PURIFIER] = 3000;

    return obj;
}());

/** 其它全部资源的持有量（每房 3000）：RES_BALANCE_ROOM 里查不到时用它。 */
const RES_HOLD_ROOM: { [resType: string]: number } = (function (): { [resType: string]: number } {
    const obj: { [resType: string]: number } = {};
    RESOURCES_ALL.forEach((e: any) => {
        obj[e] = 3000;
    });
    return obj;
}());

/** 每房 power 保留线（与 StrategyMarket 自动售卖同源）：超线房间的 terminal power 不拉回 storage。 */
function powerSellKeepReserve(): number {
    const v = Number(Memory.marketSettings?.powerSellKeep);
    return v > 0 ? v : 150000;
}

/** 标记本房 terminal 正在做内部归位，避免同一 tick 重复派单。 */
(Creep.prototype as any).registerBalanceTerminalResource = function (this: any): void {
    this.room.balancingTerminalResource = true;
};

/**
 * terminal 内部资源归位：把 terminal 各资源拉向 RES_BALANCE_ROOM，一次只搬缓存队列头的一种，
 * 搬不动的从缓存里删掉。会 `return this.popTask()`，故返回类型为 any。
 */
(Creep.prototype as any).balanceTerminalResource = function (this: any): any {
    if (exitFlag(this.room)) return this.popTask();
    const needBalance = pro.resRoomBalanceCache[this.room.name];
    const resTypes: string[] = _.keys(needBalance) // 从小到大排序
        .sort((a: any, b: any) => (this.room.terminal.store[a] || 0) - (this.room.terminal.store[b] || 0));
    const storage: any = this.room.storage;
    const terminal: any = this.room.terminal;
    // 能量反向急救（2026-11-04）：归位会把 storage 最后一格能量灌进 terminal —— 实测 14 个房
    // storage 全部见底（4 房同为 776），修墙/power 停摆；故 storage <5 万且少于 terminal 时先反向回填。
    const sE = storage ? (storage.store[RESOURCE_ENERGY] || 0) : 0;
    const tE = terminal.store[RESOURCE_ENERGY] || 0;
    const energyReverse = sE < 50000 && sE < tE;
    if (energyReverse && this.ticksToLive > 30 && this.store.getResTypeList().length === 0 && storage) {
        const amount = Math.min(tE - sE, Math.floor(tE / 2), this.store.getFreeCapacity(RESOURCE_ENERGY));
        if (amount > 0) {
            this.addTask([
                UtilsTask.task(storage, "fillRes", undefined, { resType: RESOURCE_ENERGY, resCount: amount }),
                UtilsTask.task(terminal, "carryRes", undefined, { resType: RESOURCE_ENERGY, resCount: amount }),
            ]);
            this.execLastTask();
            return;
        }
    }
    // 终端快满（<30k 空位）或专属排空 carrier（只要 terminal 能量 >50k 或空位 <100k）
    // 且 storage 仍有空余时，优先把 terminal 多余能量（>50k）或超额储备（如 XUH2O >3000）
    // 排入 storage，尽可能把 storage 塞满并腾出市场直购/收货空间。
    const isDrain = this.memory?.drainTerminal === true;
    const drainCap = isDrain ? 100000 : 30000;
    const needDrainNow = (this.room.terminal.store.getFreeCapacity?.() ?? Infinity) < drainCap
        || (isDrain && tE > 50000);
    if (this.ticksToLive > 30 && this.store.getResTypeList().length === 0
        && this.room.storage && needDrainNow
        && (this.room.storage.store.getFreeCapacity?.() ?? 0) >= 1000) {
        const drainE = tE - 50000;
        const drainRes = drainE > 0 ? RESOURCE_ENERGY
            : resTypes.find((k: string) => (this.room.terminal.store[k] || 0) > (RES_BALANCE_ROOM[k] || RES_HOLD_ROOM[k]));
        const drainExcess = drainRes === RESOURCE_ENERGY ? drainE
            : (drainRes ? (this.room.terminal.store[drainRes] || 0) - (RES_BALANCE_ROOM[drainRes] || RES_HOLD_ROOM[drainRes]) : 0);
        if (drainRes && drainExcess > 0) {
            const amount = Math.min(drainExcess, this.store.getFreeCapacity(drainRes),
                this.room.storage.store.getFreeCapacity(drainRes));
            if (amount > 0) {
                this.addTask([
                    UtilsTask.task(this.room.storage, "fillRes", undefined, { resType: drainRes, resCount: amount }),
                    UtilsTask.task(this.room.terminal, "carryRes", undefined, { resType: drainRes, resCount: amount }),
                ]);
                this.execLastTask();
                return;
            }
        }
    }
    while (resTypes.head()) {
        const resType = resTypes.head();
        if (resType === RESOURCE_POWER
            && (storage?.store?.[RESOURCE_POWER] || 0) + (terminal.store[RESOURCE_POWER] || 0) > powerSellKeepReserve()) {
            delete needBalance[resTypes.shift() as string];
            continue;
        }
        const resCnt = RES_BALANCE_ROOM[resType] || RES_HOLD_ROOM[resType];
        if ((terminal.store[resType] || 0) !== resCnt && storage.store[resType] && terminal.store.getFreeCapacity(resType) > 0
            || (terminal.store[resType] || 0) > resCnt && storage.store.getFreeCapacity(resType) > 0) break;
        delete needBalance[resTypes.shift() as string];
    }
    if (!this.memory?.drainTerminal && this._balanceTerminalResource > 5) return this.popTask();
    this._balanceTerminalResource = (this._balanceTerminalResource || 0) + 1;
    const resType = resTypes.head();
    if (resType && this.ticksToLive > 30 && this.store.getResTypeList().length === 0) {
        const resCount = (RES_BALANCE_ROOM[resType] || RES_HOLD_ROOM[resType]) - (terminal.store[resType] || 0);
        // storage 不许向 terminal 灌能量（除非 storage ≥10 万真有富余）：2026-11-04 实测这条把
        // 14 个房的 storage 灌到 0；terminal 的 5 万备火是 RCL8 市场房需求，低 RCL 房的缓冲更重要。
        if (resType === RESOURCE_ENERGY && resCount > 0 && sE < 100000) {
            delete needBalance[RESOURCE_ENERGY];
            return;
        }
        const ops = {
            resType,
            resCount: resCount > 0 ? resCount : -resCount,
        };
        let fromTo = [storage, terminal];
        if (resCount < 0) {
            fromTo = [terminal, storage];
        }
        const task = [
            UtilsTask.task(fromTo[1], "fillRes", undefined, ops),
            UtilsTask.task(fromTo[0], "carryRes", undefined, ops),
        ];
        if (resTypes.length === 1 && Math.abs(resCount) <= this.store.getFreeCapacity(resType)) {
            this.popTask();
        }
        this.addTask(task);
        this.execLastTask();
    } else {
        this.popTask();
    }
};

/** 清空 storage：先把 terminal 能量补到 5 万，再把非能量资源按升序逐种搬进 terminal。 */
(Creep.prototype as any).roomStorageEmpty = function (this: any): void {
    const room: any = this.room;
    const terminal: any = room.terminal;
    // 终止决定（清空/寿命/旗撤/无 terminal）必须立即 return：原来弹完任务没有 return，
    // 下面立刻又把搬运任务加回栈里，「清空 storage」的停止水位和 ttl 保护当场被推翻。
    if (pro.checkEmptyStorage(room) || this.ticksToLive < 30
        || !terminal
        || !room.find(FIND_FLAGS).filter((e: any) => e.getPrefix() === FLAG_STORAGE_EMPTY).head()) {
        this.popTask();
        this.execLastTask();
        return;
    }
    const storage: any = room.storage;
    if (terminal.store.getUsedCapacity(RESOURCE_ENERGY) < 50000) {
        const ops = {
            resType: RESOURCE_ENERGY,
        };
        const task = [
            UtilsTask.task(terminal, "fillRes", undefined, ops),
            UtilsTask.task(storage, "carryRes", undefined, ops),
        ];
        this.addTask(task);
        this.execLastTask();
        return;
    }
    const res = storage.store.getLessResTypesExceptEnergy();
    let resType = res.head();
    if (!resType) resType = RESOURCE_ENERGY;
    const ops = {
        resType,
    };
    const task = [
        UtilsTask.task(terminal, "fillRes", undefined, ops),
        UtilsTask.task(storage, "carryRes", undefined, ops),
    ];
    this.addTask(task);
    this.execLastTask();
};

// evacuate_<房名> 旗只对同名房有效，单靠旗不会 unclaim；
// 完成还需要连续两次干净扫描和之后的确认。
function exitFlag(room: any): any {
    const f = Game.flags?.["evacuate_" + room.name];
    return f?.pos.roomName === room.name && room.controller?.my ? f : undefined;
}

function exitTargets(room: any): any[] {
    return Object.values(Game.rooms).filter((r: any) => r !== room && r.controller?.my && r.terminal?.my
        && !exitFlag(r) && r.terminal.isActive() && !r.getHostileCreeps().length
        && (Game.map as any).hasTerminalConnection(room.name, r.name))
        .sort((a: any, b: any) => Game.map.getRoomLinearDistance(room.name, a.name) - Game.map.getRoomLinearDistance(room.name, b.name));
}

function exitAmount(from: string, to: string, available: number, energy: number, sale: boolean): number {
    let lo = 0;
    let hi = Math.floor(available);
    while (lo < hi) {
        const n = Math.ceil((hi + lo) / 2);
        if (Game.market.calcTransactionCost(n, from, to) + (sale ? n : 0) <= energy) lo = n;
        else hi = n - 1;
    }
    return lo;
}

function exitSale(room: any, m: any, energy: number): any {
    const rawHistory: any[] = (global.StrategyMarketPrice?.getHistory
        ? global.StrategyMarketPrice.getHistory(RESOURCE_ENERGY)
        : Game.market.getHistory(RESOURCE_ENERGY)) || [];
    const history: number[] = rawHistory.slice(-7).map((x: any) => x.avgPrice)
        .filter((p: number) => p > 0).sort((a: number, b: number) => a - b);
    const ref = history[Math.floor(history.length / 2)];
    if (!ref) return;
    let best: any;
    const buyOrders: any[] = (global.StrategyMarket?.getAllOrdersCacheList
        ? global.StrategyMarket.getAllOrdersCacheList(RESOURCE_ENERGY, ORDER_BUY)
        : Game.market.getAllOrders({ type: ORDER_BUY, resourceType: RESOURCE_ENERGY })) || [];
    for (const o of buyOrders) {
        if (!o.roomName || !o.amount || Game.market.orders[o.id] || Game.rooms[o.roomName]?.controller?.my
            || o.price < ref * 0.8 || !(Game.map as any).hasTerminalConnection(room.name, o.roomName)) continue;
        const amount = exitAmount(room.name, o.roomName, Math.min(50000, o.amount), energy, true);
        if (!amount) continue;
        const fee = Game.market.calcTransactionCost(amount, room.name, o.roomName);
        const net = amount * o.price / (amount + fee);
        if (net >= ref * 0.4 && (!best || net > best.net)) best = { id: o.id, roomName: o.roomName, amount, net, fee, price: o.price };
    }
    if (!best) return;
    if (energy - best.amount - best.fee === 1 && best.amount > 1) {
        best.amount--;
        best.fee = Game.market.calcTransactionCost(best.amount, room.name, best.roomName);
        best.net = best.amount * best.price / (best.amount + best.fee);
    }
    m.code = Game.market.deal(best.id, best.amount, room.name);
    if (m.code === OK) {
        room.terminal._send = true;
        m.sale = { ...best, tick: Game.time };
        m.sold = (m.sold || 0) + best.amount;
        return true;
    }
}

function exitRun(room: any, flag: any): boolean {
    const m = flag.memory;
    const term = room.terminal;
    if (m.phase !== "awaitingConfirmation") delete m.confirmUnclaim;
    const orders: any[] = Object.values(Game.market.orders).filter((o: any) => o.roomName === room.name);
    for (const o of orders) if (o.type === ORDER_BUY) Game.market.cancelOrder(o.id);
    const destinations: any[] = term?.my && term.isActive() ? exitTargets(room) : [];
    const online = destinations.length > 0;
    const danger = room.getHostileCreeps().length || global.StationDefense?.nukeEvacActive?.(room);
    const liquidate = online && !danger;

    const carriers: any[] = room.creeps("carrier").filter((c: any) => !c.spawning && c.room === room && c.ticksToLive > 5);
    const movable = new Set(["storage", "terminal", "factory", "lab", "container", "link", "powerSpawn", "nuker"]);
    const sources: any[] = room.find(FIND_STRUCTURES).filter((s: any) => s.store && movable.has(s.structureType)
        && (s.my || s.structureType === "container"));
    const units: any[] = room.find(FIND_MY_CREEPS).filter((c: any) => c.store);
    const remoteCargo: any[] = Object.values(Game.creeps).filter((c: any) => c.memory?.roomName === room.name && c.room !== room && c.store?.getUsedCapacity());
    m.remoteCargo = remoteCargo.length;
    const salvage: any[] = room.find(FIND_RUINS).concat(room.find(FIND_TOMBSTONES));
    const drops: any[] = room.find(FIND_DROPPED_RESOURCES);
    const cargo: any[] = [];
    const totals: any = {};
    const locked: any[] = sources.filter((s: any) => s.structureType === "nuker");
    m.locked = locked.reduce((a: number, s: any) => a + Object.keys(s.store).reduce((n: number, k: string) => n + s.store[k], 0), 0);
    const add = (o: any, k: string, n: number): void => {
        if (!(n > 0)) return;
        totals[k] = (totals[k] || 0) + n;
        if (o !== term && !locked.includes(o)) cargo.push({ o, k, n });
    };
    for (const o of sources.concat(units, salvage))
        for (const k of Object.keys(o.store)) add(o, k, o.store[k]);
    for (const d of drops) add(d, d.resourceType, d.amount);
    const energy = totals.energy || 0;
    // 单个单位连最低交易费都不够：保留源继续运行，等下一批来结清余量。
    const shortFuel = energy < 2 && (energy > 0 || Object.keys(totals).some((k: string) => k !== RESOURCE_ENERGY));
    const goods: string[] = Object.keys(totals).filter((k: string) => k !== RESOURCE_ENERGY)
        .sort((a: string, b: string) => evacRank(b) - evacRank(a) || totals[b] - totals[a]);
    m.energy = energy; m.goods = goods.reduce((sum: number, k: string) => sum + totals[k], 0);
    m.updated = Game.time; m.connected = online;
    m.phase = danger ? "defending" : !online ? "waitingConnection" : goods.length ? "exporting" : "selling";
    if (m.goods || energy || remoteCargo.length || orders.length || !liquidate || room.spawn.some((s: any) => s.spawning)) {
        delete m.emptySince; delete m.confirmUnclaim;
    } else {
        m.emptySince ??= Game.time;
        m.phase = "verifying";
        if (Game.time - m.emptySince >= 10) {
            m.phase = "awaitingConfirmation";
            // 确认只对本次空房快照有效：之前的确认不能授权下一次撤离或新货物。
            if (m.confirmUnclaim === room.name + "@" + m.emptySince && !term.cooldown) {
                m.code = room.controller.unclaim();
                if (m.code === OK) flag.remove();
            }
        }
        return true;
    }
    if (!term || danger) return false;
    if (shortFuel) { m.phase = "waitingFuel"; return false; }
    if (m.locked) m.phase = "lockedNuker";
    if (!online && (!room.storage || room.energyAvailable < room.energyCapacityAvailable * 0.7
        || room.tower.some((t: any) => t.store.energy <= 400))) return false;
    const energyInTerminal = term.store.energy || 0;
    const roomLeft = term.store.getFreeCapacity();
    const rank = (j: any): number => j.k === RESOURCE_ENERGY ? (energyInTerminal < 20000 ? 10 : 0) : evacRank(j.k);
    const jobs: any[] = cargo.filter((j: any) => !units.includes(j.o) && (liquidate || (j.o === room.storage && j.k !== RESOURCE_ENERGY)))
        .sort((a: any, b: any) => rank(b) - rank(a) || b.n - a.n);
    let space = roomLeft - (liquidate && !goods.length ? 0 : Math.max(0, 30000 - energyInTerminal));
    // 已经发出的取货指令在跨 tick 期间保留额度。
    for (const c of carriers) {
        const tasks: any[] = c.memory.tasks || [];
        const t = c.memory.tasks?.[tasks.length - 1];
        if (t?.exitLoad && t.taskName === "carryRes") {
            const job = jobs.find((j: any) => j.o.id === t.id && j.k === t.resType);
            if (job) job.n -= t.resCount;
        }
    }
    const handlers: any[] = liquidate ? carriers : carriers.filter((c: any) => c.isFree() && c.storeEmpty()).slice(0, Math.max(0, Math.min(2, carriers.length - 1)));
    if (liquidate) {
        for (const c of units) {
            if (c.spawning || !c.store.getCapacity() || carriers.includes(c) || c.memory.roomName !== room.name) continue;
            const k = Object.keys(c.store).find((k: string) => c.store[k] > 0);
            if (k) c.memory.tasks = [UtilsTask.task(term, "fillRes", undefined, { resType: k, fromStorage: false })];
            else c.memory.tasks = [];
        }
    }
    for (const c of handlers) {
        const k = Object.keys(c.store).find((k: string) => c.store[k] > 0);
        if (k) {
            if (roomLeft > 0) c.memory.tasks = [UtilsTask.task(term, "fillRes", undefined, { resType: k, fromStorage: false })];
            continue;
        }
        if (c.memory.tasks?.some((t: any) => t.exitLoad)) continue;
        const job = jobs.find((j: any) => j.n > 0 && (j.k === RESOURCE_ENERGY ? roomLeft : space) > 0);
        if (!job) { if (liquidate) c.memory.tasks = []; continue; }
        const n = Math.min(job.n, c.store.getFreeCapacity(), job.k === RESOURCE_ENERGY ? roomLeft : space);
        if (!(n > 0)) continue;
        const data = { resType: job.k, resCount: n, fromStorage: false, exitLoad: true };
        c.memory.tasks = [UtilsTask.task(term, "fillRes", undefined, data),
            UtilsTask.task(job.o, job.o.resourceType ? "pickupRes" : "carryRes", undefined, data)];
        job.n -= n; space -= n;
    }
    if (!liquidate) return false;
    if (!carriers.some((c: any) => c.ticksToLive > 100) && cargo.length && !room.creeps("carrier", false).some((c: any) => c.spawning)) {
        const count = Math.min(25, Math.floor(room.energyAvailable / 100));
        if (count > 0) StationHive.trySpawn(room, room.name, Array.from({ length: count }, () => [CARRY, MOVE]).flat(), "carrier", []);
    }
    if (term.cooldown || term._send) return true;
    for (const k of goods) {
        if (!term.store[k]) continue;
        for (const to of destinations) {
            const amount = exitAmount(room.name, to.name, Math.min(term.store[k], to.terminal.store.getFreeCapacity() - 1000), energyInTerminal, false);
            if (amount <= 0) continue;
            m.code = term.send(k, amount, to.name);
            if (m.code === OK) {
                term._send = true; m.lastSend = { tick: Game.time, k, amount, to: to.name };
                m.sent = (m.sent || 0) + amount;
                return true;
            }
        }
    }
    if (goods.length) {
        m.phase = "staging";
        // terminal 装满了能量时，为外面的货腾出空间。
        if (roomLeft < 1000 && energyInTerminal > 60000 && Game.time >= (m.nextSale || 0)) {
            m.nextSale = Game.time + 10;
            exitSale(room, m, energyInTerminal - 60000);
        }
        return true;
    }
    if (energyInTerminal && energyInTerminal <= 100 && energy === energyInTerminal) {
        // 最后一批市场成交可能留下 1 个卖不掉的能量：
        // 把它全部当运费转去自有 terminal。
        for (const to of destinations) {
            if (to.terminal.store.getFreeCapacity() < energyInTerminal) continue;
            const n = exitAmount(room.name, to.name, energyInTerminal, energyInTerminal, true);
            if (n && n + Game.market.calcTransactionCost(n, room.name, to.name) === energyInTerminal
                && term.send(RESOURCE_ENERGY, n, to.name) === OK) { term._send = true; return true; }
        }
        m.phase = "energyRemainder";
    }
    if (energyInTerminal && Game.time >= (m.nextSale || 0)) {
        m.nextSale = Game.time + 10;
        if (!exitSale(room, m, energyInTerminal)) m.phase = "waitingPrice";
    }
    return true;
}

const pro: any = {
    exitFlag, exitRun,
    /** 每房待内部归位的资源缓存（房名 -> 资源名 -> 1），首次与每 30 tick 重算。 */
    resRoomBalanceCache: {},

    /** 重算某房需要内部归位的资源：terminal 与目标存量不等，且搬得动（有一侧有空位）。 */
    update(room: any): void {
        const needBalance: any = pro.resRoomBalanceCache[room.name] = {};
        RESOURCES_ALL.forEach((resType: any) => {
            if (resType === RESOURCE_POWER
                && (room.storage?.store?.[RESOURCE_POWER] || 0) + (room.terminal.store[RESOURCE_POWER] || 0) > powerSellKeepReserve()) {
                return;
            }
            const resCnt = RES_BALANCE_ROOM[resType] || RES_HOLD_ROOM[resType];
            if ((room.terminal.store[resType] || 0) !== resCnt && room.storage.store[resType] && room.terminal.store.getFreeCapacity(resType) > 0
                || (room.terminal.store[resType] || 0) > resCnt && room.storage.store.getFreeCapacity(resType) > 0) {
                needBalance[resType] = 1;
            }
        });
    },

    /** 房间需求（房名 -> 资源名 -> 缺口数量）。 */
    roomRequire: {},

    /** 初始化房间需求。 */
    roomRequireInit(room: any): void {
        pro.roomRequire[room.name] = {};
    },

    /** 房间需求变化（发出 cnt 就从缺口里扣），扣到 0 就删键。 */
    roomRequireCal(room: any, resType: any, cnt: any): void {
        if (!pro.roomRequire[room.name]) pro.roomRequire[room.name] = {};
        if (pro.roomRequire[room.name][resType] === undefined) pro.roomRequire[room.name][resType] = 0;
        pro.roomRequire[room.name][resType] -= cnt;
        if (pro.roomRequire[room.name][resType] === 0) delete pro.roomRequire[room.name][resType];
    },

    /** 房间对某资源的需求数量（没登记过返回 0）。 */
    roomRequireCnt(room: any, resType: any): number {
        if (!pro.roomRequire[room.name]) return 0;
        if (pro.roomRequire[room.name][resType] === undefined) return 0;
        return pro.roomRequire[room.name][resType];
    },

    /**
     * 运费预算（借鉴 Overmind TerminalNetwork.equalize 的 `sendAmount = min(sendAmount, sender.store - sendCost - 10)`）：
     * 把数量夹到「发送端 terminal 付得起运费」的范围 —— 非能量资源用 (energy - 2000) / 每单位运费，
     * 能量本身用 (energy - 2000) / (1 + 每单位运费)；每单位运费按 calcTransactionCost(100)/100 线性外推并按房间对缓存。
     * 夹到低于 100（TERMINAL_MIN_SEND）时由调用方跳过本次发送。
     */
    freightBudget(fromRoom: any, toRoomName: any, resType: any, amount: any): number {
        const terminal: any = fromRoom.terminal;
        if (!terminal || !(amount > 0)) return 0;
        // Terminal Nodes（2026-12-16）：断链的房间之间 send 必失败（ERR_NO_PATH），
        // 直接按 0 处理，让上层继续找下一个可达目标。
        if (typeof Utils !== "undefined" && Utils.terminalLinked
            && !Utils.terminalLinked(fromRoom.name, toRoomName)) return 0;
        const key = fromRoom.name + ">" + toRoomName;
        if (pro._txUnitCache === undefined) pro._txUnitCache = {};
        let unit = pro._txUnitCache[key];
        if (unit === undefined) {
            unit = Game.market.calcTransactionCost(100, fromRoom.name, toRoomName) / 100;
            pro._txUnitCache[key] = unit;
        }
        const energy = terminal.store[RESOURCE_ENERGY] || 0;
        const budget = Math.max(0, energy - FREIGHT_ENERGY_FLOOR);
        const costPerUnit = resType === RESOURCE_ENERGY ? 1 + unit : unit;
        const affordable = Math.floor(budget / Math.max(costPerUnit, 0.001));
        return Math.max(0, Math.min(amount, affordable));
    },
    /** 终端运费单位成本 calcTransactionCost(100)/100，按房间对缓存（与 freightBudget 共用同一缓存）。 */
    txUnitCost(fromRoomName: any, toRoomName: any): number {
        if (pro._txUnitCache === undefined) pro._txUnitCache = {};
        const key = fromRoomName + ">" + toRoomName;
        let unit = pro._txUnitCache[key];
        if (unit === undefined) unit = pro._txUnitCache[key] = Game.market.calcTransactionCost(100, fromRoomName, toRoomName) / 100;
        return unit;
    },
    /** 能量参考价（credits/单位）：历史均价；缺失时用 70 兜底，保证比价口径统一。 */
    energyValuePrice(): number {
        const p = global.StrategyMarketPrice && StrategyMarketPrice.getResTypeHistory
            ? StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY) : 0;
        return p > 0 ? p : 70;
    },
    /**
     * 满级房是否已「墙满」：RCL8 且 Defense 维护表里没有低于目标的 rampart。
     * 只有这种房没有本地修墙缺口、能量才可以对外售卖/调拨（用户 2026-12-17）。
     */
    wallsFull(room: any): boolean {
        if (!room || room.level !== 8) return false;
        const defense = global.StationDefense;
        if (!defense || typeof defense.firstWallNeedingRepair !== "function") return false;
        if (defense.repairWallAffordable && !defense.repairWallAffordable(room)) return false;
        if (defense.needRepairWallMap && !defense.needRepairWallMap[room.name]) return false;
        return !defense.firstWallNeedingRepair(room);
    },
    /** 满级且墙满房的能量富余额（storage+terminal 超过 ENERGY_SURPLUS_KEEP 的部分）。 */
    energySurplus(room: any): number {
        if (!pro.wallsFull(room)) return 0;
        return Math.max(0, StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY) - ENERGY_SURPLUS_KEEP);
    },
    /**
     * 能量的市场「替代价差」（credits/单位）：在 from 卖掉 1 能量（最优买单净价 =
     * 出价 − 运费×P）与在 to 买进 1 能量（最优卖单成本 = 要价 + 运费×P）的差价。
     * 直送 1 单位只烧 txUnit×P 的运费能量 —— 低于这个价差直送划算，否则市场更划算。
     */
    energyMarketSpread(fromRoomName: any, toRoomName: any): any {
        const market = global.StrategyMarket;
        if (!market || typeof market.getAllOrdersCacheList !== "function") return undefined;
        const P = pro.energyValuePrice();
        let sellNet = -Infinity;
        let buyCost = Infinity;
        for (const o of market.getAllOrdersCacheList(RESOURCE_ENERGY, ORDER_BUY) || []) {
            if (!(o && o.amount > 0 && o.price > 0) || typeof o.roomName !== "string") continue;
            if (Game.market.orders && Game.market.orders[o.id]) continue; // 自己的单不可成交
            const net = o.price - pro.txUnitCost(fromRoomName, o.roomName) * P;
            if (net > sellNet) sellNet = net;
        }
        for (const o of market.getAllOrdersCacheList(RESOURCE_ENERGY, ORDER_SELL) || []) {
            if (!(o && o.amount > 0 && o.price > 0) || typeof o.roomName !== "string") continue;
            if (Game.market.orders && Game.market.orders[o.id]) continue;
            const cost = o.price + pro.txUnitCost(toRoomName, o.roomName) * P;
            if (cost < buyCost) buyCost = cost;
        }
        if (!(sellNet > -Infinity) || !(buyCost < Infinity)) return undefined;
        return buyCost - sellNet;
    },
    /** 送能量比价：距离不过远 + 直送成本 < 市场「卖掉+买入」的差价（无报价可比时放行）。 */
    energySendWorthIt(fromRoomName: any, toRoomName: any, amount: any): boolean {
        if (!(amount > 0)) return false;
        const unit = pro.txUnitCost(fromRoomName, toRoomName);
        if (unit > ENERGY_TRANSFER_MAX_FRAC) return false;
        const spread = pro.energyMarketSpread(fromRoomName, toRoomName);
        if (spread === undefined) return true;
        return unit * pro.energyValuePrice() < spread;
    },
    /**
     * 满级且墙满房的富余能量 → 直接卖给出价最高的买单（用户 2026-12-17「可以售卖」）。
     * 净价 = 买单价 − 运费占比×能量参考价（deal 时 terminal 还要另付运费能量）；
     * 净价 < 参考价×ENERGY_SELL_NET_FLOOR 不卖；本轮已调拨给需要房间（send）也不卖。
     * 每 40 tick 每房检查一次（与 balance 的 10/20 tick 节拍错开）。
     */
    sellSurplusEnergy(room: any): number {
        if (isGclRoom(room)) return 0;
        if ((Game.time + room.hashCode()) % 40 !== 0) return 0;
        if (room._energyTransferTick === Game.time) return 0;
        const surplus = pro.energySurplus(room);
        if (!(surplus >= ENERGY_SURPLUS_MIN_SEND)) return 0;
        if (!room.terminal || room.terminal.cooldown || room.terminal._send) return 0;
        const market = global.StrategyMarket;
        if (!market || typeof market.getAllOrdersCacheList !== "function") return 0;
        const P = pro.energyValuePrice();
        let best: any;
        let bestNet = 0;
        for (const o of market.getAllOrdersCacheList(RESOURCE_ENERGY, ORDER_BUY) || []) {
            if (!(o && o.amount > 0 && o.price > 0) || typeof o.roomName !== "string") continue;
            if (Game.market.orders && Game.market.orders[o.id]) continue; // 自己的买单
            const net = o.price - pro.txUnitCost(room.name, o.roomName) * P;
            if (net > bestNet) { bestNet = net; best = o; }
        }
        if (!best || bestNet < P * ENERGY_SELL_NET_FLOOR) return 0;
        const unit = pro.txUnitCost(room.name, best.roomName);
        const energy = room.terminal.store[RESOURCE_ENERGY] || 0;
        // deal 发能量时 terminal 扣 amount + 运费：留 FREIGHT_ENERGY_FLOOR 底火
        const affordable = Math.floor(Math.max(0, energy - FREIGHT_ENERGY_FLOOR) / (1 + unit));
        const amount = Math.floor(Math.min(surplus, best.amount, affordable));
        if (amount < 100) return 0;
        if (Game.market.deal(best.id, amount, room.name) === OK) {
            Logger.log("Resource", "sell surplus energy", room.name, "->", best.roomName, amount, Math.round(bestNet));
            return amount;
        }
        return 0;
    },

    /** 按 RES_BALANCE_ROOM 的 2 倍为标准算本房各资源缺口（负值登记进 roomRequire）。 */
    processRoom(room: any): void {
        pro.roomRequireInit(room);
        for (const resType of _.keys(RES_BALANCE_ROOM)) {
            const targetStorageCnt = room.storage ? (room.storage.store[resType] || 0) : 0;
            let target = RES_BALANCE_ROOM[resType] * 2;
            // 用户 2026-12-17：非满级房（还在升级）的能量目标提到 20 万，多囤的能量
            // 交给 upgrader 消耗（StationUpgrade 同步按能量加密 upgrader 编制）。
            if (resType === RESOURCE_ENERGY && room.level < 8) target = Math.max(target, ENERGY_UPGRADE_TARGET);
            if ((room.terminal.store[resType] || 0) + targetStorageCnt < target) {
                pro.roomRequireCal(room, resType, -(target - ((room.terminal.store[resType] || 0) + targetStorageCnt)));
            }
        }
    },

    /** 富集商品：把 power factory 商品从有余量的房调给高等级房（每 10 tick 一次，交易房含 level 6 商品）。 */
    needBalanceWithPowerFactoryRoom(room: any): void {
        // 工厂生产由后续流程恢复；普通 terminal/storage 平衡不依赖其商品表。
        if (!global.StationFactory || !global.BALANCE_POWER_FACTORY_LIST || !global.BALANCE_POWER_FACTORY_MAP) return;
        if ((Game.time + room.hashCode()) % 10 !== 0) return;
        const hasOpfFlag = (r: any): boolean => {
            if (!r) return false;
            if (typeof r.flags === "function" && r.flags("OPF").length > 0) return true;
            if (global.ManagerFlags?.getFlagsByPrefix) {
                return ManagerFlags.getFlagsByPrefix("OPF").some((f: any) => f?.pos?.roomName === r.name);
            }
            return false;
        };
        const level = StrategyFactoryPowerCreep.getPowerFactoryLevel(room) || (hasOpfFlag(room) ? (room.factory?.level || 0) : 0);
        const trade = room.flags("trade").length > 0 || room.name === TRADE_ROOM_NAME;
        if (level && room.factory && room.terminal && room.storage && !room.terminal.cooldown && (!room.factory.level || room.factory.level === level)) {
            const stock = (r: any, k: string): number => (r.terminal.store[k] || 0) + (r.storage?.store[k] || 0) + (r.factory?.store[k] || 0);
            const plan = (Game.shard.name === "shard2" || Game.shard.name === "shard3") && Memory.factoryChain?.v === 2 ? Memory.factoryChain : undefined;
            let require: any = {};
            if (plan) {
                // shard2 低频计划 v2：需求与供货保留共用同一 localTargets 目标线（reserve == 本房 require 目标），
                // 避免“本房留货线 < 别房需求线”造成的循环倒运吃光每 10 tick 一次的发货名额（E2E 实测 liquid/zbar 往返饿死 frame）。
                const lt = plan.localTargets?.[room.name] || {};
                for (const k of Object.keys(lt)) {
                    if (k === RESOURCE_ENERGY || !(lt[k] > 0)) continue;
                    const targetK = Math.min(20000, lt[k]);
                    const gap = targetK - stock(room, k);
                    if (gap > 0) require[k] = gap;
                }
            } else {
                require = BALANCE_POWER_FACTORY_LIST[level].concat(trade ? BALANCE_POWER_FACTORY_LIST[6] : [])
                    .filter((e: any) => (room.terminal.store[e[0]] || 0) + (room.storage.store[e[0]] || 0) < Math.min(3000, e[1] * 2)) // 少于2倍进行require
                    .reduce((all: any, e: any) => {
                        all[e[0]] = Math.max(Math.min(3000, e[1] * 2) - stock(room, e[0]), all[e[0]] || 0);
                        return all;
                    }, {} as any);
            }
            const rooms = ManagerRooms.getNormalRoom().filter((e: any) => e.my && e.name !== room.name && e.terminal && !e.terminal.cooldown)
                .map((e: any) => [e, StrategyFactoryPowerCreep.getPowerFactoryLevel(e) || 0])
                .sort((a: any[], b: any[]) => a[1] - b[1]); // 按等级从小到大排序
            // 稀缺中间产物优先补给（单个高级配方可能只需要 1~6 个），普通大宗货不抢。
            const tier = (k: string): number => global.COMMODITIES?.[k]?.level || 0;
            const priority = plan ? plan.score : (Game.shard.name === "shard2" && Game.time - Memory.factoryChain?.tick < 100
                ? Memory.factoryChain.score : undefined);
            const ordered: string[] = Object.keys(require).filter((k: string) => k !== RESOURCE_ENERGY)
                .sort((a: string, b: string) => (priority?.[b] || 0) - (priority?.[a] || 0) || tier(b) - tier(a));
            for (const resType of ordered) {
                for (const fromRoomLevel of rooms) {
                    const resCnt = require[resType];
                    if (resCnt <= 0) continue;
                    const fromRoom = fromRoomLevel[0];
                    const fromLevel = fromRoomLevel[1];
                    if (fromRoom.terminal._send) continue;
                    const terminal = fromRoom.terminal;
                    const fromCnt = (terminal.store[resType] || 0) + (fromRoom.storage?.store[resType] || 0);
                    let reserve = 2 * Math.max(BALANCE_POWER_FACTORY_MAP[fromLevel]?.[resType] || 0,
                        fromRoom.flags?.("trade")?.length ? BALANCE_POWER_FACTORY_MAP[6][resType] || 0 : 0);
                    // 与上方 require 同一目标线：OPF 房对本房 localTargets 中的资源保留 targetK（等于自己的 require 目标，
                    // 因此自己绝不会反过来求购刚送出的量）；非本房链物料不囤积；非 OPF 房对 L0 bar 留少量底仓。
                    if (plan) {
                        if (fromLevel <= 0) {
                            const rDef = global.COMMODITIES?.[resType];
                            reserve = rDef && !rDef.level ? 500 : 0;
                        } else {
                            const ltFrom = plan.localTargets?.[fromRoom.name];
                            if (ltFrom && ltFrom[resType] !== undefined) {
                                // 只为自己“当前其它原料也凑得齐”的批次保留该料：若本房某条链配方缺 liquid 等关键料根本做不起来，
                                // 就不为那条死配方囤 fixtures/tube 而饿死 L5（E2E 实测 L4 缺 liquid 却囤 6 fixtures 不放）。
                                const capLt = Math.min(20000, ltFrom[resType]);
                                let keepUnits = 0;
                                for (const pKey of Object.keys(global.HIGH_LEVEL_COMMODITIES?.[fromLevel] || {})) {
                                    const rp = global.COMMODITIES?.[pKey];
                                    const cq = rp?.components?.[resType] || 0;
                                    if (!cq) continue;
                                    // 只统计本房计划会做的链产品（L5 为 l5Order，其余按 ltFrom 是否含该品其它主组件判断太绕，直接用配方本地产出标记）
                                    const onP = fromLevel === 5 ? (plan.l5Order || []).includes(pKey) : !!(plan.chainInputs?.[pKey]);
                                    if (!onP) continue;
                                    let canB = Math.floor(capLt / cq);
                                    for (const [o, q] of Object.entries(rp.components) as [string, number][]) {
                                        canB = Math.min(canB, Math.floor(stock(fromRoom, o) / q));
                                        if (canB <= 0) { canB = 0; break; }
                                    }
                                    keepUnits = Math.max(keepUnits, canB * cq);
                                }
                                reserve = Math.min(capLt, keepUnits);
                            } else {
                                reserve = 0;
                            }
                        }
                    }
                    const active = fromRoom.memory?.stationFactory;
                    const committed = active?.stat === "fill" ? active.produce?.needs?.find((p: any) => p[0] === resType)?.[1] || 0 : 0;
                    const surplus = fromCnt - Math.max(reserve, committed);
                    // terminal.send 只能发 terminal 里的货：若供货方 surplus 在 storage 而 terminal 现货不足，
                    // 派一只空闲本地 carrier 把 storage 余货搬进 terminal（不 return，本轮继续找 terminal 有货的来源）。
                    if (surplus > 0) {
                        const sc = fromRoom.storage?.store[resType] || 0;
                        const tc = terminal.store[resType] || 0;
                        const freeTerm = terminal.store.getFreeCapacity?.(resType) ?? Infinity;
                        const needInTerm = Math.min(surplus, resCnt) - tc;
                        if (needInTerm > 0 && sc > 0 && freeTerm > 0 && !fromRoom._termCarryFeed
                            && typeof fromRoom.creeps === "function" && typeof Utils !== "undefined") {
                            const carrier = fromRoom.creeps("carrier").filter((c: any) => c && c.isFree?.() && c.storeEmpty?.() && c.ticksToLive > 40).head();
                            if (carrier) {
                                const capRaw = carrier.store?.getCapacity ? carrier.store.getCapacity(resType) : 2000;
                                const cap = Math.floor(Math.min(capRaw > 0 ? capRaw : 2000, sc, needInTerm, freeTerm));
                                if (cap >= 1) {
                                    carrier.addTask([
                                        UtilsTask.task(terminal, "fillRes", undefined, { resType, resCount: cap }),
                                        UtilsTask.task(fromRoom.storage, "carryRes", undefined, { resType, resCount: cap }),
                                    ]);
                                    fromRoom._termCarryFeed = true; // room 为每 tick 实例：本 tick 本房最多派一笔 storage→terminal 补位
                                }
                            }
                        }
                    }
                    const free = room.terminal.store.getFreeCapacity?.() ?? Infinity;
                    let amount = Math.floor(Math.min(surplus, resCnt, terminal.store[resType] || 0, free));
                    if (!(amount > 0)) continue;
                    amount = pro.freightBudget(fromRoom, room.name, resType, amount);
                    if (!(amount > 0) || amount < 100 && !tier(resType)) continue;
                    if (Game.market.calcTransactionCost(amount, fromRoom.name, room.name) >
                        (terminal.store[RESOURCE_ENERGY] || 0) - FREIGHT_ENERGY_FLOOR) continue;
                    if (fromRoom.terminal.send(resType, amount, room.name) === OK) {
                        terminal._send = true;
                        room.memory.lastFactoryDelivery = { tick: Game.time, from: fromRoom.name, resType, amount };
                        return;
                    }
                }
            }
        }
    },

    /** 能量严重溢出的房主动向 power 富余房要 power（每房一次，用 _power_vis 防重复）。 */
    powerPriorityProcess(room: any): void {
        if (StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY) > 250000 && StationCarry.roomMassStoreCnt(room, RESOURCE_POWER) <= 6000) { // 能量严重溢出
            const rooms = ManagerRooms.getNormalRoom().filter((e: any) => e.my && e.name !== room.name && e.terminal && !e.terminal._send)
                .map((e: any) => [e, StationCarry.roomMassStoreCnt(e, RESOURCE_POWER)]) // power 从大到小排序
                .sort((a: any[], b: any[]) => b[1] - a[1]).map((e: any) => e[0]);
            const targetRoom = rooms.find((e: any) => !e._power_vis && StationCarry.roomMassStoreCnt(e, RESOURCE_ENERGY) < 210000 && e.terminal.store[RESOURCE_POWER] > 1000);
            if (targetRoom) {
                targetRoom._power_vis = true;
                const pAmount = pro.freightBudget(targetRoom, room.name, RESOURCE_POWER, targetRoom.terminal.store[RESOURCE_POWER]);
                if (pAmount >= 100) {
                    targetRoom.terminal.send(RESOURCE_POWER, pAmount, room.name);
                    Logger.log("Resource", targetRoom.name + " -> " + room.name + " power " + pAmount);
                }
            }
        }
    },

    /**
     * 房间之间的资源平衡：补各房缺口（storage + terminal ≥ RES_BALANCE_ROOM，>3 倍才算富余）、
     * 能量急救、ops 特例与爆仓泄压。每房每 10 tick 一次，一次最多发一笔。
     */
    balanceWithOtherRoom(room: any): void {
        if ((Game.time + room.hashCode()) % 10 !== 0) return;
        pro.processRoom(room);
        pro.powerPriorityProcess(room);
        if (!room.terminal.cooldown && !room.terminal._send) {
            const targetRooms = ManagerRooms.getNormalRoom().filter((e: any) => e.my && e.name !== room.name && e.terminal)
                // 不传已废弃的 continuous=true：12-16 更新后终端运费不再按世界边缘环绕计算，
                // 按默认（不环绕）距离排序才与真实运费一致。
                .map((e: any): [any, number] => [e, Game.map.getRoomLinearDistance(e.name, room.name)])
                // 存量能量见底的房间优先（E53S21 停摆时不应被更近的普通需求挤掉）。
                // 每房能量只预计算一次：放进比较器每轮要读 N log N 次 storage/terminal store。
                .map(([e, dist]: [any, number]): [any, number, number] => [e, dist, StationCarry.roomMassStoreCnt(e, RESOURCE_ENERGY)])
                .sort((a: [any, number, number], b: [any, number, number]) => {
                    if (a[2] < 20000 || b[2] < 20000) return a[2] - b[2];
                    return a[1] - b[1];
                }).map((e: any) => e[0]);

            // 紧急要塞补给（无硬编码房名，按 meleeDefense.enabled === true 识别）：
            // 终端节点刚恢复连通时，优先从所有连通且有余量的己方房调拨 XUH2O / XGHO2 / XZHO2
            // （不再受 3×3000=9000 普通平衡线限制），并在要塞 terminal 缺启动能量时先送一笔种子能量用于 market.deal 付运费。
            for (const targetRoom of targetRooms) {
                if (targetRoom.memory?.meleeDefense?.enabled !== true) continue;
                if (typeof targetRoom.terminal.isActive === "function" && !targetRoom.terminal.isActive()) continue;
                if (typeof Utils !== "undefined" && Utils.terminalLinked
                    && !Utils.terminalLinked(room.name, targetRoom.name)) continue;
                const targetFree = targetRoom.terminal.store.getFreeCapacity?.() ?? Infinity;
                if (targetFree < 100) continue;
                for (const resType in EMERGENCY_DEFENSE_BOOSTS) {
                    const targetNeed = EMERGENCY_DEFENSE_BOOSTS[resType];
                    const have = StationCarry.roomMassStoreCnt(targetRoom, resType);
                    if (have >= targetNeed) continue;
                    const senderTotal = StationCarry.roomMassStoreCnt(room, resType);
                    const senderTm = room.terminal.store[resType] || 0;
                    const spare = senderTotal - EMERGENCY_DEFENSE_BOOST_KEEP;
                    if (senderTm < 90 || spare <= 0) continue;
                    let amount = Math.floor(Math.min(targetNeed - have, senderTm, spare, targetFree));
                    amount = pro.freightBudget(room, targetRoom.name, resType, amount);
                    if (amount < 90) continue;
                    if (room.terminal.send(resType, amount, targetRoom.name) === OK) {
                        room.terminal._send = true;
                        (pro.resRoomBalanceCache[room.name] = pro.resRoomBalanceCache[room.name] || {})[resType] = 1;
                        (pro.resRoomBalanceCache[targetRoom.name] = pro.resRoomBalanceCache[targetRoom.name] || {})[resType] = 1;
                        Logger.log("Resource", "fortress boost send : " + room.name + " -> " + targetRoom.name + " = (" + amount + ", " + resType + ")");
                        return;
                    }
                }
                const targetTmE = targetRoom.terminal.store[RESOURCE_ENERGY] || 0;
                if (targetTmE < 5000 && StationCarry.roomMassStoreCnt(targetRoom, RESOURCE_ENERGY) < 50000
                    && (room.terminal.store[RESOURCE_ENERGY] || 0) >= 20000) {
                    const seedAmt = pro.freightBudget(room, targetRoom.name, RESOURCE_ENERGY,
                        Math.min(15000, (room.terminal.store[RESOURCE_ENERGY] || 0) - 5000, targetFree));
                    if (seedAmt >= 1000 && room.terminal.send(RESOURCE_ENERGY, seedAmt, targetRoom.name) === OK) {
                        room.terminal._send = true;
                        room._energyTransferTick = Game.time;
                        Logger.log("Resource", "fortress seed energy : " + room.name + " -> " + targetRoom.name + " = " + seedAmt);
                        return;
                    }
                }
            }

            const sendAble: any = {}; // 计算哪些可以发送
            // 要塞房（meleeDefense.enabled === true）优先囤料：普通平衡不再把主防 T3 和能量往外调出
            const senderIsFortress = room.memory?.meleeDefense?.enabled === true;
            for (const resType of _.keys(RES_BALANCE_ROOM)) {
                if (resType === RESOURCE_ENERGY) continue; // 能量走下面的专用规则
                if (senderIsFortress && Object.prototype.hasOwnProperty.call(EMERGENCY_DEFENSE_BOOSTS, resType)) continue;
                const storageCnt = room.storage ? room.storage.store[resType] : 0;
                if (room.terminal.store[resType] + storageCnt > RES_BALANCE_ROOM[resType] * 3
                    && room.terminal.store[resType] >= RES_BALANCE_ROOM[resType]) {
                    sendAble[resType] = RES_BALANCE_ROOM[resType];
                }
            }
            // 用户 2026-12-17 能量调拨：总量（storage+terminal）超过 3×5 万平衡线、
            // terminal 还付得起运费（≥20000）即可发 —— 原规则要求 terminal ≥50000，
            // 实测 E34S29 terminal 49948 只差 52 就整条调拨被卡死。
            // 满级且墙满的富余房（energySurplus）另外按超过留存线的量加大额度。
            const roomEnergyTotal = (room.storage ? room.storage.store[RESOURCE_ENERGY] || 0 : 0)
                + (room.terminal.store[RESOURCE_ENERGY] || 0);
            if (!senderIsFortress && roomEnergyTotal > RES_BALANCE_ROOM[RESOURCE_ENERGY] * 3
                && room.terminal.store[RESOURCE_ENERGY] >= 20000) {
                sendAble[RESOURCE_ENERGY] = RES_BALANCE_ROOM[RESOURCE_ENERGY];
            }
            const energySurplus = senderIsFortress ? 0 : pro.energySurplus(room);
            if (energySurplus > 0) {
                sendAble[RESOURCE_ENERGY] = Math.max(sendAble[RESOURCE_ENERGY] || 0, energySurplus);
            }
            // 紧急能量援助（E53S21 恢复）：目标房能量见底时，本房 terminal ≥2 万且
            // storage+terminal 超 4 万的部分也可发，单笔最多 3 万。
            if (!senderIsFortress && sendAble[RESOURCE_ENERGY] === undefined) {
                const eStorage = room.storage ? (room.storage.store[RESOURCE_ENERGY] || 0) : 0;
                const eTerminal = room.terminal.store[RESOURCE_ENERGY] || 0;
                // 能量不充裕时不做普通房间间搬运（每次 send 都会消耗 transaction energy）。
                // 只有确实存在 <2 万能量的饥饿房，才从 >4 万缓冲的房紧急援助。
                const hasStarving = targetRooms.some((e: any) => StationCarry.roomMassStoreCnt(e, RESOURCE_ENERGY) < 20000);
                const surplus = eStorage + eTerminal - 40000;
                if (hasStarving && eTerminal >= 20000 && surplus > 0) {
                    sendAble[RESOURCE_ENERGY] = Math.min(eTerminal, surplus, 30000);
                }
            }
            // ops 特例（2026-11-03 实测）：ops 由 power creep 产出（全账号 12 只 ≈1/tick），3 倍门槛
            // （>9000）永不触发 —— 丰房卡在 terminal 3000 cap、饥房仅 37~198，故满格 3000 即算可发。
            if (sendAble[RESOURCE_OPS] === undefined
                && room.terminal.store[RESOURCE_OPS] >= RES_BALANCE_ROOM[RESOURCE_OPS]) {
                sendAble[RESOURCE_OPS] = room.terminal.store[RESOURCE_OPS];
            }
            for (const targetRoom of targetRooms) {
                for (const resType in sendAble) {
                    // 低能量模式：能量只救 <2 万的饥饿房，不再 50k <-> 50k 互相搬运。
                    if (resType === RESOURCE_ENERGY
                        && !StationHive.isEnergyAbundant()
                        && StationCarry.roomMassStoreCnt(targetRoom, RESOURCE_ENERGY) >= 20000) continue;
                    const requireCnt = pro.roomRequireCnt(targetRoom, resType);
                    if (requireCnt) {
                        let amount = Math.min(requireCnt, sendAble[resType]);
                        if (RESOURCE_ENERGY === resType) amount = Math.min(requireCnt, Math.floor(sendAble[resType] / 2));
                        // 用户 2026-12-17：送能量要先算账 —— 离得近 + 比市场「卖掉+买入」
                        // 便宜才送（energySendWorthIt），否则留给市场/本地消耗。
                        if (resType === RESOURCE_ENERGY
                            && !pro.energySendWorthIt(room.name, targetRoom.name, amount)) continue;
                        // 运费预算：远距离大额发送先把运费从发送端预算里扣掉
                        amount = pro.freightBudget(room, targetRoom.name, resType, amount);
                        if (amount < 100) continue;
                        const code = room.terminal.send(resType, amount, targetRoom.name);
                        if (code === OK) {
                            pro.resRoomBalanceCache[room.name][resType] = 1;
                            pro.resRoomBalanceCache[targetRoom.name][resType] = 1;
                            pro.roomRequireCal(targetRoom, resType, amount);
                            if (resType === RESOURCE_ENERGY) room._energyTransferTick = Game.time;
                        }
                        return;
                    }
                }
            }

            const storageFree = room.storage && room.storage.store.getFreeCapacity();
            if (storageFree < STORAGE_MIN_CAP_CNT) {
                let maxCnt = 0;
                let maxResType: any;
                if (room.storage.store[RESOURCE_ENERGY] > room.storage.store.getCapacity(RESOURCE_ENERGY) * 0.3) {
                    maxCnt = room.storage.store[RESOURCE_ENERGY];
                    maxResType = RESOURCE_ENERGY;
                }
                for (const k in room.storage.store) {
                    const resCnt = room.storage.store[k];
                    if (resCnt > maxCnt && room.terminal.store[k] > 100) {
                        if ((!NOT_FULL_SEND_RES_SET.has(k) && resCnt > 3000) || (resCnt > 100000 && k !== RESOURCE_ENERGY)) {
                            maxResType = k;
                            maxCnt = resCnt;
                        }
                    }
                }
                if (maxCnt) {
                    const sends = (targetRoom: any, mul: any): boolean => {
                        if (targetRoom.storage && targetRoom.storage.store.getFreeCapacity() > STORAGE_MIN_CAP_CNT * mul) {
                            const amount = pro.freightBudget(room, targetRoom.name, maxResType, Math.min(room.terminal.store[maxResType], 3000));
                            if (amount < 100) return false;
                            const code = room.terminal.send(maxResType, amount, targetRoom.name);
                            if (code === OK) Logger.log("Resource", "full storage send : " + room.name + " -> " + targetRoom.name + " = ( " + amount + " , " + maxResType + " ) ");
                            if (code === OK) return true;
                        }
                        return false;
                    };
                    if (targetRooms.find((e: any) => sends(e, 10))) return;
                    if (targetRooms.find((e: any) => sends(e, 5))) return;
                    if (targetRooms.find((e: any) => sends(e, 2))) return;
                }
            }
        }
    },

    /** storage 里没有非能量资源、且能量不到 1 万（或压根没有 storage/terminal）即视为见底。 */
    checkEmptyStorage(room: any): boolean {
        const storage: any = room.storage;
        const terminal: any = room.terminal;
        if (storage && terminal) {
            const resTypes = storage.store.getResTypeList();
            if (resTypes.filter((e: any) => e !== RESOURCE_ENERGY).head()) {
                return false;
            }
            if (storage.store[RESOURCE_ENERGY] > 10000) return false;
        }
        return true;
    },

    /** storage 见底时给一只空闲 carrier 派「清空 storage」任务（只登记，发送由 sendEmptyRoom 做）。 */
    storageEmpty(room: any): void {
        if ((Game.time + room.hashCode()) % 10 !== 0) return;
        if (!room.balancingTerminalResource && !pro.checkEmptyStorage(room)) {
            const carrier = room.creeps("carrier").filter((e: any) => e.isFree() && e.storeEmpty() && e.ticksToLive > 90).head();
            if (carrier) carrier.addTask([UtilsTask.task(room.storage, "roomStorageEmpty", "registerBalanceTerminalResource")]);
        }
    },

    /** 把 terminal 一半存量送给最近/指定/随机房（random 单笔上限 1 万，不足 TERMINAL_MIN_SEND 不发）。 */
    sendEmptyRoom(room: any, roomName: any): void {
        const terminal: any = room.terminal;
        if (terminal && !terminal.cooldown) {
            let targetRoom: any;
            if (!roomName) { // 获得最近的可发送房间
                targetRoom = ManagerRooms.getNormalRoom().filter((e: any) => e.my && e.terminal && e.name !== room.name)
                    .map((e: any) => [e, Game.map.getRoomLinearDistance(room.name, e.name)])
                    .sort((a: any[], b: any[]) => a[1] - b[1]).map((a: any) => a[0]).head();
            } else if (roomName === RANDOM_ROOM) {
                const rooms = ManagerRooms.getNormalRoom().filter((e: any) => e.my && e.name !== room.name
                    && e.terminal && e.storage.store.getFreeCapacity(RESOURCE_ENERGY) > 100000); // 必须要有空闲的容量
                if (rooms.length === 0) Logger.log("Resource", "you have not enough rooms");
                targetRoom = Utils.randomGet(_.sample(rooms, 1));
            } else {
                targetRoom = Game.rooms[roomName];
                if (!targetRoom || !targetRoom.my) Logger.log("Resource", FLAG_STORAGE_EMPTY + "_" + roomName + " is not yours");
            }
            if (targetRoom) {
                const res = terminal.store.getLessResTypesExceptEnergy();
                let resType = res.head();
                if (!resType) resType = RESOURCE_ENERGY;
                const energyCnt = terminal.store[RESOURCE_ENERGY];
                if (!energyCnt) return;
                // send 不接受非整数 amount（奇数能量 /2 出 x.5 时 ERR_INVALID_ARGS），
                // 且 TERMINAL_MIN_SEND=100 以下无法发送 —— 不足 100 就留着
                let amount = Math.floor(Math.min(energyCnt / 2, terminal.store[resType]));
                if (amount < TERMINAL_MIN_SEND) return;
                if (roomName === RANDOM_ROOM) amount = Math.min(amount, 10000);
                amount = pro.freightBudget(room, targetRoom.name, resType, amount);
                if (amount < TERMINAL_MIN_SEND) return;

                const code = terminal.send(resType, amount, targetRoom.name);
                Logger.log("Resource", "storageEmpty from ", room.name, "to", targetRoom.name, amount, resType, code);
            } else throw new Error("targetRoom not found");
        }
    },

    /** 终端护墙快没了：贵重资源先转走，别等终端被拆掉一起没了。 */
    terminalEvacuate(room: any): void {
        const terminal: any = room.terminal;
        if (!terminal || !terminal.my || terminal.cooldown > 0) return;
        const hostiles: any[] = room.getHostileCreeps ? room.getHostileCreeps() : room.find(FIND_HOSTILE_CREEPS);
        if (!hostiles.length) return;
        const rampart = room.lookForAt(LOOK_STRUCTURES, terminal.pos.x, terminal.pos.y)
            .find((s: any) => s.structureType === STRUCTURE_RAMPART && s.my);
        if (rampart && rampart.hits >= TERMINAL_EVAC_RAMPART_HITS) return;
        const target = pro.evacTarget(room);
        if (!target) return;
        const energy = terminal.store[RESOURCE_ENERGY] || 0;
        const valuables: string[] = Object.keys(terminal.store)
            .filter((r: string) => r !== RESOURCE_ENERGY && terminal.store[r] > 0)
            .sort((a: string, b: string) => evacRank(b) - evacRank(a) || terminal.store[b] - terminal.store[a]);
        const type: any = valuables[0] || (energy > TERMINAL_EVAC_ENERGY_KEEP ? RESOURCE_ENERGY : null);
        if (!type) return;
        const amount = type === RESOURCE_ENERGY ? energy - TERMINAL_EVAC_ENERGY_KEEP : terminal.store[type];
        const cost = Game.market.calcTransactionCost(amount, room.name, target.name);
        if (energy - cost < (type === RESOURCE_ENERGY ? 0 : TERMINAL_EVAC_ENERGY_KEEP / 2)) return;
        const code = terminal.send(type, amount, target.name);
        if (code === OK) Logger.log("Resource", "terminal evac", room.name, "->", target.name, type, amount);
    },

    /** 撤离目标：直线距离最近、有 terminal 且 terminal 空闲 >5000、无敌爬的自有房。 */
    evacTarget(room: any): any {
        let best: any;
        let bestDistance = Infinity;
        for (const name in Game.rooms) {
            const other: any = Game.rooms[name];
            if (name === room.name || !other.controller || !other.controller.my) continue;
            if (!other.terminal || !other.terminal.my || Game.flags?.["evacuate_" + name]?.pos.roomName === name) continue;
            if (other.find(FIND_HOSTILE_CREEPS).length) continue;
            if (other.terminal.store.getFreeCapacity() < 5000) continue;
            if (typeof Utils !== "undefined" && Utils.terminalLinked
                && !Utils.terminalLinked(room.name, name)) continue;
            const distance = Game.map.getRoomLinearDistance(room.name, name);
            if (distance < bestDistance) { bestDistance = distance; best = other; }
        }
        return best;
    },

    /** 每房每 10 tick 的平衡入口：有 storageEmpty 旗就走泄压，否则走常规平衡。 */
    exec(room: any): void {
        if (exitFlag(room)) return;
        // shard3 节能：房间间终端平衡放慢到 20 tick 一次（发送对 20 tick
        // 延迟不敏感），减少 processRoom/targetRooms 扫描的固定开销。
        const interval = (typeof isSaveCpu !== "undefined" && isSaveCpu) ? 20 : 10;
        if ((Game.time + room.hashCode()) % interval !== 0) return;
        pro.terminalEvacuate(room);
        // ManagerFlags.init 每 tick 已按可见房间缓存 flag 列表，直接复用，
        // 省掉两次 room.find(FIND_FLAGS) 扫描。
        const roomFlags = room.flags();
        if (roomFlags.find((flag: any) => SPECIAL_ROOM.has(flag.getPrefix()) && flag.getPrefix() !== FLAG_STORAGE_EMPTY)) return;
        const flag = roomFlags.filter((e: any) => e.getPrefix() === FLAG_STORAGE_EMPTY).head();
        if (flag) {
            const toRoomName = flag.getRoomName();
            pro.storageEmpty(room);
            if (room.terminal && room.terminal.store.getUsedCapacity(RESOURCE_ENERGY) > 5000) {
                pro.sendEmptyRoom(room, toRoomName);
            }
        } else {
            // 让撤离、进行中的作业、boost 补给与能量救援保持响应；
            // 20 CPU 分片上普通的库存搬运可以延后。
            if (Game.shard?.name === "shard3" && Game.cpu.bucket < 4000 && room.storage && room.terminal
                && !room._siege && !room._boost_need?.length
                && room.storage.store[RESOURCE_ENERGY] >= 50000 && room.terminal.store[RESOURCE_ENERGY] >= 5000
                && (Game.time + room.hashCode()) % 60 !== 0) return;
            pro.balance(room);
        }
    },

    /** 常规平衡：刷新缓存、派一只 carrier 做 terminal 内部归位、房间之间调拨与商品富集。 */
    balance(room: any): void {
        // 重建的 terminal 可能在 storage 尚不存在时就收到能量。
        if (room.terminal?.my && !room.storage && room.level >= 6 && room.spawn?.length) {
            pro.roomRequireInit(room);
            pro.resRoomBalanceCache[room.name] = {};
            const energy = room.terminal.store[RESOURCE_ENERGY] || 0;
            if (energy < 5000 && room.terminal.isActive() && !room.find(FIND_HOSTILE_CREEPS).length) {
                const need = Math.min(15000 - energy, room.terminal.store.getFreeCapacity());
                if (need >= 100) pro.roomRequireCal(room, RESOURCE_ENERGY, -need);
            }
            return;
        }
        if (!(room.storage && room.storage.my && room.terminal && room.terminal.my)) return;
        // 如果没更新过，或者30t跟新一次
        if (!pro.resRoomBalanceCache[room.name] || (Game.time + room.hashCode()) % 30 === 0) pro.update(room);

        // 要塞房（meleeDefense.enabled === true）专属 terminal -> storage 排空 carrier：
        // 只要 terminal 空位 <100k、或能量 >50k、或 XUH2O >3k，且 storage 仍有空余，
        // 固定指派 1 只 carrier 持续往 storage 搬空，其余 carrier 正常服务 hive。
        const allCarriers: any[] = room.creeps("carrier");
        const isFortress = room.memory?.meleeDefense?.enabled === true;
        const needFortressDrain = isFortress
            && (room.storage.store.getFreeCapacity?.() ?? 0) >= 1000
            && ((room.terminal.store.getFreeCapacity?.() ?? Infinity) < 100000
                || (room.terminal.store[RESOURCE_ENERGY] || 0) > 50000
                || (room.terminal.store.XUH2O || 0) > 3000);
        let drainCarrier = allCarriers.find((e: any) => e.memory?.drainTerminal === true);
        if (!needFortressDrain && drainCarrier) {
            delete drainCarrier.memory.drainTerminal;
            drainCarrier = null;
        }
        if (needFortressDrain && allCarriers.length >= 2) {
            if (!drainCarrier) {
                drainCarrier = allCarriers
                    .filter((e: any) => e.storeEmpty() && e.ticksToLive > 120)
                    .sort((a: any, b: any) => Number(b.isFree?.() === true) - Number(a.isFree?.() === true)
                        || (a.pos.getRangeTo?.(room.terminal) ?? 0) - (b.pos.getRangeTo?.(room.terminal) ?? 0)
                        || (b.ticksToLive || 0) - (a.ticksToLive || 0))[0];
                if (drainCarrier) drainCarrier.memory.drainTerminal = true;
            }
            if (drainCarrier && drainCarrier.isFree() && drainCarrier.storeEmpty() && drainCarrier.ticksToLive > 60) {
                drainCarrier.addTask([UtilsTask.task(room.terminal, "balanceTerminalResource", "registerBalanceTerminalResource")]);
                room.balancingTerminalResource = true;
            }
        }
        // hive 缺能时，唯一空闲 carrier 必须留给 hive 搬运，terminal/storage
        // 内部平衡让位于生存（W33N53/W34N52 的 bootstrap carrier 曾被它拐走）。
        // 例外：terminal 已接近满仓（<30k 空位）且 storage 富余时，放行排空以免堵死收发。
        const terminalNearlyFull = (room.terminal.store.getFreeCapacity?.() ?? Infinity) < 30000
            && (room.storage.store.getFreeCapacity?.() ?? 0) >= 30000
            && ((room.terminal.store[RESOURCE_ENERGY] || 0) > 100000
                || (room.terminal.store.XUH2O || 0) > 3000);
        if (!room.balancingTerminalResource && _.keys(pro.resRoomBalanceCache[room.name]).length > 0
            && (!StationHive.HiveNeedToFill(room) || terminalNearlyFull)) {
            const carrier = allCarriers.filter((e: any) => !e.memory?.drainTerminal && e.isFree() && e.storeEmpty() && e.ticksToLive > 90).head();
            if (carrier) carrier.addTask([UtilsTask.task(room.terminal, "balanceTerminalResource", "registerBalanceTerminalResource")]);
        }
        pro.balanceWithOtherRoom(room);
        // 用户 2026-12-17：满级且墙满房的富余能量 —— 没调拨出去就卖给出价最高的买单。
        pro.sellSurplusEnergy(room);
        pro.needBalanceWithPowerFactoryRoom(room);
    },
};

global.StrategyResourceBalance = pro;

export { pro as strategyResourceBalance };
