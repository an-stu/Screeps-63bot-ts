/**
 * 固定编队刷兵（原 modules/teamL2.js，353 行，global.teamL2 + global.teamL2Path）。
 *
 * 一块职责：按旗标前缀 teamL1 / teamL2 / teamL4 扫旗，拿旗名第 3 段当队型名
 * （W2H2Team、R2H2Team、W1H3$3600 等），用该队型的配方算出 spawnList，然后在同一
 * 位置新建一面 team_{队号}_{随机 id} 临旗，把孵化请求交给 ManagerCrossShard 的
 * createSpawnFlagCressShard，由 SpawnTeam 按列表逐只孵化。同位置 600 tick 冷却。
 * 跨片旗（第 3 段为 crossShard&shardN）额外挂 moveCrossShardByPath，路径取
 * global.teamL2Path（源里连续赋值 4 次，只有最后一组生效）。
 *
 * 旗名约定：teamL{队号}_{孵化房名}_{队型}_{crossShard&分片}_{序号}
 * 例：teamL2_E11N12_InRoomA1H1Team_1、teamL4_W8N7_workB2Team_crossShard&shard2_1。
 *
 * 导出的全局名：
 *  · global.teamL2Path  跨片传送路径数据表
 *  · global.teamL2      体型配方 + 各队型 spawnList 构造 + 跑批
 *
 * 本文件没有 Creep.prototype 方法。
 */

/** 本策略的主旗标前缀（队号 2）。 */
const FLAG_PREFIX_TEAM_L2 = "teamL2";
/** 队号 1 的旗标前缀（同表跑批，队号 1）。 */
const FLAG_PREFIX_TEAM_L1 = "teamL1";
/** 队号 4 的旗标前缀（同表跑批，队号 4）。 */
const FLAG_PREFIX_TEAM_L4 = "teamL4";
/** 旗名里表示跨片的标记（出现在名字第 3 段，形如 crossShard&shard2）。 */
const FLAG_MARK_CROSS_SHARD = "crossShard";
/** 孵化临旗的名字前缀：team_{队号}_{随机 id}。 */
const SPAWN_FLAG_PREFIX = "team_";
/** 日志标签。 */
const LOG_TAG = "TeamL2";
/** 同一位置两次排兵的冷却 tick 数。 */
const SPAWN_INTERVAL = 600;

// 跨片路径：源里连续 4 次给 global.teamL2Path 赋值，前 3 组随即被覆盖，
// 运行时只有第 4 组生效（shard2 E50S20 单点）。全部保留作路线留档。
global.teamL2Path = {
    path:
        [{ shard: "shard2", roomName: "E10N20", x: 6, y: 39 },
            { shard: "shard1", roomName: "E10N20", x: 34, y: 30 },
            { shard: "shard0", roomName: "E10N31", x: 7, y: 48 },
            { shard: "shard0", roomName: "W10N30", x: 22, y: 25 },
            { shard: "shard1", roomName: "W10N20", x: 11, y: 35 },
            { shard: "shard0", roomName: "W19N40", x: 1, y: 6 },
            { shard: "shard0", roomName: "W20N50", x: 43, y: 29 },
            { shard: "shard1", roomName: "W10N30", x: 10, y: 13 },
            { shard: "shard0", roomName: "W19N60", x: 1, y: 4 },
            { shard: "shard0", roomName: "W20N70", x: 39, y: 38 },
            { shard: "shard1", roomName: "W10N40", x: 20, y: 39 },
            { shard: "shard2", roomName: "W10N40", x: 40, y: 6 }],
    distance: 713,
    totalRooms: 72,
    startRoom: "shard2_E11N21",
    endRoom: "shard3_W10N50",
};

// 第 2 组（被覆盖）：W10N40 起、156 房、终点 shard2_E20S0。
global.teamL2Path = {
    path:
        [{ shard: "shard2", roomName: "W10N40", x: 39, y: 38 },
            { shard: "shard1", roomName: "W10N40", x: 22, y: 29 },
            { shard: "shard0", roomName: "W10N82", x: 44, y: 48 },
            { shard: "shard0", roomName: "E69N80", x: 48, y: 35 },
            { shard: "shard0", roomName: "E70N20", x: 30, y: 9 },
            { shard: "shard1", roomName: "E40N10", x: 23, y: 34 },
            { shard: "shard0", roomName: "E70N9", x: 19, y: 1 },
            { shard: "shard0", roomName: "E61N10", x: 1, y: 47 },
            { shard: "shard0", roomName: "E60S11", x: 12, y: 1 },
            { shard: "shard0", roomName: "E39S10", x: 48, y: 16 },
            { shard: "shard0", roomName: "E40S0", x: 28, y: 34 },
            { shard: "shard1", roomName: "E20S0", x: 37, y: 14 }],
    distance: 528,
    totalRooms: 156,
    startRoom: "shard2_W9N38",
    endRoom: "shard2_E20S0",
};

