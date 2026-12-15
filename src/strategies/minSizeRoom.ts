/**
 * 最小房间运营（原 modules/strategy_minSizeRoom.js，global.StrategyMinSizeRoom）。
 *
 * 用 `minSizeRoom` 旗在某房做「只求站稳」的最小运营：3 只固定体型的 worker
 * 各管一个矿点/升级，靠旗旁 spawn 反复 renew 续命（不新建爬），
 * 同时按蓝图自动铺 spawn/塔/terminal/container 与扩展。
 */

/** 常驻 worker 体型（12W/10C/12M，矿点与建造都够用）。 */
const MIN_ROOM_WORKER_BODY = ManagerCreeps.calcBodyPart({ [WORK]: 12, [CARRY]: 10, [MOVE]: 12 });

/** 每只 worker 最多续命次数（超过就让 spawn 另造替补/分身）。 */
const MIN_ROOM_MAX_RENEW_TIMES = 3;

/** 登记 worker 到旗记忆（exec 靠它统计人手）。 */
Creep.prototype.registerMinRoom = function (this: any): void {
    const mainRoom = this.mainRoom();
    if (!mainRoom) return;
    const flag = mainRoom.flags("minSizeRoom").head();
    if (flag) {
        flag.memory.creeps = flag.memory.creeps || [];
        if (!flag.memory.creeps.contains(this.id)) flag.memory.creeps.push(this.id);
    }
};

/** 去目标房（旗所在房）。 */
Creep.prototype.minRoom = function (this: any): void {
    const task = this.lastTask();
    if (this.room.name !== task.roomName) {
        this.moveTo(task, { visualizePathStyle: { stroke: "#67ffed" } });
    }
};

/** 到寿命上限前在旗旁 spawn 回收。 */
Creep.prototype.minRoomRecycleCreep = function (this: any): void {
    if (this.ticksToLive <= 1500) this.headTaskObj().recycleCreep(this);
};

/** 升级/续命主循环：站旗、自动建造、捡能量、反复 renew。 */
Creep.prototype.minRoomUpgrade = function (this: any): void {
    const flag = Game.flags[this.lastTask().id];
    if (!flag) return;
    if (!this.pos.isEqualTo(flag)) this.moveTo(flag);
    if (this.minRoomAutoBuild() === OK) return;
    this.minRoomAutoPick();
    const spawn: any = this.room.spawn.filter((e: any) => e.pos.isNearTo(flag)).head();
    let renew: any = "ERR";
    // 旗旁 spawn 未建成/被拆而别处有 spawn 时 head() 为 undefined，
    // 裸调 renewCreep 会抛 TypeError 中断整个 minSizeRoom pass。
    if (this.ticksToLive < 1480 && spawn && ((this.lastTask().lastRenewTimes || 0) <= MIN_ROOM_MAX_RENEW_TIMES)) {
        renew = spawn.renewCreep(this);
    }
    if (spawn && this.pos.isNearTo(spawn)) {
        if (renew === "ERR") {
            this.lastTask().lastRenewTimes = 0;
            // 续不动了：造一只 WORK/MOVE 的小爬在 spawn 旁回收自己
            const task = [UtilsTask.task(spawn, "minRoomRecycleCreep")];
            const energyStructures = this.room[STRUCTURE_EXTENSION];
            StationHive.trySpawn(this.room, this.room.name, [WORK, MOVE], "suicide", task,
                { directions: [RIGHT], energyStructures });
        }
        if (renew === OK) {
            this.lastTask().lastRenewTimes = (this.lastTask().lastRenewTimes || 0) + 1;
        }
        const container: any = this.pos.findInRange(FIND_STRUCTURES, 1)
            .filter((e: any) => e.structureType === STRUCTURE_CONTAINER && e.store[RESOURCE_ENERGY]).head();
        if (container && container.hits / container.hitsMax < 0.95) {
            this.repair(container);
        } else {
            // spawn / terminal 上必须盖 rampart，然后修脚下最烂的那块
            let rampart: any = spawn.pos.lookFor(LOOK_STRUCTURES).filter((e: any) => e.structureType === STRUCTURE_RAMPART).head();
            if (!rampart) spawn.pos.createConstructionSite(STRUCTURE_RAMPART);

            if (this.room.terminal) {
                const terminalRampart = this.room.terminal.pos.lookFor(LOOK_STRUCTURES)
                    .filter((e: any) => e.structureType === STRUCTURE_RAMPART).head();
                if (!terminalRampart) this.room.terminal.pos.createConstructionSite(STRUCTURE_RAMPART);
            }

            rampart = this.pos.findInRange(FIND_STRUCTURES, 1, {
                filter: (e: any) => e.structureType === STRUCTURE_RAMPART && e.my,
            }).maxBy((e: any) => -e.hits);
            this.repair(rampart);
        }
    }
    this.upgradeController(this.room.controller);
    this.memory.dontPullMe = false;
};

