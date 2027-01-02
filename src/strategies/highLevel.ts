/**
 * 有 storage 的房间的主力经济策略（原 modules/strategy_highLevel.js，global.StrategyHighLevel）。
 *
 * 成熟房（有 storage）的经济中枢：worker / carrier / upgrader 的孵化顺序与编制上限、
 * 任务派发链（hive → 塔 → 工地 → 修墙 → 升级 → 倒库）、powerSpawn 烧制闸门、
 * 低 CPU 时的经济 pass 错峰，以及「全灭房」向邻房借兵的救援。
 */

/**
 * 非试点房烧 power 的开闸线（滞回）：比停烧线高 5 万。
 *
 * 0.78.214 实测：烧制与修墙共用同一条 10 万线时，50/tick 的连续抽水把 storage
 * 钉在 99.4~100.1k 的闪断带，修墙 trip 永远凑不齐。10 万~15 万留给修墙/经济恢复，
 * ≥15 万才轮到 ops；试点房（powerSpawnRoom）不受此线约束。
 */
const POWER_SPAWN_ENERGY_OPEN = 150000;

/**
 * 主房 carrier 接班提前量（tick）。满配 carrier 孵化时间 = body.length × 3
 * （50 部件 = 150 tick），用户 2026-11-29 定稿只留 3 tick 余量。
 */
const CARRIER_REPLACE_PRESPAWN = 3;

/**
 * 本房没有可花的能量时不生 worker（用户 10-11：没能量的主房生了也用不了）。
 *
 * worker 建造/修墙/升级/送资源每步都要耗能量，没能量时生出来只会和 spawn、keeper
 * 抢那点存货。判据：本房有 keeper 在挖（有收入）即放行，否则要求 storage 达到此阈值。
 * 可用 Memory.marketSettings.workerEnergyFloor 覆盖。死房自救那条路刻意不受影响。
 */
const WORKER_ENERGY_FLOOR = 10000;

/** powerSpawn 试点房默认值（Memory.marketSettings.powerSpawnRoom 未设时）。 */


/** 旗标名：指定本房最少 worker 数量（旗名 `repair_<x>_<n>` 的第二段）。 */
const FLAG_REPAIR = "repair";

/** 旗标名：本房暂停外矿。 */
const FLAG_STOP_REMOTE = "stopRemote";

