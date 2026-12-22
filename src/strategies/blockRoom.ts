/**
 * 堵房策略（原 modules/strategy_blockRoom.js，global.StrategyBlockRoom）。
 *
 * 旗标名格式：`blockRoom_<目标房>_<序号>`。派两种爬：
 *  · CLAIM 爬：进房占控制器（已是我方则自杀，未占领则转 claimRoom 任务）；
 *  · 工兵爬：挖矿自给、升级到 2 级、造墙把 controller/矿点围起来，最后自杀并
 *    在低等级时放弃控制器、删除旗标 —— 目的就是让对方房无法正常运营。
 */

/** 登记当前存活的占房爬（避免重复孵化）。 */
Creep.prototype.registerBlockRoom = function (this: any): void {
    pro.aliveCreep = this.id;
};

/** 登记当前存活的工兵爬（避免重复孵化）。 */
Creep.prototype.registerBlockRoom2 = function (this: any): void {
    pro.aliveCreep2 = this.id;
};

/** 占房/造墙主循环。 */
Creep.prototype.BlockRoom = function (this: any): void {
    const headTask = this.headTask();
    const flag = Game.flags[headTask.id];
    if (!flag) return this.popTask();

    if (this.pos.roomName !== flag.pos.roomName) {
        return this.moveTo(flag);
    }

    if (this.getPartCnt(CLAIM)) {
        if (!this.room.my) {
            return this.addTaskAndExec(UtilsTask.taskFlag(flag, "claimRoom"));
        } else {
            this.suicide();
        }
        return;
    }

    if (this.storeEmpty()) {
        const source = this.pos.findClosestByPath(FIND_SOURCES);
        return this.addTaskAndExec(UtilsTask.task(source, "harvestEnergy"));
    }

    if (this.room.level < 2) {
        const code = this.upgradeController(this.room.controller);
        if (code === ERR_NOT_IN_RANGE && this.ticksToLive % 3 === 0) this.moveTo(this.room.controller, { range: 3 });
    }

    // 站在矿点上：换个随机位置，避免长期堵在矿点格
    if (this.pos.findInRange(FIND_SOURCES, 1).length) {
        return this.moveTo((this.room as any).randomPosition());
    }

    const cs = this.room.find(FIND_MY_CONSTRUCTION_SITES);
    if (cs.length) {
        this.moveTo(cs.head());
        this.build(cs.head());
        return;
    }

    // 在 controller/矿点的相邻可走格上立墙，封死可走空间
    const objs: any[] = [this.room.controller].concat(this.room.find(FIND_SOURCES));
    for (const obj of objs) {
        if ((obj.pos as any).walkableAroundCnt()) {
            (obj.pos as any).nearPos(1).filter((e: any) => e.walkable(false))
                .forEach((e: any) => e.createConstructionSite(STRUCTURE_WALL));
            return;
        }
    }

    this.suicide();
    const room: any = flag.room;
    if (room && room.level <= 2 && room.controller) {
        room.controller.unclaim();
    }
    flag.remove();
};

const pro: any = {
    aliveCreep: "",
    aliveCreep2: "",
    spawnTime: 0,

    exec(): void {
        if (Game.time % 10 !== 0) return;
        if (!ManagerFlags.hasPrefix("blockRoom")) return;
        ManagerFlags.getFlagsByPrefix("blockRoom").take(1).forEach((flag: any) => {
            if (!Game.getObjectById(pro.aliveCreep) && pro.spawnTime !== Game.time && (!flag.room || !flag.room.my)) {
                const body = ManagerCreeps.calcBodyPart({ [CLAIM]: 1, [MOVE]: 2 });
                if (StationHive.trySpawn(flag.getRoom(1), flag.getRoomName(), body, "BlockRoom",
                    [UtilsTask.taskFlag(flag, "BlockRoom", "registerBlockRoom")])) {
                    pro.spawnTime = Game.time;
                }
            }
            if (!Game.getObjectById(pro.aliveCreep2) && pro.spawnTime !== Game.time) {
                const body = ManagerCreeps.calcBodyPart({ [WORK]: 5, [CARRY]: 5, [MOVE]: 10 });
                if (StationHive.trySpawn(flag.getRoom(1), flag.getRoomName(), body, "BlockRoom",
                    [UtilsTask.taskFlag(flag, "BlockRoom", "registerBlockRoom2")])) {
                    pro.spawnTime = Game.time;
                }
            }
        });
    },
};

global.StrategyBlockRoom = pro;

export { pro as strategyBlockRoom };
