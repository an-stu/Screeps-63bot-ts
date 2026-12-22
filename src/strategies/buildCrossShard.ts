/**
 * 跨 shard 援建（原 modules/strategy_buildCrossShard.js，global.StrategyBuildCrossShard）。
 *
 * 目标片的配置存在 `Memory.crossShardBuilds[roomName]`（旧的单房
 * `Memory.crossShardBuild` 会自动迁移）。每个请求占一个稳定 `slotId`，
 * 超时只换 `requestId` —— 源片用「收货回执」保证同一 slot 重试不会重复孵爬。
 *
 * 生命周期：WAITING_FOR_OWNERSHIP → 蓝图/工地 → DISPATCHING → WORKER_IN_TRANSIT
 * → BUILDERS_IN_FLIGHT → COMPLETE（RCL≥3 且有 spawn）。
 */

/** 派单节流：每 5 tick 一次。 */
const BUILD_INTERVAL = 5;
/** 生成蓝图所需的最低 bucket（与 claim 侧同源）。 */
const PLANNER_MIN_BUCKET = 6000;
/** 请求超时：超过就换 requestId 重发（slotId 不变，源片据此去重）。 */
const REQUEST_TIMEOUT_MS = 15 * 60 * 1000;
/** 已接单但迟迟不到场的宽限期。 */
const TRANSIT_TIMEOUT_MS = 2 * 60 * 60 * 1000;
/** 源片回执的两种过期口径（墙钟 + tick）。 */
const SOURCE_RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SOURCE_RECEIPT_TTL_TICKS = 25000;
const SOURCE_RECEIPT_LIMIT = 200;
/** 同时最多几只援建爬。 */
const MAX_BUILDERS = 4;
/** 控制器濒危线（tick）。 */
const DOWNGRADE_PROTECTION_TICKS = 5000;
/** 剩余降级时间低于满值的 3/4 才升级控制器。 */
const DOWNGRADE_UPGRADE_RATIO = 3 / 4;
const FALLBACK_CONTROLLER_DOWNGRADE: Record<number, number> = {
    1: 20000, 2: 10000, 3: 20000, 4: 40000, 5: 80000, 6: 120000, 7: 150000, 8: 200000,
};
function controllerDowngradeLimit(level: number): number {
    const table: any = typeof CONTROLLER_DOWNGRADE !== "undefined" && CONTROLLER_DOWNGRADE;
    return table && table[level] || FALLBACK_CONTROLLER_DOWNGRADE[level] || 0;
}
function controllerUpgradeDue(controller: any, level: number): boolean {
    if (!controller || controller.ticksToDowngrade === undefined) return false;
    const full = controllerDowngradeLimit(level);
    if (!(full > 0)) return controller.ticksToDowngrade <= DOWNGRADE_PROTECTION_TICKS;
    return controller.ticksToDowngrade < full * DOWNGRADE_UPGRADE_RATIO;
}
/** 满配体型要 ~150 tick 孵化 + 过portal 路程，提前量留 350。 */
const BUILDER_REPLACEMENT_LEAD_TICKS = 350;
/** 出兵房「满配付得起但当前被抽空」时先等能量回血的时间窗。 */
const FULL_BODY_WAIT_MS = 5 * 60 * 1000;
/** 援建爬体型的一组（1:1:2，250 能量）；满配 12 组 = 48 部件 / 3000 能量。 */
const BUILDER_GROUP_SIZE = 12;
const BUILDER_GROUP_ENERGY = 250;
const BUILDER_ROLE = "crossShardBuilder";
const TASK_BUILD_ROOM = "buildCrossShardRoom";
const TASK_MOVE_BY_PATH = "moveCrossShardByPath";
const STRUCTURE_SPAWN_SITE = STRUCTURE_SPAWN;
/** 目标片配置里的 spawn 数默认值。 */
const DEFAULT_BUILDER_COUNT = 2;

/** 复制并校验一条 portal 路线（任一路点非法就整条作废）。 */
function copyPath(pathData: any): any {
    if (!pathData || !Array.isArray(pathData.path) || !pathData.path.length) return null;
    const path: any[] = [];
    for (const waypoint of pathData.path) {
        if (!waypoint || !/^shard\d+$/.test(waypoint.shard || "") || !validRoomName(waypoint.roomName)
            || !Number.isInteger(waypoint.x) || waypoint.x < 0 || waypoint.x > 49
            || !Number.isInteger(waypoint.y) || waypoint.y < 0 || waypoint.y > 49) return null;
        path.push({ shard: waypoint.shard, roomName: waypoint.roomName, x: waypoint.x, y: waypoint.y });
    }
    return { path };
}

/** 当前墙钟（配置超时用毫秒）。 */
function now(): number {
    return Date.now();
}

/** 取（必要时创建）目标片配置表。 */
function ensureBuildMap(): any {
    Memory.crossShardBuilds = Memory.crossShardBuilds || {};
    return Memory.crossShardBuilds;
}

/** 规范化援建爬数量：非法值落到 fallback，夹在 [1, MAX_BUILDERS]。 */
function normalizeBuilderCount(value: any, fallback?: any): number {
    let count = Number(value);
    if (!isFinite(count) || count < 1) count = fallback || DEFAULT_BUILDER_COUNT;
    return Math.max(1, Math.min(MAX_BUILDERS, Math.floor(count)));
}

/** 房间名是否合法（W/E + 数字 + N/S + 数字）。 */
function validRoomName(value: any): boolean {
    return typeof value == "string" && /^[WE]\d+[NS]\d+$/.test(value);
}

/** 分片名是否合法（shardN）。 */
function validShardName(value: any): boolean {
    return typeof value == "string" && /^shard\d+$/.test(value);
}

/** 取房间记忆（无视野时退化为 Memory.rooms[name]）。 */
function getRoomMemory(room: any): any {
    Memory.rooms = Memory.rooms || {};
    if (room.memory) return room.memory;
    return Memory.rooms[room.name] = Memory.rooms[room.name] || {};
}

/**
 * 目标房里的武装敌对爬（有 ATTACK / RANGED_ATTACK 部件才算）。
 *
 * 2026-11-28 shard2/W31N51：对方 4~5 只满 boost hydralisk 长期停在 spawn 工地上，
 * 而援建派单当时**没有任何威胁判据**，每轮照派 3 只 3000 能量的 50 部件 builder
 * 过虫洞，落地即被秒（实测 tombstone shard3_84523960_1 / 84524005_1）。
 * 这里复用驻守方的判据；**没有视野时返回 null**（看不见 ≠ 没威胁，维持原行为）。
 */
function armedHostiles(room: any): any[] | null {
    if (!room || typeof room.find != "function") return null;
    if (typeof FIND_HOSTILE_CREEPS == "undefined") return null;
    const hostiles = room.find(FIND_HOSTILE_CREEPS);
    if (!Array.isArray(hostiles)) return null;
    const threatParts: BodyPartConstant[] = [ATTACK, RANGED_ATTACK];
    return hostiles.filter((creep: any) => {
        if (!creep) return false;
        if (typeof creep.getActiveBodyparts == "function") {
            return threatParts.some((part: any) => creep.getActiveBodyparts(part) > 0);
        }
        return Array.isArray(creep.body) && creep.body.some((part: any) => part && part.hits !== 0
            && threatParts.includes(part.type));
    });
}

/** 把 start() 的可选项写进已有配置（不覆盖已冻结的路线）。 */
function copyOptionsInto(cfg: any, options: any): void {
    options = options || {};
    if (options.originShard !== undefined && typeof options.originShard == "string" && options.originShard) {
        cfg.originShard = options.originShard;
    }
    if (options.spawnRoom !== undefined && validRoomName(options.spawnRoom)) cfg.spawnRoom = options.spawnRoom;
    if (options.builders !== undefined) cfg.builders = normalizeBuilderCount(options.builders, cfg.builders);
    if (options.requireKeeperPost !== undefined) cfg.requireKeeperPost = options.requireKeeperPost === true;
    // 路线只在首次写入时复制一份：爬拿到的是独立副本，
    // moveCrossShardByPath 的可变 index 不会改配置本身（后续 start 也不能悄悄改道）。
    if (!cfg.path && options.path !== undefined) cfg.path = copyPath(options.path);
}

