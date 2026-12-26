// Dynamic OP_SPAWN: skip surplus spawn capacity, buff minimal subset, timing-aware target choice.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const PWR_SPAWN = s.PWR_OPERATE_SPAWN;

function makeSpawn(name, remainingTime, buffLevel = 0, buffLeft = 0) {
    const effects = buffLevel > 0 ? [{ effect: PWR_SPAWN, power: PWR_SPAWN, level: buffLevel, ticksRemaining: buffLeft }] : [];
    return {
        name, id: "id_" + name, my: true, effects,
        spawning: remainingTime == null ? null : { name: "c_" + name, remainingTime },
        isActive: () => true,
    };
}

function makePc(room, level = 5, ops = 500) {
    const pc = Object.create(s.PowerCreep.prototype);
    pc.powers = { [PWR_SPAWN]: { level, cooldown: 0 } };
    pc.store = { ops, getFreeCapacity: () => 1000 };
    pc.memory = { roomName: room.name, tasks: [] };
    pc.mainRoom = () => room;
    pc.hasPBInRoom = () => false;
    pc.pos = { inRangeTo: () => true };
    pc.moveTo = () => 0;
    pc.popTask = () => { pc.popped = (pc.popped || 0) + 1; pc.headTaskObj = undefined; return pc; };
    pc.execLastTask = () => pc;
    pc.lastTaskObj = () => pc.headTaskObj;
    pc.usePower = (powerId, target) => {
        pc.usedPowers = pc.usedPowers || [];
        pc.usedPowers.push([powerId, target.name, s.Game.time]);
        target.effects = [{ effect: PWR_SPAWN, power: PWR_SPAWN, level, ticksRemaining: 1000 }];
        pc.powers[PWR_SPAWN].cooldown = 300;
        return s.OK;
    };
    pc.addTask = (t) => { pc.headTaskObj = t.obj || t; return pc; };
    return pc;
}

function makeRoom(name, spawns) {
    return {
        name, my: true, spawn: spawns, spawnedMap: {},
        controller: { isPowerEnabled: true },
        storage: { store: { getUsedCapacity: () => 100000 } },
    };
}

s.Memory.crossShardGarrisons = {};
s.ManagerFlags.getFlagsByPrefix = () => [];

// 1. E58S26 regression: 3 idle spawns with leftover L4 buffs + garrison backlog -> no new OP_SPAWN,
//    and once leftovers expire under continued low load, they are NOT refreshed.
const rE58 = makeRoom("E58S26", [
    makeSpawn("S1", null, 4, 600),
    makeSpawn("S2", null, 4, 300),
    makeSpawn("S3", null, 4, 100),
]);
const pE58 = makePc(rE58, 5);
pE58.hasPBInRoom = () => true; // even with PB task flag, idle capacity means surplus
s.Game.time = 1000;
assert.equal(pE58.needOpSpawn(), false, "surplus idle spawns never trigger OP_SPAWN even with PB flag");

for (let t = 1001; t <= 1300; t++) {
    s.Game.time = t;
    // one short creep per 300 ticks on one spawn -> ~10% utilization, all buffs expired by 1600
    const rem = t % 300 < 30 ? 30 - (t % 300) : null;
    rE58.spawn = [makeSpawn("S1", rem), makeSpawn("S2", null), makeSpawn("S3", null)];
    assert.equal(pE58.needOpSpawn(), false, "low sustained load must not refresh expired buffs");
}

// 2. Under moderate sustained load (2/3 busy), L5 PC buffs only ONE spawn, prefers soonest-to-finish busy spawn,
//    respects cast spacing, and does not stack a second buff while the first already provides ample throughput.
const rMod = makeRoom("E58S26_mod", [
    makeSpawn("M1", 400),
    makeSpawn("M2", 50),
    makeSpawn("M3", null),
]);
const pMod = makePc(rMod, 5);
let targetMod = null;
for (let t = 2000; t < 2060; t++) {
    s.Game.time = t;
    rMod.spawn[0].spawning.remainingTime = 100 + ((t * 7) % 300);
    rMod.spawn[1].spawning.remainingTime = 20 + (t % 40);
    rMod.spawn[2].spawning = t % 3 === 0 ? { remainingTime: 60 } : null; // avg busy ~0.83
    const tNow = pMod.needOpSpawn();
    if (tNow) targetMod = tNow;
}
assert.ok(targetMod, "sustained high spawn occupancy should trigger OP_SPAWN");
assert.ok(targetMod.spawning, "target must be a busy spawning spawn, never an idle surplus spawn");
assert.equal(targetMod.name, "M2", "among unbuffed busy spawns, pick smallest remainingTime to consume buff soonest");

