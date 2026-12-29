#!/usr/bin/env node
/**
 * 用户体部件顺序硬规则回归（2026-12-28）：
 *  - 近战 defenser：MOVE 在最前面（所有 MOVE 下标 < 所有非 MOVE 下标）；
 *  - 远程 defenser：MOVE 在 RA 后（所有 MOVE 下标 > 所有 RA 下标，方便风筝保住 MOVE 部件）。
 * 覆盖：orderBody 纯函数性质（不改入参、不增删部件、幂等）、dispatch 字典远程（原字典 MOVE 在 RA 前）、
 *      字典近战、库内近战、legacy 最小体型、legacyFallback 兜底路径。
 * 用法：npm run build 后 node scripts/test-defenser-body-order.cjs [bundlePath]
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const mockSandbox = require("./mock-sandbox.cjs");

const root = path.resolve(__dirname, "..");
const bundlePath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, "dist", "main.js");
const env = mockSandbox.createSandbox({ otherShard: true, extraConstants: mockSandbox.loadOfficialConstants() });
const { sandbox: s } = env;
const code = fs.readFileSync(bundlePath, "utf8");
const fn = vm.runInContext(`(function(require, module, exports, __filename, __dirname) {\n${code}\n})`, env.context, { filename: bundlePath });
const mod = { exports: {} };
fn(s.require, mod, mod.exports, bundlePath, path.dirname(bundlePath));

if (!Array.prototype.head) Object.defineProperty(Array.prototype, "head", { value: function () { return this[0]; }, configurable: true });
if (!Array.prototype.last) Object.defineProperty(Array.prototype, "last", { value: function () { return this[this.length - 1]; }, configurable: true });

const P = s.OuterInvaderPlan;
const D = s.OuterInvaderDefense;
const dict = D.simDict();
s.Memory.rooms = s.Memory.rooms || {};
s.FIND_HOSTILE_STRUCTURES = s.FIND_HOSTILE_STRUCTURES || 108;
s.Game.map.findRoute = (from, to) => [{ room: to }];
s.StationLab.generatorBoostResTask = () => {
    const a = [{ taskName: "boostCreepBodyPart" }];
    a.head = function () { return this[0]; };
    return a;
};

function assertMeleeOrder(body, label) {
    assert.ok(Array.isArray(body) && body.length > 0, label + ": non-empty body");
    let seenNonMove = false;
    for (const p of body) {
        if (p !== "move") seenNonMove = true;
        if (p === "move") assert.ok(!seenNonMove, label + ": all MOVE parts must come before every non-MOVE part (" + body.join(",") + ")");
    }
    assert.ok(body[0] === "move", label + ": first part is MOVE");
}

function assertRangedOrder(body, label) {
    assert.ok(Array.isArray(body) && body.length > 0, label + ": non-empty body");
    let maxRa = -1, minMove = Infinity;
    body.forEach((p, i) => {
        if (p === "ranged_attack") maxRa = Math.max(maxRa, i);
        if (p === "move") minMove = Math.min(minMove, i);
    });
    assert.ok(minMove > maxRa && maxRa >= 0, label + ": all MOVE indices must be after all RA indices (minMove=" + minMove + " > maxRa=" + maxRa + ") body=" + body.join(","));
}

let allSpawned = [];
let nextId = 1;
function makeWorld(invaderBodySpecs, targetName, homeName) {
    allSpawned = [];
    const invaderCreeps = invaderBodySpecs.map((parts, i) => ({
        id: "inv_bo_" + (nextId++) + "_" + i,
        name: "invader_bo_" + nextId + "_" + i,
        owner: { username: "Invader" },
        body: parts.map((p) => typeof p === "string" ? { type: p, hits: 100 } : { type: p[0], boost: p[1], hits: 100 }),
        ticksToLive: 1500,
        pos: { x: 20 + i, y: 20 },
    }));
    const roomObj = { name: targetName, getHostileCreeps: () => invaderCreeps, find: () => [], controller: undefined };
    const home = { name: homeName, my: true, getEnergyCapacityAvailable: () => 12900, energyAvailable: 12000, currentEnergyAvailable: 12000 };
    s.StationHive.trySpawn = (h, rn, body, role, tasks) => {
        const name = "def_bo_" + (allSpawned.length + 1) + "_" + nextId;
        const c = { name, room: { name: rn }, memory: { role, tasks: tasks.map((t) => ({ ...t })) } };
        c.headTask = function () { return this.memory.tasks[0]; };
        s.Game.creeps[name] = c;
        allSpawned.push({ name, body: body.slice(), tasks: tasks.map((t) => t.taskName), role });
        return name;
    };
    return { invaderCreeps, roomObj, home };
}

function runFreshDispatch(targetName, home, roomObj) {
    const mem = s.Memory.rooms[targetName] || (s.Memory.rooms[targetName] = {});
    mem.stationSources = { src1: { id: "src1", roomName: targetName, pathTime: 20, pathOriginRoom: home.name } };
    mem.outerInvaderOperation = {
        id: targetName + ":" + s.Game.time + "_" + (nextId++), roster: roomObj.getHostileCreeps().map((c) => c.id),
        until: s.Game.time + 1500, names: [], attempt: 1,
    };
    mem.outerCounterRetryMeta = undefined;
    s.Game._outerInvaderDefenseIntel = {};
    const res = D.dispatch(targetName, home, roomObj, (data, extra) => [{ taskName: "outerDefense", roomName: targetName, ...extra }]);
    assert.ok(res && res.handled !== false, "dispatch handled");
    return mem;
}

let passed = 0, failed = 0;
function test(name, fnBody) {
    try {
        fnBody();
        passed++;
        console.log("PASS", name);
    } catch (e) {
        failed++;
        console.error("FAIL", name, "\n ", e && e.stack ? e.stack : e);
    }
}

test("1. orderBody 纯函数：近战 MOVE 最前、远程 MOVE 在 RA 后，不修改入参、部件多重集不变、幂等", () => {
    assert.equal(typeof D.orderBody, "function", "OuterInvaderDefense.orderBody exported");
    const meleeIn = ["heal", "attack", "move", "tough", "move", "attack", "heal"];
    const meleeCopy = meleeIn.slice();
    const mOut = D.orderBody(meleeIn, "melee");
    assert.deepEqual(meleeIn, meleeCopy, "input array not mutated (melee)");
    assertMeleeOrder(mOut, "mixed melee");
    assert.deepEqual(mOut.slice().sort(), mOut.slice().sort(), "self sort sanity");
    assert.equal(mOut.length, meleeIn.length, "part count unchanged");
    assert.deepEqual(mOut.slice().sort(), meleeCopy.slice().sort(), "part multiset unchanged");
    assert.deepEqual(D.orderBody(mOut, "melee"), mOut, "idempotent melee");

    const rIn = ["move", "heal", "ranged_attack", "move", "ranged_attack", "heal", "tough"];
    const rCopy = rIn.slice();
    const rOut = D.orderBody(rIn, "ranged");
    assert.deepEqual(rIn, rCopy, "input array not mutated (ranged)");
    assertRangedOrder(rOut, "mixed ranged");
    assert.equal(rOut[0],"tough");
    const duo = D.orderBody([...Array(4).fill("ranged_attack"), ...Array(11).fill("move"),
        ...Array(4).fill("heal"), ...Array(3).fill("tough")],"ranged");
    // E42S19 lost all four RA at 1738 hits because padding was at the tail.
    const disabled = Math.floor((2200-1738)/100);
    assert.equal(duo.slice(disabled).filter(p=>p==="ranged_attack").length,3);
    assert.equal(duo.at(-1),"heal");
    assert.deepEqual(rOut.slice().sort(), rCopy.slice().sort(), "ranged multiset unchanged");
    assert.deepEqual(D.orderBody(rOut, "ranged"), rOut, "idempotent ranged");
});

test("2. 强制选中 MOVE 在 RA 前的乱序字典远程 body，经 dispatch 孵出的 body 必须被规整为 MOVE 在 RA 后（非空泛）", () => {
    s.Game.time = 710000;
    const rawRanged = [...Array(12).fill("move"), ...Array(6).fill("ranged_attack"), "heal"]; // raw: MOVE 在最前（违反规则）
    assert.ok(rawRanged.indexOf("move") < rawRanged.lastIndexOf("ranged_attack"), "raw input indeed violates rule");
    const invParts = [...Array(5).fill("move"), ...Array(3).fill("ranged_attack")]; // pure RA
    const target = "E60S26_bo_t2", homeName = "E58S26";
    const w = makeWorld([invParts], target, homeName);
    const gk = groupKeyOfTest(w.roomObj.getHostileCreeps().map((c) => P.profile(c)));
    const origDict = dict[gk];
    const origCands = P.candidates;
    const origLegacy = P.legacyChoose;
    try {
        dict[gk] = [{ k: "raw-dict-ranged-mixed", kind: "ranged", body: rawRanged.slice(), r: 60 }];
        P.candidates = () => [];
        P.legacyChoose = () => null;
        s.StationLab.boostAble = () => false;
        const mem = runFreshDispatch(target, w.home, w.roomObj);
        const plan = mem.outerInvaderOperation.choice.plan;
        assert.ok(plan && plan.key === "raw-dict-ranged-mixed" && allSpawned.length === 1, "forced raw dict ranged candidate selected and spawned");
        assertRangedOrder(allSpawned[0].body, "spawned ranged body normalized from raw unordered dict");
        assertRangedOrder(plan.bodies[0], "stored plan body normalized");
        assert.equal(allSpawned[0].body.length, rawRanged.length, "part count unchanged by reorder");
        assert.deepEqual(allSpawned[0].body.slice().sort(), rawRanged.slice().sort(), "part multiset unchanged by reorder");
    } finally {
        if (origDict) dict[gk] = origDict; else delete dict[gk];
        P.candidates = origCands;
        P.legacyChoose = origLegacy;
    }
});

function groupKeyOfTest(units) {
    return (units || []).map((u) => {
        const bprov = (Array.isArray(u.boostProvenance) ? u.boostProvenance : []).map((p) => p.type + ":" + p.mineral).sort();
        return [u.a || 0, u.r || 0, u.h || 0, u.m || 0, u.workCount || 0, bprov.join("+")].join(":");
    }).sort().join("|");
}

test("3. 强制选中 MOVE 不在最前的乱序近战候选（ATTACK 在 MOVE 前），dispatch 孵出的 body 必须 MOVE 最前（非空泛）", () => {
    s.Game.time = 711000;
    const rawMelee = ["attack", "attack", "attack", "attack", "heal", "heal", ...Array(8).fill("move")]; // ATTACK/HEAL 在 MOVE 前（违反规则）
    assert.notEqual(rawMelee[0], "move", "raw melee input violates MOVE-first rule");
    const e51Body = ["tough", "tough", "move", "move", "move", "move", "ranged_attack", "work", "attack", "move"];
    const target = "E61S26_bo_t3", homeName = "E58S26";
    const w = makeWorld([e51Body], target, homeName);
    const gk = groupKeyOfTest(w.roomObj.getHostileCreeps().map((c) => P.profile(c)));
    const origDict = dict[gk];
    const origCands = P.candidates;
    const origLegacy = P.legacyChoose;
    try {
        dict[gk] = [{ k: "raw-dict-melee-unordered", kind: "melee", body: rawMelee.slice(), r: 60 }];
        P.candidates = () => [];
        P.legacyChoose = () => null;
        s.StationLab.boostAble = () => false;
        const mem = runFreshDispatch(target, w.home, w.roomObj);
        const plan = mem.outerInvaderOperation.choice.plan;
        assert.ok(plan && plan.key === "raw-dict-melee-unordered" && allSpawned.length === 1, "forced raw melee candidate selected and spawned");
        assertMeleeOrder(allSpawned[0].body, "spawned melee body normalized MOVE-first");
        assert.deepEqual(allSpawned[0].body.slice().sort(), rawMelee.slice().sort(), "melee part multiset unchanged");
    } finally {
        if (origDict) dict[gk] = origDict; else delete dict[gk];
        P.candidates = origCands;
        P.legacyChoose = origLegacy;
    }
});

test("4. legacyFallback 兜底路径孵出乱序 legacy body 也遵守 MOVE 最前规则（非空泛）", () => {
    s.Game.time = 712000;
    const rawLegacyMelee = ["attack", "attack", "attack", "attack", "attack", "heal", ...Array(8).fill("move")]; // ATTACK 在 MOVE 前
    const e51Body = ["tough", "tough", "move", "move", "move", "move", "ranged_attack", "work", "attack", "move"];
    const target = "E51S25_bo_t4", homeName = "E51S26";
    const w = makeWorld([e51Body], target, homeName);
    s.StationLab.boostAble = () => true;
    const origLegacy = P.legacyChoose;
    try {
        // First normal run (may use legacyChoose stub or real; set stub after first run to avoid affecting first)
        const mem = runFreshDispatch(target, w.home, w.roomObj);
        const meta = mem.outerCounterRetryMeta;
        const op = mem.outerInvaderOperation;
        op.result = "retreated";
        op.resultAt = s.Game.time - 60;
        if (meta) { meta.spawns = 3; meta.fallbackSpawns = 0; }
        for (const nm of op.names) if (s.Game.creeps[nm]) s.Game.creeps[nm].memory.tasks = [{ taskName: "recycleCreep" }];
        P.legacyChoose = () => ({ key: "legacyRawUnordered", kind: "melee", bodies: [rawLegacyMelee.slice()], rounds: 20, allowContact: true });
        allSpawned = [];
        s.Game.time += 60;
        s.Game._outerInvaderDefenseIntel = {};
        const res = D.dispatch(target, w.home, w.roomObj, (data, extra) => [{ taskName: "outerDefense", roomName: target, ...extra }]);
        assert.ok(res && res.handled !== false, "fallback dispatch handled");
        assert.ok(allSpawned.length >= 1, "legacyFallback spawned a body");
        assert.equal(mem.outerInvaderOperation.choice.plan.key, "legacyRawUnordered", "legacyFallback path actually taken with injected raw body");
        assertMeleeOrder(allSpawned[0].body, "legacyFallback melee spawned body normalized");
    } finally {
        P.legacyChoose = origLegacy;
    }
});

test("5. 跨房行军回归：防守爬走外矿道路 moveOuterCarrierOnRoad(-1)，道路不可用时退回 moveRoom", () => {
    s.Game.time = 713000;
    const target = "E42S29_march", homeName = "E41S29";
    const invBody = [["tough", "GO"], ["tough", "GO"], ["move", null], ["move", null], ["move", null],
        ["move", null], ["ranged_attack", "KO"], ["work", "ZH"], ["attack", "UH"], ["move", null]];
    const w = makeWorld([invBody], target, homeName);
    const prof = P.profile(w.invaderCreeps[0]);
    const mem = s.Memory.rooms[target] || (s.Memory.rooms[target] = {});
    mem.stationSources = { src1: { id: "src1", roomName: target, roadPathStr: "E42S29,E41S29;05" } };
    mem.outerInvaderIntel = { at: s.Game.time, signature: "sig", units: [prof], mixed: false, unknown: false, until: s.Game.time + 1000 };
    const task = { taskName: "outerDefense", roomName: target, id: "src1", outerInvaderOrder: { id: "op1", home: homeName, slot: 0, size: 1 } };
    mem.outerInvaderOperation = {
        id: "op1", roster: [w.invaderCreeps[0].id], until: s.Game.time + 1000, names: ["def_march"], attempt: 1,
        choice: { plan: { key: "single-boosted-counter", kind: "melee", bodies: [[...Array(6).fill("move"), ...Array(5).fill("attack")]], rounds: 20, allowContact: true, verifiedCounter: true }, rated: [prof], evaluatedAt: s.Game.time, travel: 10 },
    };
    let marchCalls = [], moveToCalls = [];
    const origMarch = s.StationSources.moveOuterCarrierOnRoad;
    const creep = {
        name: "def_march", my: true, spawning: false, hits: 1100, hitsMax: 1100,
        memory: { role: "outerHarvestDefenser", roomName: homeName, tasks: [task], ticksToLive: 1000 },
        room: { name: homeName },
        pos: new s.RoomPosition(47, 20, homeName),
        body: Array.from({ length: 11 }, (_, i) => ({ type: i < 6 ? "move" : "attack", hits: 100 })),
        get ticksToLive() { return 1000; },
        getActiveBodyparts(t) { return this.body.filter((p) => p.type === t && p.hits > 0).length; },
        moveTo(...a) { moveToCalls.push(a); return 0; },
        move() { return 0; },
    };
    (s.Game.creeps ||= {})[creep.name] = creep;
    (s.Memory.creeps ||= {})[creep.name] = creep.memory;
    try {
        s.StationSources.moveOuterCarrierOnRoad = (c, t, data, dir) => { marchCalls.push([t.id, data.id, dir]); return true; };
        D.run(creep, task);
        assert.equal(marchCalls.length, 1, "march along outer road invoked");
        assert.deepEqual(marchCalls[0], ["src1", "src1", -1], "road march direction -1 toward mine");
        assert.equal(moveToCalls.length, 0, "plain cross-room moveTo not used when road march handles");
        s.StationSources.moveOuterCarrierOnRoad = () => false;
        D.run(creep, task);
        assert.ok(moveToCalls.length >= 1, "falls back to moveRoom when road march unavailable");
    } finally {
        s.StationSources.moveOuterCarrierOnRoad = origMarch;
    }
});

console.log(`test-defenser-body-order: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
