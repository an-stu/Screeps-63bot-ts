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

const TEAM_TEMPLATE_INTERVAL = 600;
const TEAM_FLAG_PENDING_TTL = 10;
const FULL_T3_TEAM_BOOST = { requireFullT3: true };
const TEAM_TEMPLATE_NAME = /^teamL([124])_([^_]+)_([^_]+)(?:_crossShard&([^_]+))?_([0-9]+)$/;
const TEAM_TEMPLATE_FACTORIES = new Set([
    "W2H2Team", "cleanBoostW1Team", "cleanW1Team", "cleanWR1Team",
    "R1H1Team", "W1R1Team", "W1H1Team", "InRoomA1H1Team",
    "HighWayR1Team", "R2H2Team", "W1R1H2Team", "A2H2Team",
    "R1Team", "R3600Team", "antiAttackTeam", "W1H3$3600",
]);

function parseTeamTemplate(flag: any, expectedTeamNumber: any): any {
    const match = flag && typeof flag.name == "string" && TEAM_TEMPLATE_NAME.exec(flag.name);
    if (!match) return null;

    const teamNumber = Number(match[1]);
    const teamType = match[3];
    if (teamNumber !== expectedTeamNumber || !TEAM_TEMPLATE_FACTORIES.has(teamType)
        || !Object.prototype.hasOwnProperty.call(pro, teamType)
        || typeof pro[teamType] != "function") return null;

    return {
        teamNumber,
        spawnRoomName: match[2],
        teamType,
        toShard: match[4] || undefined,
    };
}

function getControlFlagPosition(spawnRoomName: any, toShard: any): any {
    const rooms: any = Game.rooms || {};
    const preferred = rooms[spawnRoomName];
    if (preferred && preferred.my && typeof preferred.randomPosition == "function")
        return preferred.randomPosition();

    if (!toShard) return undefined;
    const fallback: any = Object.values(rooms).find((room: any) =>
        room && room.my && typeof room.randomPosition == "function");
    return fallback && fallback.randomPosition();
}

function deferTeamFlagPosition(flagName: string, position: any): void {
    const target = { x: position.x, y: position.y, roomName: position.roomName };
    Memory.flags = Memory.flags || {};
    const memory = Memory.flags[flagName] || (Memory.flags[flagName] = {});
    memory.setPos = target;
    const flag = Game.flags && Game.flags[flagName];
    if (flag && flag.memory) flag.memory.setPos = target;
}

function hasAcceptedFlagCreate(result: any, flagName: string): boolean {
    // Screeps normally returns the created flag name. Some runtimes return
    // undefined but expose the new flag immediately; in either case Game.flags
    // is authoritative when the create intent is already visible.
    return typeof result == "string" || !!(Game.flags && Game.flags[flagName]);
}

function cleanupPendingTeamFlag(flag: any): boolean {
    const name = flag.memory && flag.memory.pendingTeamFlagCleanup;
    if (!name) return false;

    const since = Number.isFinite(flag.memory.pendingTeamFlagCleanupAt)
        ? flag.memory.pendingTeamFlagCleanupAt : Game.time;
    const expired = Game.time - since > TEAM_FLAG_PENDING_TTL;
    const orphan = Game.flags && Game.flags[name];
    if (!orphan) {
        if (expired) {
            delete flag.memory.pendingTeamFlagCleanup;
            delete flag.memory.pendingTeamFlagCleanupAt;
            return false;
        }
        return true;
    }

    orphan.remove();
    if (Game.flags[name] && !expired) return true;
    delete flag.memory.pendingTeamFlagCleanup;
    delete flag.memory.pendingTeamFlagCleanupAt;
    return false;
}

