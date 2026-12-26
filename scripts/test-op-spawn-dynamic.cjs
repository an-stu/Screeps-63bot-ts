// OP_SPAWN: keep only ONE primary spawn buffed without interruption (gapless refresh),
// add temporary extra buffs only when 1 is not enough (cap N-1), drop extras back to 1 on lower load.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const PWR_SPAWN = s.PWR_OPERATE_SPAWN;

function makeSpawn(name, remainingTime, buffLevel = 0, buffLeft = 0) {
    const effects = buffLevel > 0
        ? [{ effect: PWR_SPAWN, power: PWR_SPAWN, level: buffLevel, ticksRemaining: buffLeft, endAbs: s.Game.time + buffLeft }]
        : [];
    return {
        name, id: "id_" + name, my: true, effects,
        spawning: remainingTime == null ? null : { name: "c_" + name, remainingTime },
        isActive: () => true,
    };
}

function syncSpawn(sp, now, nextRemaining) {
    sp.effects = (sp.effects || []).filter(e => (e.endAbs ?? now) > now)
        .map(e => Object.assign(e, { ticksRemaining: e.endAbs - now }));
    sp.spawning = nextRemaining == null ? null : { name: "c_" + sp.name, remainingTime: nextRemaining };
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
        target.effects = [{ effect: PWR_SPAWN, power: PWR_SPAWN, level, ticksRemaining: 1000, endAbs: s.Game.time + 1000 }];
        pc.powers[PWR_SPAWN].cooldown = 300;
        return s.OK;
    };
    return pc;
}

function makeRoom(name, spawns) {
    return {
        name, my: true, spawn: spawns, spawnedMap: {},
        controller: { isPowerEnabled: true },
        storage: { store: { getUsedCapacity: () => 100000 } },
    };
}

function castIfRequested(pc, target) {
    if (!target) return false;
    // Simulate walking/exec on a later tick without cooldown block interfering with decision: call OpSpawn directly with fresh target ref.
    pc.headTaskObj = pc.mainRoom().spawn.find(s2 => s2.id === target.id) || target;
    pc.OpSpawn();
    return true;
}

s.Memory.crossShardGarrisons = {};
s.ManagerFlags.getFlagsByPrefix = () => [];

// 1. Surplus idle spawns (E58S26 regression): 3 idle spawns with leftover L4 buffs + PB flag -> no new OP_SPAWN,
//    and after leftovers expire under low sustained load, never re-cast.
const rSur = makeRoom("SurplusRoom", [makeSpawn("S1", null, 4, 500), makeSpawn("S2", null, 4, 200), makeSpawn("S3", null)]);
const pSur = makePc(rSur, 5);
pSur.hasPBInRoom = () => true;
let surCasts = 0;
for (let t = 1000; t <= 1600; t++) {
    s.Game.time = t;
    pSur.powers[PWR_SPAWN].cooldown = 0;
    rSur.spawn.forEach((sp, i) => syncSpawn(sp, t, i === 0 && t % 300 < 30 ? 20 : null));
    if (pSur.needOpSpawn()) surCasts++;
}
assert.equal(surCasts, 0, "surplus spawn capacity never casts OP_SPAWN even with PB flag");

// 2. Default one-spawn mode + gapless continuity over 2000 ticks at moderate load (~65% occupancy).
const rOne = makeRoom("ModRoom", [makeSpawn("M1", 350), makeSpawn("M2", 40), makeSpawn("M3", null)]);
const pOne = makePc(rOne, 5);
let firstCastT = -1;
let primaryId = null;
let primaryGapTicks = 0;
let maxBuffedSeen = 0;
let castCount = 0;

for (let t = 2000; t < 4500; t++) {
    s.Game.time = t;
    pOne.powers[PWR_SPAWN].cooldown = Math.max(0, (pOne.powers[PWR_SPAWN].cooldown || 0) - 1);
    // Steady ~62% busy: well above start gate 0.55, well below extra-buff overload 0.85.
    const m1Rem = 100 + ((t * 7) % 200);
    const m2Rem = t % 3 !== 2 ? 40 + (t % 80) : null; // M2 busy 2/3 of ticks
    const m3Rem = t % 5 === 0 ? 60 : null;             // M3 busy 1/5 of ticks -> avg (1+0.67+0.2)/3 = 0.62
    for (const sp of rOne.spawn) sp.spawning = null;
    syncSpawn(rOne.spawn[0], t, m1Rem);
    syncSpawn(rOne.spawn[1], t, m2Rem);
    syncSpawn(rOne.spawn[2], t, m3Rem);
    // Preserve existing buff objects on primary across syncSpawn (syncSpawn filters endAbs, keeps them).

    const pick = pOne.needOpSpawn();
    if (pick) {
        const beforeId = pOne.memory.opSpawnId;
        castIfRequested(pOne, pick);
        if (firstCastT < 0) {
            firstCastT = t;
            primaryId = pOne.memory.opSpawnId;
            assert.equal(pick.name, "M2", "initial target picks smallest remainingTime busy spawn");
        } else {
            assert.equal(pOne.memory.opSpawnId, primaryId, "never switches primary buffed spawn");
        }
        assert.ok(castCount < 20, "sanity");
        castCount++;
    }
    if (firstCastT >= 0) {
        const primarySpawn = rOne.spawn.find(sp => sp.id === primaryId);
        const hasBuff = primarySpawn.effects.some(e => e.ticksRemaining > 0);
        if (t > firstCastT && !hasBuff) primaryGapTicks++;
    }
    const activeBuffs = rOne.spawn.filter(sp => sp.effects.some(e => e.ticksRemaining > 0)).length;
    maxBuffedSeen = Math.max(maxBuffedSeen, activeBuffs);
}
assert.ok(firstCastT > 0, "moderate sustained load triggers primary buff");
assert.equal(primaryGapTicks, 0, "primary spawn OP_SPAWN never drops to 0 between refreshes over thousands of ticks");
assert.equal(maxBuffedSeen, 1, "at moderate load only 1 spawn is OP'd the whole time");
assert.ok(castCount <= 4, "long duration refresh saves ops instead of casting every cooldown (casts=" + castCount + ")");

