/**
 * powerCreep 作战运用（原 modules/war_powerCreepOperator.js，global.WarPowerCreepOperator）。
 *
 * 三类旗标：
 *  · `PCAtk_<pcName>`：powerCreep 去敌房放 DISRUPT_SPAWN / DISRUPT_TOWER，配 healer 随行；
 *  · `OPSCarry_<房>_<间隔>`：ops 运输爬往返送 ops；
 *  · `disCtrl_<房>_<间隔>`：CLAIM 爬去磨敌方控制器。
 * 相关 creep/PC 行为也在这里补到原型上（任务处理器靠 taskName 调用）。
 */

/** PC 寿命低于「剩余寿命 + 10 < 上限」时先续命。 */
const PC_RENEW_MARGIN = 10;

/** PC：回本房 powerSpawn 续命，完成后弹任务。 */
PowerCreep.prototype.renewFlagRoom = function (this: any): void {
    const room = this.room;
    if (room && room.my && room.powerSpawn) {
        if (!this.pos.isNearTo(room.powerSpawn)) {
            this.moveTo(room.powerSpawn);
        } else if (OK == this.renew(room.powerSpawn)) {
            this.popTask();
        }
    }
};

/** PC：从本房 mass store 取满 ops。 */
PowerCreep.prototype.getRoomFullOps = function (this: any): void {
    const cnt = this.store.getFreeCapacity(RESOURCE_OPS);
    if (cnt <= 0) return this.popTask();
    const room = this.room;
    const saveObj = room.storage || room.mineral;
    if (saveObj) {
        this.addTask(StationCarry.generatorMassStoreCarry(room, RESOURCE_OPS, cnt));
    }
};

/** 登记攻击 PC 到旗上（healer 靠 flag.powerCreep 跟随）。 */
PowerCreep.prototype.registerPowerCreepAttacker = function (this: any): void {
    const task = this.headTask();
    const flag = Game.flags[task.id];
    // 旗被删（或尚未创建）时 Game.flags[id] 为 undefined：裸写 .powerCreep 每次抛 TypeError
    if (flag) (flag as any).powerCreep = this;
};

/** 攻击 PC 主循环：生成 ops、续命、跨房移动、按需 enableRoom / 干扰 spawn 与塔。 */
PowerCreep.prototype.powerCreepAttacker = function (this: any): void {
    this.usePower(PWR_GENERATE_OPS);
    const room = this.room;
    const task = this.headTask();
    const flag = Game.flags[task.id];
    if (!flag) {
        return this.popTask();
    }
    if (room.my && room.powerSpawn && flag.pos.roomName == room.name) {
        if (this.ticksToLive + PC_RENEW_MARGIN < POWER_CREEP_LIFE_TIME) {
            this.addTask([UtilsTask.taskData("renewFlagRoom")]);
        } else if (this.store.getFreeCapacity(RESOURCE_OPS) > 0) {
            this.addTask([UtilsTask.taskData("getRoomFullOps")]);
        }
    }
    if (flag.pos.roomName != room.name || !this.room.my) {
        this.moveTo(flag);
        this.memory.dontPullMe = true;
    } else {
        this.memory.dontPullMe = false;
    }
    if (!room.my && this.pos.isNearTo(room.controller) && room.controller.level) {
        this.enableRoom(room.controller);
    }
    const dropRes = this.pos.findInRange(FIND_DROPPED_RESOURCES, 1)
        .filter((e: any) => e.resourceType == RESOURCE_OPS).head();
    if (dropRes && this.pos.isNearTo(dropRes)) {
        this.pickup(dropRes);
    }

    if (!room.my && flag.pos.roomName == room.name) {
        // 优先打断正在孵化的 spawn（每个 spawn 每 tick 只用一次）
        if (this.powers[PWR_DISRUPT_SPAWN] && !this.powers[PWR_DISRUPT_SPAWN].cooldown) {
            const spawn: any = room.find(FIND_STRUCTURES, {
                filter: (e: any) => e.structureType == STRUCTURE_SPAWN && e.spawning && !e._used,
            }).find((e: any) => !e.effects || !e.effects.find((f: any) => f.power == PWR_DISRUPT_SPAWN));
            if (spawn && this.pos.inRangeTo(spawn, 20)) {
                if (this.usePower(PWR_DISRUPT_SPAWN, spawn) == OK) spawn._used = true;
                return;
            }
        }
        // 再打断有能量且未被干扰的塔
        if (this.powers[PWR_DISRUPT_TOWER]) {
            const tower: any = room.find(FIND_STRUCTURES, {
                filter: (e: any) => e.structureType == STRUCTURE_TOWER && e.store[RESOURCE_ENERGY] >= 10 && !e._used,
            }).find((e: any) => !e.effects || !e.effects.find((f: any) => f.power == PWR_DISRUPT_TOWER));
            if (tower) {
                if (this.usePower(PWR_DISRUPT_TOWER, tower) == OK) tower._used = true;
                return;
            }
        }
    }
};

