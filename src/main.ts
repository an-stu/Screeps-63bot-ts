/**
 * 入口模块（原 modules/main.js）。
 *
 * Screeps 每 tick 调用这里导出的 `loop()`：初始化管理器 → 执行各策略/房间 pass →
 * 逐 creep 执行任务栈 → 收尾（CPU 遥测、codeHealth、Memory.stats）。
 * 加载顺序由 `./mount` 负责（对应原 main_mount.js）。
 */
import { canRunColdOptional, profileColdLoop } from "./core/coldBoot";
import "./mount";
import { betterMoveApi } from "./core/betterMove";

/** CPU 相位采样间隔（tick）。 */
const CPU_PROFILE_INTERVAL = 97;
/** 可选项错峰偏移，避免多个低频任务撞在同一 tick。 */
const OPTIONAL_CPU_OFFSETS = { marketAutoBuy: 19, autoPlanner: 7, visual: 3 };
/**
 * Power creep 每 tick 执行（0.78.184 取消节流）。
 *
 * 历史：最初隔 tick 执行省 ~0.5 CPU/tick，后来加到 3。但 3-tick 节流让 PC 移动
 * 速度降到 1/3 —— PWR_REGEN_SOURCE 的 PC 从 powerSpawn 走到 source（~20 格）
 * 需要 60 tick，而 OP_SOURCE_WAIT_TIME 只给 50 tick 提前量 ⇒ 每次换代必然
 * ~10 tick 的 buff 空档（W26N59 双源 REGEN 覆盖率 <97%）。
 * 取消节流的代价 ≈ 0.85 CPU/tick（12 只 PC，含移动与冷却检查），远低于 2× 源产收益。
 */
const POWER_CREEP_TICK_INTERVAL = 1;

function shouldRunPowerCreeps(): boolean {
    return Game.time % POWER_CREEP_TICK_INTERVAL === 0;
}

function isShard3OptionalCpuPauseActive(): boolean {
    return Game.shard?.name === "shard3" && (MIN_CPU || Game.cpu.bucket < 5000);
}

function runningResourceMission(creep: any): boolean {
    if (Game.shard?.name !== "shard3") return false;
    const role = creep.memory?.role;
    return role === "harDeposits" || role === "carrierDeposits" || role === "depositDefender"
        || role === "depositRangedGuard" || role === "PBer" || role === "PBCarrier";
}

function resumeResourceMission(creep: any): void {
    const task = creep.lastTask?.();
    if (task?.taskName === "doNothing" && task.waitForOptionalCpu === true) creep.popTask();
}

function shouldRunShard3AutoBuy(): boolean {
    return !isShard3OptionalCpuPauseActive() || Math.floor(Game.time / 100) % 3 === 0;
}

/** 每 tick 的 Game 对象快照缓存（避免重复 Object.values）。 */
/**
 * 核弹撤离统一扫描（v0.78.580）：策略阶段的意图先落地，这里再对**所有**活着的
 * 单位（creep + 已孵化的 PC）跑一次撤离动作，且不受角色/CPU 节流限制 ——
 * 落地会把整房单位直接抹掉，这是保命动作，必须每次都在普通任务之前执行。
 * 处理过的单位打上 `_nukeEvacHandled = Game.time`，后面不再执行普通任务。
 */
function evacuateNukeRooms(objects: { rooms: any[]; creeps: any[]; powerCreeps: any[] }): void {
    if (!(Game as any)._nukeEvacuationSweep) return;
    const evacuate = (unit: any): void => { StationDefense.nukeEvacTick(unit); };
    HelperError.runEach(objects.creeps, evacuate);
    HelperError.runEach(objects.powerCreeps, (unit: any) => unit.ticksToLive && evacuate(unit));
}

function getTickObjects(): { rooms: any[]; creeps: any[]; powerCreeps: any[] } {
    const game: any = Game;
    if (!game._coreObjects) {
        game._coreObjects = {
            rooms: Object.values(Game.rooms),
            creeps: Object.values(Game.creeps),
            powerCreeps: Object.values(Game.powerCreeps),
        };
    }
    return game._coreObjects;
}

/**
 * 每 tick 决定哪些爬执行任务。
 *
 * ⚠️ upgrader **不在这里节流**（用户 2026-10-19）：「在位肯定要工作 —— 能量低 /
 * 快降级是不派 upgrader，不是暂停工作」。station_upgrade 本来就有完整的 spawn 闸门，
 * 这里再按住只会让已付的孵化能量与 1500 tick 寿命白白搁置（W33N53 实测被冻住）。
 * bucket 极低时的 MIN_CPU 紧急路径仍走 ROLE_PRIORITY，那是 CPU 保命，与本条无关。
 */
