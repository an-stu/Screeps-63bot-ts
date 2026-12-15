/**
 * 新占领房的清理与建设（原 modules/strategy_cleanBuild.js，global.StrategyCleanBuild）。
 *
 * 旗名 `cleanBuild_<E4S2>_<E3S2>_<worker 数量>`：把旗所在房里所有非自己的可攻击建筑
 * 拆成能量运回，再回填主房 storage、修蓝图内的路、升级控制器；房里敌方建筑清空即自动删旗。
 * 修路只修蓝图内（与防御塔同一份 blueprintWalkableSet）——W33N55 实测曾有 31 条蓝图外的
 * 废路被无限续命。派发受 taskDispatchThrottle 节流（每 10 tick 一次），`ticksToLive<600`
 * 且主房有空 spawn 时先去续命。
 */

/** 旗名前缀；exec 用它筛旗，旗名第 4 段是期望的清理工数量。 */
const CLEAN_BUILD_FLAG_PREFIX = "cleanBuild";

/** 登记清理工：把 this 压进所在头任务旗的 `_creeps` 列表（exec 靠它数人头）。 */
(Creep.prototype as any).registerCleanBuild = function (this: any): void {
    const flag = this.headTaskFlag();
    if (flag) {
        if (!flag._creeps) flag._creeps = [];
        flag._creeps.push(this);
    }
};

/**
 * 清理工主循环：不同房先跟旗 → 空仓时拆最近的非自己的可攻击建筑 → 快死了先回主房续命
 * → 建最近工地 → 修蓝图内血量 <50% 的路 → 回填主房 storage，否则升控制器。
 */
(Creep.prototype as any).cleanBuild = function (this: any): void {
    const flag = this.headTaskFlag();
    const mainRoom = this.mainRoom();
    if (flag && this.room.name !== flag.pos.roomName) this.moveTo(flag);
    else if (this.store.isEmpty()) {
        // 新占领房里可能留着没激活的敌方 spawn 或废墟，会挡住本房 RCL 的建筑上限：
        // 所有敌方可攻击建筑都要拆，不只是旧墙/城墙。
        // 选目标统一 ignoreCreeps=true（移动优化器的默认值）：显式写 false 会让选路被爬带偏、
        // 撞到爬时反复重寻路。
        const struct = this.pos.findClosestByPath(FIND_STRUCTURES, {
            filter: (structure: any) => structure.hits && !structure.my && structure.structureType !== STRUCTURE_CONTROLLER,
            ignoreCreeps: true,
        });
        if (struct) this.addTaskAndExec(UtilsTask.task(struct, "collectStructEnergy"));
    } else {
        const spawns = mainRoom && mainRoom.find(FIND_MY_SPAWNS);
        if (this.ticksToLive < 600 && mainRoom && spawns.filter((e: any) => e.my && !e.spawning && !e._renew_used).length) {
            const spawn = spawns.filter((e: any) => e.my && !e.spawning).head();
            if (spawn) return this.addTaskAndExec(UtilsTask.task(spawn, "renewWithEnergy"));
        }
        const cs = this.pos.findClosestByPath(FIND_MY_CONSTRUCTION_SITES, { filter: (e: any) => e, range: 3, ignoreCreeps: true });
        if (cs) return this.addTaskAndExec(UtilsTask.task(cs, "buildConst"));
        // 只修蓝图内的路：原来的版本不做任何蓝图过滤，只要附近有血 <50% 的路就修，
        // 于是「不该存在」的废路被一直续命、永远消失不掉（W33N55 实测 31 条，如 (2,22)）。
        // 判据复用 StationSources.blueprintWalkableSet，与防御塔修路的口径是同一份。
        // 注意这里必须用 this.room：原来写的是裸 `room`（本作用域没有），清理收尾阶段
        // 每 tick 抛 ReferenceError，修路/回填/升级全部失效。
        const plannedRoad = (this.room && this.room.memory && this.room.memory.structMap && this.room.memory.structMap[STRUCTURE_ROAD])
            ? StationSources.blueprintWalkableSet(this.room)
            : null;
        const struct = this.pos.findClosestByPath(FIND_STRUCTURES, {
            filter: (e: any) => e.structureType === STRUCTURE_ROAD && e.hits / e.hitsMax < 0.5
                && (!plannedRoad || plannedRoad.has(e.pos.x + ":" + e.pos.y)),
            range: 3,
        });
        if (struct) return this.addTaskAndExec(UtilsTask.task(struct, "repairWall"));
        if (mainRoom && mainRoom.storage && mainRoom.storage.my) return this.fillAll(mainRoom.storage);
        else if (mainRoom && mainRoom.my && mainRoom.level < 8) return this.addTaskAndExec(UtilsTask.task(mainRoom.controller, "upgradeWithEnergy"));
    }
};

