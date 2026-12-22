/**
 * 无 storage 的低级房策略（原 modules/strategy_lowLevel.js，global.StrategyLowLevel）。
 *
 * 覆盖容量不足 800 的低级房：应急防守与本地自孵、内矿直采与取能派单、
 * worker/carrier/upgrader 的孵化顺序，以及降级保护与 RCL1 绕路（纯 MOVE 侦察兵不算威胁）。
 */

/** 控制器剩余降级时间低于该值时，进入降级保护（优先升级）。 */
const DOWNGRADE_PROTECTION_TICKS = 5000;

/** 跨 shard 援建房旗标前缀：这类房本地产爬已停，只保留在场 worker 的兜底派单。 */
const FLAG_CLAIM_CROSS_SHARD = "claimCrossShard";

/** 暂停外矿旗标前缀。 */
const FLAG_STOP_REMOTE = "stopRemote";

/** 任务派发节流是否开启；未定义时按开启处理（保守，省 CPU）。 */
function isTaskDispatchThrottled(): boolean {
    return typeof (taskDispatchThrottle as any) == "undefined" ? true : !!taskDispatchThrottle;
}

/** 重建中的殖民地：RCL≥6 但 storage 已丢（被人打掉/未重建）。 */
function rebuildingColony(room: any): boolean {
    return ((room?.controller?.level ?? room?.level) ?? 0) >= 6 && !room?.storage?.my;
}

/** 就近敌人：重建中的殖民地贴脸打人并回锚点；否则攻击并贴近，没敌人时解除「别拉我」标记。 */
(Creep.prototype as any).lowLevelDefense = function (this: any): void {
    const home: any = Game.rooms?.[this.memory.roomName];
    if (rebuildingColony(home)) {
        const adjacent = this.pos.findInRange(FIND_HOSTILE_CREEPS, 1)[0];
        if (adjacent) this.attack(adjacent);
        this.memory.dontPullMe = false;
        const anchor = home.spawn?.[0] || home.controller;
        if (anchor && !adjacent && !this.pos.inRangeTo(anchor, 2))
            this.moveTo(anchor, { range: 2, maxRooms: this.room.name === this.memory.roomName ? 1 : 2 });
        return;
    }
    const em = this.pos.findClosestByPath(FIND_HOSTILE_CREEPS);
    if (em) {
        this.attack(em);
        this.moveTo(em);
        return;
    }
    this.memory.dontPullMe = false;
};

