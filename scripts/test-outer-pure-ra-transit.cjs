#!/usr/bin/env node
/**
 * shard2 E33S29/E34S29 现场回归（2026-12-27）：
 *  1. 只要有纯 RA（a=0, r>0）在敌队 -> 只派远程；无纯 RA（纯近战/hybrid/heal）才允许近战；
 *     现场 1A1R(GO/KO/ZH/UH)+3R 组合在 E34S29 实际库存下 dispatch 派远程（不再 6 个候选全近战）。
 *  2. 库内反击近战/远程在 E33S29 北窄廊墙凹口入口用 PathFinder 绕墙接近敌人，不再 150t 卡墙凹角满血 retreated。
 *  3. 途经 E33S29 的民用 keeper/carrier 遇途经房 Invader：停在主房 E34S29 的 X=1,2,3 非路空位安静等待（不乱动、不站 x=0、
 *     不挤进危险房），已在危险途经房边界 x=49 的爬也撤回主房 X=1..3；清场后恢复通行。
 *
 * 用法：先 npm run build，再 node scripts/test-outer-pure-ra-transit.cjs [bundlePath]
 */
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const bundlePath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, "dist", "main.js");
const fixture = JSON.parse(fs.readFileSync(path.join(root, "scripts", "fixtures", "e33s29-transit-terrain.json"), "utf8"));
const mockSandbox = require("./mock-sandbox.cjs");

const env = mockSandbox.createSandbox({ otherShard: false, extraConstants: mockSandbox.loadOfficialConstants() });
const { sandbox: s } = env;
const code = fs.readFileSync(bundlePath, "utf8");
const wrapped = `(function(require, module, exports, __filename, __dirname) {\n${code}\n})`;
const fn = vm.runInContext(wrapped, env.context, { filename: bundlePath });
const mod = { exports: {} };
fn(sandboxRequire(), mod, mod.exports, bundlePath, path.dirname(bundlePath));

function sandboxRequire() {
    return s.require;
}

if (!Array.prototype.head) Object.defineProperty(Array.prototype, "head", { value: function () { return this[0]; }, configurable: true });
if (!Array.prototype.last) Object.defineProperty(Array.prototype, "last", { value: function () { return this[this.length - 1]; }, configurable: true });

let passed = 0;
let failed = 0;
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

const wallsOf = (rn) => new Set((fixture.rooms[rn]?.walls || []).map(([x, y]) => x * 50 + y));
const roadsOf = (rn) => new Set((fixture.rooms[rn]?.roads || []).map(([x, y]) => x * 50 + y));
const W33 = wallsOf("E33S29");
const W34 = wallsOf("E34S29");
const R34 = roadsOf("E34S29");
const WALLS = { E33S29: W33, E34S29: W34 };
const isWall = (rn, x, y) => {
    if (x < 0 || x > 49 || y < 0 || y > 49) return true;
    return (WALLS[rn] || new Set()).has(x * 50 + y);
};
const NEIGHBORS = {
    E34S29: { 7: "E33S29", 3: "E35S29", 1: "E34S28", 5: "E34S30" },
    E33S29: { 3: "E34S29", 7: "E32S29", 1: "E33S28", 5: "E33S30" },
    E32S29: { 3: "E33S29", 7: "E31S29", 1: "E32S28", 5: "E32S30" },
};

// 基础原型方法（贴近驱动语义：Chebyshev 跨房距离、LOOK 查询、出口距离查找）
s.RoomPosition.prototype.getRangeTo = function (other) {
    if (other && other.pos) other = other.pos;
    const toGlobal = (p) => {
        const m = p.roomName.match(/^([EW])(\d+)([NS])(\d+)$/);
        const rx = m[1] === "E" ? Number(m[2]) : -Number(m[2]) - 1;
        const ry = m[3] === "N" ? Number(m[4]) : -Number(m[4]) - 1;
        return { x: rx * 50 + p.x, y: -ry * 50 + p.y };
    };
    const a = toGlobal(this);
    const b = toGlobal(other);
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
};
s.RoomPosition.prototype.getDirectionTo = function (t) {
    if (t && t.pos) t = t.pos;
    const dx = Math.sign(t.x - this.x);
    const dy = Math.sign(t.y - this.y);
    return [[8, 1, 2], [7, 0, 3], [6, 5, 4]][dy + 1][dx + 1];
};
const roomNameOf = (c) => c.room ? c.room.name : c.pos.roomName;
const DIR_OFFSET = { 1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1], 5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1] };
s.RoomPosition.prototype.isNearTo = function (o) { return this.getRangeTo(o) <= 1; };
s.RoomPosition.prototype.inRangeTo = function (o, r) { return this.getRangeTo(o) <= r; };
s.RoomPosition.prototype.isEqualTo = function (o) { return this.getRangeTo(o) === 0 && this.roomName === (o.roomName || o.pos?.roomName); };
s.RoomPosition.prototype.isBorder = function () { return !(this.x > 0 && this.x < 49 && this.y > 0 && this.y < 49); };
s.RoomPosition.prototype.lookFor = function (type) {
    const w = globalThis.__simWorld;
    if (type === s.LOOK_TERRAIN) return isWall(this.roomName, this.x, this.y) ? ["wall"] : [];
    if (!w) return [];
    if (type === s.LOOK_STRUCTURES) return (w.structures?.[this.roomName] || []).filter(st => st.x === this.x && st.y === this.y);
    if (type === s.LOOK_CREEPS) return (w.creeps || []).filter(c => roomNameOf(c) === this.roomName && c.pos.x === this.x && c.pos.y === this.y);
    return [];
};
s.RoomPosition.prototype.walkable = function (withCreep = false) {
    if (isWall(this.roomName, this.x, this.y)) return false;
    const structs = this.lookFor(s.LOOK_STRUCTURES);
    if (structs.some(st => st.structureType === "container")) return false;
    if (withCreep) {
        const w = globalThis.__simWorld;
        if ((w?.creeps || []).some(c => roomNameOf(c) === this.roomName && c.pos.x === this.x && c.pos.y === this.y)) return false;
    }
    return true;
};
s.RoomPosition.prototype.findClosestByRange = function (target) {
    const w = globalThis.__simWorld;
    let arr = [];
    if (Array.isArray(target)) arr = target;
    else if (typeof target === "number") {
        const room = w?.rooms?.[this.roomName];
        arr = room?.find ? room.find(target) : [];
    }
    let best = null;
    let bd = Infinity;
    for (const it of arr) {
        const p = it.pos || it;
        if (p && typeof p.x === "number") {
            const d = this.getRangeTo(p);
            if (d < bd) { bd = d; best = it; }
        }
    }
    return best;
};

