// SK outer defense quota = 1 (covers 3 energy sources + mineral; no mineral-only lair when mineral off),
// carrier current-tile tombstone/drop scavenge + immediate turn-around fill, OP_SPAWN-aware replacement leads.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const SS = s.StationSources;
const SC = s.StationCarry;

s.LOOK_TOMBSTONES = s.LOOK_TOMBSTONES || "tombstone";
s.LOOK_ENERGY = s.LOOK_ENERGY || "energy";
s.FIND_MY_CREEPS = s.FIND_MY_CREEPS || 100;
s.Game.map.getRoomLinearDistance = (a, b) => (a === b ? 0 : 1);
s.Memory.marketSettings = {};
s.StrategyOuterHarvest.shouldHarvestRemoteMineral = () => true;
s.Memory.rooms = s.Memory.rooms || {};

// --- 1. SK quota & active lair filtering ---------------------------------------
function posObj(x, y) {
    return { x, y, getRangeTo(p) { return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y)); } };
}
const lairCoords = [[39, 3], [8, 18], [19, 37], [37, 38]]; // E56S25 real lair positions; last one is mineral-only (23 from energy src)
const srcCoords = [[35, 3], [6, 17], [14, 32]];
const lairs = lairCoords.map(([x, y], i) => ({ id: "lair" + i, structureType: "keeperLair", pos: posObj(x, y) }));
const srcs = srcCoords.map(([x, y]) => ({ pos: posObj(x, y) }));
const mineralLairId = "lair3"; // (37,38) near mineral K, 23 from energy source

const keeper = { id: "kA", owner: { username: "Source Keeper" }, pos: posObj(38, 4) }; // keeper near lair0 (39,3)

function makeSKRoom(hostiles = [], allies = []) {
    return {
        name: "E56S25",
        memory: {},
        find(type) {
            if (type === s.FIND_STRUCTURES || type === s.FIND_HOSTILE_STRUCTURES) return lairs;
            if (type === s.FIND_SOURCES) return srcs;
            if (type === s.FIND_HOSTILE_CREEPS) return hostiles;
            if (type === s.FIND_MY_CREEPS) return allies;
            return [];
        },
        getHostileStructures() { return lairs; },
        getHostileCreeps() { return hostiles; },
    };
}
s.Memory.rooms.E56S25 = { outerLairCount: 4 };
assert.equal(SS.outerDefenseQuota(makeSKRoom([]), "E56S25"), 1, "SK 4-lair room default defense quota is 1");
assert.equal(SS.outerDefenseQuota(null, "E56S25"), 1, "SK cached no-vision defense quota is 1");

s.Memory.stopOuterMineral = true;
const activeLairsOff = SS.defenseLairsForWork(makeSKRoom([])).map(l => l.id);
assert.deepEqual(activeLairsOff.slice().sort(), ["lair0", "lair1", "lair2"], "mineral-only lair excluded when mineral off");
s.Memory.stopOuterMineral = false;
assert.deepEqual(SS.defenseLairsForWork(makeSKRoom([])).map(l => l.id).sort(), ["lair0", "lair1", "lair2"], "SK room mineral is always off by policy: mineral-only lair excluded even when stopOuterMineral=false");

const patrolCreep = { name: "d1", memory: { role: "outerHarvestDefenser", defenseGroup: 0 }, pos: posObj(30, 10) };
const rPatrol = makeSKRoom([keeper], [patrolCreep]);
patrolCreep.room = rPatrol;
s.Memory.stopOuterMineral = true;
const patrolTarget = SS.outerDefensePatrolTarget(patrolCreep, [lairs[1], lairs[2]]);
assert.equal(patrolTarget && patrolTarget.id, "lair0", "1-defenser patrol targets active lair outside passed narrow group posts");
s.Memory.stopOuterMineral = false;

s.Memory.marketSettings.outerKeeperDefenseQuota = 2;
assert.equal(SS.outerDefenseQuota(makeSKRoom([]), "E56S25"), 2, "explicit outerKeeperDefenseQuota override respected");
delete s.Memory.marketSettings.outerKeeperDefenseQuota;

// --- 2. Carrier current-tile scavenge + immediate return to fill -----------------
const homeStorage = { id: "homeSt", pos: { x: 20, y: 20, roomName: "E58S26" } };
const home = { name: "E58S26", my: true, storage: homeStorage };

function makeCarrier(role) {
    const rootTask = role === "outerHarvestEnergyCarrier"
        ? { taskName: "harvestEnergyOuterCarry", roomName: "MineRoom", id: "srcId1" }
        : { taskName: "goToNearPop", id: "x" };
    const c = {
        name: "scav1",
        spawning: false,
        ticksToLive: 1000,
        store: { energy: 0, getFreeCapacity: () => 2000 },
        memory: { role, tasks: [rootTask, { taskName: "staleLeaf" }] },
        room: { name: "MidRoom", my: false },
        pos: {
            x: 10, y: 10, roomName: "MidRoom",
            lookFor(k) { return c._lookResults && c._lookResults[k] || []; },
            findInRange() { throw new Error("scavenge must never scan other tiles"); },
        },
        mainRoom: () => home,
        withdrawCalls: [], pickupCalls: [],
        withdraw(obj) { this.withdrawCalls.push(obj); return s.OK; },
        pickup(obj) { this.pickupCalls.push(obj); return s.OK; },
    };
    return c;
}

