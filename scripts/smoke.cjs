#!/usr/bin/env node
/**
 * 打包产物冒烟测试。
 *
 * 在共享 mock 沙箱中用 CommonJS 函数壳（与游戏模块隔离方式一致）加载 dist/main.js，验证：
 *   1. 模块初始化（global 挂载）不抛错；
 *   2. 入口导出 loop、能连续执行并清理已死 creep 的记忆；
 *   3. 核心工具、原型方法、管理器与策略入口在运行时可用。
 *
 * 这不是行为等价性验证（最终要与原版对拍），只是防止移植过程中
 * 基础层被改坏。完整对拍见 docs/PORTING.md。
 */
const assert = require("node:assert/strict");
const { loadTsBundle } = require("./mock-sandbox.cjs");

const otherShard = process.argv[2] === "shard2";
const { sandbox, Game, Memory, cpuState, api } = loadTsBundle({ otherShard });

if (typeof api.loop !== "function") throw new Error("main.js 没有导出 loop");

if (otherShard) {
    const optional = [];
    Memory.cpuFeatures.visual = true;
    sandbox.ManagerAutoPlanner.updateWorkTileRoads = () => optional.push("roads");
    sandbox.HelperVisual.exec = () => optional.push("visual");
    assert.equal(api.loop(), undefined);
    assert.deepEqual(optional, ["roads", "visual"], "shard2 must not use the shard3 cold gate");
    assert.equal(Memory.codeHealth?.coldBoot, undefined);
    console.log("smoke ok: shard2 first tick uses normal cadence");
    process.exit(0);
}

let carrierTicks = 0;
Memory.creeps = { alive: { role: "carrier", tasks: [] }, gone: { tasks: [] } };
Game.creeps.alive = {
    name: "alive", memory: Memory.creeps.alive,
    execRegFun() {}, execLastTask() { carrierTicks++; },
};
function runTick(tick) {
    Game.time = tick;
    // Screeps provides a fresh Game object each tick.
    for (const key of Object.keys(Game)) if (key.startsWith("_")) delete Game[key];
    assert.equal(api.loop(), undefined);
}
for (let tick = 1; tick <= 3; tick++) runTick(tick);
assert.equal(carrierTicks, 3, "cold budget must not pause active carriers");
assert.ok(Memory.creeps.alive);
assert.ok(Memory.creeps.gone, "dead creep memory cleanup is staggered to every 5 ticks");
assert.equal(sandbox.TalkCustom, undefined, "disabled automatic chat must leave the corpus unloaded");
const firstBoot = Memory.codeHealth.coldBoot;
assert.deepEqual([firstBoot.beforeMain, firstBoot.memory, firstBoot.mount, firstBoot.firstTickCpu], [1, 2, 0, 3]);

const updateRoads = sandbox.ManagerAutoPlanner.updateWorkTileRoads;
const autoVisual = sandbox.HelperVisual.exec;
const optional = [];
sandbox.ManagerAutoPlanner.updateWorkTileRoads = () => optional.push("roads");
sandbox.HelperVisual.exec = () => optional.push("visual");
Memory.taskDispatchThrottle = false; // ordinary cadence now has both jobs due
Memory.cpuFeatures.visual = true;
for (let tick = 4; tick <= 51; tick++) {
    optional.length = 0;
    cpuState.used = tick === 18 ? 18 : 5;
    Game.cpu.bucket = 10001 - tick;
    runTick(tick);
    if (tick === 4) assert.deepEqual(optional, []);
    if (tick === 5) {
        assert.deepEqual(optional, ["visual"]);
        assert.equal(Memory.creeps.gone, undefined, "dead creep memory should be removed every 5 ticks");
    }
    if (tick === 17) assert.deepEqual(optional, ["roads"], "only one background job per cold tick");
    if (tick === 18) assert.deepEqual(optional, [], "reserve the last 2 CPU during the cold window");
    if (tick === 51) assert.deepEqual(optional, ["roads", "visual"], "normal cadence resumes");
}
const boot = Memory.codeHealth.coldBoot;
assert.deepEqual([boot.samples, boot.complete, boot.bucketDelta, boot.peakTick], [50, true, -50, 18]);
assert.equal(carrierTicks, 51);
delete Game.creeps.alive;
sandbox.ManagerAutoPlanner.updateWorkTileRoads = updateRoads;
sandbox.HelperVisual.exec = autoVisual;