const pro: any = {
    /** 每房待派的捡任务缓存（按房名分桶，9 tick 刷新一次，省生成开销）。 */
    pickTasksMap: {},

    /**
     * 高等级房（RCL≥6）已有 ≥2 只 carrier（含孵化中）时，hive 补给交给 carrier，
     * worker 不再跑「取能 → 填 spawn/extension」的往返（用户 2026-12-04）。
     */
    hiveFillByCarriers(room: any): boolean {
        if (!room || room.level < 6) return false;
        const cap = room.energyCapacityAvailable || 0;
        // hive 被抽到极低能量时允许 worker 一起补 hive，别把车少时的唯一运力排除掉
        if (StationHive.HiveNeedToFill(room) && cap > 0 && room.getEnergyAvailable() < cap * 0.25) return false;
        return room.creeps("carrier", false).length >= 2;
    },

    /**
     * 「本房还在长（RCL<8）却一只 upgrader 都没有」—— 单 spawn 房退化态守卫。
     *
     * 退化态下 upgrader 是本房唯一的能量出口，断了就整房经济空转
     * （2026-11-05 W26N58 RCL6 实测：容器/link 全满、地面 8,356 在涨、0 只 upgrader）。
     */
    upgraderStarved(room: any): boolean {
        if (!room || !room.my || !room.controller) return false;
        if (room.level >= 8) return false;          // RCL8 不再长，upgrader 只是维持项
        return room.creeps("upgrader", false).length === 0;
    },

    /**
     * 本 tick 还能花在孵化上的能量 —— 体型预算必须拿它算，不能按本房满容量算。
     *
     * StationHive.trySpawn 付不起就静默放弃，还会把 spawnFailure 置真吞掉本 tick 后续尝试
     * （2026-11-01 W26N58 RCL6 就因此一只 carrier 都生不出来）。取缓存与实时能量的小值，
     * 再不超本房容量。
     */
    spawnTickBudget(room: any): number {
        const cached = room.currentEnergyAvailable === undefined
            ? room.energyAvailable
            : Math.min(room.energyAvailable, room.currentEnergyAvailable);
        // 真机 Room 一定有这个方法；VM 桩里可能只给了属性。
        const cap = room.getEnergyCapacityAvailable
            ? room.getEnergyCapacityAvailable()
            : (room.energyCapacityAvailable || 0);
        return Math.max(0, Math.min(cap, cached));
    },

    /**
     * 本房经济是否全灭：worker / carrier / keeper 三类都是 0。
     *
     * 这类房「省能量」闸门的前提都不成立（没有 keeper/升级爬可抢），必须让路。
     */
    isEconomyExtinct(counts: any): boolean {
        if (!counts) return true;
        return (counts.worker || 0) + (counts.carrier || 0) + (counts.keeper || 0) === 0;
    },

    /** 本房 worker / carrier / keeper 三类在册数量（含孵化中）。 */
    roomEconomyCounts(room: any): any {
        return {
            worker: room.creeps("worker", false).length,
            carrier: room.creeps("carrier", false).length,
            keeper: room.creeps("harvestEnergyKeeper", false).length,
        };
    },

    /**
     * storage 能量阶梯限制 worker 总编制（用户 2026-11-30）：
     * 5 万→2、10 万→3、15 万→4、20 万+→5，5 万以下只 1 只（含 2 万以下硬上限）。
     * 凌驾于工地数量之上；没 storage 的早期房不设此闸。
     */
    workerStorageCap(room: any): number {
        let cap: number;
        if (!room || !room.storage) cap = Infinity;
        else {
            const energy = room.storage.store[RESOURCE_ENERGY] || 0;
            cap = energy < 50000 ? 1 : energy < 100000 ? 2
                : energy < 150000 ? 3 : energy < 200000 ? 4 : 5;
        }
        // 特殊防守房在敌情下需要更多修墙工；storage 阶梯不覆盖。
        const special = Math.max(global.StationDefense?.repairWorkerCap?.(room) || 0,
            global.StationDefense?.workerTarget?.(room) || 0);
        const maxCap = global.StationDefense?.maxWorkerCount?.(room) || 0;
        const result = Math.max(cap, special);
        return maxCap > 0 ? Math.min(result, maxCap) : result;
    },

    /** worker 孵化与派单：核弹/绊线让路 → 省能量闸门 → 编制 → 工地/修墙/升级分支。 */
    workerManager(room: any): void {
        // 核弹即将落地：孵化出的爬在落地时会被一起抹掉，暂停补员到落地后。
        if (global.StationDefense && StationDefense.nukeEvacActive && StationDefense.nukeEvacActive(room)) return;
        // 到期的绊线优先占用 spawn；修墙征召期间不再补员/派单。
        if (room._wallRecruit) return;
        if (Memory.crossShardGarrisons?.[room.name]) {
            const cfg = Memory.crossShardGarrisons[room.name];
            if (cfg && cfg.active !== false && (room.currentEnergyAvailable === undefined
                ? room.energyAvailable : room.currentEnergyAvailable) >= 50
                && global.CrossShardGarrison?.nextTripwire?.(cfg, room)) return;
        }
        // 空 hive 保护：hive 缺口大且可用能量很低时不再生 worker，把 spawn 能量留给
        // keeper 和 bootstrap carrier（E53S21 教训）。门槛按本房容量折算 —— 写死 2,500
        // 会让 cap ≤ 2,500 的 RCL5/6 房恒真、永远不生 worker。
        // 但全灭房必须让路（2026-11-26 E51S29 实测：hive 244 + storage 9,456 被两条闸锁死）。
        const extinct = pro.isEconomyExtinct(pro.roomEconomyCounts(room));
        if (!extinct) {
            if (StationHive.HiveNeedToFill(room)
                && room.energyAvailable < Math.min(2500, room.energyCapacityAvailable * 0.5)) return;
            // 本房根本没能量可花 → 不生 worker（见 WORKER_ENERGY_FLOOR 的说明）
            if (!pro.workerHasEnergyToSpend(room)) return;
        }
        // 本地 carrier 已存在但还没有满配体型时，先补满配 carrier 再考虑 worker；
        // 完全没有 carrier 的早期房仍允许 worker bootstrap，避免双零死锁。
        const localCarrierCnt = room.creeps("carrier", false).length;
        const bodyCost = (body: any): number => (body || []).reduce((sum: number, part: any) => {
            const type = (part && part.type) || part;
            return sum + (typeof BODYPART_COST != "undefined" ? (BODYPART_COST as any)[type] || 0 : 50);
        }, 0);
        const normalCarrierCost = bodyCost(StationCarry.getCarrierBodyConfig(room));
        const hasNormalCarrier = room.creeps("carrier", false).some((c: any) =>
            bodyCost(c.body) >= normalCarrierCost && normalCarrierCost > 0);
        const holdWorkerForCarrier = localCarrierCnt > 0 && !hasNormalCarrier;
        const conserve = global.StationDefense?.conserving?.(room);
        let spawnedWorkers = 0;
        const atCap = () => room.creeps("worker", false).length + spawnedWorkers >= pro.workerStorageCap(room);

        /** 生一只中级 worker；noBoost 为真时走不强化路径（修墙等后台活）。 */
        const spawnWorker = (noBoost?: boolean): void => {
            if (holdWorkerForCarrier) return;
            if (atCap()) return;
            // 体型按「本 tick 付得起」定：按满容量算的体型会被 trySpawn 静默吞掉，
            // 还会把 spawnFailure 置真挡住后面的 carrier / 外矿补员。
            const body = StationWork.getMiddleLevelWorkerBodyConfig(room);
            if (Utils.getBodyEnergyNeed(body) > pro.spawnTickBudget(room)) return;
            const partCnt = body.filter((e: any) => e === WORK).length;
            const specialBoost = global.StationDefense?.repairWorkerBoost?.(room) === true;
            // 普通房修墙不 boost（用户 11-03）；特殊房允许 build boost，但用户 2026-12-01
            // 明确先用 shard2 本地的 LH（T1），不消耗 T3 XLH2O。
            const boostLevel = noBoost ? -1 : (global.StationLab
                ? StationLab.boostAbleLevel(room, "build", partCnt, specialBoost ? 0 : 1) : -1);
            let isBoost = !noBoost && (specialBoost || room.creeps("carrier").length) && boostLevel >= 0;
            if (LOCAL_SHARD_NAME === "6g3y-station") isBoost = false
            // 全灭房：先解除本 tick 的粘滞标记（同 pass 的 keeper 大概率刚把它置真），
            // 否则这只唯一的救命 worker 会被静默吞掉。
            if (extinct) room.spawnFailure = false;
            let task: any = []
            if (isBoost) task = StationLab.generatorBoostLevelTask(room, "build", partCnt, boostLevel)
            if (StationHive.trySpawn(room, room.name, body, "worker", task)) spawnedWorkers++;
        };

        /** 少爬多活模式下的高级（满 boost）worker；条件不满足就回落普通 worker。 */
        const spawnHighLevelWorker = (): void => {
            if (holdWorkerForCarrier) return;
            if (atCap()) return;
            if (!global.StationLab) return spawnWorker();
            const body = StationWork.getHighLevelWorkerBodyConfig(room);
            if (Utils.getBodyEnergyNeed(body) > pro.spawnTickBudget(room)) return;
            const boostRes = { [BOOST_RES.build[1]]: 30 * 30, [BOOST_RES.fatigue[1]]: 10 * 30, [BOOST_RES.capacity[1]]: 10 * 30 }
            if (body.filter((e: any) => e === WORK).length !== 30 || !StationLab.boostAble(room, boostRes) || room.creeps("carrier").length === 0)
                return spawnWorker();

            const task = StationLab.generatorBoostResTask(boostRes, room)
            if (StationHive.trySpawn(room, room.name, body, "worker", task)) spawnedWorkers++;
        };

        const workerCount = room.creeps("worker", false).length;
        // 建造与修墙是后台活，不该吃掉高存量房的每一个空闲 spawn；数量要有界，
        // 让关键爬和 CPU 都留得下来。
        const building = conserve ? StationWork.constructionNeedBuild(room) : room.constructionSite.length;
        if (conserve && !extinct && !building && !room._siege && !StationDefense.needBuildWallWorkerFree(room)
            && !global.StrategyBuildCrossShard?.reserveDue?.(room)) return;
        let workerLimit = building
            // 只有真正成批的工地才值得多派建造工，小批增量规划仍归一只。
            ? Math.min(3, 1 + Math.floor((room.constructionSite.length - 1) / 5))
            : StationDefense.getRepairWorkerLimit(room);
        workerLimit = Math.max(workerLimit, global.StationDefense?.workerTarget?.(room) || 0);
        workerLimit = Math.min(workerLimit, pro.workerStorageCap(room));
        const EnergyOver = workerCount < workerLimit;
        const noWorker = workerCount < 1;

        if (room.creeps("worker", false).length + room.creeps("carrier", false).length === 0) { // 或者爬都死光了
            spawnWorker();
        } else if (building) { // 有工地也必生
            if (noWorker || (EnergyOver && !isSaveCpu)) // 一个都没有就生一个，能量够可以多生
                spawnWorker();
            // add by an_w
            const num = room.constructionSite.length;
            if (room.creeps("worker", false).length < 3 && num >= 3 && room.level === 8) {
                spawnWorker();
            }
        } else if (StationDefense.needBuildWall(room) && !MIN_CPU
            && (!pro.upgraderStarved(room)
                // 警戒期 upgrader 补给本来就被 civilianSpawnPaused 暂停，再要求「有 upgrader
                // 才派修墙工」就是自锁（用户 2026-12-03：特殊房被打后 0 worker 修墙、塔也断粮）。
                || (StationDefense.safeZoneActive && StationDefense.safeZoneActive(room))
                // 核弹在途同理（2026-12-04 第二次自锁），修墙保命优先。
                || (StationDefense.nukeRepairActive && StationDefense.nukeRepairActive(room)))) {
            // 修墙是后台的无限下沉：RCL6 的修墙 worker（33 部件 / 2,200 能量）会把 2,300 的
            // hive 一次抽到 100 并占住 spawn 99 tick，所以 0 upgrader 时先不派它。
            const wallNoBoost = !global.StationDefense?.repairWorkerBoost?.(room);
            if (room.level < 8 && (noWorker || EnergyOver)) { // 8 前优先修墙，但受维修编制上限约束
                spawnWorker(wallNoBoost);
            } else if (((room.storage.store[RESOURCE_ENERGY] > 180000) && noWorker) || EnergyOver) {
                if (isSaveCpu) spawnHighLevelWorker();
                else spawnWorker(wallNoBoost);
            }
        }

        let minWorkerCnt = 0;
        const upgradeFlag: any = room.flags(FLAG_REPAIR).head();
        if (upgradeFlag && room.terminal && room.terminal.my) {
            const split = upgradeFlag.getNameSplit();
            if (split.length >= 2) minWorkerCnt = parseInt(split[2], 10)
        }
        if (room.creeps("worker", false).length < minWorkerCnt) {
            spawnWorker();
        }

        // 无 keeper 且 storage 告急时才让 worker 顶替挖矿填容器；storage 有能量时 worker
        // 走正常取货路径，不随便挖源、也不占容器格（避免卡死 keeper）。
        if (room.creeps("harvestEnergyKeeper").length === 0 && room.storage.store[RESOURCE_ENERGY] < 3000) {
            _.values(room.memory[StationSources.stationName]).filter((e: any) => {
                const src: any = Game.getObjectById(e.id);
                return src && src.energy;
            }).forEach((data: any) => {
                if ((data.creeps || []).filter((e: any) => Game.getObjectById(e)).length === 0 && room.creeps().filter((e: any) => e.memory.role === "harvestEnergyKeeper").length === 0) {
                    const source: any = Game.getObjectById(data.id);
                    if (!source) return;
                    const posLen = source.pos.nearPos(1).filter((e: any) => e.walkable()).length
                    const targetCnt = posLen * 1.5 - room.creeps("worker").filter((e: any) => e.headTask() && e.headTask().id === data.id).length;
                    if (Math.min(6, Math.ceil(targetCnt)) > 0) {
                        const creep: any = room.creeps("worker").filter((e: any) => e.storeEmpty() && e.isFree()).head()
                        if (creep) creep.addTask(StationSources.generatorReleaseAbleHarTask(data))
                    }
                }
            });
        }
    },
    /**
     * 给爬记下「还欠几个 boost 要卸」并派卸货任务（回收前把化合物退回 lab）。
     *
     * 首次调用写入 needUnboost（= 当前 boost 部件数），之后只在非零时继续派单。
     */
    unboostWorker(room: any, creep: any): void {
        if (!global.StationLab) return;
        if (creep.memory.needUnboost === undefined) creep.memory.needUnboost = creep.body.filter((e: any) => e.boost).length;
        if (creep.memory.needUnboost) {
            const tasks = StationLab.generatorUnboostTask(room);
            if (tasks.length) {
                creep.addTask(tasks);
            }
        }
    },

    /**
     * 本房 worker 取到能量之后还有没有下家（2026-11-03）。
     *
     * 判据与「有货」分支的四条出路逐条同源，只改一边就会变成「取货有门、卸货无门」
     * （RCL8 满 hive + 0 工地 + 修墙被能量闸挡住时，取满 1,500 的 worker 会站到老死，
     * 实测 W33N55、W34N52 各有一只连站 70+ tick）。
     */
    workerHasConsumer(room: any, creep: any): boolean {
        if (!room) return false;
        if (StationHive.HiveNeedToFill(room)) return true;      // 填 spawn/extension
        if (room.isDownGrade()) return false;                   // 不能升级，也不该再搬
        if (room.level < 8) return true;                        // 还能拿去升级
        const mainRoom = creep && creep.mainRoom ? creep.mainRoom() : room;
        if (mainRoom && StationWork.constructionNeedBuild(mainRoom)) return true;
        return !!StationDefense.needBuildWallWorkerFree(room);
    },

    /**
     * 「要么别生，生了必须全程工作」（用户 2026-11-07）—— 空闲 worker 回收判据。
     *
     * 850 tick 迟滞：既给 storage 在闸门附近震荡留回升窗口，又保证从出生就闲置的爬到
     * 回收时 ttl = 650 < 700，recycleCreep 里的 unboost 门槛必然命中（化合物不浪费）。
     * 两类豁免：repair 旗（旗子编制是用户明确要人）；无 carrier 且这是唯一 worker。
     */
    shouldRecycleIdleWorker(room: any, creep: any): boolean {
        if (!creep.memory.idleSince) return false;
        if (Game.time - creep.memory.idleSince < 850) return false;
        if (room.flags(FLAG_REPAIR).length) return false;
        if (!room.creeps("carrier").length && room.creeps("worker").length <= 1) return false;
        return true;
    },

    /** carrier 分配完之后的 worker 派单：空手找活（取能/挖源/填塔/直运/回收），有货按 hive 优先。 */
    workerManagerAfterCarrier(room: any): void {
        // worker 核心工作
        const StorageCarryEnergyTasks = StationCarry.generatorCarryStorageEnergyTask(room);
        const lowEnergyCarry = !room.creeps("carrier").length && StationSources.generatorCarryEnergyTask(room, StationHive.HiveNeedToFill(room) ? 1200 : 500)
        // 空手 worker 的两个兜底出口任务源。塔任务由同 pass 的 carrierManager 算好存在
        // room._fillTowerTasks（room 每 tick 重建，无脏缓存）；直运门槛 1200 与
        // carrierManager 的派车门槛（容量×0.75）互补，靠 room.used 每 tick 去重不撞车。
        const towerFillTasks = room._fillTowerTasks !== undefined ? room._fillTowerTasks
            : (global.StationTower ? StationTower.generatorFillEnergyTasks(room) : []);
        const invaderThreat = global.StationTower && StationTower.invaderThreat
            ? StationTower.invaderThreat(room) : false;
        const idleShuttleTasks = StationSources.generatorCarryEnergyTask(room, 1200);
        room.creeps("worker").filter((e: any) => e.memory.tasks.length <= 1).forEach((creep: any) => { // 优先 unboost 回收 t2
            if (creep.ticksToLive < 80 && creep.memory.needUnboost === undefined)
                pro.unboostWorker(room, creep)
        })
        // 用户 2026-12-04（W31N51「worker 一直 upgrade 不修墙」）：upgrade 任务会
        // 自己从 link/container 取能补给、永不弹栈 ⇒ worker 永不变 isFree，修墙轮不到。
        // 修墙缺人时把「只剩一条 upgrade 任务」的 worker 也拉回来。
        const wallRepairNeeded = StationDefense.needBuildWallWorkerFree(room);
        const recovery = StationWork.recoverySite?.(room);
        const emergencyRepair = wallRepairNeeded && !StorageCarryEnergyTasks.length && !room.memory?.deferNukeRebuild
            && !room.isDownGrade() && !invaderThreat && !towerFillTasks.length
            && !StationHive.HiveNeedToFill(room) && StationDefense.nukeRepairActive?.(room);
        let emergencySource: any;
        if (emergencyRepair) {
            const hub = room.memory?.stationCarry?.link;
            emergencySource = [hub && Game.getObjectById(hub), room.storage, room.terminal]
                .find((s: any) => s?.store?.[RESOURCE_ENERGY] >= 500 && !room.used?.[s.id]);
        }
        room.creeps("worker").filter((e: any) => e.isFree()
            || ((wallRepairNeeded || recovery) && e.memory && Array.isArray(e.memory.tasks)
                && e.memory.tasks.length === 1 && e.memory.tasks[0].taskName === "upgrade")
        ).forEach((creep: any) => {
            if (creep.storeEmpty()) {
                if (creep.ticksToLive < 80 && creep.memory.needUnboost === undefined) {
                    pro.unboostWorker(room, creep)
                } else if (invaderThreat && towerFillTasks.length) {
                    creep.addTask(towerFillTasks.shift());
                    pro.attachPickupForEmptyFill(creep, StorageCarryEnergyTasks);
                } else if (emergencySource && creep.isFree()) {
                    const cover = StationWork.generatorBuildTask(creep);
                    const target = cover?.id && StationWork.nukeCoverSite?.(room, Game.getObjectById(cover.id))
                        ? cover : StationDefense.generatorRepairTask(room, creep);
                    if (target?.id || target?.length) {
                        creep.addTask(target);
                        creep.addTask(UtilsTask.task(emergencySource, "carryRes", undefined, {
                            resType: RESOURCE_ENERGY, resCount: Math.min(500, emergencySource.store[RESOURCE_ENERGY])
                        }));
                        (room.used ||= {})[emergencySource.id] = true;
                        emergencySource = undefined;
                    }
                } else if (StorageCarryEnergyTasks.length > 0 && pro.workerHasConsumer(room, creep)) {
                    // 没有下家就别去 storage 取：取了只能站着（见 workerHasConsumer）。
                    // 修墙配对（0.78.220）：栈是 LIFO，先压修墙（栈底）再压取能（栈顶）
                    // ⇒ 取能完成当 tick 无缝接修墙，省掉等下个经济 pass 的空窗。
                    // 有工地时不许配对（0.78.221）：修墙是无底洞，压栈底会让 worker
                    // 永远走不到 loaded 分支的 build（2026-11-07 W26N58 实测：唯一 worker
                    // 抱着 rampart 连修 450+ tick，6 个工地 26.5 万进度一丝不动）。
                    const buildRoom = (creep.mainRoom ? creep.mainRoom() : room) || room;
                    const wallRepairTask = !StationWork.constructionNeedBuild(buildRoom)
                        && StationDefense.needBuildWallWorkerFree(room) && !room.isDownGrade()
                        ? StationDefense.generatorRepairTask(room, creep) : [];
                    if (wallRepairTask.length) creep.addTask(wallRepairTask);
                    creep.addTask(StorageCarryEnergyTasks)
                } else if (lowEnergyCarry && lowEnergyCarry.length) {
                    creep.addTask(lowEnergyCarry.pop())
                } else if (towerFillTasks.length && StorageCarryEnergyTasks.length) {
                    // 填塔兜底：塔 <600 有真实缺口。先压填塔、再压取能 ⇒ 先取能、到塔再
                    // fillRes（与 carrierManager 给 carrier 的配对完全一致）。
                    creep.addTask(towerFillTasks.shift());
                    creep.addTask(StorageCarryEnergyTasks);
                } else if (idleShuttleTasks.length) {
                    // 源容器直运兜底：取回后 loaded 分支四条出路都不成立时
                    // fillAllMainRoomStorage 会自动倒库。
                    creep.addTask(idleShuttleTasks.pop())
                } else {
                    // 终极兜底（用户 2026-11-07）：所有出口全关的空手 worker 空闲满 850
                    // tick 就回收（见 shouldRecycleIdleWorker 的迟滞与豁免说明）。
                    if (!creep.memory.idleSince) creep.memory.idleSince = Game.time;
                    if (pro.shouldRecycleIdleWorker(room, creep)) creep.addTask([UtilsTask.taskData("recycleCreep")]);
                }
            } else if (recovery && !room.isDownGrade() && !(invaderThreat && towerFillTasks.length)
                && (room.creeps("carrier").length || room.energyAvailable >= 250)) {
                // 只剩一条 upgrade 任务的 worker 也可能靠自补给永远不弹栈：
                // 新 storage 就位（HighLevel 模式恢复）后改派重建工地。
                if (!creep.isFree()) creep.memory.tasks.pop();
                creep.addTask(StationWork.generatorBuildTask(creep));
            } else if (creep.memory && Array.isArray(creep.memory.tasks)
                && creep.memory.tasks.length === 1 && creep.memory.tasks[0].taskName === "upgrade") {
                // upgrade-only worker（用户 2026-12-04，W31N51）：upgrade 会自补给、
                // 永不弹栈，修墙永远轮不到。Invader 威胁时塔优先；修墙缺人就清栈改派
                // 修墙；都不需要则保持原升级（不叠新任务）。
                if (invaderThreat && towerFillTasks.length) {
                    creep.addTask(towerFillTasks.shift());
                } else if (StationDefense.needBuildWallWorkerFree(room) && !room.isDownGrade()) {
                    creep.memory.tasks = [];
                    creep.addTask(StationDefense.generatorRepairTask(room, creep));
                }
            } else {
                // Invader 在场时，已载货 worker 也先补塔；平时才 hive > 工地 > 修墙 > 升级。
                if (invaderThreat && towerFillTasks.length) {
                    creep.addTask(towerFillTasks.shift());
                } else if (StationHive.HiveNeedToFill(room) && !pro.hiveFillByCarriers(room)) {
                    creep.addTask(StationHive.generatorFillHiveTask(room, creep));
                } else if (StationWork.constructionNeedBuild(creep.mainRoom()) && !room.isDownGrade()) {
                    creep.addTask(StationWork.generatorBuildTask(creep))
                } else if (StationDefense.needBuildWallWorkerFree(room) && !room.isDownGrade()) {
                    creep.addTask(StationDefense.generatorRepairTask(room, creep))
                }
                else if (!StationDefense.needBuildWallWorkerFree(room) && room.level < 8) {
                    if (creep.memory.tasks.length === 0) creep.addTask(StationUpgrade.generatorUpgradeTask(room));
                }
                // 兜底出口：RCL8 + 无工地 + 修墙被能量闸挡住 ⇒ 上面四条全不成立，载货
                // worker 会原地站到老死。倒回 storage/terminal 是唯一有意义的出口；
                // 取货侧已被 workerHasConsumer 挡住，所以不会「取—倒」来回打乒乓。
                if (creep.isFree() && !creep.storeEmpty()) creep.fillAllMainRoomStorage();
            }
            if (!creep.isFree()) delete creep.memory.idleSince; // 拿到活就清空闲计时
        })
    },

    /**
     * 容器清理：非矿物容器只该装能量，矿物容器只该装「自己的矿」，其余搬回 storage。
     *
     * 用户 2026-10-16 要求清理混进来的 boost 化合物 / biomass / power；矿物容器里的
     * 能量同样算脏（2026-11-07 实测 E49S31×92 / W26N58×106 能量占着采集容量）。
     * 一轮只派一只 carrier 清一个容器，没脏容器就把它还回空闲池（收尾活不抢运力）。
     */
    cleanDirtyContainers(room: any, freeCarries: any): void {
        if (!room.storage || room.storage.store.getFreeCapacity() === 0) return;
        if (!freeCarries || !freeCarries.length) return;
        const mineral = room.memory[StationMineral.stationName];
        const mineralContainer = mineral && mineral.container;
        const mineralRes = mineral && mineral.resType;
        const carrier = freeCarries.pop();
        // 用 room.container（极致建筑缓存的类型 getter）而不是 find + filter：
        // 2026-10-19 实测 13 个房 room.container 0.05 CPU、find + filter 0.789 CPU（15 倍）。
        const containers: any = room.container
            || room.find(FIND_STRUCTURES, { filter: (e: any) => e.structureType === STRUCTURE_CONTAINER });
        for (const c of containers) {
            const dirty = _.keys(c.store).filter((r: any) => {
                if (!(c.store[r] > 0)) return false;
                // 矿物容器只豁免「自己那种矿物」，能量与其他杂物一律算脏
                // （实测 E49S31 躺过 power x100、W31N55 混过 GH x25，全都挤占采矿容量）。
                if (c.id === mineralContainer) return r !== mineralRes;
                // 普通容器（源容器/升级容器）只该装能量，其余全脏。
                return r !== RESOURCE_ENERGY;
            });
            if (!dirty.length) continue;
            // 逐种资源 withdraw 出来，再统一灌进 storage/terminal（fillAllMainRoomStorage）。
            carrier.addTask(dirty.map((r: any) => UtilsTask.task(c, "carryRes", "registerStationCarryDrop", { resType: r })));
            carrier.fillAllMainRoomStorage();
            return;
        }
        freeCarries.push(carrier);   // 没有脏容器 ⇒ 把 carrier 还回去
    },

    /**
     * 有防守爬在等最后几份强化剂，而 hive 把空闲 carrier 全占了、staged 矿物
     * 能量不足 20（一份都贴不上）时，抢在 hive 队列前派一趟小批量补能。
     * 不挤占填塔任务，也不动已派出的矿物运送。
     */
    refuelWaitingBoost(room: any, freeCarries: any): void {
        if (!room._boost_waiting?.size || !global.StationLab) return;
        const carriers: any[] = room.creeps("carrier");
        for (const compound of room._boost_waiting) {
            const lab: any = StationLab.getBoostLab(room, compound);
            if (!lab || lab.store[RESOURCE_ENERGY] >= 20 || !(lab.store[compound] >= 30)
                || room.used?.[lab.id]) continue;
            if (carriers.some((c: any) => c.memory.tasks?.some((t: any) => t.taskName === "fillRes"
                && t.id === lab.id && t.resType === RESOURCE_ENERGY))) continue;
            const loaded = carriers.find((c: any) => c.store[RESOURCE_ENERGY] >= 20
                && !c.storeContainsEnergyOtherResType()
                && (c.isFree() || c.memory.tasks.every((t: any) => t.taskName === "fillHive"
                    || (t.taskName === "fillRes" && t.resType === RESOURCE_ENERGY
                        && (Game.getObjectById(t.id) as any)?.structureType === STRUCTURE_EXTENSION))));
            const dry = !room.storage?.store?.[RESOURCE_ENERGY] && !room.terminal?.store?.[RESOURCE_ENERGY];
            const donor = !loaded && dry && !room._siege && room.lab?.find((l: any) => l !== lab
                && !room.used?.[l.id] && l.store[RESOURCE_ENERGY] >= 1000
                && !Object.values(room.memory?.stationLab?.boostLabMap || {}).some((ids: any) => ids.includes(l.id)));
            if (!loaded && dry && !donor) continue;
            const carrier = loaded || freeCarries.pop();
            if (!carrier) return;
            const available = loaded ? loaded.store[RESOURCE_ENERGY] : carrier.store.getFreeCapacity();
            const amount = Math.min(available, donor ? donor.store[RESOURCE_ENERGY] : available, Math.floor(lab.store[compound] / 30) * 20);
            carrier.addTask(UtilsTask.task(lab, "fillRes", undefined, {
                resType: RESOURCE_ENERGY, resCount: amount, fromStorage: !loaded && !donor,
            }));
            if (donor) {
                carrier.addTask(UtilsTask.task(donor, "carryRes", undefined, { resType: RESOURCE_ENERGY, resCount: amount }));
                (room.used ||= {})[donor.id] = true;
            }
            (room.used ||= {})[lab.id] = true;
            return;
        }
    },

    /** 给空闲空手 carrier 派 lab boost 操作任务（每房每 tick 最多一只）。 */
    dispatchBoostCarrier(room: any, freeCarries: any): void {
        if (!global.StationLab || room.carryLabs || !room._boost_need?.length) return;
        for (let i = freeCarries.length - 1; i >= 0; i--) {
            const carrier = freeCarries[i];
            if (!(carrier.ticksToLive > 50)) continue;
            const tasks = StationLab.generatorOperatorBoostTask(room, carrier.store.getFreeCapacity());
            if (tasks.length) {
                carrier.addTask(tasks);
                freeCarries.splice(i, 1);
                room.carryLabs = true;
            }
            return;
        }
    },

    /**
     * 有防守爬在等强化时优先借一只空 carrier 送 boost 料（即使 hive 缺能）：
     * carrierManager 的 hive 分支只在空闲车 >1 时才派 boost，E58S26 这种 3 车/持续孵化
     * 的房会让 80t 强化窗被 hive 吃满，强化没贴上就触发防守爬回收/不出门。
     */
    reserveBoostCarrier(room: any): boolean {
        if (!global.StationLab || room.carryLabs || !room._boost_need?.length || !room._boost_waiting?.size) return false;
        const carriers = room.creeps("carrier", false)
            .filter((c: any) => c && !c.spawning && c.ticksToLive > 50
                && typeof c.storeEmpty === "function" && c.storeEmpty());
        const pick = carriers.find((c: any) => typeof c.isFree === "function" && c.isFree()) || carriers[0];
        if (!pick) return false;
        const tasks = StationLab.generatorOperatorBoostTask(room, pick.store.getFreeCapacity());
        if (!tasks.length) return false;
        pick.addTask(tasks);
        room.carryLabs = true;
        return true;
    },

    /** lab 相关杂活按优先级派给空闲空手 carrier：操作 boost → 填能 → 清残液/反应。 */
    carrierOperatorBoost(room: any): void {
        if (!global.StationLab) return;
        // boost lab 操作
        const freeCarries = room.creeps("carrier").filter((e: any) => e.isFree() && e.ticksToLive > 50 && e.store.getUsedCapacity() === 0);
        pro.dispatchBoostCarrier(room, freeCarries);
        if (!freeCarries.length) return;
        const carryCapacity = (carrier: any): number => carrier && carrier.store
            && typeof carrier.store.getFreeCapacity === "function"
            ? carrier.store.getFreeCapacity() : Infinity;

        // 填充正在等待 boost 的 lab 能量
        let task = StationLab.generatorFillEnergyTask(room)
        if (task.length && freeCarries.length) freeCarries.pop().addTask(task);
        if (!freeCarries.length) return;

        // lab 反应：清掉错误残留后持续给 center labs 补料（fill 与 reacting 都补）
        task = StationLab.generatorClearLabRes(room);
        if (task.length === 0) {
            task = StationLab.generatorFillReactionTask(room,
                carryCapacity(freeCarries[freeCarries.length - 1]));
        }
        if (freeCarries.length && task.length) freeCarries.pop().addTask(task);
        if (!freeCarries.length) return;

        // 空闲 lab 也预充能量：boost 请求到达时可以立刻施放
        task = typeof StationLab.generatorFillLabEnergyTask === "function"
            ? StationLab.generatorFillLabEnergyTask(room,
                carryCapacity(freeCarries[freeCarries.length - 1]))
            : [];
        if (freeCarries.length && task.length) freeCarries.pop().addTask(task);
    },

    /**
     * 带非能量货物（矿物/化合物/复合货）的空闲 carrier 无条件倒回 storage。
     *
     * 2026-11-01 E48S41 实测：唯一的「倒进 storage」出口挂在 hive 吃饱这个前提上，
     * hive 长期缺能期间抱 O 的 carrier 两条路都进不去（抱 1650 O 站了 200+ tick，
     * 逼得 keeper 满仓往地上倒）。它本来就载不了能量，倒货不抢填 hive 的运力。
     */
    dumpNonEnergyCargo(room: any): void {
        room.creeps("carrier")
            .filter((e: any) => e.isFree() && !e.storeEmpty() && e.storeContainsEnergyOtherResType())
            .forEach((e: any) => e.fillAllMainRoomStorage());
    },

    /**
     * 给「空手车 + 光秃秃的 fillRes 任务」补一个取能任务（addTask 是栈，后加先执行）。
     *
     * Creep.prototype.fillRes 开头判 store 为空就 popTask，空手车拿到不带取能的 fillRes
     * 下一 tick 会把任务原地丢掉。2026-11-24 shard2 E56S29 实测：26 tick 内 9 次派发
     * 9/9 全部被丢弃；storage 干的房连 :723 那条重定向自救都没有。
     * @param creep 已拿到 fillRes 的空手 carrier
     * @param storageCarryTasks 有现成 storage→hive 链就用它，没有则退回自取
     */
    attachPickupForEmptyFill(creep: any, storageCarryTasks: any): void {
        if (!creep.storeEmpty()) return;
        if (storageCarryTasks && storageCarryTasks.length) creep.addTask(storageCarryTasks);
        else creep.addTask(UtilsTask.task(creep, "carryEnergyAuto"));
    },
    // 仅在源容器即将溢出时分出一只备用车。
    relieveSourceOverflow(room: any, pool: any): void {
        if (Game.shard?.name !== "shard3" || room.level !== 8 || room.link.length < 6
            || room._siege || !pool.length || room.storage.store.getFreeCapacity() < 5000) return;
        const carriers = room.creeps("carrier");
        if (carriers.filter((c: any) => c.ticksToLive > 80).length < 2 ||
            carriers.some((c: any) => c.memory.tasks?.some((t: any) => t.sourceOverflow))) return;
        const carrier = pool.find((c: any) => c.ticksToLive > 120 && c.store.getCapacity(RESOURCE_ENERGY) > 0);
        if (!carrier) return;
        let best: any;
        for (const data of Object.values(room.memory[StationSources.stationName] || {}) as any[]) {
            const container = data?.container && Game.getObjectById(data.container);
            if (!container || room.used?.[container.id] || container.store[RESOURCE_ENERGY] < 1950
                || container.store[RESOURCE_ENERGY] <= carrier.store.getCapacity(RESOURCE_ENERGY)) continue;
            if (!best || container.store[RESOURCE_ENERGY] > best.store[RESOURCE_ENERGY]) best = container;
        }
        if (!best) return;
        carrier.addTask([
            UtilsTask.task(room.storage, "fillRes", undefined, { resType: RESOURCE_ENERGY, sourceOverflow: true }),
            UtilsTask.task(carrier, "carryEnergyAuto", undefined, { sourceId: best.id, sourceType: "container" })
        ]);
    },
    /**
     * carrier 派单主链（顺序即优先级，别随手挪）：
     * 非能量倒库 → 塔抢单（Invader）→ hive 缺口 → lab → link → powerSpawn → 塔 →
     * 升级容器 → 回库 → 源容器/terminal 超额 → 脏容器清理 → 捡任务 → 核弹/factory 填充。
     */
    carrierManager(room: any): void {
        // 先把「载着非能量货的空转搬运」放出去：必须在 hive 分支之前，
        // 因为 hive 缺能时那个分支会 return，错过就再也轮不到。
        pro.dumpNonEnergyCargo(room);
        // 强化等待中的防守/战斗爬优先拿一只空车送料，避免 hive 缺能时强化任务 80t 超时回收。
        pro.reserveBoostCarrier(room);
        // 最高优先级：hive（spawn/extension）缺能时先扣住空闲 carrier 填 hive；
        // 但塔防/维修不能停，缺口期间也预留一只填塔（E53S21 教训）。
        let freeCarries = room.creeps("carrier").filter((e: any) => e.isFree() && e.storeEmpty());
        const fillTowerTasks = StationTower.generatorFillEnergyTasks(room)
        room._fillTowerTasks = fillTowerTasks; // 同 pass 的 workerManagerAfterCarrier 复用，免得算两遍
        const invaderThreat = StationTower.invaderThreat ? StationTower.invaderThreat(room) : false;
        const StorageCarryEnergyTasks = StationCarry.generatorCarryStorageEnergyTask(room);
        // 抢占已有补能/施工任务：Invader 出现后，已载能本地 carrier/worker 的栈顶立刻
        // 压入塔 fillRes（原任务留在栈底），不必等旧的一趟干完。
        if (invaderThreat && fillTowerTasks.length) {
            const hasTowerFill = (creep: any): boolean => (creep.memory.tasks || []).some((t: any) => {
                if (!t || t.taskName !== "fillRes") return false;
                const target: any = Game.getObjectById(t.id);
                return target && target.structureType === STRUCTURE_TOWER;
            });
            const loadedHelpers: any[] = room.creeps("carrier", false)
                .concat(room.creeps("worker", false))
                .filter((e: any) => e && !e.storeEmpty() && e.store[RESOURCE_ENERGY] > 0
                    && !e.storeContainsEnergyOtherResType() && !hasTowerFill(e));
            for (const creep of loadedHelpers) {
                if (!fillTowerTasks.length) break;
                creep.addTask(fillTowerTasks.shift());
            }
        }

        if ((invaderThreat || room.memory?.meleeDefense?.enabled && !room.storage?.store?.[RESOURCE_ENERGY]
            && !room.terminal?.store?.[RESOURCE_ENERGY]) && !fillTowerTasks.length && room._boost_waiting?.size)
            pro.refuelWaitingBoost(room, freeCarries);

        if (StationHive.HiveNeedToFill(room)) {
            // Invader 在场时塔先于 hive：已载货 carrier 优先补塔，塔任务清完再填 hive。
            room.creeps("carrier").filter((e: any) => e.isFree() && !e.storeEmpty() && !e.storeContainsEnergyOtherResType()).forEach((creep: any) => {
                if (invaderThreat && fillTowerTasks.length) creep.addTask(fillTowerTasks.shift());
                else creep.addTask(StationHive.generatorFillHiveTask(room, creep));
            });
            // 空手 carrier 在 Invader 威胁下也先服务塔（取能任务压在塔 fillRes 之后）。
            while (invaderThreat && fillTowerTasks.length && freeCarries.length) {
                const creep = freeCarries.pop();
                creep.addTask(fillTowerTasks.shift());
                pro.attachPickupForEmptyFill(creep, StorageCarryEnergyTasks);
            }
            // 围城期间，安全围栏外的 extension 补能不能弹栈：借一只空手 carrier 做
            // 必须的哨兵强化，同时保留它挂起的 hive 任务栈与所有填塔任务。
            if (room._siege?.safe && !fillTowerTasks.length && !room.carryLabs
                && room._boost_waiting?.size && !freeCarries.length
                && room.creeps("meleeSentry").some((c: any) => c.memory.tasks?.some((t: any) =>
                    t.taskName === "boostCreepBodyPart" && t.requireFullT3))) {
                const local = room.creeps("carrier").filter((c: any) => !c.spawning && c.ticksToLive > 50);
                const spare = local.length > 1 && local.find((c: any) => {
                    const tasks = c.memory.tasks;
                    const top = tasks?.at(-1);
                    return c.storeEmpty() && tasks[0]?.taskName === "fillHive" && top?.taskName === "fillRes"
                        && top.resType === RESOURCE_ENERGY && top.x != null && !room._siege.safe(top)
                        && tasks.every((t: any) => !t.regFun || t.regFun === "registerStationHiveCarryInRoom")
                        && !room._siege.repairs?.deliveries?.has(c);
                });
                if (spare) pro.dispatchBoostCarrier(room, [spare]);
            }
            // 补 hive 能量的同时给 boost 物流留一只空闲 carrier，但要保住 hive 与
            // 填塔预留，绝不动用本房唯一一只空闲 carrier。
            if (freeCarries.length > (fillTowerTasks.length ? 2 : 1)) pro.dispatchBoostCarrier(room, freeCarries);
            // 空手 carrier：只派够填 hive 缺口的数量；但至少留一只给塔。
            let hiveFree = room.energyCapacityAvailable - room.getEnergyAvailable();
            // 只有至少 2 只空闲 carrier 时才预留 1 只给塔；只剩 1 只时必须优先填 hive，
            // 否则空 hive + 单 carrier 会永远去填塔（E53S21）。
            const towerReserve = fillTowerTasks.length && freeCarries.length >= 2 ? 1 : 0;
            let hiveCarries = Math.max(0, freeCarries.length - towerReserve);
            while (hiveFree > 0 && hiveCarries > 0) {
                const creep = freeCarries.pop();
                creep.addTask(StationHive.generatorFillHiveTask(room, creep));
                creep.addTask(UtilsTask.task(creep, "carryEnergyAuto", undefined, { allowStorage: true }));
                hiveFree -= creep.store.getCapacity(RESOURCE_ENERGY);
                hiveCarries--;
            }
            // 塔最低保障：只派一只，避免塔全空
            if (fillTowerTasks.length && freeCarries.length) {
                const creep = freeCarries.pop();
                creep.addTask(fillTowerTasks.shift());
                pro.attachPickupForEmptyFill(creep, StorageCarryEnergyTasks);
            }
            if (StationHive.HiveNeedToFill(room)) return;
            freeCarries = room.creeps("carrier").filter((e: any) => e.isFree() && e.storeEmpty());
        }

        pro.carrierOperatorBoost(room);
        // shard2 / shard3 工厂进料/清货独立提前派车：旧位置在 carrierManager 末尾且包在
        // `if (StorageCarryEnergyTasks.length)` 内、排在核弹/捡物之后，一旦 storage 能量任务为空
        // 或前面环节把空闲车用完就直接 return。放在 hive/boost 之后、普通能量搬运之前，保证工厂 fill/clear 每趟必派车。
        if ((Game.shard.name === "shard2" || Game.shard.name === "shard3") && room.factory && room.storage && room.terminal && !room._carryFactory
            && global.StationFactory) {
            const ftasks = StationFactory.generatorFillTask(room);
            if (ftasks.length) {
                const fc = room.creeps("carrier").filter((e: any) => e.isFree() && e.storeEmpty() && e.ticksToLive > 40).head();
                if (fc) fc.addTask(ftasks);
            }
        }
        freeCarries = room.creeps("carrier").filter((e: any) => e.isFree() && e.storeEmpty());

        const carryLinkTasks = StationSources.generatorCarryEnergyFromLinkTask(room); // 优先整理中央 link 的资源，这个最快
        if (carryLinkTasks.length && freeCarries.length) freeCarries.pop().addTask(carryLinkTasks)

        const FillPowerSpawnTasks = StationCarry.generatorFillPowerSpawnTask(room); // 保证烧 power 的速度
        if (FillPowerSpawnTasks.length && freeCarries.length)
            freeCarries.pop().addTask(UtilsTask.task(room.powerSpawn, "fillPowerSpawnContinuous", "registerUsed"))

        // 优先填 tower 和 ext，填完还有能量就放回 storage。
        if (fillTowerTasks.length) {
            // 填 tower：一只 carrier 一个 tower
            while (fillTowerTasks.length && freeCarries.length) {
                const creep = freeCarries.pop();
                creep.addTask(fillTowerTasks.shift());
                pro.attachPickupForEmptyFill(creep, StorageCarryEnergyTasks);
            }
        }
        // 升级容器补给：有限缓冲先于无限下沉。位置约束两条，方向相反：
        //   · 必须在 hive（上面）与塔（上一段）之后 —— 2026-10-27 事故：插到
        //     carrierManager 最前面，把 W26N58 唯一一只车抽去填控制器容器，spawn/extension
        //     永远填不满 ⇒ keeper 付不起孵化费 ⇒ 全房停摆。
        //   · 必须在「源容器 → storage」搬运派发之前 —— 那一段会用 carryEnergyAuto 吃掉
        //     每一个空闲空手 carrier，排在它后面就等于永远轮不到（2026-11-23 W31N51 实测：
        //     升级容器恒 0、8 只 upgrader 抱 0 能量干站、控制器进度冻结 280+ tick）。
        // 不会持续占车：容器（含 room.used 预订）到 2,000 时 generatorFillEnergyTask 自己返回空。
        if (!fillTowerTasks.length) {
            const upgradeFreeCarries = room.creeps("carrier").filter((e: any) => e.isFree() && e.ticksToLive > 50);
            if (upgradeFreeCarries.length) {
                // 先取承运爬、再按它的真实容量预订（head 算量 + pop 派活会错配）
                const carrier = upgradeFreeCarries.pop();
                const upgFill = StationUpgrade.generatorFillEnergyTask(room.name, carrier.getPartCnt(CARRY) * 50);
                if (upgFill.length) {
                    carrier.addTask(upgFill);
                    // 无 storage 的房（RCL4 早期）最容易撞上「空手车丢任务」：这里必须配
                    // 取能任务。不给 storage 链 —— 那条链送到的是 hive，不是升级容器。
                    pro.attachPickupForEmptyFill(carrier, null);
                }
            }
        }
        // hive 不需要能量时，才把 carrier 的剩余能量放回 storage；否则能量优先喂 hive，
        // 避免 spawn/ext 饥饿导致无法产爬。
        if (!StationHive.HiveNeedToFill(room)) {
            room.creeps("carrier").filter((e: any) => !e.storeEmpty() && e.isFree()).forEach((creep: any) => {
                // 没有足够空手搬运时，直接用现成载荷补仍未派单的塔。
                if (fillTowerTasks.length && creep.store[RESOURCE_ENERGY] > 0) {
                    creep.addTask(fillTowerTasks.shift());
                } else {
                    creep.fillAllMainRoomStorage();
                }
            });
        }

        // container 能量：按需派发 —— 有多少个有能量的源容器 + terminal 超额，就派多少只。
        const emptyPool: any[] = room.creeps("carrier").filter((e: any) => e.isFree() && e.ticksToLive > 50 && e.storeEmpty());
        if (!fillTowerTasks.length && !invaderThreat && !room._boost_need?.length)
            pro.relieveSourceOverflow(room, emptyPool);
        if (room.creeps("harvestEnergyKeeper").length && room.link.length < 6 || room.level < 8) { // 必须要有挖矿的 和 6 个 link 才会不去搬运能量
            const availableLoads: any[] = [];
            if (room.memory[StationSources.stationName]) {
                _.values(room.memory[StationSources.stationName]).forEach((data: any) => {
                    const c: any = Game.getObjectById(data.container);
                    if (c) availableLoads.push({ amount: c.store[RESOURCE_ENERGY] || 0, partial: false });
                });
            }
            const terminal = room.terminal;
            if (terminal && terminal.store[RESOURCE_ENERGY] > 50000) {
                availableLoads.push({ amount: terminal.store[RESOURCE_ENERGY] - 50000, partial: true });
            }
            // 优先给装得下整车的最大 carrier；小车仍能吃大车挑剩的源。
            emptyPool.sort((a: any, b: any) => b.store.getCapacity(RESOURCE_ENERGY) - a.store.getCapacity(RESOURCE_ENERGY));
            for (const creep of emptyPool) {
                if (!availableLoads.length) break;
                const capacity = creep.store.getCapacity(RESOURCE_ENERGY);
                // 与 carryEnergyAuto 的源容器门槛对齐：它刻意留一整车当 keeper 缓冲，
                // 用 75% 判会派出爬立刻拒绝的任务。
                if (capacity <= 0) continue;
                const sourceIndex = availableLoads.findIndex((source: any) => source.partial ? source.amount > 0 : source.amount > capacity);
                if (sourceIndex < 0) continue;
                availableLoads.splice(sourceIndex, 1);
                creep.addTask(UtilsTask.task(creep, "carryEnergyAuto"));
            }
        }
        freeCarries = room.creeps("carrier").filter((e: any) => e.isFree() && e.ticksToLive > 50);
        // 容器清理：把混进来的非能量搬回 storage（见 cleanDirtyContainers）。
        pro.cleanDirtyContainers(room, freeCarries);

        // 捡起任务 9 tick 更新一次，比较耗时，缓存起来
        let pickTasks = pro.pickTasksMap[room.name] || []
        if (global.taskDispatchThrottle === false ? freeCarries.length : (Game.time + room.hashCode()) % 9 === 0) {
            let onlyEnergy = false
            if (room.storage.store.getFreeCapacity() < 5000 && !room.terminal) {
                onlyEnergy = true
            }
            pickTasks = StationCarry.generatorPickTask(room, onlyEnergy).concat(StationMineral.generatorCarryMineralTask(room))
        }
        if (freeCarries.length && pickTasks.length) { freeCarries.pop().addTask(pickTasks.shift()); }
        pro.pickTasksMap[room.name] = pickTasks;

        // 升级容器的补给已在塔之后、源容器搬运之前派发：这里不要再派一次，
        // 否则同一只车会被重复预订，也会掩盖那条顺序约束。

        if (StorageCarryEnergyTasks.length) {
            if (!freeCarries.length) return;

            // 填核弹（nuker）
            let task = StationCarry.generatorFillNukerTask(room);
            if (freeCarries.length && task.length)
                freeCarries.pop().addTask(task);
            if (!freeCarries.length) return;

            // 填 factory（shard2 / shard3 已在上方提前独立派发，其余分片保留原路径）
            if (Game.shard.name !== "shard2" && Game.shard.name !== "shard3") {
                task = global.StationFactory ? StationFactory.generatorFillTask(room) : [];
                if (freeCarries.length && task.length)
                    freeCarries.pop().addTask(task);
            }
            if (!freeCarries.length) return;
        }
    },
    /**
     * carrier 编制与孵化（最多 7 只）。
     *
     * 编制按 RCL 分档：RCL<8 按「矿点 + keeper」折半动态算（2~3，缺能 +1，无升级 link +1），
     * RCL8 压到 2（link 少 4 个 +1，hive 真被抽干且运力打满才临时 +2）。这是 2026-10-04
     * 实测 36 只 carrier 里 23 只无任务、每只 ~0.1 CPU/tick 之后收紧的结果。
     */
    trySpawnCarrier(room: any): void {
        if (global.StationDefense && StationDefense.nukeEvacActive && StationDefense.nukeEvacActive(room)) return;
        room.memory.carryBusy = room.memory.carryBusy || []
        if (!room.memory.carryBusy.length) room.memory.carryBusy = []
        const avgBusy = room.memory.carryBusy.sum() / room.memory.carryBusy.length
        // 主房能量循环保护：storage 有能量但 spawn/extension 严重缺电时，无条件补 carrier
        // （每 100 tick 至少补一只），否则主房永远起不来。
        const capacity = room.energyCapacityAvailable || 0;
        const available = room.getEnergyAvailable();
        const deficit = Math.max(0, capacity - available);
        const storageEnergy = room.storage ? (room.storage.store[RESOURCE_ENERGY] || 0) : 0;
        const starved = storageEnergy > deficit && storageEnergy > 50000 && deficit > capacity * 0.3;
        // 只把真有搬运能力的爬算进编制：hive 被抽干时 calcBodyPart 可能产出连 CARRY 都
        // 没有的「carrier」，实测 W33N55 三只 0 CARRY 的假 carrier 占满编制，真搬运不再
        // 补员 ⇒ hive 永远填不上、2600 能量的防守爬与 2500 的外矿搬运永远付不起。
        const carrierList: any[] = room.creeps("carrier", false)
            .filter((e: any) => !e.body || e.body.some((p: any) => p.type === CARRY));
        const carrierCnt = carrierList.length;
        const workerCnt = room.creeps("worker", false).length;
        // keeper 先跑时，昂贵体型失败会把 spawnFailure 锁住整个 tick；carrier 分支按
        // 当前真实可用能量重算，避免便宜的 bootstrap carrier 被挡住。
        const spawnCarrierNow = (body: any): void => {
            // 退化体型保护：要造的是搬运爬，body 里连一个 CARRY 都没有时造出来只会占编制。
            if (!body || !body.some((p: any) => p === CARRY)) return;
            if (Utils.getBodyEnergyNeed(body) > pro.spawnTickBudget(room)) return;
            room.spawnFailure = false;
            // 不要清 room.currentEnergyAvailable：它是本 tick 的孵化预算缓存，而
            // room.energyAvailable 在同一 tick 内不会反映刚花掉的能量（2026-11-05 W26N58
            // 实测孵完 2,200 的 worker 后读回仍是 2,300）。清成 undefined 会让下一次
            // trySpawn 用满格旧值重算体型，白占 pass 还把 spawnFailure 置真。
            StationHive.trySpawn(room, room.name, body, "carrier", []);
        };
        // 目标 carrier 数量：高等级房保留 7 只上限；低等级房按矿点 + keeper 动态计算。
        let carrierTarget = 7;
        if (room.level < 8) {
            const sourceCnt = room.source ? room.source.length : 2;
            const keeperCnt = room.creeps("harvestEnergyKeeper", false).length;
            // 动态目标：基础按「矿点 + keeper」折半（E53S21: 2+2 → 2），hive 缺口时 +1。
            // 不主动 recycle 超编 carrier，让多余的爬自然老死。
            carrierTarget = Math.max(2, Math.min(3, Math.ceil((sourceCnt + keeperCnt) / 2)));
            if (StationHive.HiveNeedToFill(room)) carrierTarget = Math.min(3, carrierTarget + 1);
            // 没有升级 link 的房（RCL4~5）编制 +1：控制器容器只能靠 carrier 一趟趟送，
            // 实测 2026-10-23 W26N58 只剩 1 只 carrier 时控制器容器恒 0、进度冻结 40+ tick。
            const upgLink: any = room.memory[StationUpgrade.stationName]
                && Game.getObjectById(room.memory[StationUpgrade.stationName][STRUCTURE_LINK]);
            if (!upgLink) carrierTarget = Math.min(4, carrierTarget + 1);
        }
        else {
            // RCL8 大多通过 link 转运（用户 2026-10-26「允许收到 2，但注意房间运营不要出问题」）。
            carrierTarget = 2;
            if (room.link.length < 4) carrierTarget += 1;
            // hive 缺能才加编，而且要真缺（缺口 > 容量 30%）并且现有搬运基本都在忙，才 +2。
            // 旧写法只看 HiveNeedToFill 就 +2，形成「加编 → 老死 → 再加编」的棘轮
            // （2026-10-26 实测 44 只搬运里 17 只空闲且空手）。
            if (StationHive.HiveNeedToFill(room)) {
                const cap = room.energyCapacityAvailable || 0;
                const hiveDeficit = Math.max(0, cap - room.getEnergyAvailable());
                const busyCnt = carrierList.filter((e: any) => !e.spawning && !e.isFree()).length;
                if (hiveDeficit > cap * 0.3 && busyCnt >= carrierCnt - 1) carrierTarget += 2;
            }
        }
        // 预算内小车体型（CARRY:MOVE=1:1，成本 100×组数）：满配 carrier 超过当前 energyAvailable 时用它取能点火。
        const smallCarrierBody = (budget: number): any[] => {
            const pairs = Math.min(20, Math.floor(budget / 100));
            if (pairs < 1) return [];
            const carries: any[] = Array.from({ length: pairs }, () => CARRY);
            return carries.concat(Array.from({ length: pairs }, () => MOVE));
        };
        const terminalEnergy = room.terminal ? (room.terminal.store[RESOURCE_ENERGY] || 0) : 0;
        const storageUsable = room.storage ? Math.max(0, (room.storage.store[RESOURCE_ENERGY] || 0) - 2000) : 0;
        const containerEnergy = (room.container || []).reduce((a: number, c: any) => a + (c.store[RESOURCE_ENERGY] || 0), 0);
        const linkEnergy = (room.link || []).reduce((a: number, l: any) => a + (l.store[RESOURCE_ENERGY] || 0), 0);
        const haulableEnergy = terminalEnergy + storageUsable + containerEnergy + linkEnergy;

        // 极端自救：只有 worker 与 carrier 同时为零才立即评估。有存量能量 → 当前预算内
        // 能孵得起的小 carrier；没有存量 → 当前预算内最大的 worker（去挖矿）。
        if (workerCnt === 0 && carrierCnt === 0
            && StationHive.HiveNeedToFill(room)
            && room.energyAvailable >= 100) {
            const budget = Math.min(pro.spawnTickBudget(room), room.energyAvailable);
            const noEnergyProducer = room.creeps("harvestEnergyKeeper", false).length === 0;
            if (haulableEnergy > 0 && budget >= 100) {
                spawnCarrierNow(smallCarrierBody(budget));
            } else if (noEnergyProducer && room.energyAvailable >= 200) {
                const workerBody = StationWork.getMiddleLevelWorkerBodyConfig(room);
                const harData = _.values(room.memory[StationSources.stationName] || {}).find((d: any) => d && d.id);
                const bootTasks = harData ? StationSources.generatorReleaseAbleHarTask(harData) : [];
                if (Utils.getBodyEnergyNeed(workerBody) <= pro.spawnTickBudget(room)) {
                    room.spawnFailure = false;
                    StationHive.trySpawn(room, room.name, workerBody, "worker", bootTasks);
                }
            }
            if (room.memory.carryBusy.length > 130) room.memory.carryBusy = room.memory.carryBusy.slice(-100)
            room.memory.carryBusy.push(0)
            return;
        }
        // 低 hive 低能量补小车：carrier 还没死绝（1~2 只且常将老死）但 energyAvailable 不够满配车预算时，
        // 按现有可用能量补能取货的小车，把 storage/terminal 的能量搬回 spawn/extension，避免全房死在 500 能量。
        const carrierBodyMinEnergyEarly = Math.min(2500, (room.energyCapacityAvailable || 0) * 0.6);
        if (StationHive.HiveNeedToFill(room) && haulableEnergy > 0
            && room.energyAvailable >= 200 && room.energyAvailable < carrierBodyMinEnergyEarly
            && carrierCnt < 2 && (global.taskDispatchThrottle === false || (Game.time + room.hashCode()) % 10 === 0)) {
            const budget = Math.min(pro.spawnTickBudget(room), room.energyAvailable);
            const body = smallCarrierBody(budget);
            if (body.length && Utils.getBodyEnergyNeed(body) <= pro.spawnTickBudget(room)) {
                spawnCarrierNow(body);
                return;
            }
        }
        // 「够满配 carrier」的门槛按本房容量折算，不能写死 2,500 —— 那是 RCL8（12,900）的
        // 量级，对 cap ≤ 2,500 的 RCL5/6 房永不可达（2026-11-01 W26N58：目标 4 只、在职 2 只，
        // 手上 49k storage + 48k terminal 却补不出第 3 只）。折算后 RCL8 仍是 2,500。
        const carrierBodyMinEnergy = Math.min(2500, (room.energyCapacityAvailable || 0) * 0.6);
        // 正常补员不再生产 750 应急小 carrier：hive 临时低能量时等满配。hive 缺口 + 能量
        // 已够满配时不看 avgBusy 门槛（空 hive 时均值常年 <0.85，单 carrier 永远等不到第二只）。
        if (carrierCnt < carrierTarget && (global.taskDispatchThrottle === false || (Game.time + room.hashCode()) % 25 === 0)
            && StationHive.HiveNeedToFill(room) && room.energyAvailable >= carrierBodyMinEnergy) {
            spawnCarrierNow(StationCarry.getCarrierBodyConfig(room));
            if (room.memory.carryBusy.length > 130) room.memory.carryBusy = room.memory.carryBusy.slice(-100)
            room.memory.carryBusy.push(0)
            return;
        }
        if (starved && carrierCnt < carrierTarget && (global.taskDispatchThrottle === false || (Game.time + room.hashCode()) % 100 === 0)) {
            spawnCarrierNow(StationCarry.getCarrierBodyConfig(room))
            if (room.memory.carryBusy.length > 130) room.memory.carryBusy = room.memory.carryBusy.slice(-100)
            room.memory.carryBusy.push(0)
            return;
        }
        // 「运力打满」这条判据在只剩 1 只时必须自动放行，否则唯一的常规补员路径永久不可达
        // （carryBusy 阈值是 0.85×在册只数，n=1 的样本只有 0/1，均值实测 0.692 < 0.85；
        //  2026-11-04 E53S21 实地：carrier 只剩 1 只，一直等 %25 相位凑上才补出第 2 只）。
        // 接班覆盖：按满配车体的孵化时间前置（body×3）+ 3 tick 余量；覆盖数排除即将老死的
        // 车（它们来不及接班），孵化中的新车算覆盖，所以每只老车在窗口内只补一只。
        const fullCarrierBody = StationCarry.getCarrierBodyConfig(room);
        const effSp = (global as any).StationSources?.effectiveSpawnTicks;
        const spawnTicksForCarrier = effSp ? effSp.call((global as any).StationSources, room, fullCarrierBody)
            : fullCarrierBody.length * 3;
        const carrierReplaceLead = spawnTicksForCarrier + CARRIER_REPLACE_PRESPAWN;
        const aliveCarrierCnt = carrierList.filter((e: any) => e.spawning || !e.ticksToLive
            || e.ticksToLive > carrierReplaceLead).length;
        const haulerSaturated = carrierCnt <= 1 || avgBusy > aliveCarrierCnt * 0.85;
        // 用覆盖数（而非含将死的 carrierCnt）对标 carrierTarget ⇒ 老车还没死接替车就开始孵；
        // 仍需 haulerSaturated（用户 2026-11-29：利用率不能丢）。
        if ((carrierCnt <= 0 && (room.storage.store[RESOURCE_ENERGY] > 3000 || room.creeps("harvestEnergyKeeper", false).length > 0)) || (
            aliveCarrierCnt < carrierTarget &&
            !(StationHive.HiveNeedToFill(room) && room.energyAvailable < carrierBodyMinEnergy) &&
            haulerSaturated)) {
            spawnCarrierNow(StationCarry.getCarrierBodyConfig(room))
        }
        if (room.memory.carryBusy.length > 130) room.memory.carryBusy = room.memory.carryBusy.slice(-100)
        room.memory.carryBusy.push(room.creeps("carrier").filter((e: any) => !e.isFree()).reduce((a: number) => a + 1, 0))
    },
    /**
     * 本房是否有「可供 worker 消耗」的能量（见 WORKER_ENERGY_FLOOR）。
     *
     * 有 keeper 在挖 = 有收入 = 花掉的会被补回来；否则要求 storage 达到阈值。
     */
    workerHasEnergyToSpend(room: any): boolean {
        if (!room) return false;
        // 有收入（本房还活着挖矿的 keeper）→ worker 干得了活，不算「用不了」
        if (room.creeps("harvestEnergyKeeper", false).length) return true;
        const floor = Number(Memory.marketSettings && Memory.marketSettings.workerEnergyFloor)
            || WORKER_ENERGY_FLOOR;
        return !!(room.storage && (room.storage.store[RESOURCE_ENERGY] || 0) >= floor);
    },

    /**
     * 本房是否「有余力做可选的能量消耗」（只看本房 storage）。
     *
     * 与 StationHive.isEnergyAbundant 是两个层次：那个是账号级（带滞回，决定整个号
     * 宽不宽裕），这个是本房级。只判账号级会漏掉「账号宽裕但本房已见底」的情况。
     */
    roomEnergyAbundant(room: any): boolean {
        if (!room || !room.storage) return false;
        // 开闸线默认 15 万 = 修墙储备 10 万 + 5 万恢复带：非试点房的烧制只在修墙预算之上
        // 的真余量里运行，否则就是 E41S23 那种「把 storage 钉在 10 万闸门正下方」的循环。
        // Memory.marketSettings.powerSpawnOpenEnergy 显式覆盖优先。
        const open = Number(Memory.marketSettings && Memory.marketSettings.powerSpawnOpenEnergy)
            || (global.StationDefense && StationDefense.repairWallEnergyFloor
                ? StationDefense.repairWallEnergyFloor + 50000 : POWER_SPAWN_ENERGY_OPEN);
        return (room.storage.store[RESOURCE_ENERGY] || 0) >= open;
    },

    /**
     * 非试点房烧 power：唯一权威开关是 Memory.marketSettings.powerSpawnOtherRooms。
     *
     * 2026-10-23 实测这个每房每 tick 都跑的旧实现完全无视开关：设 false 后 13 个 RCL8 房
     * 仍在各烧 1/tick（GPL +13/tick、能量 -650/tick，2.6 小时掉 77 万）。试点房由
     * station_carry.tryProcessPower 负责（带配速与批量滞回），这里跳过，避免一 tick 烧两遍。
     */
    processPowerSpawn(room: any): void {
        // 集中烧统一由 StationCarry.tryProcessPower 按 OP_POWER 周期任务执行；其余房只转运不做散烧。
        if (global.StationCarry && typeof global.StationCarry.tryProcessPower === "function") {
            global.StationCarry.tryProcessPower(room);
        }
    },

    /**
     * 本房在 interval 内独占的槽位（0..interval-1）。
     *
     * 用己方房间列表的序号取模，让同一 tick 跑经济 pass 的房数稳定在 房间总数/interval
     *（13/7 ≈ 2），而不是随机 hashCode 撞车后一次跑 3~4 个。拿不到列表时退回 hashCode。
     */
    economySlot(room: any, interval: any): number {
        const rooms = (global.ManagerRooms && ManagerRooms.getNormalRoom)
            ? ManagerRooms.getNormalRoom() : null;
        const idx = rooms ? rooms.indexOf(room) : -1;
        return idx >= 0 ? idx % interval : room.hashCode() % interval;
    },

    /** 经济 pass 的周期（tick）：只在 shard3 节流，bucket 中压带从 7 放宽到 14。 */
    economyInterval(): number {
        if (Game.shard?.name !== "shard3") return 1;
        // 低桶经济 pass 是最贵的可变成本：MIN_CPU 下继续压到 18/21t，
        // 14 个房从每 tick 1 个 pass 降到每 1~1.5 tick 1 个，任务本身仍每 tick 运行。
        if (MIN_CPU) return Game.cpu.bucket < 1000 ? 21 : Game.cpu.bucket < 3000 ? 18 : 14;
        if (typeof taskDispatchThrottle !== "undefined" && !taskDispatchThrottle) return 1;
        return Game.cpu.bucket < 5000 ? 14 : 7;
    },

    /**
     * 全灭房的外部救援：本房一只爬都没有、hive 又付不起最小体型（<200）时，
     * 让隔壁还活着的房孵一只小搬运爬过来，把本房 storage 的能量填进 spawn/extension。
     *
     * 2026-11-26 E51S29 实测（RCL6）：worker/carrier/keeper 全 0、hive 14/1850、
     * storage 9,456。三条自救路径同时关死，而 storage 里明明有能量却没人能搬 ⇒ 永久躺着。
     * 触发条件都取「已无路可走」的极端值，正常房一次都不会进。
     */
    trySpawnExtinctionRescue(room: any): void {
        if (!room || !room.my || !room.spawn || !room.spawn.length) return;
        if (room.energyAvailable >= 200) return;
        if (!pro.isEconomyExtinct(pro.roomEconomyCounts(room))) return;
        const stored = (room.storage ? (room.storage.store[RESOURCE_ENERGY] || 0) : 0)
            + (room.terminal ? (room.terminal.store[RESOURCE_ENERGY] || 0) : 0);
        if (stored < 2000) return;
        const donor = StationHive.getClosestSpawnRoom(room.name, 7, 4, 15,
            { requireSelfSustaining: true, excludeSelf: true });
        if (!donor || donor.name === room.name) return;
        // 只派最小搬运：够把 storage 的能量一车车送进 hive，不占出兵房太多能量。
        const body = [CARRY, CARRY, MOVE];
        if (Utils.getBodyEnergyNeed(body) > donor.energyAvailable) return;
        const tasks = room.storage
            ? [UtilsTask.task(room.storage, "carryRes", undefined, { resType: RESOURCE_ENERGY })]
            : [];
        StationHive.deferSpawn("rescue", () => {
            if (pro.spawnTickBudget(room) >= 200 || !pro.isEconomyExtinct(pro.roomEconomyCounts(room))) return;
            StationHive.trySpawn(donor, room.name, body, "carrier", tasks);
        });
    },

    /** 有 storage 房的主 pass：烧 power 与 link 每 tick 跑，其余经济动作按经济槽错峰。 */
    exec(room: any): void {
        if (!MIN_CPU) pro.processPowerSpawn(room) // 每 tick 都要处理
        // link 发送每 tick 执行（0.78.190）：原来与经济 pass 共用 %7 门槛，4 个源 link
        // 轮转一圈要 28 tick，跟不上 OPERATE_SOURCE 的 40/tick 产出 ⇒ 容器 2000 满、
        // keeper 往地上倒。transformLink 本身很便宜，link cooldown 由引擎控制节奏。
        if (!MIN_CPU && global.StationCarry) {
            HelperError.catchError(() => StationCarry.transformLink(room), room.name + ":transformLink");
        }
        // 任务分配与孵化规划容忍短延迟：把这个昂贵的经济 pass 摊到各房，能在 20 CPU 的
        // 限额下压住普通 tick，又不耽误塔防。中压带（bucket<5000）由 economyInterval
        // 加密到 14（经济 pass 是每 tick 最大的单个可变成本，1~3 CPU/房）。
        const economyInterval = pro.economyInterval();
        // 经济 pass 按房间序号错峰，而不是随机 hashCode：旧写法 13 个房的哈希会泊松聚集，
        // 某些 tick 同时跑 3~4 个房（实测窗口均值 18.5 却有 37~52% 的 tick 超限）。
        if (Game.time % economyInterval !== pro.economySlot(room, economyInterval)) return;
        if (global.ManagerAutoPlanner && isCpuFeatureEnabled("autoPlanner")) ManagerAutoPlanner.tryAutoBuildHighLevel(room);
        else if (global.ManagerAutoPlanner && room.memory.structMap?.[STRUCTURE_ROAD]
            && Game.time >= (room.memory.nextBlueprintRoadCheck || 0)) {
            // autoPlanner 整体是 opt-in（shard2 当前未开启），但内部蓝图路属于主房维护：
            // 道路衰减消失后没人补 site，E56S29 就断过。这里只补 road blueprint。
            room.memory.nextBlueprintRoadCheck = Game.time + 25 + (room.hashCode() & 7);
            ManagerAutoPlanner.tryCreateRoads(room, room.memory.structMap);
        } else if (global.ManagerAutoPlanner && room.memory.autoBuildLabs === true) ManagerAutoPlanner.tryAutoBuildPinnedLabs(room);

        // 能量生产者最优先：先补 keeper（缺矿点/死光时），否则 carrier/worker 会先把空
        // hive 的 spawn 能量吃光，keeper 永远 spawn 失败（E53S21）。
        StationSources.trySpawnHarKeeper(room);
        // 全灭房自救：放在 keeper 之后，因为 keeper 一旦付得起就该由本房自己解决。
        HelperError.catchError(() => pro.trySpawnExtinctionRescue(room), "extinctRescue:" + room.name);
        if (global.StrategyOuterHarvest && isCpuFeatureEnabled("outerHarvest")) {
            // 低频巡检外矿容器异物，派在役空 carrier 清走（1000 tick/房）。
            HelperError.catchError(() => StationSources.cleanDirtyOuterContainers(room), "outerClean:" + room.name);
        }
        // worker 优先 carrier 的事件
        pro.workerManager(room); // 包括了生爬逻辑
        pro.carrierManager(room);
        // 等搬运工搬完剩下的才让 worker 帮忙
        pro.workerManagerAfterCarrier(room);

        pro.trySpawnCarrier(room); // 一定要在 carrierManager 后面
        // 主房 worker/carrier/keeper 先占 spawn，之后才轮到外矿，避免单 spawn 房被外矿
        // 抢走补员拖垮主房经济（旧顺序外矿最先，是 E53S21 崩盘根因之一）。
        // 顺序（用户 2026-11-29）：本房 keeper/carrier → 外矿 defenser（outer pass 内的
        // defense pre-pass）→ upgrader → 本房 mineral。改这里的顺序前先跑
        // test/spawn-priority-order.test.cjs。
        // shard2 经济 pass 每 tick 跑且外矿旗/路线多，外矿 pass 按房间序号错峰到每 3 tick 一次。
        const outerDue = Game.shard?.name !== "shard2"
            || Game.time % 3 === ((pro.economySlot(room, 3) + 3) % 3);
        if (global.StrategyOuterHarvest && isCpuFeatureEnabled("outerHarvest") && !room.flags(FLAG_STOP_REMOTE).length && outerDue) {
            HelperError.catchError(() => StrategyOuterHarvest.exec(room), room.name);
        }
        // 「hive 见底就别为 upgrader 抽能量」（90fca62）—— 但门槛必须按本房容量折算。
        // 写死的 2,500 对 cap ≤ 2,500 的 RCL5/6 房恒真，于是每次 pass 都跳过 spawnUpgrader
        // （2026-11-01 W26N58 实测 RCL6 控制器进度 348,023 连续 200+ tick 不动）。
        // 改成本房容量的 20% 后 RCL8（2,580→2,500）与历轮行为一致，小房拿到真实窗口。
        const hiveStarvingEnergy = Math.min(2500, room.energyCapacityAvailable * 0.2);
        if (!(StationHive.HiveNeedToFill(room) && room.energyAvailable < hiveStarvingEnergy)) StationUpgrade.spawnUpgrader(room);
        if (room.memory[StationMineral.stationName]?.container && room.mineral?.mineralAmount > 0) {
            StationHive.deferSpawn("mineral", () => StationMineral.trySpawnHarKeeper(room));
        }
    },
};

global.StrategyHighLevel = pro;

export { pro as strategyHighLevel };
