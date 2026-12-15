/**
 * 侦察策略（原 modules/strategy_scouter.js，global.StrategyScouter）。
 *
 * 处理 `moveto_xxx_minTime` 旗标：给目标房派一只只需 MOVE 的 scouter 走过去。
 * 远程旗标必须用默认档（7 / minLevel 4）找孵化房，否则非己方房的旗标永远派不出。
 */

/** spawning 时记录旗标的 spawnTime，用于按旗标名里的 minTime 控制重派间隔。 */
Creep.prototype.registerMoveTo = function (this: any): void {
    if (this.spawning) {
        const flag = this.headTaskFlag();
        if (flag) flag.memory.spawnTime = Game.time;
    }
};

/** scouter 主循环：走到旗标所在格后交还任务。 */
Creep.prototype.moveto = function (this: any): void {
    const obj = this.headTaskFlag();
    if (obj && !this.pos.isEqualTo(obj)) {
        this.goTo(obj);
    } else if (!obj) {
        this.popTask();
    }
};

const pro = {
    exec(): void {
        if (global.taskDispatchThrottle !== false && Game.time % 3 !== 0) return;
        if (!ManagerFlags.hasPrefix("moveto")) return;
        ManagerFlags.getFlagsByPrefix("moveto").forEach((flag: any) => {
            let spawnRoom: any;
            if (Game.rooms[flag.getRoomName()] && Game.rooms[flag.getRoomName()].my) {
                spawnRoom = Game.rooms[flag.getRoomName()];
            } else {
                // 远程旗标必须用默认档（7，minLevel 4）：(room, 1) 会让
                // getClosestSpawnRoom 的 while(level>=minLevel) 一次都不跑，
                // 非己方房的 moveto 旗标永远派不出 scouter（2026-12-04 修）。
                spawnRoom = StationHive.getClosestSpawnRoom(flag.pos.roomName);
            }
            if (!spawnRoom) return;
            const scouter = spawnRoom.creeps("scouter", false)
                .filter((e: any) => e.headTaskFlag() && e.headTaskFlag().name === flag.name).head();
            // 旗标名 `moveto_x_<minTime>`：距上次孵化不足 minTime 就不重派。
            const nameSplit = flag.name.split("_");
            let minTime = 0;
            if (nameSplit.length >= 3) minTime = parseInt(nameSplit[2], 10);
            if (!scouter && Game.time - (flag.memory.spawnTime || 0) > minTime) {
                const tasks = [UtilsTask.taskFlag(flag, "moveto", "registerMoveTo")];
                // spawnFailure 是同 tick 粘滞标记：economy pass 里任何一次失败尝试
                // 都会把它置真，把排在后面的 scouter 静默吞掉（2026-12-04 实测）。
                spawnRoom.spawnFailure = false;
                StationHive.trySpawn(spawnRoom, spawnRoom.name, [MOVE], "scouter", tasks);
            }
        });
    },
};

global.StrategyScouter = pro;

export { pro as strategyScouter };