const pro: any = {
    /**
     * 写入/更新某个目标房的援建配置（重复调用不会重置请求状态）。
     * 合法返回配置对象，否则返回 false。
     */
    start(roomName: string, options?: any): any {
        if (!validRoomName(roomName) || Memory.rooms?.[roomName]?.stopCrossShardAid) return false;
        options = options || {};
        if (options.originShard !== undefined && !validShardName(options.originShard)) return false;
        if (options.spawnRoom !== undefined && !validRoomName(options.spawnRoom)) return false;
        if (options.path !== undefined && !copyPath(options.path)) return false;
        const builds = ensureBuildMap();
        let cfg = builds[roomName];
        if (!cfg) cfg = builds[roomName] = { roomName, pending: [], nextSlotSeq: 1, nextRequestSeq: 1 };
        cfg.roomName = roomName;
        cfg.pending = Array.isArray(cfg.pending) ? cfg.pending : [];
        cfg.nextSlotSeq = Math.max(1, Number(cfg.nextSlotSeq) || 1);
        cfg.nextRequestSeq = Math.max(1, Number(cfg.nextRequestSeq) || 1);
        copyOptionsInto(cfg, options);
        if (Memory.crossShardGarrisons?.[roomName]?.singleSquad) cfg.requireKeeperPost = true;
        cfg.builders = normalizeBuilderCount(cfg.builders, DEFAULT_BUILDER_COUNT);
        return cfg.originShard && cfg.spawnRoom ? cfg : false;
    },

    /** 把旧的单房设置迁进 keyed 表，并冻结它的路线。 */
    migrateLegacyConfig(): void {
        const legacy = Memory.crossShardBuild;
        if (!legacy) return;
        const roomName = legacy.roomName || legacy.room;
        if (!validRoomName(roomName)) return;
        const cfg = pro.start(roomName, {
            originShard: legacy.originShard,
            spawnRoom: legacy.spawnRoom,
            builders: legacy.builders,
            requireKeeperPost: legacy.requireKeeperPost,
            path: legacy.path,
        });
        if (!cfg) return;
        cfg.legacy = true;
        if (!cfg.path && global.StrategyClaimCrossShard
            && typeof StrategyClaimCrossShard.getPath == "function") {
            cfg.path = copyPath(StrategyClaimCrossShard.getPath());
        }
        delete Memory.crossShardBuild;
    },

    /** 记录目标片状态（优先转给 StrategyClaim，保持占房日志同源）。 */
    recordOperation(cfg: any, state: string, details?: any): void {
        const flag = {
            pos: { roomName: cfg.roomName },
            memory: { originShard: cfg.originShard, spawnRoom: cfg.spawnRoom },
        };
        if (global.StrategyClaim && typeof StrategyClaim.recordOperation == "function") {
            StrategyClaim.recordOperation(flag, state, details || {});
            return;
        }
        Memory.claimOperations = Memory.claimOperations || {};
        const operation: any = Memory.claimOperations[cfg.roomName]
            = Memory.claimOperations[cfg.roomName] || { roomName: cfg.roomName, startedAt: Game.time, history: [] };
        const changed = operation.state !== state;
        operation.state = state;
        operation.updatedAt = Game.time;
        operation.originShard = cfg.originShard;
        operation.spawnRoom = cfg.spawnRoom;
        operation.status = details || {};
        if (changed) {
            operation.history.push({ tick: Game.time, state });
            if (operation.history.length > 20) operation.history.shift();
        }
    },

    exec(): void {
        pro.migrateLegacyConfig();
        if ((global as any).isSaveCpu !== false && global.taskDispatchThrottle !== false
            && Game.time % BUILD_INTERVAL !== 0) return;
        const builds = ensureBuildMap();
        Object.keys(builds).forEach((roomName: string) => {
            const cfg = builds[roomName];
            if (!cfg || cfg.roomName !== roomName || Memory.rooms?.[roomName]?.stopCrossShardAid) return;
            pro.execRoom(cfg);
        });
        pro.recoverBootstrapConfigs(builds);
    },

    /**
     * 已占领的跨片房若丢了建设配置（旧版 spawn 建成即 COMPLETE），或**丢了 spawn**，
     * 从 `room.memory.crossShardBootstrap` 恢复，保证援建持续到 RCL3。
     *
     * 2026-11-27 shard2/W31N51：spawn 消失后没有任何自救路径 —— 没 spawn 生不出爬，
     * 没爬又建不了 spawn；旧判据（level≥3 / 有 storage）同时为真导致配置永不恢复，
     * 实测停摆 ~137k tick。
     */
    recoverBootstrapConfigs(builds: any): void {
        Object.keys(Game.rooms || {}).forEach((roomName: string) => {
            const room = Game.rooms[roomName] as any;
            if (!room || !room.my || !room.controller || room.memory?.stopCrossShardAid) return;
            const spawnless = !room.find(FIND_MY_SPAWNS).length;
            if (!spawnless) {
                if ((room.controller.level || 0) >= 3) return;
                if (room.storage && room.storage.my) return;
            }
            if (builds[roomName]) return;
            const bootstrap = room.memory && room.memory.crossShardBootstrap;
            if (!bootstrap || !bootstrap.originShard || !bootstrap.spawnRoom) return;
            pro.start(roomName, bootstrap);
        });
    },

    // 目标房有人驻守还不算数：在岗小队必须签收一个完整波次，且报告在 portal 处仍然新鲜。
    reliefReady(roomName: string): boolean {
        const cfg = Memory.crossShardGarrisons?.[roomName];
        if (!cfg?.active || !cfg.targetShard || !cfg.originShard) return false;
        if (Game.shard.name === cfg.targetShard) {
            const target = Game.rooms[roomName];
            const status = target && global.CrossShardGarrison?.keeperStatus?.(target);
            return !!target?.controller?.my && !cfg.aidBlockedRooms?.length
                && (!cfg.recoveryImpact || Game.time <= cfg.recoveryImpact
                    || cfg.audit?.formation === "A1H1" || status?.members?.length === 4)
                && status?.ready === true
                && armedHostiles(target)?.length === 0;
        }
        if (Game.shard.name !== cfg.originShard) return false;
        const report = cfg.remote; const age = now() - report?.observedAt;
        if (!(age >= 0 && age <= 150000) || report.routeBlocked || report.flagConflict || report.aidReady !== true
            || !Number.isInteger(report.aidWave) || !Array.isArray(report.members)) return false;
        const posted = report.members.filter((m: any) => m[4] === report.aidWave && m[3] === true && m[2] > 60);
        const count = report.aidSize;
        return (count === 2 || count === 4) && posted.length === count
            && new Set(posted.map((m: any) => m[1])).size === count
            && Array.from({ length: count }, (_: any, i: number) => i).every((i: number) => posted.some((m: any) => m[0] === i));
    },

    // 常驻驻守模式下绝不授权单人上路：即使目标房在 worker 孵出后、
    // 抵达虫洞前完成了重建也一样。
    needsPairEscort(cfg: any): any {
        return cfg?.singleSquad && cfg.originShard === Game.shard.name
            && (cfg.remote?.formation === "A1H1" || cfg.formation === "A1H1");
    },

    escortSource(cfg: any): any {
        const r = cfg?.remote;
        return cfg?.active && cfg.singleSquad && cfg.originShard === Game.shard.name && r?.escort && !r.safeMode
            && r.open && !r.flagConflict && r.formation === "A1H1" && cfg.formation === "A1H1"
            && now() - r.observedAt >= 0 && now() - r.observedAt <= 150000;
    },

    // 护送放行比 aidReady 更窄：只适用于名单内按顺序的指定 worker，
    // 且两名守卫都已落地、走同一虫洞。
    reliefPortal(creep: any, portal: any): boolean {
        const name = creep.memory.crossShardBuildRoom || creep.memory.roomName;
        const cfg = Memory.crossShardGarrisons?.[name];
        const release = cfg?.portalCrew;
        if (!pro.needsPairEscort(cfg) && !cfg?.remote?.escort && !release?.manifest?.workers.includes(creep.name))
            return pro.reliefReady(name);
        if (!cfg?.remote?.escort) return false;
        const names = release?.manifest?.workers;
        const slot = names?.indexOf(creep.name) ?? -1;
        const p = cfg.path?.path?.[0];
        const age = now() - release?.observedAt;
        return !!(pro.escortSource(cfg) && release?.wave === cfg.wave && release.accepting
            && age >= 0 && age <= 45000 && slot >= 0 && !names.slice(0, slot).some((n: any) => Game.creeps[n])
            && release.names.every((n: any) => !Game.creeps[n]) && portal.pos.roomName === p?.roomName
            && portal.pos.x === p.x && portal.pos.y === p.y && portal.destination.shard === cfg.targetShard
            && portal.destination.room === cfg.landingRoute?.[0]);
    },

    isRelief(creep: any): boolean {
        const m = creep?.memory;
        if (m?.role !== "crossShardBuilder") return false;
        const name = m.crossShardBuildRoom || m.roomName;
        const cfg = Memory.crossShardGarrisons?.[name];
        return !!(cfg?.singleSquad || cfg?.keeper || cfg?.remote?.aidWave
            || Memory.crossShardBuilds?.[name]?.requireKeeperPost
            || m.tasks?.some((t: any) => t.waitForKeeperPost || t.requireKeeperPost));
    },

    // 先于告警移动与栈顶任务（包括已有援建爬的路点任务）执行；
    // 在目标房内时仍允许安全施工。
    holdRelief(creep: any): boolean {
        if (!pro.isRelief(creep)) return false;
        const name = creep.memory.crossShardBuildRoom || creep.memory.roomName;
        const cfg = Memory.crossShardGarrisons?.[name];
        if (Game.shard.name === cfg?.targetShard && creep.pos.roomName === name) {
            const p = creep.pos;
            return !!(cfg.escort?.workers.includes(creep.name) && cfg.escort.guards.every((n: any) => Game.creeps[n])
                && Game.time - cfg.escort.start <= 300 && Math.min(p.x, p.y, 49 - p.x, 49 - p.y) < 2);
        }
        if (Game.shard.name === cfg?.targetShard && cfg.escort?.workers.includes(creep.name)
            && Game.time - cfg.escort.start <= 300 && cfg.escort.guards.every((n: any) => Game.creeps[n])) return true;
        // 在按缓存驻守报告判断前先看实际过境房：援建爬进入营地房后要沿同一
        // 出口退回，不能按常规暂停过境的逻辑继续往内走。
        if (Game.shard.name === cfg?.targetShard && cfg.singleSquad && cfg.active) {
            const route = cfg.landingRoute;
            const index = route?.indexOf(creep.pos.roomName) ?? -1;
            if (index >= 0 && index < route.length - 1) {
                const here = Game.rooms[route[index]];
                const next = Game.rooms[route[index + 1]];
                if (armedHostiles(here)?.length) {
                    const prev = route[index - 1];
                    if (prev && (!Game.rooms[prev] || armedHostiles(Game.rooms[prev])?.length === 0)) {
                        const dir = Game.map.findExit(here.name, prev);
                        const exit = dir > 0 && creep.pos.findClosestByRange(dir);
                        if (exit && creep.pos.getRangeTo(exit) === 0) creep.move(dir);
                        else if (exit) creep.moveTo(exit, { range: 0, maxRooms: 1, reusePath: 0 });
                    }
                    return true;
                }
                if (index + 1 < route.length - 1 && (!next || armedHostiles(next)?.length !== 0)) {
                    if (creep.pos.isBorder?.()) {
                        const inside = creep.pos.nearPos(1).find((p: any) => !p.isBorder() && p.walkable(true));
                        if (inside) creep.move(creep.pos.getDirectionTo(inside));
                    }
                    return true;
                }
            }
        }
        // 维护 worker 可以靠近源侧虫洞，但在目标房确认驻守完好安全前绝不进入。
        const hop = creep.lastTask?.();
        if (pro.needsPairEscort(cfg) && !cfg.remote?.escort) {
            const r = cfg.remote;
            // 明确的新鲜全清报告且无剩余操作时，只取消源侧 worker；
            // 临时关闭与过期报告继续等待。
            if (r?.aidComplete && r.escort === false && r.formation === "A1H1" && r.open && !r.safeMode
                && !r.preserve && !r.rebuild && !r.aidPending && pro.reliefReady(name)
                && Game.rooms[cfg.spawnRoom]?.controller?.my) {
                creep.memory.roomName = cfg.spawnRoom;
                creep.memory.role = "worker";
                delete creep.memory.crossShardBuildRoom;
                delete creep.memory.crossShardBuildSlotId;
                creep.memory.tasks = [{ taskName: "recycleCreep" }];
                return false;
            }
            return true;
        }
        if (cfg?.remote?.escort && Game.shard.name === cfg.originShard) {
            const p = cfg.path?.path?.[0];
            const way = hop?.path?.[0];
            if (!pro.escortSource(cfg) || !p || hop?.taskName !== "moveCrossShardByPath" || hop.path?.length !== 1
                || way.roomName !== p.roomName || way.x !== p.x || way.y !== p.y) return true;
            if (creep.pos.roomName === p.roomName && creep.pos.getRangeTo(p.x, p.y) <= 5) {
                const order = cfg.portalCrew?.manifest?.workers;
                const slot = order?.indexOf(creep.name) ?? -1;
                if (slot < 0 || !cfg.portalCrew.accepting || order.slice(0, slot).some((n: any) => Game.creeps[n])) return true;
            }
            return false;
        }
        if (Game.shard.name === cfg?.originShard && cfg.remote?.open && !cfg.remote.flagConflict
            && !cfg.remote.routeBlocked && now() - cfg.remote.observedAt >= 0 && now() - cfg.remote.observedAt <= 150000
            && hop?.taskName === "moveCrossShardByPath" && hop.path?.length === 1
            && creep.memory.tasks?.some((t: any) =>
                (cfg.remote.preserve && Number.isInteger(t.preserveUntil)) || (cfg.remote.rebuild && t.rebuild))
            && creep.pos.roomName !== hop.path[0].roomName) return false;
        if (!pro.reliefReady(name)) {
            if (creep.pos.isBorder?.()) {
                const inside = creep.pos.nearPos?.(1).find((p: any) => !p.isBorder() && p.walkable(true));
                if (inside) creep.move(creep.pos.getDirectionTo(inside));
            }
            return true;
        }
        const top = creep.lastTask();
        if (top?.taskName === "doNothing" && top.waitForKeeperPost === true && top.roomName === name)
            creep.memory.tasks.pop();
        return false;
    },

    // 恢复房的可选下限：保持一只载货 worker 值班直到回到高水位；
    // 只有逼近下限时才多叫 worker。
    reserveDue(room: any): boolean {
        const buffer = room.memory?.downgradeReserveTicks;
        const ctrl = room.controller;
        if (!(buffer > 0) || !room.my || !ctrl?.ticksToDowngrade) return false;
        const full = controllerDowngradeLimit(ctrl.level);
        if (!full) return false;
        const margin = ctrl.ticksToDowngrade - full * DOWNGRADE_UPGRADE_RATIO;
        if (margin >= Math.min(buffer * 2, full / 4 - 100)) delete room.memory.restoringDowngrade;
        else if (margin <= buffer) room.memory.restoringDowngrade = true;
        return room.memory.restoringDowngrade === true;
    },

    reserveUpgrade(creep: any): boolean {
        const room = creep.room;
        const ctrl = room.controller;
        if (!pro.reserveDue(room) || ctrl.upgradeBlocked || !creep.store[RESOURCE_ENERGY] || (creep.getActiveBodyparts && !creep.getActiveBodyparts(WORK))) return false;
        const margin = ctrl.ticksToDowngrade - controllerDowngradeLimit(ctrl.level) * DOWNGRADE_UPGRADE_RATIO;
        if (margin > 250) {
            if (room._reservePickerTick !== Game.time) {
                room._reservePickerTick = Game.time;
                const candidates = room.find(FIND_MY_CREEPS).filter((c: any) => !c.spawning && c.memory?.roomName === room.name
                    && ["worker", "crossShardBuilder"].includes(c.memory.role) && c.store[RESOURCE_ENERGY]
                    && (!c.getActiveBodyparts || c.getActiveBodyparts(WORK) > 0)
                    && c.ticksToLive > c.pos.getRangeTo(ctrl) + 3);
                candidates.sort((a: any, b: any) => a.pos.getRangeTo(ctrl) - b.pos.getRangeTo(ctrl)
                    || b.store[RESOURCE_ENERGY] - a.store[RESOURCE_ENERGY]);
                room._reservePicker = candidates[0]?.name || creep.name;
            }
            if (room._reservePicker !== creep.name) return false;
        }
        if (creep.upgradeController(ctrl) === ERR_NOT_IN_RANGE)
            creep.moveTo(ctrl, { range: 3, maxRooms: 1, reusePath: 5 });
        return true;
    },

    /** 目标房本地采运施工是否已能独立运转（灾后援建转本地接管的门槛）。 */
    localEconomyReady(room: any): boolean {
        if (room.energyCapacityAvailable < 800 || room.energyAvailable < 200 || !room.creeps
            || pro.reserveDue(room) || controllerUpgradeDue(room.controller, room.controller.level) || armedHostiles(room)?.length) return false;
        const local = (role: string, part: any): boolean =>
            room.creeps(role).some((c: any) => !c.spawning && c.pos.roomName === room.name
                && c.ticksToLive > 150 && c.getActiveBodyparts(part) > 0 && c.getActiveBodyparts(MOVE) > 0);
        return local("harvestEnergyKeeper", WORK) && local("carrier", CARRY) && local("worker", WORK);
    },

    /** 单个目标房的推进：接管 → 蓝图/工地 → 派单。 */
    execRoom(cfg: any): void {
        if (Memory.crossShardGarrisons?.[cfg.roomName]?.singleSquad) cfg.requireKeeperPost = true;
        const room: any = Game.rooms[cfg.roomName];
        if (!room || !room.my || !room.controller) {
            pro.recordOperation(cfg, "WAITING_FOR_OWNERSHIP", { visible: !!room });
            return;
        }
        if (Number.isInteger(Memory.crossShardGarrisons?.[room.name]?.recoveryImpact)
            && Game.time <= Memory.crossShardGarrisons[room.name].recoveryImpact) {
            pro.dispatchBuilders(cfg);
            return;
        }
        const spawns = room.find(FIND_MY_SPAWNS);
        const level = room.controller.level || 0;
        // 通常 bootstrap 在 RCL3 结束；显式 keeper-post 援建模式也服务更高 RCL 的房间，
        // 但只在仍有己方工地时继续；没有工地就照常 COMPLETE。
        if (spawns.length && level >= 3) {
            const sites = room.find(FIND_MY_CONSTRUCTION_SITES);
            const recovery = cfg.requireKeeperPost
                && Number.isInteger(Memory.crossShardGarrisons?.[room.name]?.recoveryImpact);
            if (cfg.requireKeeperPost !== true || (recovery ? pro.localEconomyReady(room) : !sites.length)) {
                pro.recordOperation(cfg, "COMPLETE", { mySpawns: spawns.length, level });
                delete ensureBuildMap()[cfg.roomName];
                if (Memory.crossShardBuild && (Memory.crossShardBuild.room === cfg.roomName
                    || Memory.crossShardBuild.roomName === cfg.roomName)) delete Memory.crossShardBuild;
                return;
            }
        }
        if (spawns.length && cfg.requireKeeperPost === true) {
            // 恢复模式的 keeper/敌对检查必须先于任何重建或清理；与 bootstrap 不同，这房已有 spawn。
            pro.dispatchBuilders(cfg);
            return;
        }

        // 只清「有主的他人结构」；中立墙/路/容器不动（由 StrategyClaim 判定）。
        if (global.StrategyClaim && typeof StrategyClaim.destroyForeignStructures == "function") {
            try { StrategyClaim.destroyForeignStructures(room); } catch (e) { /* 下一趟重试 */ }
        }

        if (spawns.length) {
            // 已有 spawn 但 RCL<3：跳过蓝图，直接持续援建。
            pro.dispatchBuilders(cfg);
            return;
        }

        let roomMemory = getRoomMemory(room);
        let sites = room.find(FIND_MY_CONSTRUCTION_SITES);
        let hasSpawnSite = sites.some((site: any) => site.structureType === STRUCTURE_SPAWN_SITE);

        if (!roomMemory.structMap?.[STRUCTURE_SPAWN_SITE]?.length && !hasSpawnSite) {
            if (!pro.ensureBlueprint(room, cfg)) return;
            roomMemory = getRoomMemory(room);
            sites = room.find(FIND_MY_CONSTRUCTION_SITES);
            hasSpawnSite = sites.some((site: any) => site.structureType === STRUCTURE_SPAWN_SITE);
        }
        if (roomMemory.structMap && global.StrategyClaim
            && typeof StrategyClaim.ensureConstructionSites == "function") {
            try { StrategyClaim.ensureConstructionSites(room); } catch (e) { /* 下一趟再查 */ }
            sites = room.find(FIND_MY_CONSTRUCTION_SITES);
            hasSpawnSite = sites.some((site: any) => site.structureType === STRUCTURE_SPAWN_SITE);
        }

        if (!hasSpawnSite) {
            pro.recordOperation(cfg, roomMemory.structMap ? "WAITING_FOR_SPAWN_SITE" : "WAITING_FOR_BLUEPRINT", {
                bucket: Game.cpu && Game.cpu.bucket,
                plannerRetryAt: cfg.nextPlannerAttemptAt,
                constructionSites: sites.length,
            });
            return;
        }
        pro.dispatchBuilders(cfg);
    },

    /** 让 StrategyClaim 生成首版蓝图（不可用时明确记为 WAITING_FOR_PLANNER）。 */
    ensureBlueprint(room: any, cfg: any): boolean {
        if (!global.StrategyClaim || typeof StrategyClaim.ensureClaimBlueprint !== "function") {
            pro.recordOperation(cfg, "WAITING_FOR_PLANNER", { reason: "claim_planner_unavailable" });
            return false;
        }
        const result = StrategyClaim.ensureClaimBlueprint(room, PLANNER_MIN_BUCKET);
        if (result.ready) {
            delete cfg.nextPlannerAttemptAt;
            delete cfg.lastPlannerError;
            return true;
        }
        cfg.nextPlannerAttemptAt = result.retryAt;
        pro.recordOperation(cfg, result.state, result);
        return false;
    },

    /** 把 pending 控制在配置的并发数内，并处理超时重发。 */
    dispatchBuilders(cfg: any): void {
        const room: any = Game.rooms && (Game.rooms as any)[cfg.roomName];
        const guard = Memory.crossShardGarrisons?.[cfg.roomName];
        const impact = guard?.recoveryImpact;
        const staged = Number.isInteger(impact);
        const preserve = staged && Game.time <= impact;
        if (staged && Game.time >= impact - 900 && Game.time <= impact + 3) return;
        if (preserve && room.controller.ticksToDowngrade >= CONTROLLER_DOWNGRADE[room.controller.level] - 5000) return;
        const stage = staged && Game.time > impact + 3 && guard.active && guard.singleSquad
            && guard.audit?.phase === "rebuild" && guard.audit.formation === "A2H2"
            && guard.audit.routeClear && !guard.audit.flagConflict && guard.audit.open
            && Game.time - guard.audit.tick <= 25;
        if (cfg.requireKeeperPost === true && !preserve && !stage) {
            const keeperStatus = global.CrossShardGarrison?.keeperStatus?.(room);
            if (keeperStatus?.ready !== true || (staged && guard.audit?.formation !== "A1H1" && keeperStatus.members?.length !== 4)) {
                pro.recordOperation(cfg, "WAITING_FOR_KEEPER_POST", {
                    ready: keeperStatus?.ready === true,
                });
                return;
            }
        }
        // 武装敌对爬在场时暂停派单：必须放在 reconcile/重试**之前**，
        // 本 tick 一只都不该发出去；敌情消失后自动恢复，老 request 由超时逻辑清理。
        // WORK-only dismantlers 打不了工人，是防守目标而非冻结恢复派单的理由。
        const threat = armedHostiles(room);
        if (!preserve && threat && threat.length) {
            pro.recordOperation(cfg, "BLOCKED_HOSTILES", {
                hostiles: threat.length,
                owners: [...new Set<any>(threat.map((creep: any) => creep.owner && creep.owner.username).filter(Boolean))].slice(0, 4),
            });
            return;
        }
        if (cfg.requireKeeperPost === true && global.ManagerAutoPlanner?.tryCreateStructs) {
            const map = room.memory?.structMap;
            if (map?.[STRUCTURE_TOWER] && Game.time - (cfg.lastTowerSiteCheck ?? -Infinity) >= 50) {
                cfg.lastTowerSiteCheck = Game.time;
                ManagerAutoPlanner.tryCreateStructs(room, map, STRUCTURE_TOWER);
            }
        }
        pro.reconcilePending(cfg);
        // 超时请求：REQUESTED 换 requestId 重发（slotId 不变，源片据此去重），
        // SPAWNING 且在宽限期内没到场的视为途中损失，直接弃掉这个 slot。
        const timestamp = now();
        if (preserve) cfg.pending = cfg.pending.filter((p: any) => p.state !== "REQUESTED" || p.deadline > timestamp);
        for (let index = cfg.pending.length - 1; index >= 0; index--) {
            const pending = cfg.pending[index];
            if (pending.state === "REQUESTED" && pending.deadline <= timestamp) {
                pro.sendBuilderRequest(cfg, pending);
            } else if (pending.state === "SPAWNING" && pending.deadline <= timestamp) {
                cfg.pending.splice(index, 1);
            }
        }
        // 在下一波守卫出发前先请求替补 worker，即使 spawn 串行也能及时走到虫洞。
        const convoy = guard?.singleSquad && guard.audit?.formation === "A1H1" && !preserve;
        const lead = convoy ? Math.max(BUILDER_REPLACEMENT_LEAD_TICKS, 650) : BUILDER_REPLACEMENT_LEAD_TICKS;
        const workers = pro.countLocalBuilders(cfg.roomName, lead);
        const want = preserve ? 1 : normalizeBuilderCount(cfg.builders, DEFAULT_BUILDER_COUNT);
        if (workers + cfg.pending.length >= want) {
            pro.recordOperation(cfg, "BUILDERS_IN_FLIGHT", {
                workers: pro.countLocalBuilders(cfg.roomName), coveringWorkers: workers,
                pending: cfg.pending.length, target: want,
            });
            return;
        }
        // 旧配置没路线时补一次（只查一次）
        if (!cfg.path && cfg.legacy && !cfg.legacyPathChecked) {
            cfg.legacyPathChecked = true;
            if (global.StrategyClaimCrossShard && typeof StrategyClaimCrossShard.getPath == "function") {
                cfg.path = copyPath(StrategyClaimCrossShard.getPath());
            }
        }
        if (!copyPath(cfg.path)) {
            pro.recordOperation(cfg, "BLOCKED_NO_PATH", { legacy: !!cfg.legacy });
            return;
        }
        if (!validShardName(cfg.originShard) || !validRoomName(cfg.spawnRoom) || !global.ManagerCrossShard
            || typeof ManagerCrossShard.addCrossShardRequest != "function") {
            pro.recordOperation(cfg, "BLOCKED_NO_SPAWN_CONFIG", {});
            return;
        }
        const pending: any = {
            slotId: Game.shard.name + ":" + cfg.roomName + ":" + Game.time + ":" + cfg.nextSlotSeq++,
            state: "REQUESTED",
            attempts: 0,
        };
        cfg.pending.push(pending);
        // 配置写坏时也不能让 Memory 无限增长
        while (cfg.pending.length > want) cfg.pending.shift();
        pro.sendBuilderRequest(cfg, pending);
    },

    /** 用「在场的援建爬」清掉已经不存在的 pending（避免重复派单）。 */
    reconcilePending(cfg: any): void {
        cfg.pending = Array.isArray(cfg.pending) ? cfg.pending : [];
        const present: any = {};
        Object.keys(Game.creeps || {}).forEach((name: string) => {
            const creep = Game.creeps[name] as any;
            const memory = (creep && creep.memory) || {};
            if (memory.roomName !== cfg.roomName
                || (memory.role !== BUILDER_ROLE && memory.crossShardBuildRoom !== cfg.roomName)) return;
            let slotId = memory.crossShardBuildSlotId;
            if (!slotId && Array.isArray(memory.tasks)) {
                const task = memory.tasks.find((item: any) => item && item.taskName === TASK_BUILD_ROOM && item.slotId);
                if (task) slotId = task.slotId;
            }
            if (slotId) present[slotId] = true;
        });
        cfg.pending = cfg.pending.filter((pending: any) => !present[pending.slotId]);
    },

    /** 数目标房里还活着的援建爬（可要求剩余寿命大于 minimumTtl）。 */
    countLocalBuilders(roomName: string, minimumTtl = 0): number {
        return Object.keys(Game.creeps || {}).filter((name: string) => {
            const creep = Game.creeps[name] as any;
            const memory = (creep && creep.memory) || {};
            return memory.roomName === roomName
                && (memory.role === BUILDER_ROLE || memory.crossShardBuildRoom === roomName)
                && (!Number.isFinite((creep as any).ticksToLive) || (creep as any).ticksToLive > minimumTtl);
        }).length;
    },

    /** 向源片发一条孵化请求（带 slotId/requestId/路线/体型描述）。 */
    sendBuilderRequest(cfg: any, pending: any): boolean {
        const route = copyPath(cfg.path);
        if (!route) return false;
        const requestId = Game.shard.name + ":" + cfg.roomName + ":" + Game.time + ":" + cfg.nextRequestSeq++;
        const deadline = now() + REQUEST_TIMEOUT_MS;
        pending.requestId = requestId;
        pending.state = "REQUESTED";
        pending.deadline = deadline;
        pending.attempts = (pending.attempts || 0) + 1;
        const tasks: any[] = [
            { taskName: TASK_BUILD_ROOM, roomName: cfg.roomName, slotId: pending.slotId },
            {
                taskName: TASK_MOVE_BY_PATH,
                path: route.path.map((point: any) => ({
                    shard: point.shard, roomName: point.roomName, x: point.x, y: point.y,
                })),
                index: 0,
            },
        ];
        // 这里只描述「理想体型」，源片会按现场能量换成付得起的最大变体。
        const body = pro.preferredBuilderBody();
        if (cfg.requireKeeperPost) tasks[0].requireKeeperPost = true;
        const impact = Memory.crossShardGarrisons?.[cfg.roomName]?.recoveryImpact;
        if (Number.isInteger(impact) && Game.time < impact) tasks[0].preserveUntil = impact;
        if (Number.isInteger(impact) && Game.time > impact + 3 && cfg.requireKeeperPost) tasks[0].rebuild = true;
        const mission = {
            func: "spawnCrossShardBuilder",
            data: {
                requestId,
                slotId: pending.slotId,
                expiresAt: deadline,
                targetShard: Game.shard.name,
                targetRoomName: cfg.roomName,
                originShard: cfg.originShard,
                spawnRoom: cfg.spawnRoom,
                body,
                role: BUILDER_ROLE,
                tasks,
            },
        };
        ManagerCrossShard.addCrossShardRequest(cfg.originShard, mission, "crossShardBuilder:" + requestId);
        pro.recordOperation(cfg, "DISPATCHING", {
            workers: pro.countLocalBuilders(cfg.roomName),
            pending: cfg.pending.length,
            requestId,
            attempts: pending.attempts,
        });
        return true;
    },

    /** 源片任务处理器：忙就返回 false 让请求按 mission TTL 重试。 */
    spawnCrossShardBuilder(data: any): boolean {
        if (!data || !data.requestId || !data.slotId || !validRoomName(data.spawnRoom)
            || !validRoomName(data.targetRoomName) || !Array.isArray(data.body)
            || !data.body.length || !Array.isArray(data.tasks) || data.role !== BUILDER_ROLE) return false;
        if (data.originShard && data.originShard !== Game.shard.name) return false;
        const receiptKey = String(data.targetShard || "") + ":" + String(data.slotId);
        const receipts = pro.cleanupSourceReceipts();
        if (receipts[receiptKey]) {
            return pro.sendSpawnReceipt(data, receipts[receiptKey]);
        }
        if (!data.targetShard || !data.expiresAt || now() >= data.expiresAt) {
            return pro.sendExpiredReceipt(data);
        }
        const guard = Memory.crossShardGarrisons?.[data.targetRoomName];
        // 战斗进行中先在主房备一只维护 worker；维护路线过洞前同样要求安全驻守。
        const preserve = Number.isInteger(data.tasks[0]?.preserveUntil) && guard?.remote?.preserve === true
            && guard.active && guard.originShard === Game.shard.name && guard.targetShard === data.targetShard
            && guard.remote.open && now() - guard.remote.observedAt >= 0 && now() - guard.remote.observedAt <= 150000;
        if (Number.isInteger(data.tasks[0]?.preserveUntil) && !preserve) return false;
        const report = guard?.remote;
        // 排队请求可能比行动活得久：正常备料排在下一对之前，
        // 但过期的请求不能再孵爬。
        if (pro.needsPairEscort(guard) && (guard.remote?.aidComplete || !pro.escortSource(guard))) return false;
        // 四人驻守全部出 spawn 后，源片才允许提前孵化灾后援建。
        const stage = data.tasks[0]?.rebuild && guard?.active && guard.singleSquad
            && guard.originShard === Game.shard.name && guard.targetShard === data.targetShard
            && report?.open && report.rebuild && !report.routeBlocked && !report.flagConflict
            && now() - report.observedAt >= 0 && now() - report.observedAt <= 150000
            && Number.isInteger(guard.wave) && [0, 1, 2, 3].every((slot: number) => {
                const c = Game.creeps[guard.roster?.[slot]?.name]; const t = c?.lastTask?.();
                return (c?.ticksToLive ?? 0) > 500 && t?.taskName === "crossShardGarrison" && t.gateColumn
                    && t.roomName === data.targetRoomName && t.wave === guard.wave && t.slot === slot;
            });
        const escort = pro.escortSource(guard) && guard.targetShard === data.targetShard
            && guard.wave && [0, 1].every((slot: number) => {
                const c = Game.creeps[guard.roster?.[slot]?.name];
                const t = c?.memory?.tasks?.find((t: any) => t.taskName === "crossShardGarrison");
                return t?.roomName === data.targetRoomName && t.wave === guard.wave && t.slot === slot
                    && t.formation === "A1H1" && !t.portalReleased;
            });
        if (!preserve && !stage && !escort && (guard?.singleSquad || guard?.keeper || guard?.remote?.aidWave || data.tasks.some((t: any) => t.requireKeeperPost))
            && (guard?.targetShard !== data.targetShard || !pro.reliefReady(data.targetRoomName))) return false;
        const room: any = Game.rooms[data.spawnRoom];
        if (!room || room.name !== data.spawnRoom || !room.my || !room.find(FIND_MY_SPAWNS).length) return false;
        // 用户政策（2026-11-18）：出兵房 RCL 必须 >4，否则只能产出小体型 builder
        // （大房容量才供得起 3000 的满配 48 部件）。返回 false 会按 TTL 重试。
        if (((room.controller && room.controller.level) || 0) <= 4) return false;
        if (!global.StationHive || typeof StationHive.trySpawn != "function") return false;

        // 旧目标片发来的请求带的是更小的体型 —— 一律按出兵房当下的真实预算重算。
        const energyBudget = pro.sourceSpawnEnergyBudget(room);
        const maintenance = preserve ? [WORK, WORK, ...Array(10).fill(CARRY), ...Array(12).fill(MOVE)] : null;
        const fullCost = pro.bodyCost(maintenance || pro.preferredBuilderBody());
        const capacity = typeof room.getEnergyCapacityAvailable == "function"
            ? room.getEnergyCapacityAvailable() : room.energyCapacityAvailable;
        // 满配付得起但在被抽空时先等回血（返回 false 让它重试）；
        // 只有临近 deadline 才退化成「付得起的最大体型」，保证援建不会停摆。
        if (fullCost > 0 && energyBudget < fullCost
            && typeof capacity == "number" && capacity >= fullCost
            && data.expiresAt - now() > FULL_BODY_WAIT_MS) {
            return false;
        }
        const spawnBody = maintenance || pro.affordableBuilderBody(energyBudget);
        if (!spawnBody.length) return false;
        const spawnCost = pro.bodyCost(spawnBody);
        if (spawnCost > energyBudget) return false;
        if (room.spawnFailure) return false;
        const freeSpawns = room.find(FIND_MY_SPAWNS).filter((spawn: any) => !spawn.spawning
            && !(room.spawnedMap && room.spawnedMap[spawn.id])
            && (room.level === 8 || !spawn.isActive || spawn.isActive()));
        if (!freeSpawns.length) return false;

        const creepName = StationHive.trySpawn(room, data.targetRoomName, spawnBody, data.role, data.tasks);
        if (!creepName) return false;
        const receipt = { creepName: String(creepName), createdAt: now(), createdTick: Game.time };
        receipts[receiptKey] = receipt;
        pro.cleanupSourceReceipts();
        return pro.sendSpawnReceipt(data, receipt);
    },

    /**
     * 与普通援建一致的 **1:1:2**（WORK:CARRY:MOVE）满配：12 组 = 48 部件 / 3000 能量。
     * 用户 2026-11-18：不再用 10:15:25 的重载货体型，且必须**交错排列**
     * `1W1C2M 1W1C2M …` —— 受伤从 body 前端扣部件时仍保持 1:1:2，不会先掉光某种能力。
     */
    preferredBuilderBody(): any[] {
        return pro.aidBodyChunks(BUILDER_GROUP_SIZE);
    },

    /** 交错 1:1:2 体型：每组 [WORK, CARRY, MOVE, MOVE]（250 能量）。 */
    aidBodyChunks(groups: number): any[] {
        const body: any[] = [];
        for (let i = 0; i < groups; i++) body.push(WORK, CARRY, MOVE, MOVE);
        return body;
    },

    /** 按可用预算生成交错 1:1:2 体型（每组 250 能量），最多 12 组。 */
    affordableBuilderBody(energyBudget: any): any[] {
        if (typeof energyBudget != "number" || energyBudget < BUILDER_GROUP_ENERGY) return [];
        return pro.aidBodyChunks(Math.min(BUILDER_GROUP_SIZE, Math.floor(energyBudget / BUILDER_GROUP_ENERGY)));
    },

    /** 出兵房可用能量预算：取 available / 本 tick 已花记账 / 容量三者最小。 */
    sourceSpawnEnergyBudget(room: any): number {
        const available = room.getEnergyAvailable ? room.getEnergyAvailable() : room.energyAvailable;
        if (typeof available != "number" || !isFinite(available)) return 0;
        let budget = available;
        if (typeof room.currentEnergyAvailable == "number" && isFinite(room.currentEnergyAvailable)) {
            budget = Math.min(budget, room.currentEnergyAvailable);
        }
        const capacity = typeof room.getEnergyCapacityAvailable == "function"
            ? room.getEnergyCapacityAvailable() : room.energyCapacityAvailable;
        if (typeof capacity == "number" && isFinite(capacity)) budget = Math.min(budget, capacity);
        return Math.max(0, budget);
    },

    /** 体型成本：交给 Utils（生产环境必装）；最小测试环境返回 0，由 StationHive 把关。 */
    bodyCost(body: any): number {
        if (global.Utils && typeof Utils.getBodyEnergyNeed == "function") return Utils.getBodyEnergyNeed(body);
        return 0;
    },

    /** 清理源片回执（按墙钟与 tick 双口径过期，并限制条数）。 */
    cleanupSourceReceipts(): any {
        const receipts = Memory.crossShardBuilderReceipts = Memory.crossShardBuilderReceipts || {};
        const timestamp = now();
        Object.keys(receipts).forEach((key: string) => {
            const receipt = receipts[key];
            if (!receipt || timestamp - receipt.createdAt > SOURCE_RECEIPT_TTL_MS
                || Game.time - receipt.createdTick > SOURCE_RECEIPT_TTL_TICKS) delete receipts[key];
        });
        const keys = Object.keys(receipts);
        if (keys.length > SOURCE_RECEIPT_LIMIT) {
            keys.sort((left: string, right: string) => receipts[left].createdAt - receipts[right].createdAt);
            while (keys.length > SOURCE_RECEIPT_LIMIT) delete receipts[keys.shift() as string];
        }
        return receipts;
    },

    /** 回执：这条请求已过期（目标片据此立刻重发）。 */
    sendExpiredReceipt(data: any): boolean {
        if (!data.targetShard || !global.ManagerCrossShard) return false;
        ManagerCrossShard.addCrossShardRequest(data.targetShard, {
            func: "crossShardBuilderSpawned",
            data: { roomName: data.targetRoomName, slotId: data.slotId, requestId: data.requestId, expired: true },
        }, "crossShardBuilderAck:" + data.requestId);
        return true;
    },

    /** 回执：这只爬已经在出兵房孵化出来了。 */
    sendSpawnReceipt(data: any, receipt: any): boolean {
        if (!data.targetShard || !global.ManagerCrossShard) return false;
        ManagerCrossShard.addCrossShardRequest(data.targetShard, {
            func: "crossShardBuilderSpawned",
            data: {
                roomName: data.targetRoomName, slotId: data.slotId, requestId: data.requestId,
                creepName: receipt.creepName, spawned: true,
            },
        }, "crossShardBuilderAck:" + data.requestId);
        return true;
    },

    /** 目标片收执：重复回执是幂等的。 */
    crossShardBuilderSpawned(data: any): boolean {
        if (!data || !data.roomName || !data.slotId) return true;
        pro.migrateLegacyConfig();
        const cfg = ensureBuildMap()[data.roomName];
        if (!cfg || !Array.isArray(cfg.pending)) return true;
        const pending = cfg.pending.find((item: any) => item.slotId === data.slotId);
        if (!pending) return true;
        if (data.expired) {
            if (pending.state !== "SPAWNING" && pending.requestId === data.requestId) pending.deadline = now();
            return true;
        }
        if (data.spawned && pending.state !== "SPAWNING") {
            pending.state = "SPAWNING";
            pending.creepName = data.creepName;
            pending.acceptedAt = now();
            pending.deadline = now() + TRANSIT_TIMEOUT_MS;
            pro.recordOperation(cfg, "WORKER_IN_TRANSIT", {
                slotId: pending.slotId,
                creepName: pending.creepName,
                pending: cfg.pending.length,
            });
        }
        return true;
    },

    /** 兼容旧调用：只保证有 spawn 工地（不含派单）。 */
    ensureSpawnSite(room: any): boolean {
        const cfg = ensureBuildMap()[room.name] || { roomName: room.name, pending: [] };
        let roomMemory = getRoomMemory(room);
        const sites = room.find(FIND_MY_CONSTRUCTION_SITES);
        if (sites.some((site: any) => site.structureType === STRUCTURE_SPAWN_SITE)) return true;
        if (!roomMemory.structMap?.[STRUCTURE_SPAWN_SITE]?.length && !pro.ensureBlueprint(room, cfg)) return false;
        roomMemory = getRoomMemory(room);
        if (roomMemory.structMap && global.StrategyClaim && StrategyClaim.ensureConstructionSites) {
            try { StrategyClaim.ensureConstructionSites(room); } catch (e) { /* 下一趟重试 */ }
        }
        return room.find(FIND_MY_CONSTRUCTION_SITES).some((site: any) => site.structureType === STRUCTURE_SPAWN_SITE);
    },
};

