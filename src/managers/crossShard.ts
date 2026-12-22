/**
 * 跨 shard 管理器（原 modules/manager_crossShard.js，global.ManagerCrossShard）。
 *
 * 用 InterShardMemory 做“邮箱”：出站请求写入本地 shard 数据，目标 shard 扫描时
 * 执行 missionFunc 并写回结果。任务生命周期：req（待执行）→ 目标方记录响应 →
 * 发起方写 c（关闭并执行 callBack）→ 双端各自清理；超过 CORSS_SHARD_TIME_OUT
 * 的请求直接删除，防止目标 shard 长期不运行导致内存泄漏。
 *
 * 入站扫描按 CROSS_SHARD_SCAN_INTERVAL 错峰，出站请求仍每 tick 末冲洗。
 */

global.LOCAL_SHARD_NAME = Game.shard.name;
global.ALL_SHARD_NAME = ["shard0", "shard1", "shard2", "shard3"];

/** 入站扫描间隔（tick）。 */
const CROSS_SHARD_SCAN_INTERVAL = 5;
/** supply 情报快照键（可覆盖的本地数据，不是信箱请求）。 */
const SUPPLY_INTEL_KEY = "_supplyIntel";
/** RCL6 keeper 计划快照键。 */
const RAL6_PLAN_KEY = "_raL6Keeper";
/** 任务超过 5000 tick 自动删除，防止内存泄漏（例如目标 shard 长期没跑代码）。 */
global.CORSS_SHARD_TIME_OUT = 5000;

/** 请求状态：req（发起方）/ c（关闭）。 */
const REQUEST = "req";
const CLOSE = "c";

/** 调试辅助：累计 Memory.test.start 并推进到下一个任务。 */
Creep.prototype.testStart = function (this: any): void {
    Memory.test = Memory.test || {};
    Memory.test.start = Memory.test.start || 0;
    Memory.test.start += 1;
    this.popTask().execLastTask();
};

/** 调试辅助：累计 Memory.test.end 并推进到下一个任务。 */
Creep.prototype.testEnd = function (this: any): void {
    Memory.test = Memory.test || {};
    Memory.test.end = Memory.test.end || 0;
    Memory.test.end += 1;
    this.popTask().execLastTask();
};

/**
 * 跨 shard 路径推进。
 *
 * 0.78.262 修复「claimer 站在对面 shard 虫洞格上不动」：
 * 原实现**每 tick 从 i=0 重扫**，用当前房间名把 task.index 无条件改回
 * 最后一个匹配的 waypoint。到达最后一段（其坐标就是对面回程虫洞格）后，
 * index 在 `len-1 ↔ len` 之间反复横跳，`index==path.length` 永不成立，
 * 任务永不弹出，claim 任务也永远轮不到执行。
 *
 * 现在：index 只向前推进（跨 shard 后落到新 shard 的下一段），并在确认
 * 实际换 shard 后才完成跳转。站在回程虫洞上时不把 memory 反向递回出发
 * shard；旧双向路径的回程虫洞作为终点兼容处理。
 */