const singer = new sandbox.Creep();
singer.name = "smoke-singer";
singer.say = line => { singer.spoken = line; };
singer.randomSay(0);
assert.equal(sandbox.TalkCustom, undefined, "declining to start chat must not load the corpus");
singer.randomSay(1);
assert.ok(Array.isArray(sandbox.TalkCustom) && singer.spoken, "manual chat lazily loads and plays the corpus");
sandbox.TalkCustom = [["自定义语料回归"]];
singer.name = "smoke-custom";
Game.creeps[singer.name] = singer;
sandbox.TalkAll();
assert.equal(singer.spoken, "自定义语料回归");
delete Game.creeps[singer.name];

const Utils = sandbox.global.Utils;
if (!Utils) throw new Error("global.Utils 未挂载");
if (Utils.getBodyEnergyNeed(["work", "carry", "move"]) !== 200) throw new Error("getBodyEnergyNeed 结果错误");
const encoded = Utils.encodePosArray([{ x: 10, y: 49 }, { x: 0, y: 0 }]);
const decoded = Utils.decodePosArray(encoded);
if (decoded[0].x !== 10 || decoded[0].y !== 49 || decoded[1].x !== 0 || decoded[1].y !== 0) {
    throw new Error("encode/decodePosArray 往返结果错误");
}
if (typeof sandbox.global.UtilsTask.taskData !== "function") throw new Error("global.UtilsTask 未挂载");
if (typeof sandbox.global.HelperError.catchError !== "function") throw new Error("global.HelperError 未挂载");
if (!/^0\.78\.\d{3}(-ts(\.\d+)?)?$/.test(sandbox.global.RUNTIME_PROFILE.version)) throw new Error("RUNTIME_PROFILE 版本异常: " + sandbox.global.RUNTIME_PROFILE.version);
if (typeof sandbox.global.Logger.log !== "function") throw new Error("global.Logger 未挂载");
sandbox.global.Logger.log("Core", "smoke log");
const uf = new sandbox.global.UnionFind(4);
uf.init();
uf.union(0, 3);
if (!uf.same(0, 3) || uf.same(0, 1)) throw new Error("UnionFind 行为错误");
const roomArr = new sandbox.global.RoomArray();
roomArr.init().set(1, 2, 7);
if (roomArr.get(1, 2) !== 7) throw new Error("RoomArray 行为错误");

const cpuApi = sandbox.global.HelperCpuUsed;
if (!cpuApi) throw new Error("global.HelperCpuUsed 未挂载");
const countBefore = cpuApi.size;
Game.time = 55;
cpuApi.exec();
if (cpuApi.size !== countBefore + 1) throw new Error("HelperCpuUsed.exec 采样失败");
// loop 已经跑过若干 tick，遥测里可能已有真实采样；这里只验证「再记两条会增长」。
const beforeSummary = cpuApi.longTermSummary();
Game.time = 1;
cpuApi.recordLongTerm(1.5);
Game.time = 2;
cpuApi.recordLongTerm(2.5);
const summary = cpuApi.longTermSummary();
if (!(summary.samples >= beforeSummary.samples + 2) || !Number.isFinite(summary.average)) {
    throw new Error("longTermSummary 结果错误");
}
const renewal = cpuApi.renewAccountUnlock();
if (renewal.state !== "no_stock") throw new Error("renewAccountUnlock 状态错误: " + renewal.state);

const PQ = sandbox.global.PriorityQueue;
const pq = new PQ(false);
pq.push(sandbox.global.NewNode(5));
pq.push(sandbox.global.NewNode(1));
pq.push(sandbox.global.NewNode(3));
if (pq.size() !== 3) throw new Error("PriorityQueue 容量错误");
if (pq.pop().k !== 5) throw new Error("PriorityQueue 最大优先出队错误");
if (pq.top().k !== 3) throw new Error("PriorityQueue top 错误");

// 段遥测：tick 10 时写入段 90
Game.time = 10;
Memory.codeHealth = { cpu: 1.2, averageCpu: 1.1, bucket: 9000, creeps: 10, powerCreeps: 1 };
sandbox.global.HelperTelemetrySegment.exec();
const segText = sandbox.RawMemory.segments[90];
if (typeof segText !== "string" || JSON.parse(segText).v !== 1) throw new Error("遥测段未写入");