// 3. Escalation when 1 spawn is NOT enough: full saturation -> add temporary buffs but cap at N-1 (=2 of 3),
//    and primary stays continuously buffed. When load eases, extras expire and return to only 1.
const rEsc = makeRoom("EscRoom", [makeSpawn("E1", 300), makeSpawn("E2", 280), makeSpawn("E3", 260)]);
const pEsc = makePc(rEsc, 5);
let escMaxBuffs = 0;
let escPrimaryGaps = 0;
let escPrimaryFirst = -1;
let escPrimaryId = null;

for (let t = 10000; t < 13500; t++) {
    s.Game.time = t;
    pEsc.powers[PWR_SPAWN].cooldown = Math.max(0, (pEsc.powers[PWR_SPAWN].cooldown || 0) - 1);
    const overloaded = t < 11500; // first 1500 ticks 100% saturated; next 2000 ticks moderate (~60%)
    for (let i = 0; i < 3; i++) {
        const rem = overloaded ? 150 + ((t + i * 40) % 200) : (i < 2 ? 120 + ((t + i * 30) % 100) : (t % 4 === 0 ? 50 : null));
        syncSpawn(rEsc.spawn[i], t, rem);
    }
    const pick = pEsc.needOpSpawn();
    if (pick) {
        castIfRequested(pEsc, pick);
        if (escPrimaryFirst < 0) { escPrimaryFirst = t; escPrimaryId = pEsc.memory.opSpawnId; }
    }
    if (escPrimaryFirst >= 0 && t > escPrimaryFirst) {
        const ps = rEsc.spawn.find(sp => sp.id === escPrimaryId);
        if (!ps.effects.some(e => e.ticksRemaining > 0)) escPrimaryGaps++;
    }
    const activeBuffs = rEsc.spawn.filter(sp => sp.effects.some(e => e.ticksRemaining > 0)).length;
    escMaxBuffs = Math.max(escMaxBuffs, activeBuffs);
}
assert.equal(escPrimaryGaps, 0, "primary buff stays uninterrupted even while extra buffs come and go");
assert.equal(escMaxBuffs, 2, "under full overload adds exactly 1 extra buff (cap N-1=2), never buffs all 3");
// After ~2000 ticks of moderate load (extra buff duration 1000 max, expires within 1000), extras must be gone -> exactly 1 buffed.
const finalActive = rEsc.spawn.filter(sp => sp.effects.some(e => e.ticksRemaining > 0));
assert.equal(finalActive.length, 1, "after overload ends, extra buffs expire and only primary 1 remains");

// 4. Gates: cooldown, ops floor, power disabled.
s.Game.time = 20000;
const rGate = makeRoom("GateRoom", [makeSpawn("G1", 300), makeSpawn("G2", 300), makeSpawn("G3", null)]);
const pGate = makePc(rGate, 4);
for (let t = 19500; t < 19900; t++) { s.Game.time = t; pGate.powers[PWR_SPAWN].cooldown = 0; pGate.needOpSpawn(); }
s.Game.time = 20000;
pGate.powers[PWR_SPAWN].cooldown = 20;
assert.equal(pGate.needOpSpawn(), false, "cooldown > 0 blocks cast");
pGate.powers[PWR_SPAWN].cooldown = 0;
pGate.store.ops = 150;
assert.equal(pGate.needOpSpawn(), false, "ops below floor blocks cast");
pGate.store.ops = 500;
rGate.controller.isPowerEnabled = false;
assert.equal(pGate.needOpSpawn(), false, "power-disabled room never casts OP_SPAWN");

// 5. Single-spawn room still works and keeps 1 spawn gapless.
const rSingle = makeRoom("Single", [makeSpawn("Only", 200)]);
const pSingle = makePc(rSingle, 3);
for (let t = 30000; t < 30500; t++) { s.Game.time = t; pSingle.powers[PWR_SPAWN].cooldown = 0; pSingle.needOpSpawn(); }
s.Game.time = 30501;
const pTarget = pSingle.needOpSpawn();
assert.ok(pTarget && pTarget === rSingle.spawn[0] || (pTarget && pTarget.id === rSingle.spawn[0].id), "1-spawn room buffs its only spawn");

console.log("test-op-spawn-dynamic ok");
