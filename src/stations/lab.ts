/**
 * 实验室站（原 modules/station_lab.js，global.StationLab）。
 *
 * 三块职责：
 *  1. 反应：center labs 两两反应出化合物，产物进 other labs；
 *  2. boost：给 creep 上强化（按任务声明的资源需求），期间暂停反应保证原料；
 *  3. 卸强化：退役爬回 lab 前先 unboost，把资源收回来。
 *
 * 模块挂载 global.StationLab，并导出 stationLab。
 */

/** 化合物 -> [原料A, 原料B]。 */
global.LAB_REACTIONS = (function buildReactions(): { [product: string]: string[] } {
    const map: { [product: string]: string[] } = {};
    for (const a in REACTIONS) {
        for (const b in (REACTIONS as any)[a]) {
            const product = (REACTIONS as any)[a][b];
            if (!map[product]) map[product] = [a, b];
        }
    }
    return map;
}());

/** 反应优先级（自定义排序：短周期/基础化合物在前）。 */
global.LAB_REACTIONS_KEYS = ["G", "ZK", "UL", "GH", "LH", "OH", "GH2O", "LHO2", "LO", "KO", "KH", "ZO", "GO", "UO", "UH", "ZH", "UHO2", "KH2O", "ZHO2", "UH2O", "KHO2", "LH2O", "GHO2", "ZH2O", "XUHO2", "XZHO2", "XLHO2", "XUH2O", "XKHO2", "XKH2O", "XLH2O", "XGH2O", "XGHO2", "XZH2O"];

/** 战斗部件 -> BOOSTS 动作名（LOOKUP 时要把部件名转小写）。 */
global.FIGHT_BOOST_RES_MAP = {
    [MOVE]: "fatigue", [TOUGH]: "damage", [HEAL]: "heal",
    [RANGED_ATTACK]: "rangedAttack", [ATTACK]: "attack", [WORK]: "dismantle",
};

/** 各类强化化合物至少保留的库存（跨房共享池的硬底线）。 */
global.BOOST_RES_HOLD = {
    G: 6000,
    LH: 9000,
    GH: 18000,
    KH: 9000,
    KO: 9000,
    LO: 12000,
    GH2O: 15000,
    LH2O: 15000,
    LHO2: 9000,
    UH2O: 15000,
    UHO2: 15000,
    KH2O: 9000,
    ZHO2: 9000,
    GHO2: 9000,
    XLHO2: 500000,
    XLH2O: 500000,
    XGHO2: 500000,
    XGH2O: 50000,
    XZHO2: 500000,
    XZH2O: 500000,
    XUH2O: 500000,
    XUHO2: 50000,
    XKHO2: 500000,
    XKH2O: 50000,
};

/** 动作 -> 可用强化化合物（按名称长度升序，短的先）。 */
global.BOOST_RES = (function buildBoostRes(): { [action: string]: string[] } {
    const map: { [action: string]: string[] } = {};
    _.values(BOOSTS).forEach((mp: any) => {
        for (const resType in mp) {
            for (const action in mp[resType]) {
                map[action] = map[action] || [];
                map[action].push(resType);
            }
        }
    });
    for (const action in map) {
        map[action] = map[action].sort((a, b) => a.length - b.length);
    }
    return map;
}());
delete (BOOST_RES as any).rangedMassAttack; // 与 rangedAttack 重复
delete (BOOST_RES as any).rangedHeal; // 与 heal 重复
delete (BOOST_RES as any).repair; // 与 build 重复
global.BOOST_RES_KEYS = _.keys(BOOST_RES);

/** 登记“本 tick 有 lab 搬运/反应搬运在做”。 */
Creep.prototype.registerStationLabCarry = function (this: any): void {
    this.mainRoom().carryLabs = true;
    this.mainRoom()._Lab_reaction_carrier = this;
};

/** 把本 creep 任务链里的强化需求登记到房间（boost 调度依据）。 */
Creep.prototype.registerBoostCreep = function (this: any): void {
    if (this.checkBoosted) return;
    this.checkBoosted = true;
    this.memory.isBoost = true; // 标记这个 creep 有 boost 行为
    this.room._boost_need = this.room._boost_need || [];
    const active = !this.spawning && this.lastTask();
    for (const task of this.memory.tasks) {
        if (task.taskName === "boostCreepBodyPart") {
            this.room._boost_need.unshift(task.data);
            if (task === active) {
                const next = nextBoostCompound(task.data);
                if (next) (this.room._boost_waiting ||= new Set()).add(next);
            }
        }
    }
};

const DEFAULT_BOOST_WAIT = 200;
const REQUIRED_T3_BOOST_WAIT = 350;

function nextBoostCompound(data: any): string | undefined {
    let next: string | undefined;
    for (const compound in data) {
        if (data[compound] > 0 && (!next || compound < next)) next = compound;
    }
    return next;
}

/**
 * 给 creep 上强化：按任务声明的资源逐种执行（一种资源一个 lab）。
 *
 * 期限锚定在**首次执行**：任务创建时写入的 boostExpire 会被排队等待吃掉
 * ——单 spawn 房 PB 团队的第二只要等第一只出生完才开始造，200 tick 窗口
 * 经常在执行前就耗尽，一进场就被判过期、裸奔出门送死。
 */
