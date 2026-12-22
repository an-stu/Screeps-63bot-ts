/**
 * 占房策略（原 modules/strategy_claim.js，global.StrategyClaim）。
 *
 * 旗名 `claim_<目标房>`：把目标房从「无视野」一路推进到「有自己的 spawn 且清干净
 * 别人的建筑」，全程状态记在 `Memory.claimOperations[room]`（带 40 条有界历史）：
 *   SCOUTING → PLANNING → BUILDING_SPAWN → CLEANING → COMPLETE
 * 关键决策：
 *  · 别人的 storage/terminal 有货就先留着，等自己 RCL4 能建 storage / 货搬空再 destroy；
 *  · 无主的中立建筑（墙/路/容器）一律不拆 —— 旧逻辑会白啃 constructedWall；
 *  · `structure.destroy()` 在自己房里可直接删别人的建筑，零 CPU、不用派 cleaner。
 */

/** 判定某个结构是否属于「该清理的他人建筑」（storage/terminal 按存量与 RCL 豁免）。 */
function isClaimCleanupTarget(room: any, structure: any): boolean {
    if (!structure.hits || structure.structureType === STRUCTURE_CONTROLLER || structure.my) return false;
    // 别人的存储类建筑先留着（用户 2026-10-21）：本房还建不了 storage（RCL<4）
    // 或里面还有东西 ⇒ 留着；否则才拆。terminal 同理（有货就留）。
    if (structure.structureType === STRUCTURE_STORAGE) {
        const hasGoods = structure.store && structure.store.getUsedCapacity() > 0;
        const canBuildOwn = room.controller && room.controller.level >= 4;
        if (hasGoods || !canBuildOwn) return false;
    }
    if (structure.structureType === STRUCTURE_TERMINAL) {
        const hasGoods = structure.store && structure.store.getUsedCapacity() > 0;
        if (hasGoods) return false;
    }
    // 只拆「有主的、别人的」结构（用户 2026-10-21：别拆中立的建筑比如墙）
    return !!structure.owner;
}

/**
 * 远距离占房通道：不污染 BetterMove 的全局避让表，只在本策略内按旗标记忆
 * 时不时间隔复核房间状态（owned/armed/reserved/open）。
 */
function passage(room: any): string {
    const ctrl = room.controller;
    if (ctrl?.owner && !ctrl.my) return "owned";
    if (room.find(FIND_HOSTILE_CREEPS).some((c: any) =>
        c.getActiveBodyparts(ATTACK) || c.getActiveBodyparts(RANGED_ATTACK))) return "armed";
    return ctrl?.reservation ? "reserved" : "open";
}

/**
 * 规划从出兵房到目标房的走廊。固定禁区不进入；可配置避让房只有在近期
 * 观测确认是他人预定（reserved）时才允许穿越。返回 `{}` 表示此出兵房不可用。
 */
function claimCorridor(flag: any, home: any): any {
    const target = flag.pos.roomName; const avoid = BetterMove.getAvoidRoomsMap();
    if (avoid[target] && !Game.rooms[target]?.my) return {};
    const observed = flag.memory.claimPassages = flag.memory.claimPassages || {};
    let pending: string | undefined;
    const route = Game.map.findRoute(home.name, target, { routeCallback(name: string) {
        const room = Game.rooms[name];
        if (room?.my) return 1;
        if (name === target) return room?.controller?.owner ? Infinity : 1;
        const seen = observed[name];
        if (!room && seen && Game.time - seen.tick < 1500 && ["owned", "armed"].includes(seen.state)) return Infinity;
        if (room?.controller?.owner) return Infinity;
        // 固定禁区保持关闭；可配置避让房交给 observer 在派出侦察前确认。
        if (avoid[name] && !Memory.betterMoveAvoidRooms?.includes(name)) return Infinity;
        return 1;
    } });
    if (!Array.isArray(route) || route.length > 24) return {};
    const rooms = [home.name, ...route.map((r: any) => r.room)];
    for (const name of rooms.slice(1, -1)) {
        const room = Game.rooms[name];
        if (room) observed[name] = { tick: Game.time, state: passage(room) };
        const seen = observed[name];
        if (seen && ["owned", "armed"].includes(seen.state) && Game.time - seen.tick < 1500) return {};
        if (!avoid[name] || room?.my) continue;
        if (!seen || Game.time - seen.tick > 100) {
            if (!global.StationObserver?.requestRoom?.(name)) return {};
            pending = name;
        } else if (seen.state !== "reserved") return {};
    }
    return { rooms, pending };
}

