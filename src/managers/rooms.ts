/**
 * 房间管理器（原 modules/manager_rooms.js，global.ManagerRooms）。
 *
 * 职责：房间记忆 TTL 清理、按哈希错峰刷新 station 数据、按顺序驱动各 station /
 * strategy 的 exec。刷新与移动缓存清理的周期都拉得很长，注释里保留了原因。
 */
import { SAVE_CPU_SHARD } from "../config/constants";

/** 特殊房前缀：这些房不参与常规经济调度。 */
global.SPECIAL_ROOM = new Set<string>([
    "minSizeRoom",
    "GCLRoom",
    "storageEmpty",
]);

/** 房间记忆 TTL（tick）。 */
const ROOM_MEMORY_TTL = 20000;
/** TTL 巡检间隔（tick）。 */
const ROOM_TTL_SWEEP_INTERVAL = 10;
/** station 数据刷新间隔（tick）；shard3 降频到 61。 */
const ROOM_REFRESH_INTERVAL = Game.shard?.name === SAVE_CPU_SHARD ? 61 : 31;

/**
 * 强制清空某房移动缓存的周期。
 *
 * `BetterMove.deletePathInRoom()` 会删掉这个房的 costMatrix **以及所有穿过它的
 * 缓存路径**，也就是房里的爬下一 tick 全部重新寻路 —— 一次就是十几只 × 1~2 CPU
 * 的尖峰（遥测里 unitTasks 平均 11、单 tick 最高 34.7，超限 tick 里很大一部分
 * 就是它）。而移动模块自己就有过期机制：`pathClearDelay = 3000`（3000 tick 没用
 * 到的路径自动删）+ costMatrix 定时清理，所以 301 这个周期比模块自身策略激进 10 倍。
 *
 * 拉到 1201：结构变化最多晚 1201 tick 反映到寻路成本上（走错时 move 失败会当场
 * 重新评估，不会真的卡住），尖峰频率降 4 倍。
 *
 * 0.78.157 再拉到 2401：bucket 实测两天 8046→2225，遥测 23.8% tick 超限，
 * 风暴是主要贡献者之一。仍在模块自身 3000 tick 的未用路径过期之内——热路径
 * （一直在用的）强清仍有意义，冷路径本来就会自己过期。尖峰频率再降一半。
 */
const MOVEMENT_CACHE_REFRESH_INTERVAL = 2401;

