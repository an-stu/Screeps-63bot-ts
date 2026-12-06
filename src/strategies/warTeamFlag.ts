/**
 * 纯旗标驱动的战斗系统（原 modules/war_teamFlag.js，global.WarTeamFlag）。
 *
 * 用固定旗标 r1/r4/a2/a4/w2 触发预设编队：每 1~300 tick 在旗位置生成一对旗标
 * 两旗配套：spawnTeam_ 前缀是孵化请求，f2team_ 与 f4team_ 是编队跟随旗；
 * 之后由 SpawnTeam 按 Memory.flags[name].spawnList 逐只孵化。
 * 编队旗通过 ManageTeam 统计伤害/选目标，超时（FLAG_TTL）自动删除。
 */

/** 编队旗标存活时长（tick），超时即删除。 */
const FLAG_TTL = 1500 * 2;
global.FLAG_TTL = FLAG_TTL;

/** 触发预设编队的固定旗标名。 */
const TRIGGER_FLAGS = {
    rangeKeeper4: "r4",   // 4 人远程强化队
    rangeKeeper1: "r1",   // 单只远程强化
    attackKeeper4: "a4",  // 4 人混编（攻击/奶/工兵）
    attackKeeper2: "a2",  // 2 人混编
    attackKeeper2b: "w2", // 2 人工兵+奶
};