/** 沿任务里冻结的走廊逐房寻路并移动一格（只在当前房重建 steps）。 */
function routeStep(creep: any, task: any, goal: any): boolean {
    const p = creep.pos; const key = p.x * 50 + p.y;
    if (task.here !== p.roomName) {
        task.here = p.roomName;
        delete task.steps;
    }
    if (task.steps?.[0] === key) task.steps.shift();
    if (!task.steps?.length || task.last === key
        || p.getRangeTo(Math.floor(task.steps[0] / 50), task.steps[0] % 50) > 1) {
        const remaining = task.route.slice(task.route.indexOf(p.roomName));
        const result = PathFinder.search(p, { pos: goal, range: 1 }, {
            maxRooms: remaining.length, maxOps: 45000, plainCost: 1, swampCost: 3,
            roomCallback(name: string) {
                if (!remaining.includes(name)) return false;
                const room = Game.rooms[name];
                if (!room) return false;
                const costs = new PathFinder.CostMatrix();
                for (const s of room.find(FIND_STRUCTURES) as any[]) {
                    if (OBSTACLE_OBJECT_TYPES.includes(s.structureType) || s.structureType === STRUCTURE_PORTAL
                        || (s.structureType === STRUCTURE_RAMPART && !s.my && !s.isPublic))
                        costs.set(s.pos.x, s.pos.y, 255);
                }
                for (const other of room.find(FIND_CREEPS) as any[]) {
                    if (other !== creep) costs.set(other.pos.x, other.pos.y, 255);
                }
                return costs;
            },
        });
        if (result.incomplete) return false;
        task.steps = result.path.filter((q: any) => q.roomName === p.roomName).map((q: any) => 50 * q.x + q.y);
    }
    task.last = key;
    const next = task.steps[0];
    if (next === undefined) return false;
    return creep.move(p.getDirectionTo(Math.floor(next / 50), next % 50)) === OK;
}

/** 占房成功后首 spawn 还没建：让本房第一个 worker 也从同一走廊进来。 */
function aidPlan(room: any): any {
    if (!room.my || room.spawn.length || !room.controller?.my) return;
    const flag = global.ManagerFlags?.getFlagsByPrefix?.("claim")?.find((f: any) => f.pos.roomName === room.name);
    if (!flag || flag.memory.aidRetry > Game.time) return;
    const survey = flag.memory.claimSurvey;
    const pin = flag.memory.spawnRoom || flag.getRoomName?.();
    const homes = (Object.values(Game.rooms) as any[]).filter((r: any) => r.my && r.level >= 5 && r.spawn?.length
        && (!pin || r.name === pin) && (r.creeps("worker", false).length || r.creeps("carrier", false).length)
        && Game.map.getRoomLinearDistance(r.name, room.name) <= 13);
    homes.sort((a: any, b: any) => Number(b.name === survey?.route[0]) - Number(a.name === survey?.route[0])
        || Game.map.getRoomLinearDistance(a.name, room.name) - Game.map.getRoomLinearDistance(b.name, room.name));
    for (const home of homes) {
        const { rooms, pending } = claimCorridor(flag, home);
        if (pending) {
            flag.memory.claimWatch = pending;
            return;
        }
        if (!rooms) continue;
        const site = room.find(FIND_MY_CONSTRUCTION_SITES).find((s: any) => s.structureType === STRUCTURE_SPAWN);
        const goal = site?.pos || room.controller.pos;
        return { home, tasks: [{ taskName: "claimRoute", aid: true, id: flag.name, roomName: room.name,
            route: rooms, x: goal.x, y: goal.y }] };
    }
}

