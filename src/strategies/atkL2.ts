/**
 * 两人小队策略（原 modules/strategy_atkL2.js，global.StrategyAtkl2）。
 *
 * 一攻一奶两人小队：奶妈 `heal2` 贴身跟攻手，攻手 `attack2` 清场/拆建筑，旗名为 `l2_*`。
 * 体型与强化都是 RCL8 定值（攻 40A+10M、奶 40H+10M，强化资源 30*40 + 30*10），
 * `execSpawn` 按 10 tick 节流补员，两只都阵亡后删旗收队。
 */

/** 把攻手名字写进旗标记忆，供奶妈 heal2 跟随。 */
(Creep.prototype as any).registerAtk2 = function (this: any): void {
    const flag = Game.flags[this.headTask().id];
    if (flag && flag.memory) flag.memory.attackerName = this.name;
};

/** 把奶妈名字写进旗标记忆，供攻手 attack2 的走位判断。 */
(Creep.prototype as any).registerHeal2 = function (this: any): void {
    const flag = Game.flags[this.headTask().id];
    if (flag && flag.memory) flag.memory.healerName = this.name;
};

/**
 * 奶妈主循环：攻手缺位时先自奶、再找 100 血以上的伤员；攻手在场则贴上去奶。
 * 一个 tick 只有一个 heal 意图生效（后调用的覆盖先调用的），
 * 所以按 奶攻手 → 自奶 → 奶其他伤员 的顺序单次调用。
 */
(Creep.prototype as any).heal2 = function (this: any): void {
    const flag = Game.flags[this.headTask().id];
    const attacker = flag && Game.creeps[flag.memory.attackerName];
    if (!attacker || attacker.spawning) {
        if (this.hitsMax - this.hits > 0) {
            this.heal(this);
        } else {
            const needHeal = this.pos.findClosestByPath(FIND_MY_CREEPS, {
                filter(creep: any) {
                    return creep.hitsMax - creep.hits > 100;
                }
            });
            if (needHeal && this.heal(needHeal) === ERR_NOT_IN_RANGE) {
                this.moveTo(needHeal);
            }
        }
    } else {
        if (attacker) this.$moveTo(attacker.pos);
        let healed = false;
        if (attacker && attacker.hits < attacker.hitsMax) {
            if (this.heal(attacker) === ERR_NOT_IN_RANGE) {
                this.moveTo(attacker);
            }
            healed = true;
        }
        if (!healed && this.hitsMax - this.hits > 0) {
            this.heal(this);
            healed = true;
        }
        if (!healed) {
            const needHeal = this.pos.findClosestByPath(FIND_MY_CREEPS, {
                filter(creep: any) {
                    return creep.hitsMax - creep.hits > 100;
                }
            });
            if (needHeal && this.heal(needHeal) === ERR_NOT_IN_RANGE) {
                this.moveTo(needHeal);
            }
        }
    }
    this.memory.dontPullMe = false;
};

/**
 * 攻手主循环：跨房时先到 25,25 落脚等奶妈跟上，同房则交给内部 `atk` 清场。
 * 目标优先级：手动 atkl2Target > 3 tick 目标缓存 > 房内敌爬（2..48）> 入侵核心 > 敌对/中立建筑。
 * 血量低于上限 4400 时往最近出口撤。
 */
