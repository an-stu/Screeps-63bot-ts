/**
 * 有 storage 的房间的主力经济策略（原 modules/strategy_highLevel.js，global.StrategyHighLevel）。
 *
 * 成熟房（有 storage）的经济中枢：worker / carrier / upgrader 的孵化顺序与编制上限、
 * 任务派发链（hive → 塔 → 工地 → 修墙 → 升级 → 倒库）、powerSpawn 烧制闸门、
 * 低 CPU 时的经济 pass 错峰，以及「全灭房」向邻房借兵的救援。
 */

/**
 * 本房 storage 能量低于此值就别再烧 powerSpawn（50 energy 换 ops/tick）。
 *
 * 只看 storage、不看 terminal：terminal 里那部分是市场储备，不给可选消耗背书。
 * 2026-10-08 实测 W33N55 storage 为 0 仍被账号级「充裕」信号判成可烧；
 * 2026-11-07 阈值从 3 万抬到 10 万，与 StationDefense.repairWallEnergyFloor 同源，
 * 消掉「3 万~10 万」那段烧 power 开着、修墙闸却关着的自锁窗口。
 */
const POWER_SPAWN_ENERGY_FLOOR = 100000;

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

/** 特殊防守房（敌情/核弹下要更多修墙工，也跑跨 shard 绊线）。 */
const SPECIAL_DEFENSE_ROOM = "W31N51";