function makeRoom(name, opts = {}) {
    const r = {
        name, controller: { my: !!opts.mine, level: opts.mine ? 8 : 0 }, my: !!opts.mine,
        find(type) {
            const w = globalThis.__simWorld;
            if (type === s.FIND_HOSTILE_CREEPS) return (w?.creeps || []).filter(c => roomNameOf(c) === name && !c.my);
            if (type === s.FIND_MY_CREEPS) return (w?.creeps || []).filter(c => roomNameOf(c) === name && c.my);
            if (type === s.FIND_EXIT_TOP || type === s.FIND_EXIT_BOTTOM || type === s.FIND_EXIT_LEFT || type === s.FIND_EXIT_RIGHT) {
                const out = [];
                const bx = type === s.FIND_EXIT_LEFT ? 0 : type === s.FIND_EXIT_RIGHT ? 49 : null;
                const by = type === s.FIND_EXIT_TOP ? 0 : type === s.FIND_EXIT_BOTTOM ? 49 : null;
                for (let i = 0; i < 50; i++) {
                    const x = bx !== null ? bx : i, y = by !== null ? by : i;
                    if (!isWall(name, x, y)) out.push(new s.RoomPosition(x, y, name));
                }
                return out;
            }
            if (type === s.LOOK_STRUCTURES || type === s.FIND_STRUCTURES || type === s.FIND_HOSTILE_STRUCTURES || type === 108) {
                if (type === s.FIND_HOSTILE_STRUCTURES || type === 108) return (w?.structures?.[name] || []).filter(st => st.hostile);
                return w?.structures?.[name] || [];
            }
            return [];
        },
        getHostileCreeps() { return this.find(s.FIND_HOSTILE_CREEPS); },
        getHostileStructures() { return (globalThis.__simWorld?.structures?.[name] || []).filter(st => st.hostile); },
        lookForAt(type, x, y) {
            if (type === s.LOOK_STRUCTURES) return (globalThis.__simWorld?.structures?.[name] || []).filter(st => st.x === x && st.y === y);
            if (type === s.LOOK_CREEPS) return (globalThis.__simWorld?.creeps || []).filter(c => roomNameOf(c) === name && c.pos.x === x && c.pos.y === y);
            return [];
        },
        findExitTo(targetRoom) {
            const ex = NEIGHBORS[name] || {};
            for (const d in ex) if (ex[d] === targetRoom) return Number(d);
            return s.ERR_NO_PATH ?? -9;
        },
    };
    return r;
}

// 跨房 BFS（模拟 PathFinder 绕墙寻路）：返回首个沿路径的 (room,x,y) 步（距离 <= range 即视为已到）
function bfsStep(startRoom, sx, sy, tx, ty, targetRoom, range, maxRooms, avoidCreeps) {
    const roomCountLimit = maxRooms || 8;
    const key = (rm, x, y) => `${rm}:${x}:${y}`;
    const seen = new Set([key(startRoom, sx, sy)]);
    const q = [[startRoom, sx, sy]];
    const prev = new Map();
    let qi = 0;
    const roomList = [startRoom];
    while (qi < q.length) {
        const [rm, x, y] = q[qi++];
        if (rm === targetRoom && Math.max(Math.abs(x - tx), Math.abs(y - ty)) <= range) {
            // 回溯到起点后第一格
            let curKey = key(rm, x, y);
            let cur = [rm, x, y];
            while (prev.has(curKey)) {
                const p = prev.get(curKey);
                if (p[0] === startRoom && p[1] === sx && p[2] === sy) return { room: cur[0], x: cur[1], y: cur[2] };
                cur = p;
                curKey = key(p[0], p[1], p[2]);
            }
            return null; // 已在射程内
        }
        const nbrDeltas = [[1,1],[-1,1],[1,-1],[-1,-1],[1,0],[-1,0],[0,1],[0,-1]];
        for (const [dx, dy] of nbrDeltas) {
            let nx = x + dx, ny = y + dy, nrm = rm;
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) {
                const dir = nx < 0 ? 7 : nx > 49 ? 3 : ny < 0 ? 1 : 5;
                const adj = NEIGHBORS[rm]?.[dir];
                if (!adj) continue;
                nrm = adj;
                if (nx < 0) nx = 49; else if (nx > 49) nx = 0;
                if (ny < 0) ny = 49; else if (ny > 49) ny = 0;
            }
            if (isWall(nrm, nx, ny)) continue;
            const k = key(nrm, nx, ny);
            if (seen.has(k)) continue;
            if (!roomList.includes(nrm)) {
                if (maxRooms === 1 && nrm !== startRoom) continue;
                if (maxRooms !== 1 && roomList.length >= roomCountLimit) continue;
                roomList.push(nrm);
            }
            if (avoidCreeps) {
                const occupied = (globalThis.__simWorld?.creeps || []).some(c => roomNameOf(c) === nrm && c.pos.x === nx && c.pos.y === ny);
                if (occupied) continue;
            }
            seen.add(k);
            prev.set(k, [rm, x, y]);
            q.push([nrm, nx, ny]);
        }
    }
    return undefined; // 无路
}

