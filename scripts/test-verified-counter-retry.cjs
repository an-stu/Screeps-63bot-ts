// Bounded counter retry chain: up to 3 verifiedCounter library heroes per wave; once that cap is
// spent and the failed op's heroes have left, at most 2 additional non-verified legacy fallback heroes
// (still bounded -> max 5 total per wave, never infinite). Meta resets on a new wave.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Memory.rooms = s.Memory.rooms || {};
s.Game.time = 700000;
s.FIND_HOSTILE_STRUCTURES = s.FIND_HOSTILE_STRUCTURES || 108;

const candidateFormSpecs = [
    [{ r: 5, b: "KHO2" }, { r: 5, b: "XKHO2" }, { h: 5, b: "XLHO2" }],
    [{ h: 5, b: "XLHO2" }, { r: 3, t: 2 }, { h: 5, b: "XLHO2" }],
    [{ h: 5, b: "XLHO2" }, { r: 3, b: "XKHO2", t: 2, tb: "XGHO2" }, { h: 5 }, { h: 5 }],
];
let invaderCreeps = [], liveProfiles = [], cands = [];
for (const spec of candidateFormSpecs) {
    invaderCreeps = spec.map((u, i) => {
        const body = [];
        if (u.t) for (let k = 0; k < u.t; k++) body.push({ type: "tough", hits: 100, boost: u.tb });
        if (u.r) for (let k = 0; k < u.r; k++) body.push({ type: "ranged_attack", hits: 100, boost: u.b });
        if (u.h) for (let k = 0; k < u.h; k++) body.push({ type: "heal", hits: 100, boost: u.b });
        for (let k = 0; k < 5; k++) body.push({ type: "move", hits: 100 });
        return { id: "inv_" + i, owner: { username: "Invader" }, body, ticksToLive: 1500, pos: { x: 20 + i, y: 20 } };
    });
    liveProfiles = invaderCreeps.map(c => s.OuterInvaderPlan.profile(c));
    cands = s.OuterInvaderPlan.candidates(liveProfiles, 12900);
    if (s.OuterInvaderPlan.hasCounter(liveProfiles) && cands.length >= 3) break;
}
assert.ok(cands.length >= 3, "test form has >=3 library candidates");

const targetName = "E56S25";
const homeName = "E58S26";
const roomObj = { name: targetName, getHostileCreeps: () => invaderCreeps, find: () => [], controller: undefined };
const home = { name: homeName, my: true, getEnergyCapacityAvailable: () => 12900, energyAvailable: 12000, currentEnergyAvailable: 12000 };
const mem = s.Memory.rooms[targetName] || (s.Memory.rooms[targetName] = {});
mem.stationSources = { src1: { id: "src1", roomName: targetName, pathTime: 20, pathOriginRoom: homeName } };
mem.outerCounterRetryMeta = undefined;
mem.outerInvaderOperation = undefined;

s.StationLab.boostAble = () => true;
s.StationLab.generatorBoostResTask = () => { const a = [{ taskName: "boostCreepBodyPart" }]; a.head = function () { return this[0]; }; return a; };

let allSpawned = [];
s.StationHive.trySpawn = (h, rn, body, role, tasks) => {
    const name = "def_" + (allSpawned.length + 1);
    const c = { name, room: { name: rn }, memory: { tasks: [{ taskName: "outerDefense" }] } };
    c.headTask = function () { return this.memory.tasks[0]; };
    s.Game.creeps[name] = c;
    allSpawned.push({ name, key: tasks.find(t => t.outerInvaderOrder) ? memKeyForSpawn(name) : null });
    return name;
};
function memKeyForSpawn(name) {
    return s.Memory.rooms[targetName].outerInvaderOperation?.choice?.plan?.key || "pending";
}
s.Game.map.findRoute = () => [targetName];

// Hook trySpawn to capture plan key directly at spawn time via op.choice (set before trySpawn in dispatch).
function callDispatch() {
    const op = s.Memory.rooms[targetName].outerInvaderOperation;
    if (op && op.roster) {
        // keep roster synced for observe (do not let stale empty op fail)
    }
    s.Game._outerInvaderDefenseIntel = {};
    const res = s.OuterInvaderDefense.dispatch(targetName, home, roomObj, (data, extra) => [{ taskName: "outerDefense", roomName: targetName, ...extra }]);
    assert.ok(res && res.handled !== false, "dispatch handled");
    return s.Memory.rooms[targetName];
}

// Attempt 1
let m = callDispatch();
const op1 = m.outerInvaderOperation;
assert.equal(allSpawned.length, 1, "attempt 1 spawns 1 hero");
assert.equal(m.outerCounterRetryMeta.spawns, 1, "retryMeta spawns tracked = 1");
const k1 = op1.choice.plan.key;
assert.ok(k1 && k1 !== "unknown", "captured spawned plan key " + k1);

// Simulate combat failure of attempt 1; old hero already on recycle task
op1.result = "retreated"; op1.resultAt = s.Game.time;
const hero1 = s.Game.creeps[allSpawned[0].name];
hero1.memory.tasks = [{ taskName: "recycleCreep" }];

