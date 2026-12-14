/**
 * Screeps 运行时提供的、但 @types/screeps 未声明的全局对象。
 *
 * 说明：tsconfig 只加载 `screeps` 类型（不含 DOM / Node），
 * 这里补上控制台、模块加载等运行时能力，避免误用浏览器或 Node API。
 */

/** Screeps 的全局对象，模块之间通过它共享状态（旧代码的主要通信方式）。 */
declare var global: any;

/** 游戏内 console。`logUnsafe` 是部分私服/工具链提供的扩展。 */
declare var console: {
    log(...args: any[]): void;
    logUnsafe?(...args: any[]): void;
};

/** Screeps 模块加载器：按模块名加载同分支的其它模块。 */
declare var require: (moduleName: string) => any;

/** 当前模块对象，Screeps 的入口模块需要导出 `loop`。 */
declare var module: { exports: any };

/** Store 构造函数（运行时可用，@types/screeps 只声明了类型别名）。 */
declare const Store: { prototype: any };

/** Screeps 运行时内置的 lodash 3.x。 */
declare var _: any;

/** 由 utils 动态生成的全局函数与常量。 */
declare var clog: (...args: any[]) => void;
declare var log: (...args: any[]) => void;
declare var randomId: () => string;

/** 账户级 CPU 解锁资源名（旧运行时可能不存在，用 typeof 守卫）。 */
declare const RESOURCE_CPU_UNLOCK: string;

/**
 * 由 prototype_room.ts 挂到 Room.prototype 上的便捷字段
 * （官方 API 没有 room.my，旧代码大量使用）。
 */
interface Room {
    /** 本 tick 待满足的强化需求（strategies/raL6、station_lab 共用）。 */
    _boost_need?: any[];
    /** carrierManager 算好、workerManagerAfterCarrier 复用的补塔任务。 */
    _fillTowerTasks?: any[];
    my: boolean;
    level?: number;
    /** 由 core/structureCache.ts 提供。 */
    mass_stores?: any[];
    getStructures(): any[];
    update(type?: string): void;
    /** @types/screeps 3.x 未收录的后期 API。 */
    factory?: StructureFactory;
    labs?: StructureLab[];
}

/**
 * WebAssembly 最小类型声明。
 *
 * tsconfig 不含 DOM lib，而 Screeps 运行时提供标准 WebAssembly。
 */
declare namespace WebAssembly {
    class Module {
        constructor(bytes: any);
    }
    class Instance {
        constructor(module: Module, imports?: any);
        readonly exports: any;
    }
}

/**
 * 各业务模块挂到 global 上的命名空间。
 *
 * 第一轮移植时先声明为 any，随着对应模块被翻译成 TypeScript，
 * 会逐步替换成真实类型（见 docs/PORTING.md 的进度表）。
 */