Creep.prototype.moveCrossShardByPath = function (this: any): void {
    const task = this.lastTask();
    if (task.raL6KeeperPortal && task.peaceful) {
        this.heal(this);
    } else if (task.garrisonPortal && task.peaceful) {
        // Garrison portal transit is peaceful, but a damaged member should
        // spend its action healing itself rather than attacking or chasing.
        if (this.hits < this.hitsMax) this.heal(this);
    } else if (!task.peaceful) {
        this.autoHeal();
        const hostile = this.pos.findClosestByRange(FIND_HOSTILE_CREEPS);
        this.rangedAttack(hostile);
        this.attack(hostile);
    }
    const path = task.path;
    if (!Array.isArray(path) || !path.length) return this.popTask().execLastTask();
    task.index = Number.isFinite(task.index) ? Math.max(0, Math.floor(task.index)) : 0;

    const shard = Game.shard.name;
    const reliefName = this.memory.crossShardBuildRoom || this.memory.roomName;
    const guard = global.Memory?.crossShardGarrisons?.[reliefName];
    const relief = global.StrategyBuildCrossShard?.isRelief?.(this) && guard?.originShard === shard;
    if (relief) {
        task.expectedDestShard = guard.targetShard;
        task.expectedDestRoom = guard.landingRoom || guard.landingRoute?.[0] || path[0].roomName;
    }
    const canEnterPortal = (portal: any): boolean => (!relief || (portal.destination?.shard === task.expectedDestShard
        && portal.destination.room === task.expectedDestRoom && (StrategyBuildCrossShard.reliefPortal
            ? StrategyBuildCrossShard.reliefPortal(this, portal) : StrategyBuildCrossShard.reliefReady(reliefName))))
        && (!task.garrisonPortal
        || global.CrossShardGarrison?.canEnterPortal?.(this, task, portal) === true)
        && (!task.raL6KeeperPortal || global.RaL6Keeper?.canEnterPortal?.(this, task, portal) === true);
    const getPortal = (waypoint: any): any => {
        if (Game.rooms && !Game.rooms[waypoint.roomName]) return undefined;
        const pos = new RoomPosition(waypoint.x, waypoint.y, waypoint.roomName);
        return pos.lookFor(LOOK_STRUCTURES).filter((e: any) => e.structureType === STRUCTURE_PORTAL).head() as any;
    };

    // New tasks carry the expected destination and source portal. Do not treat
    // the incremented index as proof of arrival: movement can fail while the
    // creep remains on the source shard for many ticks.
    const pending = task.pendingTransition;
    if (pending) {
        if (shard === pending.toShard) {
            task.crossShardTransitionConfirmed = true;
            delete task.pendingTransition;
        } else if (shard === pending.fromShard) {
            const departure = pending.departure;
            if (departure) {
                const departurePos = new RoomPosition(departure.x, departure.y, departure.roomName);
                if (Game.rooms && !Game.rooms[departure.roomName]) {
                    this.goTo(departurePos);
                    return;
                }
                const portal = departurePos.lookFor(LOOK_STRUCTURES).filter((e: any) => e.structureType === STRUCTURE_PORTAL).head() as any;
                const liveDestination = portal && portal.destination && portal.destination.shard;
                if (portal && liveDestination === pending.toShard
                    && (!task.expectedDestRoom || portal.destination.room === task.expectedDestRoom)) {
                    if (!canEnterPortal(portal)) return;
                    // The original request already includes this task state;
                    // keep retrying movement without enqueuing another copy.
                    this.goTo(departurePos);
                    return;
                }
            }

            // A vanished/retargeted portal cannot complete this hop. Roll back
            // to its source waypoint and let the normal path handling keep the
            // task alive until the route can be retried.
            const departureIndex = Number.isFinite(pending.index) ? pending.index : task.index - 1;
            task.index = Math.max(0, Math.min(Math.floor(departureIndex), path.length - 1));
            delete task.pendingTransition;
        } else {
            // The creep is on neither endpoint of the pending hop. In
            // particular, do not navigate to a same-named room on this shard.
            return;
        }
    }

    if (task.index >= path.length) {
        const last = path[path.length - 1];
        if (shard !== last.shard) {
            // Legacy tasks did not remember the destination. A creep that has
            // left the last source shard has completed its final hop.
            return this.popTask().execLastTask();
        }

        // Legacy task saved after incrementing at the source. Retry its last
        // departure portal; the destination shard is only accepted after an
        // actual shard change. An old two-way path may instead end at the
        // reverse portal on the landing shard, which is a terminal waypoint.
        const lastPortal = getPortal(last);
        const prev = path[path.length - 2];
        const lastPos = new RoomPosition(last.x, last.y, last.roomName);
        const reverseLanding = prev && prev.shard !== shard && lastPortal
            && lastPortal.destination && lastPortal.destination.shard === prev.shard;
        if (reverseLanding && lastPos.isNearTo(this)) {
            return this.popTask().execLastTask();
        }
        task.index = path.length - 1;
    }

    // Legacy in-flight tasks may have had their index incremented before the
    // new pending-transition marker was introduced. If the next waypoint is
    // on another shard but the previous departure is on this one, retry it.
    if (task.index > 0 && task.index < path.length
        && path[task.index].shard !== shard && path[task.index - 1].shard === shard) {
        task.index -= 1;
    }

    for (let i = task.index; i < path.length; i++) {
        const e = path[i];
        if (e.roomName === this.pos.roomName && e.shard === shard) {
            task.index = i;
        }
    }

    // Never feed a waypoint from another shard to goTo: room names overlap
    // across shards. This can happen with malformed or partially migrated tasks.
    if (task.index >= path.length || path[task.index].shard !== shard) return;

    const current = path[task.index];
    const pos = new RoomPosition(current.x, current.y, current.roomName);
    if (pos.isNearTo(this)) {
        const portal = pos.lookFor(LOOK_STRUCTURES).filter((e: any) => e.structureType === STRUCTURE_PORTAL).head() as any;
        if (portal) {
            const destShard = portal.destination && portal.destination.shard;
            if (task.expectedDestShard && destShard !== task.expectedDestShard) return;
            if (task.expectedDestRoom && portal.destination?.room !== task.expectedDestRoom) return;
            const prev = path[task.index - 1];
            const reverseLanding = task.index === path.length - 1 && prev
                && prev.shard !== shard && destShard === prev.shard;
            if (reverseLanding) {
                // Compatibility with older two-way paths that append the
                // landing-side return portal as their final waypoint.
                return this.popTask().execLastTask();
            } else if (destShard && destShard !== shard) {
                // A garrison member must be authorized at the last safe point:
                // before recording/submitting the hop or moving onto the portal.
                if (!canEnterPortal(portal)) return;
                const departureIndex = task.index;
                task.pendingTransition = {
                    fromShard: shard,
                    toShard: destShard,
                    departure: { shard, roomName: current.roomName, x: current.x, y: current.y },
                    index: departureIndex,
                };
                task.index = departureIndex + 1;
                this.submitCrossShardCreepMemory(destShard, this.memory);
            }
        } else if (task.expectedDestShard) {
            return; // Explicitly bound operations may not walk onto a missing portal.
        } else if (task.index === path.length - 1 && path.length > 1
            && !task.crossShardTransitionConfirmed) {
            // Pre-marker two-way routes sometimes appended the landing-side
            // endpoint without a portal. Preserve that legacy completion only
            // for markerless multi-entry tasks; a source-only missing portal
            // (and any newly confirmed route) must remain queued.
            return this.popTask().execLastTask();
        }
    }
    this.goTo(pos); // 先交换内存再走路，防止 CPU 用完了
};