// 路线变危险不是销毁 worker 的理由：绕开被封锁的房间重新规划，
// 实在不行再把它送回出兵房回收。
function divertAid(creep: any, t: any, flag: any, blocked?: any): void {
    const current = creep.room.name;
    const origin = t.route[0];
    const donor = Game.rooms[origin];
    if (flag?.pos.roomName === t.roomName && Game.rooms[t.roomName]?.controller?.my && !t.diverted) {
        const avoid = BetterMove.getAvoidRoomsMap();
        const route = Game.map.findRoute(current, t.roomName, { routeCallback(name: string) {
            if (Game.rooms[name]?.my) return 1;
            const seen = flag.memory.claimPassages?.[name];
            if (name === blocked || avoid[name] || Game.rooms[name]?.controller?.owner ||
                (seen && Game.time - seen.tick < 1500 && ["owned", "armed"].includes(seen.state))) return Infinity;
            return /^([WE]\d*0[NS]\d+|[WE]\d+[NS]\d*0)$/.test(name) ? 1 : 2;
        } });
        if (Array.isArray(route) && route.length && route.length * 50 + 100 < creep.ticksToLive) {
            t.origin = origin;
            t.route = [current, ...route.map((v: any) => v.room)];
            t.diverted = true;
            t.failures = 0;
            delete t.steps;
            delete t.here;
            return;
        }
    }
    const home = Game.rooms[t.origin] || donor;
    if (flag) flag.memory.aidRetry = Game.time + 100;
    const fallback = home?.my ? home : (Object.values(Game.rooms) as any[]).find((r: any) => r.my && r.spawn?.length);
    if (!fallback) return;
    creep.memory.roomName = fallback.name;
    creep.memory.tasks = [UtilsTask.taskData("recycleCreep")];
    creep.memory.dontPullMe = false;
}

/** claimRoute 任务的执行器：侦察/占领共用，按旗标去重并记录走廊观测。 */
function travelClaim(creep: any): any {
    const t = creep.lastTask(); const flag = Game.flags[t.id];
    if (t.aid && creep.room.name === t.roomName && creep.room.controller?.my) {
        creep.popTask();
        return;
    }
    if (!flag || flag.pos.roomName !== t.roomName)
        return t.aid ? divertAid(creep, t, undefined) : creep.suicide();
    const room = creep.room; const ctrl = room.controller; const name = room.name;
    const atTarget = name === t.roomName; const state = passage(room);
    if (!atTarget && !room.my && state === "reserved") {
        flag.memory.claimPassages = flag.memory.claimPassages || {};
        flag.memory.claimPassages[name] = { tick: Game.time, state };
    }
    const fail = (reason: string): any => {
        if (t.aid) return divertAid(creep, t, flag, t.route[t.route.indexOf(name) + 1]);
        delete flag.memory.claimRouteActive;
        flag.memory.claimRetry = Game.time + 250;
        delete flag.memory.claimSurvey;
        pro.recordOperation(flag, reason, { room: name });
        return creep.suicide();
    };
    if (!t.route.includes(name)) return fail("BLOCKED_OFF_ROUTE");
    if (atTarget && ctrl?.my) {
        delete flag.memory.claimRouteActive;
        return creep.suicide();
    }
    if (state === "owned" || state === "armed" || (atTarget && (!ctrl || ctrl.reservation))) {
        flag.memory.claimPassages = flag.memory.claimPassages || {};
        flag.memory.claimPassages[name] = { tick: Game.time, state };
        return fail("BLOCKED_CLAIM_THREAT");
    }
    if (!atTarget && !room.my && BetterMove.getAvoidRoomsMap()[name] && state !== "reserved")
        return fail("BLOCKED_CLAIM_PASSAGE");
    const next = t.route[t.route.indexOf(name) + 1];
    if (next && !Game.rooms[next]?.my && BetterMove.getAvoidRoomsMap()[next]) {
        const visible = Game.rooms[next]; const seen = flag.memory.claimPassages?.[next];
        if (visible) {
            const actual = passage(visible);
            flag.memory.claimPassages = flag.memory.claimPassages || {};
            flag.memory.claimPassages[next] = { tick: Game.time, state: actual };
            if (actual !== "reserved") return fail("BLOCKED_CLAIM_PASSAGE");
        } else if (seen?.state !== "reserved" || Game.time - seen.tick > 150) {
            if (!global.StationObserver?.requestRoom?.(next) || (t.wait = (t.wait || 0) + 1) > 5)
                return fail("BLOCKED_CLAIM_PASSAGE");
            return;
        }
        if (!Memory.betterMoveAvoidRooms?.includes(next)) return fail("BLOCKED_CLAIM_PASSAGE");
        t.wait = 0;
    }
    if (next && Game.rooms[next] && ["owned", "armed"].includes(passage(Game.rooms[next])))
        return fail("BLOCKED_CLAIM_THREAT");
    if (atTarget && creep.pos.isNearTo(ctrl)) {
        if (t.scout) {
            delete flag.memory.claimRouteActive;
            const elapsed = CREEP_LIFE_TIME - creep.ticksToLive;
            flag.memory.claimSurvey = { tick: Game.time, route: t.route, elapsed, x: ctrl.pos.x, y: ctrl.pos.y };
            pro.recordOperation(flag, "SURVEYED", { elapsed });
            return creep.suicide();
        }
        const code = creep.claimController(ctrl);
        if (code !== OK) return fail("BLOCKED_CLAIM_" + code);
        return;
    }
    if (creep.fatigue) return;
    const goal = atTarget ? ctrl.pos : new RoomPosition(t.x, t.y, t.roomName);
    if (routeStep(creep, t, goal)) t.failures = 0;
    else if ((t.failures = (t.failures || 0) + 1) >= 3) return fail("BLOCKED_CLAIM_PATH");
}

