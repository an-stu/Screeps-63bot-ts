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
function evacRank(res: string): number {
    if (res === RESOURCE_POWER || res === RESOURCE_OPS) return 4;
    if (/^X[A-Z]*H2O$|^X[A-Z]*O2$/.test(res)) return 5;
    if (/_bar$/.test(res)) return 3;
    return 1;
}

/** storage 剩余容量低于该值（1 万）即视为爆仓，开始向外泄压。 */
const STORAGE_MIN_CAP_CNT = 10000;

/** 爆仓泄压的「未满格也可发」资源池：能量 + 8 种基础/中间资源。 */
const NOT_FULL_SEND_RES_SET: Set<string> = [RESOURCE_ENERGY as string, "U", "L", "K", "Z", "X", "O", "H", "G"].toSet();

/** 运费预算：发送端 terminal 至少保留这么多能量（运费 + 留给市场 deal 的底火）。 */
const FREIGHT_ENERGY_FLOOR = 2000;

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

    // bar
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

/** 标记本房 terminal 正在做内部归位，避免同一 tick 重复派单。 */
(Creep.prototype as any).registerBalanceTerminalResource = function (this: any): void {
    this.room.balancingTerminalResource = true;
};

/**
 * terminal 内部资源归位：把 terminal 各资源拉向 RES_BALANCE_ROOM，一次只搬缓存队列头的一种，
 * 搬不动的从缓存里删掉。会 `return this.popTask()`，故返回类型为 any。
 */
