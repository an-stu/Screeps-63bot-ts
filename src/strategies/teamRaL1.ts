/**
 * raL1 一体化攻城小队 + 跨片驻防（原 modules/team_raL1.js，1523 行）。
 *
 * 两块职责：
 *  · TeamRaL1（global.TeamRaL1）：按 raL1~raL5 旗标前缀孵化/续命远程攻城队，本地
 *    execSpawn 与跨片 execSpawnCrossShard 两条路；爬每 tick 的行为见
 *    Creep.prototype.raL1（选目标、拆建筑、风筝带 XUH2O 的敌人、残血跑出口）。
 *  · CrossShardGarrison（global.CrossShardGarrison）：W31N51/shard2 的跨片驻防，含
 *    侦察通报、4 人 2x2 方阵、过传送门闸门、塔集火与集中治疗（garrison* 系列）。
 *
 * 导出的全局名：
 *  · global.raL1Target          强制集火目标 id（空串表示不强制）
 *  · global.pathData            跨片传送路径表（8 组已验证的 shard2/shard3 传送门对）
 *  · global.TeamRaL1            raL1~raL5 的体型/强化/孵化/跑批
 *  · global.CrossShardGarrison  跨片驻防调度
 *  · global.missionFunc.crossShardGarrisonPlan / crossShardGarrisonLanding
 *
 * Creep.prototype：registerRaL1 / raL1 / registerCrossShardGarrison /
 *  crossShardGarrison / crossShardGarrisonScout（moveCrossShardByPath 只补占位）。
 */

/** raL1 队伍的旗标前缀，同时是孵化时的 role 名。 */
const FLAG_PREFIX = "raL1";
/** 旗名里表示「常驻队」的标记：这类队不删旗，只清名循环重生。 */
const FLAG_MARK_KEEPER = "_keeper";
/** 旗名里表示「用 SKIP_ESCAPE_STEPS 站位撤退」的标记。 */
const FLAG_MARK_SKIP = "_skip";
/** 旗名里表示「跨片」的标记（必须出现在前缀之后）。 */
const FLAG_MARK_CROSS_SHARD = "crossShard";
/** 免打白名单玩家（lp136 是内测号）。 */
const FRIENDLY_OWNER = "lp136";
/** raL1 环形巡游的房间序列（源 roundRoom，14 项，下标必须按长度取模）。 */
const ROUND_ROOMS: string[] = [
    "E51S21",
    "E51S19",
    "E52S21",
    "E53S19",
    "E55S21",
    "E57S19",
    "E59S18",
    "E58S18",
    "E58S16",
    "E56S17",
    "E57S15",
    "E53S16",
    "E54S18",
    "E52S17",
];
/** _skip 队撤退时按当前房切换旗位置的两步站位（触发房 → 新旗位置）。 */
const SKIP_ESCAPE_STEPS: any[] = [
    { trigger: "E24N3", x: 8, y: 48, room: "E28N5" },
    { trigger: "E28N5", x: 39, y: 34, room: "E25N1" },
];

/**
 * 已验证的 shard2 <-> shard3 传送门对，与 strategy_crossShardSupply.PORTALS 一致。
 * 键是 "<originShard><originRoom>-<targetShard><targetRoom>"；旗的实际位置仍是目标，
 * 所以旗放在任何房（W30N51、W30N52 …）落地后会自己走过去。
 */
const DEFAULT_CROSS_SHARD_PATHS: any = {
    "s3E50S30-s2E50S30": { path: [{ shard: "shard3", roomName: "E50S30", x: 15, y: 5 }] },
    "s2E50S30-s3E50S30": { path: [{ shard: "shard2", roomName: "E50S30", x: 42, y: 27 }] },
    "s3E40S30-s2E40S30": { path: [{ shard: "shard3", roomName: "E40S30", x: 14, y: 8 }] },
    "s2E40S30-s3E40S30": { path: [{ shard: "shard2", roomName: "E40S30", x: 30, y: 37 }] },
    "s3E50S20-s2E50S20": { path: [{ shard: "shard3", roomName: "E50S20", x: 22, y: 5 }] },
    "s2E50S20-s3E50S20": { path: [{ shard: "shard2", roomName: "E50S20", x: 4, y: 15 }] },
    "s3W30N50-s2W30N50": { path: [{ shard: "shard3", roomName: "W30N50", x: 30, y: 8 }] },
    "s2W30N50-s3W30N50": { path: [{ shard: "shard2", roomName: "W30N50", x: 4, y: 21 }] },
};

global.raL1Target = "";

global.pathData = Object.assign({}, DEFAULT_CROSS_SHARD_PATHS,
    (Memory.pathData && typeof Memory.pathData === "object" && !Array.isArray(Memory.pathData))
        ? Memory.pathData : {},
    global.pathData || {});

// manager_crossShard 恢复前，先让持久化的跨片任务空转；真正的实现挂载时会覆盖这个占位。
if (!(Creep.prototype as any).moveCrossShardByPath) {
    (Creep.prototype as any).moveCrossShardByPath = function (this: any): void {
        if (Game.time % 100 == 0) this.say("cross paused");
    };
}

/** 把这只爬登记到任务旗上：landedAt 是一次性旗的落地凭证。 */
(Creep.prototype as any).registerRaL1 = function (this: any): void {
    const flag: any = Game.flags[this.headTask().id];
    if (flag && flag.memory) {
        flag.memory.creepName = this.name;
        // 落地凭证：watcher 只在该爬真在下片区跑过、随后从 Game.creeps 消失后才删旗。
        flag.memory.landedAt = Game.time;
        if (this.spawning) flag.memory.spawnTime = Game.time;
    }
};

/** 环形巡游：在 ROUND_ROOMS 里逐个房间待满 50 tick 再换下一间。 */
const funChangePos = (flag: any, creep: any): void => {
    if (creep.memory.lastRoomIndex === undefined) {
        creep.memory.lastRoomIndex = 0;
        flag.setPositionNextTick(new RoomPosition(25, 25, ROUND_ROOMS[creep.memory.lastRoomIndex]));
    }
    else if (ROUND_ROOMS[creep.memory.lastRoomIndex] == creep.room.name) {
        creep.memory.lastRoomTick += 1;
        if (creep.memory.lastRoomTick > 50) {
            // 只有 14 项，下标取模；否则越界后 new RoomPosition(25,25,undefined) 抛错，巡游停摆。
            creep.memory.lastRoomIndex = (creep.memory.lastRoomIndex + 1) % ROUND_ROOMS.length;
            flag.setPositionNextTick(new RoomPosition(25, 25, ROUND_ROOMS[creep.memory.lastRoomIndex]));
        }
    }
    else {
        creep.memory.lastRoomTick = 0;
    }
};

/** raL1 主循环：选目标、拆建筑、风筝带 XUH2O 的敌人、残血撤出口。 */
(Creep.prototype as any).raL1 = function (this: any): void {
    const flag: any = Game.flags[this.headTask().id];
    if (!flag) {
        this.suicide();
        return;
    }
    // 目标房被别人 reserve/claim：先算塔/敌对爬伤害，拆得动才拆，拆不动就撤。
    if (global.RaL1Siege && RaL1Siege.tick(this, flag)) return;
    if (flag && flag.memory.roundRoom) funChangePos(flag, this);
    const focus: any = global.RaLCombat?.focus(this);
    // 只共享攻击意图；旗、走位、撤退仍各自独立，不要发出竞争的 mass-attack 意图。
    const focusShot: any = focus && this.body.some((p: any) => p.type === RANGED_ATTACK && p.hits > 0)
        && this.rangedAttack(focus) === OK;
    const focusStrike: any = focus && !focusShot && this.body.some((p: any) => p.type === ATTACK && p.hits > 0)
        && this.attack(focus) === OK;
    const shoot = (target: any): any => focusShot ? OK : this.rangedAttack(target);
    const splash = (): any => focusShot ? OK : this.rangedMassAttack();
    const strike = (target: any): any => focusStrike ? OK : this.attack(target);
    let tarPos: any; // 旗位置，本 tick 的巡游终点（在主循环里赋值）
    // 选目标：强制目标 → 3 tick 缓存 → 敌建筑/工地/爬/塔召唤物，逐级放宽。
    this.atk = function (this: any): void {
        let forcedTarget: any = Game.getObjectById(raL1Target as any);
        if (forcedTarget?.pos?.roomName !== this.room.name) forcedTarget = undefined;
        let cachedTarget: any = this.memory.raL1TargetUntil >= Game.time ? Game.getObjectById(this.memory.raL1TargetId) : undefined;
        if (cachedTarget && cachedTarget.pos.roomName != this.room.name) cachedTarget = undefined;
        let em: any = forcedTarget || cachedTarget;
        let isHostileCreep: any = !!(em && em.body);
        let isHostileConstruction: any = false;
        let isSite: any = !!(em && em.progressTotal !== undefined && em.hits === undefined);
        if (!em) em = flag.room && flag.pos.lookFor(LOOK_STRUCTURES).find((e: any) => !e.my && e.structureType !== STRUCTURE_CONTAINER);
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, {
            range: 3, filter: (e: any) => e.hits && e.structureType != STRUCTURE_WALL
                && e.structureType != STRUCTURE_POWER_BANK && !e.pos.coverRampart(),
        });
        if (!em) {
            // owner 是 {username} 对象：原写法 e.owner.name 恒 undefined，白名单豁免完全无效。
            em = this.pos.findClosestByPath(FIND_HOSTILE_CREEPS, {
                filter: (e: any) => e.body.length > 2 && e.body.find((b: any) => b.type == RANGED_ATTACK)
                    && !e.pos.coverRampart() && e.owner.username !== FRIENDLY_OWNER,
            });
            if (em) isHostileCreep = true;
        }
        if (!em) {
            em = this.pos.findClosestByPath(FIND_HOSTILE_CREEPS, {
                filter: (e: any) => e.body.length > 2
                    && !e.body.find((b: any) => b.type == TOUGH && b.boost) && !e.pos.coverRampart(),
            });
            if (em) isHostileCreep = true;
        }
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_POWER_CREEPS);
        if (!em) {
            em = this.pos.findClosestByPath(FIND_HOSTILE_CONSTRUCTION_SITES, { filter: (e: any) => e.progress });
            if (em) isSite = true;
        }
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, {
            filter: (e: any) => e.structureType == STRUCTURE_SPAWN && e.structureType != STRUCTURE_POWER_BANK,
        });
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, {
            filter: (e: any) => e.hits && e.structureType != STRUCTURE_RAMPART && e.structureType != STRUCTURE_POWER_BANK,
        });
        if (!em && this.room.controller && this.room.controller.owner && !this.room.my) {
            em = this.pos.findClosestByPath(FIND_STRUCTURES, { filter: (e: any) => e.hits });
        }
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, {
            filter: (e: any) => e.structureType != STRUCTURE_INVADER_CORE
                && e.structureType != STRUCTURE_CONTROLLER && e.structureType != STRUCTURE_POWER_BANK,
        });
        if (!em) {
            em = this.pos.findClosestByPath(FIND_HOSTILE_CREEPS, { filter: (e: any) => !e.pos.coverRampart() });
            if (em) isHostileCreep = true;
        }

        if (!em) em = this.pos.findInRange(FIND_HOSTILE_CREEPS, 3, { filter: (e: any) => !e.pos.coverRampart() }).head();
        if (!em) em = this.pos.findInRange(FIND_HOSTILE_STRUCTURES, 3, { filter: (e: any) => e.structureType != STRUCTURE_POWER_BANK }).head();

        if (em && !forcedTarget && !cachedTarget) {
            this.memory.raL1TargetId = em.id;
            this.memory.raL1TargetUntil = Game.time + 3;
        } else if (!em) {
            delete this.memory.raL1TargetId;
            delete this.memory.raL1TargetUntil;
        }

        if (em && global.HelperVisual && isCpuFeatureEnabled("visual")) HelperVisual.showText(em, "X");
        if (em && em.structureType) isHostileConstruction = true;
        if (isHostileConstruction) {
            if (!this.pos.inRangeTo(em, 2)) {
                this.moveTo(em);
            }
            else if (isSite) {
                this.moveTo(em);
            }
            if (this.pos.isNearTo(em) && (em.pos.coverRampart() || em.owner)) {
                const em1: any = this.pos.findInRange(FIND_HOSTILE_CREEPS, 3, {
                    filter: (e: any) => !e.pos.coverRampart() && !this.pos.isNearTo(e),
                }).head(); // 找附近的爬
                if (em1) shoot(em1);
                else splash();
            } else if (shoot(em) == ERR_NOT_IN_RANGE) {
                if (this.room.controller && this.room.controller.owner && !this.room.my) {
                    em = this.pos.findClosestByRange(FIND_STRUCTURES, { filter: (e: any) => e.hits });
                    shoot(em);
                }
            }
            const em1: any = this.pos.findInRange(FIND_HOSTILE_CREEPS, 3, {
                filter: (e: any) => !e.pos.coverRampart() && !this.pos.isNearTo(e),
            }).head(); // 找附近的爬
            if (em1) shoot(em1);
        } else if (isHostileCreep) {
            this.moveTo(em);
            if (this.pos.isNearTo(em) && em && em.body && this.body.find((e: any) => e.type == RANGED_ATTACK)) { splash(); }
            else if (this.pos.isNearTo(em) && em && em.body && this.body.find((e: any) => e.type == ATTACK)) { strike(em); }
            else if (shoot(em) == ERR_NOT_IN_RANGE) {
                if (this.room.controller && this.room.controller.owner && !this.room.my) {
                    em = this.pos.findClosestByRange(FIND_STRUCTURES, { filter: (e: any) => e.hits });
                    shoot(em);
                }
                else if (this.pos.isNearTo(em) && em.structureType != STRUCTURE_WALL
                    && em.structureType != STRUCTURE_ROAD && em.structureType != STRUCTURE_CONTAINER) {
                    splash();
                }
            }
        } else if (em) {
            if (shoot(em) == ERR_NOT_IN_RANGE) {
                splash();
            }
            if (!this.pos.inRangeTo(em, 1)) {
                this.moveTo(em);
            }
        } else if (!em && !this.pos.isEqualTo(tarPos)) {
            this.moveTo(tarPos);
        }
        if (this.hits + 1002 < this.hitsMax) {
            const exit: any = this.pos.findClosestByPath(FIND_EXIT);
            if (exit) this.moveTo(exit);
        }
    };
    if (!global.RaLCombat?.healAlly(this) && this.body.find((e: any) => e.type == HEAL)
        && (this.hits < this.hitsMax || !this.body.find((e: any) => e.type == ATTACK)))
        this.heal(this);

    let attackHostile: any = null;
    attackHostile = this.pos.findInRange(FIND_HOSTILE_CREEPS, 3).find((e: any) => e.body.find((t: any) => t.boost == "XUH2O"));
    if (attackHostile) {
        if (this.room.controller && this.room.controller.owner && !this.room.my && this.room.tower.length) { // 房间有塔就往外面跑
            const exit: any = this.pos.findClosestByPath(FIND_EXIT);
            this.moveTo(exit);

            splash();
            if (flag.name.indexOf(FLAG_MARK_SKIP) >= 0) {
                for (const step of SKIP_ESCAPE_STEPS) {
                    if (this.pos.roomName == step.trigger) flag.setPositionNextTick(new RoomPosition(step.x, step.y, step.room));
                }
            }
        } else { // 跑到外面还在追就风筝他
            const em = attackHostile;
            if (this.pos.inRangeTo(em, 2)) { // 距离等于 2 的时候开始风筝
                em.range = this.pos.getRangeTo(em) + 1;
                const path = PathFinder.search(this.pos, em, { flee: true }).path;
                this.moveByPath(path);
                shoot(em);

                const exit: any = this.pos.findClosestByPath(FIND_EXIT);
                if (exit && this.pos.isNearTo(exit) && this.pos.isNearTo(em)) this.moveTo(exit);
            }
        }
        return;
    }

    /** 出门在外时的即时应手：贴身就群攻，3 格内打最厚的。 */
    this.atkOutRoom = function (this: any): any {
        let creeps: any = this.pos.findInRange(FIND_HOSTILE_CREEPS, 1);
        if (creeps.length) {
            return splash();
        }
        creeps = this.pos.findInRange(FIND_HOSTILE_CREEPS, 3);
        if (creeps.length) {
            shoot(creeps.maxBy((e: any) => -e.hits));
        }
    };

    if (!flag) return;
    tarPos = flag.pos;
    if (this.room.name != flag.pos.roomName) {
        const inner = (pos: any): any => pos.x > 2 && pos.x < 47 && pos.y > 2 && pos.y < 47;
        if (this.hits + 1002 < this.hitsMax && !inner(this.pos) && !this.room.tower.find((e: any) => !e.my)) {
            this.atkOutRoom();
            this.moveTo(new RoomPosition(25, 25, this.room.name));
        } else if (this.hits + 1002 >= this.hitsMax) {
            this.atkOutRoom();
            this.moveTo(tarPos);
        } else {
            this.atk();
        }
    } else {
        if (this.hits + 1002 >= this.hitsMax) { // change
            this.atk();
        } else {
            this.atkOutRoom();
            this.moveTo(new RoomPosition(25, 25, this.room.name));
        }
    }
};