/** 登记 healer（旗上维护 healers 列表）。 */
Creep.prototype.registerHealerPowerCreep = function (this: any): void {
    const task = this.headTask();
    const flag: any = Game.flags[task.id];
    if (flag) {
        flag.healers = flag.healers || [];
        flag.healers.push(this);
    }
};

/** healer 主循环：跟随 PC（或旗），顺路治疗掉血的己方 PC。 */
Creep.prototype.healerPowerCreep = function (this: any): void {
    const task = this.headTask();
    let flag: any = Game.flags[task.id];
    // PCAtk 旗被删后 healer 任务仍在：无守卫每 tick TypeError，治疗 PC 完全瘫痪且任务弹不掉
    if (!flag) return this.popTask().execLastTask();
    if (flag.powerCreep) flag = flag.powerCreep; // 直接变成 pc
    this.heal(this);
    this.moveTo(flag);
    if (this.pos.isBorder()) {
        this.moveOuterBorder(flag);
    }
    const healPowerCreep = this.pos.findInRange(FIND_MY_POWER_CREEPS, 1).find((e: any) => e.hits != e.hitsMax);
    if (healPowerCreep) {
        this.heal(healPowerCreep);
    }
};

Creep.prototype.registerOpsCarrier = function (this: any): void {
    const task = this.headTask();
    void Game.flags[task.id];
};

/** ops 运输爬：本房装满 ops 后去敌房喂给缺 ops 的 PC。 */
Creep.prototype.opsCarrier = function (this: any): void {
    const task = this.headTask();
    const flag: any = Game.flags[task.id];
    this.heal(this);
    if (this.room.my && this.store.getFreeCapacity(RESOURCE_OPS) > 0) {
        this.addTask(StationCarry.generatorMassStoreCarry(this.room, RESOURCE_OPS, this.store.getFreeCapacity(RESOURCE_OPS)));
    } else if (!this.room.my) {
        // 敌房：优先喂「最缺 ops」的己方 PC
        const needSupplyPC = this.room.find(FIND_MY_POWER_CREEPS)
            .sort((a: any, b: any) => (b.store.getFreeCapacity(RESOURCE_OPS) || 0) - (a.store.getFreeCapacity(RESOURCE_OPS) || 0))
            .head();
        if (needSupplyPC) {
            this.moveTo(needSupplyPC);
            this.transfer(needSupplyPC, RESOURCE_OPS);
        } else {
            this.moveTo(flag);
        }
        if (this.store.isEmpty()) {
            const dropRes: any = this.pos.findInRange(FIND_DROPPED_RESOURCES, 50)
                .filter((e: any) => e.resourceType == RESOURCE_OPS).head();
            if (dropRes && this.pickup(dropRes) == ERR_NOT_IN_RANGE) {
                this.moveTo(dropRes);
            }
        }
    } else {
        this.moveTo(flag);
    }
};