const pro: any = {
    /** 每房待派的取能任务缓存（按房名分桶，9 tick 刷新一次）。 */
    pickTasksMap: {},

    /** 该格上若还没有目标建筑，就铺一个工地。 */
    tryCreateCons(pos: any, struct: any): void {
        const head: any = pos.lookFor(LOOK_STRUCTURES).filter((e: any) => e.structureType === struct).head();
        if (!head) pos.createConstructionSite(struct);
    },

    /** 按本房能量容量算防守爬体型（1 ATTACK + 3 MOVE 为一组）并孵化。 */
    trySpawnLowLevelDefense(room: any): void {
        // 丢 storage 的 RCL7 房只选得出 300 能量的新手防守（3M+1A），打不过强化双人组。
        if (rebuildingColony(room)) return;
        const totalEnergy = room.getEnergyCapacityAvailable(room);
        const attackNeed = BODYPART_COST[ATTACK] + 3 * BODYPART_COST[MOVE];
        const cnt = Math.floor(totalEnergy / attackNeed);
        const body = ManagerCreeps.calcBodyPart({ [MOVE]: cnt * 3, [ATTACK]: cnt });
        StationHive.trySpawn(room, room.name, body, "lowLevelDefense", [UtilsTask.taskData("lowLevelDefense")]);
    },

    /** 给一只空闲搬运派取能任务；捡任务 9 tick 刷新一次，其余 tick 复用缓存。 */
    pickTasks(room: any, freeCarries: any, onlyEnergy = false): void {
        if (!freeCarries.length && !isTaskDispatchThrottled()) return;
        let pickTasks = pro.pickTasksMap[room.name] || [];
        if (!isTaskDispatchThrottled() || (Game.time + room.hashCode()) % 9 === 0) {
            pickTasks = StationCarry.generatorPickTask(room, onlyEnergy).concat(StationMineral.generatorCarryMineralTask(room));
        }
        if (freeCarries.length && pickTasks.length) { freeCarries.pop().addTask(pickTasks.shift()); }
        pro.pickTasksMap[room.name] = pickTasks;
    },

    /** 列出「还没有矿工就位、可临时直采」的矿点（有 storage 时只收无人认领的源）。 */
    directHarvestSources(room: any): any {
        const stations = room.memory[StationSources.stationName];
        if (!stations) return [];
        return (room.source || []).filter((source: any) => {
            const data = stations[source.id];
            if (!data) return false;
            const ids = data.creeps || [];
            if (room.storage) return ids.length === 0;
            const container: any = data.container && Game.getObjectById(data.container);
            const ready = container && container.pos.isNearTo(source.pos) && ids.some((id: any) => {
                const keeper: any = Game.getObjectById(id);
                return keeper && !keeper.spawning && keeper.pos.isEqualTo(container.pos);
            });
            return !ready;
        });
    },

    /**
     * 重建中的殖民地补 worker：目标 3 只（aid 被阻断且容量 <800 时 6 只）。
     * 有空闲 spawn 且无敌方武装爬时按低级 worker 体型自孵；只要还缺人就返回 true。
     */
    rebuildStaff(room: any): boolean {
        const blocked = Memory.crossShardGarrisons?.[room.name]?.aidBlockedRooms?.length;
        const target = blocked && room.getEnergyCapacityAvailable() < 800 ? 6 : 3;
        const count = room.creeps("worker", false).filter((c: any) => c.spawning || (c.ticksToLive ?? 1500) > 75).length;
        if (count >= target) return false;
        if (room.spawn.some((s: any) => !s.spawning) && !room.find(FIND_HOSTILE_CREEPS)
            .some((c: any) => c.getActiveBodyparts(ATTACK) || c.getActiveBodyparts(RANGED_ATTACK))) {
            const budget = room.currentEnergyAvailable ?? room.getEnergyAvailable();
            const body = StationWork.getLowLevelWorkerBodyConfig(room);
            // 只剩一只 worker 时，不为了等满 extension 而拖延：只要付得起
            // 一整组 WORK/CARRY/MOVE/MOVE 就先孵。
            if (count <= 1 && body.length > 4 && Utils.getBodyEnergyNeed(body) > budget) {
                const groupCost = Utils.getBodyEnergyNeed(body.slice(0, 4));
                body.length = Math.max(0, Math.floor(budget / groupCost)) * 4;
            }
            if (body.length && Utils.getBodyEnergyNeed(body) <= budget)
                StationHive.trySpawn(room, room.name, body, "worker", []);
        }
        return true;
    },

    /** 给空闲 worker 派「可释放的直采」任务，顺带记下已在干活的矿点。 */
    assignDirectHarvest(room: any, sources: any, workers: any): void {
        if (rebuildingColony(room) && Memory.crossShardBuilds?.[room.name]) {
            // 重建中的援建房：terminal 有能量先搬能量；否则按矿点可走位与距离挑最优空闲矿点，
            // 每矿的可分配人数上限为该矿周围可走格数。直接把 worker 派过去，不再走分配表。
            const orders = workers.map((c: any) => c.headTask?.()).filter((t: any) => t?.taskName === "harvestEnergy");
            const mines = sources.filter((s: any) => s.energy > 0).map((s: any) => ({
                s, limit: s.pos.walkableAroundCnt(),
                n: orders.filter((t: any) => t.id === s.id).length
            }));
            for (const c of workers) {
                if (!c.isFree() || !c.storeEmpty()) continue;
                if (room.terminal?.my && room.terminal.store[RESOURCE_ENERGY] >= 100) {
                    c.addTask(UtilsTask.task(room.terminal, "carryRes", undefined, { resType: RESOURCE_ENERGY }));
                    continue;
                }
                const score = (m: any): number => m.n * 20 + c.pos.getRangeTo(m.s);
                const best = mines.filter((m: any) => m.n < m.limit).sort((a: any, b: any) => score(a) - score(b))[0];
                if (!best) continue;
                best.n++;
                c.addTask(StationSources.generatorReleaseAbleHarTask(room.memory[StationSources.stationName][best.s.id]));
            }
            return;
        }
        if (!sources.length) return;
        const assigned = new Set<any>();
        const available: any[] = [];
        for (const worker of workers) {
            const task = worker.headTask();
            if (task && task.taskName === "harvestEnergy") assigned.add(task.id);
            if (worker.isFree() && worker.storeEmpty()) available.push(worker);
        }
        for (const source of sources) {
            if (!available.length) break;
            if (!source.energy || assigned.has(source.id)) continue;
            available.shift().addTask(StationSources.generatorReleaseAbleHarTask(room.memory[StationSources.stationName][source.id]));
        }
    },

    /**
     * 无 storage 房给空手 worker 的低门槛（默认 100）取能流（0.78.322）。
     * 本房 carry 门槛是 300（为 2000 容量容器定的），RCL4 的 worker 只有 250，
     * 共用门槛时 carrier 会把 ≥300 的单子认领干净；实测 E47S29（shard2 RCL4）
     * 4 个工地 10 分钟 0 进度、hive 1150/1150 顶格、3 只 worker 全程空手。
     * 只在本房没有 storage 且有工地时启用；已被 carrier 认领的容器排除。
     */
    lowThresholdWorkerPickup(room: any, minEnergy = 100): any {
        if (room.storage) return [];
        if (!room.constructionSite || !room.constructionSite.length) return [];
        const claimed: { [id: string]: number } = {};
        (room.creeps("carrier") || []).forEach((creep: any) => {
            (creep.memory.tasks || []).forEach((task: any) => {
                if (task && task.id) claimed[task.id] = 1;
            });
        });
        return StationSources.generatorCarryEnergyTask(room, minEnergy)
            .filter((list: any) => list && list.length && !claimed[list[0].id]);
    },

    /** 有 spawn、有控制器且即将降级时返回 true。 */
    needsDowngradeProtection(room: any): boolean {
        const controller = room.controller;
        return !!(room.spawn.length && controller && !controller.upgradeBlocked
            && controller.ticksToDowngrade <= DOWNGRADE_PROTECTION_TICKS);
    },

    /** RCL1 只剩道路工地、hive 不缺能时，允许一只 worker 并行把等级推上去。 */
    needsRcl1RoadBypass(room: any): boolean {
        return !!(room.my && room.level === 1 && room.spawn.length && room.controller
            && !room.controller.upgradeBlocked && room.constructionSite?.length
            && room.constructionSite.every((site: any) => site.structureType === STRUCTURE_ROAD)
            && !StationHive.HiveNeedToFill(room));
    },

    /**
     * 房内一只爬都没有、但本房 spawn 有能量时自孵一只（2026-11-26 E58S26）。
     * 援建爬在路上仍被算作在职，hive 顶着 300/300 空转；只救 RCL<4、
     * 且附近 1 房内没有援建爬的小房（援建房 Memory.crossShardBuilds 跳过）。
     */
    trySpawnLocalBootstrap(room: any): void {
        if (!room || !room.my || !room.spawn || !room.spawn.length) return;
        if ((room.level || 0) >= 4) return;
        if (Memory.crossShardBuilds && Memory.crossShardBuilds[room.name]) return;
        if (room.find(FIND_MY_CREEPS).length) return;
        if (room.spawn.some((spawn: any) => spawn.spawning)) return;
        const budget = global.StrategyHighLevel
            ? StrategyHighLevel.spawnTickBudget(room) : room.energyAvailable;
        if (budget < 200) return;
        const nearby = room.creeps("worker", false).concat(room.creeps("carrier", false))
            .some((creep: any) => Game.map.getRoomLinearDistance(creep.pos.roomName, room.name) <= 1);
        if (nearby) return;
        // 同 tick 前面的 keeper/救援尝试可能置真了这个粘滞标记。
        room.spawnFailure = false;
        StationHive.trySpawn(room, room.name,
            StationWork.getMiddleLevelWorkerBodyConfig(room, budget), "worker", []);
    },

    /** 临近降级：只留一只有能量的 worker 升级，必要时中断本房施工。 */
    assignDowngradeProtection(room: any, workers: any, urgent = pro.needsDowngradeProtection(room)): void {
        if (!urgent) return;
        if (workers.some((worker: any) => {
            const task = worker.lastTask();
            return task && task.taskName === "upgrade" && task.id === room.controller.id && !worker.storeEmpty();
        })) return;
        let builder: any;
        for (const worker of workers) {
            if (worker.storeEmpty()) continue;
            if (worker.isFree()) {
                worker.addTask(StationUpgrade.generatorUpgradeTask(room));
                return;
            }
            const task = worker.lastTask();
            if (!builder && task && task.taskName === "buildConst" && task.roomName === room.name) builder = worker;
        }
        if (builder) {
            builder.popTask();
            builder.addTask(StationUpgrade.generatorUpgradeTask(room));
        }
    },

    /** 每 3 tick 跑一次的低级房主 pass（<800 容量与 ≥800 两条分支）。 */
    exec(room: any): void {
        if (isTaskDispatchThrottled() && (Game.time + room.hashCode()) % 3 !== 0) {
            return;
        }
        // 有敌人（非纯 MOVE 侦察兵）且没有塔时才产防守爬；safe mode 另由 checkSafeMode 处理。
        // 旧代码内层变量遮蔽外层，部件对象与字符串 MOVE 恒不等，过滤器曾形同虚设。
        if (room.spawn.length && room.find(FIND_HOSTILE_CREEPS).filter((e: any) => e.body.filter((p: any) => p.type !== MOVE).length).length) { // 如果有敌人的爬且不是侦察兵
            if (room.creeps("lowLevelDefense").length < 3 && room.tower.length === 0) pro.trySpawnLowLevelDefense(room);
        }
        // 全空房 + 本房 spawn 有能量 ⇒ 先自孵一只，别让 hive 在援建爬赶路时空转。
        // 放在防守之后、所有经济分支之前：它不抢任何在岗岗位的能量。
        HelperError.catchError(() => pro.trySpawnLocalBootstrap(room), "localBootstrap:" + room.name);
        if ((room.getEnergyCapacityAvailable(room) < 800)) {
            // 从已有蓝图铺建筑属于日常维护，planner 关闭时也要跑。
            if (global.ManagerAutoPlanner) ManagerAutoPlanner.tryAutoBuildLowLevel0(room);
            // RCL<3 跨 shard 援建房：建设交给跨 shard 建筑爬，本地只产防守爬（用户政策）。
            if (Memory.crossShardBuilds && Memory.crossShardBuilds[room.name]) {
                // 本地产爬已停，但在场的本地 worker 不能挂机：空手直采，
                // 满载按「重建工地 / hive / 工地 / 升级」分配（2026-11-18；12-07 加重建工地）。
                const localWorkers: any = room.creeps("worker");
                const rebuilding = rebuildingColony(room);
                const hiring = rebuilding && pro.rebuildStaff(room);
                let fillers = localWorkers.filter((c: any) => c.headTask?.()?.taskName === "fillHive").length;
                pro.assignDirectHarvest(room, pro.directHarvestSources(room), localWorkers);
                localWorkers.filter((e: any) => e.isFree()).forEach((creep: any) => {
                    if (creep.storeEmpty()) return;
                    if (rebuilding && StationWork.recoverySite(room) && !room.isDownGrade()
                        && (!hiring || fillers >= 2 || !StationHive.HiveNeedToFill(room)))
                        creep.addTask(StationWork.generatorBuildTask(creep));
                    else if (StationHive.HiveNeedToFill(room)) { fillers++; creep.addTask(StationHive.generatorFillHiveTask(room, creep)); }
                    else if (StationWork.constructionNeedBuild(room) && !room.isDownGrade()) creep.addTask(StationWork.generatorBuildTask(creep));
                    else creep.addTask(StationUpgrade.generatorUpgradeTask(room));
                });
                return;
            }
            pro.assignDowngradeProtection(room, room.creeps("worker"),
                pro.needsDowngradeProtection(room) || pro.needsRcl1RoadBypass(room));
            let creeps: any = room.creeps("worker").filter((e: any) => e.storeEmpty() && e.isFree());
            pro.pickTasks(room, creeps, true);

            // 直采派单：按矿点可走邻格算目标人数，缺口就给空闲 worker 直采任务。
            const srcOf = (e: any): any => Game.getObjectById(e.id);
            _.values(room.memory[StationSources.stationName]).filter((e: any) => srcOf(e).energy)
                .sort((a: any, b: any) => srcOf(b) ? srcOf(b).energy - srcOf(a).energy : 0) // 如果有视野 按能量多少从大到小排序
                .forEach((data: any) => {
                    const posLen = room[data.id].pos.nearPos(1).filter((e: any) => e.walkable()).length;
                    const targetCnt = posLen * 1.5 - room.creeps("worker").filter((e: any) => e.headTask() && e.headTask().id === data.id).length;
                    if (Math.min(6, Math.ceil(targetCnt)) > 0) {
                        const creep: any = room.creeps("worker").filter((e: any) => e.storeEmpty() && e.isFree()).head();
                        if (creep) creep.addTask(StationSources.generatorReleaseAbleHarTask(data));
                        else if (room.creeps("worker").length < 20 && !room.find(FIND_FLAGS).filter((e: any) => e.getPrefix() === FLAG_CLAIM_CROSS_SHARD).length) {
                            // **出兵房必须先养活自己**（2026-11-26 E51S29）：自己一只爬都不剩、
                            // hive 只剩 244 仍被选作出兵房，把最后 244 能量孵成外派 worker 走去 E58S26。
                            // 本房 spawn 空闲且付得起本地体型就自己生；编制 <2 才走这条，
                            // 避免 550 容量的小房堆满 worker。
                            const selfBody = StationWork.getLowLevelWorkerBodyConfig(room);
                            const selfBudget = room.currentEnergyAvailable === undefined
                                ? room.getEnergyAvailable() : room.currentEnergyAvailable;
                            const selfIdle = room.spawn.some((spawn: any) => !spawn.spawning);
                            if (selfIdle && room.creeps("worker", false).length < 2
                                && selfBody && selfBody.length
                                && selfBudget >= Utils.getBodyEnergyNeed(selfBody)) {
                                // 同 tick 前面的 keeper/自孵尝试可能置真了这个粘滞标记。
                                room.spawnFailure = false;
                                StationHive.trySpawn(room, room.name, selfBody, "worker", []);
                                return;
                            }
                            let spawnRoom = StationHive.getClosestSpawnRoom(room, 7, 5, 15, { requireSelfSustaining: true });
                            let aid: any;
                            if (!spawnRoom && !room.spawn.length && !room._workerAidChecked
                                && room.creeps("worker", false).length < 4 && global.StrategyClaim?.aidPlan) {
                                room._workerAidChecked = true;
                                aid = StrategyClaim.aidPlan(room);
                                spawnRoom = aid?.home;
                            }
                            if (!spawnRoom) return;
                            // 用户政策（2026-11-18）：出兵房 RCL<5 一律禁止本地援建（援建走跨 shard）。
                            if (spawnRoom.name !== room.name && (spawnRoom.level || 0) < 5) return;
                            if (spawnRoom.name !== room.name && room.creeps("worker", false).length >= 4) return; // 如果不是自己的房间最多生4个
                            if (spawnRoom.name === room.name) {
                                StationHive.trySpawn(spawnRoom, room.name, StationWork.getLowLevelWorkerBodyConfig(spawnRoom), "worker", []);
                            } else if (!room._workerAidQueued) {
                                room._workerAidQueued = true;
                                StationHive.deferSpawn("aid", () => {
                                    if (room.creeps("worker", false).length >= 4) return;
                                    StationHive.trySpawn(spawnRoom, room.name, StationWork.getLowLevelWorkerBodyConfig(spawnRoom), "worker", aid?.tasks || []);
                                });
                            }
                        }
                    }
                });

            creeps = room.creeps("worker").filter((e: any) => e.storeEmpty() && e.isFree());
            if (creeps.length) {
                if (StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY) > 2000) {
                    creeps.pop().addTask(StationCarry.generatorCarryStorageEnergyTask(room));
                }
            }

            room.creeps("worker").filter((e: any) => !e.storeEmpty() && e.isFree()).forEach((creep: any) => {
                // 房外的爬不许接 fillHive（2026-11-26 E58S26）：fillHive 第二句就是
                // popTask，走位途中每 tick 领到又弹掉（实测满载 350 站了 900+ tick）；
                // 施工/升级执行器都会 moveTo 目标，跨房任务反而能把爬拉回来。
                const outOfRoom = creep.pos && creep.pos.roomName !== room.name;
                if (StationHive.HiveNeedToFill(room) && !outOfRoom) {
                    creep.addTask(StationHive.generatorFillHiveTask(room, creep));
                } else if (StationWork.constructionNeedBuild(creep.mainRoom()) && !room.isDownGrade()) {
                    creep.addTask(StationWork.generatorBuildTask(creep));
                } else {
                    // 升级任务的执行器会 moveTo 本房控制器 ⇒ 房外的爬也会被拉回来。
                    creep.addTask(StationUpgrade.generatorUpgradeTask(room));
                }
            });
        } else { // 3级的时候可以分化creep来了
            if (global.ManagerAutoPlanner) ManagerAutoPlanner.tryAutoBuildLowLevel800(room);

            const workers: any = room.creeps("worker");
            const fallbackSources = pro.directHarvestSources(room);
            const downgradeUrgent = pro.needsDowngradeProtection(room);
            pro.assignDowngradeProtection(room, workers, downgradeUrgent);

            // 低 RCL 孵化优先级（用户 2026-11-18）：keeper（收入）→ carrier（搬运）
            // → worker → upgrader；但全空房先给一只 200 的救急 worker —— 没有容器时
            // keeper 满 50 就停挖，必须有人先挖矿填 hive。
            const hasWorker = room.creeps("worker", false).length > 0;
            // 应急 worker 只在 worker 与 carrier 同时为零时生产；能量够多大就用多大。
            // 但空车无法重启被毁的采矿链：矿工缺位且车/终端都没能量时也要补工人。
            const stranded = rebuildingColony(room) && !room.creeps("harvestEnergyKeeper", false).length
                && !room.creeps("carrier", false).some((c: any) => c.store?.[RESOURCE_ENERGY] > 0)
                && !room.terminal?.store?.[RESOURCE_ENERGY] && fallbackSources.length > 0;
            if (!hasWorker && (!room.creeps("carrier", false).length || stranded)) {
                const rescueBudget = room.currentEnergyAvailable === undefined
                    ? room.getEnergyAvailable() : room.currentEnergyAvailable;
                if (rescueBudget >= 200) {
                    room.spawnFailure = false;
                    const body = StationWork.getMiddleLevelWorkerBodyConfig(room, rescueBudget);
                    if (stranded && Utils.getBodyEnergyNeed(body) > rescueBudget) {
                        const n = Math.min(16, Math.floor(rescueBudget / 200));
                        StationHive.trySpawn(room, room.name,
                            ManagerCreeps.calcBodyPart({ [WORK]: n, [CARRY]: n, [MOVE]: n }), "worker", []);
                    } else StationHive.trySpawn(room, room.name, body, "worker", []);
                }
            }

            StationSources.trySpawnHarKeeper(room);

            // bootstrap 结束后，容量增长可能快于 hive 回血：在可选的
            // carrier 升级之前先补最后一只建造工。
            let reliefOrdered = false;
            if (rebuildingColony(room) && room.constructionSite.length && !stranded
                && room.creeps("harvestEnergyKeeper", false).length && room.creeps("carrier", false).length >= 2
                && !room.creeps("worker", false).some((c: any) => c.spawning || (c.ticksToLive ?? 1500) > 180)) {
                const budget = room.currentEnergyAvailable ?? room.getEnergyAvailable();
                const groups = Math.min(16, Math.floor(budget / 200));
                if (groups >= (hasWorker ? 4 : 1)) {
                    room.spawnFailure = false;
                    const body = ManagerCreeps.calcBodyPart({ [WORK]: groups, [CARRY]: groups, [MOVE]: groups });
                    reliefOrdered = !!StationHive.trySpawn(room, room.name, body, "worker", []);
                }
            }

            const carryMin = room.storage ? (StationHive.HiveNeedToFill(room) ? 1200 : 300) : 300;
            const carryTasks = StationSources.generatorCarryEnergyTask(room, carryMin);
            {
                const keeperCnt = room.creeps("harvestEnergyKeeper", false).length;
                const sourceCnt = room.source ? room.source.length : 2;
                let carrierTarget = Math.max(2, Math.min(3, Math.ceil((sourceCnt + keeperCnt) / 2)));
                if (StationHive.HiveNeedToFill(room)) carrierTarget = Math.min(3, carrierTarget + 1);
                const carrierCnt = room.creeps("carrier", false).length;
                // 无 storage 的低级房：容器有 300 就值得搬（1200 的批次门槛是给 RCL8 大容器准备的）。
                const carrierBudget = room.currentEnergyAvailable === undefined
                    ? room.getEnergyAvailable() : room.currentEnergyAvailable;
                // 体型策略与 keeper 一致（用户 2026-11-18：尽可能大）：只在付得起满配时出 carrier；
                // 编制只数满配 carrier，否则小体型会把名额占满、永远不换（E51S29 实测 4/6/8 各一只）。
                const fullCarrierBody = StationCarry.getCarrierBodyConfig(room);
                const fullCarrierCost = Utils.getBodyEnergyNeed(fullCarrierBody);
                const partCost = (part: any): number => (typeof BODYPART_COST != "undefined"
                    ? ((BODYPART_COST as any)[part.type] || 0) : 50);
                const fullCarrierCnt = room.creeps("carrier", false).filter((c: any) => c.body && c.body.length
                    && c.body.reduce((sum: number, p: any) => sum + partCost(p), 0) >= fullCarrierCost).length;
                const needCarrier = fullCarrierCnt < carrierTarget
                    || (carryTasks.length && carrierCnt < carrierTarget);
                if (needCarrier && carrierBudget >= fullCarrierCost) {
                    room.spawnFailure = false;
                    StationHive.trySpawn(room, room.name, fullCarrierBody, "carrier", []);
                }
            }
            // 与 high-level 一致：主房 keeper/carrier 之后才排外矿（无 storage 时为空操作），
            // 所以外矿 pass 的 defense pre-pass 也排在下面的 upgrader 之前（用户 2026-11-29）。
            if (global.StrategyOuterHarvest && isCpuFeatureEnabled("outerHarvest") && !room.flags(FLAG_STOP_REMOTE).length) {
                HelperError.catchError(() => StrategyOuterHarvest.exec(room), room.name);
            }

            let creeps: any = room.creeps("worker").filter((e: any) => e.storeEmpty() && e.isFree());
            if (creeps.length) {
                if (StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY) > 2000) {
                    creeps.pop().addTask(StationCarry.generatorCarryStorageEnergyTask(room));
                }
            }

            // 新矿工仅登记、尚未到位或源容器仍是工地时，每源留一只可释放的直采 worker。
            pro.assignDirectHarvest(room, fallbackSources, workers);

            if (!reliefOrdered && (room.constructionSite.length || room.creeps(undefined, false).length === 0)  // 有工地的时候在造worker 或者全死光了
                && (room.creeps("worker", false).length < 2 ||
                    ((room.creeps("carrier").filter((e: any) => e.isFree()).length > room.creeps("worker", false).length)
                        && room.creeps("worker", false).filter((e: any) => e.isFree()).length < 2))) {
                // 体型与 keeper/carrier 同口径（用户 2026-11-18：援建体型派大一点）：
                // 只出容量满配 worker（RCL4 = 6 组 WORK6/CARRY6/MOVE6 = 1200），
                // 付不起就等 hive 回满；空房救急仍走上面的 200 小 worker。
                const fullWorkerBody = StationWork.getMiddleLevelWorkerBodyConfig(room);
                const fullWorkerCost = Utils.getBodyEnergyNeed(fullWorkerBody);
                const workerBudget = room.currentEnergyAvailable === undefined
                    ? room.getEnergyAvailable() : room.currentEnergyAvailable;
                if (workerBudget >= fullWorkerCost) {
                    StationHive.trySpawn(room, room.name, fullWorkerBody, "worker", []);
                }
            }

            // 生 升级的 —— 上限 3 只。hive 缺能时不孵（临近降级例外）：低级房第一优先级
            // 永远是把 spawn/extension 填满（用户 2026-11-18）。原条件把「空闲且有货的搬运数
            // - 1」当目标，搬运超编时恒真（2026-10-22 实测 W26N58 有 19 只，会一路派到十几只），
            // 3 只 × 6 WORK = 18/tick 正好吃满收入。计数用 spawned=false（含孵化中），否则连派。
            // station 记忆由 refreshRoom 首次写入，新占房该键不存在，裸取会抛 TypeError。
            const upgradeContainer: any = room.memory[StationUpgrade.stationName]
                && Game.getObjectById(room.memory[StationUpgrade.stationName][STRUCTURE_CONTAINER]);
            if ((!StationHive.HiveNeedToFill(room) || downgradeUrgent || room.isDownGrade()) && upgradeContainer) {
                const upgCnt = room.creeps("upgrader", false).length;
                const loadedFree = room.creeps("carrier").filter((e: any) => e.isFree() && e.store[RESOURCE_ENERGY] > 0).length;
                // hive 满且升级容器 >300 时允许第 2 只，把富余能量转成升级速度（用户 2026-11-18）。
                const surplus = !StationHive.HiveNeedToFill(room)
                    && (upgradeContainer.store[RESOURCE_ENERGY] || 0) > 300;
                // 用户 2026-12-07（E41S19）：能量明显溢出时动态放宽 upgrader 数量。
                // 默认上限 3（3×6WORK≈18/tick ≈ 本房收入）；房内容器能量积压
                // 超过 1500 / 3000 时放宽到 4 / 5 只，把溢出的能量转成升级进度。
                // 仍受 hive 缺能闸、spawn 与「本 tick 付得起」约束。
                let containerStock = 0;
                try {
                    const structures = room.getStructures ? room.getStructures()
                        : (typeof FIND_STRUCTURES !== "undefined" ? room.find(FIND_STRUCTURES) : []);
                    for (const s of structures) {
                        if (s.structureType === STRUCTURE_CONTAINER && s.store)
                            containerStock += s.store[RESOURCE_ENERGY] || 0;
                    }
                } catch (e) { containerStock = 0; }
                const maxUpg = containerStock > 3000 ? 5 : containerStock > 1500 ? 4 : 3;
                if (upgCnt === 0 || (upgCnt < maxUpg && (upgCnt < loadedFree - 1 || surplus))) {
                    StationUpgrade.spawnUpgrader(room);
                }
            }

            // 内矿的能量搬运 和掉落资源
            const pickTasks: any = StationCarry.generatorPickTask(room, true);
            const storageTasks: any = StationCarry.generatorCarryStorageEnergyTask(room);
            // Invader 在场时塔优先于 hive：空手车先接塔任务，再把取能任务压在栈顶。
            const invaderThreat = StationTower.invaderThreat ? StationTower.invaderThreat(room) : false;
            const fillTowerTasks: any = StationTower.generatorFillEnergyTasks(room);
            if (invaderThreat && fillTowerTasks.length) {
                const hasTowerFill = (creep: any): boolean => (creep.memory.tasks || []).some((t: any) => {
                    if (!t || t.taskName !== "fillRes") return false;
                    const target: any = Game.getObjectById(t.id);
                    return target && target.structureType === STRUCTURE_TOWER;
                });
                const loadedHelpers: any = room.creeps("carrier").concat(room.creeps("worker"))
                    .filter((e: any) => e && e.store[RESOURCE_ENERGY] > 0 && !hasTowerFill(e));
                for (const creep of loadedHelpers) {
                    if (!fillTowerTasks.length) break;
                    creep.addTask(fillTowerTasks.shift());
                }
            }
            room.creeps("carrier").filter((e: any) => e.storeEmpty() && e.isFree()).forEach((creep: any) => {
                if (invaderThreat && fillTowerTasks.length) {
                    creep.addTask(fillTowerTasks.shift());
                    if (carryTasks.length) creep.addTask(carryTasks.pop());
                    else if (storageTasks.length) creep.addTask(storageTasks.shift());
                    else creep.addTask(UtilsTask.task(creep, "carryEnergyAuto"));
                    return;
                }
                if (StationHive.HiveNeedToFill(room)) {
                    // hive 是第一优先级：空手 carrier 先取容器（keeper 新挖的新鲜能量，
                    // 认领表已防重复），容器没货再取 storage 兜底。
                    if (carryTasks.length) {
                        creep.addTask(carryTasks.pop());
                        creep.addTask(StationHive.generatorFillHiveTask(room, creep));
                        return;
                    }
                    if (storageTasks.length) {
                        creep.addTask(storageTasks.shift());
                        creep.addTask(StationHive.generatorFillHiveTask(room, creep));
                        return;
                    }
                }
                if (carryTasks.length) {
                    creep.addTask(carryTasks.pop());
                } else if (pickTasks.length) {
                    creep.addTask(pickTasks.shift());
                }
            });

            if (!creeps.length) creeps = room.creeps("carrier").filter((e: any) => e.storeEmpty() && e.isFree());
            if (creeps.length) {
                if (StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY) > 2000) {
                    creeps.pop().addTask(StationCarry.generatorCarryStorageEnergyTask(room));
                }
            }

            // 剩下的给 worker 搬运。容器没货时也去捡地上的掉落（keeper 满仓溢出），
            // 捡满后下一 tick 会按「hive 优先」填进去。第三条出口（0.78.322）：上面两条
            // 被 carrier 吃干净时，worker 用自己的 100 门槛再取一次源容器 —— 没有它，
            // 工地会在「hive 顶格 + 源容器 200 上下」这种房里永久冻结。
            const workerPickup: any = pro.lowThresholdWorkerPickup(room);
            workers.filter((e: any) => e.storeEmpty() && e.isFree()).forEach((creep: any) => {
                if (carryTasks.length) {
                    creep.addTask(carryTasks.pop());
                } else if (pickTasks.length) {
                    creep.addTask(pickTasks.shift());
                } else if (workerPickup.length) {
                    creep.addTask(workerPickup.pop());
                }
            });

            // 平时 Hive > 塔 > 升级容器；Invader 在场时塔 > Hive > 升级容器。
            // 临近降级仍由 assignDowngradeProtection 保留直接升级的 worker。
            let upgradeConsidered = false;
            room.creeps("carrier").filter((e: any) => !e.storeEmpty() && e.isFree()).forEach((creep: any) => {
                if (invaderThreat && fillTowerTasks.length) {
                    creep.addTask(fillTowerTasks.shift());
                    return;
                }
                if (StationHive.HiveNeedToFill(room)) {
                    creep.addTask(StationHive.generatorFillHiveTask(room, creep));
                    return;
                }
                if (fillTowerTasks.length) {
                    creep.addTask(fillTowerTasks.shift());
                    return;
                }
                // 保留原来的余量去向：有 storage 时每轮最多派一只去升级容器。
                if (!room.storage || !upgradeConsidered) {
                    upgradeConsidered = true;
                    const task = StationUpgrade.generatorFillEnergyTask(room.name, creep.getPartCnt(CARRY) * 50);
                    if (task.length) {
                        creep.addTask(task);
                        return;
                    }
                }
                if (room.storage) {
                    creep.addTask(UtilsTask.task(room.storage, "fillRes", undefined, { resType: RESOURCE_ENERGY }));
                }
            });

            workers.filter((e: any) => !e.storeEmpty() && e.isFree()).forEach((creep: any) => {
                if (invaderThreat && fillTowerTasks.length) {
                    creep.addTask(fillTowerTasks.shift());
                } else if (rebuildingColony(room) && !downgradeUrgent && StationWork.recoverySite?.(room)
                    && (!StationHive.HiveNeedToFill(room) || (room.creeps("carrier").length &&
                        (room.creeps("harvestEnergyKeeper").length
                            || room.creeps("carrier").some((c: any) => c.store?.[RESOURCE_ENERGY] > 0))))) {
                    creep.addTask(StationWork.generatorBuildTask(creep));
                } else if (StationHive.HiveNeedToFill(room)) {
                    creep.addTask(StationHive.generatorFillHiveTask(room, creep));
                } else if (StationWork.constructionNeedBuild(creep.mainRoom()) && !room.isDownGrade()) {
                    creep.addTask(StationWork.generatorBuildTask(creep));
                } else {
                    creep.addTask(StationUpgrade.generatorUpgradeTask(room));
                }
            });
        }
    },
};

global.StrategyLowLevel = pro;

export { pro as strategyLowLevel };