function shouldRunCreep(creep: any): boolean {
    // Dispatch has already run. Skip empty carrier stacks in quiet owned
    // rooms on every shard3 bucket level: when the bucket recovers above 5000
    // (~24 idle carriers) each first action still costs ~0.2 CPU/tick, which
    // used to immediately drain the bucket again. Preserve traffic clearance
    // and all safety overrides.
    if (Game.shard.name === "shard3" && creep.memory.role === "carrier"
        && creep.memory.tasks?.length === 0 && !creep.memory.dontPullMe && !creep.memory._w31SafeZonePullState
        && creep.room?.my && creep.room.name === creep.memory.roomName
        && creep.room._siegeTick === Game.time && !creep.room._siege
        && !creep.room.memory.stationUpgrade?.transitTiles && !creep.room.memory.stationUpgrade?.deliveryPosition
        && (Game.time + creep.room.hashCode()) % 10 !== 0) return false;
    return true;
}

/** shard3 完全不兑换 pixel（保留满桶做 20 CPU 的缓冲）；其他 shard 满桶即兑。 */
function shouldExchangePixel(): boolean {
    return Game.shard.name !== "shard3";
}

/** 执行 WAKE_TASK 队列里的命令行任务（每个任务可带 sleep / tryTime）。 */
function executeWakeTasks(): void {
    const wakeTasks: any = global.WAKE_TASK;
    for (const name in wakeTasks) {
        const wakeTask = wakeTasks[name];
        if (wakeTask.sleep > 1 && Game.time % wakeTask.sleep !== 0) continue;
        if (!wakeTask.tryTime || !wakeTask.task || wakeTask.tryTime < 0) {
            delete wakeTasks[name];
            continue;
        }
        HelperError.catchError(() => {
            const result = wakeTask.task(wakeTask);
            Logger.log("Core", name, result);
            if (result) wakeTask.tryTime--;
            if (result === "done") delete wakeTasks[name];
        }, name);
    }
}

/**
 * 写 codeHealth：每 20 tick 一份健康快照，每 100 tick 扫一遍「任务处理器缺失」。
 *
 * 相位采样（97 tick）与快照（20 tick）错位，所以先把本 tick 的相位落盘，
 * 否则 phases 只能每 lcm(97,20)=1940 tick 才更新一次。
 */
function updateCodeHealth(): void {
    const game: any = Game;
    if (game._coreCpuProfile) {
        Memory.codeHealth = Memory.codeHealth || {};
        Memory.codeHealth.phases = game._coreCpuProfile;
    }
    if (Game.time % 20 !== 0) return;
    const previousHealth: any = Memory.codeHealth || {};
    // 只保留最新的失败信息，且 5000 tick 后自动清掉，避免序列化的错误栈无限长大
    if (previousHealth.lastErrorTick && Game.time - previousHealth.lastErrorTick > 5000) {
        delete previousHealth.lastError;
        delete previousHealth.lastErrorTick;
        delete previousHealth.errorCount;
    }
    let missingTaskHandlers = previousHealth.missingTaskHandlers || {};
    // 纯诊断扫描：100 tick 的粒度足够发现部署后缺模块的问题
    if (Game.time % 100 === 0) {
        missingTaskHandlers = {};
        const objects = getTickObjects();
        const units = objects.creeps.concat(objects.powerCreeps.filter((e: any) => e.ticksToLive));
        for (const unit of units) {
            for (const task of unit.memory.tasks || []) {
                if (task && task.taskName && typeof unit[task.taskName] != "function") {
                    missingTaskHandlers[task.taskName] = (missingTaskHandlers[task.taskName] || 0) + 1;
                }
            }
        }
    }
    const objects = getTickObjects();
    // 源容器积压监控：满格源容器持续 ≥ 半数说明 link/carrier 链路有瓶颈
    let fullConts = 0;
    let totalConts = 0;
    objects.rooms.filter((e: any) => e.my && e.level >= 6 && Memory.rooms[e.name]
        && Memory.rooms[e.name][StationSources.stationName]).forEach((room: any) => {
        _.values(Memory.rooms[room.name][StationSources.stationName]).forEach((d: any) => {
            const c: any = Game.getObjectById(d.container as any);
            if (c) {
                totalConts++;
                if (c.store[RESOURCE_ENERGY] >= 1900) fullConts++;
            }
        });
    });
    Memory.codeHealth = Object.assign(previousHealth, {
        time: Game.time,
        version: RUNTIME_PROFILE.version,
        cpu: Game.cpu.getUsed(),
        averageCpu: HelperCpuUsed.average(HelperCpuUsed.cpu, 20),
        bucket: Game.cpu.bucket,
        cpuMode: { save: isSaveCpu, dispatchThrottle: taskDispatchThrottle, minCpu: MIN_CPU },
        creeps: objects.creeps.length,
        powerCreeps: objects.powerCreeps.filter((e: any) => e.ticksToLive).length,
        upgraderInterval: 1,
        fullSourceContainers: fullConts,
        totalSourceContainers: totalConts,
        missingTaskHandlers,
        phases: game._coreCpuProfile || previousHealth.phases || {},
    });
    // 一次性清掉历史遗留的两份重复副本，避免老内存继续占体积
    const health: any = Memory.codeHealth;
    delete health.cpuLongTerm;
    delete health.moduleCpu;
}