// 第 3 组（被覆盖）：E10N20 起、12 房、终点 shard3_W0N20。
global.teamL2Path = {
    path:
        [{ shard: "shard2", roomName: "E10N20", x: 6, y: 39 },
            { shard: "shard1", roomName: "E10N20", x: 16, y: 21 },
            { shard: "shard0", roomName: "E10N41", x: 9, y: 48 },
            { shard: "shard0", roomName: "E0N40", x: 38, y: 10 },
            { shard: "shard1", roomName: "E0N20", x: 15, y: 24 },
            { shard: "shard2", roomName: "W0N20", x: 43, y: 38 }],
    distance: 155,
    totalRooms: 12,
    startRoom: "shard2_E11N21",
    endRoom: "shard3_W0N20",
};

/** 生效的跨片路径：shard2 E50S20 单点（源里最后一次赋值）。 */
global.teamL2Path = {
    path: [{ shard: "shard2", roomName: "E50S20", x: 36, y: 26 }],
};

/** 各队型的体型配方与 spawnList 构造（原文件里的 `let pro`）。 */
const pro: any = {

    /** 高速公路远程强攻队：4 甲 28 远程 8 奶 10 脚。 */
    getHighWayBoostRangeAttack(): any {
        return ManagerCreeps.calcBodyPart([[TOUGH, 4], [MOVE, 9], [RANGED_ATTACK, 28], [HEAL, 8], [MOVE, 1]]);
    },
    /** 强化工兵：3+11+15 工程件，11 甲 10 脚。 */
    getBoostWork(): any {
        return ManagerCreeps.calcBodyPart([[WORK, 3], [TOUGH, 11], [WORK, 11], [WORK, 15], [MOVE, 10]]);
    },
    /** 清场强化工兵：5 远程 35 工程件 10 脚。 */
    getBoostCleanWork(): any {
        return ManagerCreeps.calcBodyPart([[RANGED_ATTACK, 5], [WORK, 5], [WORK, 30], [MOVE, 10]]);
    },
    /** 清场工兵带远程：37 工程件 10 脚 3 远程。 */
    getBoostCleanWorkRangeAttack(): any {
        return ManagerCreeps.calcBodyPart([[WORK, 37], [MOVE, 10], [RANGED_ATTACK, 3]]);
    },
    /** 不强化清场工兵：32 工程件 17 脚 1 远程。 */
    getCleanWork(): any {
        return ManagerCreeps.calcBodyPart([[WORK, 32], [MOVE, 17], [RANGED_ATTACK, 1]]);
    },
    /** 房内近战队：10 甲 10 脚 30 近战。 */
    getInRoomBoostAttack(): any {
        return ManagerCreeps.calcBodyPart([[TOUGH, 10], [MOVE, 10], [ATTACK, 30]]);
    },
    /** 强化近战队：15 甲 25 近战 10 脚。 */
    getBoostAttack(): any {
        return ManagerCreeps.calcBodyPart([[TOUGH, 5], [TOUGH, 10], [ATTACK, 25], [MOVE, 10]]);
    },
    /** 强化远程队：10 甲 30 远程 10 脚。 */
    getBoostRangeAttack(): any {
        return ManagerCreeps.calcBodyPart([[TOUGH, 10], [RANGED_ATTACK, 30], [MOVE, 10]]);
    },
    /** 带奶强化远程队：5 甲 30 远程 5 奶 10 脚。 */
    getBoostRangeAttackWithHeal(): any {
        return ManagerCreeps.calcBodyPart([[TOUGH, 5], [RANGED_ATTACK, 30], [HEAL, 5], [MOVE, 10]]);
    },
    /** 强化奶妈：11 甲 29 奶 10 脚（两段 MOVE 是为了让腿穿插进 body 中段）。 */
    getBoostHeal(): any {
        return ManagerCreeps.calcBodyPart([[TOUGH, 11], [MOVE, 5], [HEAL, 29], [MOVE, 5]]);
    },
    /** 带远程的强化奶妈：5 远程 6 甲 29 奶 10 脚。 */
    getBoostHealRA(): any {
        return ManagerCreeps.calcBodyPart([[RANGED_ATTACK, 5], [TOUGH, 6], [MOVE, 5], [HEAL, 29], [MOVE, 5]]);
    },
    /** 纯墙位远程队（对象式配方）：35 远程 5 奶 10 脚。 */
    getBoostWallRangeAttack(): any {
        return ManagerCreeps.calcBodyPart({ [RANGED_ATTACK]: 35, [HEAL]: 5, [MOVE]: 10 });
    },
    /** 纯墙位工兵：5 甲 35 工程件 10 脚。 */
    getBoostWallWork(): any {
        return ManagerCreeps.calcBodyPart([[TOUGH, 5], [WORK, 35], [MOVE, 10]]);
    },

    // ==== 以下开始是各队型的 spawnList 构造（与源顺序一致） ====

    /** 2 工兵 + 2 奶妈的 4 人拆墙队。 */
    W2H2Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const spawnList: any[] = [pro.getBoostWork(), pro.getBoostHeal(), pro.getBoostWork(), pro.getBoostHeal()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 单只强化清场工兵。 */
    cleanBoostW1Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const spawnList: any[] = [pro.getBoostCleanWork()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 单只不强化清场工兵（不传 boost，默认 false）。 */
    cleanW1Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const spawnList: any[] = [pro.getCleanWork()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : []));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 单只带远程的强化清场工兵。 */
    cleanWR1Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const spawnList: any[] = [pro.getBoostCleanWorkRangeAttack()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 远程 + 奶妈 2 人队。 */
    R1H1Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const spawnList: any[] = [pro.getBoostRangeAttackWithHeal(), pro.getBoostHeal()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 墙位工兵 + 墙位远程 2 人队。 */
    W1R1Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const spawnList: any[] = [pro.getBoostWallWork(), pro.getBoostWallRangeAttack()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 墙位工兵 + 带远程奶妈 2 人队。 */
    W1H1Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const spawnList: any[] = [pro.getBoostWallWork(), pro.getBoostHealRA()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 房内近战 + 奶妈 2 人队。 */
    InRoomA1H1Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const spawnList: any[] = [pro.getInRoomBoostAttack(), pro.getBoostHeal()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 高速公路远程强攻队（单只）。 */
    HighWayR1Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const spawnList: any[] = [pro.getHighWayBoostRangeAttack()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** R2H2 队里的远程位：5 甲 21 远程 8 奶 10 脚。 */
    getR2H2ra(): any {
        return ManagerCreeps.calcBodyPart([[RANGED_ATTACK, 5], [TOUGH, 11], [MOVE, 5], [RANGED_ATTACK, 16], [HEAL, 8], [MOVE, 5]]);
    },
    /** R2H2 队里的奶位：8 远程 21 奶 11 甲 10 脚。 */
    getR2H2heal(): any {
        return ManagerCreeps.calcBodyPart([[RANGED_ATTACK, 2], [TOUGH, 11], [RANGED_ATTACK, 6], [MOVE, 9], [HEAL, 21], [MOVE, 1]]);
    },
    /** 2 远程 + 2 奶的 4 人队（远程/奶交替）。 */
    R2H2Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const spawnList: any[] = [pro.getR2H2ra(), pro.getR2H2heal(), pro.getR2H2ra(), pro.getR2H2heal()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 工兵 + 奶妈 + 远程 + 奶妈的 4 人混编队。 */
    W1R1H2Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const spawnList: any[] = [pro.getBoostWork(), pro.getBoostHeal(), pro.getBoostRangeAttack(), pro.getBoostHeal()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 2 近战 + 2 奶的 4 人队（近战/奶交替）。 */
    A2H2Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const spawnList: any[] = [pro.getBoostAttack(), pro.getBoostHeal(), pro.getBoostAttack(), pro.getBoostHeal()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 单只远程混编：9 甲 13 远程 17 奶 10 脚。 */
    R1Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const ra: any = ManagerCreeps.calcBodyPart([[TOUGH, 9], [RANGED_ATTACK, 13], [MOVE, 9], [HEAL, 17], [MOVE, 1], [HEAL, 1]]);
        const spawnList: any[] = [ra].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 单只 3600 能量级远程：11 甲 6 远程 22 奶 10 脚。 */
    R3600Team(flag: any, spawnRoomName: any, crossShard: any): any {
        const ra: any = ManagerCreeps.calcBodyPart([[TOUGH, 11], [RANGED_ATTACK, 6], [MOVE, 9], [HEAL, 22], [MOVE, 1], [HEAL, 1]]);
        const spawnList: any[] = [ra].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 反打队：2 近战 + 2 奶交替（近战件另含 7 组 TOUGH/ATTACK 夹层）。 */
    antiAttackTeam(flag: any, spawnRoomName: any, crossShard: any): any {
        const heal: any = ManagerCreeps.calcBodyPart([[TOUGH, 10], [MOVE, 9], [HEAL, 30], [MOVE, 1]]);
        // 源里另算过一只纯近战队（attack），spawnList 从未使用，已删。
        const attack2: any = ManagerCreeps.calcBodyPart([[ATTACK, 5], [TOUGH, 16], [ATTACK, 5], [MOVE, 9], [[[TOUGH, 1], [ATTACK, 1]], 7], [MOVE, 1]]);
        const spawnList: any[] = [attack2, heal, attack2, heal].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },
    /** 3600 能量级的工兵 + 3 奶队（远程奶/纯奶/工兵/纯奶）。 */
    W1H3$3600(flag: any, spawnRoomName: any, crossShard: any): any {
        const heal: any = ManagerCreeps.calcBodyPart([[TOUGH, 11], [MOVE, 9], [HEAL, 29], [MOVE, 1]]);
        const heal2: any = ManagerCreeps.calcBodyPart([[TOUGH, 11], [RANGED_ATTACK, 17], [MOVE, 9], [HEAL, 12], [MOVE, 1]]);
        const work: any = ManagerCreeps.calcBodyPart([[WORK, 15], [TOUGH, 5], [WORK, 20], [MOVE, 10]]);
        const spawnList: any[] = [heal2, heal, work, heal].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [], 2));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },

    /**
     * 单面旗的排兵：同位置 600 tick 冷却；按旗名第 3 段取队型配方生成 spawnList，
     * 在旗位置新建 team_{队号}_{随机 id} 临旗，再交给跨片管理器在孵化房落地。
     */
    execSpawn(flag: any, teamNumber: any): void {
        if (flag.memory.spawnTime + SPAWN_INTERVAL > Game.time) return;
        flag.memory.spawnTime = Game.time;
        const split: string[] = flag.getNameSplit();
        const spawnRoomName: any = split[1];
        // 名字第 3 段形如 crossShard&shard2：& 后面就是孵化/目标分片。
        const crossPart: any = split.find((e: string) => e.indexOf(FLAG_MARK_CROSS_SHARD) >= 0);
        const toShard: any = flag.name.indexOf(FLAG_MARK_CROSS_SHARD) >= 0
            ? crossPart.split("&")[1]
            : undefined;
        const flagName: string = SPAWN_FLAG_PREFIX + teamNumber + "_" + randomId();
        Logger.log(LOG_TAG, pro[split[2]]);
        flag.pos.createFlag(flagName);
        ManagerCrossShard.addCrossShardRequest(toShard, {
            func: "createSpawnFlagCressShard",
            data: pro[split[2]](Game.flags[flagName], spawnRoomName, toShard),
        });
    },

    /** 跑批：每 3 tick 一次（受 taskDispatchThrottle 控制），三个前缀分别按队号 2/1/4 排队。 */
    exec(): void {
        if (global.taskDispatchThrottle !== false && Game.time % 3 != 0) return;
        ManagerFlags.getFlagsByPrefix(FLAG_PREFIX_TEAM_L2).forEach((flag: any) => {
            pro.execSpawn(flag, 2);
        });
        ManagerFlags.getFlagsByPrefix(FLAG_PREFIX_TEAM_L1).forEach((flag: any) => {
            pro.execSpawn(flag, 1);
        });
        ManagerFlags.getFlagsByPrefix(FLAG_PREFIX_TEAM_L4).forEach((flag: any) => {
            pro.execSpawn(flag, 4);
        });
    },
};

global.teamL2 = pro;

export { pro as teamL2 };