Creep.prototype.boostCreepBodyPart = function (this: any): void {
    if (this.spawning) return;
    const task = this.lastTask();
    const isOuterDefenser = this.memory.role === "outerHarvestDefenser";
    // 首次执行才给完整窗口：普通强化 200 tick，必须满 T3 的小队 350 tick；
    // 外矿防守爬非强制强化最多等 80 tick 就到点带现有部件出发（防在出兵房门口罚站 200t 挡路）。
    if (task.boostStart == null) {
        task.boostStart = Game.time;
        task.boostExpire = Game.time + (task.requireFullT3
            ? REQUIRED_T3_BOOST_WAIT : isOuterDefenser ? 80 : DEFAULT_BOOST_WAIT);
    } else if (isOuterDefenser && !task.requireFullT3 && task.boostStart + 80 < task.boostExpire) {
        task.boostExpire = task.boostStart + 80;
    }
    const resType = nextBoostCompound(task.data);
    if (Game.time > task.boostExpire || !resType) {
        if (task.requireFullT3 && (resType || this.body?.length !== 50
            || !this.body.every((p: any) => p.hits > 0 && p.boost?.startsWith("X")))) {
            this.memory.isBoost = false;
            const mem = this.room.memory[pro.stationName] ||= {};
            mem.lastRequiredBoostFailure = { tick: Game.time, creep: this.name, compound: resType || null };
            // Drop the entire mission so a partially boosted member cannot
            // register with its squad or start a portal journey after expiry.
            this.memory.roomName = this.room.name;
            this.memory.tasks = [];
            this.addTask(UtilsTask.taskData("recycleCreep"));
            return;
        }
        if (!task.requireFullT3) this.memory.isBoost = false;
        // 外矿防守非强制强化到点未完成：清掉 requiredBoostRes，让它用现有体型去执行 outerDefense，不被判 incomplete 回收。
        if (isOuterDefenser && resType) delete this.memory.requiredBoostRes;
        // 用户 2026-12-02：pathTime 从 boost 完成起算，首程来 lab 的路/等待不算。
        this.memory.boostDoneTime = Game.time;
        this.popTask().execLastTask();
        return;
    }
    const data = task.data;
    // 用户 2026-12-12：lab/仓库/终端/在途都没有这种化合物 ⇒ 等到过期也不会有，
    // 非强制满 T3 的任务直接跳过这一项，别让整队原地罚站到超时；
    // requireFullT3 的任务仍交给过期检查（不满足就回收），语义不变。
    if (!pro.getBoostSupply(this.room, resType)) {
        delete data[resType];
        if (!task.requireFullT3 && !nextBoostCompound(data)) {
            this.memory.isBoost = false;
            this.memory.boostDoneTime = Game.time;
            this.popTask().execLastTask();
        }
        return;
    }
    this.say(resType);
    const lab: any = pro.getBoostLab(this.room, resType);
    if (!lab) {
        // 化合物还没到 lab（getBoostSupply 因仓库/终端有货而为真）：去 lab 群附近待命，不占 spawn/路口干站。
        const labs = this.room.find(FIND_MY_STRUCTURES).filter((s: any) => s.structureType === STRUCTURE_LAB);
        const spot = labs[0];
        if (spot && !this.pos.inRangeTo(spot, 3)) this.moveTo(spot, { range: 3, reusePath: 15 });
        return;
    }
    const boostCnt = Math.min(Math.floor((lab.store[resType] || 0) / 30),
        Math.floor((lab.store[RESOURCE_ENERGY] || 0) / 20), Math.floor(data[resType] / 30));
    if (!boostCnt) {
        // lab 暂缺料/缺能：贴近到 range 1 等补料，补料后下一 tick 直接 boost，不用多花十几 tick 赶路。
        if (!this.pos.inRangeTo(lab, 1)) this.moveTo(lab, { range: 1, reusePath: 10 });
        return;
    }
    const code = lab._used ? ERR_TIRED : lab.boostCreep(this, boostCnt);
    if (code === OK) {
        lab._used = true;
        if (boostCnt * 30 === data[resType]) {
            delete data[resType];
            // The successful Lab intent updates body boosts on the next tick.
            // 不能同 tick 立刻 execLastTask()：否则下一任务会读到「尚未生效的旧 body」
            // 把刚强化完的满配爬误判成未强化并当场送进 recycleCreep
            // （2026-12-20 shard2_78873711_2 实测：796→196→792，TTL≈1490 原地回收）。
            if (!task.requireFullT3 && !nextBoostCompound(data)) {
                // 用户 2026-12-02：boost 完成后才开始计 pathTime。
                this.memory.boostDoneTime = Game.time;
                this.popTask();
                return;
            }
        } else {
            data[resType] -= boostCnt * 30;
        }
    } else {
        this.moveTo(lab);
    }
};

/** 登记“路上带着的强化原料”，供 boostAble 扣减。 */
Creep.prototype.registerCarryBoostRes = function (this: any): void {
    this.mainRoom().carryLabs = true;
    this.room._boost_res_carry = this.room._boost_res_carry || {};
    for (const resType of this.store.getResTypeList()) {
        this.room._boost_res_carry[resType] = this.store[resType];
    }
};

Creep.prototype.registerUnboostCreep = function (this: any): void {
    void this;
};

/**
 * 卸强化：走到 lab 中心后 unboost；卸完若还够跑回控制器就补回升级任务，
 * 否则就地退役。
 */
Creep.prototype.UnboostCreepBodyPart = function (this: any): void {
    const needUnboost = this.body.filter((e: any) => e.boost).length;
    const container: any = this.lastTaskObj();
    if (needUnboost && container) {
        if (this.pos.isEqualTo(container)) {
            const obj = this.room.memory[pro.stationName];
            const labs = (obj.centerLabs.concat(obj.otherLabs)).map((id: string) => Game.getObjectById(id)).filter(Boolean);
            for (const lab of labs as any[]) {
                if (lab.pos.isNearTo(this) && lab.cooldown === 0) {
                    lab.unboostCreep(this);
                    return;
                }
            }
        } else {
            this.moveTo(container);
        }
    } else {
        this.popTask();
        const mainRoom = this.mainRoom();
        if (this.memory.role === "upgrader") {
            // Reconcile legacy in-flight tasks too. If the container vanished,
            // boosts still on the body must not be counted as recovered.
            this.memory.needUnboost = needUnboost;
            this.memory.unboostCheck = true;
            const pathTime = mainRoom && mainRoom.memory.stationUpgrade
                ? (mainRoom.memory.stationUpgrade.pathTime || 0) : 0;
            // 用户 2026-12-02：卸完后剩余寿命还超过 pathTime（够跑回控制器继续
            // 干活）就补回升级任务回去升级；否则直接自杀，别在 lab 旁白站。
            if (needUnboost === 0 && container && this.ticksToLive <= pathTime) {
                this.suicide();
                return;
            }
        }
        // 卸强化会把 upgrader 的**唯一一条**任务（upgradeKeeper）弹掉；卸干净
        // 且寿命够、或 !container（卸不了）时，都要把升级任务补回继续干活。
        if (this.memory.role === "upgrader"
            && this.ticksToLive > 0
            && this.memory.tasks && !this.memory.tasks.length
            && mainRoom && mainRoom.controller
            && global.StationUpgrade) {
            this.addTask(StationUpgrade.generatorUpgradeKeeperTask(mainRoom));
            this.registerStationUpgrade();
        }
        this.execLastTask();
    }
};