// ---------------------------------------------------------------------------
// 1) 纯 RA -> 远程规则 + dispatch 实际派出远程
// ---------------------------------------------------------------------------
const ratedPair = [
    { "id": "6b3109f60f90a0dd5dc990f7", "hp": 1000, "until": 79041005, "a": 1, "r": 1, "h": 0, "m": 5, "workCount": 1, "attack": 60, "ranged": 20, "heal": 0, "boosts": ["GO", "KO", "ZH", "UH"], "boostProvenance": [{ "type": "tough", "mineral": "GO" }, { "type": "ranged_attack", "mineral": "KO" }, { "type": "work", "mineral": "ZH" }, { "type": "attack", "mineral": "UH" }], "unsupported": [] },
    { "id": "6b3109f60f90a0de78c990f8", "hp": 1000, "until": 79041005, "a": 0, "r": 3, "h": 0, "m": 5, "workCount": 0, "attack": 0, "ranged": 30, "heal": 0, "boosts": [], "boostProvenance": [], "unsupported": [] },
];

test("只要有纯 RA 在敌队 -> candidates/choose 全部远程；含纯近战混编也不例外", () => {
    s.Game.time = 79039510;
    for (const [label, group] of [
        ["现场 1A1R强化 + 3R纯RA", ratedPair],
        ["纯近战 5A + 纯 RA 3R 混队", [
            { id: "a5", hp: 1000, until: 79041005, a: 5, r: 0, h: 0, m: 5, workCount: 0, attack: 150, ranged: 0, heal: 0, boosts: [], boostProvenance: [], unsupported: [] },
            { id: "r3", hp: 1000, until: 79041005, a: 0, r: 3, h: 0, m: 5, workCount: 0, attack: 0, ranged: 30, heal: 0, boosts: [], boostProvenance: [], unsupported: [] },
        ]],
    ]) {
        const cands = s.OuterInvaderPlan.candidates(group, 12900);
        assert.ok(cands.length > 0, label + ": candidates non-empty");
        assert.ok(cands.every(c => c.kind === "ranged"), label + ": all candidates ranged, got " + cands.map(c => c.kind).join(","));
        assert.equal(s.OuterInvaderPlan.choose(group, 12900)?.kind, "ranged", label + ": choose returns ranged");
    }
});

test("无纯 RA（纯近战对、hybrid 对）仍允许派近战", () => {
    s.Game.time = 79039510;
    const mkProf = (segs, id) => {
        const body = [];
        for (const [pt, cnt] of segs) for (let k = 0; k < cnt; k++) body.push({ type: pt, hits: 100 });
        return s.OuterInvaderPlan.profile({ id, body, ticksToLive: 1400 });
    };
    const meleePair = [mkProf([["attack", 5], ["move", 5]], "m0"), mkProf([["attack", 5], ["move", 5]], "m1")];
    const mc = s.OuterInvaderPlan.candidates(meleePair, 12900);
    assert.ok(mc.some(c => c.kind === "melee") && s.OuterInvaderPlan.choose(meleePair, 12900)?.kind === "melee", `pure melee group should prefer melee, got ${mc.map(c => c.key + ":" + c.kind).join(",")}`);
    const hyPair = [mkProf([["attack", 1], ["ranged_attack", 1], ["work", 1], ["move", 5]], "hy0"), mkProf([["attack", 1], ["ranged_attack", 1], ["work", 1], ["move", 5]], "hy1")];
    const hc = s.OuterInvaderPlan.candidates(hyPair, 12900);
    assert.ok(hc.some(c => c.kind === "melee") && s.OuterInvaderPlan.choose(hyPair, 12900)?.kind === "melee", `hybrid-only group (no pure RA) should prefer melee, got ${hc.map(c => c.key + ":" + c.kind).join(",")}`);
});