(Creep.prototype as any).attack2 = function (this: any): void {
    const flag = Game.flags[this.headTask().id];
    const inner = (pos: any): boolean => pos.x >= 2 && pos.x <= 48 && pos.y >= 2 && pos.y <= 48;
    const healer = flag && Game.creeps[flag.memory.healerName];
    const walkAble = !this.fatigue && (!healer || (!healer.fatigue && this.pos.isCrossRoomNearTo(healer)));
    this.atk = function (this: any): void {
        const forcedTarget = Game.getObjectById(global.atkl2Target) as any;
        let cachedTarget =
            this.memory.atkL2TargetUntil >= Game.time ? (Game.getObjectById(this.memory.atkL2TargetId) as any) : undefined;
        if (cachedTarget && cachedTarget.pos.roomName !== this.room.name) cachedTarget = undefined;
        let em = forcedTarget || cachedTarget;
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_CREEPS, { filter: (e: any) => inner(e.pos) });
        if (!em) {
            em = this.room
                .find(FIND_HOSTILE_STRUCTURES)
                .filter((e: any) => e.structureType === STRUCTURE_INVADER_CORE)
                .head();
        }
        // 非己方房间才拆建筑：先跳过 controller/rampart/wall/powerBank/spawn，再退一步只跳过 key 结构。
        if (!this.room.my) {
            if (!em) {
                em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, {
                    filter: (e: any) =>
                        !e.my &&
                        e.structureType !== STRUCTURE_CONTROLLER &&
                        e.structureType !== STRUCTURE_RAMPART &&
                        e.structureType !== STRUCTURE_WALL &&
                        e.structureType !== STRUCTURE_POWER_BANK &&
                        e.structureType !== STRUCTURE_SPAWN
                });
            }
            if (!em) {
                em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, {
                    filter: (e: any) =>
                        !e.my &&
                        e.structureType !== STRUCTURE_CONTROLLER &&
                        e.structureType !== STRUCTURE_WALL &&
                        e.structureType !== STRUCTURE_POWER_BANK &&
                        e.structureType !== STRUCTURE_SPAWN
                });
            }
            if (!em) {
                em = this.pos.findClosestByPath(FIND_STRUCTURES, {
                    filter: (e: any) =>
                        !e.my &&
                        e.structureType !== STRUCTURE_CONTROLLER &&
                        e.structureType !== STRUCTURE_POWER_BANK &&
                        e.structureType !== STRUCTURE_SPAWN
                });
            }
        }
        // 自动选到的目标缓 3 tick，避免每 tick 重新 findClosestByPath；手动目标和缓存不重新写入。
        if (em && !forcedTarget && !cachedTarget) {
            this.memory.atkL2TargetId = em.id;
            this.memory.atkL2TargetUntil = Game.time + 3;
        } else if (!em) {
            delete this.memory.atkL2TargetId;
            delete this.memory.atkL2TargetUntil;
        }
        if (em) {
            this.attack(em);
            if (walkAble) this.$moveTo(em);
        } else if (!em && !this.pos.isEqualTo(tarPos)) {
            if (walkAble || !inner(this.pos)) this.$moveTo(tarPos);
        }
        if (this.hits + 4400 < this.hitsMax) {
            const exit = this.pos.findClosestByPath(FIND_EXIT);
            if (exit && walkAble) this.$moveTo(exit);
        }
        if (!em) {
            const con = this.pos.findClosestByPath(FIND_HOSTILE_CONSTRUCTION_SITES);
            if (con) this.moveTo(con);
        }
    };
    if (!flag) return;
    const tarPos = flag.pos;
    if (this.room.name !== flag.pos.roomName) {
        // 跨房时的内圈判定换成 3..46（留出边界格，避免被弹回）。
        const inner = (pos: any): boolean => pos.x > 2 && pos.x < 47 && pos.y > 2 && pos.y < 47;
        if (healer && (this.hits !== this.hitsMax || healer.hits !== healer.hitsMax) && !inner(this.pos)) {
            if (walkAble || inner(this.pos)) this.$moveTo(new RoomPosition(25, 25, this.room.name));
        } else if (this.hits === this.hitsMax && healer && healer.hits === healer.hitsMax) {
            if (healer && !healer.spawning && walkAble) this.$moveTo(tarPos);
        } else {
            this.atk();
        }
    } else {
        this.atk();
    }
    if (walkAble) this.memory.dontPullMe = true;
    else this.memory.dontPullMe = false;
};

// 手动指定集火目标（其它模块写入，跨模块共享；模块加载时重置）。
global.atkl2Target = undefined;