/** 预设体型与孵化请求构造。 */
const spawnPro: any = {
    getAttack(): any[] {
        return ManagerCreeps.calcBodyPart({ [ATTACK]: 25, [MOVE]: 24 })
            .concat(ManagerCreeps.calcBodyPart({ [MOVE]: 1 }));
    },
    getRangeAttack(): any[] {
        return ManagerCreeps.calcBodyPart({ [RANGED_ATTACK]: 20, [MOVE]: 24, [HEAL]: 5 })
            .concat(ManagerCreeps.calcBodyPart({ [MOVE]: 1 }));
    },
    getHeal(): any[] {
        return ManagerCreeps.calcBodyPart({ [RANGED_ATTACK]: 5, [MOVE]: 24, [HEAL]: 20 })
            .concat(ManagerCreeps.calcBodyPart({ [MOVE]: 1 }));
    },
    getBoostBalanceRangeAttack(): any[] {
        return ManagerCreeps.calcBodyPart({ [RANGED_ATTACK]: 5 })
            .concat(ManagerCreeps.calcBodyPart({ [TOUGH]: 10, [RANGED_ATTACK]: 10, [MOVE]: 9, [HEAL]: 15 }))
            .concat(ManagerCreeps.calcBodyPart({ [MOVE]: 1 }));
    },
    getBoostSingleRangeAttack(): any[] {
        return ManagerCreeps.calcBodyPart({ [TOUGH]: 11, [RANGED_ATTACK]: 6, [MOVE]: 10, [HEAL]: 23 });
    },
    getBoostAttack(): any[] {
        return ManagerCreeps.calcBodyPart({ [ATTACK]: 5, [TOUGH]: 4 })
            .concat(ManagerCreeps.calcBodyPart({ [ATTACK]: 25, [TOUGH]: 6, [MOVE]: 10 }));
    },
    getBoostWork(): any[] {
        return ManagerCreeps.calcBodyPart({ [WORK]: 5, [TOUGH]: 6 })
            .concat(ManagerCreeps.calcBodyPart({ [WORK]: 29, [MOVE]: 10 }));
    },
    getBoostRangeAttack(): any[] {
        return ManagerCreeps.calcBodyPart({ [RANGED_ATTACK]: 6, [TOUGH]: 6 })
            .concat(ManagerCreeps.calcBodyPart({ [RANGED_ATTACK]: 28, [MOVE]: 5, [HEAL]: 5 }))
            .concat(ManagerCreeps.calcBodyPart({ [MOVE]: 5 }));
    },
    getBoostHeal(): any[] {
        return ManagerCreeps.calcBodyPart({ [HEAL]: 5, [TOUGH]: 6, [MOVE]: 5 })
            .concat(ManagerCreeps.calcBodyPart({ [HEAL]: 29, [MOVE]: 5 }));
    },

    /** 单只孵化请求：doNothing 起手 + 可选 2 级战斗强化。 */
    getCreepSpawn(flagName: string, body: any[], boost = false): any {
        const out: any = {
            body,
            tasks: [UtilsTask.taskData("doNothing", "registerFlag1t", { id: flagName })],
        };
        if (boost) out.tasks.push(StationLab.generatorBoostFightBodyTask(body, 2).head());
        return out;
    },

    /** 在旗位置新建一对旗标并写入孵化请求（preset 内容由调用方给）。 */
    _createPresetSquad(baseFlag: any, prefix: string, spawnList: any[]): void {
        const name = "spawnTeam_" + baseFlag.room.name + "_" + Game.time;
        const name2 = prefix + "_" + Game.time + "_" + Math.random();
        baseFlag.pos.createFlag(name);
        baseFlag.pos.createFlag(name2);
        if (Game.flags[name2]) Game.flags[name2].setPosition(baseFlag.pos);
        Memory.flags[name] = { createdAt: Game.time, spawnList };
    },

    rangeAttackKeeper(): void {
        const r4 = Game.flags[TRIGGER_FLAGS.rangeKeeper4];
        // r4.room 需要有视野：旗在失明房间里 r4.room 为 undefined，
        // 下面 r4.room.name 裸取每 300 tick 抛一次 TypeError
        if (r4 && r4.room && Game.flags.targetRoom) {
            // r4 is intentionally persistent. Do not enqueue another squad
            // while its prior spawn request is still waiting.
            if (Game.time % 300 == 0 && !pro.hasPendingSpawnTeam(r4.room.name)) {
                spawnPro._createPresetSquad(r4, "f4team", [
                    spawnPro.getCreepSpawn("f4team_" + Game.time, spawnPro.getBoostBalanceRangeAttack(), true),
                ]);
                // 上面占位后按真实旗名重建 4 只
                Memory.flags["spawnTeam_" + r4.room.name + "_" + Game.time].spawnList = [];
                const name2 = Object.keys(Game.flags).find((n: string) => n.indexOf("f4team_" + Game.time) == 0);
                const list = [1, 2, 3, 4].map(() => spawnPro.getCreepSpawn(name2 as string, spawnPro.getBoostBalanceRangeAttack(), true));
                Memory.flags["spawnTeam_" + r4.room.name + "_" + Game.time].spawnList = list;
            }
        }
    },

    rangeAttackKeeper1(): void {
        const r1 = Game.flags[TRIGGER_FLAGS.rangeKeeper1];
        if (r1 && Game.flags.targetRoom) {
            const name = "spawnTeam_" + (r1.room as any).name + "_" + Game.time;
            const name2 = "f2team_" + Game.time + "_" + Math.random();
            r1.pos.createFlag(name);
            r1.pos.createFlag(name2);
            if (Game.flags[name2]) Game.flags[name2].setPosition(r1.pos);
            Memory.flags[name] = {
                createdAt: Game.time,
                spawnList: [spawnPro.getCreepSpawn(name2, spawnPro.getBoostSingleRangeAttack(), true)],
            };
            r1.remove();
        }
    },

    attackKeeper(): void {
        const a4 = Game.flags[TRIGGER_FLAGS.attackKeeper4];
        if (a4 && Game.flags.targetRoom) {
            if (Game.time % 3 == 0) {
                const name = "spawnTeam_" + (a4.room as any).name + "_" + Game.time;
                const name2 = "f4team_" + Game.time + "_" + Math.random();
                a4.pos.createFlag(name);
                a4.pos.createFlag(name2);
                if (Game.flags[name2]) Game.flags[name2].setPosition(a4.pos);
                Memory.flags[name] = {
                    createdAt: Game.time,
                    spawnList: [
                        spawnPro.getCreepSpawn(name2, spawnPro.getBoostAttack(), true),
                        spawnPro.getCreepSpawn(name2, spawnPro.getBoostHeal(), true),
                        spawnPro.getCreepSpawn(name2, spawnPro.getBoostWork(), true),
                        spawnPro.getCreepSpawn(name2, spawnPro.getBoostHeal(), true),
                    ],
                };
                a4.remove();
            }
        }
    },

    attackKeeper2(): void {
        const a2 = Game.flags[TRIGGER_FLAGS.attackKeeper2];
        if (a2 && Game.flags.targetRoom) {
            const name = "spawnTeam_" + (a2.room as any).name + "_" + Game.time;
            const name2 = "f2team_" + Game.time + "_" + Math.random();
            a2.pos.createFlag(name);
            a2.pos.createFlag(name2);
            if (Game.flags[name2]) Game.flags[name2].setPosition(a2.pos);
            Memory.flags[name] = {
                createdAt: Game.time,
                spawnList: [
                    spawnPro.getCreepSpawn(name2, spawnPro.getBoostAttack(), true),
                    spawnPro.getCreepSpawn(name2, spawnPro.getBoostHeal(), true),
                ],
            };
            a2.remove();
        }
    },

    attackKeeper3(): void {
        const w2 = Game.flags[TRIGGER_FLAGS.attackKeeper2b];
        if (w2 && Game.flags.targetRoom) {
            if (Game.time % 3 == 0) {
                const name = "spawnTeam_" + (w2.room as any).name + "_" + Game.time;
                const name2 = "f2team_" + Game.time + "_" + Math.random();
                w2.pos.createFlag(name);
                w2.pos.createFlag(name2);
                if (Game.flags[name2]) Game.flags[name2].setPosition(w2.pos);
                Memory.flags[name] = {
                    createdAt: Game.time,
                    spawnList: [
                        spawnPro.getCreepSpawn(name2, spawnPro.getBoostWork(), true),
                        spawnPro.getCreepSpawn(name2, spawnPro.getBoostHeal(), true),
                    ],
                };
                w2.remove();
            }
        }
    },

    exec(targets: any[]): void {
        spawnPro.attackKeeper();
        spawnPro.attackKeeper2();
        spawnPro.attackKeeper3();
        spawnPro.rangeAttackKeeper();
        spawnPro.rangeAttackKeeper1();

        ManagerFlags.getFlagsByPrefix("f4team").forEach((flag: any) => {
            if (targets.length) flag._targets_select = targets;
            if (flag.room && flag.room.my && ManageTeam.checkSquare(flag) && Game.flags.targetRoom) {
                flag.setPosition(Game.flags.targetRoom.pos);
            }
            ManageTeam.execCalTarget(flag);
            if (flag.memory.creeps) {
                // 满编且全部阵亡 → 删旗
                if (flag.memory.creeps.length == 4 && !flag.memory.creeps.find((id: string) => Game.getObjectById(id))) {
                    flag.remove();
                }
            }
        });

        ManagerFlags.getFlagsByPrefix("f2team").forEach((flag: any) => {
            if (targets.length) flag._targets_select = targets;
            if (flag.room && flag.room.my && ManageTeam.checkSquare(flag) && Game.flags.targetRoom) {
                flag.setPosition(Game.flags.targetRoom.pos);
            }
            ManageTeam.execCalTarget(flag);
            if (flag.memory.creeps) {
                if (flag.memory.creeps.length == 2 && !flag.memory.creeps.find((id: string) => Game.getObjectById(id))) {
                    flag.remove();
                }
            }
        });
    },
};