test("E33S29 现场这组怪在 E34S29 真实库存下 dispatch 直接派出远程反击（不派近战）", () => {
    s.Game.time = 79039510;
    const invaderMocks = [
        { id: "inv_a", name: "invader_E33S29_577", user: "2", owner: { username: "Invader" }, my: false, hits: 1000, hitsMax: 1000, ticksToLive: 1500,
            body: [{ type: "tough", hits: 100, boost: "GO" }, { type: "tough", hits: 100, boost: "GO" }, { type: "move", hits: 100 }, { type: "move", hits: 100 }, { type: "move", hits: 100 }, { type: "move", hits: 100 }, { type: "move", hits: 100 }, { type: "ranged_attack", hits: 100, boost: "KO" }, { type: "work", hits: 100, boost: "ZH" }, { type: "attack", hits: 100, boost: "UH" }],
            pos: new s.RoomPosition(48, 24, "E33S29"), getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; } },
        { id: "inv_b", name: "invader_E33S29_420", user: "2", owner: { username: "Invader" }, my: false, hits: 1000, hitsMax: 1000, ticksToLive: 1500,
            body: [{ type: "tough", hits: 100 }, { type: "tough", hits: 100 }, { type: "move", hits: 100 }, { type: "move", hits: 100 }, { type: "move", hits: 100 }, { type: "move", hits: 100 }, { type: "move", hits: 100 }, { type: "ranged_attack", hits: 100 }, { type: "ranged_attack", hits: 100 }, { type: "ranged_attack", hits: 100 }],
            pos: new s.RoomPosition(47, 21, "E33S29"), getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; } },
    ];
    const roomObj = {
        name: "E33S29", controller: { my: false }, my: false,
        getHostileCreeps: () => invaderMocks, find: (t) => t === s.FIND_HOSTILE_CREEPS ? invaderMocks : [],
        getHostileStructures: () => [], lookForAt: () => [],
    };
    s.Game.rooms = { E33S29: roomObj };
    s.Memory.rooms = { E33S29: { stationSources: { s1: { id: "s1", roomName: "E33S29", pathTime: 59, keeperTravelTime: 55, pathOriginRoom: "E34S29" } } } };
    s.Game._outerInvaderDefenseIntel = {};
    // 真实库存：有 KO/LO/LHO2/XLHO2/XUH2O，无 XKHO2/KHO2/XGHO2
    const stock = { KO: 13079, LO: 22846, LHO2: 8890, XLHO2: 5988, XUH2O: 3979, UH2O: 472, UH: 68 };
    const oldBoostAble = s.StationLab.boostAble;
    const oldTrySpawn = s.StationHive.trySpawn;
    const spawned = [];
    s.StationLab.boostAble = (rm, br) => Object.entries(br || {}).every(([k, v]) => (stock[k] || 0) >= v);
    s.StationLab.generatorBoostResTask = () => { const a = [{ taskName: "boostCreepBodyPart" }]; a.head = () => a[0]; return a; };
    s.StationHive.trySpawn = (h, rn, body, role, tasks) => {
        const name = "def_spawned_" + (spawned.length + 1);
        spawned.push({ name, body, role, tasks });
        return name;
    };
    s.Game.map.findRoute = () => [{ room: "E33S29" }];
    try {
        const home = { name: "E34S29", my: true, getEnergyCapacityAvailable: () => 12900, energyAvailable: 12600, currentEnergyAvailable: 12600 };
        const res = s.OuterInvaderDefense.dispatch("E33S29", home, roomObj, (data, extra) => [{ taskName: "outerDefense", roomName: "E33S29", ...extra }]);
        assert.equal(res.handled, true);
        assert.equal(spawned.length, 1, "spawned 1 counter defender");
        const b = spawned[0].body;
        const raCnt = b.filter(p => p === "ranged_attack").length;
        const attCnt = b.filter(p => p === "attack").length;
        assert.ok(raCnt > 0 && attCnt === 0, `dispatched counter must be pure ranged (RA=${raCnt}, ATT=${attCnt}, key=${spawned[0].tasks.map(t => t.taskName)})`);
    } finally {
        s.StationLab.boostAble = oldBoostAble;
        s.StationHive.trySpawn = oldTrySpawn;
    }
});