/** 拆建筑收能量：不在范围内就贴过去；2 格内且上次卡住（lastPos.time==2）则 pop 任务，每 3 tick 放开拉动。 */
(Creep.prototype as any).collectStructEnergy = function (this: any): void {
    const obj = this.lastTaskObj();
    if (!obj || this.storeFull()) return this.popTask();
    if (this.dismantle(obj) === ERR_NOT_IN_RANGE) {
        this.moveTo(obj);
        if (obj.pos.inRangeTo(this, 2) && this.memory.lastPos && this.memory.lastPos.time === 2) {
            return this.popTask();
        }
    }
    if (this.ticksToLive % 3 === 0) this.memory.dontPullMe = false;
};

/** 回主房续命：同一 spawn 只续一次（_renew_used），贴身后 renew 失败即 pop 并转发能量，每 3 tick 放开拉动。 */
(Creep.prototype as any).renewWithEnergy = function (this: any): void {
    const obj = this.lastTaskObj();
    if (!obj || obj._renew_used) return this.popTask().execLastTask();
    if (obj) obj._renew_used = true;
    if (!this.pos.isNearTo(obj)) {
        this.moveTo(obj);
    } else {
        if (obj.renewCreep(this) !== OK) this.popTask().execLastTask();
        this.transfer(obj, RESOURCE_ENERGY);
    }
    this.memory.dontPullMe = this.ticksToLive % 3 === 0;
};

/** 升控制器：没能量就 pop，3 格内远程升级；能量耗尽或主房控制器被封锁（upgradeBlocked）时 pop 回退上一任务。 */
(Creep.prototype as any).upgradeWithEnergy = function (this: any): void {
    if (this.store[RESOURCE_ENERGY] === 0) {
        return this.popTask();
    }
    const obj = this.lastTaskObj();
    const code = this.upgradeController(obj);
    if (code === ERR_NOT_IN_RANGE) {
        this.moveTo(obj, { range: 3 });
    }
    if (this.store[RESOURCE_ENERGY] === 0 || this.mainRoom().controller.upgradeBlocked) {
        this.popTask().execLastTask();
    }
    if (this.ticksToLive % 3 === 0) this.memory.dontPullMe = false;
};

const pro = {
    /**
     * 每 tick 派发（taskDispatchThrottle 为 true 时每 10 tick 才跑）：房内敌方建筑清零即删旗；
     * 否则按旗名第 4 段（缺省 1）补清理工，体型取 StationWork 中档 worker，任务为旗上的
     * cleanBuild + registerCleanBuild。
     */
    exec(): void {
        if (global.taskDispatchThrottle !== false && Game.time % 10 !== 0) return;
        if (!ManagerFlags.hasPrefix(CLEAN_BUILD_FLAG_PREFIX)) return;
        ManagerFlags.getFlagsByPrefix(CLEAN_BUILD_FLAG_PREFIX).forEach((flag: any) => {
            if (flag.room && flag.room.my && flag.room.find(FIND_HOSTILE_STRUCTURES).length === 0) { // 全部清理完毕
                return flag.remove();
            }

            if (!flag._creeps) flag._creeps = [];
            const workerCount = parseInt(flag.getNameSplit()[3], 10) || 1;
            if (flag._creeps.length < workerCount) {
                const body = StationWork.getMiddleLevelWorkerBodyConfig(flag.getRoom(2));
                StationHive.trySpawn(flag.getRoom(2), flag.getRoomName(), body, "cleanBuild", [UtilsTask.taskFlag(flag, "cleanBuild", "registerCleanBuild")]);
            }
        });
    },
};

global.StrategyCleanBuild = pro;

export { pro as cleanBuild };
