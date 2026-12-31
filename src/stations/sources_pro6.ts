/**
 * 原 modules/station_sources.js 的 pro 对象方法分片 6/7（共享 sourcesPro/srcConst）。
 * 含 reserver/容器巡检、外矿码头与铺路体型、外矿搬运补员、防守分组/撤退与安全撤离方法。
 */
import { sourcesPro as pro, srcConst } from "./sources_shared";

export const sourceMethods6: any = {
    /** 外矿保留者（reserver）补员 —— 外矿产量总开关；目标侧条件与旗循环老入口一致，每 pass 最多排一只。 */
    trySpawnReservers(spawnRoom: any) {
        const ownSourceCnt = spawnRoom.source ? spawnRoom.source.length : 2;
        if (spawnRoom.creeps("harvestEnergyKeeper", false).length < ownSourceCnt) return;
        if (spawnRoom.spawn && !spawnRoom.spawn.some((e: any) => !e.spawning && e.isActive())) return;
        const flags = ManagerFlags.getFlagsByPrefix("har");
        for (const flag of flags) {
            if (flag.memory.spawnRoom && flag.memory.spawnRoom !== spawnRoom.name) continue;
            const targetRoomName = flag.pos.roomName;
            // 2026-11-29：外矿有 Invader 时除 defenser 外一只外矿爬都不再生（含 reserver），
            // 这条高优先级补员绕过 strategy_outerHarvest 的撤退 continue（E51S27 白跑过一趟）。
            if (pro.outerRetreatCheck && pro.outerRetreatCheck(targetRoomName)) continue;
            if (global.StrategyOuterHarvest) {
                if (StrategyOuterHarvest.hasStopRemoteFlag(targetRoomName)) continue;
                if (StrategyOuterHarvest.invaderCoreBlocks(targetRoomName)) continue;
            }
            const roomMem = Memory.rooms[targetRoomName];
            if (!roomMem || !roomMem[pro.stationName]) continue;
            // 占矿期对方武装未清：不再新派 reserver，等 occupier 打完再进场。
            const occMem = roomMem.outerOccupied;
            if (occMem && occMem.armed && Game.time - occMem.at <= 500) continue;
            const harRoom = Game.rooms[targetRoomName];
            if (!harRoom || !harRoom.controller || harRoom.controller.my) continue;
            const resv = harRoom.controller.reservation;
            // 自己的保留且余量充足 → 不用管；没有保留 / 快到期 / 别人的保留 → 派
            if (resv && resv.username === WHO_AM_I && resv.ticksToEnd >= 1000) continue;
            const assigned = spawnRoom.creeps("reserver", false).some((e: any) => {
                const t = e.headTask && e.headTask();
                return t && t.roomName === targetRoomName;
            });
            if (assigned) continue;
            const body = pro.getReverserBodyConfig(spawnRoom.getEnergyCapacityAvailable());
            const tasks = [UtilsTask.task(harRoom.controller, "reserveOuterHar")];
            StationHive.trySpawn(spawnRoom, spawnRoom.name, body, "reserver", tasks);
            return;
        }
    },
    /** 外矿 source/mineral 容器异物巡检（2026-11-29）：用空 outer carrier 取走非预期资源再回主房卸，撤退期跳过。 */
    cleanDirtyOuterContainers(spawnRoom: any) {
        if (!spawnRoom || !spawnRoom.memory) return;
        if (spawnRoom.memory.outerContainerCleanAt > Game.time) return;
        spawnRoom.memory.outerContainerCleanAt = Game.time + srcConst.OUTER_CONTAINER_CLEAN_INTERVAL;
        const home = spawnRoom.storage || spawnRoom.terminal;
        if (!home || !home.store) return;
        const flags = ManagerFlags.getFlagsByPrefix("har");
        for (const flag of flags) {
            if (flag.memory && flag.memory.spawnRoom && flag.memory.spawnRoom !== spawnRoom.name) continue;
            const targetName = flag.pos.roomName;
            const room = Game.rooms[targetName];
            if (!room || !room.memory) continue;
            if (pro.outerRetreatCheck && pro.outerRetreatCheck(targetName)) continue;
            const stations = room.memory[pro.stationName];
            if (!stations) continue;
            const expected: any = {};
            const containers: any[] = [];
            for (const sourceId in stations) {
                const data = stations[sourceId] || {};
                if (!data.container) continue;
                expected[data.container] = RESOURCE_ENERGY;
                containers.push(data.container);
            }
            const mineral = global.StationMineral && room.memory[StationMineral.stationName];
            if (mineral && mineral.container && mineral.resType) {
                expected[mineral.container] = mineral.resType;
                containers.push(mineral.container);
            }
            for (const containerId of containers) {
                const container: any = Game.getObjectById(containerId);
                if (!container || !container.store) continue;
                const exp = expected[containerId];
                const dirty = Object.keys(container.store).filter((r: any) =>
                    r !== exp && (container.store[r] || 0) > 0);
                if (!dirty.length) continue;
                const carrier = spawnRoom.creeps("outerHarvestEnergyCarrier", false).find((e: any) => {
                    if (!e.store || e.store.getFreeCapacity() <= 0) return false;
                    return (e.memory.tasks || []).some((t: any) => t && t.roomName === targetName);
                });
                if (!carrier) continue;   // 下次低频巡检再试
                // 栈底放卸货、栈顶放取货：LIFO 先逐个取出，最后回主房卸货。
                const tasks: any[] = [];
                for (const resType of dirty) {
                    tasks.push(UtilsTask.task(home, "fillRes", undefined, {resType}));
                }
                for (const resType of dirty) {
                    tasks.push(UtilsTask.task(container, "carryRes", "registerStationCarryDrop", {
                        resType, resCount: container.store[resType],
                    }));
                }
                carrier.addTask(tasks);
                carrier.execLastTask();
            }
        }
    },
    // Resolve the actual dock before buying transport. A long-abandoned
    // container ID can survive until the first miner restores vision.
    outerDockStage(home: any, name: any, data: any, fleet: any) {
        const room = Game.rooms?.[name];
        if (data.container && Game.getObjectById(data.container)) return "open";
        if (!room) {
            const age = Game.time - data.containerSeen;
            return data.container && age >= 0 && age <= 1500 ? "open" : "wait";
        }
        if (name === home.name || !room.controller || room.controller.owner) return "wait";
        const source: any = Game.getObjectById(data.id);
        const site = source && pro.outerSourceContainerSite(room, source);
        if (!site || site.progress < site.progressTotal * 0.75 || fleet.some((c: any) => {
            const t = c.headTask?.();
            return t?.roomName === name && t.id === data.id;
        })) return "wait";
        const miner: any = room.find(FIND_MY_CREEPS).find((c: any) => c.memory?.role === "harvestEnergyKeeper"
            && c.headTask()?.id === data.id && c.pos.isNearTo(site) && !c.spawning);
        if (!miner) return "wait";
        // Harvest and build alternate. Reserve a tick per load for rounding
        // and do not project income across a source regeneration gap.
        const work = miner.getActiveBodyparts(WORK);
        const remaining = site.progressTotal - site.progress;
        const load = miner.store.getCapacity(RESOURCE_ENERGY);
        if (!work || !load || source.energy + miner.store[RESOURCE_ENERGY] < remaining) return "wait";
        const eta = Math.ceil(remaining / (work * HARVEST_POWER)) + Math.ceil(remaining / (work * BUILD_POWER))
            + Math.ceil(remaining / load);
        return miner.ticksToLive > eta && eta <= Math.min(data.pathTime, 150) ? "first" : "wait";
    },
    // High construction demand splits a long lane into two smaller loads.
    // When reserves are tight one truck keeps delivering during paving.
    outerPaverPlan(home: any, need: any, sites: any) {
        if (sites < 8) return;
        if (sites < 16 || need < 30) return {slots: 1, work: [4]};
        const reserves = (home.storage?.store?.[RESOURCE_ENERGY] || 0)
            + Math.max(0, (home.terminal?.store?.[RESOURCE_ENERGY] || 0) - 30000);
        return {slots: 2, work: reserves < 60000 ? [6] : [4, 2]};
    },
    // Size a road crew for the visible backlog, leaving transport headroom.
    outerPaverBody(budget: any, targetCarry: any, work: any, bare: any) {
        const moveRatio = bare ? 1 : 2;
        for (let carry = Math.min(31, Math.max(srcConst.OUTER_CARRIER_MIN_CARRY, targetCarry)); carry >= srcConst.OUTER_CARRIER_MIN_CARRY; carry--) {
            const move = Math.ceil((work + carry) / moveRatio);
            if (work + carry + move > 50 || work * BODYPART_COST[WORK] + carry * BODYPART_COST[CARRY]
                + move * BODYPART_COST[MOVE] > budget) continue;
            return [...Array(work).fill(WORK), ...Array(carry).fill(CARRY), ...Array(move).fill(MOVE)];
        }
        return undefined;
    },
    /**
     * 外矿搬运爬补员：路线缓存/工地维护**必须先于所有补员闸**，否则 carrier 到上限
     * 就整条外矿路维护全停（2026-10-04 W34N55 (34,29) 因此一直没有 road）。
     * `roomMem.__outerWhy` 是 2026-10-29 的诊断埋点，只写短字符串、幂等无副作用。
     */
    trySpawnOuterHarCarrier(roomName: any, spawnRoom: any) {
        const targetName = roomName.name || roomName;
        // 记忆直接从 Memory 取（room.memory 就是 Memory.rooms[name] 的 getter）；
        // 不能按 Game.rooms[targetName] 为空就整体早退，否则矿房失视野后路线维护
        // 与「按缓存 ID/坐标孵化」的补员会一起停摆。
        const roomMem = Memory.rooms[targetName];
        if (!roomMem) return;
        const sm = roomMem[pro.stationName];
        if (!sm) return;
        // **诊断埋点**：把「本次补员卡在哪道闸」写进 Memory.rooms[矿房].__outerWhy。
        const why = (tag: any) => { roomMem.__outerWhy = tag + "@" + Game.time; };
        // ── 维护（路线缓存 / 路上工地）必须先于任何「补员闸」──
        // 原来写在补员循环里，被 outerMineStarvesSpawnRoom 与 carrierMax 早返回挡住：
        // carrier 数一到上限 8 就整条外矿路维护全停 —— 路线换道后新路面永远没有工地，
        // 旧路面衰减到 0 也没人补。主房自己的 keeper/carrier 不走这条缓存，故只维护外矿。
        if (targetName !== spawnRoom.name) {
            _.values(sm).forEach((data: any) => {
                // 预先计算并缓存固定修路路径（一次性寻路，避免多个修路爬各走各的路线）
                pro.ensureOuterRoadPath(data, spawnRoom);
                pro.placeOuterRoadSites(data, spawnRoom);
                pro.cleanupOuterRoadSites(data, spawnRoom);
                // 安全网：任务栈被扒空的 carrier 没有任何地方会补任务，会永久闲置在原地；
                // 仍按积压恢复任务，但别把空栈车重派给已有足够运力的其他矿点。
                (data.carryCreeps || []).map((e: any) => Game.getObjectById(e))
                    .filter((e: any) => e && (!e.memory.tasks || !e.memory.tasks.length))
                    .forEach((e: any) => {
                        let target: any = data;
                        let best = 0;
                        _.values(sm).forEach((d2: any) => {
                            if (!d2 || !d2.container) return;
                            const c2: any = Game.getObjectById(d2.container);
                            const e2 = c2 ? (c2.store.energy || 0) : 0;
                            if (d2 !== data && (!pro.outerCarrierNeedKnown(d2)
                                || pro.outerCarrierBoundParts(spawnRoom, d2) >= d2.carryNeed)) return;
                            if (e2 > best) { best = e2; target = d2; }
                        });
                        if (target !== data) {
                            pro.migrateOuterCarrierRegistration(data, target, e.id);
                        }
                        e.memory.tasks = pro.generatorOuterHarCarryTask(target);
                    });
            });
        }
        // 以上路线维护可以继续；下面的民用补员不行。
        if (targetName !== spawnRoom.name && pro.outerRetreatCheck?.(targetName)) return;
        // ─────────────── 以下才是补员，可以被能量 / 上限 / spawn 挡住 ───────────────
        // 外矿搬运爬**全局上限**，缺省按矿点数算（见 outerCarrierFleetCap），
        // Memory.marketSettings.outerCarrierMax 可显式覆盖；拍死的 8 曾把一个出兵房
        // 同时供两个外矿房（W34N55 3 点 + W35N55 3 点，需求约 9~10 只）的需求卡成
        // 「谁先占满谁活着」（W35N55 (4,15)/(37,41) 两个点 carryCreeps 全是死 id）。
        const roomCarriers = spawnRoom.creeps("outerHarvestEnergyCarrier", false).filter((c: any) => !pro.outerCarrierRetiring(c));
        const carrierMax = pro.outerCarrierFleetCap(spawnRoom);
        const fleetFull = () => roomCarriers.length + (spawnRoom._outerCarriersQueued || 0) >= carrierMax;
        // 主房 carrier（roomName == spawnRoom.name）是主房能量循环的一部分，不能挡；
        // 只挡纯消耗的外矿 carrier（8 万阈值）。**但闸门不能自锁**：车没了 → 货回不来
        // → 主房穷 → 闸门恒真 → 永远不出车（2026-10-04/07/08 三次实测）。豁免按本矿房
        // 存货折算出该有几只（每只 2500、一趟最多 1650），存货清完自动失效。
        // 计数与配额都必须落到矿点（t.id）：房间口径会把「A 挤 5 只、B 一只没有」判成够
        // （2026-10-08 W34N55 5 只 / W35N55 2 只），也会让对面矿点的车替本矿点挡补员
        // （2026-11-01 W26N59 (27,29) 容器 2000 满 + 地面 2,249 在涨、0 只车，被
        // `starves+quota2>=2` 放过，那 4.2k 一路衰减）。判据本体在按矿点循环里。
        // **出兵房自己的 keeper 没满员就一律不补外矿搬运**（2026-10-27 W26N58 的 1,800
        // hive 被 1,250 外矿车反复抽干 → keeper 老死、收入归零，是 E53S21 同一形态）。
        const ownSourceCnt = spawnRoom.source ? spawnRoom.source.length : 2;
        if (targetName !== spawnRoom.name
            && spawnRoom.creeps("harvestEnergyKeeper", false).length < ownSourceCnt) {
            why("keeper<src" + spawnRoom.creeps("harvestEnergyKeeper", false).length + "<" + ownSourceCnt);
            return null;
        }
        if (fleetFull()) { why("fleetCap" + roomCarriers.length + ">=" + carrierMax); return null; }
        // **「本房一只 upgrader 都没有」⇒ 先别把 spawn 给外矿搬运。** upgrader 是 RCL<8
        // 房唯一的能量出口（2026-11-05 W26N58 RCL6 容器 2,000/2,000 满 + 三 link 全满 +
        // 地面 8,356 在涨而 0 只 upgrader，spawn 一空就被外矿拿走）。守卫只在退化态
        // 生效，孵出第一只立刻自清；在役外矿搬运与主房两条能量循环都不经过这里。
        const high = global.StrategyHighLevel;
        const needsUpgrader = targetName !== spawnRoom.name && high && typeof high.upgraderStarved == "function"
            && high.upgraderStarved(spawnRoom);
        // 刻意持有的存货与升级预留不能互相阻塞：upgrader 不合格时允许一辆车把已被证明的
        // 积压运回来，正常体型与配额照旧。
        const stockRecovery = needsUpgrader && global.StationUpgrade?.isSpawnBlockedByEnergyStock?.(spawnRoom);
        if (needsUpgrader && (!stockRecovery || roomCarriers.length || spawnRoom._outerStockRecoverySpawned)) {
            why("needUpgrader" + roomCarriers.length);
            return null;
        }
        // 注意：这里**不能**用 spawnFailure 提前返回。路线是同矿点所有爬共用的一份缓存，
        // 它一旦缺失，修路爬就没有路点可铺、carrier 也退化成原生 moveTo；主房 spawn 常年
        // 是忙的（spawnFailure 常真），挡在后面等于让路线长时间缺失（W34N55 三个矿点的
        // roadPathStr 实测同时为空）。（路线维护已挪到上面的早返回之前。）
        const hasFreeSpawn = () => !spawnRoom.spawn || spawnRoom.spawn.some((e: any) => !e.spawning
            && !spawnRoom.spawnedMap?.[e.id] && e.isActive());
        if (!hasFreeSpawn()) { why("noFreeSpawn"); return; }

        const jobs = _.values(sm);
        if (jobs.length > 1) {
            // 同一远房先给满仓但没车的矿点开线，不让第一个矿点先连补几辆。
            // 只在 Spawn 可用时检查，并用实际任务算覆盖（含孵化中/在路上的车）。
            const covered = new Set<any>();
            for (const carrier of roomCarriers) {
                const task = carrier.headTask?.();
                if (task?.roomName === targetName && sm[task.id]
                    && pro.outerCarrierCovers(carrier, sm[task.id].pathTime)) covered.add(task.id);
            }
            const almostFullLoad = pro.outerCarrierTripCapacity(spawnRoom) * 0.75;
            const unserved = new Set<any>();
            for (const data of jobs) {
                if (!data?.id || !data.container || !(data.pathTime > 0) || covered.has(data.id)
                    || spawnRoom._outerCarrierQueuedParts?.[data.id]) continue;
                if (((Game.getObjectById(data.container) as any)?.store?.[RESOURCE_ENERGY] || 0) >= almostFullLoad)
                    unserved.add(data.id);
            }
            if (unserved.size) jobs.sort((a: any, b: any) => Number(unserved.has(b?.id)) - Number(unserved.has(a?.id)));
        }
        jobs.forEach((data: any) => {
            if (!data?.id || fleetFull() || stockRecovery && spawnRoom._outerStockRecoverySpawned) return;
            // 被接受的孵化意图可能还没出现在 Game.creeps 里：让下一 pass 先看到这批货再开新坑。
            if (spawnRoom._outerCarrierQueuedParts?.[data.id] > 0) return;
            const pathTime = data.pathTime;
            // 补员才需要空闲 Spawn；`spawnFailure` 只是「本 tick 有过一次孵化尝试失败」的
            // 粘滞标记（本房 keeper 付不起 / spawn 正忙都会置真），用它挡外矿补员会大面积
            // 误伤 —— 2026-10-27 W26N58 容器 2000 满 + 地面堆 6,700，12 小时没孵出一只。
            // 真机上 room.spawn 一定有；VM 桩里可能没定义，缺失时不做这层判断。
            if (!hasFreeSpawn()) return;
            // **「主房穷时按存货配额收敛」这道闸必须按矿点判。** 原来写在循环外面，配额和
            // 车辆计数都按房间：两边的货加在一起、车辆按房名数，于是「(29,4) 2 只车、
            // (27,29) 容器 2000 满 + 地面 2,249 且 +2.3/tick 在涨、0 只车」被判成够了
            // （2026-11-01 实测 W26N59）。改到矿点粒度后总和上限几乎不变
            // （Σ floor(w_i/1650) ≤ floor(Σw/1650)+矿点数-1），只是把「谁该分到车」判对。
            if (stockRecovery || (targetName !== spawnRoom.name && pro.outerMineStarvesSpawnRoom(spawnRoom, true))) {
                // 配额的分母必须是**本房实际孵得出的体型**的运力（见 outerCarrierTripCapacity）：
                // 直接用满编常数会把小车房的豁免配额算小，那道豁免就形同虚设。
                const mineQuota = Math.floor(pro.outerMineWaitingByMine(spawnRoom, targetName, data)
                    / pro.outerCarrierTripCapacity(spawnRoom));
                const mineCarriers = roomCarriers.filter((c: any) => {
                    const t = c.headTask && c.headTask();
                    return t && t.roomName === targetName && t.id === data.id;
                }).length;
                if (mineCarriers >= mineQuota) {
                    why("starves+mineQ" + mineCarriers + ">=" + mineQuota + "@" + data.x + "," + data.y);
                    return;
                }
            }
            if (!(pathTime > 0)) return;
            const stage = pro.outerDockStage(spawnRoom, targetName, data, roomCarriers);
            if (stage === "open" || (stage === "first" && !stockRecovery)) {
                const storedCarryCreeps = data.carryCreeps || [];
                // 用实际岗位校验登记：清掉重复与过期 source id（含已不再服务的矿点）。
                // 每个登记 id 只解析一次，只有确实删掉失效/重复项时才写回归一化数组。
                const registeredIds = Object.create(null);
                const normalizedCarryCreeps: any[] = [];
                const carrierCreeps: any[] = [];
                const usable = (c: any) => pro.outerCarrierCovers(c, pathTime);
                for (const id of storedCarryCreeps) {
                    if (registeredIds[id]) continue;
                    registeredIds[id] = true;
                    const creep: any = Game.getObjectById(id);
                    if (!creep) continue;
                    if (typeof creep.headTask == "function") {
                        const task = creep.headTask();
                        if (!task || task.id !== data.id || task.roomName !== targetName) continue;
                    }
                    normalizedCarryCreeps.push(id);
                    if (pro.outerCarrierRetiring(creep)) continue;
                    if (usable(creep)) {
                        carrierCreeps.push(creep);
                    }
                }
                if (normalizedCarryCreeps.length !== storedCarryCreeps.length) data.carryCreeps = normalizedCarryCreeps;
                // **换代提前量**（Overmind Overlord.ts:273 的计数公式
                // `ttl > CREEP_SPAWN_TIME × body.length + spawnDistance + prespawn`）：剩余
                // 寿命不足以「再孵一只 + 走到矿点」的老车不计入覆盖运力，缺口立刻回填 →
                // 接替车在老车退役前就出发，交接零空档。原来只减生成时间（body×3），换代必然
                // 掉产一拍（pathTime 的缺口就是车队「团灭震荡」的节拍器）。
                let carrierBuildCreep = carrierCreeps.find((e: any) => e.getPartCnt(WORK) > 0);
                // 在途/在孵的 WORK 车也算「已有修路覆盖」：carryCreeps 要等爬抵达矿房执行任务
                // 才登记，新车还在孵化/赶路时看不见它，于是每轮补员都再造一只修路体型
                // （2026-11-12 W26N59 实测 5 只修路体型车对 ~2 只的运输需求）。有 WORK 在途
                // 就造普通体型。
                if (!carrierBuildCreep) {
                    carrierBuildCreep = roomCarriers.find((c: any) => {
                        if (pro.outerCarrierRetiring(c)) return false;
                        const t = c.headTask && c.headTask();
                        if (!t || t.roomName !== targetName || t.id !== data.id) return false;
                        return c.getPartCnt(WORK) > 0;
                    });
                }
                const {carryParts: NeedCarryPartCnt, pathTime: effPathTime} = pro.outerCarrierDemand(spawnRoom, data);
                // 每个岗位只算一次：快过期的已登记车不能作为在途覆盖再被数第二遍。
                const assigned = new Map<string, any>(carrierCreeps.map((c: any) => [c.id || c.name, c] as [string, any]));
                const physical = roomCarriers.filter((c: any) => {
                    const t = c.headTask?.();
                    return t?.roomName === targetName && t.id === data.id;
                });
                for (const c of physical) if (usable(c)) assigned.set(c.id || c.name, c);
                const assignedCarry = [...assigned.values()].reduce((sum: number, c: any) =>
                    sum + (c.getActiveBodyparts?.(CARRY) ?? c.getPartCnt(CARRY)), 0);
                data.carryNeed = NeedCarryPartCnt;
                data.carryNeedAt = Game.time;
                data.carryAssigned = assignedCarry;
                // 路修好就允许纯搬运体型；这里若除以较小 WORK 体型的运力，会把一辆买得起的车拆成两辆。
                const carrierCarryParts = pro.outerCarrierCarryParts(spawnRoom, data.roadComplete === true);
                const gap = NeedCarryPartCnt - assignedCarry;
                let siteCount: any;
                const hasRoadSites = () => (siteCount ??= pro.outerRoadSiteCount(data, true)) > 0;
                const mine = Game.rooms?.[targetName];
                const plan = gap > 0 && !stockRecovery && data.roadPathStr && mine?.controller && !mine.controller.owner
                    && (data.roadComplete !== true || !carrierBuildCreep)
                    && spawnRoom.getEnergyCapacityAvailable() >= 1800 && hasRoadSites()
                    && pro.outerPaverPlan(spawnRoom, NeedCarryPartCnt, siteCount);
                const mineCarCap = Math.max(plan?.slots || 1, Math.ceil(NeedCarryPartCnt / carrierCarryParts));
                const waiting = gap > 0 && assigned.size ? pro.outerMineWaitingByMine(spawnRoom, targetName, data) : 0;
                // 半车以上积压就允许补小缺口（例如老车 26CARRY < carryNeed 28）：旧阈值
                // 要等到 1800~1980 几乎满溢才补，期间容器会长期压满/溢出；补齐缺口后
                // 运力回正，容器能及时清空。仅在已有车在岗且确有 CARRY 缺口时触发。
                const backlogThreshold = Math.max(1000, Math.round(pro.outerCarrierTripCapacity(spawnRoom) * 0.5));
                const backlog = waiting >= backlogThreshold;
                const margin = Math.min(4, Math.ceil(carrierCarryParts / 8));
                // 只留一次重叠：用于换代或替换偏小的运力；小缺口等真有积压再说。
                const CarryPartCnt = physical.length < mineCarCap + 1 && (assigned.size < mineCarCap || backlog)
                    && (!assigned.size || backlog || gap > margin) ? gap : 0;
                // 已被证明「没 keeper 也没货」的矿点别拿稀缺 spawn 去等；也别派一只到了
                // 没能量可修的专用 WORK 体型（上面的工地/路线维护仍照跑）。
                if ((CarryPartCnt > 0 || !stockRecovery && !carrierBuildCreep && physical.length <= mineCarCap && hasRoadSites())
                    && stage === "open" && pro.outerCarrierMineHasNoSupply(spawnRoom, targetName, data)) {
                    why("wait:keeperOrCargo@" + data.x + "," + data.y);
                    return;
                }
                // 体型按「总 CARRY 需求 / 车队数 + 10% 余量」选，不再无条件拉满。
                // 实测（Screeps-Simulation，带路，单源 10/tick）：d10 10C5M、d25 15C8M、
                // d40 20C10M 即可带完；拉满 29C15M 只是更长 spawn（132t vs 45~90t），会挤占主房 spawn。
                // 车队数量仍由 CARRY 缺口决定；只有需要多车/长距离时才自然用大车。
                const share = NeedCarryPartCnt / mineCarCap;
                // 残余缺口很小（只差 1~2 个 CARRY 部件）也**不许**产出迷你车：
                // 按需体型至少 10C（见 OUTER_CARRIER_MIN_CARRY 的现场证据）。
                // 车队只差一个部件时，多出来的这 1 个部件本身没有运输意义，
                // 但一只 100 容量的车会把 `carryAssigned` 记满、占 spawn 槽位
                // 并跑满 1,500 tick；给到 10C 才能真的把积压运走。
                let carrierTargetCarry = Math.max(srcConst.OUTER_CARRIER_MIN_CARRY,
                    Math.ceil(Math.min(share, gap) * 1.05));
                // 接近满编需求时直接造满编 33CARRY 大车：同样的 CARRY 运力用更少爬，
                // 减少主房窄道的同时并发压力；小缺口仍保持至少 10C 不造微型车。
                if (carrierTargetCarry >= Math.ceil(carrierCarryParts * 0.75))
                    carrierTargetCarry = carrierCarryParts;
                const maxPart = 50;
                // 出兵预算按**当前可用能量**算，而不是 hive 满容量。原写法传
                // getEnergyCapacityAvailable()（满容量 12,900）→ 永远按 50 部件满配去试，而 hive
                // 连续出兵时长期只有 2,000~5,000 能量 ⇒ 付不起就直接不出兵、spawn 空转（实测外矿
                // fleet 反复从 15 只整批老死到 1~2 只、几千 tick 补不回来；keeper 早已是按可用能量
                // 收缩体型，这里漏了）。
                const spawnAvail = high && typeof high.spawnTickBudget == "function"
                    ? high.spawnTickBudget(spawnRoom)
                    : (spawnRoom.getEnergyAvailable
                        ? spawnRoom.getEnergyAvailable() : (spawnRoom.energyAvailable || 0));
                // 普通外矿搬运排等 hive 满容量；只有 worker+carrier 双枯竭的恢复态才用有界回退。
                const bodyBudget = pro.outerCarrierSpawnBudget(spawnRoom, spawnAvail);
                // ⚠️ 这里原先是 `CarryPartCnt > 0 && !isNearToAny`：只要有一只搬运贴在容器边上就
                // 不再补员。而 CarryPartCnt 本身已把现有车队 CARRY 减掉，剩下的正缺口才是要补的量
                // —— 再挡一次等于把「车在装卸」误判成「运力够了」（2026-10-27 W26N59 只有 1 只
                // 1000 容量搬运在跑、容器 2000 满 + 地面堆 6,800，spawn 空闲能量满却不孵第二只）。
                if (CarryPartCnt <= 0) why("noCarryNeed" + CarryPartCnt + ",need" + NeedCarryPartCnt + ",path" + effPathTime);
                let spawnedForMine = false;
                if (CarryPartCnt > 0) {
                    why("try:carry" + CarryPartCnt + ",avail" + spawnAvail + ",budget" + bodyBudget);
                    const needsBuilder = !carrierBuildCreep
                        && (!data.roadPathStr || !pro.outerRoadComplete(data) || hasRoadSites());
                    let paver: any;
                    if (plan && bodyBudget >= 1800) {
                        const builders = [...assigned.values()].filter((c: any) => c.getPartCnt(WORK) > 0).length;
                        const work = plan.work[builders];
                        if (work) {
                            const bare = pro.outerBootstrapNeedsMoreMove(data);
                            if (bare !== undefined) paver = pro.outerPaverBody(bodyBudget,
                                Math.ceil(share * 1.1), work, bare);
                        }
                    }
                    let bootstrapBody: any;
                    if (paver && paver.reduce((n: any, p: any) => n + (BODYPART_COST as any)[p], 0) > spawnAvail) paver = undefined;
                    if (!paver && needsBuilder && !stockRecovery && !physical.length && !assigned.size
                        && targetName !== spawnRoom.name && data.roadPathStr && spawnAvail >= 850
                        && !spawnRoom._outerBootstrapQueued && !roomCarriers.some((c: any) => c.headTask?.()?.roadBootstrap)
                        && data.container && ((Game.getObjectById(data.container) as any)?.store?.[RESOURCE_ENERGY] || 0) >= 800) {
                        if (mine?.controller && !mine.controller.owner && hasRoadSites()
                            && spawnRoom.creeps("carrier", false).some((c: any) => !c.spawning)
                            && spawnRoom.creeps("harvestEnergyKeeper", false).filter((c: any) => !c.spawning
                                && c.headTask?.()?.roomName === spawnRoom.name).length >= ownSourceCnt
                            && !pro.outerRetreatCheck(targetName) && !mine.find(FIND_HOSTILE_CREEPS).length) {
                            const longBareTail = pro.outerBootstrapNeedsMoreMove(data);
                            if (longBareTail !== undefined) bootstrapBody = pro.getOuterBootstrapCarrierBody(spawnAvail, longBareTail);
                        }
                    }
                    const carrierBody = paver || bootstrapBody || (needsBuilder ? pro.getOuterHarCarrierBuildBodyConfig(bodyBudget, maxPart, carrierTargetCarry)
                        : pro.getOuterHarCarrierBodyConfig(bodyBudget, maxPart, carrierTargetCarry));
                    // 非救急阶段付不起满配就等 hive 回充，绝不再产 450 能量的 9 部件小爬。
                    let carrierCost = 0;
                    for (const part of carrierBody)
                        carrierCost += (typeof BODYPART_COST != "undefined" ? (BODYPART_COST as any)[part] || 0 : 50);
                    if (carrierCost > spawnAvail) {
                        why("wait:fullCarrier" + carrierCost + ">" + spawnAvail);
                    } else {
                        const tasks = pro.generatorOuterHarCarryTask(data);
                        if (bootstrapBody) tasks[0].roadBootstrap = true;
                        // `StationHive.trySpawn` 开头就是 `if (room.spawnFailure) return null`，而这个
                        // 标记的含义只是「本 tick 有过一次孵化尝试失败」——本房 keeper 付不起、spawn
                        // 正忙都会把它置真，于是我们这只**更便宜**的车连试都不试就被吞掉
                        // （2026-10-29 实测 __outerWhy 记到 `try:carry11,avail1800,budget1350`，
                        // 之后两天零辆车、容器 4000 满）。strategy_highLevel 的 spawnCarrierNow 一直
                        // 用同样的重置写法，这里照做。安全性：本房 keeper 已满员（上面的硬闸）。
                        // **只解粘滞标记，绝不清 `currentEnergyAvailable`** —— 后者是本 tick 的孵化
                        // 预算缓存（首个 trySpawn 初始化、每次成功孵化扣减），而 room.energyAvailable
                        // 在同一 tick 内并不反映刚花掉的能量（2026-11-05 W26N58 实测：孵完 2,200 的
                        // worker 后读回仍是 2,300）。清掉它 ⇒ 同一 pass 里后面所有角色（尤其紧挨着的
                        // upgrader）都按满格旧值算体型去要 spawn，白丢一个 pass。
                        spawnRoom.spawnFailure = false;
                        const spawned = StationHive.trySpawn(spawnRoom, spawnRoom.name, carrierBody, "outerHarvestEnergyCarrier", tasks);
                        if (spawned) {
                            spawnedForMine = true;
                            pro.noteOuterCarrierQueued(spawnRoom, data, carrierBody);
                            if (bootstrapBody) spawnRoom._outerBootstrapQueued = true;
                        }
                        if (stockRecovery && spawned) {
                            spawnRoom._outerStockRecoverySpawned = true;
                            why("stockRecovery:" + spawned);
                        }
                    }
                }
                // With transport covered, only add a dedicated builder for
                // a visible site if the mine has no WORK carrier at all.
                if (stage === "open" && !stockRecovery && !spawnedForMine && !fleetFull() && !carrierBuildCreep
                    && physical.length <= mineCarCap && hasRoadSites()) {
                    const body = pro.getOuterHarCarrierBuildBodyConfig(bodyBudget, maxPart);
                    const cost = body.reduce((n: any, p: any) => n + ((BODYPART_COST as any)[p] || 0), 0);
                    if (body.length && cost <= spawnAvail) {
                        spawnRoom.spawnFailure = false;
                        if (StationHive.trySpawn(spawnRoom, spawnRoom.name, body, "outerHarvestEnergyCarrier",
                            pro.generatorOuterHarCarryTask(data)))
                            pro.noteOuterCarrierQueued(spawnRoom, data, body);
                    }
                }
            } else why("wait:container@" + data.x + "," + data.y);
        });
        return undefined;
    },
    /**
     * 当前有效的 spawn 排队等待估计：历史峰值按半衰期衰减；没有时间戳的旧值
     * （升级前写入的裸数字）无法判断新旧，直接按 0 处理，避免永久抬高提前量。
     */
    defenseQueueWait(spawnRoom: any): number {
        const mem = spawnRoom && spawnRoom.memory;
        if (!mem) return 0;
        const value = Number(mem.defSpawnQueueWait) || 0;
        if (value <= 0) return 0;
        const at = Number(mem.defSpawnQueueWaitAt) || 0;
        if (!at) return 0;
        const elapsed = Math.max(0, Game.time - at);
        return value * Math.pow(0.5, elapsed / srcConst.OUTER_DEFENSE_QUEUE_WAIT_HALF_LIFE);
    },
    /** 记录一次实测 spawn 排队等待：与旧峰值的衰减值取 max 后封顶 600，并刷新时间戳。 */
    recordDefenseSpawnQueueWait(spawnRoom: any, wait: number): void {
        const mem = spawnRoom && spawnRoom.memory;
        if (!mem) return;
        const next = Math.min(600, Math.max(wait, pro.defenseQueueWait(spawnRoom)));
        mem.defSpawnQueueWait = Math.round(next * 10) / 10;
        mem.defSpawnQueueWaitAt = Game.time;
    },
    /**
     * 该提前多少 tick 派防守爬接替：接替兵岗位（被接替者的 outerDefense 任务矿点）的
     * pathTime（退回路线长度；拿不到岗位才退回全房最大）+ 150（50 部件生成）
     * + max(衰减后的 defSpawnQueueWait, 150) + 10（余量）+ 100（重叠期）。
     */
    outerDefenseReplaceLead(roomName: any, spawnRoom: any, front?: any) {
        const fixed = Number(Memory.marketSettings && Memory.marketSettings.outerDefenseReplaceTtl);
        if (fixed > 0) return fixed;
        const targetName = roomName.name || roomName;
        const mem = Memory.rooms[targetName];
        const stations = mem && mem[pro.stationName];
        const stationTravel = (e: any): number => {
            if (!e || !e.id) return 0;
            return e.pathTime > 0 ? e.pathTime : (pro.getOuterRoadPath(e) || []).length;
        };
        // 接替兵会继承被接替者的岗位（outerDefenseAssignmentForSpawn），行军路线就是
        // 该岗位对应矿点的路线；按全房最长矿点算会多提前几十到上百 tick。
        let travel = 0;
        const task = front && (typeof front.headTask === "function"
            ? front.headTask()
            : front.memory && front.memory.tasks && front.memory.tasks[0]);
        const postStation = task && task.id && stations && stations[task.id];
        if (postStation) travel = stationTravel(postStation);
        if (!travel && stations) {
            _.values(stations).forEach((e: any) => {
                const t = stationTravel(e);
                if (t > travel) travel = t;
            });
        }
        if (!travel) travel = srcConst.OUTER_DEFENSE_TRAVEL_FALLBACK;
        const queueWait = pro.defenseQueueWait(spawnRoom);
        // OP_SPAWN 加速时适度放缓接班提前量（无加速 spawnRoom 时保持原 150 tick 基准不变）。
        const baseParts = Math.round(srcConst.OUTER_DEFENSE_SPAWN_TICKS / (typeof CREEP_SPAWN_TIME === "number" ? CREEP_SPAWN_TIME : 3));
        const spawnTicks = typeof pro.effectiveSpawnTicks === "function"
            ? pro.effectiveSpawnTicks(spawnRoom, baseParts) : srcConst.OUTER_DEFENSE_SPAWN_TICKS;
        return spawnTicks + travel + Math.max(queueWait, 150)
            + srcConst.OUTER_DEFENSE_REPLACE_MARGIN + srcConst.OUTER_DEFENSE_REPLACE_OVERLAP;
    },
    /** 一组窝的稳定标识：lair id 排序后用 `|` 连起来（窝被打掉/重建后组号会换含义，id 集合不会）。 */
    defenseGroupKey(lairs: any) {
        return (lairs || []).map((e: any) => e && e.id).filter((e: any) => e).sort().join("|");
    },
    /**
     * 这一组窝应该挂在哪个矿点下（防守爬的任务目标）：取离该组最近的矿点
     * （按组内各窝到矿点的切比雪夫距离之和）。找不到矿点时返回 undefined（保留原行为）。
     */
    defenseGroupStation(room: any, groupLairs: any) {
        const stations = room && room.memory && room.memory[pro.stationName];
        if (!stations || !groupLairs || !groupLairs.length) return undefined;
        let best: any; let bestD = Infinity;
        _.values(stations).forEach((d: any) => {
            if (!d || !d.id) return;
            let dist = 0;
            groupLairs.forEach((l: any) => { dist += Math.max(Math.abs(l.pos.x - d.x), Math.abs(l.pos.y - d.y)); });
            if (dist < bestD) { bestD = dist; best = d; }
        });
        return best;
    },
    /**
     * 给**即将出生的**防守爬定岗：接替兵**继承**被接替者的岗位（谁守哪组是连续的），
     * 补员兵挑当时人最少的那组。优先用岗位 key（defenseLairIds），老 memory 才退回组号；
     * 房间不可见 / 没有窝时返回 `{}`（memory 留空，运行时的 outerDefensePosts 会补上）。
     */
    outerDefenseAssignmentForSpawn(harRoom: any, front: any, replacingFront: any) {
        if (!harRoom) return {};
        // 与运行时共用同一份缓存列表（排序一致 = 分组表缓存命中），且顺带走
        // defenseHostileStructures 的访问器而不是裸 find。
        const lairs = pro.defenseLairs(harRoom);
        if (!lairs.length) return {};
        const groups = pro.outerDefenseLairGroups(harRoom, lairs);
        if (!groups || !groups.length) return {};
        const keys = groups.map((g: any) => pro.defenseGroupKey(g));
        const pick = (g: any) => ({ station: pro.defenseGroupStation(harRoom, groups[g]), group: g, lairIds: keys[g] });
        if (replacingFront && front && front.memory) {
            let gi = keys.indexOf(front.memory.defenseLairIds);
            // 岗位 key 还没有（本次部署前出生的老爬）→ 用它当前记的组号兜
            if (gi < 0) {
                const fg = front.memory.defenseGroup;
                if (fg !== undefined && fg >= 0 && fg < groups.length) gi = fg;
            }
            if (gi >= 0) return pick(gi);
        }
        // 补员：挑人最少的那组（统计时不含还没出生的自己）
        const cnt: any[] = groups.map(() => 0);
        harRoom.find(FIND_MY_CREEPS).forEach((c: any) => {
            if (!c.memory || c.memory.role !== "outerHarvestDefenser") return;
            const g = c.memory.defenseGroup;
            if (g >= 0 && g < groups.length) cnt[g]++;
        });
        const least = Math.min.apply(null, cnt);
        return pick(cnt.indexOf(least));
    },
    /**
     * 本房 keeper lair 列表（**已按坐标排序**），同 tick 同房只算一次。排序不是为了好看：
     * `outerDefenseLairGroups` 的缓存键就是 `lairs.map(id).join(",")`，传入顺序不同 = 两个
     * 键，曾经每 tick 互相把对方缓存打掉、整组 `PathFinder.search` 反复重算（3 只防守爬
     * 3.47 CPU/tick，1.16/只，占全部爬的 37%）。room 每 tick 重建 ⇒ 缓存天然过期。
     */
    defenseLairs(room: any) {
        if (!room) return [];
        if (room._defLairsCache) return room._defLairsCache;
        const lairs = pro.defenseHostileStructures(room)
            .filter((e: any) => e.structureType === STRUCTURE_KEEPER_LAIR)
            .sort((a: any, b: any) => (a.pos.x - b.pos.x) || (a.pos.y - b.pos.y));
        room._defLairsCache = lairs;
        // 无视野时的编制要用「上次看到几个窝」（keeper 房编制 = ceil(lairs/2)）。
        if (lairs.length && room.memory && room.memory.outerLairCount !== lairs.length) {
            room.memory.outerLairCount = lairs.length;
        }
        return lairs;
    },
    /**
     * 当前需要守卫的 keeperLair：不开 mineral 时排除远离所有能量源的仅守矿窝
     * （如 E56S26 的 (7,6)），使单只近战收割者专注清理 3 个能量窝。
     */
    defenseLairsForWork(room: any) {
        const lairs = pro.defenseLairs(room);
        if (!room || lairs.length <= 1) return lairs;
        if (pro.outerMineralOff(room.name)) {
            const sources = room.find(FIND_SOURCES);
            const active = lairs.filter((l: any) => sources.some((s: any) => l.pos.getRangeTo(s.pos) <= 6));
            if (active.length) return active;
        }
        return lairs;
    },
    /** 中九房（Source Keeper 房）：有 Keeper Lair；无视野时退回缓存的窝数；
     *  没有 Lair / 窝数记忆时（如 E55S25），用「无 controller + 4000 容量源」或 keeperSource 记忆兜底。 */
    isKeeperRoom(room: any, roomName: any) {
        if (room) {
            if (pro.defenseLairs(room).length) return true;
            if (!room.controller) {
                const sources = typeof room.find === "function" ? room.find(FIND_SOURCES) : [];
                const keeperCap = typeof SOURCE_ENERGY_KEEPER_CAPACITY === "number" ? SOURCE_ENERGY_KEEPER_CAPACITY : 4000;
                if (sources && sources.some((e: any) => e && e.energyCapacity === keeperCap)) return true;
            }
        }
        const mem = Memory.rooms && Memory.rooms[roomName || (room && room.name)];
        if (!mem) return false;
        if (Number(mem.outerLairCount) > 0) return true;
        const stations = mem[pro.stationName];
        if (stations) {
            for (const id in stations) {
                if (stations[id] && stations[id].keeperSource) return true;
            }
        }
        return false;
    },
    /** 防守爬共用的「我方爬列表」缓存：同 tick 同房只扫一次（交战期裸 find 曾吃 10+ CPU/tick）。 */
    defenseAllies(room: any) {
        if (!room._defAllyCache) room._defAllyCache = room.find(FIND_MY_CREEPS);
        return room._defAllyCache;
    },
    /** 敌对爬：优先房间缓存访问器（免掉每只防守爬每 tick 的裸全房扫描）。 */
    defenseHostiles(room: any) {
        return room.getHostileCreeps ? room.getHostileCreeps() : room.find(FIND_HOSTILE_CREEPS);
    },
    /** 敌建（keeper lair / invaderCore）：同上走缓存。 */
    defenseHostileStructures(room: any) {
        return room.getHostileStructures ? room.getHostileStructures() : room.find(FIND_HOSTILE_STRUCTURES);
    },
    /**
     * 驻守爬可拆的 invader core（用户 2026-12-06，shard2 E52S26 现场：
     * 驻守爬到矿房后看着 core 发呆、等 coreBuster 的 150+ tick 行军）。
     * 只认**已部署**（未部署时攻击无效）且**等级 ≤1**（1 级不刷怪、无塔；
     * 2 级起有塔和刷怪，交给 coreBuster 的 T3 专队）。同 tick 同房只查一次。
     */
    defenderCoreTarget(room: any): any {
        if (!room) return undefined;
        if (room._defCoreTargetTick === Game.time) return room._defCoreTarget;
        room._defCoreTargetTick = Game.time;
        const core = pro.defenseHostileStructures(room)
            .find((s: any) => s && s.structureType === STRUCTURE_INVADER_CORE);
        const attackable = !!core && !(core.ticksToDeploy > 0) && (core.level || 0) <= 1;
        return room._defCoreTarget = attackable ? core : undefined;
    },
    /**
     * 防守爬配了平原满速，不能沿用旧慢体型的隔 tick 限制；有疲劳才等。
     * 该辅助函数也给矿工和搬运撤离使用，它们保留原有 shard3 节流。
     */
    defenseStep(creep: any, target: any, range: any, opts?: any) {
        if (creep.fatigue > 0) return;
        if (creep.memory?.role !== "outerHarvestDefenser"
            && global.taskDispatchThrottle !== false && Game.time % 2 !== 0) return;
        creep.moveTo(target, opts ? { range, ...opts } : { range });
    },
    /**
     * 中九房矿工撤离步：选一个可走、离猎手最远的相邻格（不跨房，避免出口格乒乓）。
     * Keeper 不会离开矿区追人，矿工保持距离 >3 等防守爬接手即可。
     */
    outerKeeperFleeStep(creep: any, hunter: any) {
        if (!creep || !creep.pos || !creep.room || !hunter || !hunter.pos) return null;
        const pos = creep.pos; const h = hunter.pos; const room = creep.room;
        const cur = Math.max(Math.abs(pos.x - h.x), Math.abs(pos.y - h.y));
        const awayX = Math.sign(pos.x - h.x); const awayY = Math.sign(pos.y - h.y);
        let best: any = null; let bestScore = -Infinity; let bestD = -1;
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = pos.x + dx; const y = pos.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            const p: any = new RoomPosition(x, y, pos.roomName);
            if (typeof p.walkable === "function" && !p.walkable()) continue;
            if (room.lookForAt && (room.lookForAt(LOOK_CREEPS, x, y) || []).some((c: any) => c && c !== creep)) continue;
            const d = Math.max(Math.abs(x - h.x), Math.abs(y - h.y));
            // 逃进沼泽会立刻吃 10×体重的疲劳（矿工要 10t 才能再动），原地被 Keeper
            // 打死；平原优先于沼泽，哪怕距离相同。
            let swamp = false;
            try {
                if (typeof p.lookFor === "function") swamp = (p.lookFor("terrain") || []).indexOf("swamp") >= 0;
                else if (room.lookForAt) swamp = (room.lookForAt("terrain", x, y) || []).indexOf("swamp") >= 0;
            } catch (e) { /* ignore */ }
            const score = d * 10 + Math.sign(dx) * awayX + Math.sign(dy) * awayY - (swamp ? 100 : 0);
            if (score > bestScore) { bestScore = score; bestD = d; best = { x, y }; }
        }
        if (!best || bestD < cur) return null;
        return new RoomPosition(best.x, best.y, pos.roomName);
    },
    /**
     * 近战打 Source Keeper 撤退离身步：只选一个相邻格退开 SK（目标 range 2~4 处）。
     * 与 outerKeeperFleeStep 不同：严格避开无路沼泽（沼泽格即便 target range 0 也会走进去产生 10×体重疲劳），
     * 且允许同距离平移脱离墙角/矿位死角；目标优先级 = 非无路沼泽 > 一步到 range≥4 > 距离尽量远。
     */
    keeperMeleeRetreatStep(creep: any, hunter: any) {
        if (!creep || !creep.pos || !creep.room || !hunter || !hunter.pos) return null;
        const pos = creep.pos; const h = hunter.pos; const room = creep.room;
        const terrain = room.getTerrain ? room.getTerrain() : null;
        const cur = Math.max(Math.abs(pos.x - h.x), Math.abs(pos.y - h.y));
        let best: any = null; let bestScore = -Infinity;
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = pos.x + dx; const y = pos.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            const p: any = new RoomPosition(x, y, pos.roomName);
            if (typeof p.walkable === "function" && !p.walkable()) continue;
            else if (terrain && (terrain.get(x, y) & TERRAIN_MASK_WALL)) continue;
            if (room.lookForAt && (room.lookForAt(LOOK_CREEPS, x, y) || []).some((c: any) => c && c !== creep)) continue;
            const d = Math.max(Math.abs(x - h.x), Math.abs(y - h.y));
            let offSwamp = false;
            if (terrain) {
                const isSwamp = (terrain.get(x, y) & TERRAIN_MASK_SWAMP) !== 0;
                let hasRoad = false;
                if (isSwamp && room.lookForAt) {
                    hasRoad = (room.lookForAt(LOOK_STRUCTURES, x, y) || [])
                        .some((s: any) => s && s.structureType === STRUCTURE_ROAD);
                }
                offSwamp = isSwamp && !hasRoad;
            }
            const score = (offSwamp ? -100000 : 0) + (d >= 4 ? 5000 : 0) + d * 100 - (d < cur ? 30 : 0);
            if (score > bestScore) { bestScore = score; best = { x, y }; }
        }
        if (!best) return null;
        return new RoomPosition(best.x, best.y, pos.roomName);
    },
    /**
     * 中九房外矿通用避险：矿工/搬运/修路/矿爬在任务派发前检查周围 Keeper/武装爬。
     * 必须放在 execLastTask 入口：任务栈顶常见 goToNearPop/goToPop（赶路），
     * 旧版只在 harvestEnergyOuterKeeper 内检查，赶路途中撞上出窝 Keeper 的
     * 矿工完全不躲（vlab 实测 808/833t 阵亡）。
     */
    outerHostileSafetyFlee(creep: any) {
        if (!creep || !creep.pos || !creep.room || !creep.memory) return false;
        if (creep.memory.role === "outerHarvestDefenser") return false;
        // 只接管中九（Keeper）房间；普通外矿房的 Invader/玩家突袭继续走
        // outerRetreatCheck/outerRetreatMove 的整房撤退逻辑，不改旧行为。
        if (!(Number(Memory.rooms[creep.room.name]?.outerLairCount) > 0)) return false;
        const tasks = creep.memory.tasks;
        if (!Array.isArray(tasks) || !tasks.length) return false;
        const outerTask = tasks.some((t: any) => t && (
            t.taskName === "harvestEnergyOuterKeeper" || t.taskName === "harvestEnergyOuterCarry"
            || t.taskName === "harvestEnergyOuterCarryRoadBuilder"
            || t.taskName === "harvestMineralOuterKeeper" || t.taskName === "harvestMineralOuterCarry"
            || t.taskName === "buildOuterMineralContainer"));
        if (!outerTask) return false;
        const fleeLatched = creep.memory.keeperFleeing && Game.time - creep.memory.keeperFleeing <= 200;
        const hunter = creep.pos.findInRange(FIND_HOSTILE_CREEPS,
            fleeLatched ? srcConst.OUTER_KEEPER_FLEE_LATCH_RANGE : srcConst.OUTER_KEEPER_FLEE_RANGE)
            .find(pro.outerHostileIsThreat);
        if (!hunter) {
            if (creep.memory.keeperFleeing) delete creep.memory.keeperFleeing;
            return false;
        }
        // A pinned Keeper can still switch targets and hit passing haulers.
        // Keep the miner exemption, but protect cargo on both legs of the trip.
        const hauling = tasks.some((t: any) => t && (t.taskName === "harvestEnergyOuterCarry"
            || t.taskName === "harvestEnergyOuterCarryRoadBuilder"));
        if (!hauling && hunter.owner && hunter.owner.username === "Source Keeper"
            && pro.defenseAllies(creep.room).some((d: any) => d && d.memory
                && d.memory.role === "outerHarvestDefenser"
                && !d.memory.keeperHealing
                && d.pos && d.pos.getRangeTo(hunter.pos) <= 1)) {
            if (creep.memory.keeperFleeing) delete creep.memory.keeperFleeing;
            return false;
        }
        creep.memory.keeperFleeing = Game.time;
        // 矿工最多带 50 能量；背着它移动重量 +1，8W/8M 的净速度会从 1 格/tick
        // 掉到 0.5 格/tick，被出窝 Keeper 从 2 格贴脸连咬 9 口（实测 900 血）。
        // 丢弃这 50 能量换满速甩开；外矿搬运（可带 1650）不丢。
        if (creep.memory.role === "harvestEnergyKeeper" && creep.store
            && (creep.store[RESOURCE_ENERGY] || 0) > 0) creep.drop(RESOURCE_ENERGY);
        else if (creep.hits < creep.hitsMax && typeof creep.getActiveBodyparts === "function"
            && creep.getActiveBodyparts(HEAL) > 0) creep.heal(creep);
        const step = pro.outerKeeperFleeStep(creep, hunter);
        if (step) pro.defenseStep(creep, step, 0);
        return true;
    },
    /**
     * 中九房近战收割者：参考 Overmind SourceReaperOverlord 的 zerglings.sourceKeeper
     * （25MOVE/20ATTACK/5HEAL，RCL7 起），调整为 25MOVE/22ATTACK/3HEAL——满速 50 部件、
     * 更高 ATTACK 抢在 Keeper 咬死前打完。近战对拼时引擎会结算 attackBackPower：
     * 22 ATTACK 每次贴身同时打出 660 本体 + 660 反击 = 1320 伤害，约 4 tick 清一只
     * Keeper（RA kiter 保守风筝只有 ~75 伤害/tick，落后一个数量级）。四窝中九房编制 2 只，
     * 同房集火同一只 Keeper，避免两只同源 Keeper 贴脸时单只被反杀。
     * body 顺序 [MOVE20, ATTACK21, HEAL4, MOVE5]（3930E，50 部件）：
     * 前 20 MOVE 保住前 3 拍满额 21 ATTACK 输出（1260/tick，4×1260=5040 同样 4 拍击杀 5000 HP Keeper），
     * 尾置 5 MOVE 防止受伤失速罚站；4 HEAL = 48/tick，脱战回满比 3 HEAL 快 20 tick（62t vs 82t 完整周期）。
     */
    outerKeeperMeleeDefenseBody() {
        return ManagerCreeps.calcBodyPart([[MOVE, 20], [ATTACK, 21], [HEAL, 4], [MOVE, 5]]);
    },
    /**
     * 防守爬驻守站位（用户 2026-12-06）：道路/容器/贴边格都算堵路。
     * 实测 E53S22 边境门格 (26,0)/(26,49) 的驻守爬被路过车流挤得左右横跳几百 tick：
     * 找一个离边界 ≥2 格、不在道路/容器/别人身上的空位走过去。
     * 返回 false = 附近没有可站的地方（调用方按用户允许的方式回收）。
     */
    parkOuterDefender(creep: any) {
        if (!creep || !creep.pos) return true;
        const pos = creep.pos;
        const inner = (p: any) => p.x >= 2 && p.x <= 47 && p.y >= 2 && p.y <= 47;
        // 2026-12-07：lookFor(LOOK_CREEPS) 会把自己也算进去——旧写法永远认为脚下被占，
        // 每 tick 重挑相邻格，驻守爬在 (9,2)/(9,3) 左右横跳。
        const blocked = (p: any, self: any) => {
            if (typeof p.lookFor !== "function") return false;
            if ((p.lookFor(LOOK_STRUCTURES) || []).some((s: any) => s.structureType === STRUCTURE_ROAD
                || s.structureType === STRUCTURE_CONTAINER)) return true;
            return (p.lookFor(LOOK_CREEPS) || []).some((c: any) => c !== self);
        };
        // 驻守点不能是「走不出去」的死角：至少有一个可走邻格。
        const open = (p: any) => {
            for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = p.x + dx; const y = p.y + dy;
                if (x < 0 || x > 49 || y < 0 || y > 49) continue;
                const q = new RoomPosition(x, y, p.roomName);
                if (typeof q.walkable !== "function" || q.walkable()) return true;
            }
            return false;
        };
        if (inner(pos) && !blocked(pos, creep) && open(pos)) return true;
        for (let r = 1; r <= 3; r++) {
            let best: any;
            for (let dx = -r; dx <= r && !best; dx++) for (let dy = -r; dy <= r; dy++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
                const x = pos.x + dx; const y = pos.y + dy;
                if (x < 2 || x > 47 || y < 2 || y > 47) continue;
                const tile = new RoomPosition(x, y, pos.roomName);
                if (typeof tile.walkable === "function" && !tile.walkable()) continue;
                if (blocked(tile, creep) || !open(tile)) continue;
                best = tile;
                break;
            }
            if (best) {
                creep.moveTo(best, { reusePath: 10 });
                return true;
            }
        }
        return false;
    },
    /** 入侵者走后的自愈：优先奶最近的伤员（同距离取血比例更低的），自己掉血则先自奶。 */
    healOuterAfterInvader(creep: any) {
        if (!creep.getActiveBodyparts(HEAL)) return false;
        let patient: any; let distance = Infinity;
        for (const ally of pro.defenseAllies(creep.room)) {
            if (ally === creep || ally.spawning || !(ally.hits < ally.hitsMax)) continue;
            const range = creep.pos.getRangeTo(ally);
            if (range < distance || (patient && range === distance
                && ally.hits / ally.hitsMax < patient.hits / patient.hitsMax)) {
                patient = ally;
                distance = range;
            }
        }
        if (patient && distance <= 1) {
            creep.heal(patient);
            return true;
        }
        const hurt = creep.hits < creep.hitsMax;
        if (hurt) creep.heal(creep);
        if (patient) {
            if (!hurt && distance <= 3) creep.rangedHeal(patient);
            pro.defenseStep(creep, patient, 1);
        }
        return !!patient || hurt;
    },
    /**
     * 没有敌人时该贴哪个窝。★ 2026-10-20 重写（defenser 不干活、没人去打最后那只 keeper）：
     * ① 有活体 keeper 的窝优先，其次按出怪倒计时（小的先）；② 同组人够（≥ 窝数）就按同伴
     * 名字序取自己的槽位，一人守一窝；③ 人比窝少 → 有 keeper 的窝钉住，否则按 dwell 轮换。
     * 返回 null 表示本 tick 原地不动。原「守最快要出的那个窝」会让同组两只抢同一窝、且活着的
     * keeper 窝 ticksToSpawn 恒为 undefined 而永远垫底（实测 W34N55 满血 keeper 一天没人碰）。
     */
    outerDefensePatrolTarget(creep: any, posts: any) {
        // 常态 1 只防守：巡逻范围直接覆盖全部应守 lair（defenseLairsForWork），
        // 不再被 outerDefensePosts 的半组窝数限制；不挖矿物时 activeLairs 已排除 mineral-only 窝。
        const activeLairs = pro.defenseLairsForWork(creep.room);
        if (activeLairs.length) posts = activeLairs;
        const hot = Object.create(null);
        pro.defenseHostiles(creep.room).forEach((h: any) => {
            if (!h.owner || h.owner.username !== "Source Keeper") return;
            for (const l of posts) {
                if (h.pos.getRangeTo(l.pos) <= srcConst.OUTER_DEFENSE_GUARD_RADIUS) hot[l.id] = true;
            }
        });
        // **稳定序：按 lair id 排，绝不能按 ticksToSpawn。** 倒计时此消彼长，按它排会让
        // 已经站好的两只爬互换岗位（实测 60 tick 内 0485 与 1115 就互换了，各自白走 30 多格）。
        const stable = posts.slice().sort((a: any, b: any) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const hotPosts = stable.filter((l: any) => hot[l.id]);
        const mates = pro.defenseAllies(creep.room)
            .filter((c: any) => c.memory.role === "outerHarvestDefenser"
                && c.memory.defenseGroup === creep.memory.defenseGroup)
            .map((c: any) => c.name).sort();
        const slot = mates.indexOf(creep.name);

        // 人够（同组爬数 ≥ 窝数）→ **一人一窝**：槽位由「名字在同伴里的序号」定，与倒计时
        // 无关 ⇒ 确定性、不漂移、不重复。三只爬两个窝时第三人跟第一人同窝。
        if (slot >= 0 && mates.length >= stable.length) {
            delete creep.memory.patrolIdx;
            delete creep.memory.patrolArrive;
            return stable[slot % stable.length];
        }

        // 人比窝少：有 keeper 的窝优先（不清掉它，矿工就会被咬），
        // 其次提前走到本组 ticksToSpawn 最小的窝蹲守（Overmind getNextTargetLair）。
        // 因为 posts 已按 defenseGroup 拆分，不同组的守军不会扎堆同一个窝。
        if (hotPosts.length) {
            delete creep.memory.patrolIdx;
            delete creep.memory.patrolArrive;
            return hotPosts[0];
        }
        const soonest = stable
            .filter((l: any) => Number.isFinite(l.ticksToSpawn))
            .sort((a: any, b: any) => (a.ticksToSpawn - b.ticksToSpawn)
                || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
        if (soonest) {
            delete creep.memory.patrolIdx;
            delete creep.memory.patrolArrive;
            return soonest;
        }
        // 轮换索引**只能在「已经到达并待够」之后才前进**。原写法是「只要不在 range 1 就先
        // idx+1 再走向新目标」⇒ 每 tick 目标在两个窝之间翻转、净位移为 0（实测 W34N55 两只在
        // (23,31)/(22,32) 之间互换了 200+ tick，fatigue 一直 32 却没走出去）。
        let idx = creep.memory.patrolIdx || 0;
        if (idx >= stable.length) idx = 0;
        let wp: any = stable[idx];
        if (creep.pos.inRangeTo(wp.pos, 1)) {
            if (creep.memory.patrolArrive === undefined) { creep.memory.patrolArrive = Game.time; return null; }
            if (Game.time - creep.memory.patrolArrive < pro.outerDefenseDwell(stable)) return null;
            idx = (idx + 1) % stable.length;
            creep.memory.patrolIdx = idx;
            delete creep.memory.patrolArrive;
            wp = stable[idx];
        }
        return wp;
    },
    /** 这只防守爬本 tick 该守哪一组窝：优先认记下来的岗位（defenseLairIds），再做均衡与空组兜底。 */
    outerDefensePosts(creep: any) {
        const room = creep.room;
        // 走房间缓存访问器（内部优先 room.getHostileStructures），否则每只防守爬每 tick 一次
        // 裸 room.find(FIND_HOSTILE_STRUCTURES)。顺序必须与 outerDefense / hostileDefenseGroup
        // 一致：那份顺序就是 outerDefenseLairGroups 的缓存键（见 defenseLairs）。
        const lairs = pro.defenseLairs(room);
        if (!lairs.length) return [];
        const groups = pro.outerDefenseLairGroups(room, lairs);
        const keys = groups.map((g: any) => pro.defenseGroupKey(g));
        // 分组号：默认/越界/或者自己这组已经比别组挤，就重新挑人最少的那组。
        // 统计时排除自己，否则两只爬会互相把对方挤走、来回抖。
        const cnt: any[] = groups.map(() => 0);
        pro.defenseAllies(room).forEach((c: any) => {
            if (c === creep) return;
            if (c.memory.role === "outerHarvestDefenser" && c.memory.defenseGroup >= 0
                && c.memory.defenseGroup < groups.length) cnt[c.memory.defenseGroup]++;
        });
        const least = Math.min.apply(null, cnt);
        // 优先认**记下来的岗位**（出生时就写好，接替兵继承自被接替者）：目标那组窝还在就守这
        // 一组，不再「看谁少往谁那儿跑」—— 分工是记忆里的、稳定的，老兵死那一刻新人已经在
        // 原来的岗位上，不会两只爬互相对调（用户 10-04：接替的爬没有储存目标信息）。
        let g = keys.indexOf(creep.memory.defenseLairIds);
        if (g < 0) {
            // 岗位的窝没了（分组表重算过）→ 用记下来的组号兜；组号也越界 → 挑人最少的组
            g = creep.memory.defenseGroup;
            if (g === undefined || g < 0 || g >= groups.length) g = cnt.indexOf(least);
        }
        // 均衡：只要**自己这组比别组挤**就换到人最少的那组。原来有一道
        // `defenseLairIds === undefined` 的前置条件，于是出生时把**同一组**的 defenseLairIds
        // 写给了所有防守爬之后（2026-10-20 实测 W34N55：4 只爬的 defenseLairIds 完全相同，
        // 都是同一个 49 字符组键），均衡再也不执行 → 4 只全挤一组、另一组（西侧 7,17 / 7,38）
        // 整组无人，keeper 满血 5000/5000 没人打。现在无条件均衡；稳定性靠下面「排除自己」的
        // 计数保证：移动方一拍之后两组计数相等，不会再来回对调。
        if (cnt[g] > least) g = cnt.indexOf(least);
        // 覆盖兜底：**别组一个人都没有**时，才允许离开自己记下来的岗位去补位。实测 W34N55 的
        // 接替兵是在部署前出生的、按老规则落到了 g0，原 g1 那只一死 g1 就整组没人。判据刻意
        // 很窄：只补**空组**，不拣「人少的组」—— 2/1 的分工不会来回对调（两组都有人都不动），
        // 且自己那组还有别人（cnt[g] > 0）才准走，所以不会把本组走空。
        if (cnt[g] > 0) {
            const empty = cnt.indexOf(0);
            if (empty >= 0 && empty !== g) g = empty;
        }
        creep.memory.defenseGroup = g;
        creep.memory.defenseLairIds = keys[g];
        return groups[g] || [];
    },
};