(Creep.prototype as any).balanceTerminalResource = function (this: any): any {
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
    if (energyReverse && this.ticksToLive > 30 && this.store.getResTypeList().length == 0 && storage) {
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
    while (resTypes.head()) {
        const resType = resTypes.head();
        const resCnt = RES_BALANCE_ROOM[resType] || RES_HOLD_ROOM[resType];
        if ((terminal.store[resType] || 0) != resCnt && storage.store[resType] && terminal.store.getFreeCapacity(resType) > 0
            || (terminal.store[resType] || 0) > resCnt && storage.store.getFreeCapacity(resType) > 0) break;
        delete needBalance[resTypes.shift() as string];
    }
    if (this._balanceTerminalResource > 5) return this.popTask();
    this._balanceTerminalResource = (this._balanceTerminalResource || 0) + 1;
    const resType = resTypes.head();
    if (resType && this.ticksToLive > 30 && this.store.getResTypeList().length == 0) {
        const resCount = (RES_BALANCE_ROOM[resType] || RES_HOLD_ROOM[resType]) - (terminal.store[resType] || 0);
        // storage 不许向 terminal 灌能量（除非 storage ≥10 万真有富余）：2026-11-04 实测这条把
        // 14 个房的 storage 灌到 0；terminal 的 5 万备火是 RCL8 市场房需求，低 RCL 房的缓冲更重要。
        if (resType == RESOURCE_ENERGY && resCount > 0 && sE < 100000) {
            delete needBalance[RESOURCE_ENERGY];
            return;
        }
        const ops = {
            resType: resType,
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
        if (resTypes.length == 1 && Math.abs(resCount) <= this.store.getFreeCapacity(resType)) {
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
        || !room.find(FIND_FLAGS).filter((e: any) => e.getPrefix() == FLAG_STORAGE_EMPTY).head()) {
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
        resType: resType,
    };
    const task = [
        UtilsTask.task(terminal, "fillRes", undefined, ops),
        UtilsTask.task(storage, "carryRes", undefined, ops),
    ];
    this.addTask(task);
    this.execLastTask();
};

const pro: any = {
    /** 每房待内部归位的资源缓存（房名 -> 资源名 -> 1），首次与每 30 tick 重算。 */
    resRoomBalanceCache: {},

    /** 重算某房需要内部归位的资源：terminal 与目标存量不等，且搬得动（有一侧有空位）。 */
    update(room: any): void {
        const needBalance: any = pro.resRoomBalanceCache[room.name] = {};
        RESOURCES_ALL.forEach((resType: any) => {
            const resCnt = RES_BALANCE_ROOM[resType] || RES_HOLD_ROOM[resType];
            if ((room.terminal.store[resType] || 0) != resCnt && room.storage.store[resType] && room.terminal.store.getFreeCapacity(resType) > 0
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
        if (pro.roomRequire[room.name][resType] == 0) delete pro.roomRequire[room.name][resType];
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
        const key = fromRoom.name + ">" + toRoomName;
        if (pro._txUnitCache === undefined) pro._txUnitCache = {};
        let unit = pro._txUnitCache[key];
        if (unit === undefined) {
            unit = Game.market.calcTransactionCost(100, fromRoom.name, toRoomName) / 100;
            pro._txUnitCache[key] = unit;
        }
        const energy = terminal.store[RESOURCE_ENERGY] || 0;
        const budget = Math.max(0, energy - FREIGHT_ENERGY_FLOOR);
        const costPerUnit = resType == RESOURCE_ENERGY ? 1 + unit : unit;
        const affordable = Math.floor(budget / Math.max(costPerUnit, 0.001));
        return Math.max(0, Math.min(amount, affordable));
    },

    /** 按 RES_BALANCE_ROOM 的 2 倍为标准算本房各资源缺口（负值登记进 roomRequire）。 */
    processRoom(room: any): void {
        pro.roomRequireInit(room);
        for (const resType of _.keys(RES_BALANCE_ROOM)) {
            const targetStorageCnt = room.storage ? (room.storage.store[resType] || 0) : 0;
            if ((room.terminal.store[resType] || 0) + targetStorageCnt < RES_BALANCE_ROOM[resType] * 2) {
                pro.roomRequireCal(room, resType, -(RES_BALANCE_ROOM[resType] * 2 - ((room.terminal.store[resType] || 0) + targetStorageCnt)));
            }
        }
    },

    /** 富集商品：把 power factory 商品从有余量的房调给高等级房（每 10 tick 一次，交易房含 level 6 商品）。 */
    needBalanceWithPowerFactoryRoom(room: any): void {
        // Factory production is restored in a later profile. Normal terminal
        // and storage balancing does not depend on its commodity tables.
        if (!global.StationFactory || !global.BALANCE_POWER_FACTORY_LIST || !global.BALANCE_POWER_FACTORY_MAP) return;
        if ((Game.time + room.hashCode()) % 10 != 0) return;
        const level = StrategyFactoryPowerCreep.getPowerFactoryLevel(room);
        const trade = room.flags("trade").length > 0 || room.name == TRADE_ROOM_NAME;
        if (level && room.terminal && room.storage && !room.terminal.cooldown) {
            const need: any = BALANCE_POWER_FACTORY_LIST[level].concat(trade ? BALANCE_POWER_FACTORY_LIST[6] : [])
                .filter((e: any) => (room.terminal.store[e[0]] || 0) + (room.storage.store[e[0]] || 0) < Math.min(3000, e[1] * 2)) // 少于2倍进行require
                .reduce((all: any, e: any) => {
                    all[e[0]] = Math.max(e[1] * 2 - (room.terminal.store[e[0]] || 0), all[e[0]] || 0);
                    return all;
                }, {} as any);
            const rooms = ManagerRooms.getNormalRoom().filter((e: any) => e.my && e.name != room.name && e.terminal && !e.terminal.cooldown)
                .map((e: any) => [e, StrategyFactoryPowerCreep.getPowerFactoryLevel(e) || 0])
                .sort((a: any[], b: any[]) => a[1] - b[1]); // 按等级从小到大排序
            for (const resType in need) {
                for (const fromRoomLevel of rooms) {
                    const resCnt = need[resType];
                    if (resCnt <= 0) continue;
                    const fromRoom = fromRoomLevel[0];
                    const fromLevel = fromRoomLevel[1];
                    if (fromRoom.terminal._send) continue;
                    const fromCnt = (fromRoom.terminal.store[resType] || 0) + (fromRoom.storage.store[resType] || 0);
                    if (fromCnt && (!fromLevel || Math.max((BALANCE_POWER_FACTORY_MAP[fromLevel][resType] || 0), trade ? (BALANCE_POWER_FACTORY_MAP[6][resType] || 0) : 0) * 2 < fromCnt)) {
                        let amount = Math.min(fromCnt, resCnt, fromRoom.terminal.store[resType]);
                        amount = pro.freightBudget(fromRoom, room.name, resType, amount);
                        if (amount < 100) continue;
                        const code = amount > 0 ? fromRoom.terminal.send(resType, amount, room.name) : ERR_NOT_ENOUGH_RESOURCES;
                        if (code == OK) {
                            Logger.log("Resource", "factory send ", code, fromRoom.name, resType, amount, room.name, resCnt);
                            need[resType] = need[resType] - amount;
                        }
                    }
                }
            }
        }
    },

    /** 能量严重溢出的房主动向 power 富余房要 power（每房一次，用 _power_vis 防重复）。 */
    powerPriorityProcess(room: any): void {
        if (StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY) > 250000 && StationCarry.roomMassStoreCnt(room, RESOURCE_POWER) <= 6000) { // 能量严重溢出
            const rooms = ManagerRooms.getNormalRoom().filter((e: any) => e.my && e.name != room.name && e.terminal && !e.terminal._send)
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
        if ((Game.time + room.hashCode()) % 10 != 0) return;
        pro.processRoom(room);
        pro.powerPriorityProcess(room);
        if (!room.terminal.cooldown && !room.terminal._send) {
            const targetRooms = ManagerRooms.getNormalRoom().filter((e: any) => e.my && e.name != room.name && e.terminal)
                .map((e: any): [any, number] => [e, Game.map.getRoomLinearDistance(e.name, room.name, true)])
                // 存量能量见底的房间优先（E53S21 停摆时不应被更近的普通需求挤掉）。
                // 每房能量只预计算一次：放进比较器每轮要读 N log N 次 storage/terminal store。
                .map(([e, dist]: [any, number]): [any, number, number] => [e, dist, StationCarry.roomMassStoreCnt(e, RESOURCE_ENERGY)])
                .sort((a: [any, number, number], b: [any, number, number]) => {
                    if (a[2] < 20000 || b[2] < 20000) return a[2] - b[2];
                    return a[1] - b[1];
                }).map((e: any) => e[0]);

            const sendAble: any = {}; // 计算哪些可以发送
            for (const resType of _.keys(RES_BALANCE_ROOM)) {
                const storageCnt = room.storage ? room.storage.store[resType] : 0;
                if (room.terminal.store[resType] + storageCnt > RES_BALANCE_ROOM[resType] * 3
                    && room.terminal.store[resType] >= RES_BALANCE_ROOM[resType]) {
                    sendAble[resType] = RES_BALANCE_ROOM[resType];
                }
            }
            // 紧急能量援助（E53S21 恢复）：目标房能量见底时，本房 terminal ≥2 万且
            // storage+terminal 超 4 万的部分也可发，单笔最多 3 万。
            if (sendAble[RESOURCE_ENERGY] === undefined) {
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
                    if (resType == RESOURCE_ENERGY
                        && !StationHive.isEnergyAbundant()
                        && StationCarry.roomMassStoreCnt(targetRoom, RESOURCE_ENERGY) >= 20000) continue;
                    const requireCnt = pro.roomRequireCnt(targetRoom, resType);
                    if (requireCnt) {
                        let amount = Math.min(requireCnt, sendAble[resType]);
                        if (RESOURCE_ENERGY == resType) amount = Math.min(requireCnt, Math.floor(sendAble[resType] / 2));
                        // 运费预算：远距离大额发送先把运费从发送端预算里扣掉
                        amount = pro.freightBudget(room, targetRoom.name, resType, amount);
                        if (amount < 100) continue;
                        const code = room.terminal.send(resType, amount, targetRoom.name);
                        if (code == OK) {
                            pro.resRoomBalanceCache[room.name][resType] = 1;
                            pro.resRoomBalanceCache[targetRoom.name][resType] = 1;
                            pro.roomRequireCal(targetRoom, resType, amount);
                        }
                        return;
                    }
                }
            }

            const storageFree = room.storage && room.storage.store.getFreeCapacity();
            if (storageFree < STORAGE_MIN_CAP_CNT) {
                let maxCnt = 0;
                let maxResType: any = undefined;
                if (room.storage.store[RESOURCE_ENERGY] > room.storage.store.getCapacity(RESOURCE_ENERGY) * 0.3) {
                    maxCnt = room.storage.store[RESOURCE_ENERGY];
                    maxResType = RESOURCE_ENERGY;
                }
                for (const k in room.storage.store) {
                    const resCnt = room.storage.store[k];
                    if (resCnt > maxCnt && room.terminal.store[k] > 100) {
                        if ((!NOT_FULL_SEND_RES_SET.has(k) && resCnt > 3000) || (resCnt > 100000 && k != RESOURCE_ENERGY)) {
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
                            if (code == OK) Logger.log("Resource", "full storage send : " + room.name + " -> " + targetRoom.name + " = ( " + amount + " , " + maxResType + " ) ");
                            if (code == OK) return true;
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
            if (resTypes.filter((e: any) => e != RESOURCE_ENERGY).head()) {
                return false;
            }
            if (storage.store[RESOURCE_ENERGY] > 10000) return false;
        }
        return true;
    },

    /** storage 见底时给一只空闲 carrier 派「清空 storage」任务（只登记，发送由 sendEmptyRoom 做）。 */
    storageEmpty(room: any): void {
        if ((Game.time + room.hashCode()) % 10 != 0) return;
        if (!room.balancingTerminalResource && !pro.checkEmptyStorage(room)) {
            const carrier = room.creeps("carrier").filter((e: any) => e.isFree() && e.storeEmpty() && e.ticksToLive > 90).head();
            if (carrier) carrier.addTask([UtilsTask.task(room.storage, "roomStorageEmpty", "registerBalanceTerminalResource")]);
        }
    },

    /** 把 terminal 一半存量送给最近/指定/随机房（random 单笔上限 1 万，不足 TERMINAL_MIN_SEND 不发）。 */
    sendEmptyRoom(room: any, roomName: any): void {
        const terminal: any = room.terminal;
        if (terminal && !terminal.cooldown) {
            let targetRoom: any = undefined;
            if (!roomName) { // 获得最近的可发送房间
                targetRoom = ManagerRooms.getNormalRoom().filter((e: any) => e.my && e.terminal && e.name != room.name)
                    .map((e: any) => [e, Game.map.getRoomLinearDistance(room.name, e.name, true)])
                    .sort((a: any[], b: any[]) => a[1] - b[1]).map((a: any) => a[0]).head();
            } else if (roomName == RANDOM_ROOM) {
                const rooms = ManagerRooms.getNormalRoom().filter((e: any) => e.my && e.name != room.name
                    && e.terminal && e.storage.store.getFreeCapacity(RESOURCE_ENERGY) > 100000); // 必须要有空闲的容量
                if (rooms.length == 0) Logger.log("Resource", "you have not enough rooms");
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
                if (roomName == RANDOM_ROOM) amount = Math.min(amount, 10000);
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
        let best: any = undefined;
        let bestDistance = Infinity;
        for (const name in Game.rooms) {
            const other: any = Game.rooms[name];
            if (name === room.name || !other.controller || !other.controller.my) continue;
            if (!other.terminal || !other.terminal.my) continue;
            if (other.find(FIND_HOSTILE_CREEPS).length) continue;
            if (other.terminal.store.getFreeCapacity() < 5000) continue;
            const distance = Game.map.getRoomLinearDistance(room.name, name);
            if (distance < bestDistance) { bestDistance = distance; best = other; }
        }
        return best;
    },

    /** 每房每 10 tick 的平衡入口：有 storageEmpty 旗就走泄压，否则走常规平衡。 */
    exec(room: any): void {
        // shard3 节能：房间间终端平衡放慢到 20 tick 一次（发送对 20 tick
        // 延迟不敏感），减少 processRoom/targetRooms 扫描的固定开销。
        const interval = (typeof isSaveCpu !== "undefined" && isSaveCpu) ? 20 : 10;
        if ((Game.time + room.hashCode()) % interval != 0) return;
        pro.terminalEvacuate(room);
        // ManagerFlags.init 每 tick 已按可见房间缓存 flag 列表，直接复用，
        // 省掉两次 room.find(FIND_FLAGS) 扫描。
        const roomFlags = room.flags();
        if (roomFlags.find((flag: any) => SPECIAL_ROOM.has(flag.getPrefix()) && flag.getPrefix() != FLAG_STORAGE_EMPTY)) return;
        const flag = roomFlags.filter((e: any) => e.getPrefix() == FLAG_STORAGE_EMPTY).head();
        if (flag) {
            const toRoomName = flag.getRoomName();
            pro.storageEmpty(room);
            if (room.terminal && room.terminal.store.getUsedCapacity(RESOURCE_ENERGY) > 5000) {
                pro.sendEmptyRoom(room, toRoomName);
            }
        } else pro.balance(room);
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
        if (!pro.resRoomBalanceCache[room.name] || (Game.time + room.hashCode()) % 30 == 0) pro.update(room);

        // hive 缺能时，唯一空闲 carrier 必须留给 hive 搬运，terminal/storage
        // 内部平衡让位于生存（W33N53/W34N52 的 bootstrap carrier 曾被它拐走）。
        if (!room.balancingTerminalResource && _.keys(pro.resRoomBalanceCache[room.name]).length > 0
            && !StationHive.HiveNeedToFill(room)) {
            const carrier = room.creeps("carrier").filter((e: any) => e.isFree() && e.storeEmpty() && e.ticksToLive > 90).head();
            if (carrier) carrier.addTask([UtilsTask.task(room.terminal, "balanceTerminalResource", "registerBalanceTerminalResource")]);
        }
        pro.balanceWithOtherRoom(room);
        pro.needBalanceWithPowerFactoryRoom(room);
    },
};

global.StrategyResourceBalance = pro;

export { pro as strategyResourceBalance };