/** raL1~raL5 队伍的体型/强化配方，以及孵化、跨片投送与跑批。 */
const pro: any = {

    raBody1: ManagerCreeps.calcBodyPart([[TOUGH, 6], [RANGED_ATTACK, 22], [MOVE, 9], [HEAL, 12], [MOVE, 1]]),
    raBoost1: (): any => {
        return {
            [BOOST_RES["damage"][2]]: 30 * 6,
            [BOOST_RES["rangedAttack"][2]]: 30 * 22,
            [BOOST_RES["fatigue"][2]]: 30 * 10,
            [BOOST_RES["heal"][2]]: 30 * 12,
        };
    },
    raBody2: ManagerCreeps.calcBodyPart([[TOUGH, 4], [RANGED_ATTACK, 28], [MOVE, 10], [HEAL, 8]]),
    raBoost2: (): any => {
        return {
            [BOOST_RES["damage"][2]]: 30 * 4,
            [BOOST_RES["fatigue"][2]]: 30 * 10,
            [BOOST_RES["rangedAttack"][2]]: 30 * 28,
            [BOOST_RES["heal"][2]]: 30 * 8,
        };
    },
    raBody4: ManagerCreeps.calcBodyPart([[ATTACK, 10], [MOVE, 11], [HEAL, 1]]),
    raBody3: ManagerCreeps.calcBodyPart([[RANGED_ATTACK, 20], [MOVE, 25], [HEAL, 5]]),
    raBoost3: (): any => {
        return { [BOOST_RES["rangedAttack"][0]]: 30 * 5 };
    },
    raBody5: ManagerCreeps.calcBodyPart([[RANGED_ATTACK, 7], [MOVE, 7]]),

    /** 跨片孵化：往起始分片的任务队列里写一条 spawnCreepCressShard 请求。 */
    execSpawnCrossShard(flag: any, raBody: any, raBoost?: any): any {
        if (!global.ManagerCrossShard) {
            if (Game.time % 100 == 0) Logger.log("TeamRaL1", flag.name + ": cross-shard manager is disabled");
            return;
        }
        // 一次性旗（目前是两面 W30N52 的 raL1）永不排队重生：爬死了由 watcher 删旗，
        // 之后再有 hydralisk 出现会新建 keeper 旗。
        if (flag.memory && flag.memory.noRespawn) return;
        if (flag.name.indexOf(FLAG_MARK_KEEPER) >= 0) {
            if (flag.memory.taskId && flag.memory.spawnTime + 1400 < Game.time) {
                delete flag.memory.taskId;
                log(flag.name, "spawn");
            }
            else if (!flag.memory.taskId) {
                flag.memory.spawnTime = Game.time;
            }
        }
        if (!flag.memory.taskId) {
            const crossData: any = flag.getCrossShardParams()[0];
            const pathData: any = global.pathData[crossData];
            const originShard: any = pathData && pathData.path && pathData.path[0]
                && pathData.path[0].shard;
            if (!originShard || !/^shard\d+$/.test(originShard))
                return Logger.log("TeamRaL1", " path error: " + crossData);
            // 旗必须放在路线的最终目的分片上：最后一次穿越后爬会在那里查 Game.flags[task.id]。
            const shardTokens: any = String(crossData).match(/s\d+/g) || [];
            const destShard: any = shardTokens.length > 1
                ? "shard" + shardTokens[shardTokens.length - 1].slice(1) : undefined;
            if (destShard && destShard !== Game.shard.name)
                return Logger.log("TeamRaL1", flag.name + " is on " + Game.shard.name
                    + ", destination is " + destShard);
            const mission: any = {
                func: "spawnCreepCressShard",
                data: {
                    flagName: flag.name,
                    spawnRoom: flag.getRoomName(),
                    // 目标就是用户放旗的位置，不是固定房间。
                    targetRoomName: flag.pos.roomName,
                    body: raBody,
                    role: FLAG_PREFIX,
                    tasks: [
                        UtilsTask.taskFlag(flag, FLAG_PREFIX, "registerRaL1"),
                        UtilsTask.taskData("moveCrossShardByPath", undefined, pathData),
                    ],
                },
            };
            if (raBoost) mission.data.tasks.push(StationLab.generatorBoostResTask(raBoost).head());
            flag.memory.spawnTime = Game.time;
            flag.memory.taskId = ManagerCrossShard.addCrossShardRequest(originShard, mission);
        }
    },
    /**
     * 死队的旗该不该清掉（用户 2026-10-13 选 (a)：队伍死了任务即结束，不重生）。
     * 防抖：连续 3 次查不到（exec 每 3 tick 一次，约 9 tick）且距 spawnTime ≥10 tick 才算死；
     * _keeper 常驻队与带 taskId 的跨片队不清旗。返回 true 表示旗已删，调用方直接 return。
     */
    expireDeadTeamFlag(flag: any): any {
        const name: any = flag.memory.creepName;
        if (!name) return false;
        if (flag.name.indexOf(FLAG_MARK_KEEPER) >= 0) return false;
        if (flag.memory.taskId) return false;
        // 孵化中（Game.spawns 的 spawning 队列能查到占位名）按存活算：否则 150 tick
        // 孵化期一过、10 tick 宽限就 3 连 miss 误删旗。原生 JS 遍历，测试 VM 没有 _。
        let spawningSomewhere = false;
        for (const sn in Game.spawns) {
            const spawning = (Game.spawns[sn] as any).spawning;
            if (spawning && spawning.name == name) {
                spawningSomewhere = true;
                break;
            }
        }
        if (Game.creeps[name] || spawningSomewhere
            || !flag.memory.spawnTime || Game.time - flag.memory.spawnTime < 10) {
            flag.memory.missingCnt = 0;
            return false;
        }
        flag.memory.missingCnt = (flag.memory.missingCnt || 0) + 1;
        if (flag.memory.missingCnt < 3) return false;
        flag.remove();
        return true;
    },
    /** 本片孵化：房间必须是自己的 8 级房且能强化，否则删旗/报警。 */
    execSpawn(flag: any, raBody: any, raBoost?: any): any {
        if (pro.expireDeadTeamFlag(flag)) return;
        if (!flag.memory.concatTime) flag.memory.concatTime = Game.map.getRoomLinearDistance(flag.pos.roomName, flag.getRoomName()) * 50;
        if (!flag.memory.creepName || (flag.name.indexOf(FLAG_MARK_KEEPER) >= 0 && flag.memory.spawnTime + 1450 - flag.memory.concatTime < Game.time)) {
            const roomName: any = flag.getRoomName();
            const room: any = Game.rooms[roomName];
            if (!room || !room.my || room.level < 8) {
                flag.remove();
                Logger.log("TeamRaL1", flag.getRoomName() + " 不是你的房间或没8级");
                return;
            }
            if (!StationLab.boostAble(room, raBoost)) {
                Logger.log("TeamRaL1", room.name + " 资源不足");
                return;
            }

            const task: any[] = [
                UtilsTask.taskFlag(flag, FLAG_PREFIX, "registerRaL1"),
            ];
            if (raBoost) task.push(StationLab.generatorBoostResTask(raBoost).head());
            // 占位：trySpawn 返回爬名后立即写 creepName——孵化约 150 tick，期间 Game.creeps
            // 还没有这只爬，没有占位会每 3 tick 重复排队（多 spawn 房能把 3 个 spawn 全排满）。
            const name: any = StationHive.trySpawn(room, "global", raBody, FLAG_PREFIX, task);
            if (name) flag.memory.creepName = name;
        }
    },
    /** 本地队伍跑批：按前缀分派体型，crossShard 旗走跨片那条路。 */
    exec(): void {
        if (global.taskDispatchThrottle !== false && Game.time % 3 != 0) return;
        ManagerFlags.getFlagsByPrefix(FLAG_PREFIX).forEach((flag: any) => {
            if (flag.name.indexOf(FLAG_MARK_CROSS_SHARD) > 0)
                pro.execSpawnCrossShard(flag, pro.raBody1, pro.raBoost1());
            else
                pro.execSpawn(flag, pro.raBody1, pro.raBoost1());
        });
        ManagerFlags.getFlagsByPrefix("raL2").forEach((flag: any) => {
            if (flag.name.indexOf(FLAG_MARK_CROSS_SHARD) > 0)
                pro.execSpawnCrossShard(flag, pro.raBody2, pro.raBoost2());
            else
                pro.execSpawn(flag, pro.raBody2, pro.raBoost2());
        });
        ManagerFlags.getFlagsByPrefix("raL3").forEach((flag: any) => {
            if (flag.name.indexOf(FLAG_MARK_CROSS_SHARD) > 0)
                pro.execSpawnCrossShard(flag, pro.raBody3, pro.raBoost3());
            else
                pro.execSpawn(flag, pro.raBody3, pro.raBoost3());
        });
        ManagerFlags.getFlagsByPrefix("raL4").forEach((flag: any) => {
            if (flag.name.indexOf(FLAG_MARK_CROSS_SHARD) > 0)
                pro.execSpawnCrossShard(flag, pro.raBody4);
            else
                pro.execSpawn(flag, pro.raBody4);
        });
        ManagerFlags.getFlagsByPrefix("raL5").forEach((flag: any) => {
            if (flag.name.indexOf(FLAG_MARK_CROSS_SHARD) > 0)
                pro.execSpawnCrossShard(flag, pro.raBody5);
            else
                pro.execSpawn(flag, pro.raBody5);
        });
    },
    // 跨片 raL 旗放在目标分片上，派发只是往起始分片写请求，所以战斗暂停但
    // crossShard 开启的目标分片也必须继续跑。本地 raL 孵化仍留在 exec() 里。
    /** 只跑跨片那部分：战斗暂停的目标分片也要能派发。 */
    execCrossShard(): void {
        if (global.taskDispatchThrottle !== false && Game.time % 3 != 0) return;
        const teams: any[] = [
            [FLAG_PREFIX, pro.raBody1, pro.raBoost1()],
            ["raL2", pro.raBody2, pro.raBoost2()],
            ["raL3", pro.raBody3, pro.raBoost3()],
            ["raL4", pro.raBody4, undefined],
            ["raL5", pro.raBody5, undefined],
        ];
        for (const [prefix, body, boost] of teams)
            ManagerFlags.getFlagsByPrefix(prefix).forEach((flag: any) => {
                if (flag.name.indexOf(FLAG_MARK_CROSS_SHARD) > 0)
                    pro.execSpawnCrossShard(flag, body, boost);
            });
    },
};