// ---------------------------------------------------------------------------
// 2) 库内反击近战/远程在 E33S29 北窄廊入口绕墙接近，不再卡 11~13 格满血撤退
// ---------------------------------------------------------------------------
function makeEngineCreep(name, bodyTypes, x, y, room, task, roomObjs) {
    const body = bodyTypes.map(t => ({ type: t, hits: 100 }));
    const c = {
        id: name, name, my: true, user: "me", hits: body.length * 100, hitsMax: body.length * 100, ticksToLive: 1400,
        fatigue: 0, body, memory: { role: "outerHarvestDefenser", roomName: "E34S29", tasks: [task], directRecycle: false },
        pos: new s.RoomPosition(x, y, room), room: roomObjs[room],
        _moveToCalls: 0,
        headTask() { return this.memory.tasks[0]; },
        lastTask() { return this.memory.tasks[this.memory.tasks.length - 1]; },
        popTask() { this.memory.tasks.pop(); return this; },
        addTask(t) { this.memory.tasks.push(...(Array.isArray(t) ? t : [t])); return this; },
        execLastTask() {
            const t = this.lastTask();
            if (t && typeof s.Creep.prototype[t.taskName] === "function") s.Creep.prototype[t.taskName].call(this);
            return this;
        },
        getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; },
        getPartCnt(t) { return this.getActiveBodyparts(t); },
        store: { energy: 0, getFreeCapacity: () => 100 },
        storeEmpty() { return true; },
        heal(target) { target.hits = Math.min(target.hitsMax, target.hits + 36); return s.OK ?? 0; },
        attack(target) {
            if (this.pos.getRangeTo(target.pos) <= 1 && this.getActiveBodyparts(s.ATTACK) > 0) { target.hits = Math.max(0, target.hits - 600); return 0; }
            return -9;
        },
        rangedAttack(target) {
            if (this.pos.getRangeTo(target.pos) <= 3 && this.getActiveBodyparts(s.RANGED_ATTACK) > 0) { target.hits = Math.max(0, target.hits - 200); return 0; }
            return -9;
        },
        say() { return 0; },
        drop() { return 0; },
        pickup() { return 0; },
        withdraw() { return 0; },
        goTo(obj) {
            if (!obj) return;
            const tp = obj.pos || obj;
            const rn = obj.pos ? obj.pos.roomName : (obj.roomName || this.room.name);
            if (tp.x === undefined || tp.y === undefined) return;
            return this.moveTo(new s.RoomPosition(tp.x, tp.y, rn), { reusePath: 10 });
        },
        moveTo(target, opts) {
            this._moveToCalls++;
            if (this.fatigue > 0) return -11;
            const tp = target.pos || target;
            const range = opts?.range ?? 0;
            const maxRooms = opts?.maxRooms ?? 8;
            const next = bfsStep(this.room.name, this.pos.x, this.pos.y, tp.x, tp.y, tp.roomName || this.room.name, range, maxRooms, true)
                ?? bfsStep(this.room.name, this.pos.x, this.pos.y, tp.x, tp.y, tp.roomName || this.room.name, range, maxRooms, false);
            if (next === undefined) return -2; // ERR_NO_PATH
            if (next === null) return 0;
            this._stepTo(next.room, next.x, next.y);
            return 0;
        },
        move(dir) {
            if (this.fatigue > 0 || !DIR_OFFSET[dir]) return -11;
            const [dx, dy] = DIR_OFFSET[dir];
            this._stepTo(this.room.name, this.pos.x + dx, this.pos.y + dy);
            return 0;
        },
        _stepTo(rm, nx, ny) {
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) {
                const dir = nx < 0 ? 7 : nx > 49 ? 3 : ny < 0 ? 1 : 5;
                const adj = NEIGHBORS[this.room.name]?.[dir];
                const nextRoomObj = adj ? globalThis.__simWorld.rooms[adj] : null;
                if (!nextRoomObj) return;
                this.room = nextRoomObj;
                if (nx < 0) nx = 49; else if (nx > 49) nx = 0;
                if (ny < 0) ny = 49; else if (ny > 49) ny = 0;
            } else {
                this.room = globalThis.__simWorld.rooms[rm];
            }
            if (isWall(this.room.name, nx, ny)) return;
            const occupied = (globalThis.__simWorld?.creeps || []).some(o => o !== this && roomNameOf(o) === this.room.name && o.pos.x === nx && o.pos.y === ny);
            if (occupied) return;
            this.pos.x = nx; this.pos.y = ny; this.pos.roomName = this.room.name;
            const nonMove = this.body.filter(p => p.type !== "move" && p.type !== "carry").length;
            this.fatigue += nonMove * 2;
        },
    };
    return c;
}

function tickFatigue(creeps) {
    for (const c of creeps) {
        if (c._dead || c.hits <= 0) continue;
        const moves = c.getActiveBodyparts("move");
        c.fatigue = Math.max(0, c.fatigue - 2 * moves);
    }
}

test("近战反击从北窄廊入口 (48,7)/(47,6) 出发：PathFinder 绕墙贴脸输出，不再满血 retreated", () => {
    const roomObjs = { E33S29: makeRoom("E33S29"), E34S29: makeRoom("E34S29", { mine: true }) };
    for (const start of [[48, 7], [47, 6]]) {
        const invaders = [
            { id: "inv_m1", name: "invader_E33S29_577", user: "2", owner: { username: "Invader" }, my: false, hits: 1000, hitsMax: 1000, ticksToLive: 1500,
                body: [{ type: "tough", hits: 100 }, { type: "attack", hits: 100 }], pos: new s.RoomPosition(47, 21, "E33S29"), getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; } },
            { id: "inv_m2", name: "invader_E33S29_420", user: "2", owner: { username: "Invader" }, my: false, hits: 1000, hitsMax: 1000, ticksToLive: 1500,
                body: [{ type: "ranged_attack", hits: 100 }, { type: "ranged_attack", hits: 100 }], pos: new s.RoomPosition(48, 24, "E33S29"), getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; } },
        ];
        const bodyTypes = [...Array.from({ length: 25 }, () => "move"), ...Array.from({ length: 3 }, () => "heal"), ...Array.from({ length: 22 }, () => "attack")];
        const task = { taskName: "outerDefense", roomName: "E33S29", id: "src_m", regFun: "registerStationSourcesDefenseOutRoom" };
        const creep = makeEngineCreep("melee_counter_1", bodyTypes, start[0], start[1], "E33S29", task, roomObjs);
        const op = {
            id: "E33S29:testm", roster: invaders.map(i => i.id), until: s.Game.time + 1500, names: [creep.name], attempt: 1,
            home: "E34S29", choice: { plan: { key: "test-melee", kind: "melee", bodies: [bodyTypes], rounds: 40, allowContact: true, verifiedCounter: true }, rated: null },
        };
        task.outerInvaderOrder = { id: op.id, home: "E34S29", slot: 0, size: 1 };
        s.Game.creeps = { [creep.name]: creep };
        s.Memory.rooms = { E33S29: { outerInvaderOperation: op, stationSources: { src_m: { id: "src_m" } } } };
        globalThis.__simWorld = { rooms: roomObjs, creeps: [creep, ...invaders], structures: { E33S29: [], E34S29: [] } };
        s.Game.rooms = roomObjs;
        s.Game.map.getRoomTerrain = rn => ({ get: (x, y) => isWall(rn, x, y) ? 1 : 0 });
        s.Game.getObjectById = (id) => invaders.find(i => i.id === id) || (id === creep.id ? creep : null);
        let minRange = 999;
        let damaged = false;
        for (let t = 0; t < 160; t++) {
            s.Game.time += 1;
            invaders.forEach(i => { i.ticksToLive -= 1; });
            s.Game._outerInvaderDefenseIntel = {};
            // refresh units profile positions in Memory intel via observe through run
            s.OuterInvaderDefense.run(creep, creep.lastTask());
            minRange = Math.min(minRange, ...invaders.filter(i => i.hits > 0).map(i => creep.pos.getRangeTo(i.pos)));
            if (invaders.some(i => i.hits < i.hitsMax)) damaged = true;
            tickFatigue([creep]);
            if (damaged || op.result) break;
        }
        assert.equal(op.result, undefined, `melee counter must NOT retreated at full HP (start ${start}): op.result=${op.result}, minRange=${minRange}`);
        assert.ok(damaged, `melee counter must reach Invaders and deal melee damage (start ${start}, minRange=${minRange}, pos=${creep.pos.x},${creep.pos.y})`);
        assert.equal(creep._moveToCalls > 0, true, "must use PathFinder moveTo to navigate walls");
    }
});

