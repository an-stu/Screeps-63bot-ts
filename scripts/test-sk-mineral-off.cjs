// Close mineral harvesting on all Source Keeper (SK) rooms only:
// - outerMineralOff / shouldHarvestRemoteMineral true/false accordingly (works without vision via outerLairCount cache).
// - Home rooms with stationMineral memory and normal outer rooms are NOT classified as SK rooms.
// - trySpawnOuterMineralKeeper / Carrier / ContainerBuilder never spawn on SK rooms (even with existing container),
//   and remove leftover mineral container construction sites.
// - Existing in-flight harvestMineralOuterKeeper / harvestMineralOuterCarry / buildOuterMineralContainer on SK rooms pop to recycleCreep.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Game.time = 900000;
s.ORDER_SELL = s.ORDER_SELL || "sell";
s.Memory.rooms = s.Memory.rooms || {};
const ST = s.StationSources;
const OH = s.StrategyOuterHarvest;
const SM = s.StationMineral;

const origMktList = s.StrategyMarket.getAllOrdersCacheList;
const origHist = s.StrategyMarketPrice.getResTypeHistory;
const origHasStop = OH.hasStopRemoteFlag;
s.StrategyMarket.getAllOrdersCacheList = () => [{ price: 500, amount: 1000 }];
s.StrategyMarketPrice.getResTypeHistory = () => 500;
OH.hasStopRemoteFlag = () => false;
s.Memory.marketSettings = s.Memory.marketSettings || {};

// SK lair room without live vision (only Memory outerLairCount)
s.Memory.rooms.SK1 = { outerLairCount: 4, stationMineral: { id: "mSK1", container: "cSK1", resType: "K", x: 10, y: 10 } };
// Normal outer non-lair room
s.Memory.rooms.NORM1 = { outerLairCount: 0, stationMineral: { id: "mN1", container: "cN1", resType: "K", x: 10, y: 10 } };
// Home room (has stationMineral for home mineral keeper, no lairs)
s.Memory.rooms.HOME1 = { stationMineral: { id: "mH1", container: "cH1", resType: "H", x: 10, y: 10 } };
s.Game.rooms.HOME1 = { name: "HOME1", controller: { my: true }, find: () => [] };

assert.equal(ST.isKeeperRoom(null, "SK1"), true, "SK lair room detected from Memory cache without vision");
assert.equal(ST.isKeeperRoom(s.Game.rooms.HOME1, "HOME1"), false, "home room not detected as SK keeper room");
assert.equal(ST.outerMineralOff("SK1"), true, "outerMineralOff true for SK room without vision");
assert.equal(OH.shouldHarvestRemoteMineral("SK1"), false, "shouldHarvestRemoteMineral false for SK room despite high price");
assert.equal(ST.outerMineralOff("NORM1"), false, "outerMineralOff false for normal outer room");
assert.equal(OH.shouldHarvestRemoteMineral("NORM1"), true, "normal outer room mineral still valuable/active");

// E55S25 现场：SK 中心房没有可见 Keeper Lair、也没有 outerLairCount 记忆，但无 controller + 4000 容量源
const keeperCap = s.SOURCE_ENERGY_KEEPER_CAPACITY || 4000;
const noLairRoom = {
    name: "SK_NL", memory: { outerLairCount: 0, stationSources: { s1: { keeperSource: true } } },
    find: (t) => (t === s.FIND_SOURCES ? [{ energyCapacity: keeperCap }] : []),
};
s.Memory.rooms.SK_NL = { outerLairCount: 0, stationSources: { s1: { keeperSource: true } }, stationMineral: { id: "mNL", resType: "L" } };
assert.equal(ST.isKeeperRoom(noLairRoom, "SK_NL"), true, "no-lair SK center room (no controller + keeper source) is keeper room");
assert.equal(ST.outerMineralOff("SK_NL"), true, "no-lair SK center room outer mineral off");
assert.equal(OH.shouldHarvestRemoteMineral("SK_NL"), false, "no-lair SK center room should not harvest mineral");

// 无视野且缺 outerLairCount：Memory 里的 keeperSource 也能识别
s.Memory.rooms.SK_MEM = { stationSources: { s1: { keeperSource: true } }, stationMineral: { id: "mMEM", resType: "L" } };
assert.equal(ST.isKeeperRoom(null, "SK_MEM"), true, "keeperSource memory identifies SK room without vision");
assert.equal(ST.outerMineralOff("SK_MEM"), true, "outerMineralOff true via keeperSource memory");

// 普通外矿房（有 controller / 非 keeper source）不会被误判
const normalRoom = { name: "NORM2", controller: { my: false }, find: (t) => (t === s.FIND_SOURCES ? [{ energyCapacity: 3000 }] : []) };
s.Memory.rooms.NORM2 = { outerLairCount: 0, stationSources: { s1: { energyCapacity: 3000 } }, stationMineral: { id: "mN2", resType: "K" } };
assert.equal(ST.isKeeperRoom(normalRoom, "NORM2"), false, "normal room with controller / 3000 source is not SK");
assert.equal(ST.outerMineralOff("NORM2"), false, "normal room mineral remains active");