const pro: any = {
    init(): void {
        // MIN_CPU 滞回：进入 <2000、退出 ≥2400。原来无滞回时 bucket 在 2000 线上
        // 逐 tick 翻转（实测 1997↔2005），角色过滤/经济间隔随 tick 抖动。
        if (Game.shard?.name === "shard2") {
            global.isSaveCpu = false;
            MIN_CPU = false;
            global.MIN_CPU = false;
            taskDispatchThrottle = false;
            if (Memory.mincpu) delete Memory.mincpu;
            const cf = Memory.cpuFeatures || (Memory.cpuFeatures = {});
            for (const k of Object.keys(CPU_FEATURES)) cf[k] = true;
        } else {
            MIN_CPU = isSaveCpu && (!!Memory.mincpu || (MIN_CPU ? Game.cpu.bucket < 2400 : Game.cpu.bucket < 2000));
            taskDispatchThrottle = isSaveCpu && Memory.taskDispatchThrottle !== false;
        }
        if (MIN_CPU && Game.time % 100 === 0) Logger.log("Core", "warning : min cpu on");
        const objects = getTickObjects();
        if (global.StationDefense && typeof StationDefense.prepareNukeEvacuation === "function") {
            (Game as any)._nukeEvacuationSweep = StationDefense.prepareNukeEvacuation(objects.rooms);
        }
        objects.rooms.forEach((room: any) => room.used = {});
        if (global.ManagerCrossShard && isCpuFeatureEnabled("crossShard")) HelperError.catchError(() => ManagerCrossShard.init());
        if (global.ManagerMissions) HelperError.catchError(() => ManagerMissions.init()); // 依赖 ManagerCrossShard
        HelperError.catchError(() => ManagerCreeps.init());
        HelperError.catchError(() => ManagerRooms.init());
        HelperError.catchError(() => ManagerFlags.init());
        if (global.StrategyDeposits && isCpuFeatureEnabled("deposits") && ManagerFlags.hasPrefix("deposit")) {
            HelperError.catchError(() => StrategyDeposits.cleanFlag(), "depositFlagCleanup");
        }
    },

    exec(): void {
        const objects = getTickObjects();
        const game: any = Game;
        const cpuProfile = game._coreCpuProfile;
        let phaseStart = cpuProfile ? Game.cpu.getUsed() : 0;
        HelperError.runEach(objects.creeps, (e: any) => e.execRegFun());
        // power creep 的 task 也只在非低桶时跑：它们等的是分钟级技能冷却，
        // 而实测 power:OPF 单项 ~1~2 CPU/tick。
        if (!MIN_CPU && shouldRunPowerCreeps()) {
            HelperError.runEach(objects.powerCreeps, (e: any) => e.ticksToLive && e.execRegFun());
        }
        if (cpuProfile) {
            cpuProfile.registration = Game.cpu.getUsed() - phaseStart;
            phaseStart = Game.cpu.getUsed();
        }

        // ── 出击 ──
        if (global.teamL2 && isCpuFeatureEnabled("combat") && ManagerFlags.hasAnyPrefix(["teamL1", "teamL2", "teamL4"])) {
            HelperError.catchError(() => teamL2.exec());
        }
        if (global.StrategyAtkl2 && isCpuFeatureEnabled("combat") && ManagerFlags.hasPrefix("l2")) {
            HelperError.catchError(() => StrategyAtkl2.exec());
        }
        // RaL teams 属于进攻行为，必须受 combat 开关约束（紧急停战不该继续排队出兵）
        if (global.TeamRaL1 && isCpuFeatureEnabled("combat")
            && ManagerFlags.hasAnyPrefix(["raL1", "raL2", "raL3", "raL4", "raL5", "raL7"])) {
            HelperError.catchError(() => TeamRaL1.exec());
        }
        // 跨片 RaL 旗在目标片，只在源片排队孵化：combat 关了但 crossShard 开着仍要活着
        if (global.TeamRaL1 && !isCpuFeatureEnabled("combat") && isCpuFeatureEnabled("crossShard")
            && ManagerFlags.hasAnyPrefix(["raL1", "raL2", "raL3", "raL4", "raL5", "raL7"])) {
            HelperError.catchError(() => TeamRaL1.execCrossShard());
        }
        if (global.WarDefenseCore && isCpuFeatureEnabled("combat") && ManagerFlags.hasAnyPrefix(["defense", "defenseAH", "defenseRA"])) {
            HelperError.catchError(() => WarDefenseCore.exec());
        }
        if (global.WarPowerCreepOperator && isCpuFeatureEnabled("combat") && ManagerFlags.hasAnyPrefix(["disCtrl", "OPSCarry", "PCAtk", "showDisSpawn"])) {
            HelperError.catchError(() => WarPowerCreepOperator.exec());
        }
        // 跨片 T3 RA 驻守由 Memory.crossShardGarrisons 显式开启
        if (global.CrossShardGarrison && isCpuFeatureEnabled("crossShard") && Memory.crossShardGarrisons) {
            HelperError.catchError(() => CrossShardGarrison.exec());
        }
        if (global.RaL6Keeper && isCpuFeatureEnabled("crossShard")) HelperError.catchError(() => RaL6Keeper.exec(), "raL6Keeper");

        // ── 配置资源 ──
        const warTeamEnabled = global.WarTeamFlag && isCpuFeatureEnabled("combat")
            && ManagerFlags.hasAnyPrefix(["f4team", "f2team", "spawnTeam", "target", "team", "r4", "r1", "a4", "a2", "w2"]);
        if (warTeamEnabled) HelperError.catchError(() => WarTeamFlag.exec());
        else if (global.StrategyPowerBank && isCpuFeatureEnabled("powerBank") && ManagerFlags.hasPrefix("spawnTeam")) {
            HelperError.catchError(() => StrategyPowerBank.execSpawnTeams());
        }
        if (global.WarAttackRoom && isCpuFeatureEnabled("combat") && ManagerFlags.hasPrefix("warAttackRoom")) {
            HelperError.catchError(() => WarAttackRoom.exec());
        }
        if (global.StrategyDismantleST) {
            HelperError.catchError(() => (global as any).StrategyDismantleST.exec(), "dismantleST");
        }
        if ((global as any).StrategyAutoRaid) {
            HelperError.catchError(() => (global as any).StrategyAutoRaid.exec(), "autoRaid");
        }
        if (cpuProfile) {
            cpuProfile.commands = Game.cpu.getUsed() - phaseStart;
            phaseStart = Game.cpu.getUsed();
        }
        // 本地 NPC 车队 salvage 派发必须排在经济 pass 之前：economy 的 spawn 会把这个
        // tick 的孵化名额占满（spawnFailure 粘滞），后面的 scouter/搬运工抢不到窗口
        if (global.StrategyNpcConvoy && typeof StrategyNpcConvoy.execLocal === "function") {
            HelperError.catchError(() => StrategyNpcConvoy.execLocal(), "npcConvoyLocal");
        }
        // 占领/援建爬的孵化也放在经济 pass **之前**（用户 2026-12-06 E41S19）：
        // 出兵房只有一个 spawn 时，economy 会在 claim 之前把空闲 spawn 全部占满，
        // claimer（3 部件、9 tick）连续 300+ tick 抢不到窗口，claim 看起来「没反应」。
        // claim 只在有 claim 旗时执行，平时零开销。
        if (global.StrategyClaim && isCpuFeatureEnabled("claim") && ManagerFlags.hasPrefix("claim")) {
            HelperError.catchError(() => StrategyClaim.exec(), "claim");
        }
        if (cpuProfile) {
            cpuProfile.roomDetails = {};
            HelperError.runEachProfiled(objects.rooms, (room: any) => ManagerRooms.exec(room),
                (room: any) => room.name, cpuProfile.roomDetails);
        } else {
            HelperError.runEach(objects.rooms, (room: any) => ManagerRooms.exec(room));
        }
        if (global.ResourceDispatch) HelperError.catchError(() => ResourceDispatch.admitSightings(), "resourceAdmission");
        if (cpuProfile) {
            cpuProfile.rooms = Game.cpu.getUsed() - phaseStart;
            phaseStart = Game.cpu.getUsed();
        }
        if (global.StrategyNpcConvoy && StrategyNpcConvoy.enabled()) {
            HelperError.catchError(() => StrategyNpcConvoy.exec());
        }
        if (global.StrategyNpcConvoy && Memory.npcConvoySalvage) {
            HelperError.catchError(() => StrategyNpcConvoy.execSalvage(), "npcConvoySalvage");
        }
        if (global.StrategyNpcConvoy && typeof StrategyNpcConvoy.execScoutWatch === "function") {
            HelperError.catchError(() => StrategyNpcConvoy.execScoutWatch(), "npcConvoyScout");
        }
        if (global.StrategyNpcConvoy && typeof StrategyNpcConvoy.execSalvageIntel === "function") {
            HelperError.catchError(() => StrategyNpcConvoy.execSalvageIntel(), "npcConvoyIntel");
        }
        // 蓝图渲染是用户用旗标显式触发的动作，放在 25-tick 自动规划之外
        if (global.ManagerAutoPlanner && Game.flags.showBlueprint) {
            HelperError.catchError(() => ManagerAutoPlanner.showRoom());
        }
        if (global.StationSources && Memory.visualOuterRoad) {
            HelperError.catchError(() => StationSources.drawOuterRoadDebug());
        }
        if (global.StrategyTradeCrossShard && isCpuFeatureEnabled("crossShard") && isCpuFeatureEnabled("crossShardTrade")) {
            HelperError.catchError(() => StrategyTradeCrossShard.exec());
        }
        if (global.StrategyClaimCrossShard && isCpuFeatureEnabled("crossShard")
            && isCpuFeatureEnabled("claimCrossShard") && ManagerFlags.hasPrefix("claimCrossShard")) {
            HelperError.catchError(() => StrategyClaimCrossShard.exec());
        }
        if (global.StrategyBuildCrossShard && isCpuFeatureEnabled("crossShard")
            && (Memory.crossShardBuild || Memory.crossShardBuilds)) {
            HelperError.catchError(() => StrategyBuildCrossShard.exec());
        }
        if (global.StrategyCrossShardSupply && isCpuFeatureEnabled("crossShard")) {
            HelperError.catchError(() => StrategyCrossShardSupply.exec(), "crossShardSupply");
        }
        if (global.StrategyCrossShardHaul && isCpuFeatureEnabled("crossShard") && Memory.crossShardHauls) {
            HelperError.catchError(() => StrategyCrossShardHaul.exec());
        }
        if (global.StrategyScouter && isCpuFeatureEnabled("scouter") && ManagerFlags.hasPrefix("moveto")) {
            HelperError.catchError(() => StrategyScouter.exec());
        }
        if (global.StrategyFactoryPowerCreep) HelperError.catchError(() => StrategyFactoryPowerCreep.exec());
        if (global.StrategyCleanBuild && isCpuFeatureEnabled("cleanBuild") && ManagerFlags.hasPrefix("cleanBuild")) {
            HelperError.catchError(() => StrategyCleanBuild.exec());
        }
        if (global.StrategyBlockRoom && isCpuFeatureEnabled("blockRoom") && ManagerFlags.hasPrefix("blockRoom")) {
            HelperError.catchError(() => StrategyBlockRoom.exec());
        }
        if (global.StationHive && typeof StationHive.runDeferredSpawns === "function") StationHive.runDeferredSpawns();
        if (cpuProfile) {
            cpuProfile.flagStrategies = Game.cpu.getUsed() - phaseStart;
            phaseStart = Game.cpu.getUsed();
        }

        // MIN_CPU 下按 ROLE_PRIORITY 过滤：只停被显式标成负数的角色。
        // 原写法 `ROLE_PRIORITY[role] > 0` 对未列出的角色是 undefined > 0 === false，
        // 会把 reserver / keeper / mineral carrier 等一起静默冻死（无任何日志）。
        // 基本规则是未列出的角色照常运行。
        // shard3 限制新开工，已出勤的资源爬继续执行原任务。
        // 保命移动：策略意图之后、普通任务之前，不受任何角色/CPU 节流。
        evacuateNukeRooms(objects);
        const activeCreeps = objects.creeps.filter((e: any) => {
            if (e._nukeEvacHandled === Game.time) return false;
            const mission = runningResourceMission(e);
            if (mission) resumeResourceMission(e);
            if (MIN_CPU && !ROLE_PRIORITY_ALLOWED(e.memory.role, e) && !mission) {
                // Do not count repairs or retreat intents that the CPU filter would discard.
                const siege = e.room?._siege;
                if (!siege || (!siege.repairs?.jobs.has(e) && siege.safe(e.pos))) return false;
            }
            return shouldRunCreep(e);
        });
        if (cpuProfile) {
            cpuProfile.unitRoles = {};
            if (!MIN_CPU && shouldRunPowerCreeps()) {
                HelperError.runEachProfiled(objects.powerCreeps,
                    (e: any) => e._nukeEvacHandled === Game.time || e.spawning || (e.ticksToLive && e.execLastTask()),
                    (e: any) => "power:" + (e.memory.role || "unknown"), cpuProfile.unitRoles);
            }
            HelperError.runEachProfiled(activeCreeps, (e: any) => e.spawning || e.execLastTask(),
                (e: any) => e.memory.role || "unknown", cpuProfile.unitRoles);
        } else {
            if (!MIN_CPU && shouldRunPowerCreeps()) {
                HelperError.runEach(objects.powerCreeps, (e: any) => e._nukeEvacHandled === Game.time || e.spawning || (e.ticksToLive && e.execLastTask()));
            }
            HelperError.runEach(activeCreeps, (e: any) => e.spawning || e.execLastTask());
        }
        if (cpuProfile) {
            cpuProfile.unitTasks = Game.cpu.getUsed() - phaseStart;
            phaseStart = Game.cpu.getUsed();
        }

        // 孵化格腾位（用户 2026-12-06，shard2 E51S29）：spawn 卡在 remainingTime 0
        // 时，把占着仅有的孵化格的爬挪开一格。必须放在 creep 任务执行**之后**：
        // 引擎同一 tick 先结算 movement 再跑 spawn tick，覆盖掉它们本 tick 的
        // 移动意图才能让 _born-creep 看到空格。
        if (global.StationHive && StationHive.rescueWaitingSpawns)
            HelperError.catchError(() => StationHive.rescueWaitingSpawns(objects.rooms), "spawnHatchRescue");

        // 以下都不影响存活/防守，可分摊到多 tick 并能在 Memory 里单独开关
        if (!MIN_CPU && global.StrategyMarket && isCpuFeatureEnabled("market") && HelperCpuUsed.shouldRun(10)
            && canRunColdOptional(8)) {
            const batch = Math.floor(Game.time / 10) % 4;
            const fast = Game.shard.name === "shard2";
            for (let index = fast ? 0 : batch; index < objects.rooms.length; index += fast ? 1 : 4) {
                const room = objects.rooms[index];
                const salesOnly = index % 4 !== batch;
                if (salesOnly && (!room.terminal || room.terminal.cooldown || room.terminal._send
                    || !Object.keys(room.terminal.store).some((k: string) => room.terminal.store[k] > 0
                        && (COMMODITIES as any)[k]?.level >= 3))) continue;
                HelperError.catchError(() => StrategyMarket.exec(room, salesOnly), room.name);
            }
        }
        if (!MIN_CPU && global.StrategyMarket && isCpuFeatureEnabled("market")
            && HelperCpuUsed.shouldRun(100, OPTIONAL_CPU_OFFSETS.marketAutoBuy) && shouldRunShard3AutoBuy()
            && canRunColdOptional(32)) {
            HelperError.catchError(() => StrategyMarket.autoBuy());
        }
        // 迁移既有路网（独立于完整规划器）：每槽最多一房、只在有富余 CPU 时做，绝不重规划建筑
        const workTileInterval = Game.shard?.name === "shard3" && Game.cpu.bucket <= 6000 ? 13 : 5;
        if (!MIN_CPU && global.ManagerAutoPlanner && (!taskDispatchThrottle || Game.time % workTileInterval === 4)
            && (!isSaveCpu || Game.cpu.bucket > 3000) && Game.cpu.getUsed() < Game.cpu.limit && canRunColdOptional(16)) {
            HelperError.catchError(() => ManagerAutoPlanner.updateWorkTileRoads(objects.rooms), "workTileRoads");
        }
        if (!MIN_CPU && global.ManagerAutoPlanner && isCpuFeatureEnabled("autoPlanner")
            && (Game.flags.autoBlueprint || Game.flags.saveBlueprint)
            && (!isSaveCpu || Game.cpu.bucket >= 6000)
            && (!taskDispatchThrottle || HelperCpuUsed.shouldRun(25, OPTIONAL_CPU_OFFSETS.autoPlanner))
            && canRunColdOptional(24)) {
            HelperError.catchError(() => {
                const plannerStart = Game.cpu.getUsed();
                ManagerAutoPlanner.exec();
                const used = Game.cpu.getUsed() - plannerStart;
                const health: any = Memory.codeHealth = Memory.codeHealth || {};
                const stats = health.autoPlanner = health.autoPlanner || { samples: 0, total: 0, max: 0 };
                stats.samples++;
                stats.total += used;
                stats.average = stats.total / stats.samples;
                stats.last = used;
                stats.max = Math.max(stats.max, used);
                stats.lastTick = Game.time;
            });
        }
        // 闲聊：让 creep 说气泡话，语料按需加载，手工调用不受自动调度限制。
        // 开关默认开（chat 不在 CPU_OPT_IN_FEATURES 里），Memory.cpuFeatures.chat = false 可关；
        // 限流：MIN_CPU / 低桶不跑，每 tick 一次（用户 10-16：「1t 一句」）。
        if (!MIN_CPU && global.TalkAll && isCpuFeatureEnabled("chat")
            && (!isSaveCpu || Game.cpu.bucket >= 5000) && canRunColdOptional(36)) {
            HelperError.catchError(() => TalkAll());
        }
        if (!MIN_CPU && global.HelperVisual && isCpuFeatureEnabled("visual")
            && (!taskDispatchThrottle || HelperCpuUsed.shouldRun(10, OPTIONAL_CPU_OFFSETS.visual))
            && canRunColdOptional(4)) {
            HelperError.catchError(() => HelperVisual.exec());
        }
        if (!MIN_CPU && global.BetterMove?.recheckAvoidRooms
            && HelperCpuUsed.shouldRun(100, 41)
            && (Game.shard?.name !== "shard3" || Game.cpu.bucket >= 2000)) {
            HelperError.catchError(() => BetterMove.recheckAvoidRooms(), "avoidRecheck");
        }
        if (cpuProfile) cpuProfile.optional = Game.cpu.getUsed() - phaseStart;
    },

    afterWork(): void {
        if (global.ManagerCrossShard && isCpuFeatureEnabled("crossShard")) {
            HelperError.catchError(() => ManagerCrossShard.afterWork());
        }
    },
};