const pro: any = {
    /** RCL6 攻手体型：8 TOUGH + 14 ATTACK + 22 MOVE。 */
    attackBody_l6: ManagerCreeps.calcBodyPart({ [TOUGH]: 8, [ATTACK]: 14, [MOVE]: 22 }),
    /** RCL6 奶妈体型：3 TOUGH + 10 MOVE + 7 HEAL。 */
    healBody_l6: ManagerCreeps.calcBodyPart({ [TOUGH]: 3, [MOVE]: 10, [HEAL]: 7 }),
    /** RCL8 攻手体型：25 MOVE + 25 ATTACK。 */
    attackBody_l8: ManagerCreeps.calcBodyPart({ [MOVE]: 25, [ATTACK]: 25 }),
    /** RCL8 奶妈体型：25 MOVE + 25 HEAL。 */
    healBody_l8: ManagerCreeps.calcBodyPart({ [MOVE]: 25, [HEAL]: 25 }),

    /** 强化攻手体型：40 ATTACK + 10 MOVE（当前实际使用）。 */
    attackBody_boost: ManagerCreeps.calcBodyPart({ [ATTACK]: 40, [MOVE]: 10 }),
    /** 强化攻手资源：30*40 attack + 30*10 fatigue。 */
    attackBoostRes: { [BOOST_RES.attack[2]]: 30 * 40, [BOOST_RES.fatigue[2]]: 30 * 10 },
    /** 强化奶妈体型：40 HEAL + 10 MOVE（当前实际使用）。 */
    healBody_boost: ManagerCreeps.calcBodyPart({ [HEAL]: 40, [MOVE]: 10 }),
    /** 强化奶妈资源：30*40 heal + 30*10 fatigue。 */
    healBoostRes: { [BOOST_RES.heal[2]]: 30 * 40, [BOOST_RES.fatigue[2]]: 30 * 10 },

    /** 攻手体型（spawnRoom 参数保留，统一走强化版）。 */
    getAttackBody(_spawnRoom: any): any {
        return pro.attackBody_boost;
    },
    /** 奶妈体型（spawnRoom 参数保留，统一走强化版）。 */
    getHealBody(_spawnRoom: any): any {
        return pro.healBody_boost;
    },
    /**
     * 补员：先清掉已阵亡的名字（孵化中也算存活），10 tick 内只派一次，缺谁补谁。
     * 旧版生成条件写成 `spawnRoom.length<=8`（Room 无 length，W33N53.length 实测 undefined）恒为 false，
     * l2 一次兵都没出过；现在直接出兵，派出后立即占位、避免 150 tick 孵化期内重复排队。
     */
    execSpawn(flag: any): void {
        const aliveOrSpawning = (n: string): boolean => {
            if (Game.creeps[n]) return true;
            for (const sn in Game.spawns) {
                const s = Game.spawns[sn];
                if (s.spawning && s.spawning.name === n) return true;
            }
            return false;
        };
        if (flag.memory.attackerName && !aliveOrSpawning(flag.memory.attackerName)) delete flag.memory.attackerName;
        if (flag.memory.healerName && !aliveOrSpawning(flag.memory.healerName)) delete flag.memory.healerName;
        if ((flag.memory.lastSpawnTime || 0) + 10 > Game.time) return;
        const wasFull = !!flag.memory.wasFull;
        if (wasFull && !flag.memory.attackerName && !flag.memory.healerName) {
            // 两只都阵亡：本小队结束
            flag.remove();
            return;
        }
        const lev = 8;
        const spawnRoom = StationHive.getClosestSpawnRoom(flag.pos.roomName, lev);
        if (!spawnRoom) {
            log("no active able room");
            return;
        }
        let spawned = false;
        if (!flag.memory.healerName) {
            // 生一个治疗（boost 版）
            const task = [
                UtilsTask.taskFlag(flag, "heal2", "registerHeal2"),
                StationLab.generatorBoostResTask(pro.healBoostRes).head()
            ];
            const name = StationHive.trySpawn(spawnRoom, "global", pro.getHealBody(spawnRoom), "heal2", task);
            if (name) flag.memory.healerName = name; // 占位（孵化中也算已存在）
            spawned = !!name || spawned;
        }
        if (!flag.memory.attackerName) {
            // 生一个近战（boost 版）
            const task = [
                UtilsTask.taskFlag(flag, "attack2", "registerAtk2"),
                StationLab.generatorBoostResTask(pro.attackBoostRes).head()
            ];
            const name = StationHive.trySpawn(spawnRoom, "global", pro.getAttackBody(spawnRoom), "atk2", task);
            if (name) flag.memory.attackerName = name;
            spawned = !!name || spawned;
        }
        if (spawned) {
            flag.memory.lastSpawnTime = Game.time;
            flag.memory.wasFull = true;
        }
    },
    /** 遍历 `l2` 前缀旗标，逐旗补员。 */
    exec(): void {
        ManagerFlags.getFlagsByPrefix("l2").forEach((flag: any) => {
            pro.execSpawn(flag);
        });
    }
};

global.StrategyAtkl2 = pro;

export { pro as atkL2 };
