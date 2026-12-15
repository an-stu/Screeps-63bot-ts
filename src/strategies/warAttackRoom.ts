/**
 * 打房策略（原 modules/war_attackRoom.js，global.WarAttackRoom）。
 *
 * 旗名格式：`warAttackRoom_<出兵房>_<crossShard&分片|用户名>_<attackController|1>_<序号>`。
 * 按目标房状态（有无塔 / 能否打到控制器 / safe mode）派小队：
 *  · 无塔且能打控制器 → 派 CLAIM 队去抢/磨控制器；
 *  · 其余情况 → 派小 ATTACK 队清场。
 * 具体的跨片孵化请求通过 ManagerCrossShard 转给目标分片执行。
 */

/** 攻击目标过滤：这些结构不值得打（墙另判）。 */
const ATTACK_ROOM_FILTER = new Set<string>(["powerBank", "road", "keeperLair", "container",
    "controller", "extractor", "terminal", "storage"]);

/** 派兵间隔（tick）——各队的冷却，沿用原值。 */
const SPAWN_COOLDOWN_WORK_B4 = 800;
const SPAWN_COOLDOWN_SMALL = 500;
const SPAWN_COOLDOWN_RA1 = 750;
const SPAWN_COOLDOWN_CLAIM = 1000;
/** 目标房状态刷新间隔（tick）。 */
const ROOM_STATE_REFRESH = 12;

/** 打房专队主循环：跨房时回血/前进，进房后按优先级选目标打。 */
Creep.prototype.attackRoom = function (this: any): void {
    const flag: any = Game.flags[this.headTask().id];
    const inner = (pos: any): boolean => pos.x >= 2 && pos.x <= 48 && pos.y >= 2 && pos.y <= 48;

    const checkStructs = function (e: any): boolean {
        return !ATTACK_ROOM_FILTER.has(e.structureType) && e.hits;
    };

    this.atk = function (): void {
        // 3 tick 内锁定同一目标，避免每 tick 重算最近目标导致来回横跳
        let em: any = this.memory.attackRoomTargetUntil >= Game.time
            ? Game.getObjectById(this.memory.attackRoomTargetId) : undefined;
        if (em && em.pos.roomName !== this.room.name) em = undefined;
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, {
            filter: (e: any) => checkStructs(e) && e.structureType !== STRUCTURE_WALL && !e.pos.coverRampart(),
        });
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_CONSTRUCTION_SITES, { filter: (e: any) => e.progress });
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_CREEPS, { filter: (e: any) => inner(e.pos) });
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_POWER_CREEPS, { filter: (e: any) => inner(e.pos) });
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, { filter: (e: any) => e.structureType === STRUCTURE_SPAWN });
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, {
            filter: (e: any) => checkStructs(e) && e.structureType !== STRUCTURE_RAMPART,
        });
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, { filter: (e: any) => checkStructs(e) });

        if (em) {
            this.memory.attackRoomTargetId = em.id;
            this.memory.attackRoomTargetUntil = Game.time + 3;
        } else {
            delete this.memory.attackRoomTargetId;
            delete this.memory.attackRoomTargetUntil;
        }

        if (em) HelperVisual.showText(em, "X");
        if (em) this.attack(em);
        if (em) this.rangedAttack(em);
        if (em) this.moveTo(em);
        else if (flag) this.moveTo(flag);
    };

    this.heal(this);
    if (!flag) return;
    const tarPos = flag.pos;
    if (this.room.name !== flag.pos.roomName) {
        const innerRange = (pos: any): boolean => pos.x > 2 && pos.x < 47 && pos.y > 2 && pos.y < 47;
        // 没满血且还在房外侧：先回房中心回血，满血才继续推进
        if (this.hits !== this.hitsMax && !innerRange(this.pos)) {
            this.moveTo(new RoomPosition(25, 25, this.room.name));
        } else if (this.hits === this.hitsMax) {
            this.moveTo(tarPos);
        } else {
            this.atk();
        }
    } else {
        this.atk();
    }
};

/**
 * 跨片攻击路线（shard2 → shard0 的长途 portal 链）。
 * 只在 `crossShard` 与当前分片不同时作为 moveCrossShardByPath 的参数使用。
 */