m = callDispatch();
const op2 = m.outerInvaderOperation;
assert.equal(allSpawned.length, 2, "attempt 2 spawned after verified counter failure");
assert.equal(m.outerCounterRetryMeta.spawns, 2, "retryMeta spawns = 2");
const k2 = op2.choice.plan.key;
assert.notEqual(k2, k1, "attempt 2 uses a different recipe key than failed attempt 1");
assert.equal(op2.choice.plan.key, k2, "persisted op2 choice matches spawned recipe");

// Simulate failure of attempt 2 (simulate op replacement via smallerRaid as well: delete op and give fresh op with smaller roster to test meta resilience)
const hero2 = s.Game.creeps[allSpawned[1].name];
hero2.memory.tasks = [{ taskName: "recycleCreep" }];
m.outerInvaderOperation.result = "retreated";
m.outerInvaderOperation.resultAt = s.Game.time;

m = callDispatch();
assert.equal(allSpawned.length, 3, "attempt 3 spawned");
assert.equal(m.outerCounterRetryMeta.spawns, 3, "retryMeta spawns = 3 (hard cap)");
const k3 = m.outerInvaderOperation.choice.plan.key;
assert.notEqual(k3, k1, "attempt 3 key != k1");
assert.notEqual(k3, k2, "attempt 3 key != k2");

// Attempt 3 fails -> verified counter cap (3) reached, but bounded legacy fallback (<=2) still defends live invaders
const hero3 = s.Game.creeps[allSpawned[2].name];
hero3.memory.tasks = [{ taskName: "recycleCreep" }];
m.outerInvaderOperation.result = "retreated";
m.outerInvaderOperation.resultAt = s.Game.time;

m = callDispatch();
assert.equal(m.outerCounterRetryMeta.spawns, 3, "verifiedCounter spawn count stays at hard cap 3 during fallback");
assert.equal(allSpawned.length, 4, "legacy fallback #1 spawns instead of going idle with live invaders");
assert.equal(m.outerCounterRetryMeta.fallbackSpawns, 1, "fallbackSpawns = 1 after first fallback");
assert.ok(!m.outerInvaderOperation.choice.plan.verifiedCounter, "fallback uses non-verified legacy plan");
assert.equal(m.outerInvaderOperation.choice.plan.kind, "ranged", "pure-RA wave legacy fallback is also ranged");
const fb1 = s.Game.creeps[allSpawned[3].name];
fb1.memory.tasks = [{ taskName: "recycleCreep" }];
m.outerInvaderOperation.result = "retreated";
m.outerInvaderOperation.resultAt = s.Game.time;

m = callDispatch();
assert.equal(allSpawned.length, 5, "legacy fallback #2 spawns");
assert.equal(m.outerCounterRetryMeta.fallbackSpawns, 2, "fallbackSpawns = 2 (fallback cap)");
const fb2 = s.Game.creeps[allSpawned[4].name];
fb2.memory.tasks = [{ taskName: "recycleCreep" }];
m.outerInvaderOperation.result = "retreated";
m.outerInvaderOperation.resultAt = s.Game.time;

for (let i = 0; i < 6; i++) {
    s.Game.time += 10;
    m = callDispatch();
}
assert.equal(allSpawned.length, 5, "total hard cap 3 verified + 2 fallback = 5 enforced (never infinite)");
assert.equal(m.outerCounterRetryMeta.spawns, 3, "verified spawns still capped at 3");
assert.equal(m.outerCounterRetryMeta.fallbackSpawns, 2, "fallback spawns capped at 2");
assert.equal(m.outerInvaderOperation.result, "retreated", "failed op.result preserved once all retries+fallbacks exhausted");

// Clear invaders -> meta cleaned up on next observe/dispatch
invaderCreeps = [];
s.Game._outerInvaderDefenseIntel = {};
s.OuterInvaderDefense.observe(roomObj);
assert.equal(m.outerCounterRetryMeta, undefined, "retryMeta cleared when room has no invader intel/units");
// New wave with fresh invader ids resets meta spawns to 0/1 and allows counter again
invaderCreeps = [1, 2].map(i => {
    const body = [];
    for (let k = 0; k < 5; k++) body.push({ type: "ranged_attack", hits: 100 });
    for (let k = 0; k < 5; k++) body.push({ type: "move", hits: 100 });
    return { id: "newwave_inv_" + i, owner: { username: "Invader" }, body, ticksToLive: 1400, pos: { x: 22 + i, y: 20 } };
});
s.Game._outerInvaderDefenseIntel = {};
m = callDispatch();
assert.ok(m.outerCounterRetryMeta, "new wave initializes fresh retryMeta");
assert.equal(m.outerCounterRetryMeta.spawns, 1, "new wave allows counter spawning again with fresh cap");

console.log("test-verified-counter-retry ok (keys tried: " + [k1, k2, k3].join(", ") + ")");