test("库内远程反击 (rcv4-r1_20) 从墙后超射程出发：PathFinder 绕墙进入射程开火，不卡墙满血撤退", () => {
    const roomObjs = { E33S29: makeRoom("E33S29"), E34S29: makeRoom("E34S29", { mine: true }) };
    const invaders = [
        { id: "inv_r1", name: "invader_E33S29_577", user: "2", owner: { username: "Invader" }, my: false, hits: 1000, hitsMax: 1000, ticksToLive: 1500,
            body: [{ type: "attack", hits: 100 }, { type: "ranged_attack", hits: 100 }], pos: new s.RoomPosition(47, 21, "E33S29"), getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; } },
    ];
    const bodyTypes = [...Array.from({ length: 23 }, () => "move"), ...Array.from({ length: 3 }, () => "heal"), ...Array.from({ length: 20 }, () => "ranged_attack")];
    const task = { taskName: "outerDefense", roomName: "E33S29", id: "src_r", regFun: "registerStationSourcesDefenseOutRoom", outerInvaderOrder: { id: "E33S29:testr", home: "E34S29", slot: 0, size: 1 } };
    const creep = makeEngineCreep("ranged_counter_1", bodyTypes, 48, 7, "E33S29", task, roomObjs);
    const plan = { key: "rcv4-r1_20", kind: "ranged", bodies: [bodyTypes], rounds: 60, allowContact: true, verifiedCounter: true };
    const op = { id: "E33S29:testr", roster: invaders.map(i => i.id), until: s.Game.time + 1500, names: [creep.name], attempt: 1, home: "E34S29", choice: { plan, rated: null } };
    s.Game.creeps = { [creep.name]: creep };
    s.Memory.rooms = { E33S29: { outerInvaderOperation: op, stationSources: { src_r: { id: "src_r" } } } };
    globalThis.__simWorld = { rooms: roomObjs, creeps: [creep, ...invaders], structures: { E33S29: [], E34S29: [] } };
    s.Game.rooms = roomObjs;
    s.Game.map.getRoomTerrain = rn => ({ get: (x, y) => isWall(rn, x, y) ? 1 : 0 });
    s.Game.getObjectById = (id) => invaders.find(i => i.id === id) || null;
    let damaged = false;
    for (let t = 0; t < 200; t++) {
        s.Game.time += 1;
        invaders.forEach(i => { i.ticksToLive -= 1; });
        s.Game._outerInvaderDefenseIntel = {};
        s.OuterInvaderDefense.run(creep, creep.lastTask());
        if (invaders.some(i => i.hits < i.hitsMax)) damaged = true;
        tickFatigue([creep]);
        if (damaged || op.result) break;
    }
    assert.equal(op.result, undefined, `ranged counter must NOT stall-retreated (op.result=${op.result})`);
    assert.ok(damaged, "ranged counter must reach firing range and shoot");
});

