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
    if (!structure.hits || structure.structureType == STRUCTURE_CONTROLLER || structure.my) return false;
    // 别人的存储类建筑先留着（用户 2026-10-21）：本房还建不了 storage（RCL<4）
    // 或里面还有东西 ⇒ 留着；否则才拆。terminal 同理（有货就留）。
    if (structure.structureType == STRUCTURE_STORAGE) {
        const hasGoods = structure.store && structure.store.getUsedCapacity() > 0;
        const canBuildOwn = room.controller && room.controller.level >= 4;
        if (hasGoods || !canBuildOwn) return false;
    }
    if (structure.structureType == STRUCTURE_TERMINAL) {
        const hasGoods = structure.store && structure.store.getUsedCapacity() > 0;
        if (hasGoods) return false;
    }
    // 只拆「有主的、别人的」结构（用户 2026-10-21：别拆中立的建筑比如墙）
    return !!structure.owner;
}

const pro: any = {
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
        const changed = operation.state != state;
        operation.state = state;
        operation.updatedAt = Game.time;
        operation.spawnRoom = flag.memory.spawnRoom;
        operation.observerRoom = flag.memory.observerRoom;
        operation.status = details || {};
        if (changed) {
            operation.history.push({ tick: Game.time, state });
            if (operation.history.length > 40) operation.history.shift();
            if (global.Logger && state !== "PLANNER_FAILED") {
                if (state.indexOf("BLOCKED_") == 0) Logger.warning("Claim", flag.pos.roomName, state);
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
            if (structure.destroy() == OK) count++;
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
                    .some((site: any) => site.my && site.structureType == STRUCTURE_SPAWN);
                const blockingStructure = position.lookFor(LOOK_STRUCTURES)
                    .some((structure: any) => structure.structureType != STRUCTURE_ROAD
                        && structure.structureType != STRUCTURE_RAMPART);
                if (existingSite || blockingStructure) continue;
                result.createResult = position.createConstructionSite(STRUCTURE_SPAWN);
                result.spawnSite = result.createResult == OK;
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
            const priorityVisionTick = targetRoom && watch && watch.p == Game.time;
            if (global.taskDispatchThrottle !== false && Game.time % 3 != 0 && !priorityVisionTick) return;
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
            // 无视野/未占领：先补房间记忆（矿点等），再派 scouter；有记忆后派 claimer
            if (targetRoom && (!Memory.rooms[flag.pos.roomName]
                || !Memory.rooms[flag.pos.roomName][StationSources.stationName])) {
                ManagerRooms.refreshRoom(targetRoom);
            }
            if (!Memory.rooms[flag.pos.roomName] || !Memory.rooms[flag.pos.roomName][StationSources.stationName]) {
                let spawnRoom = pro.getSpawnRoom(flag);
                if (!spawnRoom) {
                    pro.recordOperation(flag, "BLOCKED_NO_SPAWN");
                    return;
                }
                if (Game.rooms[flag.getRoomName()] && Game.rooms[flag.getRoomName()].my) spawnRoom = Game.rooms[flag.getRoomName()];
                const scouter = spawnRoom.creeps("scouter", false).filter((e: any) => {
                    const task = e.headTask();
                    return task && task.roomName == flag.pos.roomName;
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
                let spawnRoom = pro.getSpawnRoom(flag);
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
                    return task && task.taskName === "claimRoom" && task.id == flag.name;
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