/**
 * 目标房里可选的能量来源（掉落/墓碑/废墟/带 store 的结构）。
 * **绝不从 Hive（spawn/extension）抽能量** —— 那是 invader 来时产防守爬的储备；
 * 援建爬只从源/掉落/容器/废墟/墓碑取能，并负责把 Hive 填满。
 */
function availableEnergyCaches(room: any): any[] {
    const entries: any[] = [];
    const add = (object: any, kind: string, amount: any): void => {
        if (object && typeof amount == "number" && amount > 0 && object.pos) entries.push({ object, kind, amount });
    };
    if (typeof FIND_DROPPED_RESOURCES != "undefined") {
        room.find(FIND_DROPPED_RESOURCES).forEach((resource: any) => {
            if (resource.resourceType === RESOURCE_ENERGY) add(resource, "drop", resource.amount);
        });
    }
    if (typeof FIND_TOMBSTONES != "undefined") {
        room.find(FIND_TOMBSTONES).forEach((tombstone: any) => add(tombstone, "store",
            (tombstone.store && tombstone.store[RESOURCE_ENERGY]) || 0));
    }
    if (typeof FIND_RUINS != "undefined") {
        room.find(FIND_RUINS).forEach((ruin: any) => add(ruin, "store",
            (ruin.store && ruin.store[RESOURCE_ENERGY]) || 0));
    }
    if (typeof FIND_STRUCTURES != "undefined") {
        room.find(FIND_STRUCTURES).forEach((structure: any) => {
            // 绝不从 Hive（spawn/extension）抽能量：那是 invader 来时产防守爬的
            // 储备。援建爬只能从源/掉落/容器/废墟/墓碑取能，并负责把 Hive 填满。
            if (!["storage", "terminal", "container", "link"].includes(structure.structureType)) return;
            if (structure.store) add(structure, "store", structure.store[RESOURCE_ENERGY] || 0);
        });
    }
    return entries;
}

