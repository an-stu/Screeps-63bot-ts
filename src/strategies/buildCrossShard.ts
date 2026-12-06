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
    return hostiles.filter((creep: any) => {
        if (!creep) return false;
        if (typeof creep.getActiveBodyparts == "function") {
            return creep.getActiveBodyparts(ATTACK) > 0 || creep.getActiveBodyparts(RANGED_ATTACK) > 0;
        }
        return Array.isArray(creep.body) && creep.body.some((part: any) => part && part.hits !== 0
            && (part.type == ATTACK || part.type == RANGED_ATTACK));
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
        if (!validRoomName(roomName)) return false;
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
        const changed = operation.state != state;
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
        if (global.taskDispatchThrottle !== false && Game.time % BUILD_INTERVAL != 0) return;
        const builds = ensureBuildMap();
        Object.keys(builds).forEach((roomName: string) => {
            const cfg = builds[roomName];
            if (!cfg || cfg.roomName != roomName) return;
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
            if (!room || !room.my || !room.controller) return;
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

    /** 单个目标房的推进：接管 → 蓝图/工地 → 派单。 */
    execRoom(cfg: any): void {
        const room: any = Game.rooms[cfg.roomName];
        if (!room || !room.my || !room.controller) {
            pro.recordOperation(cfg, "WAITING_FOR_OWNERSHIP", { visible: !!room });
            return;
        }
        const spawns = room.find(FIND_MY_SPAWNS);
        const level = room.controller.level || 0;
        // RCL<3 持续援建（用户政策）：spawn 建成也不转本地自产，继续派跨片建筑爬，
        // 直到 RCL3 才 COMPLETE。低级房 spawn 只产防守爬。
        if (spawns.length && level >= 3) {
            pro.recordOperation(cfg, "COMPLETE", { mySpawns: spawns.length, level });
            delete ensureBuildMap()[cfg.roomName];
            if (Memory.crossShardBuild && (Memory.crossShardBuild.room == cfg.roomName
                || Memory.crossShardBuild.roomName == cfg.roomName)) delete Memory.crossShardBuild;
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
        let hasSpawnSite = sites.some((site: any) => site.structureType == STRUCTURE_SPAWN_SITE);

        if (!roomMemory.structMap?.[STRUCTURE_SPAWN_SITE]?.length && !hasSpawnSite) {
            if (!pro.ensureBlueprint(room, cfg)) return;
            roomMemory = getRoomMemory(room);
            sites = room.find(FIND_MY_CONSTRUCTION_SITES);
            hasSpawnSite = sites.some((site: any) => site.structureType == STRUCTURE_SPAWN_SITE);
        }
        if (roomMemory.structMap && global.StrategyClaim
            && typeof StrategyClaim.ensureConstructionSites == "function") {
            try { StrategyClaim.ensureConstructionSites(room); } catch (e) { /* 下一趟再查 */ }
            sites = room.find(FIND_MY_CONSTRUCTION_SITES);
            hasSpawnSite = sites.some((site: any) => site.structureType == STRUCTURE_SPAWN_SITE);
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
        // 武装敌对爬在场时暂停派单：必须放在 reconcile/重试**之前**，
        // 本 tick 一只都不该发出去；敌情消失后自动恢复，老 request 由超时逻辑清理。
        const threat = armedHostiles(Game.rooms && (Game.rooms as any)[cfg.roomName]);
        if (threat && threat.length) {
            pro.recordOperation(cfg, "BLOCKED_HOSTILES", {
                hostiles: threat.length,
                owners: [...new Set<any>(threat.map((creep: any) => creep.owner && creep.owner.username).filter(Boolean))].slice(0, 4),
            });
            return;
        }
        pro.reconcilePending(cfg);
        // 超时请求：REQUESTED 换 requestId 重发（slotId 不变，源片据此去重），
        // SPAWNING 且在宽限期内没到场的视为途中损失，直接弃掉这个 slot。
        const timestamp = now();
        for (let index = cfg.pending.length - 1; index >= 0; index--) {
            const pending = cfg.pending[index];
            if (pending.state == "REQUESTED" && pending.deadline <= timestamp) {
                pro.sendBuilderRequest(cfg, pending);
            } else if (pending.state == "SPAWNING" && pending.deadline <= timestamp) {
                cfg.pending.splice(index, 1);
            }
        }
        const workers = pro.countLocalBuilders(cfg.roomName, BUILDER_REPLACEMENT_LEAD_TICKS);
        const want = normalizeBuilderCount(cfg.builders, DEFAULT_BUILDER_COUNT);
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
            if (memory.roomName != cfg.roomName
                || (memory.role != BUILDER_ROLE && memory.crossShardBuildRoom != cfg.roomName)) return;
            let slotId = memory.crossShardBuildSlotId;
            if (!slotId && Array.isArray(memory.tasks)) {
                const task = memory.tasks.find((item: any) => item && item.taskName == TASK_BUILD_ROOM && item.slotId);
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
            return memory.roomName == roomName
                && (memory.role == BUILDER_ROLE || memory.crossShardBuildRoom == roomName)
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
        const tasks = [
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
            || !data.body.length || !Array.isArray(data.tasks) || data.role != BUILDER_ROLE) return false;
        if (data.originShard && data.originShard != Game.shard.name) return false;
        const receiptKey = String(data.targetShard || "") + ":" + String(data.slotId);
        const receipts = pro.cleanupSourceReceipts();
        if (receipts[receiptKey]) {
            return pro.sendSpawnReceipt(data, receipts[receiptKey]);
        }
        if (!data.targetShard || !data.expiresAt || now() >= data.expiresAt) {
            return pro.sendExpiredReceipt(data);
        }
        const room: any = Game.rooms[data.spawnRoom];
        if (!room || room.name != data.spawnRoom || !room.my || !room.find(FIND_MY_SPAWNS).length) return false;
        // 用户政策（2026-11-18）：出兵房 RCL 必须 >4，否则只能产出小体型 builder
        // （大房容量才供得起 3000 的满配 48 部件）。返回 false 会按 TTL 重试。
        if (((room.controller && room.controller.level) || 0) <= 4) return false;
        if (!global.StationHive || typeof StationHive.trySpawn != "function") return false;

        // 旧目标片发来的请求带的是更小的体型 —— 一律按出兵房当下的真实预算重算。
        const energyBudget = pro.sourceSpawnEnergyBudget(room);
        const fullCost = pro.bodyCost(pro.preferredBuilderBody());
        const capacity = typeof room.getEnergyCapacityAvailable == "function"
            ? room.getEnergyCapacityAvailable() : room.energyCapacityAvailable;
        // 满配付得起但在被抽空时先等回血（返回 false 让它重试）；
        // 只有临近 deadline 才退化成「付得起的最大体型」，保证援建不会停摆。
        if (fullCost > 0 && energyBudget < fullCost
            && typeof capacity == "number" && capacity >= fullCost
            && data.expiresAt - now() > FULL_BODY_WAIT_MS) {
            return false;
        }
        const spawnBody = pro.affordableBuilderBody(energyBudget);
        if (!spawnBody.length) return false;
        const spawnCost = pro.bodyCost(spawnBody);
        if (spawnCost > energyBudget) return false;
        if (room.spawnFailure) return false;
        const freeSpawns = room.find(FIND_MY_SPAWNS).filter((spawn: any) => !spawn.spawning
            && !(room.spawnedMap && room.spawnedMap[spawn.id])
            && (room.level == 8 || !spawn.isActive || spawn.isActive()));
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
        const pending = cfg.pending.find((item: any) => item.slotId == data.slotId);
        if (!pending) return true;
        if (data.expired) {
            if (pending.state != "SPAWNING" && pending.requestId == data.requestId) pending.deadline = now();
            return true;
        }
        if (data.spawned && pending.state != "SPAWNING") {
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
        let sites = room.find(FIND_MY_CONSTRUCTION_SITES);
        if (sites.some((site: any) => site.structureType == STRUCTURE_SPAWN_SITE)) return true;
        if (!roomMemory.structMap?.[STRUCTURE_SPAWN_SITE]?.length && !pro.ensureBlueprint(room, cfg)) return false;
        roomMemory = getRoomMemory(room);
        if (roomMemory.structMap && global.StrategyClaim && StrategyClaim.ensureConstructionSites) {
            try { StrategyClaim.ensureConstructionSites(room); } catch (e) { /* 下一趟重试 */ }
        }
        return room.find(FIND_MY_CONSTRUCTION_SITES).some((site: any) => site.structureType == STRUCTURE_SPAWN_SITE);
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
            if (resource.resourceType == RESOURCE_ENERGY) add(resource, "drop", resource.amount);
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
            if (structure.structureType == STRUCTURE_SPAWN || structure.structureType == STRUCTURE_EXTENSION) return;
            if (structure.store) add(structure, "store", structure.store[RESOURCE_ENERGY] || 0);
        });
    }
    return entries;
}

/** 选采集目标：先沿用本任务上次的源，其次最近的缓存，最后按负载分散到矿点。 */
function chooseEnergyTarget(creep: any, room: any, task: any): any {
    const cached = availableEnergyCaches(room);
    const sources = room.find(FIND_SOURCES).filter((source: any) => source.energy > 0)
        .map((source: any) => ({ object: source, kind: "source", amount: source.energy }));
    const candidates = cached.concat(sources);
    if (task && task.sourceId) {
        const selected = candidates.find((entry: any) => entry.object.id == task.sourceId);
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
        if (other === creep || !other.memory || other.memory.roomName != room.name
            || other.memory.role != BUILDER_ROLE) return;
        const tasks = other.memory.tasks || [];
        const buildTask = tasks.find((item: any) => item && item.taskName == TASK_BUILD_ROOM);
        if (buildTask && buildTask.sourceId) assigned[buildTask.sourceId] = (assigned[buildTask.sourceId] || 0) + 1;
    });
    sources.sort((left: any, right: any) => (assigned[left.object.id] || 0) - (assigned[right.object.id] || 0)
        || creep.pos.getRangeTo(left.object) - creep.pos.getRangeTo(right.object));
    return sources[0];
}

/** 采集一次（掉落捡起/结构取出/矿点挖），并把选中源记进任务。 */
function gatherBootstrapEnergy(creep: any, room: any, task: any): boolean {
    const target = chooseEnergyTarget(creep, room, task);
    if (!target) return false;
    task.sourceId = target.object.id;
    let result: any;
    if (target.kind == "drop") result = creep.pickup(target.object);
    else if (target.kind == "store") result = creep.withdraw(target.object, RESOURCE_ENERGY);
    else result = creep.harvest(target.object);
    if (result == ERR_NOT_IN_RANGE) creep.moveTo(target.object, { range: 1, reusePath: 20 });
    return result == OK || result == ERR_NOT_IN_RANGE;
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
    if (this.pos.roomName != roomName) {
        this.goTo(new RoomPosition(25, 25, roomName));
        return;
    }
    const room: any = Game.rooms[roomName];
    if (!room) {
        this.goTo(new RoomPosition(25, 25, roomName));
        return;
    }
    const spawns = room.find(FIND_MY_SPAWNS);
    const level = room.controller ? (room.controller.level || 0) : 0;
    if (spawns.length && level >= 3) {
        // RCL3 起才转本地经济；不 suicide、不丢货，交给常规 worker 管理器。
        this.memory.role = "worker";
        delete this.memory.crossShardBuildRoom;
        delete this.memory.crossShardBuildSlotId;
        this.memory.tasks.pop();
        return;
    }

    const sites = room.find(FIND_MY_CONSTRUCTION_SITES);
    const byRange = (left: any, right: any): number => this.pos.getRangeTo(left) - this.pos.getRangeTo(right);
    const spawnSite = sites.filter((site: any) => site.structureType == STRUCTURE_SPAWN_SITE).sort(byRange)[0];
    // RCL<3 持续援建：spawn 未建时优先 spawn；spawn 已建则援建任意工地（extension/road 等）。
    const buildSite = spawnSite || (spawns.length ? sites.slice().sort(byRange)[0] : undefined);
    const nearDowngrade = room.controller && room.controller.ticksToDowngrade !== undefined
        && room.controller.ticksToDowngrade < DOWNGRADE_PROTECTION_TICKS;

    // 空手开始采集后要装满再走：一次 harvest 只有 12 能量，立刻转施工会把寿命耗在往返上。
    let energy = this.store[RESOURCE_ENERGY] || 0;
    if (energy == 0) task.gathering = true;
    if (task.gathering && !(nearDowngrade && energy > 0)) {
        if (this.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            const gathering = gatherBootstrapEnergy(this, room, task);
            if (gathering || energy == 0) return;
        }
        // 满了或暂时没得采：用手上的货，不要无限等枯竭的源
        task.gathering = false;
    }

    // 控制器濒危优先保级（不可逆）
    if (nearDowngrade && energy > 0 && room.controller && !room.controller.upgradeBlocked) {
        const result = this.upgradeController(room.controller);
        if (result == ERR_NOT_IN_RANGE) this.moveTo(room.controller, { range: 3, reusePath: 20 });
        return;
    }
    if (energy > 0) {
        // 优先填满 Hive：保证 invader 来时 spawn 有能量产防守爬
        const hiveTarget = room.find(FIND_STRUCTURES)
            .filter((s: any) => (s.structureType == STRUCTURE_SPAWN || s.structureType == STRUCTURE_EXTENSION)
                && s.store && s.store.getFreeCapacity(RESOURCE_ENERGY) > 0)
            .sort(byRange)[0];
        if (hiveTarget) {
            if (this.transfer(hiveTarget, RESOURCE_ENERGY) == ERR_NOT_IN_RANGE) this.moveTo(hiveTarget, { range: 1, reusePath: 20 });
            return;
        }
        // RCL1 的蓝图会持续补道路工地：关键工地完成后留一只援建爬升 RCL2，
        // 其余继续施工，不依赖本地有常规 worker。
        const roadUpgrade = level === 1 && spawns.length && room.controller && !room.controller.upgradeBlocked
            && sites.length && sites.every((site: any) => site.structureType === STRUCTURE_ROAD)
            && isRoadBootstrapUpgrader(this, room);
        if (buildSite && !roadUpgrade) {
            if (this.build(buildSite) == ERR_NOT_IN_RANGE) this.moveTo(buildSite, { range: 3, reusePath: 20 });
            return;
        }
        // 无工地，或为道路队列预留的升 2 级爬 → 升级控制器
        if (room.controller && !room.controller.upgradeBlocked) {
            const result = this.upgradeController(room.controller);
            if (result == ERR_NOT_IN_RANGE) this.moveTo(room.controller, { range: 3, reusePath: 20 });
            return;
        }
    }
    gatherBootstrapEnergy(this, room, task);
};

global.StrategyBuildCrossShard = pro;
global.missionFunc = global.missionFunc || {};
global.missionFunc.spawnCrossShardBuilder = (data: any): boolean => pro.spawnCrossShardBuilder(data);
global.missionFunc.crossShardBuilderSpawned = (data: any): boolean => pro.crossShardBuilderSpawned(data);

export { pro as buildCrossShard };
