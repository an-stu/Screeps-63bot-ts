/**
 * factory 用 powerCreep（操作员）策略（原 modules/strategy_factoryPowerCreep.js）。
 *
 * 1~5 级的 PC 管理：Operator Factory level = OP + F + level，
 * creepName = "OPF"+level（例如 OPF1/OPF2），由 `OPF_x` 旗标指定目标房。
 */

/** 判断一个 powerSpawn 是否是目标房当前可用的自有 PowerSpawn。 */
function ownedPowerSpawn(powerSpawn: any, roomName: string): boolean {
    if (!powerSpawn || powerSpawn.my === false) return false;
    if (powerSpawn.structureType && typeof STRUCTURE_POWER_SPAWN !== "undefined"
        && powerSpawn.structureType !== STRUCTURE_POWER_SPAWN) return false;
    if (powerSpawn.room?.my === false || (powerSpawn.room?.name && powerSpawn.room.name !== roomName)) return false;
    return typeof powerSpawn.isActive !== "function" || powerSpawn.isActive();
}

/**
 * 校验一个 OPF 旗标与目标房的 PowerCreep / PowerSpawn 是否配套，返回上下文。
 * 旗标名、PC 名/角色/房间、分片、主房、双方 powerSpawn 都必须一致。
 */
function opfContext(flag: any): { pc: any; room: any; powerSpawn: any; roomName: string } | undefined {
    const parts = typeof flag?.getNameSplit === "function" ? flag.getNameSplit() : null;
    if (!Array.isArray(parts) || parts[0] !== "OPF" || !parts[1]
        || (flag.name && !["OPF" + parts[1], "OPF_" + parts[1]].includes(flag.name))) return;
    const pc: any = (Game.powerCreeps as any)?.[parts[1]];
    if (!pc || pc.my === false || (pc.name && pc.name !== parts[1])
        || (pc.memory?.role && pc.memory.role !== "OPF")) return;

    const flagRoom = flag.room;
    const roomName: string = flag.pos?.roomName || flagRoom?.name;
    if (!roomName || flagRoom?.my !== true || (flagRoom.name && flagRoom.name !== roomName)
        || (pc.memory?.roomName && pc.memory.roomName !== roomName)) return;

    const localShard = Game.shard?.name
        || (typeof LOCAL_SHARD_NAME !== "undefined" ? LOCAL_SHARD_NAME : undefined);
    const pcShard = pc.shard
        || (typeof LOCAL_SHARD_NAME !== "undefined" ? LOCAL_SHARD_NAME : localShard);
    if (localShard && pcShard && localShard !== pcShard) return;

    const room = pc.ticksToLive
        ? (typeof pc.mainRoom === "function" ? pc.mainRoom() : undefined)
        : ((typeof pc.mainRoom === "function" && pc.mainRoom()) || flagRoom);
    if (!room || room.my === false || (room.name && room.name !== roomName)) return;
    const powerSpawn = room.powerSpawn;
    const flagPowerSpawn = flagRoom.powerSpawn;
    if (!ownedPowerSpawn(powerSpawn, roomName) || !ownedPowerSpawn(flagPowerSpawn, roomName)
        || (powerSpawn.id && flagPowerSpawn.id && powerSpawn.id !== flagPowerSpawn.id)) return;
    return { pc, room, powerSpawn, roomName };
}

/** 把唯一一条 renewMainRoom 任务压到任务栈末尾（已在末尾则不重复加）。 */
function queueRenewal(pc: any): void {
    pc.memory ||= {};
    if (!Array.isArray(pc.memory.tasks)) pc.memory.tasks = [];
    const tasks: any[] = pc.memory.tasks;
    const renewals = tasks.filter(task => task?.taskName === "renewMainRoom").length;
    if (renewals === 1 && tasks[tasks.length - 1]?.taskName === "renewMainRoom") return;
    if (renewals) pc.memory.tasks = tasks.filter(task => task?.taskName !== "renewMainRoom");
    pc.addRenewMainRoomTask();
}

/** MIN_CPU 下任务循环暂停：就地执行 renew / moveTo，不往栈里塞爬不动的续命任务。 */
function renewDuringMinCpu(pc: any, powerSpawn: any): void {
    // 普通 PowerCreep 任务循环在 MIN_CPU 下暂停：可恢复的工作留在栈上，
    // 但不排它执行不了的续命任务。
    if (pc.memory?.tasks?.some((task: any) => task?.taskName === "renewMainRoom"))
        pc.memory.tasks = pc.memory.tasks.filter((task: any) => task?.taskName !== "renewMainRoom");
    if (pc.pos?.isNearTo?.(powerSpawn) && typeof pc.renew === "function") {
        const result = pc.renew(powerSpawn);
        if (result !== ERR_NOT_IN_RANGE) return;
    }
    pc.moveTo?.(powerSpawn, { reusePath: 25 });
}