global.atkRoom2Path = {
    path: [
        { shard: "shard2", roomName: "W10N40", x: 39, y: 38 },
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

const pro: any = {
    /** 工兵队体型（拆建筑）。 */
    getBoostWork(): any[] {
        return ManagerCreeps.calcBodyPart([[WORK, 5], [TOUGH, 6], [WORK, 29], [MOVE, 10]]);
    },
    /** 近战队体型。 */
    getBoostAttack(): any[] {
        return ManagerCreeps.calcBodyPart([[RANGED_ATTACK, 5], [TOUGH, 5], [ATTACK, 25], [TOUGH, 5], [MOVE, 10]]);
    },
    /** 奶妈队体型。 */
    getBoostHeal(): any[] {
        return ManagerCreeps.calcBodyPart([[RANGED_ATTACK, 5], [TOUGH, 6], [MOVE, 5], [HEAL, 29], [MOVE, 5]]);
    },
    /** 远程队体型。 */
    getRangeAttack(): any[] {
        return ManagerCreeps.calcBodyPart([[RANGED_ATTACK, 5], [MOVE, 24], [RANGED_ATTACK, 15], [HEAL, 5], [MOVE, 1]]);
    },
    /** 小 ATTACK 队体型。 */
    getSmallAttack(): any[] {
        return ManagerCreeps.calcBodyPart([[MOVE, 8], [ATTACK, 8]]);
    },
    /** CLAIM 队体型。 */
    getClaimer(): any[] {
        return ManagerCreeps.calcBodyPart([[CLAIM, 18], [MOVE, 19], [HEAL, 1]]);
    },

    /** 工兵+奶 4 人队（2 级强化）。 */
    workB4Team(flag: any, spawnRoomName: string, crossShard: string): any {
        const spawnList = [pro.getBoostWork(), pro.getBoostHeal(), pro.getBoostWork(), pro.getBoostHeal()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                (crossShard && crossShard !== Game.shard.name)
                    ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.atkRoom2Path)] : [],
                2));
        return { roomName: spawnRoomName, spawnList };
    },

    /** 单只远程队。 */
    range1Team(flag: any, spawnRoomName: string, crossShard: string): any {
        const spawnList = [pro.getRangeAttack()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                [UtilsTask.taskFlag(flag, "attackRoom")]
                    .concat((crossShard && crossShard !== Game.shard.name)
                        ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.atkRoom2Path)] : [])));
        return { roomName: spawnRoomName, spawnList };
    },

    /** 单只小 ATTACK 队。 */
    attack1Team(flag: any, spawnRoomName: string, crossShard: string): any {
        const spawnList = [pro.getSmallAttack()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                [UtilsTask.taskFlag(flag, "attackRoom")]
                    .concat((crossShard && crossShard !== Game.shard.name)
                        ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.atkRoom2Path)] : [])));
        return { roomName: spawnRoomName, spawnList };
    },

    /** 单只 CLAIM 队。 */
    claim1Team(flag: any, spawnRoomName: string, crossShard: string): any {
        const spawnList = [pro.getClaimer()].map((e: any) =>
            WarTeamFlag.getCreepSpawnUnit(flag.name, e,
                [UtilsTask.taskFlag(flag, "claimRoom")]
                    .concat((crossShard && crossShard !== Game.shard.name)
                        ? [UtilsTask.taskData("moveCrossShardByPath", undefined, global.atkRoom2Path)] : [])));
        return { roomName: spawnRoomName, spawnList };
    },

    /** 建编队旗并把孵化请求转给目标分片。 */
    _requestTeam(flag: any, team: any, teamNum: number): void {
        const toShard = flag.toShard();
        const flagName = "team_" + teamNum + "_" + randomId();
        flag.pos.createFlag(flagName);
        ManagerCrossShard.addCrossShardRequest(toShard, {
            func: "createSpawnFlagCressShard",
            data: team,
        });
    },

    execSpawnWorkB4(flag: any): void {
        if ((flag.memory.workB4SpawnTime || 0) < Game.time - SPAWN_COOLDOWN_WORK_B4) {
            flag.memory.workB4SpawnTime = Game.time;
            const split = flag.getNameSplit();
            const spawnRoomName = split[1];
            const team = pro.workB4Team(flag, spawnRoomName, flag.toShard());
            pro._requestTeam(flag, team, 4);
        }
    },
    execSpawnSmall(flag: any): void {
        if ((flag.memory.smallSpawnTime || 0) < Game.time - SPAWN_COOLDOWN_SMALL) {
            flag.memory.smallSpawnTime = Game.time;
            const split = flag.getNameSplit();
            const spawnRoomName = split[1];
            const toShard = flag.toShard();
            const flagName = "team_1_" + randomId();
            flag.pos.createFlag(flagName);
            ManagerCrossShard.addCrossShardRequest(toShard, {
                func: "createSpawnFlagCressShard",
                data: pro.attack1Team(Game.flags[flagName], spawnRoomName, toShard),
            });
        }
    },
    execSpawnRA1(flag: any): void {
        if ((flag.memory.RA1SpawnTime || 0) < Game.time - SPAWN_COOLDOWN_RA1) {
            flag.memory.RA1SpawnTime = Game.time;
            const split = flag.getNameSplit();
            const spawnRoomName = split[1];
            const toShard = flag.toShard();
            const flagName = "team_1_" + randomId();
            flag.pos.createFlag(flagName);
            ManagerCrossShard.addCrossShardRequest(toShard, {
                func: "createSpawnFlagCressShard",
                data: pro.range1Team(Game.flags[flagName], spawnRoomName, toShard),
            });
        }
    },
    execSpawnClaim(flag: any): void {
        if ((flag.memory.claimSpawnTime || 0) <= Game.time - SPAWN_COOLDOWN_CLAIM) {
            flag.memory.claimSpawnTime = Game.time;
            const split = flag.getNameSplit();
            const spawnRoomName = split[1];
            const toShard = flag.toShard();
            const flagName = "team_1_" + randomId();
            flag.pos.createFlag(flagName);
            ManagerCrossShard.addCrossShardRequest(toShard, {
                func: "createSpawnFlagCressShard",
                data: pro.claim1Team(Game.flags[flagName], spawnRoomName, toShard),
            });
        }
    },

    /** 每 12 tick 刷新目标房状态（safe mode / 塔 / spawn / 敌爬 / 能否打到控制器）。 */
    checkRoomState(flag: any): void {
        if ((flag.memory.lastUpdate || 0) <= Game.time - ROOM_STATE_REFRESH) {
            if (flag.room) {
                if (flag.room.controller) {
                    flag.memory.safeModeTime = flag.room.controller.safeMode + Game.time;
                }
                flag.memory.lastUpdate = Game.time;
                if (flag.room.find(FIND_STRUCTURES, { filter: (e: any) => e.structureType === STRUCTURE_TOWER }).length) {
                    flag.memory.hasTower = Game.time;
                } else {
                    flag.memory.hasTower = undefined;
                }
                if (flag.room.find(FIND_STRUCTURES, { filter: (e: any) => e.structureType === STRUCTURE_SPAWN }).length) {
                    flag.memory.hasSpawn = Game.time;
                } else {
                    flag.memory.hasSpawn = undefined;
                }
                if (flag.room.find(FIND_HOSTILE_CREEPS).length) {
                    flag.memory.hasCreep = Game.time;
                } else {
                    flag.memory.hasCreep = undefined;
                }
                const creep = flag.room.find(FIND_MY_CREEPS).head();
                // 已有爬能走到控制器 ⇒ 记下「可打控制器」时刻
                if (creep && creep.pos.findClosestByPath(FIND_STRUCTURES, {
                    filter: (e: any) => e.structureType === STRUCTURE_CONTROLLER,
                })) {
                    flag.memory.atackController = Game.time;
                } else {
                    flag.memory.atackController = undefined;
                }
            }
        }
    },

    /** 派兵决策：safe mode 期间不动；无塔且能打控制器就派 CLAIM 队，否则派小队。 */
    execSpawn(flag: any): void {
        pro.checkRoomState(flag);
        if (global.taskDispatchThrottle !== false && Game.time % 3 !== 0) return;
        if (flag.memory.safeModeTime > Game.time) return;
        if (!flag.memory.hasTower) {
            if (flag.hasOps("attackController")) {
                pro.execSpawnClaim(flag);
                return;
            }
        }
        pro.execSpawnSmall(flag);
    },

    exec(): void {
        ManagerFlags.getFlagsByPrefix("warAttackRoom").forEach((flag: any) => {
            pro.execSpawn(flag);
        });
    },
};

global.WarAttackRoom = pro;

export { pro as warAttackRoom };