// 满载搬运工必须能走出矿坑。卡住后改用原生新路径，并让载货援建爬先于来挖矿的移动。
function builderStep(creep: any, target: any, range: number, task: any): void {
    const p = creep.pos; const key = p.x + 50 * p.y;
    const last = task.step;
    const stuck = last?.tile === key && last.target === target.id && last.tick === Game.time - 1 && !creep.fatigue ? last.stuck + 1 : 0;
    task.step = { tile: key, target: target.id, tick: Game.time, stuck };
    const retry = stuck >= 2 || creep.memory.lastPos?.time >= 5;
    // 空手矿工在拥挤矿点给满载回程者让路。
    if (task.gathering && stuck >= 2 && stuck < 4 && creep.pos.nearPos && creep.room?.lookForAt) {
        const around = creep.pos.nearPos(1);
        if (around.some((pos: any) => creep.room.lookForAt(LOOK_CREEPS, pos.x, pos.y).some((o: any) => o.my &&
            o.memory.role === "crossShardBuilder" && o.store[RESOURCE_ENERGY] && !o.lastTask()?.gathering))) {
            const step = around.find((q: any) => !q.isBorder() && q.walkable(true) && q.getRangeTo(target) > 1);
            if (step) return creep.move(creep.pos.getDirectionTo(step));
        }
    }
    if (retry && task.gathering && stuck >= 4) {
        task.avoidSource = task.sourceId;
        task.retrySourceAt = Game.time + 15;
        delete task.sourceId;
    }
    const native = retry && creep.originMoveTo && !global.StationDefense?.isCivilianMoveRestricted?.(creep);
    const result = (native ? creep.originMoveTo : creep.moveTo).call(creep, target,
        { range, maxRooms: 1, reusePath: retry ? 0 : 10, ignoreCreeps: !retry });
    if (typeof ERR_NO_PATH !== "undefined" && result === ERR_NO_PATH && task.gathering && task.sourceId) {
        task.avoidSource = task.sourceId;
        task.retrySourceAt = Game.time + 15;
        delete task.sourceId;
    }
}

