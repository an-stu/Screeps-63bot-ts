// Sim-generated unboosted-first dictionary tests:
// - OIP_SIM_DICT non-empty; every entry obeys pure-RA rule (pure RA -> ranged, else melee),
//   order unboosted -> non-T3 boost -> T3 boost, bodies plainSpeed and fit RCL8 cap.
// - dispatch 按用户 2026-12-28 新规则「体型从小到大找、能打过里最小、一波小队对应一种体型（单只）」：
//   选中的体型不超过最小无强化参照（字典无强化或 legacy 最小），boost 任务与 boostRes 严格一致，
//   强化库存完全不可用时绝不选强化方案。
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const fixtures = [{"sig": "1:0:0:1:0:attack:UH", "invBodies": [[["attack", "UH"], ["move", null]]], "ranged": false}, {"sig": "5:0:0:5:0:", "invBodies": [[["move"], ["move"], ["move"], ["move"], ["move"], ["attack"], ["attack"], ["attack"], ["attack"], ["attack"]]], "ranged": false}, {"sig": "3:2:0:5:0:", "invBodies": [[["move"], ["move"], ["move"], ["move"], ["move"], ["attack"], ["attack"], ["attack"], ["ranged_attack"], ["ranged_attack"]]], "ranged": false}, {"sig": "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2", "invBodies": [[["move"], ["move"], ["move"], ["move"], ["move"], ["heal", "XLHO2"], ["heal", "XLHO2"], ["heal", "XLHO2"], ["heal", "XLHO2"], ["heal", "XLHO2"]]], "ranged": false}, {"sig": "0:5:0:5:0:", "invBodies": [[["move"], ["move"], ["move"], ["move"], ["move"], ["ranged_attack"], ["ranged_attack"], ["ranged_attack"], ["ranged_attack"], ["ranged_attack"]]], "ranged": true}, {"sig": "0:3:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+tough:XGHO2+tough:XGHO2", "invBodies": [[["tough", "XGHO2"], ["tough", "XGHO2"], ["move"], ["move"], ["move"], ["move"], ["move"], ["ranged_attack", "XKHO2"], ["ranged_attack", "XKHO2"], ["ranged_attack", "XKHO2"]]], "ranged": true}, {"sig": "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:3:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2", "invBodies": [[["tough"], ["tough"], ["move"], ["move"], ["move"], ["move"], ["move"], ["ranged_attack", "XKHO2"], ["ranged_attack", "XKHO2"], ["ranged_attack", "XKHO2"]], [["move"], ["move"], ["move"], ["move"], ["move"], ["heal", "XLHO2"], ["heal", "XLHO2"], ["heal", "XLHO2"], ["heal", "XLHO2"], ["heal", "XLHO2"]]], "ranged": true}, {"sig": "0:5:0:5:0:ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2|5:0:0:5:0:attack:UH+attack:UH+attack:UH+attack:UH+attack:UH", "invBodies": [[["move"], ["move"], ["move"], ["move"], ["move"], ["attack", "UH"], ["attack", "UH"], ["attack", "UH"], ["attack", "UH"], ["attack", "UH"]], [["move"], ["move"], ["move"], ["move"], ["move"], ["ranged_attack", "KHO2"], ["ranged_attack", "KHO2"], ["ranged_attack", "KHO2"], ["ranged_attack", "KHO2"], ["ranged_attack", "KHO2"]]], "ranged": true}];
const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Memory.rooms = s.Memory.rooms || {};
s.Game.time = 600000;
s.FIND_HOSTILE_STRUCTURES = s.FIND_HOSTILE_STRUCTURES || 108;
s.Game.map.findRoute = (from, to) => [{ room: to }];

const P = s.OuterInvaderPlan;
const dict = s.OuterInvaderDefense.simDict();
const sigKeys = Object.keys(dict);
assert.ok(sigKeys.length >= 50, "sim dictionary populated with >=50 verified group signatures, got " + sigKeys.length);

for (const sig of sigKeys) {
    const hasPR = sig.split("|").some(uk => Number(uk.split(":")[0]) === 0 && Number(uk.split(":")[1]) > 0);
    const expectedKind = hasPR ? "ranged" : "melee";
    let lastTier = 0;
    const list = dict[sig];
    assert.ok(Array.isArray(list) && list.length >= 1, "dict entry list non-empty for " + sig);
    for (const it of list) {
        assert.equal(it.kind, expectedKind, "kind obeys pure-RA rule for " + sig + " key=" + it.k);
        assert.ok(Array.isArray(it.body) && P.plainSpeed(it.body), "body has plain speed: " + it.k);
        assert.ok(P.cost(it.body) <= 12900, "body cost within RCL8 capacity: " + it.k);
        const br = it.b && Object.keys(it.b).length ? it.b : null;
        const tier = !br ? 0 : Object.keys(br).some(k => k.startsWith("X")) ? 2 : 1;
        assert.ok(tier >= lastTier, "dict entries ordered unboosted -> non-T3 -> T3 for " + sig);
        lastTier = tier;
    }
}

let boostStockEmpty = false;
s.StationLab.boostAble = () => !boostStockEmpty;
s.StationLab.generatorBoostResTask = () => { const a = [{ taskName: "boostCreepBodyPart" }]; a.head = function () { return this[0]; }; return a; };