declare var Logger: any;
declare var Utils: any;
declare var minPlaneCnt: number;
declare var LAB_REACTIONS: { [product: string]: string[] };
declare var LAB_REACTIONS_KEYS: string[];
declare var FIGHT_BOOST_RES_MAP: { [part: string]: string };
declare var BOOST_RES_HOLD: { [res: string]: number };
declare var BOOST_RES: { [action: string]: string[] };
declare var BOOST_RES_KEYS: string[];
declare var HIGH_LEVEL_COMMODITIES: { [level: number]: { [res: string]: any } };
declare var FACTORY_RES_MAX_NEED: { [res: string]: number };
declare var BALANCE_POWER_FACTORY_LIST: { [level: number]: any[] };
declare var BALANCE_POWER_FACTORY_MAP: { [level: number]: { [res: string]: number } };
declare var BASE_DEPOSITS: string[];
declare var LEVEL0_DEPOSITS: string[];
declare var ROLE_PRIORITY: { [role: string]: number };
declare var ROLE_PRIORITY_ALLOWED: (role: string) => boolean;
declare var SPECIAL_ROOM: Set<string>;
declare var RES_PRIORITY_LIST: string[];
declare var RES_PRIORITY_MAP: { [resource: string]: number };
declare var UtilsTask: any;
declare var HelperError: any;
declare var HelperCpuUsed: any;
declare var HelperRoomResource: any;
declare var HelperVisual: any;
declare var missionFunc: { [name: string]: (data: any) => boolean };
declare var missionCallBack: { [name: string]: (data: any) => any };
declare var sendRes: (fromRoomName: string, toRoomName: string, resType: any, amount: number) => number;
declare var structuresShape: { [structure: string]: string };
declare var structuresColor: { [structure: string]: string };
declare var HelperTelemetrySegment: any;
declare var ConsoleDashboard: any;
declare var PriorityQueue: typeof import("../core/priorityQueue").PriorityQueue;
declare var NewNode: typeof import("../core/priorityQueue").NewNode;
declare var ReclaimNode: typeof import("../core/priorityQueue").ReclaimNode;
declare var UnionFind: typeof import("../core/algorithm").UnionFind;
declare var bipartiteGraphMatching: typeof import("../core/algorithm").bipartiteGraphMatching;
declare var BetterMove: any;
declare var RoomArray: any;
declare var ManagerRooms: any;
declare var ManagerCreeps: any;
declare var ManagerFlags: any;
declare var ManagerPlanner: any;
declare var ManagerAutoPlanner: any;
declare var ManagerMissions: any;
declare var ManagerCrossShard: any;
declare var StationDefense: any;
declare var StationSiege: any;
declare var StationSources: any;
declare var StationMineral: any;
declare var StationHive: any;
declare var StationCarry: any;
declare var StationUpgrade: any;
declare var StationWork: any;
declare var StationTower: any;
declare var StationLab: any;
declare var StationFactory: any;
declare var StationObserver: any;
declare var WarDamageCal: any;
declare var WarCache: any;
declare var WarTeamCore: any;
declare var WarTeamControl: any;
declare var WarTeamFlag: any;
declare var WarAttackRoom: any;
declare var WarDefenseCore: any;
declare var WarPowerCreepOperator: any;
declare var TeamRaL1: any;
declare var teamL2: any;
declare var StrategyNpcConvoy: any;
declare var StrategyLowLevel: any;
declare var StrategyHighLevel: any;
declare var StrategyMinSizeRoom: any;
declare var StrategyFactoryPowerCreep: any;
declare var StrategyResourceBalance: any;
declare var StrategyOuterHarvest: any;
declare var OuterInvaderPlan: any;
declare var OuterInvaderDefense: any;
declare var StrategyScouter: any;
declare var StrategyMarketPrice: any;
declare var StrategyMarket: any;
declare var StrategyClaim: any;
declare var StrategyTradeCrossShard: any;
declare var StrategyClaimCrossShard: any;
declare var StrategyBuildCrossShard: any;
declare var StrategyCrossShardHaul: any;
declare var StrategyCrossShardSupply: any;
declare var StrategyCleanBuild: any;
declare var StrategyBlockRoom: any;
declare var StrategyPillage: any;
declare var StrategyDeposits: any;
declare var StrategyPowerBank: any;
declare var StrategyGCLRoom: any;
declare var StrategyAtkl2: any;
declare var StrategyDefenserHighWay: any;
declare var RaLCombat: any;
declare var warMap: any;
declare var SpawnTeam: any;
declare var ManageTeam: any;
declare var WarTeamCore: any;
declare var WarTeamFlag: any;
declare var WarPowerCreepOperator: any;
declare var WarCache: any;
declare var WarDamageCal: any;
declare var RaL6Keeper: any;
declare var StrategyOuterHarvest: any;
declare var StrategyMinSizeRoom: any;
declare var StrategyBlockRoom: any;
declare var StrategyPillage: any;
declare var StrategyCleanBuild: any;
declare var StrategyDefenserHighWay: any;
declare var StrategyAtkl2: any;
declare var StrategyScouter: any;
declare var StrategyFactoryPowerCreep: any;
declare var WarDefenseCore: any;
declare var raL1Target: string | undefined;
declare var atkl2Target: string | undefined;
declare var RaL6Keeper: any;
declare var RaL1Watch: any;
declare var RaL1Siege: any;
declare var SpawnTeam: any;
declare var ManageTeam: any;
declare var CrossShardGarrison: any;
declare var MeleeDefense: any;
declare var MeleeDefenseLegacy: any;
declare var Talk: any;
declare var TalkAll: any;
declare var TalkCustom: any;
declare var isSaveCpu: boolean;
declare var taskDispatchThrottle: boolean;
declare var MIN_CPU: boolean;
declare var WHO_AM_I: string;
declare var LOCAL_SHARD_NAME: string;
declare var ALL_SHARD_NAME: string[];
declare var CORSS_SHARD_TIME_OUT: number;
declare var RUNTIME_PROFILE: { version: string; uploadedModules: number; restoredSnapshotModules: number; intentionallyExcluded: string[] };
declare var CPU_FEATURES: { [name: string]: boolean };
declare var CPU_OPT_IN_FEATURES: Set<string>;
declare var isCpuFeatureEnabled: (name: string) => boolean;