/** powerSpawn 试点房默认值（Memory.marketSettings.powerSpawnRoom 未设时）。 */
const DEFAULT_POWER_SPAWN_ROOM = "W32N56";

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
        const special = global.StationDefense?.repairWorkerCap?.(room) || 0;
        return Math.max(cap, special);
    },

    /** worker 孵化与派单：核弹/绊线让路 → 省能量闸门 → 编制 → 工地/修墙/升级分支。 */
    workerManager(room: any): void {
        // 核弹即将落地：孵化出的爬在落地时会被一起抹掉，暂停补员到落地后。
        if (global.StationDefense && StationDefense.nukeEvacActive && StationDefense.nukeEvacActive(room)) return;
        // 到期的东/北绊线优先占用 spawn。
        if (room.name === SPECIAL_DEFENSE_ROOM && Game.shard.name === "shard2") {
            const cfg = Memory.crossShardGarrisons && Memory.crossShardGarrisons[SPECIAL_DEFENSE_ROOM];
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

        /** 生一只中级 worker；noBoost 为真时走不强化路径（修墙等后台活）。 */
        const spawnWorker = (noBoost?: boolean): void => {
            if (holdWorkerForCarrier) return;
            if (room.creeps("worker", false).length >= pro.workerStorageCap(room)) return;
            // 体型按「本 tick 付得起」定：按满容量算的体型会被 trySpawn 静默吞掉，
            // 还会把 spawnFailure 置真挡住后面的 carrier / 外矿补员。
            const body = StationWork.getMiddleLevelWorkerBodyConfig(room);
            if (Utils.getBodyEnergyNeed(body) > pro.spawnTickBudget(room)) return;
            const partCnt = body.filter((e: any) => e == WORK).length;
            const specialBoost = global.StationDefense?.repairWorkerBoost?.(room) === true;
            // 普通房修墙不 boost（用户 11-03）；特殊房允许 build boost，但用户 2026-12-01
            // 明确先用 shard2 本地的 LH（T1），不消耗 T3 XLH2O。
            const boostLevel = noBoost ? -1 : (global.StationLab
                ? StationLab.boostAbleLevel(room, "build", partCnt, specialBoost ? 0 : 1) : -1);
            let isBoost = !noBoost && (specialBoost || room.creeps("carrier").length) && boostLevel >= 0;
            if (LOCAL_SHARD_NAME == "6g3y-station") isBoost = false
            // 全灭房：先解除本 tick 的粘滞标记（同 pass 的 keeper 大概率刚把它置真），
            // 否则这只唯一的救命 worker 会被静默吞掉。
            if (extinct) room.spawnFailure = false;
            let task: any = []
            if (isBoost) task = StationLab.generatorBoostLevelTask(room, "build", partCnt, boostLevel)
            StationHive.trySpawn(room, room.name, body, "worker", task)
        };

        /** 少爬多活模式下的高级（满 boost）worker；条件不满足就回落普通 worker。 */
        const spawnHighLevelWorker = (): void => {
            if (holdWorkerForCarrier) return;
            if (room.creeps("worker", false).length >= pro.workerStorageCap(room)) return;
            if (!global.StationLab) return spawnWorker();
            const body = StationWork.getHighLevelWorkerBodyConfig(room);
            if (Utils.getBodyEnergyNeed(body) > pro.spawnTickBudget(room)) return;
            const boostRes = { [BOOST_RES["build"][1]]: 30 * 30, [BOOST_RES["fatigue"][1]]: 10 * 30, [BOOST_RES["capacity"][1]]: 10 * 30 }
            if (body.filter((e: any) => e == WORK).length != 30 || !StationLab.boostAble(room, boostRes) || room.creeps("carrier").length == 0)
                return spawnWorker();

            const task = StationLab.generatorBoostResTask(boostRes, room)
            StationHive.trySpawn(room, room.name, body, "worker", task)
        };

        const workerCount = room.creeps("worker", false).length;
        // 建造与修墙是后台活，不该吃掉高存量房的每一个空闲 spawn；数量要有界，
        // 让关键爬和 CPU 都留得下来。
        let workerLimit = room.constructionSite.length
            // 只有真正成批的工地才值得多派建造工，小批增量规划仍归一只。
            ? Math.min(3, 1 + Math.floor((room.constructionSite.length - 1) / 5))
            : StationDefense.getRepairWorkerLimit(room);
        workerLimit = Math.min(workerLimit, pro.workerStorageCap(room));
        const EnergyOver = workerCount < workerLimit;
        const noWorker = workerCount < 1;

        if (room.creeps("worker", false).length + room.creeps("carrier", false).length == 0) { // 或者爬都死光了
            spawnWorker();
        } else if (room.constructionSite.length) { // 有工地也必生
            if (noWorker || (EnergyOver && !isSaveCpu)) // 一个都没有就生一个，能量够可以多生
                spawnWorker();
            // add by an_w
            const num = room.constructionSite.length;
            if (room.creeps("worker", false).length < 3 && num >= 3 && room.level == 8) {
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
            if (split.length >= 2) minWorkerCnt = parseInt(split[2])
        }
        if (room.creeps("worker", false).length < minWorkerCnt) {
            spawnWorker();
        }

        // 无 keeper 且 storage 告急时才让 worker 顶替挖矿填容器；storage 有能量时 worker
        // 走正常取货路径，不随便挖源、也不占容器格（避免卡死 keeper）。
        if (room.creeps("harvestEnergyKeeper").length == 0 && room.storage.store[RESOURCE_ENERGY] < 3000) {
            _.values(room.memory[StationSources.stationName]).filter((e: any) => {
                const src: any = Game.getObjectById(e.id);
                return src && src.energy;
            }).forEach((data: any) => {
                if ((data["creeps"] || []).filter((e: any) => Game.getObjectById(e)).length == 0 && room.creeps().filter((e: any) => e.memory.role == "harvestEnergyKeeper").length == 0) {
                    const source: any = Game.getObjectById(data["id"]);
                    if (!source) return;
                    const posLen = source.pos.nearPos(1).filter((e: any) => e.walkable()).length
                    const targetCnt = posLen * 1.5 - room.creeps("worker").filter((e: any) => e.headTask() && e.headTask().id == data["id"]).length;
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
        room.creeps("worker").filter((e: any) => e.isFree()).forEach((creep: any) => {
            if (creep.storeEmpty()) {
                if (creep.ticksToLive < 80 && creep.memory.needUnboost === undefined) {
                    pro.unboostWorker(room, creep)
                } else if (invaderThreat && towerFillTasks.length) {
                    creep.addTask(towerFillTasks.shift());
                    pro.attachPickupForEmptyFill(creep, StorageCarryEnergyTasks);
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
                    creep.addTask(StationUpgrade.generatorUpgradeTask(room));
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
        if (!room.storage || room.storage.store.getFreeCapacity() == 0) return;
        if (!freeCarries || !freeCarries.length) return;
        const mineral = room.memory[StationMineral.stationName];
        const mineralContainer = mineral && mineral.container;
        const mineralRes = mineral && mineral.resType;
        const carrier = freeCarries.pop();
        // 用 room.container（极致建筑缓存的类型 getter）而不是 find + filter：
        // 2026-10-19 实测 13 个房 room.container 0.05 CPU、find + filter 0.789 CPU（15 倍）。
        const containers: any = room.container
            || room.find(FIND_STRUCTURES, { filter: (e: any) => e.structureType == STRUCTURE_CONTAINER });
        for (const c of containers) {
            const dirty = _.keys(c.store).filter((r: any) => {
                if (!(c.store[r] > 0)) return false;
                // 矿物容器只豁免「自己那种矿物」，能量与其他杂物一律算脏
                //（实测 E49S31 躺过 power x100、W31N55 混过 GH x25，全都挤占采矿容量）。
                if (c.id == mineralContainer) return r != mineralRes;
                // 普通容器（源容器/升级容器）只该装能量，其余全脏。
                return r != RESOURCE_ENERGY;
            });
            if (!dirty.length) continue;
            // 逐种资源 withdraw 出来，再统一灌进 storage/terminal（fillAllMainRoomStorage）。
            carrier.addTask(dirty.map((r: any) => UtilsTask.task(c, "carryRes", "registerStationCarryDrop", { resType: r })));
            carrier.fillAllMainRoomStorage();
            return;
        }
        freeCarries.push(carrier);   // 没有脏容器 ⇒ 把 carrier 还回去
    },

    /** lab 相关杂活按优先级派给空闲空手 carrier：操作 boost → 填能 → 清残液/反应。 */
    carrierOperatorBoost(room: any): void {
        if (!global.StationLab) return;
        // boost lab 操作
        const freeCarries = room.creeps("carrier").filter((e: any) => e.isFree() && e.ticksToLive > 50 && e.store.getUsedCapacity() == 0);
        let task = StationLab.generatorOperatorBoostTask(room);
        if (task.length && freeCarries.length) freeCarries.pop().addTask(task);
        if (!freeCarries.length) return;

        // 填充 lab 能量
        task = StationLab.generatorFillEnergyTask(room)
        if (task.length && freeCarries.length) freeCarries.pop().addTask(task);
        if (!freeCarries.length) return;

        // lab 反应
        task = StationLab.generatorClearLabRes(room);
        if (task.length == 0) task = StationLab.generatorFillReactionTask(room);
        if (freeCarries.length && task.length) freeCarries.pop().addTask(task);
        if (!freeCarries.length) return;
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
    /**
     * carrier 派单主链（顺序即优先级，别随手挪）：
     * 非能量倒库 → 塔抢单（Invader）→ hive 缺口 → lab → link → powerSpawn → 塔 →
     * 升级容器 → 回库 → 源容器/terminal 超额 → 脏容器清理 → 捡任务 → 核弹/factory 填充。
     */
    carrierManager(room: any): void {
        // 先把「载着非能量货的空转搬运」放出去：必须在 hive 分支之前，
        // 因为 hive 缺能时那个分支会 return，错过就再也轮不到。
        pro.dumpNonEnergyCargo(room);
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
                if (!t || t.taskName != "fillRes") return false;
                const target: any = Game.getObjectById(t.id);
                return target && target.structureType == STRUCTURE_TOWER;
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
        if (room.creeps("harvestEnergyKeeper").length && room.link.length < 6 || room.level < 8) { // 必须要有挖矿的 和 6 个 link 才会不去搬运能量
            const availableLoads: any[] = [];
            if (room.memory[StationSources.stationName]) {
                _.values(room.memory[StationSources.stationName]).forEach((data: any) => {
                    const c: any = Game.getObjectById(data["container"]);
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
        if (global.taskDispatchThrottle === false ? freeCarries.length : (Game.time + room.hashCode()) % 9 == 0) {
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

            // 填核弹人
            let task = StationCarry.generatorFillNukerTask(room);
            if (freeCarries.length && task.length)
                freeCarries.pop().addTask(task);
            if (!freeCarries.length) return;

            // 填 factory
            task = global.StationFactory ? StationFactory.generatorFillTask(room) : [];
            if (freeCarries.length && task.length)
                freeCarries.pop().addTask(task);
            if (!freeCarries.length) return;
        }
    },
    // <<<APPEND>>>
};