/** 采矿：站到旗记忆里记录的矿点站位，顺带建造/捡能量。 */
Creep.prototype.minRoomHarvest = function (this: any): void {
    const flag = this.room.flags("minSizeRoom").head();
    if (!flag || !flag.memory.sourcePos) return;
    const obj: any = this.lastTaskObj();
    const opos = flag.memory.sourcePos[obj.id].pos;
    const pos = new RoomPosition(opos.x, opos.y, this.room.name);
    if ((obj.energy + 500) / obj.energyCapacity > (obj.ticksToRegeneration || 300) / 300 && obj.energy) {
        this.harvest(obj);
    }
    this.minRoomAutoBuild();
    this.minRoomAutoPick();
    if (!this.pos.isEqualTo(pos)) this.moveTo(pos);
};

/** 就近补能/建造（每 2 tick 一次，避免抖动）。 */
Creep.prototype.minRoomAutoBuild = function (this: any): any {
    if (this.storeUsed() > 0 && this.ticksToLive % 2 === 0) {
        let target: any = this.pos.findInRange(FIND_STRUCTURES, 1, {
            filter: (e: any) => e.structureType !== STRUCTURE_SPAWN && e.structureType !== STRUCTURE_CONTAINER
                && e.store && e.store.getFreeCapacity(RESOURCE_ENERGY) > 0,
        }).head();
        if (target) return this.transfer(target, RESOURCE_ENERGY);
        target = this.pos.findInRange(FIND_CONSTRUCTION_SITES, 3).head();
        if (target) return this.build(target);
    }
    return undefined;
};

/** 就近捡能量（掉落 / 墓碑 / 容器）。 */
Creep.prototype.minRoomAutoPick = function (this: any): any {
    if (!this.storeFull()) {
        let target: any = this.pos.findInRange(FIND_DROPPED_RESOURCES, 1)
            .filter((e: any) => e.resourceType === RESOURCE_ENERGY).head();
        if (target) return this.pickup(target);
        target = this.pos.findInRange(FIND_TOMBSTONES, 1)
            .filter((e: any) => e.store[RESOURCE_ENERGY]).head();
        if (target) return this.withdraw(target, RESOURCE_ENERGY);
        target = this.pos.findInRange(FIND_STRUCTURES, 1)
            .filter((e: any) => e.structureType === STRUCTURE_CONTAINER && e.store[RESOURCE_ENERGY]).head();
        if (target) return this.withdraw(target, RESOURCE_ENERGY);
    }
    return undefined;
};