const pro: any = {
    /** 该房是否还有未消费完的孵化请求（避免重复排同一队）。 */
    hasPendingSpawnTeam(roomName: string): boolean {
        return ManagerFlags.getFlagsByPrefix("spawnTeam").some((flag: any) =>
            flag.pos.roomName == roomName
            && Array.isArray(flag.memory && flag.memory.spawnList)
            && flag.memory.spawnList.length > 0);
    },

    /**
     * 构造单只孵化单元。
     * @param backTasks 孵化后追加的任务
     * @param boost false 表示不强化；0/1/2 为强化等级
     */
    getCreepSpawnUnit(flagName: string, body: any[], backTasks: any[] = [], boost: any = false): any {
        const out: any = {
            body,
            tasks: [UtilsTask.taskData("doNothing", "registerFlag1t", { id: flagName })].concat(backTasks),
        };
        if (boost !== false) out.tasks.push(StationLab.generatorBoostFightBodyTask(body, boost).head());
        return out;
    },

    /**
     * 在我方房间随机位置新建 `spawnTeam_*` 旗并写入孵化请求。
     * @param memory {spawnList:[SpawnUnit], roomName:String}
     */
    createSpawnFlag(memory: any): boolean {
        const targetRoomName = memory.roomName;
        const room = Game.rooms[targetRoomName];
        if (!room || !room.my) {
            Logger.log("WarFlag", targetRoomName + " is not your room");
            return false;
        }
        const name = "spawnTeam_" + targetRoomName + "_" + randomId();
        room.randomPosition().createFlag(name);
        memory.createdAt = Game.time;
        Memory.flags[name] = memory;
        return true;
    },

    exec(): void {
        ManagerFlags.getFlagsByPrefix("spawnTeam").forEach((flag: any) => {
            SpawnTeam.exec(flag);
        });

        const targets: any[] = [];
        ManagerFlags.getFlagsByPrefix("target").forEach((flag: any) => {
            if (flag.room) targets.push(...flag.pos.lookFor(LOOK_STRUCTURES));
        });

        spawnPro.exec(targets);

        // team_{小队人数}_{id}
        ManagerFlags.getFlagsByPrefix("team").forEach((flag: any) => {
            let targetss: any[] = (flag.room) ? flag.pos.lookFor(LOOK_STRUCTURES) : [];
            if (flag._creeps && flag._creeps.head()) {
                if (!targetss.length) {
                    targetss = targets.filter((e: any) => e.room.name == flag._creeps.head().room.name
                        && flag.room && flag.room.name == e.room.name);
                }
            }
            if (targetss.length) flag._targets_select = targetss;
            const split = flag.getNameSplit();
            const teamNum = parseInt(split[1]); // 小队里有多少人

            if (!flag.memory.ttl) flag.memory.ttl = Game.time + FLAG_TTL;
            if (flag.memory.ttl < Game.time) flag.remove(); // 超时删除

            if (flag.memory.setPos) {
                const p = flag.memory.setPos;
                flag.memory.setPos = undefined;
                flag.setPosition(new RoomPosition(p.x, p.y, p.roomName));
            }

            if (flag.memory.creeps) {
                ManageTeam.execCalDamage(flag);
                if (flag.memory.creeps.length >= teamNum) flag._exec_cal_damage = true;
            }
        });

        // 汇总各房里队伍要避开的对象，只保留 rampart 距离 > 3 的（避免挤墙角）
        const roomMap: any = {};
        ManagerFlags.getFlagsByPrefix("team").forEach((flag: any) => {
            if (flag._creeps && flag._exec_cal_damage && flag._avoidObj) {
                if (!roomMap[flag.pos.roomName]) roomMap[flag.pos.roomName] = [];
                roomMap[flag.pos.roomName].push(...flag._avoidObj);
            }
        });

        _.keys(roomMap).forEach((k: string) => {
            const rampartArea = WarCache.getRampartArea(k);
            roomMap[k] = _.uniq(roomMap[k]).filter((e: any) => rampartArea.get(e.pos.x, e.pos.y) > 3);
        });

        ManagerFlags.getFlagsByPrefix("team").forEach((flag: any) => {
            WarTeamControl.exec(flag);
            if (flag._creeps && flag._exec_cal_damage) {
                flag._support_hostile = roomMap[flag.pos.roomName];
                ManageTeam.execCalTarget(flag);
            }
        });
    },
};

global.WarTeamFlag = pro;

export { pro as warTeamFlag };