const pro = {
    /** 取该房的工厂 PC（按 `OPF_x` 旗标名找 Game.powerCreeps）。 */
    getPowerCreep(room: any, flag?: any): any {
        if (!flag) flag = ManagerFlags.getFlagsByPrefix("OPF").filter((e: any) => e.pos.roomName === room.name).head();
        if (flag) {
            const pc = Game.powerCreeps[flag.getNameSplit()[1]];
            if (!pc || !pc.ticksToLive || LOCAL_SHARD_NAME !== (pc.shard || LOCAL_SHARD_NAME)) return undefined;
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
        const context = opfContext(flag);
        if (!context) return hint("OPF 旗子与本房 PowerCreep/PowerSpawn 不匹配");
        const { pc, room: mainRoom, powerSpawn, roomName } = context;
        const evacuating = !!global.StationDefense?.nukeEvacActive?.(mainRoom);
        // spawnCooldownTime 是下次可孵化的时间戳。
        if (!pc.ticksToLive) {
            if (!evacuating && (!pc.spawnCooldownTime || pc.spawnCooldownTime <= Date.now()))
                pc.spawnPowerCreep(powerSpawn, "OPF", roomName);
            return;
        }
        // 续命优先于停车、取 ops 和一切普通 power 工作。普通模式把一条可续的任务推到栈顶；
        // MIN_CPU 下 execLastTask 暂停，就地执行 intent。
        if (!evacuating && typeof pc.needRenewInRoom === "function" && pc.needRenewInRoom()) {
            if (typeof MIN_CPU !== "undefined" && MIN_CPU) renewDuringMinCpu(pc, powerSpawn);
            else queueRenewal(pc);
            return;
        }
        // MIN_CPU 暂停 PC 任务执行器：直接维护 storage，不覆盖挂起的
        // source/boost 任务或撤离指令。
        if (global.MIN_CPU && Game.shard?.name === "shard3" && !evacuating
            && mainRoom.storage && pc.needOpStorage?.(mainRoom.storage)) {
            const storage = mainRoom.storage;
            if (pc.pos.inRangeTo(storage, 3)) pc.usePower(PWR_OPERATE_STORAGE, storage);
            else pc.moveTo(storage, { range: 3, reusePath: 15, maxRooms: pc.room.name === mainRoom.name ? 1 : 2 });
            return;
        }
        // 先把免费的 ops 生成用了（瞬时、不占任务栈）：ops 归零的 PC 多半就是因为
        // 所在房 ops < 200、needGetOps 永远轮不到，而 GENERATE_OPS 本可白产。
        if (pc.needGenerateOps()) pc.generateOps();
        if (mainRoom.name === "W31N55" && Game.shard?.name === "shard3"
            && pc.serviceReliefSpawn?.(mainRoom)) return;
        // needPower 纯读；要求 PC 当前真能放技能（ops>=100 且冷却为 0），避免无 ops/冷却中空抢 goToNearPop
        const opfPower = pc.powers[PWR_OPERATE_FACTORY];
        const factoryNeedsPower = !!(global.StationFactory && mainRoom.factory
            && opfPower && !opfPower.cooldown && (pc.store[RESOURCE_OPS] || 0) >= (POWER_INFO[PWR_OPERATE_FACTORY]?.ops || 100)
            && StationFactory.needPower(mainRoom));
        // 工厂卡在 produce + !powered 时 PC 可能正停在 goToNearPop 上，导致 needPower
        // 永远轮不到。停车可以稍后再做，先把工厂的电补上（E53S21 曾 16k tick 不推进）。
        if (factoryNeedsPower) {
            const head = pc.headTask && pc.headTask();
            if (head && head.taskName === "goToNearPop") {
                pc.popTask();
                if (pc.isFree()) {
                    pc.addTask(UtilsTask.task(mainRoom.factory, "OpFactory"));
                    return;
                }
            }
        }
        if (pc.isFree()) {
            let obj: any;
            if (pc.needGetOps()) pc.getRoomOps();
            else if (mainRoom.storage && (obj = pc.needOpStorage(mainRoom.storage))) pc.addTask(UtilsTask.task(obj, "OpStorage"));
            else if (factoryNeedsPower) pc.addTask(UtilsTask.task(mainRoom.factory, "OpFactory"));
            else if ((obj = pc.needOpExt())) pc.addTask(UtilsTask.task(obj, "OpExt"));
            else if ((obj = pc.needOpSource())) pc.addTask(UtilsTask.task(obj, "OpSource"));
            else if ((obj = pc.needOpSpawn())) pc.addTask(UtilsTask.task(obj, "OpSpawn"));
            else if ((obj = pc.needOpTower())) pc.addTask(UtilsTask.task(obj, "OpTower"));
            else if ((obj = pc.needOpPowerSpawn())) pc.addTask(UtilsTask.task(obj, "OpPowerSpawn"));
            else if ((obj = pc.needOpMineral())) pc.addTask(UtilsTask.task(obj, "OpMineral"));
            else if ((obj = pc.needOpLab())) pc.addTask(UtilsTask.task(obj, "OpLab"));
            else if (pc.needSaveOps()) pc.saveRoomOps();
            else if (Game.time % 60 === 0 || (pc.room as any).getHostileCreeps().length) {
                const obj2 = mainRoom.storage || mainRoom.terminal || mainRoom.powerSpawn;
                if (obj2) pc.addTask(UtilsTask.task(obj2, "goToNearPop"));
            }
        }
    },

    exec(): void {
        if (global.taskDispatchThrottle !== false && Game.time % 3 !== 0) return;
        ManagerFlags.getFlagsByPrefix("OPF").forEach((flag: any) => HelperError.catchError(() => pro.execRoom(flag)));
    },
};

global.StrategyFactoryPowerCreep = pro;

export { pro as strategyFactoryPowerCreep };