const managerRooms = {
    /** 脚本重载后优先刷新首个遇到的房间；其余仍走错峰周期。 */
    bootstrapRefreshPending: true,

    /** 按 10 tick 错峰巡检 Memory.rooms 的 TTL，清理长期无视野的过期条目。 */
    init(): void {
        Memory.rooms = Memory.rooms || {};
        // 观测覆盖下记忆房间上百个，每 tick 巡检 TTL 是纯固定开销。
        // TTL 窗口 20000 tick，错峰到每 10 tick 巡检对过期清理无影响。
        if (Game.time % ROOM_TTL_SWEEP_INTERVAL === 0) {
            for (const roomName in Memory.rooms) {
                const roomMemory = Memory.rooms[roomName];
                if (!roomMemory.ttl) roomMemory.ttl = Game.time + ROOM_MEMORY_TTL;
                if (Game.rooms[roomName]) roomMemory.ttl = Game.time + ROOM_MEMORY_TTL;
                else if (roomMemory.ttl < Game.time) delete Memory.rooms[roomName];
            }
        }
    },

    /** 刷新单个房间的全部 station 数据（结构缓存 + 各 station 的 memory）。 */
    refreshRoom(room: Room): void {
        // 旧实现用 `room.Memory`（大写 M），既没确保 room.memory 存在，
        // 又在 room 对象上留了个垃圾属性；这里保持显式创建 memory。
        if (!room.memory) room.memory = {};
        room.update();
        StationCarry.update(room);
        StationSources.update(room);
        StationUpgrade.update(room);
        StationTower.update(room);
        StationMineral.update(room);
        StationDefense.update(room);
    },

    /** 旧控制台命令/缓存代码的兼容入口，新代码用 refreshRoom。 */
    updateRoom(room: Room): void {
        return this.refreshRoom(room);
    },

    /** 非特殊房列表（SPECIAL_ROOM 前缀的旗标房被排除）。 */
    getNormalRoom(): Room[] {
        const gameAny = Game as any;
        if (!gameAny._normal_room) {
            const rooms: Room[] = gameAny._coreObjects ? gameAny._coreObjects.rooms : Object.values(Game.rooms);
            gameAny._normal_room = rooms.filter(room => room.my && !global.StrategyResourceBalance?.exitFlag?.(room) && !room.flags().some((flag: Flag) => SPECIAL_ROOM.has(flag.getPrefix())));
        }
        return gameAny._normal_room;
    },

    /** 每 tick 每房调用：按顺序驱动 station/strategy。 */
    exec(room: Room): void {
        // 每 tick 推进一次 power 烧制（用户 2026-10-21：一 tick 一次，别等 8 tick 的批量循环）。
        // shard3 低桶/MIN_CPU 时整段跳过，省掉每房每 tick 的 powerSpawn 检查。
        if (!global.StrategyResourceBalance?.exitFlag?.(room) && global.StationCarry && global.StationCarry.tryProcessPower) {
            const powerPaused = typeof isSaveCpu !== "undefined" && isSaveCpu
                && Game.shard?.name === "shard3"
                && ((typeof MIN_CPU !== "undefined" && MIN_CPU)
                    || (Game.cpu && typeof Game.cpu.bucket === "number" && Game.cpu.bucket < 6000));
            if (!powerPaused) global.StationCarry.tryProcessPower(room);
        }
        if (!MIN_CPU && global.StationObserver && isCpuFeatureEnabled("observer")) {
            StationObserver.update(room);
        }

        const roomHash = room.hashCode();
        const needsBootstrapRefresh = managerRooms.bootstrapRefreshPending;
        if ((Game.time + roomHash) % ROOM_REFRESH_INTERVAL === 0 || needsBootstrapRefresh) {
            HelperError.catchError(() => managerRooms.refreshRoom(room), room.name);
            managerRooms.bootstrapRefreshPending = false;
        }
        if ((!isSaveCpu || !needsBootstrapRefresh)
            && ((Game.time + roomHash) % MOVEMENT_CACHE_REFRESH_INTERVAL === 0 || needsBootstrapRefresh)) {
            if (global.BetterMove) BetterMove.deletePathInRoom(room.name);
        }

        if (!room.my) {
            if (global.StrategyGCLRoom && isCpuFeatureEnabled("GCLRoom") && room.flags("GCLRoom").length) {
                HelperError.catchError(() => StrategyGCLRoom.exec(room), room.name);
            }
            return;
        }

        if (room.memory?.w31LocalDefense && room.memory.w31LocalDefense.migrated !== true && global.MeleeDefenseLegacy) {
            HelperError.catchError(() => MeleeDefenseLegacy.migrate(room), room.name + ":meleeDefenseMigration");
        }
        if (global.MeleeDefense?.discover && !room.memory?.meleeDefense) {
            HelperError.catchError(() => MeleeDefense.discover(room), room.name + ":gateDiscovery");
        }
        if ((room.memory?.meleeDefense?.enabled === true || room.memory?.gateDefense) && global.MeleeDefense) {
            HelperError.catchError(() => MeleeDefense.exec(room), room.name + ":meleeDefense");
        }

        if (global.StationSiege) HelperError.catchError(() => StationSiege.prepare(room), room.name + ":siege");

        // 观察房/过道没有己方建筑，跳过这些 station pass，省掉每 tick 的
        // 敌对扫描与结构体 getter 构建（room.lab/tower 首次访问会建缓存）。
        const exit = global.StrategyResourceBalance?.exitFlag?.(room);
        if ((!exit || room._boost_need?.length) && global.StationLab && room.lab && room.lab.length) {
            HelperError.catchError(() => StationLab.exec(room), room.name);
        }
        if (!exit && global.StationFactory && room.factory) {
            HelperError.catchError(() => StationFactory.exec(room), room.name);
        }
        if (room.tower && room.tower.length) {
            HelperError.catchError(() => StationTower.exec(room), room.name);
        } else if (room.controller && room.controller.level >= 6 && room.controller.safeModeAvailable
            && !room.controller.safeModeCooldown && !room.controller.safeMode && room.spawn?.length) {
            HelperError.catchError(() => StationDefense.checkSafeMode(room), room.name);
        }

        if (exit && StrategyResourceBalance.exitRun(room, exit)) return;
        // A live Power Bank attacker is unsafe without its healer. Dispatch
        // its queue before background worker/upgrader management can consume
        // the only newly-idle Spawn this tick.
        const powerBankActive = (!MIN_CPU || Game.shard?.name === "shard3") && global.StrategyPowerBank
            && isCpuFeatureEnabled("powerBank") && ManagerFlags.hasPrefix("powerBank");
        if (powerBankActive) {
            if (!(Game as any)._powerBankCleanFlag) HelperError.catchError(() => StrategyPowerBank.cleanFlag?.(), room.name);
            if (!ManagerFlags.getFlagsByPrefixAndRoom || ManagerFlags.getFlagsByPrefixAndRoom("powerBank", room.name).length)
                HelperError.catchError(() => StrategyPowerBank.exec(room), room.name);
        }

        if (room.flags("blockRoom").length) return;
        if (global.StrategyGCLRoom && isCpuFeatureEnabled("GCLRoom") && room.flags("GCLRoom").length) {
            HelperError.catchError(() => StrategyGCLRoom.exec(room), room.name);
        } else if (room.flags("minSizeRoom").length) {
            HelperError.catchError(() => StrategyMinSizeRoom.exec(room), room.name);
        } else {
            if (global.ManagerAutoPlanner && room.memory.structMap) {
                HelperError.catchError(() => ManagerAutoPlanner.tryBuildOnRclChange(room), room.name + ":blueprintTier");
            }
            if (!room.storage || !room.storage.my || (room.level as number) < 4) {
                HelperError.catchError(() => StrategyLowLevel.exec(room), room.name);
            } else {
                HelperError.catchError(() => StrategyHighLevel.exec(room), room.name);
            }
        }

        if (global.StrategyResourceBalance) {
            HelperError.catchError(() => StrategyResourceBalance.exec(room), room.name);
        }
        if (global.StrategyPillage && isCpuFeatureEnabled("pillage") && ManagerFlags.hasPrefix("pillage")) {
            HelperError.catchError(() => StrategyPillage.exec(room), room.name);
        }
        if (!MIN_CPU && global.StationObserver && isCpuFeatureEnabled("observer") && Game.shard.name !== "shard1") {
            HelperError.catchError(() => StationObserver.obOverRooms(room), room.name);
        }
        if ((!MIN_CPU || Game.shard?.name === "shard3") && global.StrategyDeposits && isCpuFeatureEnabled("deposits") && ManagerFlags.hasPrefix("deposit")
            && (!ManagerFlags.getFlagsByPrefixAndRoom || ManagerFlags.getFlagsByPrefixAndRoom("deposit", room.name).length)) {
            HelperError.catchError(() => StrategyDeposits.exec(room), room.name);
        }
        if (global.StrategyDefenserHighWay && isCpuFeatureEnabled("combat") && room.flags("defenserHighWay").length) {
            HelperError.catchError(() => StrategyDefenserHighWay.exec(room), room.name);
        }

        if (Game.time % 30 === 0 && (room.level as number) >= 7 && room.storage && room.storage.store.getFreeCapacity() <= 0) {
            Logger.log("Rooms", room.name + " storage is full");
        }
    },
};

global.ManagerRooms = managerRooms;

export { managerRooms };