function waitForPendingTeamFlag(flag: any): boolean {
    const name = flag.memory && flag.memory.pendingTeamFlagName;
    if (!name) return false;
    const since = Number.isFinite(flag.memory.pendingTeamFlagSince)
        ? flag.memory.pendingTeamFlagSince : Game.time;
    if (!(Game.flags && Game.flags[name])
        && Game.time - since <= TEAM_FLAG_PENDING_TTL) return true;
    delete flag.memory.pendingTeamFlagName;
    delete flag.memory.pendingTeamFlagSince;
    return false;
}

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
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [],
                2, FULL_T3_TEAM_BOOST));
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
                (crossShard) ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.teamL2Path)] : [],
                2, FULL_T3_TEAM_BOOST));
        const memory: any = {
            roomName: spawnRoomName,
            spawnList,
        };
        return memory;
    },

    /**
     * 单面旗的排兵：同位置 600 tick 冷却；校验旗名模板后按队型配方生成 spawnList，
     * 在可见的自有房间创建 team_{队号}_{随机 id} 控制旗并延迟 setPos 到目标位置，
     * 再交给跨片管理器在孵化房落地。
     */
    execSpawn(flag: any, teamNumber: any): any {
        if (!flag || !flag.memory) return false;
        if (cleanupPendingTeamFlag(flag) || waitForPendingTeamFlag(flag)) return false;

        if (Number.isFinite(flag.memory.spawnTime)
            && flag.memory.spawnTime + TEAM_TEMPLATE_INTERVAL > Game.time) return false;

        // Stamp attempts before validation/intents so invalid templates or
        // failed work cannot log/retry every combat tick.
        flag.memory.spawnTime = Game.time;

        const template = parseTeamTemplate(flag, teamNumber);
        if (!template) {
            Logger.warning("TeamL2", "Skipping invalid team template", flag.name);
            return false;
        }

        if (!flag.pos || !(global as any).ManagerCrossShard
            || typeof ManagerCrossShard.addCrossShardRequest != "function") {
            Logger.warning("TeamL2", "Team template dependencies unavailable", flag.name);
            return false;
        }
        if (!Number.isInteger(flag.pos.x) || !Number.isInteger(flag.pos.y)
            || typeof flag.pos.roomName != "string") {
            Logger.warning("TeamL2", "Team template has an invalid target position", flag.name);
            return false;
        }

        // A local spawn queue is created by WarTeamFlag.createSpawnFlag, which
        // requires a visible owned room. The template flag itself may be in an
        // enemy target room; its position is for the team flag, not the spawn.
        if (!template.toShard) {
            const spawnRoom = Game.rooms && Game.rooms[template.spawnRoomName];
            if (!spawnRoom || !spawnRoom.my) {
                Logger.warning("TeamL2", "Local team spawn room is not visible/owned", template.spawnRoomName);
                return false;
            }
        }

        const flagName = "team_" + template.teamNumber + "_" + randomId();
        if (Game.flags && Game.flags[flagName]) {
            Logger.warning("TeamL2", "Generated team flag name already exists", flagName);
            return false;
        }

        const controlFlagPosition = getControlFlagPosition(template.spawnRoomName, template.toShard);
        if (!controlFlagPosition || typeof controlFlagPosition.createFlag != "function") {
            Logger.warning("TeamL2", "No visible owned room can host the team flag", flag.name);
            return false;
        }

        let spawnMemory: any;
        try {
            // Team constructors only require the flag name. Do not depend on
            // Game.flags exposing the createFlag intent in the same tick.
            spawnMemory = pro[template.teamType]({ name: flagName },
                template.spawnRoomName, template.toShard);
        } catch (error: any) {
            Logger.warning("TeamL2", "Team template construction failed", flag.name, error && error.message);
            return false;
        }
        if (!spawnMemory || spawnMemory.roomName !== template.spawnRoomName
            || !Array.isArray(spawnMemory.spawnList)
            || spawnMemory.spawnList.length !== template.teamNumber) {
            Logger.warning("TeamL2", "Team template roster does not match prefix", flag.name);
            return false;
        }

        Logger.log("TeamL2", pro[template.teamType]);
        let createResult: any;
        try {
            // RoomPosition.createFlag requires vision. Templates are often
            // placed on unseen enemy targets, so create locally and use the
            // existing deferred setPos contract to move the control flag.
            createResult = controlFlagPosition.createFlag(flagName);
        } catch (error: any) {
            Logger.warning("TeamL2", "Team flag creation failed", flagName, error && error.message);
            return false;
        }
        if (!hasAcceptedFlagCreate(createResult, flagName)) {
            Logger.warning("TeamL2", "Team flag creation rejected", flagName, createResult);
            return false;
        }

        deferTeamFlagPosition(flagName, flag.pos);
        if (template.teamType === "W1H3$3600" || template.teamType === "R2H2Team") {
            Memory.flags[flagName].requireFullT3 = true;
            spawnMemory.requiredT3Flag = flagName;
        }

        if (!(Game.flags && Game.flags[flagName])) {
            // The create intent was accepted, but the Flag object is not yet
            // visible. Keep this template from queueing another wave until the
            // original control flag appears; the spawn tasks already carry its
            // stable name.
            flag.memory.pendingTeamFlagName = flagName;
            flag.memory.pendingTeamFlagSince = Game.time;
        }

        let dispatchId: any;
        try {
            dispatchId = ManagerCrossShard.addCrossShardRequest(template.toShard, {
                func: "createSpawnFlagCressShard",
                data: spawnMemory,
            });
        } catch (error: any) {
            Logger.warning("TeamL2", "Spawn queue dispatch failed", flag.name, error && error.message);
        }
        if (!dispatchId) {
            Logger.warning("TeamL2", "Spawn queue dispatch rejected", flag.name);
            delete flag.memory.pendingTeamFlagName;
            delete flag.memory.pendingTeamFlagSince;

            const createdFlag = Game.flags && Game.flags[flagName];
            if (Memory.flags) delete Memory.flags[flagName];
            if (createdFlag) {
                createdFlag.remove();
                if (!Game.flags[flagName]) return false;
            }
            flag.memory.pendingTeamFlagCleanup = flagName;
            flag.memory.pendingTeamFlagCleanupAt = Game.time;
            return false;
        }

        return dispatchId;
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