global.TeamRaL1 = pro;

// ── 跨片驻防（CrossShardGarrison）：W31N51 / shard2 ─────────────────────────
// 只在拥有起始/目标配置的两片开启。目标 W31N51 决定 Safe Mode 派发，W31N55 负责孵化。
// 一次性侦察爬报告整个落地房（落点不保证）；战斗机单列行进，到塔区再摆 4 人 2x2，不追出该区。

/** 驻防目标房与所在分片。 */
const GARRISON_ROOM = "W31N51";
const GARRISON_SHARD = "shard2";
/** 驻防方阵的默认锚点（塔区 41,35 一带）。 */
const GARRISON_DEFAULT_ANCHOR = { x: 41, y: 35 };
/** Memory 里驻防配置的键。 */
const GARRISON_MEMORY_KEY = "crossShardGarrisons";
/** 成员临期多少 tick 内就换新一波。 */
const GARRISON_REPLACE_TTL = 750;
/** 远程态势报告的最长有效期（毫秒/ticks 两种都用到）。 */
const GARRISON_PLAN_MAX_AGE = 150000;
/** 落地报告的最长有效期。 */
const GARRISON_LANDING_MAX_AGE = 90000;
/** Safe Mode 派发窗口上限。 */
const GARRISON_MAX_LEAD = 1000;
/** exec 的跑批间隔（每 10 tick 一次）。 */
const GARRISON_EXEC_INTERVAL = 10;
/** 默认监视的走廊房间。 */
const GARRISON_W31_WATCH = ["W30N51", "W31N52"];
/** W31N51 的防守区（区外一律不追）。 */
const GARRISON_W31_ZONE = { minX: 31, maxX: 45, minY: 28, maxY: 39 };
/** 方阵四个相对坐标；远程位 0/2 对着历史上观测到的北侧来路。 */
const GARRISON_OFFSETS: any[] = [[0, 0], [0, 1], [1, 0], [1, 1]];
// W31N55 没有通往 W30N55 的东出口：这条北侧路线同时绕开那条死边和别人的 W31N51/52/53。
/** 从 W31N55 出发到 W31N51 的已验证路线（出发腿）。 */
const GARRISON_W31_ORIGIN_ROUTE = ["W31N55", "W31N56", "W30N56", "W30N55", "W30N54", "W30N53", "W30N52", "W30N51", "W30N50"];
/** 出发腿上各房的集结点。 */
const GARRISON_W31_MUSTER: any = { W31N55: { x: 2, y: 14 }, W31N56: { x: 41, y: 47 }, W30N56: { x: 1, y: 45 }, W30N55: { x: 5, y: 1 } };
// W31N55 北侧边界在 y=3 处墙线有一个一格缺口，缺口内侧是空的 2x2；把方阵停在可达一侧。
/** 各房过门时用的窄门坐标（W31N55 另有 staging 整队点）。 */
const GARRISON_W31_GATES: any = {
    W31N55: { x: 38, y: 0, staging: { x: 37, y: 4 } }, W31N56: { x: 49, y: 46 }, W30N56: { x: 6, y: 49 },
};
/** 方阵寻路缓存：键 → {goalKey, path, tick}。 */
const garrisonTravelPaths: any = Object.create(null);
/** 集结点缓存：房名+任务 → {x,y,tick}。 */
const garrisonMusterCache: any = Object.create(null);

/** 两点的切比雪夫距离；缺坐标或跨房时返回 Infinity。 */
function garrisonRange(a: any, b: any): any {
    const p: any = a?.pos || a, q: any = b?.pos || b;
    if (!p || !q || (p.roomName && q.roomName && p.roomName !== q.roomName)) return Infinity;
    return Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y));
}

const garrisonBodySpecs: any = Object.create(null);
/** 取 TeamL2 的 R2H2 体型（单数 slot 用 healer 版），护甲零件提到最前面。 */
function garrisonBodySpec(slot: any): any {
    const healer = Number.isInteger(slot) && slot % 2 === 1;
    const key = healer ? "heal" : "ranged";
    if (garrisonBodySpecs[key]) return garrisonBodySpecs[key];
    const preset: any = healer ? global.teamL2?.getR2H2heal?.() : global.teamL2?.getR2H2ra?.();
    if (!Array.isArray(preset) || preset.length !== 50) return;
    // 保留 TeamL2 R2H2 的零件数，护甲放最前：扛敌对 4 远程一轮齐射时先保护输出/奶件。
    const body: any = preset.filter((p: any) => p === TOUGH).concat(preset.filter((p: any) => p !== TOUGH));
    const parts: any = [[TOUGH, "XGHO2"], [RANGED_ATTACK, "XKHO2"], [MOVE, "XZHO2"], [HEAL, "XLHO2"]]
        .map(([type, boost]: any) => [type, boost, body.filter((p: any) => p === type).length]);
    // 源用 Object.fromEntries（es2019），lib 是 es2018，这里等价改成 reduce。
    const boosts: any = parts.reduce((out: any, part: any) => {
        out[part[1]] = part[2] * 30;
        return out;
    }, {});
    return garrisonBodySpecs[key] = { body, parts, boosts };
}

/** 该爬的对应配方强化件是否全齐（数量、类型、强化、血量都对）。 */
function garrisonBodyReady(creep: any, slot: any): any {
    const design = garrisonBodySpec(slot);
    return !!design && design.parts.every(([type, boost, n]: any[]) => creep.body?.filter((p: any) =>
        p.type === type && p.boost === boost && p.hits > 0).length >= n);
}

/** 侦察/落地报告是否还在有效期内（毫秒时间戳）。 */
function garrisonFresh(frame: any, maxAge: any): any {
    const age = Date.now() - frame?.observedAt;
    return age >= 0 && age <= maxAge;
}

/** 按强化倍率累加某类零件的战力/奶量（无强化按 1 倍）。 */
function garrisonPower(creep: any, type: any, ability: any, base: any): any {
    return (creep.body || []).reduce((n: any, p: any) => n + (p.type === type && p.hits > 0
        ? base * (global.BOOSTS?.[type]?.[p.boost]?.[ability] || 1) : 0), 0);
}

/** 估算下一 tick 落到这只爬身上的伤害（近战 ≤1 格、远程 ≤3 格）。 */
function garrisonIncoming(creep: any, hostiles: any): any {
    return hostiles.reduce((sum: any, h: any) => sum + (garrisonRange(h, creep) <= 1
        ? garrisonPower(h, ATTACK, "attack", 30) : 0) + (garrisonRange(h, creep) <= 3
            ? garrisonPower(h, RANGED_ATTACK, "rangedAttack", 10) : 0), 0);
}

/** 让 TOUGH 件先吃伤害，返回真正打到爬身上的伤害总量。 */
function garrisonDamageAfterTough(creep: any, incoming: any): any {
    let actual = 0;
    for (const p of creep.body || []) {
        if (!incoming || !(p.hits > 0)) continue;
        const factor = p.type === TOUGH ? global.BOOSTS?.[TOUGH]?.[p.boost]?.damage || 1 : 1;
        const portion = Math.min(incoming, p.hits / factor);
        incoming -= portion;
        actual += portion * factor;
    }
    return actual + incoming;
}

/** 房间敌对爬列表（优先用 room.getHostileCreeps 的缓存）。 */
function garrisonHostiles(room: any): any {
    return room.getHostileCreeps ? room.getHostileCreeps() : room.find(FIND_HOSTILE_CREEPS);
}

/** 这只敌对爬带不带攻击零件。 */
function garrisonArmed(hostile: any): any {
    return hostile.getActiveBodyparts(ATTACK) > 0 || hostile.getActiveBodyparts(RANGED_ATTACK) > 0;
}

/** 该配置是否就是 W31N51 / shard2 这套驻防。 */
function w31Garrison(cfg: any): any {
    return cfg.roomName === GARRISON_ROOM && cfg.targetShard === GARRISON_SHARD;
}

/** 坐标是否在 W31N51 的防守区里（其它房间/分片一律放行）。 */
function w31Interior(room: any, p: any): any {
    if (room?.name !== GARRISON_ROOM || Game.shard.name !== GARRISON_SHARD) return true;
    const z = GARRISON_W31_ZONE;
    return p.x >= z.minX && p.x <= z.maxX && p.y >= z.minY && p.y <= z.maxY;
}

/** 防守区外的格子标成不可走，得到只在区内寻路的代价矩阵。 */
function w31InteriorPath(room: any, matrix: any, square: any = false): any {
    if (room.name !== GARRISON_ROOM || Game.shard.name !== GARRISON_SHARD) return matrix;
    const z = GARRISON_W31_ZONE, m = matrix.clone();
    for (let x = 0; x < 50; x++) for (let y = 0; y < 50; y++) {
        if (x < z.minX || y < z.minY || x + (square ? 1 : 0) > z.maxX || y + (square ? 1 : 0) > z.maxY) m.set(x, y, 255);
    }
    return m;
}

/** 方阵成员走向自己的点位：区内只走显式一步，避免旧 moveTo 记忆把爬带到防区外。 */
function garrisonStepToPost(creep: any, post: any): any {
    const { room, pos } = creep;
    if (!w31Interior(room, post)) return;
    if (room.name !== GARRISON_ROOM || Game.shard.name !== GARRISON_SHARD || !w31Interior(room, pos))
        return creep.moveTo(post, { range: 0, maxRooms: 1, reusePath: 4, maxOps: 600 });
    if (creep.fatigue) return;
    // 区内直接下显式一步，不再让旧的 moveTo 记忆选到边界外的格子。
    const next: any = pos.findPathTo(post, {
        range: 0, maxRooms: 1, maxOps: 600,
        costCallback: (n: any, m: any) => n === room.name ? w31InteriorPath(room, m) : false,
    })[0];
    if (next && w31Interior(room, next)) return creep.move(pos.getDirectionTo(next.x, next.y));
    return undefined;
}

/** 目标片是否已在「召唤中」（正在孵化，或已开放过门）。 */
function garrisonPreparing(frame: any): any {
    return frame?.prepare === true || frame?.open === true;
}

/** 该配置要监视的房间列表（W31N51 专属会并入默认走廊，最多 4 个）。 */
function garrisonWatchRooms(cfg: any): any {
    if (!w31Garrison(cfg)) return cfg.scoutRoom ? [cfg.scoutRoom] : [];
    const explicit: any[] = Array.isArray(cfg.watchRooms) ? cfg.watchRooms : [];
    const all: any[] = [...GARRISON_W31_WATCH, ...explicit.filter((n: any) => /^[WE]\d+[NS]\d+$/.test(n))];
    return [...new Set<any>(all)].slice(0, 4);
}

/** 绊线报告是否还新鲜（≤180 tick）。 */
function freshTripwire(report: any): any {
    const age = Game.time - report?.tick;
    return age >= 0 && age <= 180;
}