/** 选采集目标：先沿用本任务上次的源，其次最近的缓存，最后按负载分散到矿点。 */
function chooseEnergyTarget(creep: any, room: any, task: any): any {
    let cached = availableEnergyCaches(room);
    let sources = room.find(FIND_SOURCES).filter((source: any) => source.energy > 0)
        .map((source: any) => ({ object: source, kind: "source", amount: source.energy }));
    const siege = global.StationSiege?.get(room);
    if (siege) {
        sources = sources.filter((s: any) => siege.safe(s.object.pos));
        cached = cached.filter((s: any) => siege.safe(s.object.pos));
    }
    const blocked = task?.retrySourceAt > Game.time ? task.avoidSource : undefined;
    if (blocked) {
        cached = cached.filter((e: any) => e.object.id !== blocked);
        if (sources.length > 1) sources = sources.filter((e: any) => e.object.id !== blocked);
    }
    // 即使上一 tick 钉住了快过期的残骸也要拒绝。把绕路成本与本地采集（含回程）相比。
    const harvest = (creep.getActiveBodyparts?.(WORK) || 0) * (global.HARVEST_POWER || 2);
    cached = cached.filter((entry: any) => {
        const p = entry.object.pos; const steps = Math.max(0, creep.pos.getRangeTo(p) - 1);
        if (steps === 0) return true;
        if (entry.object.ticksToDecay <= steps + 1 || creep.ticksToLive <= steps + 1) return false;
        if (!sources.length || !harvest) return true;
        if (p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49) return false;
        const usable = Math.min(entry.amount, creep.store.getFreeCapacity(RESOURCE_ENERGY));
        return usable >= Math.min(2 * steps * harvest, creep.store.getFreeCapacity(RESOURCE_ENERGY));
    });
    const candidates = cached.concat(sources);
    if (task && task.sourceId) {
        const selected = candidates.find((entry: any) => entry.object.id === task.sourceId);
        if (selected) return selected;
    }
    if (cached.length) {
        cached.sort((left: any, right: any) => creep.pos.getRangeTo(left.object) - creep.pos.getRangeTo(right.object));
        return cached[0];
    }
    // 矿点按「已认领数量」分散，多个援建爬不会挤同一个源。
    const assigned: any = {};
    Object.keys(Game.creeps || {}).forEach((name: string) => {
        const other = Game.creeps[name] as any;
        if (other === creep || !other.memory || other.memory.roomName !== room.name
            || other.memory.role !== BUILDER_ROLE) return;
        const tasks = other.memory.tasks || [];
        const buildTask = tasks.find((item: any) => item && item.taskName === TASK_BUILD_ROOM);
        if (buildTask && buildTask.gathering !== false && buildTask.sourceId) assigned[buildTask.sourceId] = (assigned[buildTask.sourceId] || 0) + 1;
    });
    // 计入到实际工地的回程。看似近的矿点在墙后被挡住，可能耗掉剩余大半工作寿命。
    const site = global.StationWork?.recoverySite?.(room);
    const score = (entry: any): number => {
        const src = entry.object; const count = assigned[src.id] || 0;
        if (!site || !src.pos.findPathTo) return count * 100 + creep.pos.getRangeTo(src);
        const lengths = room._aidLengths ||= {};
        if (lengths[src.id] === undefined) {
            const path = src.pos.findPathTo(site.pos, { range: 3, maxRooms: 1, ignoreCreeps: true, maxOps: 1800 });
            const end = path.at(-1) || src.pos;
            lengths[src.id] = Math.max(Math.abs(end.x - site.pos.x), Math.abs(end.y - site.pos.y)) <= 3 ? path.length : 100;
        }
        const length = lengths[src.id];
        return (2 * length) + creep.pos.getRangeTo(src) + count * 12;
    };
    sources.sort((a: any, b: any) => score(a) - score(b));
    return sources[0];
}

