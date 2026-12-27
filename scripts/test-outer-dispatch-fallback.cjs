// dispatch picks smallest verified candidate when boost stock suffices, and falls back
// to another library candidate (not using blocked compounds) when preferred boosts are unavailable.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Memory.rooms = s.Memory.rooms || {};
s.Game.time = 600000;
s.FIND_HOSTILE_STRUCTURES = s.FIND_HOSTILE_STRUCTURES || 108;

const candidateFormSpecs = [
    // LIVE56-like: H_XL, R3_XK_t, H_u, H_u
    [{ h: 5, b: "XLHO2" }, { r: 3, b: "XKHO2", t: 2, tb: "XGHO2" }, { h: 5 }, { h: 5 }],
    // t3_RRH-like: 2 boosted rangers + healer
    [{ r: 5, b: "KHO2" }, { r: 5, b: "XKHO2" }, { h: 5, b: "XLHO2" }],
    // t3_LIVE55-like: H_XL, R3_t, H_XL
    [{ h: 5, b: "XLHO2" }, { r: 3, t: 2 }, { h: 5, b: "XLHO2" }],
    // melee+healer group
    [{ a: 5, b: "XUH2O", t: 2, tb: "XGHO2" }, { a: 5 }, { h: 5, b: "LHO2" }],
];

let invaderCreeps = null, liveProfiles = null, cands = null;
for (const spec of candidateFormSpecs) {
    invaderCreeps = spec.map((u, i) => {
        const body = [];
        if (u.t) for (let k = 0; k < u.t; k++) body.push({ type: "tough", hits: 100, boost: u.tb });
        if (u.r) for (let k = 0; k < u.r; k++) body.push({ type: "ranged_attack", hits: 100, boost: u.b });
        if (u.a) for (let k = 0; k < u.a; k++) body.push({ type: "attack", hits: 100, boost: u.b });
        if (u.h) for (let k = 0; k < u.h; k++) body.push({ type: "heal", hits: 100, boost: u.b });
        for (let k = 0; k < 5; k++) body.push({ type: "move", hits: 100 });
        return { id: "inv_" + i, owner: { username: "Invader" }, body, ticksToLive: 1400, pos: { x: 20 + i, y: 20 } };
    });
    liveProfiles = invaderCreeps.map(c => s.OuterInvaderPlan.profile(c));
    cands = s.OuterInvaderPlan.candidates(liveProfiles, 12900);
    if (s.OuterInvaderPlan.hasCounter(liveProfiles) && cands.length >= 2 && cands[0].boostRes && Object.keys(cands[0].boostRes).length) break;
}
assert.ok(cands && cands.length >= 2, "library has >=2 candidates for a covered multi-creep form");

const targetName = "E56S25";
const homeName = "E58S26";
const roomObj = { name: targetName, getHostileCreeps: () => invaderCreeps, find: () => [], controller: undefined };
const home = { name: homeName, my: true, getEnergyCapacityAvailable: () => 12900, energyAvailable: 12000, currentEnergyAvailable: 12000 };
const roster = invaderCreeps.map(c => c.id);

let blockedCompounds = new Set();
s.StationLab.boostAble = (room, br) => !Object.keys(br || {}).some(k => blockedCompounds.has(k));
s.StationLab.generatorBoostResTask = () => { const a = [{ taskName: "boostCreepBodyPart" }]; a.head = function () { return this[0]; }; return a; };

let spawned = [];
s.StationHive.trySpawn = (h, rn, body, role, tasks) => {
    const name = "spawn_" + (spawned.length + 1);
    spawned.push({ name, body: body.slice(), role, tasks });
    s.Game.creeps[name] = { name, room: { name: rn }, memory: {} };
    return name;
};
s.Game.map.findRoute = () => [targetName];

function runDispatchOnce() {
    spawned = [];
    const mem = s.Memory.rooms[targetName] || (s.Memory.rooms[targetName] = {});
    mem.stationSources = { src1: { id: "src1", roomName: targetName, pathTime: 20, pathOriginRoom: homeName } };
    mem.outerInvaderOperation = { id: "op_" + s.Game.time + "_" + Math.random(), roster: roster.slice(), until: s.Game.time + 1500, names: [], attempt: 1 };
    s.Game._outerInvaderDefenseIntel = {};
    const res = s.OuterInvaderDefense.dispatch(targetName, home, roomObj, (data, extra) => [{ taskName: "outerDefense", roomName: targetName, ...extra }]);
    assert.ok(res && res.handled !== false, "dispatch handled");
    const cur = mem.outerInvaderOperation;
    return { plan: cur.choice?.plan, spawned: spawned.slice(), op: cur };
}

// 1. Full stock: picks smallest cands[0].
blockedCompounds = new Set();
const r1 = runDispatchOnce();
assert.equal(r1.plan.key, cands[0].key, "with full stock chooses cands[0] (smallest)");
assert.equal(r1.spawned.length, 1, "spawned preferred candidate");

// 2. Block compounds of preferred plan: picks fallback not using blocked compounds and spawns it.
const firstKeys = Object.keys(cands[0].boostRes);
const existsAlt = cands.some(c => !firstKeys.some(k => (c.boostRes || {})[k]));
assert.ok(existsAlt, "library provides a fallback candidate not requiring blocked compounds");
s.Game.time += 5;
blockedCompounds = new Set(firstKeys);
const r2 = runDispatchOnce();
assert.ok(r2.plan, "fallback plan selected");
assert.ok(r2.plan.key !== cands[0].key, "fallback key differs from blocked preferred key");
const br2 = r2.plan.boostRes || {};
assert.ok(!firstKeys.some(k => br2[k]), "fallback plan does not use blocked compounds");
assert.equal(r2.spawned.length, 1, "fallback plan spawned");

console.log("test-outer-dispatch-fallback ok (candidates=" + cands.length + ")");