for (const fx of fixtures) {
    if (!dict[fx.sig]) continue;
    const invaderCreeps = fx.invBodies.map((b, i) => ({
        id: "inv_fx_" + i, owner: { username: "Invader" }, ticksToLive: 1400, pos: { x: 20 + i, y: 20 },
        body: b.map(([t, m], j) => ({ type: t, hits: 100, ...(m ? { boost: m } : {}) })),
    }));
    const targetName = "E55S24", homeName = "E58S26";
    const roomObj = { name: targetName, getHostileCreeps: () => invaderCreeps, find: () => [], controller: undefined };
    const home = { name: homeName, my: true, getEnergyCapacityAvailable: () => 12900, energyAvailable: 12000, currentEnergyAvailable: 12000 };
    let spawned = [];
    s.StationHive.trySpawn = (h, rn, body, role, tasks) => {
        const name = "sp_" + (spawned.length + 1);
        spawned.push({ name, body: body.slice(), role, tasks });
        s.Game.creeps[name] = { name, room: { name: rn }, memory: { role, tasks } };
        return name;
    };
    const runOnce = () => {
        spawned = [];
        const mem = s.Memory.rooms[targetName] || (s.Memory.rooms[targetName] = {});
        mem.stationSources = { src1: { id: "src1", roomName: targetName, pathTime: 20, pathOriginRoom: homeName } };
        mem.outerInvaderOperation = { id: "op_" + s.Game.time + "_" + Math.random(), roster: invaderCreeps.map(c => c.id), until: s.Game.time + 2000, names: [], attempt: 1 };
        mem.outerCounterRetryMeta = undefined;
        s.Game._outerInvaderDefenseIntel = {};
        const res = s.OuterInvaderDefense.dispatch(targetName, home, roomObj, (data, extra) => [{ taskName: "outerDefense", roomName: targetName, ...extra }]);
        assert.ok(res && res.handled !== false, "dispatch handled for " + fx.sig);
        return { plan: mem.outerInvaderOperation.choice?.plan, sp: spawned.slice() };
    };
    boostStockEmpty = false;
    s.Game.time += 10;
    const r1 = runOnce();
    assert.ok(r1.plan, "plan chosen from dict for " + fx.sig);
    assert.equal(r1.plan.kind, fx.ranged ? "ranged" : "melee", "kind rule at dispatch for fixture");
    assert.equal(r1.plan.bodies.length, 1, "one invader wave maps to ONE body type (single body), sig=" + fx.sig);
    assert.ok(P.plainSpeed(r1.plan.bodies[0]), "chosen body has plain speed for " + fx.sig);
    const profs = invaderCreeps.map(c => P.profile(c));
    const refs = dict[fx.sig]
        .filter(it => (!it.b || !Object.keys(it.b).length) && P.cost(it.body) <= 12900)
        .map(it => it.body.length);
    const lp = P.legacyChoose(profs, 12900);
    if (lp && lp.bodies?.length === 1 && (!lp.boostRes || !Object.keys(lp.boostRes).length)) refs.push(lp.bodies[0].length);
    const hasUnboostedLib = P.candidates(profs, 12900).some(c => !c.boostRes && c.kind === (fx.ranged ? "ranged" : "melee"));
    const hasUnboostedOption = refs.length > 0 || hasUnboostedLib;
    if (refs.length) {
        const minRef = Math.min(...refs);
        assert.ok(r1.plan.bodies[0].length <= minRef,
            "chosen body <= smallest unboosted reference (" + r1.plan.bodies[0].length + " <= " + minRef + ") for " + fx.sig);
    }
    const br1 = r1.plan.boostRes && Object.keys(r1.plan.boostRes).length ? r1.plan.boostRes : null;
    if (br1) {
        assert.ok(r1.sp[0] && r1.sp[0].tasks.some(t => t.taskName === "boostCreepBodyPart"), "boosted plan adds boostCreepBodyPart task");
    } else if (r1.sp[0]) {
        assert.ok(!r1.sp[0].tasks.some(t => t.taskName === "boostCreepBodyPart"), "unboosted plan carries no boost task");
        assert.equal(s.Game.creeps[r1.sp[0].name].memory.requiredBoostRes, undefined, "requiredBoostRes not set on unboosted spawn");
    }

    // Stock completely empty: boosted plans are filtered by boostAble; if unboosted options exist they must be picked.
    boostStockEmpty = true;
    s.Game.time += 5;
    const r2 = runOnce();
    if (hasUnboostedOption) assert.ok(r2.plan, "unboosted plan chosen when boost stock empty for " + fx.sig);
    if (r2.plan) {
        assert.ok(!r2.plan.boostRes || !Object.keys(r2.plan.boostRes).length, "no boosted plan with empty boost stock for " + fx.sig);
        assert.ok(!r2.sp[0] || !r2.sp[0].tasks.some(t => t.taskName === "boostCreepBodyPart"), "zero boost tasks when stock empty");
    }
    boostStockEmpty = false;
}

console.log("test-outer-sim-dict ok (dict sigs=" + sigKeys.length + ")");