const REACTION_AMOUNT = typeof (LAB_REACTION_AMOUNT as any) === "undefined" ? 5 : (LAB_REACTION_AMOUNT as any);
const LAB_MINERAL_CAP = 3000;
const LAB_ENERGY_CAP = 2000;
const LAB_ENERGY_RESERVE = 20000;

function storeAmount(object: any, resType: string): number {
    if (!object || !object.store) return 0;
    const store = object.store;
    if (typeof store.getUsedCapacity === "function") return store.getUsedCapacity(resType) || 0;
    return store[resType] || 0;
}
function roomMassStock(room: any, resType: string): number {
    return storeAmount(room && room.storage, resType) + storeAmount(room && room.terminal, resType);
}
function storeFreeCapacity(object: any, resType: string, cap: number): number {
    if (!object || !object.store) return 0;
    if (typeof object.store.getFreeCapacity === "function") return object.store.getFreeCapacity(resType) || 0;
    return Math.max(0, cap - storeAmount(object, resType));
}
function reactionMinInput(): number {
    return Game.shard?.name === "shard3" ? 3000 : REACTION_AMOUNT;
}
function fastLabRefill(): boolean {
    return Game.shard?.name !== "shard3";
}
function pendingFillAmounts(room: any): { [key: string]: number } {
    const pending: { [key: string]: number } = {};
    if (!room || typeof room.creeps !== "function") return pending;
    for (const creep of room.creeps("carrier") || []) {
        for (const task of (creep && creep.memory && creep.memory.tasks) || []) {
            if (!task || task.taskName !== "fillRes" || !task.id || !task.resType
                || !Number.isFinite(task.resCount)) continue;
            const key = task.id + ":" + task.resType;
            pending[key] = (pending[key] || 0) + task.resCount;
        }
    }
    return pending;
}