/** 走廊绊线：把可疑敌情压成一份房间记忆（本 tick 已有就直接复用）。 */
function garrisonTripwire(room: any, cfg: any): any {
    if (!room || !cfg) return null;
    const mem: any = Memory.rooms[room.name] || (Memory.rooms[room.name] = {});
    if (mem.garrisonScout?.tick === Game.time && "preparing" in mem.garrisonScout) return mem.garrisonScout;
    const owner = (o: any): any => o.owner?.username;
    const player = (o: any): any => {
        const name = owner(o);
        if (!name || name === "Invader" || name === "Source Keeper") return false;
        const watched = cfg.watchOwners;
        return !Array.isArray(watched) || watched.length === 0 || watched.includes(name);
    };
    const creeps: any[] = garrisonHostiles(room).filter(player);
    const ranged = (c: any): any => c.getActiveBodyparts(RANGED_ATTACK);
    const healer = (c: any): any => c.getActiveBodyparts(HEAL);
    const threat = (c: any): any => ranged(c) >= 3 && healer(c) >= 1;
    const group: any[] = creeps.filter((c: any) => !c.spawning && threat(c));
    // 看不到敌人的 Memory，只能用当前可见的孵化状态或活跃身体；中立走廊里「集结」就是第一证据。
    const hostileSpawnType: any = typeof FIND_HOSTILE_SPAWNS !== "undefined" ? FIND_HOSTILE_SPAWNS : null;
    const spawns: any[] = (hostileSpawnType === null
        ? (typeof FIND_HOSTILE_STRUCTURES !== "undefined"
            ? room.find(FIND_HOSTILE_STRUCTURES).filter((s: any) => s.structureType === "spawn") : [])
        : room.find(hostileSpawnType)).filter((s: any) => {
            const name = s.spawning?.name;
            return s.spawning && player(s) && (/^hydralisk(?:_|\b)/i.test(name || "")
                || creeps.some((c: any) => c.name === name && c.spawning && threat(c)));
        });
    const assembled = group.some((c: any, i: number) => group.slice(i + 1).some((d: any) => owner(c) === owner(d) && garrisonRange(c, d) <= 5));
    const preparing = !!spawns.length || creeps.some((c: any) => c.spawning && threat(c)) || assembled;
    return mem.garrisonScout = {
        tick: Game.time, hydralisk: group.length > 0, preparing, assembled,
        spawns: spawns.map((s: any) => [s.spawning.name, s.spawning.remainingTime]),
        enemies: creeps.slice(0, 12).map((c: any) => ({
            name: c.name, owner: owner(c), x: c.pos?.x, y: c.pos?.y,
            attack: c.getActiveBodyparts(ATTACK), ranged: ranged(c), heal: healer(c),
        })),
    };
}

/** 落地房是否安全：控制器无主、没有武装爬/力量爬/塔。 */
function garrisonLandingClear(room: any): any {
    return !room.controller?.owner && !garrisonHostiles(room).some(garrisonArmed)
        && !room.find(FIND_HOSTILE_POWER_CREEPS).length
        && !room.find(FIND_HOSTILE_STRUCTURES, { filter: (s: any) => s.structureType === STRUCTURE_TOWER }).length;
}

/** 下一间房能不能过：自己的房可过，中立房要求无主且无武装敌情。 */
function garrisonCanAdvance(next: any, task: any, arrived: any): any {
    if (next === task.roomName) return true; // 自己的房可能正需要主动防御
    const room: any = Game.rooms[next];
    if (arrived) return !!room && (room._garrisonRouteClear ??= garrisonLandingClear(room));
    return !room || (!room.controller?.owner || room.controller.my) && !garrisonHostiles(room).some(garrisonArmed);
}

/** 校验并取出一组路线地标（传送门路径、落地房、两条腿的路线与出发路线）。 */
function garrisonLandmarks(cfg: any): any {
    const exit: any = cfg.path?.path?.[0];
    if (cfg.path?.path?.length !== 1 || !exit || exit.shard !== cfg.originShard) return;
    // 跨片落地是目的房里的任意一格，不是对面的返回传送门；这里只钉死房间名。
    const landingRoom = cfg.landingRoom || exit.roomName;
    const route = cfg.landingRoute || (cfg.roomName === GARRISON_ROOM
        ? ["W30N50", "W30N51", GARRISON_ROOM] : [landingRoom, cfg.roomName]);
    if (!Array.isArray(route) || route[0] !== landingRoom || route[route.length - 1] !== cfg.roomName) return;
    const originRoute = cfg.originRoute || (cfg.roomName === GARRISON_ROOM
        ? GARRISON_W31_ORIGIN_ROUTE : [cfg.spawnRoom, exit.roomName]);
    if (!Array.isArray(originRoute) || originRoute[0] !== cfg.spawnRoom || originRoute[originRoute.length - 1] !== exit.roomName) return;
    return { path: cfg.path.path, landingRoom, route, originRoute };
}

/** 单只跨房移动：先走到出口格再 move 出去，传送门格子标成不可走。 */
function garrisonTravel(creep: any, nextRoom: any, chosen?: any): any {
    const exit: any = Game.map.findExit(creep.room.name, nextRoom);
    if (exit < 0) return;
    const border: any = chosen ? new RoomPosition(chosen.x, chosen.y, creep.room.name) : creep.pos.findClosestByRange(exit);
    if (!border) return;
    if (creep.pos.isEqualTo(border)) creep.move(exit);
    else creep.moveTo(border, {
        range: 0, maxRooms: 1, reusePath: 8, maxOps: 1200, costCallback: (name: any, matrix: any) => {
            if (name !== creep.room.name) return matrix;
            for (const obj of creep.room.find(FIND_STRUCTURES, { filter: (s: any) => s.structureType === "portal" }))
                matrix.set(obj.pos.x, obj.pos.y, 255);
            return matrix;
        },
    });
    return undefined;
}

/** 四人方阵的左上角坐标；没摆成整齐 2x2 就返回 undefined。 */
function garrisonPivot(crew: any): any {
    if (crew.length !== 4 || !crew.every((c: any) => c.room.name === crew[0].room.name)) return;
    const x = Math.min(...crew.map((c: any) => c.pos.x)), y = Math.min(...crew.map((c: any) => c.pos.y));
    if (new Set<any>(crew.map((c: any) => c.pos.x * 50 + c.pos.y)).size !== 4
        || crew.some((c: any) => c.pos.x > x + 1 || c.pos.y > y + 1)) return;
    return new RoomPosition(x, y, crew[0].room.name);
}

/** 本房不可走的格子集合（传送门/天然障碍/别人的 rampart/别人的爬）。 */
function garrisonBlocks(room: any, crew: any): any {
    const closed: any = new Set<any>(), own: any = new Set<any>(crew.map((c: any) => c.id || c.name));
    for (const s of room.find(FIND_STRUCTURES)) {
        if (s.structureType === "portal" || OBSTACLE_OBJECT_TYPES.includes(s.structureType)
            || (s.structureType === "rampart" && !s.my && !s.isPublic)) closed.add(s.pos.x * 50 + s.pos.y);
    }
    for (const c of room.find(FIND_CREEPS)) if (!own.has(c.id || c.name)) closed.add(c.pos.x * 50 + c.pos.y);
    return closed;
}

/** 2x2 方阵能否摆在这个左上角（不压墙、不压占用格、留一格边）。 */
function garrisonSquareLegal(room: any, x: any, y: any, closed: any, terrain: any): any {
    return x >= 1 && y >= 1 && x < 48 && y < 48 && GARRISON_OFFSETS.slice(0, 4).every(([dx, dy]: any[]) =>
        terrain.get(x + dx, y + dy) !== TERRAIN_MASK_WALL && !closed.has((x + dx) * 50 + y + dy));
}

/**
 * 一波被拆到路线两头时，落后的那半往前走一间房。
 * 2026-11-28 实测：wave 84534470 前半停在 W31N56 (41,47)、后半在 W31N55 (2,15)，
 * 1300+ tick 零移动、剩 136 tick 寿命；落地腿同样（wave 84542970，约 900 tick）。
 * 只有真的有人已经在前面的房里才动，而且只走进 garrisonCanAdvance 判定为空的房。
 */
function garrisonRejoinStep(creep: any, task: any, crew: any, arrived: any): any {
    // 落地腿也会死锁：三个过了边界在集合点等第四个，落后的那个在隔壁房自己的点等。
    if (Game.shard.name !== (arrived ? task.targetShard : task.originShard)) return false;
    const route = arrived ? task.landingRoute : task.originRoute;
    if (!Array.isArray(route)) return false;
    const index = route.indexOf(creep.room.name);
    if (index < 0) return false;
    const ahead = crew.some((c: any) => c !== creep && !c.spawning && c.room.name !== creep.room.name
        && route.indexOf(c.room.name) > index);
    if (!ahead) return false;
    const next = route[index + 1];
    if (!next) return false;
    // 出发腿只有整队才能过，而且必须走传送门；目标房要以完整一波到达。
    if (!arrived && next === task.roomName) return false;
    if (!garrisonCanAdvance(next, task, arrived)) return false;
    const gate = arrived ? undefined : GARRISON_W31_GATES[creep.room.name];
    garrisonTravel(creep, next, gate ? { x: gate.x, y: gate.y } : undefined);
    return true;
}

/** 在一个房里整队：找最近的合法 2x2 左上角，各自走到自己的点位。 */
function garrisonMuster(creep: any, task: any, crew: any, baseOverride?: any): any {
    // 在家或在分段过境后集结，是普通房里唯一的自主移动；方阵没齐之前谁都不许离开。
    const room: any = creep.room, key = room.name + ":" + task.roomName + ":" + task.wave + (baseOverride ? ":handover" : "");
    let p = garrisonMusterCache[key];
    if (!p || Game.time - p.tick > 30) {
        const preferred = task.roomName === GARRISON_ROOM && Game.shard.name === task.originShard && GARRISON_W31_MUSTER[room.name];
        const base = baseOverride || preferred || (task.roomExit?.to === room.name && task.roomExit.landing)
            || (room.name === task.homeRoom && room.spawn?.[0]?.pos) || creep.pos;
        const terrain = Game.map.getRoomTerrain(room.name), closed = garrisonBlocks(room, crew);
        let best: any, rank = Infinity;
        for (let x = base.x - 5; x <= base.x + 5; x++) for (let y = base.y - 5; y <= base.y + 5; y++) {
            if (!garrisonSquareLegal(room, x, y, closed, terrain)) continue;
            if (!GARRISON_OFFSETS.every(([a, b]: any[]) => w31Interior(room, { x: x + a, y: y + b }))) continue;
            const r = garrisonRange({ x, y }, base);
            if (r < rank) { rank = r; best = { x, y, tick: Game.time }; }
        }
        p = best;
        if (p) garrisonMusterCache[key] = p;
    }
    const slot = GARRISON_OFFSETS[task.slot];
    if (!p || !slot) return;
    const post = new RoomPosition(p.x + slot[0], p.y + slot[1], room.name);
    if (!creep.pos.isEqualTo(post)) garrisonStepToPost(creep, post);
    return undefined;
}

/** 整队朝一个方向挪一格（8 方向 + 原地）；同一 key 每 tick 只发一次。 */
function garrisonMoveSquare(crew: any, direction: any, key: any): any {
    if (!direction || crew.some((c: any) => c.fatigue || c.getActiveBodyparts(MOVE) <= 0)) return false;
    const step = [[0, 0], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]][direction];
    if (!step || crew.some((c: any) => w31Interior(c.room, c.pos) && !w31Interior(c.room, { x: c.pos.x + step[0], y: c.pos.y + step[1] }))) return false;
    const game: any = Game;
    const moves: any = game._garrisonMoveIssued || (game._garrisonMoveIssued = {});
    if (moves[key]) return false;
    moves[key] = true;
    const war = global.WarTeamCore?.action;
    if (!war?.team4checkSquarePos({ _creeps: crew })) return false;
    return war.moveByDirection({ _creeps: crew, _direction: direction });
}

/** 整队按共享路径挪到 goals 附近（每 tick 一格，goalKey 变了就重算）。 */
function garrisonNavigateSquare(crew: any, pivot: any, goals: any, key: any): any {
    if (!goals.length || crew.some((c: any) => c.fatigue)) return;
    const { room } = crew[0], goalKey = goals.map((g: any) => g.pos.x + ":" + g.pos.y + ":" + g.range).join(";");
    const terrain = Game.map.getRoomTerrain(room.name), closed = garrisonBlocks(room, crew);
    const inside = room.name === GARRISON_ROOM && Game.shard.name === GARRISON_SHARD && crew.every((c: any) => w31Interior(room, c.pos));
    if (inside) key += ":interior";
    const data = garrisonTravelPaths[key];
    if (data?.goalKey === goalKey && data.path[0]?.isEqualTo(pivot)) data.path.shift();
    let next: any = data?.goalKey === goalKey && data.path[0];
    if (!next || garrisonRange(next, pivot) !== 1 || !garrisonSquareLegal(room, next.x, next.y, closed, terrain)) {
        if (!global.WarCache) return;
        const result: any = PathFinder.search(pivot, goals, {
            maxRooms: 1, maxOps: 2400,
            roomCallback: (name: any) => {
                if (name !== room.name) return false;
                const matrix = WarCache.getMoveAbleCostMatrix(name, crew, 1000, undefined, 0, true, true, false, 5);
                return inside ? w31InteriorPath(room, matrix, true) : matrix;
            },
        });
        if (result.incomplete) return;
        garrisonTravelPaths[key] = { goalKey, path: result.path, tick: Game.time };
        next = result.path[0];
    }
    if (garrisonTravelPaths[key]) garrisonTravelPaths[key].tick = Game.time;
    if (next && garrisonSquareLegal(room, next.x, next.y, closed, terrain))
        garrisonMoveSquare(crew, pivot.getDirectionTo(next), key);
    return undefined;
}