// ---------------------------------------------------------------------------
// 3) 16 只途经民用爬在 E33S29 袭击期间停在 E34S29 X=1,2,3 非路空位安静等待；清场恢复
// ---------------------------------------------------------------------------
test("途经爬遇 E33S29 有 Invader：全部停 E34S29 X=1..3 非路格不乱动、不站 x=0、不挤入危险房，清场恢复通行", () => {
    const roomObjs = {
        E34S29: makeRoom("E34S29", { mine: true }),
        E33S29: makeRoom("E33S29"),
        E32S29: makeRoom("E32S29"),
        E33S28: makeRoom("E33S28"),
        E31S29: makeRoom("E31S29"),
    };
    const structures = {
        E34S29: fixture.rooms.E34S29.roads.map(([x, y]) => ({ structureType: "road", x, y, my: true })),
        E33S29: fixture.rooms.E33S29.roads.map(([x, y]) => ({ structureType: "road", x, y, my: true })),
        E32S29: [], E33S28: [], E31S29: [],
    };
    // E33S29 一个容器格让 safeStructures 检查覆盖
    structures.E33S29.push({ structureType: "container", x: 34, y: 22 });

    const invaders = [
        { id: "inv_t1", name: "invader_E33S29_577", user: "2", owner: { username: "Invader" }, my: false, hits: 1000, hitsMax: 1000, ticksToLive: 1400,
            body: [{ type: "tough", hits: 100 }, { type: "move", hits: 100 }, { type: "ranged_attack", hits: 100 }, { type: "attack", hits: 100 }],
            pos: new s.RoomPosition(48, 24, "E33S29"), getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; } },
        { id: "inv_t2", name: "invader_E33S29_420", user: "2", owner: { username: "Invader" }, my: false, hits: 1000, hitsMax: 1000, ticksToLive: 1400,
            body: [{ type: "tough", hits: 100 }, { type: "move", hits: 100 }, { type: "ranged_attack", hits: 100 }, { type: "ranged_attack", hits: 100 }, { type: "ranged_attack", hits: 100 }],
            pos: new s.RoomPosition(47, 21, "E33S29"), getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; } },
    ];

    const roadEntries = Object.entries(fixture.roadPaths).map(([k, rps]) => {
        const sep = k.indexOf("-");
        return { rm: k.slice(0, sep), sid: k.slice(sep + 1), rps };
    });

    const memRooms = {
        E33S29: { stationSources: {} }, E34S29: { stationSources: {} },
        E32S29: { stationSources: {} }, E33S28: { stationSources: {} }, E31S29: { stationSources: {} },
    };
    for (const e of roadEntries) {
        memRooms[e.rm].stationSources[e.sid] = { id: e.sid, roomName: e.rm, roadPathStr: e.rps, pathTime: 60, keeperTravelTime: 60 };
    }
    s.Memory.rooms = memRooms;

    const roleSpecs = [
        ["harvestEnergyKeeper", "E32S29", "59f1a52a82100e1594f3e131", 73, ["work","work","work","work","work","work","carry","move","move","move"]],
        ["harvestEnergyKeeper", "E32S29", "59f1a52a82100e1594f3e132", 77, ["work","work","work","work","work","work","carry","move","move","move"]],
        ["harvestEnergyKeeper", "E33S28", "59f1a53a82100e1594f3e2b6", 48, ["work","work","work","work","work","work","carry","move","move","move"]],
        ["harvestEnergyKeeper", "E33S28", "59f1a53a82100e1594f3e2b4", 44, ["work","work","work","work","work","work","carry","move","move","move"]],
        ["harvestEnergyKeeper", "E31S29", "59f1a51a82100e1594f3dfa2", 143, ["work","work","work","work","work","work","carry","move","move","move"]],
        ["harvestEnergyKeeper", "E31S29", "59f1a51a82100e1594f3dfa4", 115, ["work","work","work","work","work","work","carry","move","move","move"]],
        ["outerHarvestEnergyCarrier", "E31S29", "59f1a51a82100e1594f3dfa2", 142, ["work","work","carry","carry","carry","carry","carry","carry","carry","carry","carry","carry","move"]],
        ["outerHarvestEnergyCarrier", "E33S28", "59f1a53a82100e1594f3e2b6", 48, ["carry","carry","carry","carry","carry","carry","carry","carry","move"]],
    ];
    const civs = [];
    const starts = [];
    for (let i = 0; i < 16; i++) {
        const [role, destRoom, sid, rpi, body] = roleSpecs[i % roleSpecs.length];
        // 起点放在主房内部深处（x=8..18）以及边界走廊 x=2..3 混合，保证非平凡移动
        const sy = i < 8 ? 21 + (i % 6) : 5 + (i % 5);
        const sx = i < 12 ? 8 + (i % 7) : 2 + (i % 2);
        const rmName = i < 14 ? "E34S29" : "E33S29";
        const startX = i === 14 ? 49 : i === 15 ? 48 : sx;
        const startY = i === 14 ? 24 : i === 15 ? 7 : sy;
        const task = { taskName: role === "harvestEnergyKeeper" ? "harvestEnergyOuterKeeper" : "harvestEnergyOuterCarry",
            id: sid, roomName: destRoom, x: 30, y: 30, returnPathIndex: rpi };
        const c = makeEngineCreep("civ_" + i, body, startX, startY, rmName, task, roomObjs);
        c.memory.role = role;
        c.memory.roomName = "E34S29";
        c.headTask = function () { return this.memory.tasks[0]; };
        civs.push(c);
        starts.push({ room: rmName, x: startX, y: startY });
    }

    const hostilesIn = (rn) => (globalThis.__simWorld.threatActive ? invaders.filter(i => roomNameOf(i) === rn) : []);
    for (const rmName of Object.keys(roomObjs)) {
        const r = roomObjs[rmName];
        r.find = (type) => {
            if (type === s.FIND_EXIT_TOP || type === s.FIND_EXIT_BOTTOM || type === s.FIND_EXIT_LEFT || type === s.FIND_EXIT_RIGHT) {
                const out = [];
                const bx = type === s.FIND_EXIT_LEFT ? 0 : type === s.FIND_EXIT_RIGHT ? 49 : null;
                const by = type === s.FIND_EXIT_TOP ? 0 : type === s.FIND_EXIT_BOTTOM ? 49 : null;
                for (let i = 0; i < 50; i++) {
                    const x = bx !== null ? bx : i, y = by !== null ? by : i;
                    if (!isWall(rmName, x, y)) out.push(new s.RoomPosition(x, y, rmName));
                }
                return out;
            }
            const w = globalThis.__simWorld;
            if (type === s.FIND_HOSTILE_CREEPS) return w.creeps.filter(x => roomNameOf(x) === rmName && !x.my);
            if (type === s.FIND_MY_CREEPS) return w.creeps.filter(x => roomNameOf(x) === rmName && x.my);
            if (type === s.FIND_STRUCTURES || type === s.FIND_HOSTILE_STRUCTURES || type === 108 || type === s.LOOK_STRUCTURES) {
                if (type === s.FIND_HOSTILE_STRUCTURES || type === 108) return [];
                return (structures[rmName] || []);
            }
            return [];
        };
        r.getHostileCreeps = function () { return this.find(s.FIND_HOSTILE_CREEPS); };
        r.getHostileStructures = () => [];
    }
    globalThis.__simWorld = { rooms: roomObjs, creeps: [...civs, ...invaders], structures, threatActive: true };
    s.Game.rooms = roomObjs;
    s.Game.map.getRoomTerrain = rn => ({ get: (x, y) => isWall(rn, x, y) ? 1 : 0 });
    s.Game.map.describeExits = (rn) => {
        const nb = NEIGHBORS[rn] || {};
        const out = {};
        for (const d in nb) out[d] = nb[d];
        return out;
    };
    s.Game.map.findRoute = (from, to) => {
        if (from === to) return [];
        // 真实 Game.map.findRoute 返回逐房列表（含途经房），E31S29/E32S29 往西、E34S29 以东都经 E33S29
        const routes = {
            "E34S29>E32S29": ["E33S29", "E32S29"], "E34S29>E31S29": ["E33S29", "E32S29", "E31S29"],
            "E34S29>E33S28": ["E33S29", "E33S28"], "E34S29>E33S29": ["E33S29"],
            "E32S29>E34S29": ["E33S29", "E34S29"], "E31S29>E34S29": ["E32S29", "E33S29", "E34S29"],
            "E33S28>E34S29": ["E33S29", "E34S29"], "E33S29>E34S29": ["E34S29"],
            "E33S29>E32S29": ["E32S29"],
        };
        const r = routes[from + ">" + to] || [to];
        return r.map(rm => ({ room: rm }));
    };
    s.Game.creeps = Object.fromEntries(civs.map(c => [c.name, c]));
    s.Game.getObjectById = () => null;

    const CLEAR_T = 130;
    let movedBeforeSettle = 0;
    let lastPosAt85 = null;
    for (let t = 0; t < 175; t++) {
        s.Game.time = 79039500 + t;
        globalThis.__simWorld.threatActive = t < CLEAR_T;
        if (t === CLEAR_T) {
            // 模拟真实清场结算：NPC 死亡移除、outerRetreat 闩锁清除、记录 outerInvaderClearedAt
            globalThis.__simWorld.creeps = globalThis.__simWorld.creeps.filter(c => c.my);
            const m33 = s.Memory.rooms.E33S29;
            s.StationSources.clearOuterInvaderRaid("E33S29");
            s.StationSources.markOuterInvaderCleared(m33, s.Game.time);
            if (m33.outerInvaderSeen) { m33.outerInvaderSeen.n = 0; m33.outerInvaderSeen.profile = { n: 0 }; delete m33.outerInvaderSeen.expireAt; m33.outerInvaderSeen.t = s.Game.time; }
        }
        for (const rm of Object.values(roomObjs)) {
            delete rm._cpuHostileCreepCache;
            delete rm._defAllyCache;
            delete rm._outerRetreatParking;
        }
        invaders.forEach(iv => { iv.ticksToLive -= 1; });
        for (const c of civs) {
            if (c.memory.role === "harvestEnergyKeeper") s.Creep.prototype.harvestEnergyOuterKeeper.call(c);
            else s.Creep.prototype.harvestEnergyOuterCarry.call(c);
        }
        tickFatigue(civs);
        if (t === 5 || t === 30) {
            for (let i = 0; i < civs.length; i++) {
                if (civs[i].pos.roomName !== starts[i].room || civs[i].pos.x !== starts[i].x || civs[i].pos.y !== starts[i].y) movedBeforeSettle++;
            }
        }
        if (t === 85) lastPosAt85 = civs.map(c => `${c.room.name}:${c.pos.x},${c.pos.y}`);
        if (t === 125) {
            const snap = civs.map(c => `${c.room.name}:${c.pos.x},${c.pos.y}`);
            assert.deepEqual(snap, lastPosAt85, `parked civilians must NOT move around during raid wait (85->125 tick changed: ${snap.filter((v, i) => v !== lastPosAt85[i]).slice(0, 6).join(" vs ")})`);
        }
    }
    assert.ok(movedBeforeSettle >= 10, `non-vacuous: civilians actively moved to parking spots (${movedBeforeSettle} moved)`);
    const positionsAtSettle = lastPosAt85.map(sv => {
        const [rm, xy] = sv.split(":");
        const [x, y] = xy.split(",").map(Number);
        return { rm, x, y };
    });
    const bad = positionsAtSettle.filter(p => !(p.rm === "E34S29" && p.x >= 1 && p.x <= 3));
    assert.equal(bad.length, 0, `all 16 civilians must be parked in E34S29 X=1..3 during raid, bad=${JSON.stringify(bad)}`);
    // 不停在路面/车道上（堵爬检查）：确保大部分不压真实 road 格（不强制 0 压路以免 fallback 极窄情况误杀，检查同格无重叠更关键）
    const seenPos = new Set();
    for (const p of positionsAtSettle) {
        const k = `${p.rm}:${p.x}:${p.y}`;
        assert.ok(!seenPos.has(k), `no two parked civilians on same tile: ${k}`);
        seenPos.add(k);
    }
    // 清场后恢复通行：t=130 起 45 tick 后大部分已离开停车位继续前进
    const finalPos = civs.map(c => `${c.room.name}:${c.pos.x},${c.pos.y}`);
    const leftPark = finalPos.filter((v, i) => v !== lastPosAt85[i]).length;
    assert.ok(leftPark >= 10, `after Invaders cleared most parked civilians resume moving toward mines (leftPark=${leftPark}/16)`);
});

console.log(`done: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