const pro = {
    stationName: "stationLab",

    /**
     * 这个房间的资源是否够这组 boost。
     *
     * @param boostResMap { "GH2O": 3, "KH": 3 }
     */
    boostAble(room: any, boostResMap: any): boolean {
        // The energy floor exists so the boost run has fuel; the terminal is
        // just as usable as storage, and a room whose terminal is full while
        // storage sits at 0 used to fail every dispatch (W31N55, 2026-12-11).
        // Lab energy counts too: boosting spends the lab's own energy, and a
        // room that moved its buffer into the hive still boosts fine.
        const boostEnergy = (room && room.storage ? room.storage.store[RESOURCE_ENERGY] || 0 : 0)
            + (room && room.terminal ? room.terminal.store[RESOURCE_ENERGY] || 0 : 0)
            + (room && room.lab ? room.lab.reduce((n: number, l: any) => n + (l.store[RESOURCE_ENERGY] || 0), 0) : 0);
        if (room && room.storage && boostEnergy < 10000) return false;
        if (room.controller.progress > room.controller.progressTotal) return false;
        const obj = room.memory[pro.stationName] || (room.memory[pro.stationName] = {});
        if (!obj.centerLabs || !obj.centerLabs.length) return false;
        const fillingRes: { [res: string]: number } = {};
        if (obj.stat === "fill") {
            // 手工复位（delete memory.stationLab.reacting）会留下
            // stat=='fill' 而 reacting 为空的组合：裸查 LAB_REACTIONS[undefined]
            // 抛 TypeError，之后每次 spawn 规划调 boostAble 都炸。
            if (!obj.reacting) return false;
            // centerLabs 里的 id 可能已死（lab 被拆后 30 tick 缓存窗口）：
            // 裸取 .store 抛 TypeError 会让**所有** spawn 规划失败。
            const labA: any = Game.getObjectById(obj.centerLabs[0]);
            const labB: any = Game.getObjectById(obj.centerLabs[1]);
            if (!labA || !labB) return false;
            const a = LAB_REACTIONS[obj.reacting][0];
            const aCnt = labA.store[a] || 0;
            fillingRes[a] = 3000 - aCnt;
            const b = LAB_REACTIONS[obj.reacting][1];
            const bCnt = labB.store[b] || 0;
            fillingRes[b] = 3000 - bCnt;
            if (room._Lab_reaction_carrier) {
                fillingRes[a] -= room._Lab_reaction_carrier.store[a] || 0;
                fillingRes[b] -= room._Lab_reaction_carrier.store[b] || 0;
            }
        }
        const registerMap = pro.getRegBoostMap(room); // 注册时已占用、要减掉
        for (const resType in boostResMap) {
            const carryCnt = room._boost_res_carry ? (room._boost_res_carry[resType] || 0) : 0;
            let storeCnt = room.storage ? room.storage.store[resType] || 0 : 0;
            storeCnt += (room.terminal && room.terminal.store[resType]) || 0;
            room.memory[pro.stationName].boostLabMap = room.memory[pro.stationName].boostLabMap || {};
            // boostLabMap 里的死 id（lab 被拆）在这里同样要滤掉。
            const labCnt = (room.memory[pro.stationName].boostLabMap[resType] || [])
                .map((id: string) => Game.getObjectById(id)).filter(Boolean)
                .reduce((all: number, lab: any) => all + (lab.store[resType] || 0), 0);
            if ((storeCnt + carryCnt + labCnt - (fillingRes[resType] || 0)) - (registerMap[resType] || 0) < boostResMap[resType]
                && boostResMap[resType] > 0) return false;
        }
        return true;
    },

    /** 战斗 body -> 强化资源需求表（部件名统一转小写再查表）。 */
    getFightBodyResMap(bodys: string[], level: number): any {
        // calcBodyPart 产出的是**大写**部位名（"WORK"/"MOVE"），而
        // FIGHT_BOOST_RES_MAP 的键是**小写**（由 [MOVE]="move" 等常量构造）。
        // 不归一的话查表恒 undefined，boost 清单变成 {undefined:N}，
        // boostAble 恒 false —— 所有战争强化静默空转。
        return bodys.reduce((a: any, e: string) => {
            const t = (BOOST_RES as any)[(FIGHT_BOOST_RES_MAP as any)[e.toLowerCase()]][level];
            a[t] = (a[t] || 0) + 30;
            return a;
        }, {});
    },

    /** 找能负担该动作的最高强化等级（-1 表示都不够）。 */
    boostAbleLevel(room: any, action: string, partCnt: number, maxLevel = 2, minLevel = 0): number {
        for (let i = maxLevel; i >= minLevel; i--) {
            if (pro.boostAble(room, { [(BOOST_RES as any)[action][i]]: partCnt * 30 })) return i;
        }
        return -1;
    },

    generatorBoostLevelTask(room: any, action: string, partCnt: number, level: number): any[] {
        const data = { [(BOOST_RES as any)[action][level]]: partCnt * 30 };
        return pro.generatorBoostResTask(data, room);
    },

    generatorBoostFightBodyTask(bodys: string[], level: number, room?: any, options?: any): any[] {
        return pro.generatorBoostResTask(pro.getFightBodyResMap(bodys, level), room, options);
    },

    /** 生成 boost 任务（同时登记房间需求）。 */
    generatorBoostResTask(data: any, room?: any, options?: any): any[] {
        if (room) {
            if (!room._boost_need) room._boost_need = [];
            room._boost_need.unshift(data);
        }
        const required = options?.requireFullT3 === true;
        return [UtilsTask.taskData("boostCreepBodyPart", "registerBoostCreep", {
            data,
            boostExpire: Game.time + (required ? REQUIRED_T3_BOOST_WAIT : DEFAULT_BOOST_WAIT),
            ...(required ? { requireFullT3: true } : {}),
        })];
    },

    /** 汇总本 tick 所有 creep 的强化需求。 */
    getRegBoostMap(room: any): any {
        const boostMap: any = {};
        if (room._boost_need) {
            for (const boosNeed of room._boost_need) {
                for (const resType in boosNeed) {
                    boostMap[resType] = (boostMap[resType] || 0) + (boosNeed[resType] || 0);
                }
            }
        }
        return boostMap;
    },

    /** 取某个强化资源对应的 lab（取反应物最少的那只）。 */
    getBoostLab(room: any, resType: string): any {
        const obj = room.memory[pro.stationName] || (room.memory[pro.stationName] = {});
        const boostLabMap = (obj.boostLabMap = obj.boostLabMap || {});
        // boostLabMap 里的 id 可能已死（lab 被拆）：滤掉后再取，否则
        // b.getLabReactionCnt() 对 null 抛 TypeError。
        const labs = (boostLabMap[resType] || []).map((id: string) => Game.getObjectById(id)).filter(Boolean)
            .sort((a: any, b: any) => b.getLabReactionCnt() - a.getLabReactionCnt());
        return labs.head();
    },

    /**
     * 房间内这种化合物的总补给：已登记 lab + storage + terminal + 在途 carrier。
     * 为 0 表示 boost 永远等不到，调用方应跳过而不是耗到超时（训练服缺 XZH2O 实测）。
     */
    getBoostSupply(room: any, resType: string): number {
        if (!room) return 0;
        let cnt = 0;
        const obj = room.memory && room.memory[pro.stationName];
        const ids = (obj && obj.boostLabMap && obj.boostLabMap[resType]) || [];
        for (const id of ids) {
            const lab: any = Game.getObjectById(id);
            if (lab) cnt += lab.store[resType] || 0;
        }
        if (room.storage) cnt += room.storage.store[resType] || 0;
        if (room.terminal) cnt += room.terminal.store[resType] || 0;
        if (room._boost_res_carry) cnt += room._boost_res_carry[resType] || 0;
        return cnt;
    },

    /** 取一个空闲 lab（若动到 center labs 则停止反应）。 */
    getNoBoostLab(room: any, resType?: string): any {
        const obj = room.memory[pro.stationName] || (room.memory[pro.stationName] = {});
        const boostLabMap = (obj.boostLabMap = obj.boostLabMap || {});
        // 同 getBoostLab：死 id（lab 被拆）过滤后再参与排序/取用。
        const labs = (obj.otherLabs.concat(obj.centerLabs)).map((id: string) => Game.getObjectById(id)).filter(Boolean) as any[];
        const allUsed = _.values(boostLabMap).flat();
        const free = labs.filter((e: any) => !allUsed.contains(e.id));
        const out = free.find((e: any) => resType && e.store?.[resType] > 0)
            || free.find((e: any) => !e.mineralType) || free[0];
        if (!obj.centerLabs || !out) return undefined;
        if (obj.centerLabs.contains(out.id)) { // 如果动到了中心 lab 就停止反应
            obj.stat = "clear";
        }
        return out;
    },

    /** 计算 lab 还需要填充哪些强化资源（并按需分配 lab）。 */
    checkBoostLabsNeed(room: any, force = false): any {
        if (!force && Game.shard?.name === "shard3" && (Game.time + room.hashCode()) % 3 !== 0) return;
        const obj = room.memory[pro.stationName];
        const boostLabMap = obj.boostLabMap;
        const regBoostMap = pro.getRegBoostMap(room); // 需要的数量
        for (const resType in boostLabMap) {
            if (!regBoostMap[resType]) delete boostLabMap[resType];
        }
        const boostRequires: any = {}; // 还没填好的
        for (const resType in regBoostMap) {
            if (!boostLabMap[resType]) boostLabMap[resType] = [];
            const currentLabs = boostLabMap[resType].map((id: string) => Game.getObjectById(id)).filter((e: any) => e) as any[];
            const regCnt = regBoostMap[resType];
            const carryCnt = room._boost_res_carry ? (room._boost_res_carry[resType] || 0) : 0;
            const currentSum = currentLabs.reduce((all: number, a: any) => all + (a.store[resType] || 0), 0) + carryCnt;
            if (currentSum < regCnt) {
                boostRequires[resType] = regCnt - currentSum;
                // 只补到容量够用为止；一次最多补一个 lab，后续再按需扩。
                const allCap = currentLabs.length * 3000;
                if (allCap < regCnt) {
                    const freeLab = pro.getNoBoostLab(room, resType);
                    if (freeLab && currentLabs.length === 0) {
                        currentLabs.push(freeLab);
                        boostLabMap[resType] = currentLabs.map((e: any) => e.id);
                    }
                }
            }
        }
        room._boost_requires = boostRequires;
        return boostRequires;
    },

    generatorUnboostTask(room: any): any[] {
        const container = StationLab.getUnboostContainer(room);
        if (!container) return [];
        return [UtilsTask.task(container, "UnboostCreepBodyPart", "registerUnboostCreep")];
    },

    /** 卸强化容器的 id（缓存于房间记忆）。 */
    getUnboostContainer(room: any): any {
        if (room.memory[pro.stationName] && room.memory[pro.stationName].unboostContainer) {
            return Game.getObjectById(room.memory[pro.stationName].unboostContainer);
        }
        return undefined;
    },

    /**
     * 两个中心 lab 必须相邻；找一个同时贴着两只 lab 的 container。
     * 没有就按“蓝图容器位”或 lab 旁空地建一个工地（每 30 tick 才检查）。
     */
    checkUnboostContainer(room: any, centerLabs: string[]): any {
        const labs = centerLabs.map((id: string) => Game.getObjectById(id)) as any[];
        if (labs.length !== 2 || !labs[0] || !labs[1] || !labs[0].pos || !labs[1].pos
            || !labs[0].pos.isNearTo(labs[1])) return undefined;
        for (const container of room.container) {
            let cnt = 0;
            for (const lab of labs) {
                if (lab.pos.isNearTo(container)) cnt += 1;
            }
            if (cnt === 2) return container;
        }
        // Explicit lab-blueprint opt-in keeps StationLab's fallback container
        // inside the blueprint. Legacy rooms retain the historical auto-place.
        let plannedContainerTiles: Set<string> | undefined;
        if (room.memory && room.memory.autoBuildLabs === true) {
            const encoded = room.memory.structMap && room.memory.structMap[STRUCTURE_CONTAINER];
            const planned = encoded ? Utils.decodePosArray(encoded) : [];
            plannedContainerTiles = new Set(planned.map((e: any) => e.x + ":" + e.y));
            if (!plannedContainerTiles.size) return undefined;
        }
        const x = labs[0].pos.x;
        const y = labs[0].pos.y;
        for (let i = -1; i <= 1; i++) {
            for (let j = -1; j <= 1; j++) {
                if (i || j) {
                    const pos = new RoomPosition(x + i, y + j, room.name);
                    if (pos.isNearTo(labs[1]) && pos.walkable()
                        && (!plannedContainerTiles || plannedContainerTiles.has(pos.x + ":" + pos.y))) {
                        if (pos.lookFor(LOOK_CONSTRUCTION_SITES).length === 0) pos.createConstructionSite(STRUCTURE_CONTAINER);
                        return undefined;
                    }
                }
            }
        }
        return undefined;
    },

    /**
     * 发现 lab 布局：相邻的两只作为中心 lab，其余在 2 格内的作为输出 lab。
     * 30 tick 缓存（RCL/数量变化立即失效）；选择逻辑会优先保留上一组能用的中心。
     */
    checkLabs(room: any): boolean {
        if (!room.my) return false;
        // Layout discovery is throttled to 30 ticks. Check the room's RCL before
        // touching room.lab so the ordinary cached tick stays allocation-free.
        const labMem = room.memory[pro.stationName] || (room.memory[pro.stationName] = {});
        const cached = labMem._labCheckedTick;
        const cachedCenters = labMem.centerLabs;
        const cachedOthers = labMem.otherLabs;
        const cachedLayout = cachedCenters && cachedCenters.length === 2 && cachedOthers && cachedOthers.length > 0;
        const cachedNoLayout = labMem._labCheckedNoLayout === true;
        if (cached && Game.time - cached < 30 && labMem._labCheckedLevel === room.level) {
            if (cachedLayout && !cachedNoLayout) return true;
            if (!cachedLayout && cachedNoLayout) return false;
        }

        const obj = labMem;
        obj.centerLabs = obj.centerLabs || [];
        obj.otherLabs = obj.otherLabs || [];
        const notCheckActive = (room.level as number) >= 8
            || (CONTROLLER_STRUCTURES as any)[STRUCTURE_LAB][room.level as number] >= room.lab.length;
        const labs = room.lab.filter((e: any) => notCheckActive || e.isActive()).sort((a: any, b: any) => a.id < b.id ? -1 : 1); // 先按 id 排序
        const activeLabIds = new Set(labs.map((e: any) => e.id));
        const selectedIds = obj.centerLabs.concat(obj.otherLabs);
        const selectedLabsStillActive = selectedIds.length > 0 && selectedIds.every((id: string) => activeLabIds.has(id));

        const previousCenters = obj.centerLabs.slice();
        const previousOthers = obj.otherLabs.slice();
        if (labs.length < 3) {
            // Rooms with no cached labs need no per-tick rewrites. If a prior
            // layout went inactive (for example after an RCL downgrade), clear
            // it once and let the negative cache hold until the next rescan.
            if (selectedIds.length || obj.reacting || (obj.stat && obj.stat !== "clear")) {
                obj.task = [];
                obj.centerLabs = [];
                obj.otherLabs = [];
                obj.unboostContainer = undefined;
                obj.stat = "clear";
                delete obj.reacting;
            }
            obj._labCheckedNoLayout = true;
            obj._labCheckedLevel = room.level;
            obj._labCheckedLabCount = labs.length;
            obj._labCheckedTick = Game.time;
            return false;
        }
        const labCnt = selectedIds.filter((id: string) => Game.getObjectById(id)).length;
        const historyCnt = selectedIds.length;
        if (labCnt !== labs.length || historyCnt !== labCnt || !selectedLabsStillActive
            || labMem._labCheckedLevel !== room.level || labMem._labCheckedLabCount !== labs.length) {
            let centerLabs: any[] = [undefined, undefined, [] as any[]]; // [labA, labB, others]
            const previousPairValid = previousCenters.length === 2
                && activeLabIds.has(previousCenters[0]) && activeLabIds.has(previousCenters[1]);
            const previousA = previousPairValid ? labs.find((e: any) => e.id === previousCenters[0]) : undefined;
            const previousB = previousPairValid ? labs.find((e: any) => e.id === previousCenters[1]) : undefined;
            // Seed with the prior pair when it is still geometrically valid.
            // Equal-scoring layouts then retain the centers (and reagent order).
            if (previousA && previousB && previousA.pos.isNearTo(previousB)) {
                const prevOthers = labs.filter((labC: any) => labC !== previousA && labC !== previousB
                    && previousA.pos.inRangeTo(labC, 2) && previousB.pos.inRangeTo(labC, 2));
                if (prevOthers.length) centerLabs = [previousA, previousB, prevOthers];
            }
            for (let i = 0; i < labs.length; i++) {
                const labA: any = labs[i];
                for (let j = i + 1; j < labs.length; j++) {
                    const labB: any = labs[j];
                    const otherLabs: any[] = [];
                    // Keep the existing adjacent-center / range-2 geometry rule.
                    if (labA.pos.isNearTo(labB)) {
                        labs.forEach((labC: any) => {
                            if (labC !== labA && labC !== labB && labA.pos.inRangeTo(labC, 2) && labB.pos.inRangeTo(labC, 2)) {
                                otherLabs.push(labC);
                            }
                        });
                    }
                    if (otherLabs.length > centerLabs[2].length) centerLabs = [labA, labB, otherLabs];
                }
            }
            if (centerLabs[0]) {
                obj.centerLabs = [centerLabs[0].id, centerLabs[1].id];
                obj.otherLabs = centerLabs[2].map((e: any) => e.id);
            } else {
                obj.centerLabs = [];
                obj.otherLabs = [];
            }
            const sameCenters = previousCenters.length === 2 && obj.centerLabs.length === 2
                && previousCenters[0] === obj.centerLabs[0] && previousCenters[1] === obj.centerLabs[1];
            const sameOthers = previousOthers.length === obj.otherLabs.length
                && previousOthers.every((id: string) => obj.otherLabs.includes(id));
            if (!sameCenters || !sameOthers) {
                obj.task = [];
                obj.unboostContainer = undefined;
            }
            if (!sameCenters) {
                obj.stat = "clear";
                delete obj.reacting;
            }
        }
        obj._labCheckedNoLayout = !(obj.centerLabs.length === 2 && obj.otherLabs.length > 0);
        if (labs.length >= 3 && obj.centerLabs.length === 2) {
            if (!Game.getObjectById(obj.unboostContainer)) {
                obj.unboostContainer = undefined;
                const container = pro.checkUnboostContainer(room, obj.centerLabs);
                if (container) obj.unboostContainer = container.id;
            }
        }
        obj._labCheckedLevel = room.level;
        obj._labCheckedLabCount = labs.length;
        const ok = obj.centerLabs.length === 2 && obj.otherLabs.length > 0;
        obj._labCheckedTick = Game.time;
        return ok;
    },

    /** 生成“给 boost lab 补料/清垃圾”的任务。 */
    generatorOperatorBoostTask(room: any, capacity = Infinity): any[] {
        const stationMemory = room.memory[pro.stationName];
        const boostLabMap = stationMemory && stationMemory.boostLabMap; // 使用中的 lab
        if (!boostLabMap || room.carryLabs || !room.storage || !(capacity > 0)) return [];
        // Room scratch state is rebuilt each tick. Under shard3's %3 Lab
        // and %7/%14 economy cadence, demand and a free carrier rarely align.
        // Reuse this tick's calculation if present; only recalculate when a
        // carrier can actually do work and a registered boost needs supplies.
        if (!room._boost_requires && room._boost_need?.length) pro.checkBoostLabsNeed(room, true);
        const needs = room._boost_requires;
        if (!needs) return [];

        const types = Object.keys(needs);
        const waiting = room._boost_waiting;
        if (waiting?.size) types.sort((a, b) => Number(waiting.has(b)) - Number(waiting.has(a)));
        for (const resType of types) {
            const storageStock = room.storage.store[resType] || 0;
            const terminalStock = room.terminal?.store[resType] || 0;
            const from = storageStock >= terminalStock ? room.storage : room.terminal;
            const stock = Math.max(storageStock, terminalStock);
            if (!stock || needs[resType] <= 0) continue;
            for (const id of (boostLabMap[resType] || [])) {
                const lab: any = Game.getObjectById(id);
                if (!lab) continue;
                const existing = lab.store.getLabReactionResType();
                if (existing && existing !== resType) {
                    const resCount = Math.min(capacity, lab.store[existing] || 0);
                    if (!resCount) continue;
                    return [UtilsTask.task(room.storage, "fillRes", undefined,
                        { resType: existing, resCount, fromStorage: false, labLogistics: true }),
                        UtilsTask.task(lab, "carryRes", "registerCarryBoostRes", { resType: existing, resCount })];
                }
                const resCount = Math.min(capacity, 3000 - (lab.store[resType] || 0), needs[resType], stock);
                if (!resCount) continue;
                // Task stacks run last first. Pair one withdrawal with its
                // delivery; multiple withdrawals can fill the carrier and
                // silently skip the resources the waiting creeps need first.
                needs[resType] -= resCount;
                if (!needs[resType]) delete needs[resType];
                return [UtilsTask.task(lab, "fillRes", "registerCarryBoostRes", { resType, resCount, fromStorage: false }),
                    UtilsTask.task(from, "carryRes", "registerCarryBoostRes", { resType, resCount })];
            }
        }
        return [];
    },

    /** 决定下一批反应产物（库存优先级；能量门槛已取消，CPU 保护保留）。 */
    needReaction(room: any): string | undefined {
        const obj = room.memory[pro.stationName];
        // 用户 2026-12-08：lab 反应本身**不消耗能量**（runReaction 只扣两种矿物）。
        // 2026-12-15：shard2 不省 CPU，每 tick 检查；反应物够一次用量就开工。
        if (obj.reacting) return obj.reacting;
        if (Game.shard?.name === "shard3" && Game.cpu.bucket < 8000) return obj.reacting;
        const checkGap = Game.shard?.name === "shard3" ? 30 : 0;
        if (checkGap && Game.time - (obj.lastCheckNeedReactionTick || 0) <= checkGap) return obj.reacting;
        obj.lastCheckNeedReactionTick = Game.time;

        const getTotal = (resType: string): number => roomMassStock(room, resType);
        const minInput = reactionMinInput();
        for (const res of LAB_REACTIONS_KEYS) {
            const a = LAB_REACTIONS[res][0];
            const b = LAB_REACTIONS[res][1];
            if (getTotal(res) < 3000 && getTotal(a) >= minInput && getTotal(b) >= minInput) {
                obj.reacting = res;
                break;
            }
        }
        let min = 1e20;
        let currentLevel: any = 9;
        if (obj.reacting) currentLevel = obj.reacting.length; // 先 t2 再 t3
        for (const k in BOOST_RES_HOLD) {
            const total = getTotal(k);
            const a = LAB_REACTIONS[k][0];
            const b = LAB_REACTIONS[k][1];
            if ((total < BOOST_RES_HOLD[k] && total < min && currentLevel >= k.length) && getTotal(a) >= minInput && getTotal(b) >= minInput) {
                currentLevel = k.length;
                min = total;
                obj.reacting = k;
            }
        }
        return obj.reacting;
    },

    /** 给参与 boost 的 lab 补能量。 */
    generatorFillEnergyTask(room: any): any[] {
        if (!_.keys(room._boost_need).length) return [];
        const obj = room.memory[pro.stationName];
        const boostingLab = new Set(_.values(obj.boostLabMap).flat() as any[]);
        room.used = room.used || {};
        return room.lab.filter((e: any) => e && boostingLab.has(e.id) && e.store.getFreeCapacity(RESOURCE_ENERGY) > 1000 && !room.used[e.id])
            .map((lab: any) => UtilsTask.task(lab, "fillRes", "registerUsed", {
                resType: RESOURCE_ENERGY, resCount: lab.store.getFreeCapacity(RESOURCE_ENERGY),
            }));
    },

    /** 给反应中心 lab 补原料（shard2 在 reacting 期间也持续补料）。 */
    generatorFillReactionTask(room: any, capacity = Infinity): any[] {
        if (room.carryLabs) return [];
        const obj = room.memory[pro.stationName];
        if (!obj || !obj.centerLabs || !obj.centerLabs.length) return [];
        if (!obj.reacting || (obj.stat !== "fill" && !(fastLabRefill() && obj.stat === "reacting"))) return [];
        const pair = LAB_REACTIONS[obj.reacting];
        if (!pair) return [];
        const a = pair[0]; const b = pair[1];
        const centerLab = obj.centerLabs.map((id: string) => Game.getObjectById(id)) as any[];
        if (centerLab.length < 2 || !centerLab[0] || !centerLab[1]) return [];
        const pending = pendingFillAmounts(room);
        const options: any[] = [];
        const addOption = (lab: any, resType: string): void => {
            if (!lab || !lab.store) return;
            const pendingCnt = pending[lab.id + ":" + resType] || 0;
            const free = storeFreeCapacity(lab, resType, LAB_MINERAL_CAP) - pendingCnt;
            const stock = roomMassStock(room, resType);
            const amount = Math.min(free, stock, capacity);
            if (amount > 0) options.push({ lab, resType, amount, cnt: storeAmount(lab, resType) + pendingCnt });
        };
        addOption(centerLab[0], a);
        addOption(centerLab[1], b);
        if (!options.length) return [];
        options.sort((left: any, right: any) => left.cnt - right.cnt || right.amount - left.amount);
        const choice = options[0];
        return [UtilsTask.task(choice.lab, "fillRes", "registerStationLabCarry",
            { resType: choice.resType, resCount: Math.floor(choice.amount) })];
    },

    /** 空闲 lab 能量提前充满：boost 请求到达时可直接施放（仅非 shard3）。 */
    generatorFillLabEnergyTask(room: any, capacity = Infinity): any[] {
        if (!fastLabRefill() || !room || !room.lab || !room.lab.length) return [];
        const available = Math.max(0, roomMassStock(room, RESOURCE_ENERGY) - LAB_ENERGY_RESERVE);
        if (!(available > 0)) return [];
        const pending = pendingFillAmounts(room);
        let best: any = null; let bestEnergy = LAB_ENERGY_CAP;
        for (const lab of room.lab) {
            if (!lab || !lab.store) continue;
            const pendingEnergy = pending[lab.id + ":" + RESOURCE_ENERGY] || 0;
            const energy = storeAmount(lab, RESOURCE_ENERGY) + pendingEnergy;
            if (energy >= LAB_ENERGY_CAP) continue;
            const free = storeFreeCapacity(lab, RESOURCE_ENERGY, LAB_ENERGY_CAP) - pendingEnergy;
            if (!(free > 0)) continue;
            if (energy < bestEnergy) {
                bestEnergy = energy;
                best = { lab, free };
            }
        }
        if (!best) return [];
        const amount = Math.min(best.free, available, capacity);
        if (!(amount > 0)) return [];
        return [UtilsTask.task(best.lab, "fillRes", "registerUsed",
            { resType: RESOURCE_ENERGY, resCount: Math.floor(amount) })];
    },

    /** 清理 lab 里的杂料（boost 结束时把非目标资源搬回 storage）。 */
    generatorClearLabRes(room: any): any[] {
        if (room.carryLabs) return [];
        const obj = room.memory[pro.stationName];
        if (!obj || !obj.centerLabs || !obj.centerLabs.length) return [];
        let fillTask: any[] = [UtilsTask.task(room.storage, "fillAllTask", undefined, { labLogistics: true })];

        const container: any = pro.getUnboostContainer(room);
        if (container && !room.used[container.id] && container.store.getResTypeList().length) { // 容器里有东西先清理
            return fillTask.concat([UtilsTask.task(container, "carryAllTask", "registerUsed")]);
        }

        const boostingLab = new Set(_.values(obj.boostLabMap).flat() as any[]);
        if (obj.stat !== "clear") {
            if (obj.stat === "reacting") {
                fillTask = fillTask.concat(obj.otherLabs.map((id: string) => Game.getObjectById(id))
                    .filter((e: any) => e && !boostingLab.has(e.id) && e.store.getLabReactionResType() !== undefined
                        && e.store.getLabReactionResType() !== obj.reacting)
                    .map((lab: any) => UtilsTask.task(lab, "carryRes", "registerStationLabCarry",
                        { resType: lab.store.getLabReactionResType() })));
                if (fillTask.length > 1) return fillTask;
                return [];
            }
            return [];
        }
        const labs = obj.centerLabs.concat(obj.otherLabs).map((id: string) => Game.getObjectById(id))
            .filter((e: any) => e && e.store.getLabReactionCnt()) as any[];
        if (labs.length === 0) obj.stat = undefined;
        fillTask = fillTask.concat(labs.filter((e: any) => !boostingLab.has(e.id)).map((lab: any) =>
            UtilsTask.task(lab, "carryRes", "registerStationLabCarry", { resType: lab.store.getLabReactionResType() })));
        if (fillTask.length > 1) return fillTask;
        return [];
    },

    /** 每 tick 实验室状态机：布局 → 反应选择 → boost 需求 → 反应执行。 */
    exec(room: any): void {
        if (!room.storage) return;
        room.memory[pro.stationName] = room.memory[pro.stationName] || {};
        const idle = room.memory[pro.stationName];
        // Reactions are disabled below 8000. Avoid resolving the full lab
        // layout every other tick for a paused recipe; never delay boosts.
        if (Game.shard?.name === "shard3" && Game.cpu.bucket < 8000 && global.taskDispatchThrottle !== false
            && !room._boost_need?.length && (!idle.reacting || idle.stat === "reacting")
            && !Object.keys(idle.boostLabMap || {}).length
            && !room._siege && (Game.time + room.hashCode()) % 9 !== 0) return;
        if (!pro.checkLabs(room)) return;
        const obj = room.memory[pro.stationName];
        const boostLabMap = (obj.boostLabMap = obj.boostLabMap || {}); // 使用中的 lab
        const resType = global.StationDefense?.conserving?.(room) ? undefined : pro.needReaction(room);
        pro.checkBoostLabsNeed(room);

        if (resType) {
            // 合成中的 lab 每 tick 要检查状态，但 12 次 getObjectById 开销大。
            // 缓冲 2 tick：合成（REACTION_TIME 分钟级）状态变化慢，2 tick
            // 延迟无影响，却能省一半的 map + getObjectById。
            const buffered = Game.shard?.name === "shard3";
            const staggered = buffered && global.taskDispatchThrottle !== false;
            if (staggered && (Game.time + room.hashCode()) % 2 !== 0) return;
            const otherLabs = obj.otherLabs.map((id: string) => Game.getObjectById(id)) as any[];
            const centerLabs = obj.centerLabs.map((id: string) => Game.getObjectById(id)) as any[];
            // Layout cache can expire between checks, so react defensively to a
            // destroyed center or output lab and let checkLabs rebuild next tick.
            if (centerLabs.some((e: any) => !e) || otherLabs.some((e: any) => !e)) {
                obj.stat = "clear";
                delete obj.reacting;
                delete obj._labCheckedTick;
                return;
            }
            if (obj.stat === "clear" || obj.stat === undefined) {
                if (otherLabs.concat(centerLabs).filter((e: any) => e && e.store.getLabReactionCnt()).length === 0) {
                    obj.stat = "fill";
                } else {
                    obj.stat = "clear";
                }
            } else if (obj.stat === "fill") {
                const a = LAB_REACTIONS[obj.reacting][0];
                const b = LAB_REACTIONS[obj.reacting][1];
                const centerA = storeAmount(centerLabs[0], a);
                const centerB = storeAmount(centerLabs[1], b);
                const minInput = reactionMinInput();
                if (centerA >= minInput && centerB >= minInput) {
                    obj.stat = "reacting"; // 两边各有足够用量就开跑，carrier 继续补满
                }
                if ((centerLabs[0].store.getLabReactionResType() !== a && centerLabs[0].store.getLabReactionCnt() !== 0)
                    || (centerLabs[1].store.getLabReactionResType() !== b && centerLabs[1].store.getLabReactionCnt() !== 0)) {
                    obj.stat = "clear"; // 如果混进其他东西
                    delete obj.reacting;
                } else if (!room.carryLabs && ((centerA + roomMassStock(room, a) < minInput)
                    || (centerB + roomMassStock(room, b) < minInput))) {
                    obj.stat = "clear";
                    delete obj.reacting;
                }
            }
            const reactRt = (REACTION_TIME as any)[obj.reacting] || 0;
            if (obj.stat === "reacting" && (!obj.reacting
                || (centerLabs[0].store.getLabReactionResType() || LAB_REACTIONS[obj.reacting][0]) !== LAB_REACTIONS[obj.reacting][0]
                || (centerLabs[1].store.getLabReactionResType() || LAB_REACTIONS[obj.reacting][1]) !== LAB_REACTIONS[obj.reacting][1])) {
                obj.stat = "clear";
            } else if (obj.stat === "reacting" && reactRt > 0) {
                // Actual cooldown avoids a second phase lock on shard3's
                // buffered scan, notably for odd reaction durations.
                if (buffered && Game.cpu.bucket < 8000) return;
                const a = LAB_REACTIONS[obj.reacting][0];
                const b = LAB_REACTIONS[obj.reacting][1];
                const boosting = new Set(_.values(boostLabMap).flat() as any[]);
                let eligible = 0; let fullBlocked = 0;
                for (const lab of otherLabs) {
                    if (lab.cooldown > 0) continue;
                    if (boosting.has(lab.id)) continue;
                    eligible++;
                    const code = lab.runReaction(centerLabs[0], centerLabs[1]);
                    if (code === ERR_TIRED) {
                        continue;
                    } else if (code === ERR_FULL) {
                        // 单只产物 lab 满了不该中断整间反应
                        fullBlocked++;
                        continue;
                    } else if (code === ERR_NOT_ENOUGH_RESOURCES) {
                        const supplyA = storeAmount(centerLabs[0], a) + roomMassStock(room, a);
                        const supplyB = storeAmount(centerLabs[1], b) + roomMassStock(room, b);
                        // shard2 仓库/终端还有料、只是 carrier 还在补 center lab：保持反应态等待；
                        // 真正没料了才收尾换配方。shard3 维持原立即收尾。
                        if (fastLabRefill() && supplyA >= REACTION_AMOUNT && supplyB >= REACTION_AMOUNT) break;
                        obj.stat = "clear";
                        delete obj.reacting;
                        break;
                    }
                }
                if (obj.stat === "reacting" && eligible > 0 && fullBlocked === eligible) {
                    obj.stat = "clear";
                    delete obj.reacting;
                }
            }
        }
    },
};

global.StationLab = pro;

export { pro as stationLab };