// 2a. Outer carrier finds 2,000 energy tombstone on its exact tile -> withdraws OK, drops stale leaf, queues return pair on top of root.
const oc = makeCarrier("outerHarvestEnergyCarrier");
const tomb = { id: "t1", store: { energy: 2000 } };
oc._lookResults = { [s.LOOK_TOMBSTONES]: [tomb], [s.LOOK_ENERGY]: [] };
const rootRef = oc.memory.tasks[0];
assert.equal(SC.scavengeCurrentEnergy(oc), true, "scavenges tombstone >= threshold on current tile");
assert.equal(oc.withdrawCalls.length, 1, "withdrew from tombstone once");
assert.equal(oc.memory.tasks.length, 3, "only root outer task + return pair remain");
assert.equal(oc.memory.tasks[0], rootRef, "outer root task preserved at bottom");
assert.equal(oc.memory.tasks[1].taskName, "fillRes", "fillRes to home storage queued");
assert.equal(oc.memory.tasks[2].taskName, "harvestEnergyOuterCarryRoadBuilder", "road-guided return runs first (top of stack)");
assert.equal(oc.memory.tasks[2].roadDir, 1, "road return direction = 1 toward home");
assert.equal(oc.memory.tasks[2].mineRoom, "MineRoom");
assert.equal(oc.memory.tasks[2].stationId, "srcId1");

// 2b. Large dropped energy picked up; small dust ignored.
const ocDrop = makeCarrier("outerHarvestEnergyCarrier");
ocDrop._lookResults = { [s.LOOK_TOMBSTONES]: [], [s.LOOK_ENERGY]: [{ id: "d1", amount: 1500 }] };
assert.equal(SC.scavengeCurrentEnergy(ocDrop), true, "large drop picked up");
assert.equal(ocDrop.pickupCalls.length, 1, "pickup called once for large drop");
const ocDust = makeCarrier("outerHarvestEnergyCarrier");
ocDust._lookResults = { [s.LOOK_TOMBSTONES]: [{ store: { energy: 40 } }], [s.LOOK_ENERGY]: [{ amount: 100 }] };
assert.equal(SC.scavengeCurrentEnergy(ocDust), false, "small dust below thresholds ignored");
assert.equal(ocDust.withdrawCalls.length + ocDust.pickupCalls.length, 0, "no intent spent on dust");

// 2c. Near-death carrier (insufficient TTL for trip home) never scavenges (no relay death on same tile).
const ocDying = makeCarrier("outerHarvestEnergyCarrier");
ocDying.ticksToLive = 40; // distHome ~50 + 40 margin = 90 needed
ocDying._lookResults = { [s.LOOK_TOMBSTONES]: [tomb], [s.LOOK_ENERGY]: [] };
assert.equal(SC.scavengeCurrentEnergy(ocDying), false, "near-death carrier does not pick loot it cannot carry home");
assert.equal(ocDying.withdrawCalls.length, 0, "no withdraw intent for near-death carrier");

// 2d. Home carrier scavenges tombstone and adds home storage fillRes without duplicates.
const hc = makeCarrier("carrier");
hc._lookResults = { [s.LOOK_TOMBSTONES]: [tomb], [s.LOOK_ENERGY]: [] };
assert.equal(SC.scavengeCurrentEnergy(hc), true, "home carrier scavenges tombstone");
assert.equal(hc.memory.tasks.length, 3, "fillRes appended once");
assert.equal(hc.memory.tasks[2].taskName, "fillRes");
SC.scavengeCurrentEnergy(hc);
assert.equal(hc.memory.tasks.length, 3, "no duplicate fillRes pushed on consecutive scavenges");

