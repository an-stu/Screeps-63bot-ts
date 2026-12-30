#!/usr/bin/env node
/**
 * 用户规则回归（2026-12-28，shard2 E51S25：10 部件无强化 1A1R1W Invader 被派了 50 部件 22A3H25M mu_22）：
 * 用户原话：「应该从小到大找啊，尽可能小能打过就行」「多怪不是一一对应派…就都派一只，我说的一一对应是一次出现的invader小队对应我们派一种体型」。
 *
 * 断言：
 *  1. E51S25 10 部件无强化 hybrid：无论 UH 缺货还是全强化可用，都派最小能过闸门的单只近战体型（≤15 部件，而非 50 部件 mu_22）。
 *  2. 单只无强化纯 RA：仍派最小远程 kiter（纯 RA 硬规则 kind=ranged 不破，且远小于 50 部件 ru_22）。
 *  3. 多怪小队（2 只无强化 hybrid）同样只派「一种体型的一只 defenser」（bodies.length === 1）；
 *     用户 2026-12-30 起优先加体型而不是强化：允许选更大的无强化体型，不再为小而强化。
 *  4. 出兵失败重试/兜底始终有界（绝不无限刷防）。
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

function groupKeyOf(units) {
    return (units || []).map((u) => {
        const bprov = (Array.isArray(u.boostProvenance) ? u.boostProvenance : []).map((p) => p.type + ":" + p.mineral).sort();
        return [u.a || 0, u.r || 0, u.h || 0, u.m || 0, u.workCount || 0, bprov.join("+")].join(":");
    }).sort().join("|");
}

let allSpawned = [];
let nextId = 1;
function makeWorld(invaderBodySpecs, targetName, homeName) {
    allSpawned = [];
    const invaderCreeps = invaderBodySpecs.map((parts, i) => ({
        id: "inv_" + targetName + "_" + (nextId++) + "_" + i,
        name: "invader_" + targetName + "_" + nextId + "_" + i,
        owner: { username: "Invader" },
        body: parts.map((t) => Array.isArray(t) ? { type: t[0], ...(t[1] ? { boost: t[1] } : {}), hits: 100 } : { type: t, hits: 100 }),
        ticksToLive: 1500,
        pos: { x: 20 + i, y: 20 },
    }));
    const roomObj = { name: targetName, getHostileCreeps: () => invaderCreeps, find: () => [], controller: undefined };
    const home = { name: homeName, my: true, getEnergyCapacityAvailable: () => 12900, energyAvailable: 12000, currentEnergyAvailable: 12000 };
    s.StationHive.trySpawn = (h, rn, body, role, tasks) => {
        const name = "def_" + targetName + "_" + (allSpawned.length + 1) + "_" + nextId;
        const c = { name, room: { name: rn }, memory: { role, tasks: tasks.map((t) => ({ ...t })) } };
        c.headTask = function () { return this.memory.tasks[0]; };
        s.Game.creeps[name] = c;
        allSpawned.push({ name, body: body.slice(), tasks: tasks.map((t) => t.taskName), role });
        return name;
    };
    return { invaderCreeps, roomObj, home };
}

function runOnce(targetName, home, roomObj, freshWave) {
    const mem = s.Memory.rooms[targetName] || (s.Memory.rooms[targetName] = {});
    if (!mem.stationSources) {
        mem.stationSources = { src1: { id: "src1", roomName: targetName, pathTime: 20, pathOriginRoom: home.name } };
    }
    if (freshWave) {
        mem.outerInvaderOperation = {
            id: targetName + ":" + s.Game.time + "_" + Math.floor(Math.random() * 1e6),
            roster: roomObj.getHostileCreeps().map((c) => c.id), until: s.Game.time + 1500, names: [], attempt: 1,
        };
        mem.outerCounterRetryMeta = undefined;
    }
    s.Game._outerInvaderDefenseIntel = {};
    const res = D.dispatch(targetName, home, roomObj, (data, extra) => [{ taskName: "outerDefense", roomName: targetName, ...extra }]);
    assert.ok(res && res.handled !== false, "dispatch handled");
    return s.Memory.rooms[targetName];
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

const e51Body = ["tough", "tough", "move", "move", "move", "move", "ranged_attack", "work", "attack", "move"];

test("1. E51S25 10部件无强化 hybrid：单只近战体型、≤15部件、<1500能量（UH缺货与全强化可用都一样小）", () => {
    for (const [mode, boostFn] of [["UH缺货", (room, br) => !Object.keys(br || {}).some((k) => k === "UH" || k === "UH2O")], ["全强化可用", () => true]]) {
        s.Game.time = mode === "UH缺货" ? 700000 : 700100;
        const target = "E51S25_t1_" + (mode === "UH缺货" ? "a" : "b"), homeName = "E51S26";
        const w = makeWorld([e51Body], target, homeName);
        s.StationLab.boostAble = boostFn;
        const mem = runOnce(target, w.home, w.roomObj, true);
        const plan = mem.outerInvaderOperation.choice.plan;
        assert.ok(plan, mode + " plan chosen");
        assert.equal(plan.kind, "melee", mode + ": non-pure-RA hybrid sends melee");
        assert.equal(plan.bodies.length, 1, mode + ": 一波小队只对应一种体型的一只 defenser");
        assert.ok(plan.bodies[0].length <= 15, mode + ": body parts <=15, got " + plan.bodies[0].length + " (" + plan.key + ")");
        assert.ok(P.cost(plan.bodies[0]) < 1500, mode + ": body cost <1500, got " + P.cost(plan.bodies[0]));
        assert.equal(allSpawned.length, 1, mode + ": exactly one defenser spawned");
        assert.deepEqual(Array.from(allSpawned[0].body), Array.from(plan.bodies[0]), "spawned body equals plan body");
    }
});

test("2. 单只无强化纯 RA：仍派最小无强化远程 kiter（kind=ranged、无强化、远小于 50 部件 ru_22）", () => {
    s.Game.time = 701000;
    let chosenBody = null, sigUsed = null;
    for (const r of [2, 3, 4, 5]) {
        const parts = [...Array(5).fill("move"), ...Array(r).fill("ranged_attack")];
        const probe = [{ id: "probe", body: parts.map((t) => ({ type: t, hits: 100 })), ticksToLive: 1500, owner: { username: "Invader" } }];
        const gk = groupKeyOf(probe.map((c) => P.profile(c)));
        const hasUnboostedDict = (dict[gk] || []).some((it) => !it.b || !Object.keys(it.b).length);
        if (!hasUnboostedDict) { chosenBody = parts; sigUsed = gk; break; }
    }
    assert.ok(chosenBody, "found small pure-RA sig without unboosted dict entry");
    const target = "E56S26_min_t2", homeName = "E58S26";
    const w = makeWorld([chosenBody], target, homeName);
    s.StationLab.boostAble = () => false;
    const mem = runOnce(target, w.home, w.roomObj, true);
    const plan = mem.outerInvaderOperation.choice.plan;
    assert.ok(plan, "pure-RA plan chosen (" + sigUsed + ")");
    assert.equal(plan.kind, "ranged", "pure-RA hard rule: ranged only");
    assert.equal(plan.bodies.length, 1, "single defenser body");
    assert.ok(!plan.boostRes || !Object.keys(plan.boostRes).length, "unboosted kiter with empty boost stock");
    assert.ok(plan.bodies[0].length < 35, "kiter body much smaller than 50-part ru_22, got " + plan.bodies[0].length + " (" + plan.key + ")");
    assert.ok(!allSpawned[0].tasks.includes("boostCreepBodyPart"), "no boost task");
});

test("3. 多怪小队（2只无强化 hybrid）：仍只派一种体型的一只；优先加体型而非强化（选30部件无强化而非20部件强化）", () => {
    s.Game.time = 702000;
    const target = "E57S25_min_t3", homeName = "E58S26";
    const w = makeWorld([e51Body, e51Body], target, homeName);
    // Allow T3 XUH2O/XLHO2 and T1 etc. except UH/UH2O to mimic partial stock; smallest viable melee is <=20 parts (m3_8 is 20 parts)
    s.StationLab.boostAble = (room, br) => !Object.keys(br || {}).some((k) => k === "UH" || k === "UH2O");
    const mem = runOnce(target, w.home, w.roomObj, true);
    const plan = mem.outerInvaderOperation.choice.plan;
    assert.ok(plan, "multi-invader wave plan chosen");
    assert.equal(plan.kind, "melee", "non-pure-RA group kind melee");
    assert.equal(plan.bodies.length, 1, "wave corresponds to ONE body type (not 1-per-enemy multi-body plan)");
    assert.ok(!plan.boostRes || !Object.keys(plan.boostRes).length, "prefer larger unboosted body over 20-part boosted plan, got " + plan.key);
    assert.ok(plan.bodies[0].length <= 35, "unboosted body reasonable size, got " + plan.bodies[0].length + " (" + plan.key + ")");
    assert.ok(!allSpawned[0].tasks.includes("boostCreepBodyPart"), "no boost task when unboosted body can win");
});

test("4. 出兵失败后的重试/兜底始终有界，绝不无限刷防", () => {
    s.Game.time = 703000;
    const target = "E51S25_min_t4", homeName = "E51S26";
    const w = makeWorld([e51Body], target, homeName);
    s.StationLab.boostAble = () => false;
    let mem = runOnce(target, w.home, w.roomObj, true);
    for (let i = 0; i < 12; i++) {
        const cur = mem.outerInvaderOperation;
        if (cur && cur.names.length) {
            cur.result = "retreated";
            cur.resultAt = s.Game.time - 60;
            for (const nm of cur.names) if (s.Game.creeps[nm]) s.Game.creeps[nm].memory.tasks = [{ taskName: "recycleCreep" }];
        }
        s.Game.time += 60;
        for (const c of w.invaderCreeps) c.ticksToLive = Math.max(100, 1500 - (s.Game.time - 703000));
        mem = runOnce(target, w.home, w.roomObj, false);
    }
    assert.ok(allSpawned.length <= 6, "total spawned defensers bounded (no infinite respawn), got " + allSpawned.length);
});

test("5. E42S29 强化 hybrid（GO/KO/ZH/UH）：选最小无强化近战（≤12部件），绝不强化/不等boost", () => {
    s.Game.time = 704000;
    const target = "E42S29_min_t5", homeName = "E41S29";
    const invBody = [["tough", "GO"], ["tough", "GO"], ["move", null], ["move", null], ["move", null],
        ["move", null], ["ranged_attack", "KO"], ["work", "ZH"], ["attack", "UH"], ["move", null]];
    const w = makeWorld([invBody], target, homeName);
    s.StationLab.boostAble = () => true;
    const mem = runOnce(target, w.home, w.roomObj, true);
    const plan = mem.outerInvaderOperation.choice.plan;
    assert.ok(plan, "boosted hybrid plan chosen");
    assert.equal(plan.kind, "melee", "non-pure-RA boosted hybrid sends melee");
    assert.equal(plan.bodies.length, 1, "single defenser body");
    assert.ok(!plan.boostRes || !Object.keys(plan.boostRes).length, "unboosted plan for boosted invader (no boostRes)");
    assert.ok(plan.bodies[0].length <= 12, "minimal body <=12 parts, got " + plan.bodies[0].length + " (" + plan.key + ")");
    assert.ok(plan.bodies[0].filter((p) => p === "move").length >= plan.bodies[0].filter((p) => p !== "move").length, "plain speed");
    assert.ok(allSpawned.length === 1 && !allSpawned[0].tasks.includes("boostCreepBodyPart"), "no boost task spawned");
    assert.equal(s.Game.creeps[allSpawned[0].name].memory.requiredBoostRes, undefined, "requiredBoostRes unset");
    assert.deepEqual(Array.from(allSpawned[0].body), Array.from(plan.bodies[0]), "spawned body equals plan body");
});


test("6. E51S27 强化 RA+hybrid 小队：非强化 kiter 自身 HEAL 覆盖敌方总远程输出（不靠强化/不被磨掉武器）", () => {
    s.Game.time = 704000;
    const mkInv = (id, parts) => ({
        id, owner: { username: "Invader" }, ticksToLive: 1500, pos: { x: 20, y: 20, roomName: "E51S27" },
        body: parts.map((p) => Array.isArray(p)
            ? { type: p[0], ...(p[1] ? { boost: p[1] } : {}), hits: 100 }
            : { type: p, hits: 100 }),
    });
    const p1 = P.profile(mkInv("inv_1", [
        ["ranged_attack", "KO"], ["ranged_attack", "KO"], ["ranged_attack", "KO"],
        ["tough", "GO"], ["tough", "GO"], ...Array(5).fill("move"),
    ]));
    const p2 = P.profile(mkInv("inv_2", [
        ["attack", "UH"], ["ranged_attack", "KO"], ["tough", "GO"], ["tough", "GO"], ["work", "ZH"],
        ...Array(5).fill("move"),
    ]));
    const plan = P.legacyChoose([p1, p2], 12900);
    assert.ok(plan, "E51S27 wave plan generated");
    assert.equal(plan.kind, "ranged");
    assert.equal(plan.key, "boosted-hybrid-pair-kiter");
    assert.equal(plan.verifiedCounter, true, "new kiting/heal plan is sim-verified");
    assert.ok(!plan.boostRes || !Object.keys(plan.boostRes).length, "unboosted kiter, no boost task");
    const body = plan.bodies[0];
    const heal = body.filter((x) => x === "heal").length;
    const move = body.filter((x) => x === "move").length;
    const ra = body.filter((x) => x === "ranged_attack").length;
    const totalRanged = p1.ranged + p2.ranged;
    assert.ok(heal * 12 >= totalRanged, "HEAL*12 covers enemy ranged dps: " + heal * 12 + " >= " + totalRanged);
    assert.equal(move, ra + heal, "RA+HEAL=MOVE speed tie");
    assert.ok(body.length <= 26, "minimal sustained body, got " + body.length);
    assert.ok(plan.rounds <= 60, "fight <=60 rounds, got " + plan.rounds);
});


test("7. E51S27 完整强化小队 dispatch：同部件数优先可持续无强化 kiter（HEAL 覆盖敌方远程），不排强化任务", () => {
    s.Game.time = 705000;
    const target = "E51S27_min_t7", homeName = "E51S26";
    const e1 = [
        ["ranged_attack", "KO"], ["ranged_attack", "KO"], ["ranged_attack", "KO"],
        ["tough", "GO"], ["tough", "GO"], ...Array(5).fill("move"),
    ];
    const e2 = [
        ["attack", "UH"], ["ranged_attack", "KO"], ["tough", "GO"], ["tough", "GO"], ["work", "ZH"],
        ...Array(5).fill("move"),
    ];
    const w = makeWorld([e1, e2], target, homeName);
    s.StationLab.boostAble = () => true;
    const mem = runOnce(target, w.home, w.roomObj, true);
    const plan = mem.outerInvaderOperation.choice.plan;
    assert.ok(plan, "dispatch chose a plan");
    assert.equal(plan.kind, "ranged");
    assert.equal(plan.key, "boosted-hybrid-pair-kiter", "sustained unboosted kiter selected");
    assert.ok(!plan.boostRes || !Object.keys(plan.boostRes).length, "no boost resource requested");
    const body = plan.bodies[0];
    const heal = body.filter((x) => x === "heal").length;
    assert.ok(heal >= 7, "HEAL*12 >= 80 enemy ranged dps, got " + heal);
    assert.equal(allSpawned.length, 1, "one defenser spawned");
    assert.ok(!allSpawned[0].tasks.includes("boostCreepBodyPart"), "no boost task queued");
});


test("8. 纯治疗 Invader 波：优先派更大的无强化近战而非 T1/T3 强化（≤60 回合且无 boost 任务）", () => {
    s.Game.time = 706000;
    const target = "E59S26_min_t8", homeName = "E58S26";
    const healer = [...Array(5).fill("move"), ...Array(5).fill("heal")];
    const w = makeWorld([healer, healer], target, homeName);
    s.StationLab.boostAble = () => true;
    const mem = runOnce(target, w.home, w.roomObj, true);
    const plan = mem.outerInvaderOperation.choice.plan;
    assert.ok(plan, "healer wave plan chosen");
    assert.equal(plan.kind, "melee");
    assert.equal(plan.key, "unboosted-healer-melee");
    assert.ok(!plan.boostRes || !Object.keys(plan.boostRes).length, "no boost on healer counter");
    assert.ok(plan.bodies[0].length >= 10 && plan.bodies[0].length <= 35, "body size reasonable, got " + plan.bodies[0].length);
    assert.ok(plan.rounds <= 60, "rounds <=60");
    assert.ok(!allSpawned[0].tasks.includes("boostCreepBodyPart"), "no boost task queued");
});

console.log(`test-minimal-unboosted-defenser: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