/** 采集一次（掉落捡起/结构取出/矿点挖），并把选中源记进任务。 */
function gatherBootstrapEnergy(creep: any, room: any, task: any): boolean {
    const target = chooseEnergyTarget(creep, room, task);
    if (!target) return false;
    task.sourceId = target.object.id;
    let result: any;
    if (target.kind === "drop") result = creep.pickup(target.object);
    else if (target.kind === "store") result = creep.withdraw(target.object, RESOURCE_ENERGY);
    else result = creep.harvest(target.object);
    if (result === ERR_NOT_IN_RANGE) builderStep(creep, target.object, 1, task);
    else if (result === OK) delete task.step;
    return result === OK || result === ERR_NOT_IN_RANGE;
}

/**
 * 道路工地阶段的「直升 RCL2」专责爬判定：每房指一只离控制器最近且身上有货的援建爬。
 * room 对象每 tick 重建，所以其它爬共享同一份决定。
 */
function isRoadBootstrapUpgrader(creep: any, room: any): boolean {
    if (room._crossShardRoadUpgrader === undefined) {
        let lead = creep;
        let range = creep.pos.getRangeTo(room.controller);
        for (const other of room.find(FIND_MY_CREEPS)) {
            const c: any = other;
            if (c === creep || c.spawning || c.memory?.role !== BUILDER_ROLE || !c.store[RESOURCE_ENERGY]) continue;
            const task = c.lastTask();
            if (task?.taskName !== TASK_BUILD_ROOM || task.roomName !== room.name
                || (task.gathering && c.store.getFreeCapacity(RESOURCE_ENERGY) > 0)) continue;
            const d = c.pos.getRangeTo(room.controller);
            if (d < range || (d === range && c.name < lead.name)) {
                lead = c;
                range = d;
            }
        }
        room._crossShardRoadUpgrader = lead.name;
    }
    return room._crossShardRoadUpgrader === creep.name;
}