/** 为整队挑出口停位：优先把 2x2 顶到门口，够不着时退而求其次找可达的近门停位。 */
function garrisonExitPlan(room: any, next: any, pivot: any, crew: any, pin: any): any {
    const dir: any = Game.map.findExit(room.name, next);
    if (dir < 0) return;
    const exits: any = room.find(dir).filter((p: any) => !pin || p.x === pin.x && p.y === pin.y);
    const closed = garrisonBlocks(room, crew), terrain = Game.map.getRoomTerrain(room.name);
    if (pin?.staging) {
        const { x, y } = pin.staging;
        return exits.length && garrisonSquareLegal(room, x, y, closed, terrain)
            ? [{ pos: new RoomPosition(x, y, room.name), range: 0, exit: { x: pin.x, y: pin.y }, dir }] : [];
    }
    const choices: any[] = [], seen: any = new Set<any>();
    for (const e of exits) {
        // 让方阵贴着边界走；那一两格的阈值交给有界的共享过境记录处理。
        for (let offset = 0; offset < 2; offset++) {
            const x = dir === RIGHT ? 47 : dir === LEFT ? 1 : e.x - offset;
            const y = dir === BOTTOM ? 47 : dir === TOP ? 1 : e.y - offset;
            if (seen.has(x * 50 + y) || !garrisonSquareLegal(room, x, y, closed, terrain)) continue;
            seen.add(x * 50 + y);
            choices.push({ pos: new RoomPosition(x, y, room.name), range: 0, exit: { x: e.x, y: e.y }, dir });
        }
    }
    if (!choices.length && exits.length) {
        // 有些真门在离边界好几格处就收窄成一格：保留整方阵，直到某个区内停位能让
        // 四名成员都在 ≤8 个单人步内摸到同一个出口。
        const pass = (x: any, y: any): any => x >= 0 && y >= 0 && x < 50 && y < 50
            && terrain.get(x, y) !== TERRAIN_MASK_WALL && !closed.has(x * 50 + y);
        for (const e of exits) {
            const dist: any = new Map([[e.x * 50 + e.y, 0]]), queue: any[] = [[e.x, e.y, 0]];
            for (let i = 0; i < queue.length; i++) {
                const [x, y, d] = queue[i];
                if (d >= 8) continue;
                for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
                    const X = x + a, Y = y + b, k = X * 50 + Y;
                    if (pass(X, Y) && !dist.has(k)) { dist.set(k, d + 1); queue.push([X, Y, d + 1]); }
                }
            }
            let depth = Infinity, best: any[] = [];
            for (const [x, y, d] of queue) {
                if (!garrisonSquareLegal(room, x, y, closed, terrain)) continue;
                if (!GARRISON_OFFSETS.every(([a, b]: any[]) => dist.has((x + a) * 50 + y + b))) continue;
                const score = Math.max(...GARRISON_OFFSETS.map(([a, b]: any[]) => dist.get((x + a) * 50 + y + b)));
                if (score < depth) { depth = score; best = []; }
                if (score === depth) best.push({ pos: new RoomPosition(x, y, room.name), range: 0, exit: { x: e.x, y: e.y }, dir });
            }
            choices.push(...best);
        }
    }
    choices.sort((a: any, b: any) => garrisonRange(pivot, a.pos) - garrisonRange(pivot, b.pos));
    return choices.slice(0, 48);
}

/** 按 spec 里的 slot 把候选爬塞进 4 个位置（同一个 slot 取剩余寿命长的）。 */
function garrisonBestSlots(units: any, spec: any): any {
    const list: any[] = Array(4).fill(null);
    for (const c of units) {
        const i = spec(c).slot;
        if (Number.isInteger(i) && i >= 0 && i < 4 && (!list[i] || (c.ticksToLive || 0) > (list[i].ticksToLive || 0))) list[i] = c;
    }
    return list;
}

/** 在点位附近评估 9 个候选格，返回整队该走的方向（决定不动时返回 null）。 */
function garrisonManeuver(room: any, crew: any, posts: any, hostiles: any, focus: any, uncovered: any, towerRange: any = 8): any {
    const pivot = garrisonPivot(crew), home = posts[0];
    if (!pivot || !home || crew.some((c: any) => c.fatigue || c.getActiveBodyparts(MOVE) <= 0)) return;
    const target = focus || (room.name === GARRISON_ROOM && Game.shard.name === GARRISON_SHARD ? null
        : hostiles.filter((h: any) => garrisonRange(h, home) <= 9)
            .sort((a: any, b: any) => garrisonRange(a, home) - garrisonRange(b, home)
                || String(a.id || a.name).localeCompare(String(b.id || b.name)))[0]);
    if (!target && garrisonRange(pivot, home) === 0) return;
    const retreat = crew.some((c: any) => c.hits < c.hitsMax * 0.7 || (uncovered.get(c.name) || 0) > c.hits * 0.22);
    const closed = garrisonBlocks(room, crew), terrain = Game.map.getRoomTerrain(room.name);
    const towers: any = (room.tower || []).filter((t: any) => t.my !== false && (t.store?.[RESOURCE_ENERGY] || 0) >= 10);
    const healBudget = crew.reduce((n: any, c: any) => n + garrisonPower(c, HEAL, "heal", 12), 0);
    const firepower = crew.map((c: any) => garrisonPower(c, RANGED_ATTACK, "rangedAttack", 10));
    const pressure = (x: any, y: any): any => crew.map((c: any) => {
        const a = { x: x + c.pos.x - pivot.x, y: y + c.pos.y - pivot.y, roomName: room.name };
        return garrisonDamageAfterTough(c, garrisonIncoming(a, hostiles));
    });
    const before = pressure(pivot.x, pivot.y);
    const deathPressure = (p: any): any => Math.max(...p.map((n: any, i: number): any => n / Math.max(1, crew[i].hits)));
    let best = -Infinity, next: any = null;
    // 原地不动也是候选；平手时绝不乱走，也不会变成单独追人。
    for (const [dx, dy] of [[0, 0], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]]) {
        const x = pivot.x + dx, y = pivot.y + dy, pos = { x, y, roomName: room.name };
        if (garrisonRange(pos, home) > 6 || !garrisonSquareLegal(room, x, y, closed, terrain)) continue;
        if (!GARRISON_OFFSETS.every(([a, b]: any[]) => w31Interior(room, { x: x + a, y: y + b }))) continue;
        if (GARRISON_OFFSETS.some(([a, b]: any[]) => garrisonRange({ x: x + a, y: y + b }, room.controller) <= 2)) continue;
        if (towers.length && !GARRISON_OFFSETS.every(([a, b]: any[]) => towers.some((t: any) => garrisonRange({ x: x + a, y: y + b }, t) <= towerRange))) continue;
        const after = pressure(x, y), damage = after.reduce((n: any, v: any) => n + v, 0), prevDamage = before.reduce((n: any, v: any) => n + v, 0);
        if ((dx || dy) && !retreat && ((damage > healBudget * 0.95 && damage > prevDamage) || deathPressure(after) > 0.5)) continue;
        const d = garrisonRange(pos, home), targetDistance = target ? garrisonRange(pos, target) : 0;
        const shots = target ? crew.reduce((n: any, c: any, i: number) => n
            + (garrisonRange({ x: x + c.pos.x - pivot.x, y: y + c.pos.y - pivot.y }, target) <= 3 ? firepower[i] : 0), 0) : 0;
        const metric = retreat ? -damage - deathPressure(after) * 1500 - d * 25
            : target ? shots * 0.4 - targetDistance * 28 - d * 4 - damage * 0.08 : -d * 100;
        if (metric > best) { best = metric; next = (dx || dy) ? new RoomPosition(x, y, room.name) : null; }
    }
    return next ? pivot.getDirectionTo(next) : null;
}

/** 驻防点位缓存：房名+锚点+人数 → {tick, posts}。 */
const garrisonPostCache: any = Object.create(null);
/** 各房的「撤回门口」截止 tick。 */
const garrisonFallBackUntil: any = Object.create(null);

/** 门口那一格的对侧内侧格（入口格贴边时翻到对边）。 */
function garrisonEntryTile(gate: any): any {
    if (!gate || ![gate.x, gate.y].every((v: any) => Number.isInteger(v) && v >= 0 && v <= 49)) return;
    if (gate.x === 0 || gate.x === 49) return { x: 49 - gate.x, y: gate.y };
    if (gate.y === 0 || gate.y === 49) return { x: gate.x, y: 49 - gate.y };
    return undefined;
}

/** 在锚点附近挑一组驻防点位：优先四人齐射能覆盖入口的方阵，其次少占路/少挤占。 */
function garrisonPositions(room: any, cfg: any, count: any): any {
    const anchor = cfg.anchor || GARRISON_DEFAULT_ANCHOR;
    const range = cfg.towerRange || 7, entry = cfg.entry;
    const key = room.name + ":" + anchor.x + ":" + anchor.y + ":" + count + ":" + range + ":" + (entry ? entry.x + ":" + entry.y : "-"),
        cached = garrisonPostCache[key];
    if (cached && Game.time - cached.tick < 20) return cached.posts;
    const terrain = Game.map.getRoomTerrain(room.name);
    const blockers: any = new Set<any>(), roads: any = new Set<any>();
    for (const obj of room.find(FIND_STRUCTURES)) {
        const p = obj.pos.x * 50 + obj.pos.y;
        if (obj.structureType === "road") roads.add(p);
        if (obj.structureType === "portal" || obj.structureType === "container"
            || OBSTACLE_OBJECT_TYPES.includes(obj.structureType)
            || (obj.structureType === "rampart" && !obj.my && !obj.isPublic)) blockers.add(p);
    }
    const towers: any = (room.tower || []).filter((t: any) => t.my !== false);
    const legal = (x: any, y: any): any => x > 0 && y > 0 && x < 49 && y < 49 && terrain.get(x, y) !== TERRAIN_MASK_WALL
        && w31Interior(room, { x, y }) && !blockers.has(x * 50 + y) && garrisonRange({ x, y }, room.controller) > 3
        && (!towers.length || towers.some((t: any) => garrisonRange({ x, y }, t) <= range));
    let best: any, bestCoverage = 0, score = Infinity;
    for (let x = anchor.x - 4; x <= anchor.x + 4; x++) for (let y = anchor.y - 4; y <= anchor.y + 4; y++) {
        const slots: any[] = GARRISON_OFFSETS.slice(0, Math.max(4, count)).map(([dx, dy]: any[]) => [x + dx, y + dy]);
        if (!slots.slice(0, 4).every(([a, b]: any[]) => legal(a, b))) continue;
        const extras: any[] = slots.slice(4).map(([a, b]: any[]) => legal(a, b) ? [a, b] : null);
        const posts: any[] = [...slots.slice(0, 4), ...extras];
        // 火力要能打到门外那一格：优先四人齐射，不强求方阵贴门的哪一侧。
        const coverage = entry ? posts.slice(0, 4).filter(([a, b]: any[]) => garrisonRange({ x: a, y: b }, entry) <= 3).length : 0;
        if (entry && !coverage) continue;
        const value = garrisonRange({ x, y }, anchor) * 4 + extras.filter((p: any) => !p).length * 5
            + posts.filter((p: any) => p && roads.has(p[0] * 50 + p[1])).length * 7;
        if (coverage > bestCoverage || (coverage === bestCoverage && value < score)) {
            bestCoverage = coverage; score = value; best = posts;
        }
    }
    if (entry && !best) { garrisonPostCache[key] = { tick: Game.time, posts: [] }; return []; }
    const free: any[] = [];
    for (let x = anchor.x - 5; x <= anchor.x + 5; x++) for (let y = anchor.y - 5; y <= anchor.y + 5; y++) {
        if (legal(x, y) && !best?.some((p: any) => p && p[0] === x && p[1] === y)) free.push([x, y]);
    }
    free.sort((a: any, b: any) => Number(roads.has(a[0] * 50 + a[1])) - Number(roads.has(b[0] * 50 + b[1]))
        || garrisonRange({ x: a[0], y: a[1] }, anchor) - garrisonRange({ x: b[0], y: b[1] }, anchor));
    const posts: any[] = (best || Array(count).fill(null)).map((p: any) => p || free.shift())
        .map((p: any) => p && new RoomPosition(p[0], p[1], room.name));
    garrisonPostCache[key] = { tick: Game.time, posts };
    return posts;
}