/**
 * claim 成功后通知出发 shard 摘掉 claimCrossShard 旗子。
 * 否则 StrategyClaimCrossShard 在源 shard 上看不到目标房（跨 shard 无视野），
 * 每 ~300 tick 继续派新 claimer，形成永远填不满的循环。
 */
Creep.prototype.notifyClaimDone = function (this: any, flagName?: string, flagShard?: string): void {
    const origin = flagShard || (this.name || "").split("_")[0];
    if (!origin || origin === Game.shard.name || !flagName) return;
    ManagerCrossShard.addCrossShardRequest(origin, { func: "removeFlag", data: { name: flagName } });
};

/** 跨 shard 时把 creep memory 投递到目标 shard，保证落地后任务不断。 */
Creep.prototype.submitCrossShardCreepMemory = function (this: any, toShard: string): void {
    const mission = {
        func: "setCreepMemory",
        data: { name: this.name, memory: this.memory },
    };
    ManagerCrossShard.addCrossShardRequest(toShard, mission);
};

const managerCrossShard = {
    SUPPLY_INTEL_KEY,

    /** 发布 supply 情报快照（可覆盖，不是信箱请求）。 */
    publishSupplyIntel(intel: any): void {
        if (!managerCrossShard.localShardData) return;
        managerCrossShard.localShardData[SUPPLY_INTEL_KEY] = intel;
        managerCrossShard.dirty = true;
    },

    /** 发布 RCL6 keeper 计划快照。 */
    publishRaL6Plan(plan: any): void {
        if (!managerCrossShard.localShardData) return;
        managerCrossShard.localShardData[RAL6_PLAN_KEY] = plan;
        managerCrossShard.dirty = true;
    },

    /** 生成跨 shard 请求 id（tick + 自增序号）。 */
    getTaskId(): string {
        const gameAny = Game as any;
        gameAny._cross_shard_req_cnt = (gameAny._cross_shard_req_cnt || 0) + 1;
        return Game.time + "_" + gameAny._cross_shard_req_cnt;
    },

    /** 添加跨 shard 请求：同 shard 直接走本地 mission 队列。 */
    addCrossShardRequest(toShard: string, data: any, id?: string): string {
        const task = { from: LOCAL_SHARD_NAME, data, createTime: Game.time, stat: REQUEST };
        const taskId = id ? toShard + ":" + id : toShard + ":" + managerCrossShard.getTaskId();
        if (!toShard || toShard === LOCAL_SHARD_NAME) {
            ManagerMissions.addMission(data, taskId);
            return taskId;
        }
        if (managerCrossShard.localShardData) {
            // 及时保存，防止丢内存。
            managerCrossShard.localShardData[taskId] = task;
            managerCrossShard.dirty = true;
        } else {
            managerCrossShard.addDataList.push([taskId, task]);
        }
        return taskId;
    },

    /** 执行一条入站请求（成功则写回响应记录）。 */
    applyRequest(id: string, req: any, late = false): void {
        if (managerCrossShard.localShardData[id]) {
            if (Game.time - (managerCrossShard.localShardData[id].createTime || 0) >= 100) {
                managerCrossShard.localShardData[id].createTime = Game.time;
                managerCrossShard.dirty = true;
            }
            return;
        }
        if (!late && global.ManagerMissions?.isBuilderAid?.(req.data)) {
            StationHive.deferSpawn("aid", () => managerCrossShard.applyRequest(id, req, true));
            return;
        }
        const handler = global.missionFunc && global.missionFunc[req.data && req.data.func];
        if (typeof handler != "function") {
            Logger.warning("CrossShard", "Unknown cross-shard mission", req.data && req.data.func, id);
            return;
        }
        if (handler(req.data.data)) {
            managerCrossShard.localShardData[id] = { from: req.from, createTime: Game.time };
            managerCrossShard.dirty = true;
        }
    },

    /** 把请求切换成关闭状态，并执行其回调。 */
    closeRequest(taskId: string, from: string): void {
        const existed = !!managerCrossShard.localShardData[taskId];
        const task = managerCrossShard.localShardData[taskId] = (managerCrossShard.localShardData[taskId]
            || { createTime: Game.time, stat: CLOSE });
        const changed = !existed || task.stat !== CLOSE || task.from !== from || !!task.data;
        if (task.data && task.data.callBack) {
            const callback = global.missionCallBack && global.missionCallBack[task.data.callBack];
            if (typeof callback == "function") callback(task.data);
        }
        delete task.data;
        task.stat = CLOSE;
        task.from = from;
        if (!task.createTime) task.createTime = Game.time;
        if (changed) managerCrossShard.dirty = true;
    },

    addDataList: [] as [string, any][],
    localShardData: {} as any,
    shardData: {} as any,
    dirty: false,

    /** 每 tick 入口：读取 InterShardMemory，处理入站请求、清理已完成/超时任务。 */
    init(): void {
        if (!isCpuFeatureEnabled("crossShard") || typeof InterShardMemory == "undefined") return;
        // InterShardMemory 读取 + 每个远端 shard 一次 JSON.parse 是固定 CPU
        // 开销，而跨 shard 任务以数百上千 tick 计时，入站扫描错峰到每 5 tick
        // 一次没有可感知影响。出站请求不走这条路：addCrossShardRequest 写入
        // addDataList，仍由每 tick 的 afterWork 冲洗保存。
        // shard2 的 taskDispatchThrottle 恒为 false，原来会绕过 5-tick 节流每 tick
        // 解析本片 + 远端邮袋；入站任务以数百 tick 计时，统一错峰无感。
        if (Game.time % CROSS_SHARD_SCAN_INTERVAL
            && (global.taskDispatchThrottle !== false || Game.shard?.name === "shard2")) return;
        managerCrossShard.dirty = false;
        const parse = (value: string | null | undefined): any => {
            try { return JSON.parse(value || "{}") || {}; } catch (e) { return {}; }
        };
        // 获取所有 shard 的 InterShardMemory
        ALL_SHARD_NAME.forEach((name: string) => {
            if (name === LOCAL_SHARD_NAME) managerCrossShard.shardData[name] = parse(InterShardMemory.getLocal());
            else managerCrossShard.shardData[name] = parse(InterShardMemory.getRemote(name));
        });

        if (!managerCrossShard.shardData[LOCAL_SHARD_NAME]) {
            // 报错暂时不执行，防止奇怪的东西混进来
            Logger.log("CrossShard", "cross shard error: No local shard, check your codes");
            return;
        }
        managerCrossShard.localShardData = managerCrossShard.shardData[LOCAL_SHARD_NAME];

        // 获取其他 shard 的信息：本地发起的请求要执行，别人关掉的要清理。
        ALL_SHARD_NAME.forEach((name: string) => {
            managerCrossShard.shardData[name] = managerCrossShard.shardData[name] || {};
            if (name !== LOCAL_SHARD_NAME) {
                // Keep unrelated mailbox operations in place. Prioritize
                // primary routes among the pending keeper orders only.
                const mailbox = managerCrossShard.shardData[name];
                const ids: string[] = _.keys(mailbox);
                const priority = (id: string): number => mailbox[id]?.data?.data?.keeperPriority || 0;
                const pending: string[] = ids.filter((id: string) => priority(id) && mailbox[id].stat === REQUEST
                    && id.startsWith(LOCAL_SHARD_NAME) && !managerCrossShard.localShardData[id]);
                if (pending.length > 1) {
                    const sorted = pending.slice().sort((a: string, b: string) => priority(b) - priority(a));
                    const indices = pending.map((id: string) => ids.indexOf(id));
                    indices.forEach((index: number, i: number) => { ids[index] = sorted[i]; });
                }
                ids.forEach((taskId: string) => {
                    if (taskId.startsWith(LOCAL_SHARD_NAME) && managerCrossShard.shardData[name][taskId].stat === REQUEST) {
                        managerCrossShard.applyRequest(taskId, managerCrossShard.shardData[name][taskId]);
                    } else if (taskId.startsWith(name)) {
                        managerCrossShard.closeRequest(taskId, name);
                    }
                });
            }
        });

        // 删除任务：对方已关闭 / 任务超时
        _.keys(managerCrossShard.localShardData).forEach((id: string) => {
            if (id === SUPPLY_INTEL_KEY || id === RAL6_PLAN_KEY) return; // 可覆盖快照，不是信箱请求
            const entry = managerCrossShard.localShardData[id];
            if (id.startsWith(LOCAL_SHARD_NAME)) {
                if (!managerCrossShard.shardData[entry.from] || !managerCrossShard.shardData[entry.from][id]
                    || managerCrossShard.shardData[entry.from][id].stat === CLOSE) {
                    delete managerCrossShard.localShardData[id];
                    managerCrossShard.dirty = true;
                }
            } else if (!id.startsWith("shard") || Game.time - entry.createTime > CORSS_SHARD_TIME_OUT) {
                delete managerCrossShard.localShardData[id];
                managerCrossShard.dirty = true;
            } else if (entry.stat === CLOSE
                && (!managerCrossShard.shardData[entry.from] || !managerCrossShard.shardData[entry.from][id])) {
                delete managerCrossShard.localShardData[id];
                managerCrossShard.dirty = true;
            }
        });
    },

    /** tick 末：把本地新增请求冲洗进 InterShardMemory。 */
    afterWork(): void {
        if (!isCpuFeatureEnabled("crossShard") || typeof InterShardMemory == "undefined") return;
        while (managerCrossShard.addDataList.length) {
            const t = managerCrossShard.addDataList.pop() as [string, any];
            if (!managerCrossShard.localShardData) {
                try { managerCrossShard.localShardData = JSON.parse(InterShardMemory.getLocal() || "{}") || {}; }
                catch (error) { managerCrossShard.localShardData = {}; }
            }
            managerCrossShard.localShardData[t[0]] = t[1];
            managerCrossShard.dirty = true;
        }
        if (managerCrossShard.localShardData && managerCrossShard.dirty) InterShardMemory.setLocal(JSON.stringify(managerCrossShard.localShardData));
        managerCrossShard.localShardData = undefined;
    },
};

global.ManagerCrossShard = managerCrossShard;

// 导出管理对象作为模块入口。
export { managerCrossShard };