// Spawn gates on SK room with existing container
const siteObj = { structureType: "container", pos: { x: 9, y: 10, isNearTo: () => true }, remove: () => { removedSites++; } };
let removedSites = 0;
s.Memory.rooms.SK1.stationMineral.containerSite = "cSiteSK1";
const skRoom = {
    name: "SK1", find: (t) => (t === s.FIND_MY_CONSTRUCTION_SITES ? [siteObj] : []), lookForAt: () => [],
};
s.Game.rooms.SK1 = skRoom;
const mineralObj = { id: "mSK1", mineralType: "K", mineralAmount: 50000, pos: { x: 10, y: 10 } };
const contObj = { id: "cSK1", pos: { x: 10, y: 11 }, store: { energy: 0, K: 100 } };
const mN1Obj = { id: "mN1", mineralType: "K", mineralAmount: 50000, pos: { x: 10, y: 10 } };
const cN1Obj = { id: "cN1", pos: { x: 10, y: 11 }, store: { energy: 100, getCapacity: () => 2000, getUsedCapacity: () => 100, getFreeCapacity: () => 1900 } };
s.Game.rooms.NORM1 = { name: "NORM1", find: () => [], lookForAt: () => [] };
const origGetObj = s.Game.getObjectById;
s.Game.getObjectById = (id) => (id === "mSK1" ? mineralObj : id === "cSK1" ? contObj : id === "mN1" ? mN1Obj : id === "cN1" ? cN1Obj : null);

let trySpawnCalls = 0;
const origTrySpawn = s.StationHive.trySpawn;
s.StationHive.trySpawn = () => { trySpawnCalls++; return "spawned_x"; };
const fakeSpawnRoom = {
    name: "E58S26", storage: { store: { energy: 500000 } }, getEnergyCapacityAvailable: () => 12900,
    creeps: () => [], spawnFailure: false,
};

ST.trySpawnOuterMineralKeeper("SK1", fakeSpawnRoom);
ST.trySpawnOuterMineralCarrier("SK1", fakeSpawnRoom, s.Memory.rooms.SK1.stationMineral);
ST.trySpawnOuterMineralContainerBuilder("SK1", fakeSpawnRoom, siteObj);
assert.equal(trySpawnCalls, 0, "no mineral keeper/carrier/container builder spawned on SK room even with existing container");
assert.ok(removedSites >= 1, "leftover SK mineral container construction site removed");
assert.equal(s.Memory.rooms.SK1.stationMineral.containerSite, undefined, "containerSite memory cleared after cleanup");

// Non-SK normal outer room still spawns mineral keeper when container exists and no keeper assigned
ST.trySpawnOuterMineralKeeper("NORM1", fakeSpawnRoom);
assert.ok(trySpawnCalls >= 1, "normal non-SK outer room mineral keeper still spawns");

// In-flight tasks on SK rooms self-recycle via task guard
for (const fnName of ["harvestMineralOuterKeeper", "harvestMineralOuterCarry", "buildOuterMineralContainer"]) {
    const c = Object.create(s.Creep.prototype);
    Object.assign(c, {
        memory: { tasks: [{ taskName: fnName, roomName: "SK1", id: "mSK1" }] },
        room: { name: "SK1" }, pos: { x: 10, y: 10, isNearTo: () => true },
        headTask: function () { return this.memory.tasks[this.memory.tasks.length - 1]; },
        execLastTask: function () { return this; },
    });
    c[fnName]();
    assert.ok(c.memory.tasks.length === 1 && c.memory.tasks[0].taskName === "recycleCreep",
        fnName + " on SK room replaced with recycleCreep, got " + JSON.stringify(c.memory.tasks));
}

// Normal outer room mineral carrier does NOT recycle from SK off rule
{
    const c = Object.create(s.Creep.prototype);
    Object.assign(c, {
        memory: { tasks: [{ taskName: "harvestMineralOuterCarry", roomName: "NORM1", id: "mN1", homeRoom: "E58S26" }] },
        room: { name: "NORM1" }, pos: { x: 10, y: 11, isNearTo: () => true },
        store: { K: 0, getUsedCapacity: () => 0, getCapacity: () => 1250, getFreeCapacity: () => 1250 },
        headTask: function () { return this.memory.tasks[this.memory.tasks.length - 1]; },
        withdraw: () => 0, moveTo: () => 0, mainRoom: () => ({ storage: {} }),
    });
    s.Memory.rooms.NORM1.stationMineral = { id: "mN1", container: "cN1", resType: "K" };
    c.harvestMineralOuterCarry();
    assert.ok(!c.memory.tasks.some(t => t.taskName === "recycleCreep"), "normal outer room mineral carrier not recycled");
}

s.Game.getObjectById = origGetObj;
s.StationHive.trySpawn = origTrySpawn;
s.StrategyMarket.getAllOrdersCacheList = origMktList;
s.StrategyMarketPrice.getResTypeHistory = origHist;
OH.hasStopRemoteFlag = origHasStop;
console.log("test-sk-mineral-off ok");