global.WAKE_TASK = {};
global.main = pro;

// 跨 tick 复用 Memory 引用：RawMemory 每 tick 重新解析整份 Memory，缓存一份可省
let globalMemoryCache: any;
let globalMemoryTick = -1;

/**
 * 每 tick 主循环（Screeps 引擎入口）。
 */
function mainLoop(): void {
    const game: any = Game;
    const globalAny: any = global;
    // Memory 引用复用：上一 tick 连续时直接把缓存的解析结果塞回 RawMemory
    if (globalMemoryCache && globalMemoryTick + 1 === Game.time) {
        delete globalAny.Memory;
        globalAny.Memory = globalMemoryCache;
        (RawMemory as any)._parsed = globalAny.Memory;
    } else {
        globalMemoryCache = globalAny.Memory;
    }
    globalMemoryTick = Game.time;

    if (!global.WHO_AM_I) {
        const myRoom = getTickObjects().rooms.find((e: any) => e.my);
        if (myRoom) global.WHO_AM_I = myRoom.controller.owner.username;
    }

    const profileTick = HelperCpuUsed.shouldRun(CPU_PROFILE_INTERVAL);
    const profileStart = profileTick ? Game.cpu.getUsed() : 0;
    pro.init();
    if (LOCAL_SHARD_NAME === "shard3" && Game.time % 100 === 0) HelperCpuUsed.renewAccountUnlock();
    if (profileTick) game._coreCpuProfile = { init: Game.cpu.getUsed() - profileStart };
    if (Game.cpu.bucket > 40 || !isSaveCpu) {
        pro.exec();
    } else {
        // 桶见底（bucket<=40）极限分支刻意保留严格白名单：只保战斗与核心搬运
        const objects = getTickObjects();
        evacuateNukeRooms(objects);
        // 用户要求 CPU 不足时 dismantleST 仍按单房/单只节奏推进直至拆完搬完（creep 本体由正 ROLE_PRIORITY 放行）。
        if (global.StrategyDismantleST && (ManagerFlags.hasPrefix("dismantleST") || (Memory as any).dismantleSTLegacyCleaned)) {
            HelperError.catchError(() => (global as any).StrategyDismantleST.exec(), "dismantleST");
        }
        if ((global as any).StrategyAutoRaid) {
            HelperError.catchError(() => (global as any).StrategyAutoRaid.exec(), "autoRaid");
        }
        if (!MIN_CPU && shouldRunPowerCreeps()) {
            HelperError.runEach(objects.powerCreeps, (e: any) => e._nukeEvacHandled === Game.time || e.spawning || (e.ticksToLive && e.execLastTask()));
        }
        if (global.StrategyFactoryPowerCreep) HelperError.catchError(() => StrategyFactoryPowerCreep.exec());
        // The emergency loop skips ordinary room dispatch. Existing resource
        // missions still need registration, replacements and collection.
        if (Game.shard.name === "shard3") {
            HelperError.runEach(objects.creeps.filter(runningResourceMission), (c: any) => c.execRegFun());
            const pb = global.StrategyPowerBank && isCpuFeatureEnabled("powerBank");
            if (pb && ManagerFlags.hasPrefix("spawnTeam")) HelperError.catchError(() => StrategyPowerBank.execSpawnTeams());
            const jobs: [string, any][] = [
                ["powerBank", pb && StrategyPowerBank],
                ["deposit", isCpuFeatureEnabled("deposits") && global.StrategyDeposits],
            ];
            for (const [kind, strategy] of jobs) {
                if (!strategy || !ManagerFlags.hasPrefix(kind)) continue;
                const homes = new Set<string>(ManagerFlags.getFlagsByPrefix(kind).map((f: any) => f.getRoomName()));
                for (const name of homes) {
                    if ((Game.rooms as any)[name]?.my) {
                        HelperError.catchError(() => strategy.exec((Game.rooms as any)[name]), kind);
                    }
                }
            }
        }
        // Core roles run first. Field operations still move and deliver cargo.
        HelperError.runEach(objects.creeps.filter((e: any) => ROLE_PRIORITY[e.memory.role] > 0),
            (e: any) => e._nukeEvacHandled === Game.time || e.spawning || e.execLastTask());
        HelperError.runEach(objects.creeps.filter((e: any) => runningResourceMission(e) && !(ROLE_PRIORITY[e.memory.role] > 0)), (e: any) => {
            if (e._nukeEvacHandled === Game.time || e.spawning) return;
            resumeResourceMission(e);
            e.execLastTask();
        });
    }
    const afterWorkStart = game._coreCpuProfile ? Game.cpu.getUsed() : 0;
    pro.afterWork();
    if (game._coreCpuProfile) {
        game._coreCpuProfile.afterWork = Game.cpu.getUsed() - afterWorkStart;
        HelperCpuUsed.recordProfile(game._coreCpuProfile);
    }

    if (Game.time % 300 === 0) Logger.log("Core", LOCAL_SHARD_NAME + " bucket : " + Game.cpu.bucket);
    executeWakeTasks();
    HelperError.throwAllError();
    HelperCpuUsed.exec();
    HelperCpuUsed.recordLongTerm(Game.cpu.getUsed());
    updateCodeHealth();
    HelperTelemetrySegment.exec();
    // 满桶换 pixel 按分片执行（shard3 保留满桶做 CPU 缓冲）
    if (shouldExchangePixel() && Game.cpu.bucket >= 10000 && typeof Game.cpu.generatePixel == "function") {
        Game.cpu.generatePixel();
    }
    if (Game.time % 20) return;

    if (!Memory.stats) Memory.stats = {};

    // GCL / GPL 进度与等级
    Memory.stats.gcl = (Game.gcl.progress / Game.gcl.progressTotal) * 100;
    Memory.stats.gclLevel = Game.gcl.level;
    Memory.stats.gpl = (Game.gpl.progress / Game.gpl.progressTotal) * 100;
    Memory.stats.gplLevel = Game.gpl.level;
    Memory.stats.cpu = Game.cpu.getUsed();
    Memory.stats.bucket = Game.cpu.bucket;
    if (!Memory.stats.RCL) Memory.stats.RCL = {};
    // 只保留仍拥有的房间；RCL8 必须写 100（progressTotal 为 0，直接除会得 NaN），
    // 否则满级房会永久冻结在 99.99% 的僵尸数据上。
    const rclStats: any = Memory.stats.RCL;
    getTickObjects().rooms.filter((e: any) => e.my).forEach((room: any) => {
        rclStats[room.name] = room.level >= 8 ? 100 : room.controller.progress / room.controller.progressTotal * 100;
    });
    for (const name in rclStats) {
        const room = Game.rooms[name];
        if (!room || !room.my) delete rclStats[name];
    }
}

export const loop = profileColdLoop(mainLoop, betterMoveApi.startBootSearchSample, betterMoveApi.finishBootSearchSample);
