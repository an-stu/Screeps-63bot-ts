/**
 * factory 用 powerCreep（操作员）策略（原 modules/strategy_factoryPowerCreep.js）。
 *
 * 1~5 级的 PC 管理：Operator Factory level = OP + F + level，
 * creepName = "OPF"+level（例如 OPF1/OPF2），由 `OPF_x` 旗标指定目标房。
 */

const pro = {
    /** 取该房的工厂 PC（按 `OPF_x` 旗标名找 Game.powerCreeps）。 */
    getPowerCreep(room: any, flag?: any): any {
        if (!flag) flag = ManagerFlags.getFlagsByPrefix("OPF").filter((e: any) => e.pos.roomName == room.name).head();
        if (flag) {
            const pc = Game.powerCreeps[flag.getNameSplit()[1]];
            if (!pc || !pc.ticksToLive || LOCAL_SHARD_NAME != (pc.shard || LOCAL_SHARD_NAME)) return undefined;
            return pc;
        }
        return undefined;
    },

    /** PC 当前 OPERATE_FACTORY 的等级（未获取该 power 时 undefined）。 */
    getPowerFactoryLevel(room: any, flag?: any): number | undefined {
        const pc = pro.getPowerCreep(room, flag);
        if (!pc) return undefined;
        const power = pc.powers[PWR_OPERATE_FACTORY];
        if (power) return power.level;
        return undefined;
    },

    execRoom(flag: any): void {
        // 提示日志按旗节流（每 300 tick 一条）：房间失视野/RCL<8 期间这些分支每 3 tick
        // 刷一条，无限刷屏烧 CPU。
        const hint = (msg: string): void => {
            if (Game.time - (flag.memory.lastHintTick || 0) > 300) {
                flag.memory.lastHintTick = Game.time;
                Logger.log("FactoryPC", flag.name + ": " + msg);
            }
        };
        const room = flag.room;
        if (!room || !room.my) return hint("不是自己的房间");
        if (!room.powerSpawn) return hint("没有 PowerSpawn");
        const pc = Game.powerCreeps[flag.getNameSplit()[1]];
        if (!pc) return hint("没有创建 PowerCreep");
        // spawnCooldownTime is the timestamp when spawning becomes available.
        if (!pc.ticksToLive && (!pc.spawnCooldownTime || pc.spawnCooldownTime <= Date.now())) {
            pc.spawnPowerCreep(room.powerSpawn, "OPF", flag.pos.roomName);
        }
        if (!pc.ticksToLive) return;
        // 先把免费的 ops 生成用了（瞬时、不占任务栈）：ops 归零的 PC 多半就是因为
        // 所在房 ops < 200、needGetOps 永远轮不到，而 GENERATE_OPS 本可白产。
        if (pc.needGenerateOps()) pc.generateOps();
        const mainRoom = pc.mainRoom();
        if (!mainRoom) return;
        // needPower 纯读；会改任务栈的停车抢占分支要么提前 return、要么不进 isFree 链。
        const factoryNeedsPower = !!(global.StationFactory && mainRoom.factory
            && pc.powers[PWR_OPERATE_FACTORY] && StationFactory.needPower(mainRoom));
        // 工厂卡在 produce + !powered 时 PC 可能正停在 goToNearPop 上，导致 needPower
        // 永远轮不到。停车可以稍后再做，先把工厂的电补上（E53S21 曾 16k tick 不推进）。
        if (factoryNeedsPower) {
            const head = pc.headTask && pc.headTask();
            if (head && head.taskName == "goToNearPop") {
                pc.popTask();
                if (pc.isFree()) {
                    pc.addTask(UtilsTask.task(mainRoom.factory, "OpFactory"));
                    return;
                }
            }
        }
        if (pc.isFree()) {
            let obj: any = undefined;
            if (pc.needRenewInRoom()) pc.addRenewMainRoomTask();
            else if (pc.needGetOps()) pc.getRoomOps();
            else if ((obj = pc.needOpExt())) pc.addTask(UtilsTask.task(obj, "OpExt"));
            else if (mainRoom.storage && (obj = pc.needOpStorage(mainRoom.storage))) pc.addTask(UtilsTask.task(obj, "OpStorage"));
            else if ((obj = pc.needOpSource())) pc.addTask(UtilsTask.task(obj, "OpSource"));
            else if ((obj = pc.needOpSpawn())) pc.addTask(UtilsTask.task(obj, "OpSpawn"));
            else if ((obj = pc.needOpTower())) pc.addTask(UtilsTask.task(obj, "OpTower"));
            else if (factoryNeedsPower) pc.addTask(UtilsTask.task(mainRoom.factory, "OpFactory"));
            else if ((obj = pc.needOpPowerSpawn())) pc.addTask(UtilsTask.task(obj, "OpPowerSpawn"));
            else if ((obj = pc.needOpMineral())) pc.addTask(UtilsTask.task(obj, "OpMineral"));
            else if (pc.needSaveOps()) pc.saveRoomOps();
            else if (Game.time % 60 == 0 || (pc.room as any).getHostileCreeps().length) {
                const obj2 = mainRoom.storage || mainRoom.terminal || mainRoom.powerSpawn;
                if (obj2) pc.addTask(UtilsTask.task(obj2, "goToNearPop"));
            }
        }
    },

    exec(): void {
        if (global.taskDispatchThrottle !== false && Game.time % 3 != 0) return;
        ManagerFlags.getFlagsByPrefix("OPF").forEach((flag: any) => HelperError.catchError(() => pro.execRoom(flag)));
    },
};

global.StrategyFactoryPowerCreep = pro;

export { pro as strategyFactoryPowerCreep };