// ── 驻防调度器（global.CrossShardGarrison）─────────────────────────────────

/** 跨片驻防调度：Memory.crossShardGarrisons + 任务 spec 驱动，不依赖旗标。 */
const garrisonPro: any = {
    memoryKey: GARRISON_MEMORY_KEY,
    replaceTtl: GARRISON_REPLACE_TTL,
    /** 取某个驻防点（房名）对应的 Memory 配置。 */
    config(name: any): any { return Memory[GARRISON_MEMORY_KEY]?.[name]; },
    /** 一波固定 4 只。 */
    squad(): any { return 4; },
    /** 该驻防点名下的候选爬（本 tick 缓存全局搜索结果，使用时按 spec 再验证）。 */
    units(name: any): any {
        const game: any = Game;
        const tick: any = game._crossGarrisonUnits || (game._crossGarrisonUnits = {});
        const assigned = (c: any): any => {
            const task = garrisonPro.spec(c);
            return task && (task.garrisonRoom || task.roomName) === name;
        };
        // 孵化/强化/防御可能在本 tick 里临时插任务：缓存全局搜索结果、不缓存归属，
        // 用到时对小候选列表重新校验。
        if (tick[name]) return tick[name].filter(assigned);
        return tick[name] = (Object.values(Game.creeps) as any[]).filter(assigned);
    },
    /** 该爬身上的驻防任务（战斗或侦察）。 */
    spec(creep: any): any {
        return creep.memory?.tasks?.find((t: any) => t?.taskName === "crossShardGarrison" || t?.taskName === "crossShardGarrisonScout");
    },
    /** 走廊绊线上报（只在本片、配置启用且该房在监视表里时）。 */
    reportTripwire(room: any, home: any): any {
        const cfg = garrisonPro.config(home);
        return cfg && cfg.active !== false && cfg.targetShard === Game.shard.name
            && garrisonWatchRooms(cfg).includes(room.name) ? garrisonTripwire(room, cfg) : null;
    },
    /** 找一个还没有视野、需要派侦察去的监视房（同一房间隔 150 tick）。 */
    nextTripwire(cfg: any, room: any): any {
        if (!cfg || cfg.active === false || (w31Garrison(cfg) && room.controller?.safeMode)) return;
        return garrisonWatchRooms(cfg).find((n: any) => !Game.rooms[n]
            && Game.time - (cfg.tripwireSentAt?.[n] ?? -Infinity) > 150);
    },

    /** 收另一片的态势/落地通报并写回本片配置；返回是否采纳。 */
    receivePlan(data: any, landing: any = false): any {
        const cfg = data && garrisonPro.config(data.roomName);
        if (!cfg || cfg.originShard !== Game.shard.name || cfg.targetShard !== data.targetShard
            || !garrisonFresh(data, GARRISON_PLAN_MAX_AGE)) return false;
        if (cfg.active === false) {
            // tick 计数是片内本地的：只有目的地带着同一激活标记的新鲜确认才能激活起始片。
            if (!w31Garrison(cfg) || landing || !Number.isInteger(cfg.armAfterSafeMode)
                || data.armedFor !== cfg.armAfterSafeMode || !Array.isArray(data.members)) return false;
            cfg.active = true;
            cfg.armedFor = cfg.armAfterSafeMode;
            delete cfg.armAfterSafeMode;
            delete cfg.remote;
            delete cfg.landing;
            if (!garrisonPro.units(cfg.roomName).length) {
                cfg.wave = 0; cfg.waveDeployed = false; cfg.roster = {};
                delete cfg.portalCrew;
            }
        }
        if (landing) {
            if (data.landingRoom !== garrisonLandmarks(cfg)?.landingRoom) return false;
            if (!cfg.landing || data.observedAt >= cfg.landing.observedAt) cfg.landing = {
                observedAt: data.observedAt, clear: data.clear === true, room: data.landingRoom,
            };
        } else if (!cfg.remote || data.observedAt >= cfg.remote.observedAt) {
            if (!Array.isArray(data.members)) return false;
            cfg.remote = {
                observedAt: data.observedAt, open: data.open === true, prepare: data.prepare === true,
                members: data.members.slice(0, 16), scoutTtl: data.scoutTtl || 0,
            };
            cfg.dispatchEnabled = cfg.remote.open;
        }
        return true;
    },

    /** 过门闸门：配置/分片/路线/体型/落地报告/四人放行记录全满足才放行。 */
    canEnterPortal(creep: any, task: any, portal: any): any {
        const cfg = garrisonPro.config(task.garrisonPortal.roomName), route = cfg && garrisonLandmarks(cfg);
        if (!cfg || !route || cfg.active === false || cfg.originShard !== Game.shard.name
            || portal.destination?.shard !== cfg.targetShard || portal.destination?.room !== route.landingRoom
            || !garrisonFresh(cfg.remote, GARRISON_PLAN_MAX_AGE) || !cfg.remote.open) return false;
        const scout = task.garrisonPortal.kind === "scout";
        if (!scout && task.garrisonPortal.wave !== undefined && task.garrisonPortal.wave !== cfg.wave) return false;
        if (!scout && (!garrisonBodyReady(creep, task.garrisonPortal.slot) || !garrisonFresh(cfg.landing, GARRISON_LANDING_MAX_AGE)
            || cfg.landing.room !== route.landingRoom || !cfg.landing.clear)) return false;
        if (!scout && w31Garrison(cfg)) {
            const release = cfg.portalCrew;
            if (!release || release.wave !== cfg.wave || release.names?.length !== 4 || !release.names.includes(creep.name)) return false;
            // 第一次穿越之前要重新核对全部四人；记录过短放行之后，剩下三个可以逐个过。
            if (release.startedAt == null) {
                if (!release.names.every((n: any) => {
                    const c = Game.creeps[n], s = c && garrisonPro.spec(c);
                    return c && !c.spawning && s?.wave === cfg.wave && garrisonBodyReady(c, s.slot)
                        && garrisonRange(c, portal) <= 4;
                })) return false;
            } else if (Game.time - release.startedAt > 30) return false;
        }
        const game: any = Game;
        const used: any = game._garrisonPortalUsed || (game._garrisonPortalUsed = {});
        const key = portal.id || portal.pos.roomName + ":" + portal.pos.x + ":" + portal.pos.y;
        if (used[key] && used[key] !== creep.name) return false;
        used[key] = creep.name;
        if (!scout && w31Garrison(cfg)) cfg.portalCrew.startedAt ??= Game.time;
        return true;
    },

    /** 目标片体检：绊线、威胁、派侦察、记录敌情，并把态势通报回起始片。 */
    audit(cfg: any): any {
        const room: any = Game.rooms[cfg.roomName];
        if (!room?.controller || !room.controller.my) return;
        if (cfg.audit && Game.time - cfg.audit.tick < 20) return;
        const safe = room.controller.safeMode || 0;
        const lead = Math.min(GARRISON_MAX_LEAD, Math.max(650, Number(cfg.leadTicks) || GARRISON_MAX_LEAD));
        const watch = garrisonWatchRooms(cfg);
        const reports = watch.map((n: any) => Game.rooms[n] ? garrisonTripwire(Game.rooms[n], cfg) : Memory.rooms?.[n]?.garrisonScout)
            .filter(freshTripwire);
        const tripwire = reports.some((r: any) => w31Garrison(cfg) ? r.assembled : r.hydralisk);
        const staging = reports.some((r: any) => r.preparing);
        const scoutRoom = garrisonPro.nextTripwire(cfg, room);
        if (scoutRoom && global.StationHive && room.spawn && room.spawn.length) {
            room.spawnFailure = false;
            const scout = StationHive.trySpawn(room, cfg.roomName, [MOVE], "outerInvaderScout",
                [{
                    taskName: "outerInvaderScout", roomName: scoutRoom, home: cfg.roomName,
                    arriveBy: Game.time + 120, garrisonTripwire: true,
                }]);
            if (scout) (cfg.tripwireSentAt ||= {})[scoutRoom] = Game.time;
        }
        const hostiles = garrisonHostiles(room), units = garrisonPro.units(cfg.roomName);
        const armedPlayer = hostiles.some((c: any) => c.owner?.username !== "Invader"
            && c.owner?.username !== "Source Keeper" && garrisonArmed(c));
        const open = w31Garrison(cfg) ? !safe && (armedPlayer || tripwire)
            : safe <= lead && (hostiles.length > 0 || tripwire);
        const prepare = open || w31Garrison(cfg) && !safe && staging;
        const fighters = units.filter((c: any) => garrisonPro.spec(c).taskName === "crossShardGarrison");
        const members = fighters.map((c: any) => [garrisonPro.spec(c).slot, c.name, c.ticksToLive ?? 1500,
            c.room.name === cfg.roomName, garrisonPro.spec(c).wave]);
        const scoutTtl = Math.max(0, ...units.filter((c: any) => garrisonPro.spec(c).taskName === "crossShardGarrisonScout")
            .map((c: any) => c.ticksToLive ?? 1500));
        const inRoom = fighters.filter((c: any) => c.room.name === cfg.roomName);
        cfg.audit = {
            tick: Game.time, safeMode: safe, safeModeAvailable: room.controller.safeModeAvailable,
            hostiles: hostiles.length, hostileOwners: [...new Set<any>(hostiles.map((c: any) => c.owner?.username))].slice(0, 4),
            hostileHeal: hostiles.reduce((n: any, c: any) => n + c.getActiveBodyparts(HEAL), 0),
            hostileRangedAttack: hostiles.reduce((n: any, c: any) => n + c.getActiveBodyparts(RANGED_ATTACK), 0),
            hostileAttack: hostiles.reduce((n: any, c: any) => n + c.getActiveBodyparts(ATTACK), 0),
            hostileBoosted: hostiles.filter((c: any) => c.body?.some((p: any) => p.boost)).length,
            garrison: inRoom.length, garrisonNames: inRoom.map((c: any) => c.name),
            garrisonReady: inRoom.filter((c: any) => garrisonBodyReady(c, garrisonPro.spec(c).slot)).length,
            inTransit: fighters.length - inRoom.length, towers: (room.tower || []).map((t: any) => t.store[RESOURCE_ENERGY] || 0),
            lastHostileTick: hostiles.length ? Game.time : (cfg.audit?.lastHostileTick || 0), dispatchWindow: lead,
            tripwire, scoutRoom, watchRooms: watch, prepare, open,
        };
        if (hostiles.length) cfg.lastAttack = Object.assign({ tick: Game.time }, {
            creeps: hostiles.slice(0, 8).map((c: any) => [c.owner?.username, c.name, c.pos.x, c.pos.y,
                (c.body || []).filter((p: any) => p.hits > 0).reduce((n: any, p: any) => {
                    const k = p.type + (p.boost ? ":" + p.boost : "");
                    n[k] = (n[k] || 0) + 1;
                    return n;
                }, {})]),
        });
        ManagerCrossShard.addCrossShardRequest(cfg.originShard, {
            func: "crossShardGarrisonPlan", data: {
                roomName: cfg.roomName, targetShard: cfg.targetShard,
                observedAt: Date.now(), armedFor: cfg.armedFor, open, prepare, members, scoutTtl,
            },
        }, "garrison-plan:" + cfg.roomName + ":" + Game.time);
        return undefined;
    },

    /** 这个 slot 本波是否有人（含正在孵化、在途宽限、已落地）。 */
    covered(cfg: any, slot: any, units: any): any {
        const all = cfg.remote.members.filter((x: any) => x[0] === slot && x[4] === cfg.wave);
        const record = cfg.roster[slot];
        if (all.some((x: any) => x[2] > 0)) return true;
        const here = units.find((c: any) => garrisonPro.spec(c).slot === slot && garrisonPro.spec(c).taskName === "crossShardGarrison"
            && garrisonPro.spec(c).wave === cfg.wave && (c.spawning || (c.ticksToLive || 0) > 180));
        if (here) {
            if (record?.name === here.name) record.lastSeen = Game.time;
            return true;
        }
        if (!record) return false;
        if (all.some((x: any) => x[1] === record.name)) { record.landed = true; return false; }
        // 刚离开起始片的 Game.creeps、还没进下一份目标片报告之间，要给真实出生留位。
        return !record.landed && Game.time - (record.lastSeen || record.tick) < 90;
    },

    /** 起始片孵化：按缺口补人；出发后掉人就整波重发，绝不单兵上路。 */
    ensure(cfg: any): any {
        if (!garrisonFresh(cfg.remote, GARRISON_PLAN_MAX_AGE) || !garrisonPreparing(cfg.remote)) {
            cfg.dispatchError = "waiting observed spawn or assembly";
            return;
        }
        const room: any = Game.rooms[cfg.spawnRoom], land = garrisonLandmarks(cfg);
        if (!room?.my || !land || !global.StationLab || !global.StationHive) return;
        const units = garrisonPro.units(cfg.roomName);
        const atTarget = cfg.remote.members.filter((x: any) => x[3] && x[4] === cfg.wave);
        const complete = new Set<any>(atTarget.map((x: any) => x[0])).size >= 4;
        if (complete) cfg.waveDeployed = true;
        if (!cfg.wave || (cfg.waveDeployed && (!complete || atTarget.some((x: any) => x[2] <= GARRISON_REPLACE_TTL)))) {
            cfg.wave = Game.time; cfg.waveDeployed = false; cfg.roster = {};
        }
        cfg.roster = cfg.roster || {};
        let missing = Array.from({ length: garrisonPro.squad(cfg) }, (_: any, i: number) => i)
            .filter((i: number) => !garrisonPro.covered(cfg, i, units));
        if (missing.length && Object.keys(cfg.roster).length >= 4 && (
            cfg.remote.members.some((x: any) => x[4] === cfg.wave)
            || units.some((c: any) => garrisonPro.spec(c).wave === cfg.wave && c.room.name !== cfg.spawnRoom))) {
            // 出发后掉人绝不能只补一只上高速；直接换一整波新的。
            cfg.wave = Game.time; cfg.waveDeployed = false; cfg.roster = {};
            missing = [0, 1, 2, 3];
        }
        const available = (): any => room.currentEnergyAvailable ?? room.energyAvailable;
        const free = (): any => room.spawn.some((s: any) => !s.spawning && !room.spawnedMap?.[s.id] && s.isActive());
        const tasksFor = (kind: any, slot: any): any => {
            const task = UtilsTask.taskData(kind === "scout" ? "crossShardGarrisonScout" : "crossShardGarrison",
                "registerCrossShardGarrison", {
                    roomName: cfg.roomName, garrisonRoom: cfg.roomName, slot,
                    originShard: cfg.originShard, targetShard: cfg.targetShard, homeRoom: cfg.spawnRoom,
                    landingRoom: land.landingRoom, landingRoute: land.route, originRoute: land.originRoute,
                    portalPath: land.path, wave: cfg.wave,
                });
            return [task];
        };
        // 名单齐了也可能全在起始片：整波到位之前，落地报告要一直保持新鲜。
        if ((missing.length || !complete) && cfg.remote.scoutTtl < 180 && !units.some((c: any) => garrisonPro.spec(c).taskName === "crossShardGarrisonScout"
            && (c.spawning || (c.ticksToLive || 0) > 180)) && Game.time - (cfg.scoutSentAt ?? -Infinity) > 70 && free() && available() >= 50) {
            const scout = StationHive.trySpawn(room, cfg.roomName, [MOVE], FLAG_PREFIX, tasksFor("scout", null));
            if (scout) cfg.scoutSentAt = Game.time;
        }
        for (const slot of missing) {
            const spec = garrisonBodySpec(slot);
            if (!spec) { cfg.dispatchError = "missing TeamL2 R2H2 bodies"; return; }
            const { body, boosts } = spec, cost = Utils.getBodyEnergyNeed(body);
            if (!free() || available() < cost) { cfg.dispatchError = "waiting spawn capacity"; return; }
            if (!StationLab.boostAble(room, boosts)) { cfg.dispatchError = "boostAble=false"; return; }
            // StationLab 会就地消费 task.data：不能把 role 缓存的配方直接给它，
            // 否则同 role 的两次孵化会共用同一张订单。
            const tasks = tasksFor("member", slot).concat(StationLab.generatorBoostResTask({ ...boosts }, room));
            if (tasks.length < 2) { cfg.dispatchError = "no boost task"; return; }
            const name = StationHive.trySpawn(room, cfg.roomName, body, FLAG_PREFIX, tasks);
            if (!name) { cfg.dispatchError = "spawn rejected"; return; }
            cfg.roster[slot] = { name, tick: Game.time };
            cfg.lastDispatch = { tick: Game.time, name, slot };
        }
        delete cfg.dispatchError;
        return undefined;
    },

    /** 起跳进传送门：给任务链补一条跨片移动任务（带人的要等放行）。 */
    startPortal(creep: any, task: any, kind: any): any {
        const cfg = garrisonPro.config(task.roomName);
        if (!cfg || !garrisonFresh(cfg.remote, GARRISON_PLAN_MAX_AGE) || !cfg.remote.open) {
            if (creep.ticksToLive < 180) { creep.memory.roomName = task.homeRoom; creep.popTask().addTask(UtilsTask.taskData("recycleCreep")); }
            return;
        }
        if (kind === "member" && !garrisonBodyReady(creep, task.slot)) {
            task.boostWaitAt ??= Game.time;
            if (Game.time - task.boostWaitAt > 3) { creep.memory.roomName = task.homeRoom; creep.popTask().addTask(UtilsTask.taskData("recycleCreep")); }
            return;
        }
        if (kind === "member" && !task.portalReleased) return;
        if (!task.portalPath?.length) return;
        creep.addTask(UtilsTask.taskData("moveCrossShardByPath", undefined, {
            path: task.portalPath,
            expectedDestShard: task.targetShard, peaceful: true,
            garrisonPortal: { roomName: task.roomName, kind, wave: task.wave, slot: task.slot },
        })).execLastTask();
        return undefined;
    },

    /** 侦察爬：过门→落地报告→给整队点亮下一段没有视野的路。 */
    scout(creep: any, task: any): any {
        if (Game.shard.name === task.originShard) return garrisonPro.startPortal(creep, task, "scout");
        if (Game.shard.name !== task.targetShard) return;
        const room = creep.room, route = task.landingRoute, index = route?.indexOf(room.name) ?? -1;
        const atLanding = room.name === task.landingRoom;
        if (atLanding) {
            const clear = garrisonLandingClear(room);
            if (task.landingClear !== clear || Game.time - (task.landingReportAt ?? -Infinity) >= 8) {
                task.landingClear = clear; task.landingReportAt = Game.time;
                ManagerCrossShard.addCrossShardRequest(task.originShard, {
                    func: "crossShardGarrisonLanding", data: {
                        roomName: task.roomName, targetShard: task.targetShard,
                        observedAt: Date.now(), landingRoom: task.landingRoom, clear,
                    },
                }, "garrison-landing:" + task.roomName + ":" + Game.time);
            }
            if (!clear || Game.time < (task.scoutRetryAt || 0)) return;
        }
        if (index < 0 || !route[index + 1] || route.length <= 2) return;
        const fighters = garrisonPro.units(task.roomName).filter((c: any) => !c.spawning && garrisonPro.spec(c).taskName === "crossShardGarrison");
        const wave = Math.max(-Infinity, ...fighters.map((c: any) => garrisonPro.spec(c).wave ?? 0));
        const crew = garrisonBestSlots(fighters.filter((c: any) => (garrisonPro.spec(c).wave ?? 0) === wave), (c: any) => garrisonPro.spec(c));
        const full = crew.every(Boolean);
        if (!atLanding) {
            const threatened = garrisonHostiles(room).some((c: any) => garrisonArmed(c) && garrisonRange(c, creep) <= 5);
            if (threatened) task.scoutRetryAt = Game.time + 25;
            if (threatened || !full || crew.every((c: any) => c.room.name === task.roomName)) return garrisonTravel(creep, route[index - 1]);
            const { x, y } = creep.pos;
            if (x === 0 || x === 49 || y === 0 || y === 49) { // 保持视野，同时不踩回边界外面
                const inside = new RoomPosition(Math.max(1, Math.min(48, x)), Math.max(1, Math.min(48, y)), room.name);
                return creep.move(creep.pos.getDirectionTo(inside));
            }
        }
        // 四人都过完传送门之前留在落地侧；都过完了再把第一段无主路的视野带给战斗机。
        const next = route[index + 1];
        if (full && next !== task.roomName && crew.some((c: any) => c.room.name === room.name)) return garrisonTravel(creep, next);
        return undefined;
    },

    /** 战斗机行进：过门→整队→沿路线走→到门口再交给传送门。 */
    travel(creep: any, task: any, arrived: any): any {
        if (!arrived) {
            const cfg = garrisonPro.config(task.roomName);
            const fresh = garrisonFresh(cfg?.remote, GARRISON_PLAN_MAX_AGE);
            if (!cfg || cfg.active === false || cfg.wave !== task.wave || (fresh && !garrisonPreparing(cfg.remote))) {
                if (creep.room.name === task.homeRoom) { creep.memory.roomName = task.homeRoom; creep.popTask().addTask(UtilsTask.taskData("recycleCreep")); }
                return;
            }
            if (!fresh) return;
        }
        const key = task.roomName + ":" + task.wave + ":" + creep.room.name;
        const available = garrisonPro.units(task.roomName).filter((c: any) => {
            const s = garrisonPro.spec(c);
            return !c.spawning && s.taskName === "crossShardGarrison" && s.wave === task.wave
                && c.lastTask()?.taskName === "crossShardGarrison" && (arrived || garrisonBodyReady(c, s.slot));
        });
        const crew = garrisonBestSlots(available, (c: any) => garrisonPro.spec(c)).filter(Boolean);
        const s = task.roomExit;
        if (s) {
            if (creep.room.name === s.from) {
                if (!arrived || garrisonCanAdvance(s.to, task, true)) return garrisonTravel(creep, s.to, s.exit);
                return;
            }
            if (creep.room.name === s.to) {
                if (crew.length !== 4 || crew.some((c: any) => c.room.name !== s.to)) return garrisonMuster(creep, task, crew.filter((c: any) => c.room.name === s.to));
                for (const c of crew) delete garrisonPro.spec(c).roomExit;
            }
        }
        if (!arrived && task.portalReleased) return garrisonPro.startPortal(creep, task, "member");
        if (crew.length !== 4 || crew.some((c: any) => c.room.name !== creep.room.name)) {
            // 强化好的单位可以在 spawn 房或落地格旁边等，但不能自己走出这间房——除非同路线
            // 前面已经有人进了下一个房间，那落后的就走这一间（见 garrisonRejoinStep）。
            if (arrived || garrisonBodyReady(creep, task.slot)) {
                if (garrisonRejoinStep(creep, task, crew, arrived)) return;
                return garrisonMuster(creep, task, crew.filter((c: any) => c.room.name === creep.room.name));
            }
            return garrisonPro.startPortal(creep, task, "member");
        }
        const pivot = garrisonPivot(crew);
        if (!pivot) return garrisonMuster(creep, task, crew);
        const room = creep.room, seen = garrisonHostiles(room);
        if (seen.some(garrisonArmed)) return;
        const route = arrived ? task.landingRoute : task.originRoute;
        const index = route?.indexOf(room.name) ?? -1;
        if (index < 0) return;
        const next = route[index + 1];
        if (!next) {
            if (arrived) return;
            const p = task.portalPath[0];
            if (crew.every((c: any) => garrisonRange(c, p) <= 4)) {
                const cfg = garrisonPro.config(task.roomName);
                if (!garrisonFresh(cfg?.remote, GARRISON_PLAN_MAX_AGE) || !cfg.remote.open) return;
                if (w31Garrison(cfg) && cfg.portalCrew?.wave !== cfg.wave)
                    cfg.portalCrew = { wave: cfg.wave, names: crew.map((c: any) => c.name) };
                for (const c of crew) garrisonPro.spec(c).portalReleased = true;
                return garrisonPro.startPortal(creep, task, "member");
            }
            return garrisonNavigateSquare(crew, pivot, [{ pos: new RoomPosition(p.x, p.y, p.roomName), range: 3 }], key);
        }
        if (!garrisonCanAdvance(next, task, arrived)) return;
        const pinnedNext = GARRISON_W31_ORIGIN_ROUTE[GARRISON_W31_ORIGIN_ROUTE.indexOf(room.name) + 1];
        const pin = arrived && next === task.roomName ? garrisonPro.config(task.roomName)?.entryGate
            : !arrived && task.roomName === GARRISON_ROOM && next === pinnedNext ? GARRISON_W31_GATES[room.name] : undefined;
        const chosen = garrisonExitPlan(room, next, pivot, crew, pin) || [],
            near = chosen.find((x: any) => x.pos.isEqualTo(pivot));
        if (near) {
            const landing = { x: near.exit.x, y: near.exit.y };
            if (near.dir === LEFT) landing.x = 49; else if (near.dir === RIGHT) landing.x = 0;
            else if (near.dir === TOP) landing.y = 49; else landing.y = 0;
            const crossing = { from: room.name, to: next, exit: near.exit, landing };
            for (const c of crew) garrisonPro.spec(c).roomExit = crossing;
            return garrisonTravel(creep, next, near.exit);
        }
        return garrisonNavigateSquare(crew, pivot, chosen, key);
    },

    /** 本 tick 的战斗帧（方阵点位、集火目标、奶、撤退/转移决定），按房缓存。 */
    combatFrame(room: any): any {
        if (room._garrisonCombatFrame) return room._garrisonCombatFrame;
        const cfg = garrisonPro.config(room.name);
        if (!cfg || cfg.active === false || cfg.targetShard !== Game.shard.name) return;
        const all = garrisonPro.units(room.name).filter((c: any) => !c.spawning && c.room.name === room.name
            && garrisonPro.spec(c).taskName === "crossShardGarrison");
        if (!all.length) return;
        const waves: any = new Map<string, any>();
        for (const c of all) {
            const w = garrisonPro.spec(c).wave;
            if (!waves.has(w)) waves.set(w, []);
            waves.get(w).push(c);
        }
        const ready = [...waves.entries()].map(([wave, cs]: any[]) => {
            const slots = garrisonBestSlots(cs, (c: any) => garrisonPro.spec(c)), crew = slots.filter(Boolean);
            return { wave, slots, count: crew.length, formed: !!garrisonPivot(crew) };
        });
        ready.sort((a: any, b: any) => b.count - a.count || Number(b.formed) - Number(a.formed) || (b.wave || 0) - (a.wave || 0));
        const slots = ready[0].slots;
        const crew = slots.filter(Boolean);
        const innerPosts = garrisonPositions(room, cfg, slots.length);
        const entryPosts = !w31Garrison(cfg) && cfg.entryAnchor
            ? garrisonPositions(room, { anchor: cfg.entryAnchor, entry: garrisonEntryTile(cfg.entryGate), towerRange: 19 }, slots.length) : [];
        const fallbackPosts = cfg.entryFallback
            ? garrisonPositions(room, { anchor: cfg.entryFallback, towerRange: 16 }, slots.length) : innerPosts;
        const armed = room.controller?.safeMode ? [] : garrisonHostiles(room);
        const incoming: any = new Map<string, any>(crew.map((c: any): [string, any] => [c.name, garrisonDamageAfterTough(c, garrisonIncoming(c, armed))]));
        const projected: any = new Map<string, any>(crew.map((c: any): [string, any] => [c.name, c.hitsMax - c.hits + incoming.get(c.name)]));
        const heal: any = new Map<string, any>();
        // 集中治疗：先选本 tick 最危险的伤员，所有能覆盖它的 healer 都奶同一只；覆盖不到的
        // healer 再退而求其次。原来每只 healer 各自选最危险，两个伤员就被拆成两路。
        const primaryPatient = crew.filter((c: any) => projected.get(c.name) > 0)
            .sort((a: any, b: any) => (projected.get(b.name) - b.hits * 0.15) - (projected.get(a.name) - a.hits * 0.15)
                || a.name.localeCompare(b.name))[0];
        for (const c of crew) {
            if (c.getActiveBodyparts(HEAL) <= 0) continue;
            const patients = crew.filter((e: any) => garrisonRange(c, e) <= 3 && projected.get(e.name) > 0)
                .sort((a: any, b: any) => (projected.get(b.name) - b.hits * 0.15) - (projected.get(a.name) - a.hits * 0.15) || a.name.localeCompare(b.name));
            const patient = primaryPatient && garrisonRange(c, primaryPatient) <= 3 ? primaryPatient : patients[0];
            if (!patient) continue;
            const direct = garrisonRange(c, patient) <= 1;
            heal.set(c.name, { patient, direct });
            projected.set(patient.name, projected.get(patient.name) - garrisonPower(c, HEAL, direct ? "heal" : "rangedHeal", direct ? 12 : 4));
        }
        let focus: any, focusNet = 0, best = -Infinity;
        for (const e of armed) {
            const shooters = crew.filter((c: any) => garrisonRange(c, e) <= 3 && c.getActiveBodyparts(RANGED_ATTACK) > 0
                && w31Interior(room, c.pos) && heal.get(c.name)?.direct !== false);
            if (!shooters.length) continue; // 绝不追防区外的敌人
            const damage = shooters.reduce((n: any, c: any) => n + garrisonPower(c, RANGED_ATTACK, "rangedAttack", 10), 0)
                + (room.tower || []).filter((t: any) => !t._used && (t.store[RESOURCE_ENERGY] || 0) >= 10)
                    .reduce((n: any, t: any) => n + (t.getDamageTo?.(e) || 0), 0);
            const repair = armed.reduce((n: any, h: any) => {
                const d = garrisonRange(h, e);
                return n + (d <= 3 ? garrisonPower(h, HEAL, d <= 1 ? "heal" : "rangedHeal", d <= 1 ? 12 : 4) : 0);
            }, 0);
            const net = garrisonDamageAfterTough(e, damage) - repair;
            const value = (net >= e.hits ? 10000 : 0) + net + garrisonPower(e, HEAL, "heal", 12) * 0.3 - e.hits * 0.08;
            if (value > best || (value === best && String(e.id || e.name) < String(focus?.id || focus?.name))) {
                best = value; focus = e; focusNet = net;
            }
        }
        const pivot = garrisonPivot(crew), formed = !!pivot;
        const danger = armed.length && crew.some((c: any) => c.hits < c.hitsMax * 0.7 || (projected.get(c.name) || 0) > c.hits * 0.22);
        if (danger && entryPosts.every(Boolean) && entryPosts.length === 4) garrisonFallBackUntil[room.name] = Game.time + 35;
        const fallBack = (garrisonFallBackUntil[room.name] || 0) > Game.time;
        const hasEntry = entryPosts.length === 4 && entryPosts.every(Boolean)
            && (room.tower || []).some((t: any) => (t.store?.[RESOURCE_ENERGY] || 0) >= 10);
        const posts = hasEntry ? (fallBack && fallbackPosts.every(Boolean) && fallbackPosts.length === 4 ? fallbackPosts : entryPosts) : innerPosts;
        // 进/退距离超过一次战术机动时，把整方阵交给预置点位；四人绝不散开去追。和平时期
        // 一律允许走过去：garrisonManeuver 只在点位 6 格内选格，没有 entryAnchor 的方阵
        // 过界后离点位 18 格就再也走不到（2026-11-29 实测 W31N51 (46,17) vs (41,35)）。
        const transfer = formed && posts[0] && garrisonRange(pivot, posts[0]) > 2
            && (fallBack || !armed.length || hasEntry || crew.some((c: any) => !w31Interior(room, c.pos)));
        const direction = formed && !transfer && garrisonManeuver(room, crew, posts, armed, focus, projected, hasEntry ? 19 : 8);
        return room._garrisonCombatFrame = {
            slots, posts, focus, focusNet, heal, formed, direction, armed, wave: ready[0].wave,
            transfer: transfer ? { pivot, post: posts[0] } : null,
        };
    },

    /** 塔要集火的那只（本 tick 战斗帧的目标）。 */
    towerFocus(room: any): any { return garrisonPro.combatFrame(room)?.focus; },

    /** 塔打的这只还能不能打死（净伤害为正）。 */
    towerFocusIsBreakable(room: any, target: any): any {
        const f = garrisonPro.combatFrame(room);
        return !!f && f.focus === target && f.focusNet > 0;
    },

    /** 塔是否需要紧急补能量（有武装敌情且没开 Safe Mode）。 */
    towerSupplyUrgent(room: any): any {
        const cfg = garrisonPro.config(room.name);
        return !!(cfg && cfg.active !== false && cfg.targetShard === Game.shard.name && !room.controller?.safeMode
            && garrisonHostiles(room).some(garrisonArmed));
    },

    /** 战斗机主循环：过门/行进/整队，到位后治疗+集火+整队移动。 */
    defend(creep: any, task: any): any {
        if (Game.shard.name === task.originShard && task.portalPath) return garrisonPro.travel(creep, task, false);
        if (task.targetShard && Game.shard.name !== task.targetShard) return;
        if (creep.room.name !== task.roomName) {
            if (creep.hits < creep.hitsMax) creep.heal(creep);
            if (task.landingRoute) return garrisonPro.travel(creep, task, true);
            // 老配置没有新路线也保持兼容，但意外的新落点不追。
            if (!task.landingRoute) creep.moveTo(new RoomPosition(25, 25, task.roomName));
            return;
        }
        const f = garrisonPro.combatFrame(creep.room);
        if (!f) return;
        const i = task.slot, other = f.slots[i], post = f.posts[i];
        if (other !== creep) {
            if ((task.wave || 0) > (f.wave || 0)) {
                // 新一波刚到时旧方阵还占着位：先在锚点集合，再整体接位。
                const batch = garrisonPro.units(task.roomName).filter((c: any) => c.room.name === creep.room.name
                    && garrisonPro.spec(c).wave === task.wave);
                return garrisonMuster(creep, task, batch, garrisonPro.config(task.roomName)?.anchor || GARRISON_DEFAULT_ANCHOR);
            }
            if (!f.armed.length && other && f.slots.every(Boolean)) {
                creep.popTask().addTask(UtilsTask.taskData("recycleCreep"));
            } else if (creep.hits < creep.hitsMax) creep.heal(creep);
            return;
        }
        const heal = f.heal.get(creep.name);
        if (heal) creep[heal.direct ? "heal" : "rangedHeal"](heal.patient);
        // heal/rangedHeal 与 rangedAttack 走不同 pipeline，可以同一 tick 执行。贴身用
        // rangedMassAttack（10/part，单点同伤但命中全部敌人）；2~3 格用 rangedAttack 集火
        // f.focus，塔也通过 towerFocus 打同一只。
        if (f.focus && w31Interior(creep.room, creep.pos) && heal?.direct !== false && creep.getActiveBodyparts(RANGED_ATTACK) > 0) {
            const range = garrisonRange(creep, f.focus);
            if (range <= 1) creep.rangedMassAttack();
            else if (range <= 3) creep.rangedAttack(f.focus);
        }
        if (f.transfer) garrisonNavigateSquare(f.slots, f.transfer.pivot, [{ pos: f.transfer.post, range: 0 }], task.roomName + ":post-transfer");
        else if (f.formed) garrisonMoveSquare(f.slots, f.direction, task.roomName + ":combat");
        else if (post && garrisonRange(creep, post) > 0) {
            // 这里单只移动只是为了把破掉的方阵重新拼起来；战斗推进/后撤统一由 WarTeamCore 下发。
            garrisonStepToPost(creep, post);
        }
        return undefined;
    },

    /** 驻防跑批：每 10 tick 一次，按片体检或孵化，并清过期缓存。 */
    exec(): any {
        if (Game.time % GARRISON_EXEC_INTERVAL !== 0) return;
        if (Game.time % 200 === 0) for (const cache of [garrisonTravelPaths, garrisonMusterCache, garrisonPostCache])
            for (const [k, v] of Object.entries(cache) as any[]) if (Game.time - v.tick > 600) delete cache[k];
        for (const cfg of Object.values(Memory[GARRISON_MEMORY_KEY] || {}) as any[]) {
            if (!cfg || !cfg.roomName) continue;
            if (cfg.active === false) {
                if (!w31Garrison(cfg) || Game.shard.name !== cfg.targetShard || !Number.isInteger(cfg.armAfterSafeMode)
                    || Game.time < cfg.armAfterSafeMode) continue;
                const room: any = Game.rooms[cfg.roomName];
                if (!room?.controller?.my || room.controller.safeMode) continue;
                cfg.active = true;
                cfg.armedFor = cfg.armAfterSafeMode;
                delete cfg.armAfterSafeMode;
                delete cfg.audit;
            }
            if (Game.shard.name === cfg.targetShard) garrisonPro.audit(cfg);
            if (Game.shard.name === cfg.originShard) garrisonPro.ensure(cfg);
        }
        return undefined;
    },
};