/** 援建爬主循环：到场 → 装货 → 填 Hive / 施工 / 升级（RCL3 后转普通 worker）。 */
Creep.prototype.buildCrossShardRoom = function (this: any): void {
    const task = this.lastTask();
    if (!task || !task.roomName) return;
    const roomName = task.roomName;
    this.memory.crossShardBuildRoom = roomName;
    if (task.slotId) this.memory.crossShardBuildSlotId = task.slotId;

    // 有 observer 视野 ≠ 爬已经在目标房
    if (this.pos.roomName !== roomName) {
        if (pro.holdRelief(this)) return;
        this.goTo(new RoomPosition(25, 25, roomName));
        return;
    }
    const room: any = Game.rooms[roomName];
    if (!room) {
        this.goTo(new RoomPosition(25, 25, roomName));
        return;
    }
    if (room.memory?.downgradeReserveTicks && pro.reserveUpgrade(this)) return;
    const spawns = room.find(FIND_MY_SPAWNS);
    const level = room.controller ? (room.controller.level || 0) : 0;
    const requireKeeperPost = Memory.crossShardBuilds?.[roomName]?.requireKeeperPost === true;
    if (spawns.length && level >= 3
        && !(requireKeeperPost && (Number.isInteger(Memory.crossShardGarrisons?.[roomName]?.recoveryImpact)
            || room.find(FIND_MY_CONSTRUCTION_SITES).length))) {
        // 标准 bootstrap 在 RCL3 移交本地经济；keeper-post 援建在 RCL3 以上继续修己方工地，
        // 工地清空后再移交，且不丢货。
        this.memory.role = "worker";
        delete this.memory.crossShardBuildRoom;
        delete this.memory.crossShardBuildSlotId;
        this.memory.tasks.pop();
        return;
    }

    const rawSites = room.find(FIND_MY_CONSTRUCTION_SITES);
    const sites = rawSites.filter((site: any) => !global.StationWork?.inNukeBlast?.(room, site.pos));
    const byRange = (left: any, right: any): number => this.pos.getRangeTo(left) - this.pos.getRangeTo(right);
    // 优先 spawn 工地；已有 spawn 后按正常建造优先级施工（由 bootstrap/keeper-post
    // 策略决定是否继续施工）。在途核弹 5x5 内的工地等落地后再建，避免白费能量。
    const recovery = global.StationWork?.recoverySite?.(room);
    const spawnSite = sites.filter((site: any) => site.structureType === STRUCTURE_SPAWN_SITE).sort(byRange)[0];
    const buildPriority = (site: any): number => global.StationWork && typeof global.StationWork.buildSitePriority === "function"
        ? global.StationWork.buildSitePriority(site)
        : (site.structureType === STRUCTURE_SPAWN ? 0 : 1);
    let buildSite = recovery;
    if (!buildSite) {
        buildSite = spawns.length
            ? sites.slice().sort((left: any, right: any) => buildPriority(left) - buildPriority(right) || byRange(left, right))[0]
            : sites.find((s: any) => s.structureType === "tower") || spawnSite;
        // 一颗在途核弹可能覆盖所有计划中的 spawn 地块：没有安全 spawn 工地时，
        // 先建其它安全设施。
        if (!buildSite && !spawns.length && rawSites.some((s: any) => s.structureType === STRUCTURE_SPAWN)) {
            const order = [STRUCTURE_EXTENSION, STRUCTURE_TERMINAL, STRUCTURE_STORAGE];
            for (const type of order) {
                buildSite = sites.filter((s: any) => s.structureType === type).sort((a: any, b: any) =>
                    b.progress - a.progress || byRange(a, b))[0];
                if (buildSite) break;
            }
        }
    }
    const controller = room.controller;
    const controllerUrgent = controllerUpgradeDue(controller, level);

    // 空手开始采集后要装满再走：一次 harvest 只有 12 能量，立刻转施工会把寿命耗在往返上。
    const energy = this.store[RESOURCE_ENERGY] || 0;
    if (energy === 0) task.gathering = true;
    // 给回程和至少一次施工动作留够寿命。
    if (energy > 0 && task.gathering && recovery && this.ticksToLive <= this.pos.getRangeTo(recovery) * 2 + 12)
        task.gathering = false;
    if (task.gathering && !(controllerUrgent && energy > 0)) {
        if (this.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            const gathering = gatherBootstrapEnergy(this, room, task);
            if (gathering || energy === 0) return;
        }
        // 满了或暂时没得采：用手上的货，不要无限等枯竭的源
        task.gathering = false;
        delete task.sourceId;
    }

    // 降级保护只在剩余降级时间低于满值的 3/4 时升级；其余时间正常修建。
    if (controllerUrgent && energy > 0 && controller && !controller.upgradeBlocked) {
        const result = this.upgradeController(controller);
        if (result === ERR_NOT_IN_RANGE) this.moveTo(controller, { range: 3, reusePath: 20 });
        return;
    }
    if (energy > 0) {
        // 新塔在普通 hive 物流建立前需要先备射击用能。
        if (!spawns.length || !room.storage) {
            const tower = room.tower?.find((t: any) => t.my !== false && t.isActive?.() !== false
                && !(room.used?.[t.id] > 0) && (room.memory?.towerRefillAt != null && global.StationTower?.needsRefill
                    ? StationTower.needsRefill(room, t) : (t.store?.[RESOURCE_ENERGY] || 0) < (room.memory?.disableTowerRepair === true
                    ? (t.store?.getCapacity?.(RESOURCE_ENERGY) || 1000) : 300)) && !t._reliefDelivery);
            if (tower) {
                tower._reliefDelivery = true;
                if (this.transfer(tower, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) builderStep(this, tower, 1, task);
                return;
            }
        }
        // 一只快递爬先恢复本地 spawn 产能；其余援建爬继续建 extension，
        // 不全都去填同一个 spawn。
        if (requireKeeperPost && spawns.length && !room.storage && room.energyAvailable < 300
            && !room._bootstrapDelivery && !room.creeps?.("worker", false)?.some((c: any) => c.spawning || c.ticksToLive > 75)) {
            const spawn = spawns.find((s: any) => s.store?.getFreeCapacity(RESOURCE_ENERGY) > 0);
            if (spawn) {
                room._bootstrapDelivery = true;
                if (this.transfer(spawn, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) builderStep(this, spawn, 1, task);
                return;
            }
        }
        if (recovery) {
            delete task.sourceId;
            if (this.build(recovery) === ERR_NOT_IN_RANGE) builderStep(this, recovery, 3, task);
            return;
        }
        // 优先填满 Hive：保证 invader 来时 spawn 有能量产防守爬
        const hiveTarget = room.find(FIND_STRUCTURES)
            .filter((s: any) => (s.structureType === STRUCTURE_SPAWN || s.structureType === STRUCTURE_EXTENSION)
                && s.store && s.store.getFreeCapacity(RESOURCE_ENERGY) > 0)
            .sort(byRange)[0];
        if (hiveTarget) {
            if (this.transfer(hiveTarget, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) builderStep(this, hiveTarget, 1, task);
            return;
        }
        // RCL1 的蓝图会持续补道路工地：关键工地完成后留一只援建爬升 RCL2，
        // 其余继续施工，不依赖本地有常规 worker。
        const roadUpgrade = level === 1 && spawns.length && controller && !controller.upgradeBlocked
            && sites.length && sites.every((site: any) => site.structureType === STRUCTURE_ROAD)
            && isRoadBootstrapUpgrader(this, room);
        if (buildSite && !roadUpgrade) {
            if (this.build(buildSite) === ERR_NOT_IN_RANGE) builderStep(this, buildSite, 3, task);
            return;
        }
        if (controller && !controller.upgradeBlocked && (controllerUrgent || roadUpgrade)) {
            const result = this.upgradeController(controller);
            if (result === ERR_NOT_IN_RANGE) this.moveTo(controller, { range: 3, reusePath: 20 });
            return;
        }
        return;
    }
    gatherBootstrapEnergy(this, room, task);
};

global.StrategyBuildCrossShard = pro;
global.missionFunc = global.missionFunc || {};
global.missionFunc.spawnCrossShardBuilder = (data: any): boolean => pro.spawnCrossShardBuilder(data);
global.missionFunc.crossShardBuilderSpawned = (data: any): boolean => pro.crossShardBuilderSpawned(data);

export { pro as buildCrossShard };