Creep.prototype.registerDisableController = function (this: any): void {
    const task = this.headTask();
    void Game.flags[task.id];
};

/** 磨控制器：站到旗上 attackController，成功则按 body 长度写下次派兵时间。 */
Creep.prototype.disableController = function (this: any): void {
    const task = this.headTask();
    const flag: any = Game.flags[task.id];
    this.moveto(flag);
    if (!this.room.my) {
        if (this.attackController(this.room.controller) != OK) this.heal(this);
        else flag.memory.spawnTime = Game.time + 430 - this.body.length * 3;
    }
};

const pro: any = {
    healerBody: (): any[] => ManagerCreeps.calcBodyPart([[TOUGH, 11], [MOVE, 9], [HEAL, 29], [MOVE, 1]]),
    healerBoost: (): any => ({
        [BOOST_RES["damage"][2]]: 30 * 11,
        [BOOST_RES["fatigue"][2]]: 30 * 10,
        [BOOST_RES["heal"][2]]: 30 * 29,
    }),
    opsCarBody: (): any[] => ManagerCreeps.calcBodyPart([[TOUGH, 3], [MOVE, 9], [CARRY, 31], [HEAL, 6], [MOVE, 1]]),
    opsCarBoost: (): any => ({
        [BOOST_RES["fatigue"][2]]: 30 * 10,
        [BOOST_RES["damage"][2]]: 30 * 3,
        [BOOST_RES["heal"][2]]: 30 * 6,
        [BOOST_RES["capacity"][2]]: 30 * 31,
    }),
    DisCtrlBody: (): any[] => ManagerCreeps.calcBodyPart([[TOUGH, 11], [CLAIM, 1], [MOVE, 9], [HEAL, 23], [MOVE, 1]]),
    DisCtrlBoost: (): any => ({
        [BOOST_RES["damage"][2]]: 30 * 11,
        [BOOST_RES["fatigue"][2]]: 30 * 10,
        [BOOST_RES["heal"][2]]: 30 * 23,
    }),

    /** 派 healer：要求 8 级房且强化资源够。 */
    execSpawnHealer(flag: any, room: any, body: any[], boost: any): any {
        if (!room || !room.my || room.level < 8) {
            flag.remove();
            Logger.log("WarPC", flag.getRoomName() + " 不是你的房间或没8级");
            return undefined;
        }
        if (!StationLab.boostAble(room, boost)) {
            Logger.log("WarPC", room.name + " Healer 资源不足");
            return undefined;
        }
        const task = [
            UtilsTask.taskFlag(flag, "healerPowerCreep", "registerHealerPowerCreep"),
            StationLab.generatorBoostResTask(boost, room).head(),
        ];
        return StationHive.trySpawn(room, "global", body, "PBer", task);
    },

    /** 派 ops 运输爬（同样要求 8 级房与强化资源）。 */
    execSpawnOpsCar(flag: any, room: any, body: any[], boost: any): any {
        if (!room || !room.my || room.level < 8) {
            flag.remove();
            Logger.log("WarPC", flag.getRoomName() + " 不是你的房间或没8级");
            return undefined;
        }
        if (!StationLab.boostAble(room, boost)) {
            Logger.log("WarPC", room.name + " OpsCar 资源不足");
            return undefined;
        }
        const task = [
            UtilsTask.taskFlag(flag, "opsCarrier", "registerOpsCarrier"),
            StationLab.generatorBoostResTask(boost, room).head(),
        ];
        return StationHive.trySpawn(room, "global", body, "PBer", task);
    },

    /** 派磨控制器专队。 */
    execDisableController(flag: any, room: any, body: any[], boost: any): any {
        if (!room || !room.my || room.level < 8) {
            flag.remove();
            Logger.log("WarPC", flag.getRoomName() + " 不是你的房间或没8级");
            return undefined;
        }
        if (!StationLab.boostAble(room, boost)) {
            Logger.log("WarPC", room.name + " OpsCar 资源不足");
            return undefined;
        }
        const task = [
            UtilsTask.taskFlag(flag, "disableController", "registerDisableController"),
            StationLab.generatorBoostResTask(boost, room).head(),
        ];
        return StationHive.trySpawn(room, "global", body, "PBer", task);
    },

    exec(): void {
        ManagerFlags.getFlagsByPrefix("disCtrl").forEach((flag: any) => {
            const spilted = flag.getNameSplit();
            const fromRoomName = spilted[1];
            const interval = parseInt(spilted[2]);
            if ((flag.memory.spawnTime || 0) < Game.time) {
                const isOK = pro.execDisableController(flag, Game.rooms[fromRoomName], pro.DisCtrlBody(), pro.DisCtrlBoost());
                if (isOK) flag.memory.spawnTime = Game.time + interval;
            }
        });
        ManagerFlags.getFlagsByPrefix("OPSCarry").forEach((flag: any) => {
            const spilted = flag.getNameSplit();
            const fromRoomName = spilted[1];
            const interval = parseInt(spilted[2]);
            if ((flag.memory.spawnTime || 0) < Game.time) {
                const isOK = pro.execSpawnOpsCar(flag, Game.rooms[fromRoomName], pro.opsCarBody(), pro.opsCarBoost());
                if (isOK) flag.memory.spawnTime = Game.time + interval;
            }
        });
        ManagerFlags.getFlagsByPrefix("PCAtk").forEach((flag: any) => {
            const pcName = flag.getNameSplit()[1];
            const pc: any = Game.powerCreeps[pcName];
            if (pc && pc.ticksToLive && (!pc.headTask() || pc.headTask().taskName != "powerCreepAttacker")) {
                pc.memory.tasks = [];
                pc.addTask(UtilsTask.taskFlag(flag, "powerCreepAttacker", "registerPowerCreepAttacker"));
            }
            if (flag.room && flag.room.my) flag.memory.healRoomName = flag.room.name;
            if (!flag.memory.needHeal) flag.memory.needHeal = false;
            // 需要治疗且没有在役 healer 时补一只
            if (flag.memory.healRoomName && flag.memory.needHeal) {
                if (!flag.healers || (flag.healers && !flag.healers.find((e: any) => e.spawning || e.ticksToLive > 800))) {
                    const room = Game.rooms[flag.memory.healRoomName];
                    if (room.creeps("carrier", false).length) {
                        pro.execSpawnHealer(flag, room, pro.healerBody(), pro.healerBoost());
                    }
                }
            }
        });
        // 调试：用 showDisSpawn 旗在 spawn 周围画方框，便于目测 DISRUPT_SPAWN 的 20 格范围
        if (Game.flags.showDisSpawn) {
            const flag: any = Game.flags.showDisSpawn;
            const showRoom: any = flag.room;
            if (showRoom) {
                showRoom.spawn.forEach((e: any) => {
                    HelperVisual.showLine({ x: e.pos.x - 20, y: e.pos.y - 20, roomName: showRoom.name }, { x: e.pos.x - 20, y: e.pos.y + 20, roomName: showRoom.name });
                    HelperVisual.showLine({ x: e.pos.x - 20, y: e.pos.y - 20, roomName: showRoom.name }, { x: e.pos.x + 20, y: e.pos.y - 20, roomName: showRoom.name });
                    HelperVisual.showLine({ x: e.pos.x + 20, y: e.pos.y + 20, roomName: showRoom.name }, { x: e.pos.x - 20, y: e.pos.y + 20, roomName: showRoom.name });
                    HelperVisual.showLine({ x: e.pos.x + 20, y: e.pos.y + 20, roomName: showRoom.name }, { x: e.pos.x + 20, y: e.pos.y - 20, roomName: showRoom.name });
                });
            }
        }
    },
};

global.WarPowerCreepOperator = pro;

export { pro as warPowerCreepOperator };