/**
 * 远距离占房状态机：先派侦察爬到控制器旁测实际耗时，寿命余量够才派
 * 1 CLAIM + 5 MOVE 的 claimer。近距离（<9 房）沿原流程。
 */
function longClaim(flag: any, normal: any): boolean {
    const dest = flag.pos.roomName;
    const pin = flag.memory.spawnRoom || flag.getRoomName?.();
    const pinned = pin && Game.rooms[pin]?.my ? Game.rooms[pin] : undefined;
    const source = pinned || normal;
    if (normal && !flag.memory.claimSurvey && !flag.memory.claimRouteActive && source
        && Game.map.getRoomLinearDistance(source.name, dest) < 9) return false;
    if (flag.memory.claimRetry > Game.time) return true;
    const active = Game.creeps[flag.memory.claimRouteActive]
        || (Object.values(Game.creeps) as any[]).find((c: any) => c.memory.tasks?.some((t: any) => t.id === flag.name
            && (t.taskName === "claimRoute" || t.taskName === "claimRoom")));
    if (active) {
        pro.recordOperation(flag, active.memory.role === "claimer" ? "CLAIMING" : "SCOUTING", { name: active.name });
        return true;
    }
    if (flag.memory.claimRouteActive) {
        const lostClaim = !!flag.memory.claimSurvey;
        delete flag.memory.claimSurvey;
        delete flag.memory.claimRouteActive;
        flag.memory.claimRetry = Game.time + 150;
        pro.recordOperation(flag, lostClaim ? "CLAIMER_LOST" : "SCOUT_LOST");
        return true;
    }
    const homes = (pinned ? [pinned] : Object.values(Game.rooms) as any[]).filter((r: any) => r.my && r.spawn?.length
        && r.energyCapacityAvailable >= 850 && Game.map.getRoomLinearDistance(r.name, dest) <= 13)
        .sort((a: any, b: any) => Game.map.getRoomLinearDistance(a.name, dest) - Game.map.getRoomLinearDistance(b.name, dest));
    let survey = flag.memory.claimSurvey;
    if (survey && (Game.time - survey.tick > 1000 || survey.route.at(-1) !== dest || !homes.some((r: any) => r.name === survey.route[0]))) {
        delete flag.memory.claimSurvey;
        survey = undefined;
    }
    if (survey && survey.elapsed + 15 >= CREEP_CLAIM_LIFE_TIME) {
        pro.recordOperation(flag, "BLOCKED_CLAIM_DISTANCE", { elapsed: survey.elapsed });
        return true;
    }
    for (const home of homes) {
        if (survey && home.name !== survey.route[0]) continue;
        const { rooms, pending } = claimCorridor(flag, home);
        if (!rooms) continue;
        if (pending) {
            flag.memory.claimWatch = pending;
            pro.recordOperation(flag, "OBSERVING_PASSAGE", { room: pending });
            return true;
        }
        delete flag.memory.claimWatch;
        if (survey && rooms.join() !== survey.route.join()) {
            delete flag.memory.claimSurvey;
            survey = undefined;
        }
        if (Game.rooms[dest]?.controller?.reservation || Game.rooms[dest]?.controller?.owner) {
            pro.recordOperation(flag, "BLOCKED_CLAIM_OCCUPIED");
            return true;
        }
        const task = { taskName: "claimRoute", id: flag.name, roomName: dest, route: rooms, scout: !survey,
            x: survey?.x ?? flag.pos.x, y: survey?.y ?? flag.pos.y };
        const body = survey ? [MOVE, MOVE, MOVE, MOVE, MOVE, CLAIM] : [MOVE];
        const name = StationHive.trySpawn(home, home.name, body, survey ? "claimer" : "scouter", [task]);
        if (name) flag.memory.claimRouteActive = name;
        else flag.memory.claimRetry = Game.time + 5;
        pro.recordOperation(flag, name ? (survey ? "CLAIMING" : "SCOUTING") : "WAITING_FOR_SPAWN", { home: home.name, name });
        return true;
    }
    pro.recordOperation(flag, "BLOCKED_NO_SPAWN");
    flag.memory.claimRetry = Game.time + 50;
    return true;
}