// 资源看板：放一个带 storage 的自有房，验证总表与颜色表
Game.rooms.W1N1 = {
    name: "W1N1", my: true,
    controller: { my: true, level: 5, progress: 100, progressTotal: 1000 },
    energyAvailable: 100, energyCapacityAvailable: 300,
    find: () => [],
    flags: () => [],
    used: {},
    setFlagList: () => {},
    setCreepsList: () => {},
    storage: { store: { energy: 1000, U: 50, getFreeCapacity: () => 500, getCapacity: () => 500000, getUsedCapacity: () => 1050 } },
    terminal: undefined,
    factory: undefined,
    labs: [],
};
if (sandbox.global.RES_COLOR_MAP.energy !== "rgb(255,242,0)") throw new Error("RES_COLOR_MAP 未挂载");
const resText = sandbox.global.HelperRoomResource.showAllRes();
if (typeof resText !== "string" || !resText.startsWith("Game.cpu.used:")) throw new Error("showAllRes 返回值错误");
const roomResText = sandbox.global.HelperRoomResource.showRoomRes();
if (typeof roomResText !== "string") throw new Error("showRoomRes 返回值错误");

// 可视化：开启 visual 功能后应能建 RoomVisual 且同 tick 复用
Memory.cpuFeatures = { visual: true };
const visualApi = sandbox.global.HelperVisual;
const color = visualApi.randomColor(12345);
if (!/^#[0-9A-Z]{6}$/.test(color)) throw new Error("randomColor 结果错误: " + color);
const v1 = visualApi.getRoomVisual("W1N1");
const v2 = visualApi.getRoomVisual("W1N1");
if (v1 !== v2 || v1.name !== "W1N1") throw new Error("RoomVisual 同 tick 缓存失败");
Game.time = 11;
if (visualApi.getRoomVisual("W1N1") === v1) throw new Error("RoomVisual 跨 tick 未重建");
visualApi.showText("W1N1", "hi", { x: 10, y: 10 }, "cyan", 0.5);
visualApi.showLine({ x: 1, y: 1, roomName: "W1N1" }, { x: 2, y: 2, roomName: "W1N1" }, "red");
Game.time = 12;

// 看板：总览与单房详情都应渲染成功，dash 带 help 属性
const okOverview = sandbox.global.dash();
if (okOverview !== "dashboard rendered") throw new Error("dash() 返回错误: " + okOverview);
const okRoom = sandbox.global.dash("W1N1");
if (okRoom !== "dashboard rendered: W1N1") throw new Error("dash(room) 返回错误: " + okRoom);
if (typeof sandbox.global.dash.help !== "string") throw new Error("dash.help 缺失");
if (!sandbox.global.ConsoleDashboard) throw new Error("global.ConsoleDashboard 未挂载");

// 建筑缓存：Room.prototype 的 my/level/mass_stores/资源总量 getter
const fakeRoom = Object.create(sandbox.Room.prototype);
fakeRoom.name = "W1N1";
fakeRoom.controller = { my: true, level: 7 };
fakeRoom.storage = null;
fakeRoom.terminal = null;
fakeRoom.getStructures = () => [
    { id: "a".repeat(24), structureType: "spawn" },
    { id: "b".repeat(24), structureType: "extension" },
];
fakeRoom.lookForAtArea = () => [];
fakeRoom.find = () => [];
if (fakeRoom.my !== true) throw new Error("room.my 错误");
if (fakeRoom.level !== 7) throw new Error("room.level 错误");
if (!Array.isArray(fakeRoom.mass_stores) || fakeRoom.mass_stores.length !== 0) throw new Error("room.mass_stores 错误");
if (fakeRoom[sandbox.RESOURCE_ENERGY] !== 0) throw new Error("room[RESOURCE] 错误");
fakeRoom.update();

// Store 扩展 + terminal.send 幂等包装
const fakeStore = Object.create(sandbox.Store.prototype);
fakeStore.energy = 100; fakeStore.U = 5;
if (fakeStore.isEmpty()) throw new Error("Store.isEmpty 错误");
if (fakeStore.getAllResTypeCount() !== 105) throw new Error("Store.getAllResTypeCount 错误");
if (fakeStore.getLabReactionCnt() !== 5) throw new Error("Store.getLabReactionCnt 错误");
const terminal = new sandbox.StructureTerminal();
terminal.pos = { roomName: "W1N1" };
if (terminal.send("energy", 10, "W2N2") !== 0) throw new Error("terminal.send 首次应成功");
if (terminal.send("energy", 10, "W2N2") !== -6) throw new Error("terminal.send 二次应 ERR_TIRED");

// Flag 命名约定
const flag = new sandbox.Flag();
flag.name = "deposit_W31N55_W31N60_22_33";
if (flag.getPrefix() !== "deposit") throw new Error("flag.getPrefix 错误");
if (flag.getRoomName() !== "W31N55") throw new Error("flag.getRoomName 错误");
if (flag.hasOps("deposit") !== true) throw new Error("flag.hasOps 错误");

// Room 扩展方法
fakeRoom.memory = {};
fakeRoom.extension = [];
fakeRoom.energyAvailable = 100;
fakeRoom.energyCapacityAvailable = 300;
if (fakeRoom.creeps().length !== 0) throw new Error("room.creeps 错误");
if (fakeRoom.flags().length !== 0) throw new Error("room.flags 错误");
if (typeof fakeRoom.hashCode() !== "number") throw new Error("room.hashCode 错误");
if (fakeRoom.isDownGrade()) throw new Error("room.isDownGrade 错误");
if (!fakeRoom.randomPosition()) throw new Error("room.randomPosition 错误");
if (fakeRoom.getEnergyAvailable() !== 100) throw new Error("room.getEnergyAvailable 错误");

// RoomPosition 扩展
const RP = sandbox.RoomPosition;
if (!new RP(0, 20, "E3S3").isBorder()) throw new Error("isBorder 错误");
if (new RP(20, 20, "E3S3").isBorder()) throw new Error("isBorder 误判");
const nextPos = new RP(49, 0, "E1N1").getDirectPos(sandbox.TOP_RIGHT);
if (nextPos.roomName !== "E2N2" || nextPos.x !== 0 || nextPos.y !== 49) throw new Error("getDirectPos 跨房错误: " + JSON.stringify(nextPos));
if (new RP(1, 35, "W5N8").crossRoomGetRangeTo(new RP(48, 35, "W6N8")) !== 3) throw new Error("crossRoomGetRangeTo 错误");
if (new RP(25, 25, "W1N1").nearPos(1).length !== 8) throw new Error("nearPos 错误");
const h1 = new RP(10, 10, "E5N5").hashCode();
const h2 = new RP(10, 10, "E5N6").hashCode();
if (h1 === h2) throw new Error("RoomPosition.hashCode 房间维度未参与");
if (new RP(1, 1, "W1N1").isTerrainWall()) throw new Error("isTerrainWall 错误");

// PowerCreep 扩展
const pc = new sandbox.PowerCreep();
pc.store = {}; pc.powers = {}; pc.memory = {};
if (typeof pc.OpSource !== "function" || typeof pc.needOpStorage !== "function") throw new Error("PowerCreep 方法未挂载");
if (pc.needOpStorage(undefined) !== false) throw new Error("needOpStorage(undefined) 应为 false");
if (pc.needGenerateOps() !== false) throw new Error("needGenerateOps 无 power 时应为 false");
if (pc.storageOnCapacityCliff() !== false) throw new Error("storageOnCapacityCliff 无 power 时应为 false");

// Creep 任务栈
const creep = Object.create(sandbox.Creep.prototype);
creep.memory = { tasks: [] };
creep.store = { getFreeCapacity: () => 0, getUsedCapacity: () => 0 };
creep.body = [];
if (!creep.isFree()) throw new Error("新 creep 应为空闲");
creep.addTask({ taskName: "smokeTask", regFun: "noop" });
if (creep.lastTask().taskName !== "smokeTask") throw new Error("addTask 失败");
if (creep.isFree()) throw new Error("有任务时 isFree 应为 false");
creep.addTask([{ taskName: "b", regFun: "noop" }]);
if (creep.memory.tasks.length !== 2) throw new Error("addTask(数组) 失败");
creep.popTask();
if (creep.memory.tasks.length !== 1) throw new Error("popTask 失败");
if (creep.storeEmpty() !== true) throw new Error("storeEmpty 错误");
if (creep.getPartCnt("work") !== 0) throw new Error("getPartCnt 错误");
if (creep.possibleRangeDamage(1) !== 0) throw new Error("possibleRangeDamage 空体应为 0");
if (typeof creep.registerStationBuild !== "function") throw new Error("registerStationBuild 原型方法缺失");
creep.registerStationBuild();

// managers：init 不应抛错，并挂好全局
Memory.creeps = {}; Memory.powerCreeps = {}; Memory.flags = {}; Memory.rooms = {};
// loop 已经跑过、把当 tick 的房间快照缓存进了 Game；测试新增房间后要清缓存重算。
delete Game._coreObjects;
delete Game._normal_room;
sandbox.global.ManagerRooms.init();
sandbox.global.ManagerCreeps.init();
sandbox.global.ManagerFlags.init();
if (!sandbox.global.SPECIAL_ROOM || !sandbox.global.SPECIAL_ROOM.has("GCLRoom")) throw new Error("SPECIAL_ROOM 错误");
if (!sandbox.global.ROLE_PRIORITY_ALLOWED("carrier")) throw new Error("ROLE_PRIORITY_ALLOWED 错误");
if (sandbox.global.ROLE_PRIORITY_ALLOWED("worker")) throw new Error("ROLE_PRIORITY_ALLOWED 应冻结 worker");
if (sandbox.global.ManagerFlags.hasPrefix("x")) throw new Error("hasPrefix 空表应 false");
if (sandbox.global.ManagerRooms.getNormalRoom().length !== 1) throw new Error("getNormalRoom 错误");

// Missions：投递/执行/原型链防护
Memory.missions = {};
sandbox.global.ManagerMissions.init();
const mid = sandbox.global.ManagerMissions.getTaskId();
sandbox.global.ManagerMissions.addMission({ func: "test", data: { a: 1 } }, mid);
if (!Memory.missions[mid]) throw new Error("addMission 失败");
sandbox.global.ManagerMissions.init();
if (Memory.missions[mid]) throw new Error("test mission 应执行后删除");
if (sandbox.global.missionFunc.setMemoryWithPath({ path: "__proto__.x", data: 1 }) !== false) throw new Error("原型链写入未拦截");
if (!sandbox.global.missionFunc.setMemoryWithPath({ path: "smoke.path", data: 5 }) || Memory.smoke.path !== 5) throw new Error("setMemoryWithPath 失败");

// CrossShard：本地 shard 的请求直接进 mission 队列；Init 在无 InterShardMemory 时安全返回
sandbox.global.ManagerCrossShard.init();
sandbox.global.ManagerCrossShard.afterWork();
if (!Array.isArray(sandbox.global.ALL_SHARD_NAME) || sandbox.global.ALL_SHARD_NAME.length !== 4) throw new Error("ALL_SHARD_NAME 错误");
const csId = sandbox.global.ManagerCrossShard.addCrossShardRequest("shard3", { func: "test", data: { y: 2 } });
if (!Memory.missions[csId]) throw new Error("同 shard 请求未进 mission 队列");

// Planner：挂载与接口完整性（不做全量规划，CPU 太重）
if (typeof sandbox.global.ManagerPlanner.computeManor !== "function") throw new Error("ManagerPlanner.computeManor 缺失");
if (typeof sandbox.global.ManagerPlanner.computeBlock !== "function") throw new Error("ManagerPlanner.computeBlock 缺失");
if (sandbox.global.minPlaneCnt !== 140) throw new Error("minPlaneCnt 错误");

// AutoPlanner：接口完整性
if (typeof sandbox.global.ManagerAutoPlanner.exec !== "function") throw new Error("ManagerAutoPlanner.exec 缺失");
if (typeof sandbox.global.ManagerAutoPlanner.tryCurrentBlueprintTier !== "function") throw new Error("tryCurrentBlueprintTier 缺失");
if (typeof sandbox.global.ManagerAutoPlanner.computeRoom !== "function") throw new Error("computeRoom 缺失");

// Stations：工/塔
if (typeof sandbox.global.StationWork.buildSitePriority !== "function") throw new Error("StationWork 缺失");
if (typeof sandbox.StructureTower.prototype.getDamageTo !== "function") throw new Error("tower.getDamageTo 缺失");
if (sandbox.global.StationWork.buildSitePriority({ structureType: "spawn" }) !== 0) throw new Error("buildSitePriority 错误");
if (sandbox.global.StationWork.buildSitePriority({ structureType: "lab" }) !== 4) throw new Error("buildSitePriority lab 错误");
if (typeof sandbox.global.StationTower.invaderThreat !== "function") throw new Error("StationTower 缺失");

// Hive / Observer
if (typeof sandbox.global.StationHive.trySpawn !== "function") throw new Error("StationHive.trySpawn 缺失");
if (typeof sandbox.global.StationHive.isEnergyAbundant() !== "boolean") throw new Error("isEnergyAbundant 返回值错误");
if (typeof sandbox.global.StationObserver.obOverRooms !== "function") throw new Error("StationObserver 缺失");
if (typeof sandbox.global.StationObserver.inNovice !== "function") throw new Error("inNovice 缺失");

if (typeof sandbox.global.StationMineral.canMine !== "function") throw new Error("StationMineral.canMine 缺失");
if (sandbox.global.StationMineral.energyTooLowToMine(undefined) !== true) throw new Error("energyTooLowToMine(undefined) 应为 true");
if (sandbox.global.StationMineral.energyTooLowToMine({}) !== false) throw new Error("无 storage 的房间不应被判定能量不足");

if (typeof sandbox.global.StationCarry.generatorFillPowerSpawnTask !== "function") throw new Error("StationCarry 缺失");
if (sandbox.global.STORE_OUT !== 2) throw new Error("STORE_* 常量错误");

if (typeof sandbox.global.StationFactory.exec !== "function") throw new Error("StationFactory 缺失");
if (!sandbox.global.HIGH_LEVEL_COMMODITIES || typeof sandbox.global.HIGH_LEVEL_COMMODITIES !== "object") throw new Error("HIGH_LEVEL_COMMODITIES 缺失");

if (typeof sandbox.global.StationLab.exec !== "function") throw new Error("StationLab 缺失");
if (!Array.isArray(sandbox.global.LAB_REACTIONS_KEYS) || !sandbox.global.LAB_REACTIONS_KEYS.length) throw new Error("LAB_REACTIONS_KEYS 缺失");
if (!sandbox.global.BOOST_RES || typeof sandbox.global.BOOST_RES !== "object") throw new Error("BOOST_RES 缺失");

if (typeof sandbox.global.StationSources.update !== "function") throw new Error("StationSources.update 缺失");
if (sandbox.global.StationSources.stationName !== "stationSources") throw new Error("StationSources.stationName 错误");
if (typeof sandbox.global.StationDefense.checkSafeMode !== "function") throw new Error("StationDefense 缺失");
if (sandbox.global.StationDefense.repairWallEnergyFloor !== 100000) throw new Error("repairWallEnergyFloor 错误");
if (sandbox.global.StationDefense.inSafeZone({ name: "W1N1" }, { x: 1, y: 1 }) !== false) throw new Error("inSafeZone 非特殊房应为 false");
if (typeof sandbox.global.StationDefense.safeZoneTick !== "function") throw new Error("safeZoneTick 缺失");

if (typeof sandbox.global.StationUpgrade.spawnUpgrader !== "function") throw new Error("StationUpgrade 缺失");
if (typeof sandbox.global.StationUpgrade.trySpawnUpgrader !== "function") throw new Error("trySpawnUpgrader 缺失");
if (typeof sandbox.Creep.prototype.upgradeKeeper !== "function") throw new Error("upgradeKeeper 缺失");
if (sandbox.global.StationUpgrade.upgraderCoverageCount({ creeps: () => [] }) !== 0) throw new Error("upgraderCoverageCount 错误");

if (typeof sandbox.global.StrategyScouter.exec !== "function") throw new Error("StrategyScouter 缺失");
if (typeof sandbox.global.BetterMove.getAvoidRoomsMap !== "function") throw new Error("BetterMove 缺失");
if (typeof sandbox.global.BetterMove.deletePathInRoom !== "function") throw new Error("BetterMove.deletePathInRoom 缺失");
if (typeof sandbox.global.teamL2.exec !== "function") throw new Error("teamL2 缺失");
if (typeof sandbox.global.teamL2.R1Team !== "function") throw new Error("teamL2.R1Team 缺失");
if (typeof sandbox.global.StrategyCrossShardHaul.exec !== "function") throw new Error("StrategyCrossShardHaul 缺失");
if (typeof sandbox.global.StrategyCrossShardSupply.exec !== "function") throw new Error("StrategyCrossShardSupply 缺失");
if (typeof sandbox.global.TalkAll !== "function") throw new Error("TalkAll 缺失（原版 2026-10-16 事故断言）");
if (typeof sandbox.global.StrategyBuildCrossShard.exec !== "function") throw new Error("StrategyBuildCrossShard 缺失");
if (typeof sandbox.global.missionFunc.spawnCrossShardBuilder !== "function") throw new Error("missionFunc.spawnCrossShardBuilder 缺失");
if (typeof sandbox.global.RaL1Siege.tick !== "function") throw new Error("RaL1Siege 缺失");
if (typeof sandbox.global.StationSiege.prepare !== "function") throw new Error("StationSiege 缺失");
if (typeof sandbox.global.MeleeDefense.exec !== "function") throw new Error("MeleeDefense 缺失");
if (typeof sandbox.global.MeleeDefenseLegacy.migrate !== "function") throw new Error("MeleeDefenseLegacy 缺失");
if (typeof sandbox.global.StrategyClaimCrossShard.exec !== "function") throw new Error("StrategyClaimCrossShard 缺失");
if (typeof sandbox.global.OuterInvaderDefense.run !== "function") throw new Error("OuterInvaderDefense 缺失");
if (typeof sandbox.global.OuterInvaderPlan.choose !== "function") throw new Error("OuterInvaderPlan 缺失");
if (typeof sandbox.global.OuterInvaderPlan.isTestedRangerPair !== "function") throw new Error("OuterInvaderPlan.isTestedRangerPair 缺失");
if (typeof sandbox.global.StrategyMarket.exec !== "function") throw new Error("StrategyMarket 缺失");
if (typeof sandbox.global.StrategyMarket.autoBuyPixel !== "function") throw new Error("StrategyMarket.autoBuyPixel 缺失");
if (typeof sandbox.global.StrategyResourceBalance.exec !== "function") throw new Error("StrategyResourceBalance 缺失");
if (typeof sandbox.global.StrategyResourceBalance.roomRequireCal !== "function") throw new Error("StrategyResourceBalance.roomRequireCal 缺失");
if (typeof sandbox.global.StrategyGCLRoom.exec !== "function") throw new Error("StrategyGCLRoom 缺失");
if (typeof sandbox.global.StrategyGCLRoom.getUpgraderCntNeed !== "function") throw new Error("StrategyGCLRoom.getUpgraderCntNeed 缺失");
if (typeof sandbox.global.StrategyNpcConvoy.exec !== "function") throw new Error("StrategyNpcConvoy 缺失");
if (typeof sandbox.global.missionFunc.npcConvoySalvageReady !== "function") throw new Error("missionFunc.npcConvoySalvageReady 缺失");
if (typeof sandbox.global.StrategyClaim.exec !== "function") throw new Error("StrategyClaim 缺失");
if (typeof sandbox.global.claimLog !== "function") throw new Error("claimLog 缺失");
if (typeof sandbox.global.StrategyTradeCrossShard.exec !== "function") throw new Error("StrategyTradeCrossShard 缺失");
if (!sandbox.global.tradePathData || !sandbox.global.tradePathData["s2-s1-p1"]) throw new Error("tradePathData 缺失");
if (typeof sandbox.global.StrategyDeposits.exec !== "function") throw new Error("StrategyDeposits 缺失");
if (typeof sandbox.global.StrategyDeposits.cleanFlag !== "function") throw new Error("StrategyDeposits.cleanFlag 缺失");
if (typeof sandbox.global.WarAttackRoom.exec !== "function") throw new Error("WarAttackRoom 缺失");
if (typeof sandbox.global.atkRoom2Path !== "object") throw new Error("atkRoom2Path 缺失");
if (typeof sandbox.global.StrategyPowerBank.exec !== "function") throw new Error("StrategyPowerBank 缺失");
if (typeof sandbox.global.StrategyPowerBank.execSpawnTeams !== "function") throw new Error("StrategyPowerBank.execSpawnTeams 缺失");
if (typeof sandbox.global.StrategyHighLevel.exec !== "function") throw new Error("StrategyHighLevel 缺失");
if (typeof sandbox.global.StrategyHighLevel.workerManager !== "function") throw new Error("StrategyHighLevel.workerManager 缺失");
if (typeof sandbox.global.StrategyLowLevel.exec !== "function") throw new Error("StrategyLowLevel 缺失");
if (typeof sandbox.global.TeamRaL1.exec !== "function") throw new Error("TeamRaL1 缺失");
if (typeof sandbox.global.CrossShardGarrison.receivePlan !== "function") throw new Error("CrossShardGarrison 缺失");
if (typeof sandbox.global.StrategyMarketPrice.getSellPrice !== "function") throw new Error("StrategyMarketPrice 缺失");
if (sandbox.global.StrategyMarketPrice.getResTypeHistory("energy") !== 0.5) throw new Error("shard3 能量兜底价应为 0.5");
if (typeof sandbox.global.ManageTeam.execCalTarget !== "function") throw new Error("ManageTeam 缺失");
if (typeof sandbox.global.SpawnTeam.exec !== "function") throw new Error("SpawnTeam 缺失");
if (!sandbox.global.warMap || !sandbox.global.warMap.roomCost) throw new Error("warMap 缺失");
if (typeof sandbox.global.RaL6Keeper.isPosted !== "function") throw new Error("RaL6Keeper 缺失");
if (typeof sandbox.global.StrategyOuterHarvest.hasStopRemoteFlag !== "function") throw new Error("StrategyOuterHarvest.hasStopRemoteFlag 缺失");
if (typeof sandbox.global.StrategyOuterHarvest.outerDefendersFull !== "function") throw new Error("StrategyOuterHarvest.outerDefendersFull 缺失");
if (typeof sandbox.global.StrategyMinSizeRoom.exec !== "function") throw new Error("StrategyMinSizeRoom 缺失");
if (typeof sandbox.global.WarPowerCreepOperator.exec !== "function") throw new Error("WarPowerCreepOperator 缺失");
if (typeof sandbox.global.WarTeamFlag.exec !== "function") throw new Error("WarTeamFlag 缺失");
if (sandbox.global.FLAG_TTL !== 3000) throw new Error("FLAG_TTL 错误");
if (typeof sandbox.global.WarCache.getMoveAbleCostMatrix !== "function") throw new Error("WarCache 缺失");
if (typeof sandbox.global.StrategyAtkl2.execSpawn !== "function") throw new Error("StrategyAtkl2 缺失");
if (typeof sandbox.global.StrategyDefenserHighWay.exec !== "function") throw new Error("StrategyDefenserHighWay 缺失");
if (typeof sandbox.global.StrategyPillage.exec !== "function") throw new Error("StrategyPillage 缺失");
if (typeof sandbox.global.StrategyCleanBuild.exec !== "function") throw new Error("StrategyCleanBuild 缺失");
if (typeof sandbox.global.StrategyBlockRoom.exec !== "function") throw new Error("StrategyBlockRoom 缺失");
if (typeof sandbox.global.WarDefenseCore.checkNeedDefense !== "function") throw new Error("WarDefenseCore 缺失");
if (typeof sandbox.global.RaLCombat.focus !== "function") throw new Error("RaLCombat 缺失");
if (typeof sandbox.global.WarTeamControl.exec !== "function") throw new Error("WarTeamControl 缺失");
if (sandbox.global.WarDamageCal.calTowerDamage(5) !== 600 || sandbox.global.WarDamageCal.calTowerDamage(21) !== 150) throw new Error("WarDamageCal 塔伤害曲线错误");
if (typeof sandbox.global.StrategyFactoryPowerCreep.execRoom !== "function") throw new Error("StrategyFactoryPowerCreep 缺失");

console.log("smoke ok: 51 ticks, shard3 cold-start budget, dead creep cleanup, lazy chat, telemetry, runtime modules");