// Execute OpSpawn task at in-range position.
s.Game.time = 2100;
rMod.spawn = [makeSpawn("M1", 350), makeSpawn("M2", 30), makeSpawn("M3", null)];
pMod.powers[PWR_SPAWN].cooldown = 0;
pMod.headTaskObj = pMod.needOpSpawn() || rMod.spawn[1];
pMod.needOpSpawn = s.PowerCreep.prototype.needOpSpawn; // keep prototype
// Directly invoke OpSpawn with explicit target M2 via needOpSpawn first:
pMod.powers[PWR_SPAWN].cooldown = 0;
const realTarget = pMod.needOpSpawn();
pMod.headTaskObj = realTarget;
pMod.OpSpawn();
assert.equal(pMod.usedPowers.length, 1, "OpSpawn casts once on validated target");
assert.ok(rMod.spawn.some(sp => sp.effects.length), "one spawn now buffed");
const buffedCountAfterFirst = rMod.spawn.filter(sp => sp.effects.length).length;
assert.equal(buffedCountAfterFirst, 1);

// 1 spawn with L5 (20% time -> 5x throughput) suffices for a 3-spawn room: keep casting window for 900 ticks, never add 2nd buff.
const buffLeftMap = {};
for (const sp of rMod.spawn) buffLeftMap[sp.name] = sp.effects.length ? 1000 : 0;
for (let t = 2101; t <= 3000; t++) {
    s.Game.time = t;
    pMod.powers[PWR_SPAWN].cooldown = 0;
    rMod.spawn = rMod.spawn.map((sp, i) => {
        const remaining = 150 + ((t + i * 37) % 100);
        buffLeftMap[sp.name] = Math.max(0, buffLeftMap[sp.name] - 1);
        const next = makeSpawn(sp.name, remaining);
        next.effects = buffLeftMap[sp.name] > 0
            ? [{ effect: PWR_SPAWN, power: PWR_SPAWN, level: 5, ticksRemaining: buffLeftMap[sp.name] }]
            : [];
        return next;
    });
    const tPick = pMod.needOpSpawn();
    if (tPick) {
        pMod.headTaskObj = tPick;
        pMod.OpSpawn();
    }
    const activeBuffs = rMod.spawn.filter(sp => sp.effects && sp.effects.some(e => (e.effect ?? e.power) === PWR_SPAWN && e.ticksRemaining > 0)).length;
    assert.ok(activeBuffs <= 1, "L5 OP_SPAWN on 3-spawn room keeps at most 1 buffed spawn (t=" + t + ")");
}

// 3. Weak L1 OP_SPAWN (factor 0.9): under extreme sustained load allows more buffed spawns, but never all N (cap N-1 = 2).
const rL1 = makeRoom("L1Room", [makeSpawn("A", 400), makeSpawn("B", 300), makeSpawn("C", 200)]);
const pL1 = makePc(rL1, 1);
for (let t = 4000; t <= 4800; t++) {
    s.Game.time = t;
    rL1.spawn = rL1.spawn.map((sp, i) => {
        const next = makeSpawn(sp.name, 200 + ((t + i * 50) % 200));
        next.effects = (sp.effects || []).filter(e => t < (e.endAbs || 0));
        return next;
    });
    pL1.powers[PWR_SPAWN].cooldown = 0;
    pL1.usePower = (pid, target) => {
        target.effects = [{ effect: PWR_SPAWN, power: PWR_SPAWN, level: 1, ticksRemaining: 1000, endAbs: t + 1000 }];
        return s.OK;
    };
    const pick = pL1.needOpSpawn();
    if (pick) { pL1.headTaskObj = pick; pL1.OpSpawn(); }
    const cnt = rL1.spawn.filter(sp => (sp.effects || []).length > 0).length;
    assert.ok(cnt <= 2, "never buffs all 3 spawns even for weak L1 at full load");
}
assert.ok(rL1.spawn.filter(sp => (sp.effects || []).length > 0).length >= 1, "weak L1 still buffs under full load");

// 4. Cooldown and ops floor still respected.
s.Game.time = 5000;
pMod.powers[PWR_SPAWN].cooldown = 20;
assert.equal(pMod.needOpSpawn(), false, "cooldown > 0 blocks");
pMod.powers[PWR_SPAWN].cooldown = 0;
pMod.store.ops = 150; // below 200 floor
assert.equal(pMod.needOpSpawn(), false, "ops below floor blocked");

// 5. Single-spawn room can still buff its 1 spawn under full sustained load.
const rOne = makeRoom("OneSpawn", [makeSpawn("Only", 300)]);
const pOne = makePc(rOne, 3);
for (let t = 6000; t < 6060; t++) { s.Game.time = t; pOne.needOpSpawn(); }
s.Game.time = 6061;
assert.equal(pOne.needOpSpawn(), rOne.spawn[0], "1-spawn room can buff its only spawn when saturated");

console.log("test-op-spawn-dynamic ok");