const pro: any = {
    workerBody: MIN_ROOM_WORKER_BODY,

    /** 选矿点旁「可走邻格最多」的站位，留给后续扩展与搬运。 */
    findSourceHarvestPos(source: any): any {
        let cnt = 0;
        let finalPos: any;
        source.pos.nearPos().forEach((pos: any) => {
            if (pos.walkable()) {
                const ableCnt = pos.walkableAroundCnt();
                if (cnt < ableCnt) {
                    cnt = ableCnt;
                    finalPos = pos;
                }
            }
        });
        return finalPos;
    },

    /** 计算并记忆每个矿点的采矿站位与出口格（只算一次）。 */
    generatorSourcePos(room: any, flag: any): void {
        if (!flag.memory.sourcePos) {
            const pos1 = pro.findSourceHarvestPos(room.source[0]);
            const pos2 = pro.findSourceHarvestPos(room.source[1]);
            const exit1 = PathFinder.search(pos1, { pos: flag.pos, range: 0 }).path[0];
            const exit2 = PathFinder.search(pos2, { pos: flag.pos, range: 0 }).path[0];
            flag.memory.sourcePos = {
                [room.source[0].id]: { pos: { x: pos1.x, y: pos1.y }, exit: { x: exit1.x, y: exit1.y } },
                [room.source[1].id]: { pos: { x: pos2.x, y: pos2.y }, exit: { x: exit2.x, y: exit2.y } },
            };
        }
    },

    /** 按固定布局铺工地：spawn 在旗下、三面塔、terminal 与 container 各一。 */
    tryCreateStructs(room: any, flag: any): void {
        new RoomPosition(flag.pos.x, flag.pos.y + 1, room.name).createConstructionSite(STRUCTURE_SPAWN);
        if (!room.spawn.length || room.level < 2) return;
        if (flag.memory.sourcePos) {
            _.values(flag.memory.sourcePos).forEach((e: any) => {
                let t = 0;
                // 矿点旁 4 格：第一格塔，其余扩展（跳过出口格）
                new RoomPosition(e.pos.x, e.pos.y, room.name).nearPos(1)
                    .filter((p: any) => (p.x !== e.exit.x || p.y !== e.exit.y)
                        && (p.walkable() || p.lookFor(LOOK_STRUCTURES).length || p.lookFor(LOOK_CONSTRUCTION_SITES).length))
                    .take(4)
                    .forEach((p: any) => {
                        if (t !== 0) p.createConstructionSite(STRUCTURE_EXTENSION);
                        else p.createConstructionSite(STRUCTURE_TOWER);
                        t++;
                    });
            });
        }
        new RoomPosition(flag.pos.x + 1, flag.pos.y, room.name).createConstructionSite(STRUCTURE_TOWER);
        new RoomPosition(flag.pos.x - 1, flag.pos.y, room.name).createConstructionSite(STRUCTURE_TOWER);
        new RoomPosition(flag.pos.x, flag.pos.y - 1, room.name).createConstructionSite(STRUCTURE_TOWER);
        new RoomPosition(flag.pos.x + 1, flag.pos.y - 1, room.name).createConstructionSite(STRUCTURE_TERMINAL);
        new RoomPosition(flag.pos.x + 1, flag.pos.y + 1, room.name).createConstructionSite(STRUCTURE_CONTAINER);
    },

    /** 2 级前没有 spawn 可用：worker 只挖矿/建造，不做续命轮换。 */
    workWithNoRenew(room: any): void {
        const liveSource = (id: string): any => Game.getObjectById(id as any);
        _.values(room.memory[StationSources.stationName])
            .filter((e: any) => liveSource(e.id) && liveSource(e.id).energy)
            // 有视野时按源剩余能量从多到少排，保证先补即将采空的源
            .sort((a: any, b: any) => liveSource(b.id)
                ? liveSource(b.id).energy - liveSource(a.id).energy : 0)
            .forEach((data: any) => {
                const posLen = room[data.id].pos.nearPos(1).filter((e: any) => e.walkable()).length;
                const targetCnt = posLen * 1.5 - room.creeps("minRoomWorker")
                    .filter((e: any) => e.headTask() && e.headTask().id === data.id).length;
                if (Math.min(6, Math.ceil(targetCnt)) > 0) {
                    const creep = room.creeps("minRoomWorker").filter((e: any) => e.storeEmpty() && e.isFree()).head();
                    if (creep) creep.addTask(StationSources.generatorReleaseAbleHarTask(data));
                }
            });

        room.creeps("minRoomWorker").filter((e: any) => !e.storeEmpty() && e.isFree()).forEach((creep: any) => {
            if (StationWork.constructionNeedBuild(creep.mainRoom())) {
                creep.addTask(StationWork.generatorBuildTask(creep));
            } else {
                creep.addTask(StationUpgrade.generatorUpgradeTask(room));
            }
        });
    },

    exec(room: any): void {
        const flag = room.flags("minSizeRoom").head();
        if (!flag) return;
        const tasks = [UtilsTask.task(room.controller, "minRoom", "registerMinRoom")];
        // 有 5 个以上 HEAL 的玩家部队出现 → 暂停出兵 1500 tick，先躲几波
        const hostileCnt = room.find(FIND_HOSTILE_CREEPS, {
            filter: (e: any) => e.owner.username !== "Invader" && e.body.filter((p: any) => p.type === HEAL).length >= 5,
        }).length;
        if (hostileCnt) flag.memory.hostileFindTime = Game.time;
        if (room.creeps("minRoomWorker", false).length < 3
            && (global.taskDispatchThrottle === false || (Game.time + room.hashCode()) % 7 === 0)
            && Game.time > (flag.memory.hostileFindTime || 0) + 1500) {
            const spawnRoom: any = StationHive.getClosestSpawnRoom(room, 6, 6);
            if (!spawnRoom) return;
            StationHive.trySpawn(spawnRoom, room.name, pro.workerBody, "minRoomWorker", tasks);
        }
        flag.memory.creeps = flag.memory.creeps || [];
        flag.memory.creeps = flag.memory.creeps.filter((id: string) => Game.getObjectById(id as any));
        const creeps = flag.memory.creeps.map((id: string) => Game.getObjectById(id as any))
            .filter((e: any) => e.room.name === room.name).sort((a: any, b: any) => b.ticksToLive - a.ticksToLive);
        pro.generatorSourcePos(room, flag);
        if (Game.time % 30 === 0) {
            pro.tryCreateStructs(room, flag);
        }
        // 2 级前或没 spawn：不轮换任务，只挖矿/建造
        if (room.level < 2 || !room.spawn.length) {
            creeps.filter((e: any) => e.headTask() && e.headTask().taskName === "minRoom")
                .forEach((e: any) => e.memory.tasks = []);
            pro.workWithNoRenew(room);
            return;
        }
        const needExchange = creeps.filter((e: any) => e.memory.tasks.length !== 2).length;
        if ((Game.time + room.hashCode()) % 600 === 0 || needExchange) { // 交换任务
            const source = room.source.sort((a: any, b: any) => a.id.localeCompare(b.id));
            if (creeps.length >= 1) {
                creeps.head().memory.tasks = [tasks[0], UtilsTask.task(source[0], "minRoomHarvest")];
            }
            if (creeps.length === 3) {
                creeps[1].memory.tasks = [tasks[0], UtilsTask.task(source[1], "minRoomHarvest")];
            }
            if (creeps.length > 1) {
                creeps.last().memory.tasks = [tasks[0], UtilsTask.taskFlag(flag, "minRoomUpgrade")];
            }
        }
    },
};

global.StrategyMinSizeRoom = pro;

export { pro as strategyMinSizeRoom };
