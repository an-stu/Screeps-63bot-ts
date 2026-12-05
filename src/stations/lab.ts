/**
 * 实验室站（原 modules/station_lab.js，global.StationLab）——第 1 部分。
 *
 * 三块职责：
 *  1. 反应：center labs 两两反应出化合物，产物进 other labs；
 *  2. boost：给 creep 上强化（按任务声明的资源需求），期间暂停反应保证原料；
 *  3. 卸强化：退役爬回 lab 前先 unboost，把资源收回来。
 *
 * 本文件先落常量表、creep 侧任务与 boost/反应调度基础，剩余 exec/update 分轮追加，
 * 全部完成前不挂载。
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
    for (const task of this.memory.tasks) {
        if (task.taskName == "boostCreepBodyPart") {
            this.room._boost_need.unshift(task.data);
        }
    }
};

/**
 * 给 creep 上强化：按任务声明的资源逐种执行（一种资源一个 lab）。
 *
 * 期限锚定在**首次执行**：任务创建时写入的 boostExpire 会被排队等待吃掉
 * ——单 spawn 房 PB 团队的第二只要等第一只出生完才开始造，200 tick 窗口
 * 经常在执行前就耗尽，一进场就被判过期、裸奔出门送死。
 */
Creep.prototype.boostCreepBodyPart = function (this: any): void {
    const task = this.lastTask();
    // 首次执行时重锚到完整 200 tick（防卡死的兜底语义不变）；旧任务没有
    // boostStart 字段，同样走这里补锚，历史卡死仍能自愈。
    if (!task.boostStart) {
        task.boostStart = Game.time;
        task.boostExpire = Game.time + 200;
    }
    if (Game.time > task.boostExpire) {
        this.memory.isBoost = false;
        // 用户 2026-12-02：pathTime 从 boost 完成起算，首程来 lab 的路/等待不算。
        this.memory.boostDoneTime = Game.time;
        this.popTask().execLastTask();
        return;
    }
    const data = task.data;
    const resType = _.keys(data).sort((a: string, b: string) => a.localeCompare(b)).head();
    this.say(resType);
    const lab: any = pro.getBoostLab(this.room, resType);
    if (!lab) return;
    const currentCnt = parseInt(String(lab.store[resType] / 30)) * 30;
    if (data[resType] / 30 > lab.store[RESOURCE_ENERGY] / 20 || currentCnt == 0) return;
    const boostCnt = Math.min(currentCnt / 30, data[resType] / 30);
    const code = lab._used ? ERR_TIRED : lab.boostCreep(this, boostCnt);
    if (code == OK) {
        lab._used = true;
        if (boostCnt * 30 == data[resType]) {
            delete data[resType];
            if (_.keys(data).length == 0) {
                // 用户 2026-12-02：boost 完成后才开始计 pathTime。
                this.memory.boostDoneTime = Game.time;
                this.popTask().execLastTask();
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
            const labs = (obj["centerLabs"].concat(obj["otherLabs"])).map((id: string) => Game.getObjectById(id)).filter(Boolean);
            for (const lab of labs as any[]) {
                if (lab.pos.isNearTo(this) && lab.cooldown == 0) {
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
        if (this.memory.role == "upgrader"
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

const pro = {
    stationName: "stationLab",

    /**
     * 这个房间的资源是否够这组 boost。
     *
     * @param boostResMap { "GH2O": 3, "KH": 3 }
     */
    boostAble(room: any, boostResMap: any): boolean {
        if (room && room.storage && room.storage.store[RESOURCE_ENERGY] < 10000) return false;
        if (room.controller.progress > room.controller.progressTotal) return false;
        const obj = room.memory[pro.stationName] || (room.memory[pro.stationName] = {});
        if (!obj["centerLabs"] || !obj["centerLabs"].length) return false;
        const fillingRes: { [res: string]: number } = {};
        if (obj["stat"] == "fill") {
            // 手工复位（delete memory.stationLab.reacting）会留下
            // stat=='fill' 而 reacting 为空的组合：裸查 LAB_REACTIONS[undefined]
            // 抛 TypeError，之后每次 spawn 规划调 boostAble 都炸。
            if (!obj["reacting"]) return false;
            // centerLabs 里的 id 可能已死（lab 被拆后 30 tick 缓存窗口）：
            // 裸取 .store 抛 TypeError 会让**所有** spawn 规划失败。
            const labA: any = Game.getObjectById(obj["centerLabs"][0]);
            const labB: any = Game.getObjectById(obj["centerLabs"][1]);
            if (!labA || !labB) return false;
            const a = LAB_REACTIONS[obj["reacting"]][0];
            const aCnt = labA.store[a] || 0;
            fillingRes[a] = 3000 - aCnt;
            const b = LAB_REACTIONS[obj["reacting"]][1];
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

    generatorBoostFightBodyTask(bodys: string[], level: number, room: any): any[] {
        return pro.generatorBoostResTask(pro.getFightBodyResMap(bodys, level), room);
    },

    /** 生成 boost 任务（同时登记房间需求）。 */
    generatorBoostResTask(data: any, room: any): any[] {
        if (room) {
            if (!room._boost_need) room._boost_need = [];
            room._boost_need.unshift(data);
        }
        return [UtilsTask.taskData("boostCreepBodyPart", "registerBoostCreep", { data, boostExpire: Game.time + 200 })];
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

    /** 取一个空闲 lab（若动到 center labs 则停止反应）。 */
    getNoBoostLab(room: any): any {
        const obj = room.memory[pro.stationName] || (room.memory[pro.stationName] = {});
        const boostLabMap = (obj.boostLabMap = obj.boostLabMap || {});
        // 同 getBoostLab：死 id（lab 被拆）过滤后再参与排序/取用。
        const labs = (obj["otherLabs"].concat(obj["centerLabs"])).map((id: string) => Game.getObjectById(id)).filter(Boolean) as any[];
        const allUsed = _.values(boostLabMap).flat();
        const out = labs.filter((e: any) => !allUsed.contains(e.id)).head();
        if (!obj["centerLabs"] || !out) return undefined;
        if (obj["centerLabs"].contains(out.id)) { // 如果动到了中心 lab 就停止反应
            obj["stat"] = "clear";
        }
        return out;
    },

    /** 计算 lab 还需要填充哪些强化资源（并按需分配 lab）。 */
    checkBoostLabsNeed(room: any): any {
        if (Game.shard?.name === "shard3" && (Game.time + room.hashCode()) % 3 != 0) return;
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
                while (true) {
                    const allCap = currentLabs.length * 3000;
                    if (allCap >= regCnt) break;
                    const freeLab = pro.getNoBoostLab(room);
                    if (freeLab && currentLabs.length == 0) { // 只填一个，后期再改
                        currentLabs.push(freeLab);
                        boostLabMap[resType] = currentLabs.map((e: any) => e.id);
                    } else break;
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
};

// TODO(part2)：exec/update 与反应调度、补给任务将在下一轮追加后挂载。
export { pro as stationLab };