// 2e. execLastTask depth-1 integration hook: carrier picks tombstone via hook and executes return task immediately this tick.
s.StationDefense.safeZoneTick = () => false;
s.StationSources.outerHostileSafetyFlee = () => false;
if (s.StationUpgrade) s.StationUpgrade.trySignController = () => false;
const ic = Object.create(s.Creep.prototype);
ic.name = "integScav";
ic.spawning = false;
ic.ticksToLive = 1000;
ic._taskExecDepth = 0;
ic.store = { energy: 2000, getFreeCapacity: (r) => 2000 - (r === "energy" ? 2000 : 0) };
// Simulate: withdraw happens inside scavenge; store already has 2000 from earlier? Use empty store before hook, mock withdraw updates store:
ic.store.energy = 0;
ic.store.getFreeCapacity = () => 2000;
ic.storeEmpty = function () { return this.store.energy === 0; };
ic.getPartCnt = () => 0;
ic.getActiveBodyparts = () => 0;
ic.memory = { role: "outerHarvestEnergyCarrier", tasks: [{ taskName: "harvestEnergyOuterCarry", roomName: "MineRoom", id: "srcId1" }] };
ic.room = { name: "MidRoom", my: false };
ic.mainRoom = () => home;
ic.pos = {
    x: 10, y: 10, roomName: "MidRoom",
    isNearTo: (o) => true, isEqualTo: () => true, inRangeTo: () => true,
    getRangeTo: () => 0, lookFor: (k) => (k === s.LOOK_TOMBSTONES ? [tomb] : []),
};
ic.withdraw = function () { this.store.energy = 500; return s.OK; };
ic.moveTo = function () { ic.movedOnReturn = true; return s.OK; };
ic.lastTaskObj = function () { return homeStorage; };
ic.lastTask = function () { return this.memory.tasks[this.memory.tasks.length - 1]; };
ic.popTask = function () { this.memory.tasks.pop(); return this; };
// Stub roadBuilder on prototype for hermetic execution check:
const origRoadFn = s.Creep.prototype.harvestEnergyOuterCarryRoadBuilder;
s.Creep.prototype.harvestEnergyOuterCarryRoadBuilder = function () { this.ranRoadReturn = true; };
ic.execLastTask();
s.Creep.prototype.harvestEnergyOuterCarryRoadBuilder = origRoadFn;
assert.equal(ic.ranRoadReturn, true, "execLastTask executes return road task in the SAME tick after scavenge pickup");
assert.equal(ic.memory.tasks.length, 3, "stack collapsed to root + return pair via execLastTask hook");

// --- 3. OP_SPAWN-aware spawn-time leads -----------------------------------------
function mkSpawn(id, fxLevel) {
    return {
        id, my: true, isActive: () => true,
        effects: fxLevel ? [{ effect: s.PWR_OPERATE_SPAWN || 2, power: 2, level: fxLevel, ticksRemaining: 500 }] : [],
    };
}
const rNormal = { name: "RN", spawn: [mkSpawn("a", 0), mkSpawn("b", 0), mkSpawn("c", 0)] };
const rL5 = { name: "RB", spawn: [mkSpawn("a", 5), mkSpawn("b", 0), mkSpawn("c", 0)] }; // 1 L5 buffed (f=0.2), 2 normal
assert.equal(SS.effectiveSpawnTicks(rNormal, 50), 150, "no OP_SPAWN keeps exact 150 tick base");
assert.equal(SS.effectiveSpawnTicks(rL5, 50), 110, "1 L5 buffed of 3 spawns -> avg factor 0.733 -> 110 tick spawn estimate");
assert.ok(SS.effectiveSpawnTicks(rL5, 10) >= 15, "safety floor >= 50% of base never breached");

const kBody = new Array(10).fill("work"); // 10 parts -> base 30 ticks
const dData = { pathTime: 80, keeperTravelTime: 80 };
const leadN = SS.keeperSuccessionLead(rNormal, "RX", dData, kBody);
const leadB = SS.keeperSuccessionLead(rL5, "RX", dData, kBody);
assert.ok(leadB < leadN, "keeper succession lead relaxes appropriately with OP_SPAWN");
assert.ok(leadB >= 80, "travel time and margin preserved in succession lead");

// outerDefenseReplaceLead with OP_SPAWN spawnRoom vs plain spawnRoom
s.Memory.rooms.E56S26 = {
    stationSources: { sA: { id: "sA", roomName: "E56S26", x: 10, y: 10, pathTime: 94 } },
};
s.Game.time = 500000;
const frontA = { headTask: () => ({ taskName: "outerDefense", id: "sA" }) };
const leadDefN = SS.outerDefenseReplaceLead("E56S26", rNormal, frontA);
const leadDefB = SS.outerDefenseReplaceLead("E56S26", rL5, frontA);
assert.equal(leadDefN, 150 + 10 + 100 + 94 + 150, "unbuffed defense lead unchanged for existing regression spec");
assert.ok(leadDefB < leadDefN, "OP_SPAWN relaxes outer defense replace lead");

// outerCarrierCovers threshold shrinks slightly when home has OP_SPAWN (never wrong for far future, true near boundary).
function minCoverTtl(home, pathT) {
    for (let t = 1; t < 2000; t++) {
        if (SS.outerCarrierCovers({ body: new Array(50).fill("carry"), ticksToLive: t, spawning: false, mainRoom: () => home }, pathT)) return t;
    }
    return -1;
}
const minCoverN = minCoverTtl(rNormal, 40);
const minCoverB = minCoverTtl(rL5, 40);
assert.ok(minCoverN > 0 && minCoverB > 0 && minCoverB < minCoverN,
    "OP_SPAWN home lowers carrier cover TTL threshold (" + minCoverB + " < " + minCoverN + ")");

console.log("test-sk-defense-scavenge-leads ok");