/** 登记驻防任务：把房名与 slot 写进 creep memory，方便外部统计。 */
(Creep.prototype as any).registerCrossShardGarrison = function (this: any): void {
    const t = (this.memory.tasks || [])[0];
    if (t?.taskName === "crossShardGarrison" || t?.taskName === "crossShardGarrisonScout") {
        this.memory.garrisonRoom = t.garrisonRoom || t.roomName;
        this.memory.garrisonSlot = t.slot;
    }
};
/** 驻防战斗任务入口（Creep.prototype.crossShardGarrison）。 */
(Creep.prototype as any).crossShardGarrison = function (this: any): void { garrisonPro.defend(this, this.lastTask()); };
/** 驻防侦察任务入口（Creep.prototype.crossShardGarrisonScout）。 */
(Creep.prototype as any).crossShardGarrisonScout = function (this: any): void { garrisonPro.scout(this, this.lastTask()); };

// 跨片的两个 missionFunc 入口：另一片发来的态势/落地通报都落到同一个接收器上。
global.missionFunc = global.missionFunc || {};
global.missionFunc.crossShardGarrisonPlan = (d: any): any => garrisonPro.receivePlan(d);
global.missionFunc.crossShardGarrisonLanding = (d: any): any => garrisonPro.receivePlan(d, true);
global.CrossShardGarrison = garrisonPro;

export { pro as teamRaL1, garrisonPro as crossShardGarrison };