const pro: any = {
    longClaim, travelClaim, aidPlan,
    /** 给新占房生成首版蓝图（需要 CPU 余量）；返回 {ready} 或状态对象。 */
    ensureClaimBlueprint(room: any, minBucket = global.isSaveCpu !== false && Game.shard?.name === "shard3" ? 9500 : 6000): any {
        if (!room?.controller?.pos || !room.memory) return { state: "WAITING_FOR_VISION" };
        const memory: any = room.memory;
        const hasSpawnSlot = (): boolean => !!(memory.structMap?.[STRUCTURE_SPAWN]?.length);
        if (hasSpawnSlot()) {
            delete memory.claimBlueprintFailure;
            return { ready: true };
        }
        let failure: any = memory.claimBlueprintFailure;
        /** 失败时按 300 tick 节流报一次（同原因不重复刷）。 */
        const report = (): any => {
            if (room.my && global.Logger && failure.warnedReason !== failure.reason) {
                const messages: any = {
                    missing_room_data: "缺少控制器、矿物或能量源坐标",
                    no_valid_layout: "未找到可用布局",
                    missing_spawn_slot: "蓝图没有有效的首个 Spawn 位置",
                    planner_exception: "规划器报错",
                };
                const message: any = messages[failure.reason] || failure.reason;
                Logger.warning("ClaimBlueprint", room.name, "新占领房间的蓝图未生成：", message,
                    failure.error || "", "下次重试 tick", failure.retryAt);
                failure.warnedReason = failure.reason;
            }
            return { state: "PLANNER_FAILED", reason: failure.reason, error: failure.error, retryAt: failure.retryAt };
        };
        if (failure?.retryAt > Game.time) return report();
        if (!global.ManagerAutoPlanner || typeof ManagerAutoPlanner.computeRoom !== "function") {
            return { state: "WAITING_FOR_PLANNER", reason: "planner_unavailable" };
        }
        const bucket = Game.cpu?.bucket || 0;
        if (global.isSaveCpu !== false && bucket < minBucket) return { state: "WAITING_FOR_PLANNER_CPU", bucket };
        let result: any;
        let error: any;
        try {
            result = ManagerAutoPlanner.computeRoom({ room, pos: room.controller.pos });
        } catch (e: any) {
            error = String(e?.message || e).slice(0, 120);
        }
        if (hasSpawnSlot()) {
            delete memory.claimBlueprintFailure;
            return { ready: true };
        }
        const reason = error ? "planner_exception" : result?.reason || "no_valid_layout";
        failure = memory.claimBlueprintFailure = {
            reason, error, tick: Game.time, retryAt: Game.time + 250,
            warnedReason: failure?.warnedReason,
        };
        return report();
    },

    /** 记录占房状态变化（只在状态真正变化时写历史与日志）。 */
    recordOperation(flag: any, state: string, details?: any): boolean {
        Memory.claimOperations = Memory.claimOperations || {};
        const operation: any = Memory.claimOperations[flag.pos.roomName]
            = Memory.claimOperations[flag.pos.roomName] || {
                roomName: flag.pos.roomName,
                startedAt: Game.time,
                history: [],
            };
        const changed = operation.state !== state;
        operation.state = state;
        operation.updatedAt = Game.time;
        operation.spawnRoom = flag.memory.spawnRoom;
        operation.observerRoom = flag.memory.observerRoom;
        operation.status = details || {};
        if (changed) {
            operation.history.push({ tick: Game.time, state });
            if (operation.history.length > 40) operation.history.shift();
            if (global.Logger && state !== "PLANNER_FAILED") {
                if (state.indexOf("BLOCKED_") === 0) Logger.warning("Claim", flag.pos.roomName, state);
                else Logger.info("Claim", flag.pos.roomName, state);
            }
        }
        return changed;
    },

    mySpawns(room: any): any[] {
        return room ? room.find(FIND_MY_SPAWNS) : [];
    },

    /** 出兵房：旗记忆里指定且可用的优先，否则找最近的 spawn 房。 */
    getSpawnRoom(flag: any): any {
        const configuredRoom = flag.memory.spawnRoom && Game.rooms[flag.memory.spawnRoom];
        if (configuredRoom && configuredRoom.my && pro.mySpawns(configuredRoom).length) return configuredRoom;
        return StationHive.getClosestSpawnRoom(flag.pos.roomName, 7, 3, 15);
    },

    /**
     * 直接删掉本房里别人的结构：在自己房间内 `structure.destroy()` 可删他人建筑，
     * 不用派 cleaner（实测 W26N58 返回 OK，结构当场消失；零 CPU、零寿命浪费）。
     * 保留规则仍由 isClaimCleanupTarget 决定。
     */
    destroyForeignStructures(room: any): number {
        if (!room || !room.my) return 0;
        let count = 0;
        room.find(FIND_STRUCTURES).forEach((structure: any) => {
            if (!isClaimCleanupTarget(room, structure)) return;
            if (structure.destroy() === OK) count++;
        });
        return count;
    },

    /**
     * 按蓝图立工地：先立 spawn（否则 bootstrap worker 会把寿命耗在容器上），
     * 多 spawn 槽位逐个尝试；有 spawn 后再补 extension/container。
     */
    ensureConstructionSites(room: any): any {
        if (!room || !room.my || !room.memory.structMap || !global.ManagerAutoPlanner) return {};
        const result: any = { spawnSite: false };
        if (!pro.mySpawns(room).length) {
            // 蓝图可能有多个 spawn 槽位（RCL8 允许 3 个）：第一个被占/被工地占了就试下一个
            const spawnPositions: any[] = Utils.decodePosArray(room.memory.structMap[STRUCTURE_SPAWN] || "");
            for (let i = 0; i < spawnPositions.length && !result.spawnSite; i++) {
                const spawnPosition = spawnPositions[i];
                if (!spawnPosition) continue;
                const position = new RoomPosition(spawnPosition.x, spawnPosition.y, room.name);
                const existingSite = position.lookFor(LOOK_CONSTRUCTION_SITES)
                    .some((site: any) => site.my && site.structureType === STRUCTURE_SPAWN);
                const blockingStructure = position.lookFor(LOOK_STRUCTURES)
                    .some((structure: any) => structure.structureType !== STRUCTURE_ROAD
                        && structure.structureType !== STRUCTURE_RAMPART);
                if (existingSite || blockingStructure) continue;
                result.createResult = position.createConstructionSite(STRUCTURE_SPAWN);
                result.spawnSite = result.createResult === OK;
                result.spawnPosition = { x: spawnPosition.x, y: spawnPosition.y };
            }
        }
        if (!pro.mySpawns(room).length) return result;
        [STRUCTURE_EXTENSION, STRUCTURE_CONTAINER].forEach((structureType: string) =>
            ManagerAutoPlanner.tryCreateStructs(room, room.memory.structMap, structureType));
        return result;
    },

    exec(): void {
        if (!ManagerFlags.hasPrefix("claim")) return;
        ManagerFlags.getFlagsByPrefix("claim").forEach((flag: any) => {
            const targetRoom = Game.rooms[flag.pos.roomName];
            // 观测可见性记账已迁到 Memory.observerWatch（p = priorityVisibleTick）
            const watch = Memory.observerWatch && Memory.observerWatch[flag.pos.roomName];
            const priorityVisionTick = targetRoom && watch && watch.p === Game.time;
            const passageVision = flag.memory.claimWatch && Game.rooms[flag.memory.claimWatch];
            if (passageVision) {
                flag.memory.claimPassages = flag.memory.claimPassages || {};
                flag.memory.claimPassages[passageVision.name] = { tick: Game.time, state: passage(passageVision) };
                delete flag.memory.claimWatch;
            }
            if (global.taskDispatchThrottle !== false && Game.time % 3 !== 0 && !priorityVisionTick && !passageVision) return;
            if (!targetRoom && global.StationObserver && isCpuFeatureEnabled("observer")) {
                flag.memory.observerRoom = StationObserver.requestRoom(flag.pos.roomName, flag.memory.observerRoom)
                    || flag.memory.observerRoom;
            }
            const ownedSpawns = pro.mySpawns(targetRoom);
            const planner = targetRoom?.my && !ownedSpawns.length
                && !targetRoom.memory.structMap?.[STRUCTURE_SPAWN]?.length
                ? pro.ensureClaimBlueprint(targetRoom) : undefined;
            const constructionStatus = targetRoom && targetRoom.my && (!planner || planner.ready)
                ? pro.ensureConstructionSites(targetRoom) : {};
            // 残留结构必须先拆干净才能立工地（别人的 spawn/extension 会占住位置）；
            // COMPLETE 也不能只看「有自己的 spawn」—— 否则房里的 tower/extension 没人管。
            const cleanupTargets = targetRoom && targetRoom.my
                ? targetRoom.find(FIND_STRUCTURES)
                    .filter((structure: any) => isClaimCleanupTarget(targetRoom, structure)).length
                : 0;
            if (targetRoom && targetRoom.my && ownedSpawns.length && !cleanupTargets) {
                pro.recordOperation(flag, "COMPLETE", {
                    level: (targetRoom.controller as any)?.level,
                    mySpawns: ownedSpawns.length,
                    constructionSites: targetRoom.find(FIND_MY_CONSTRUCTION_SITES).length,
                });
                flag.remove();
                return;
            }
            if (targetRoom && targetRoom.my) {
                const destroyed = pro.destroyForeignStructures(targetRoom);
                pro.recordOperation(flag, planner?.state || (cleanupTargets ? "CLEANING" : "BUILDING_SPAWN"), {
                    ...planner,
                    level: (targetRoom.controller as any)?.level,
                    cleanupTargets,
                    destroyed,
                    constructionSites: targetRoom.find(FIND_MY_CONSTRUCTION_SITES).length,
                    spawnSite: constructionStatus.spawnSite,
                    createResult: constructionStatus.createResult,
                });
                return;
            }
            const donor = flag.memory.claimRouteActive || flag.memory.claimSurvey || flag.memory.claimRetry > Game.time
                ? undefined : pro.getSpawnRoom(flag);
            if (longClaim(flag, donor)) return;
            // 无视野/未占领：先补房间记忆（矿点等），再派 scouter；有记忆后派 claimer
            if (targetRoom && (!Memory.rooms[flag.pos.roomName]
                || !Memory.rooms[flag.pos.roomName][StationSources.stationName])) {
                ManagerRooms.refreshRoom(targetRoom);
            }
            if (!Memory.rooms[flag.pos.roomName] || !Memory.rooms[flag.pos.roomName][StationSources.stationName]) {
                let spawnRoom = donor;
                if (!spawnRoom) {
                    pro.recordOperation(flag, "BLOCKED_NO_SPAWN");
                    return;
                }
                if (Game.rooms[flag.getRoomName()] && Game.rooms[flag.getRoomName()].my) spawnRoom = Game.rooms[flag.getRoomName()];
                const scouter = spawnRoom.creeps("scouter", false).filter((e: any) => {
                    const task = e.headTask();
                    return task && task.roomName === flag.pos.roomName;
                }).head();
                if (!scouter) {
                    const tasks = [UtilsTask.taskOutView(flag.id, flag.pos.roomName, undefined, undefined, "scouterToRoom")];
                    StationHive.trySpawn(spawnRoom, spawnRoom.name, [MOVE], "scouter", tasks);
                }
                pro.recordOperation(flag, flag.memory.observerRoom ? "OBSERVING" : "SCOUTING", { scouter: !!scouter });
            } else if (!Memory.rooms[flag.pos.roomName].structMap?.[STRUCTURE_SPAWN]?.length && flag.room) {
                const planned = pro.ensureClaimBlueprint(flag.room);
                pro.recordOperation(flag, planned.state || "PLANNING", planned);
            } else {
                let spawnRoom = donor;
                if (!spawnRoom) {
                    pro.recordOperation(flag, "BLOCKED_NO_SPAWN");
                    return;
                }
                if (Game.rooms[flag.getRoomName()] && Game.rooms[flag.getRoomName()].my) spawnRoom = Game.rooms[flag.getRoomName()];
                // 已出发的 claimer 不在出兵房里，spawnRoom.creeps 看不到 —— 旧逻辑
                // 会在它离开后继续尝试孵化，空出兵房时成串重复派（E41S19 2026-12-06）。
                // 按任务 id 全局找一次即可。
                const claimer = (Object.values(Game.creeps) as any[]).find((e: any) => {
                    const task = e.headTask && e.headTask();
                    return task && task.taskName === "claimRoom" && task.id === flag.name;
                });
                if (!claimer) {
                    const task = [UtilsTask.taskFlag(flag, "claimRoom")];
                    StationHive.trySpawn(spawnRoom, spawnRoom.name, [CLAIM, MOVE, MOVE], "claimer", task);
                }
                pro.recordOperation(flag, "CLAIMING", {
                    visible: !!targetRoom,
                    claimer: !!claimer,
                    hostileStructures: targetRoom ? targetRoom.find(FIND_HOSTILE_STRUCTURES).length : undefined,
                });
            }
        });
    },
};

pro.isClaimCleanupTarget = isClaimCleanupTarget;
global.StrategyClaim = pro;

/** 控制台辅助：打印某房保存的占房状态与有界历史。 */
const claimLog: any = function (roomName: string): any {
    const operation = Memory.claimOperations && Memory.claimOperations[roomName];
    if (!operation) {
        Logger.warning("Claim", roomName, "no saved operation log");
        return undefined;
    }
    Logger.log("Claim", JSON.stringify(operation, null, 2));
    return operation;
};
claimLog.help = 'claimLog("E53S21") — show the saved claim state and bounded history';
global.claimLog = claimLog;

export { pro as strategyClaim, claimLog };
