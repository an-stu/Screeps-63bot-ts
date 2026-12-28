/**
 * 全局状态挂载（原 modules/main_mount.js）。
 *
 * 旧版本用 `require()` 的副作用按顺序加载模块，每个模块把自己挂到 global 上。
 * TypeScript 版本用 import 的副作用复刻同样的顺序；新增模块必须按依赖顺序
 * 追加到下面的 import 列表里。
 */
import { SAVE_CPU_SHARD } from "./config/constants";
import "./core/priorityQueue";
import "./core/algorithm";
import "./core/roomArray";
import "./helpers/consoleLogger";
import "./helpers/cpuUsed";
import "./helpers/roomResource";
import "./helpers/error";
import "./helpers/visual";
import "./helpers/consoleDashboard";
import "./helpers/telemetrySegment";
import "./core/utils";
import "./core/utilsTask";
import "./core/betterMove";
import "./core/structureCache";
// 原型扩展：顺序与原 main_mount.js 一致（creep → powerCreep → room → roomPosition → store → flag）。
// BetterMove 必须排在它们之前，它包装了 Creep.prototype.moveTo/move/harvest/attack。
import "./prototypes/creep";
import "./prototypes/powerCreep";
import "./prototypes/room";
import "./prototypes/roomPosition";
import "./prototypes/store";
import "./prototypes/flag";
// 管理器
import "./managers/rooms";
import "./managers/creeps";
import "./managers/flags";
import "./managers/planner";
import "./managers/autoPlanner";
import "./managers/missions";
import "./managers/crossShard";
// 战争策略（先于 station 层，与原版一致）
import "./strategies/warDamageCal";
import "./strategies/warCache";
import "./strategies/warTeamCore";
import "./strategies/warTeamControl";
import "./strategies/warTeamFlag";
import "./strategies/warAttackRoom";
import "./strategies/warDefenseCore";
import "./strategies/warPowerCreepOperator";
import "./strategies/teamL2";
// station 层
import "./stations/defense";
import "./stations/siege";
import "./stations/sources";
import "./stations/mineral";
import "./stations/hive";
import "./stations/carry";
import "./stations/upgrade";
import "./stations/work";
import "./stations/tower";
import "./stations/lab";
import "./stations/factory";
import "./stations/observer";
// 经济/外交策略（顺序照抄原 main_mount.js）
import "./strategies/npcConvoy";
import "./strategies/lowLevel";
import "./strategies/highLevel";
import "./strategies/minSizeRoom";
import "./strategies/factoryPowerCreep";
import "./strategies/resourceBalance";
import "./strategies/outerHarvest";
import "./strategies/outerInvaderPlan";
import "./strategies/outerInvaderDefense";
import "./strategies/scouter";
import "./strategies/marketPrice";
import "./strategies/market";
import "./strategies/claim";
import "./strategies/tradeCrossShard";
import "./strategies/claimCrossShard";
import "./strategies/buildCrossShard";
import "./strategies/crossShardHaul";
import "./strategies/crossShardSupply";
import "./strategies/cleanBuild";
import "./strategies/blockRoom";
import "./strategies/pillage";
import "./strategies/dismantleST";
import "./strategies/autoRaid";
import "./strategies/deposits";
import "./strategies/powerBank";
import "./strategies/gclRoom";
import "./strategies/atkL2";
import "./strategies/defenserHighWay";
import "./strategies/raLCombat";
import "./strategies/teamRaL1";
import "./strategies/raL6";
import "./strategies/raL1Siege";
import "./strategies/meleeDefense";
import "./strategies/meleeDefenseLegacy";
import "./strategies/chat";

global.isSaveCpu = Game.shard.name === SAVE_CPU_SHARD;
// 任务派发节流开关（按 shard 持久化在各自的 Memory）：
//   true  = 沿用 %3 / economyInterval / 9-tick 拾取缓存，省 CPU；
//   false = 经济 pass 与拾取刷新每 tick 跑，消除接任务前的 multi-tick 空窗。
// 仅 shard3 可开启；其他 shard 忽略旧 Memory 中的 true。
global.taskDispatchThrottle = global.isSaveCpu && Memory.taskDispatchThrottle !== false;
global.MIN_CPU = false;
global.WHO_AM_I = "an_w";

// 功能开关默认值：**全部默认打开**，需要关闭时在 Memory 里显式置 false，
// 例如 Memory.cpuFeatures.market = false（用户 2026-12-07 指示）。
global.CPU_FEATURES = {
    market: true,
    autoPlanner: true,
    visual: true,
    observer: true,
    outerHarvest: true,
    scouter: true,
    claim: true,
    cleanBuild: true,
    blockRoom: true,
    pillage: true,
    crossShard: true,
    crossShardTrade: true,
    claimCrossShard: true,
    deposits: true,
    powerBank: true,
    npcConvoy: true,
    GCLRoom: true,
    combat: true,
};

/**
 * 曾经「需要显式 opt-in 才开」的高 CPU 功能（保留名单用于说明与看板展示）。
 *
 * 用户 2026-12-07 的要求是**全部默认打开**：这里的名单不再参与判定，
 * 只是记录哪些功能历史上属于「贵且可选」。要关掉某个功能，在
 * `Memory.cpuFeatures` 里显式写 false（或把 `CPU_FEATURES` 里对应项改成 false）。
 */
global.CPU_OPT_IN_FEATURES = new Set([
    "market", "autoPlanner", "visual", "crossShard", "crossShardTrade",
    "claimCrossShard", "deposits", "powerBank", "npcConvoy", "GCLRoom", "combat",
]);

/**
 * 功能是否启用：**默认开**，只有显式 `false` 才关。
 * 判定优先级：`Memory.cpuFeatures[name] === false` > `CPU_FEATURES[name] === false` > 开。
 */
global.isCpuFeatureEnabled = (name: string): boolean => {
    if (name === "chat") return (Memory.cpuFeatures || {}).chat === true;
    if (Game.shard?.name === "shard2") return true;
    const value = (Memory.cpuFeatures || {})[name];
    return value !== false && CPU_FEATURES[name] !== false;
};

(function seedCpuFeatures(): void {
    const memory = Memory.cpuFeatures || (Memory.cpuFeatures = {});
    if (memory.chat === undefined) memory.chat = false;
    Object.keys(CPU_FEATURES).forEach((name: string) => {
        if (Game.shard?.name === "shard2") memory[name] = true;
        else if (memory[name] === undefined) memory[name] = CPU_FEATURES[name];
    });
})();

// Creep 与 spawn 命名始终依赖当前 shard 标识，即使线上跨片功能被临时关闭。
global.LOCAL_SHARD_NAME = Game.shard.name;

/**
 * 运行时自描述信息：用于线上版本核对（console / 看板 / codeHealth）。
 * uploadedModules / restoredSnapshotModules 保留原版的发布统计值，仅作展示用途。
 */
global.RUNTIME_PROFILE = {
    version: "0.78.884-ts.1",
    uploadedModules: 85,
    restoredSnapshotModules: 69,
    intentionallyExcluded: [],
};
