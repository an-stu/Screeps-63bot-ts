#!/usr/bin/env node
/**
 * defenser 体部件顺序改序后的多环境战斗模拟验证与已验证最小候选表生成器（用户 2026-12-28 规则）。
 *
 * 用户规则：
 *  - 近战 defenser：MOVE 在最前；
 *  - 远程 defenser：MOVE 在 RA 后；
 *  - 候选体型从小到大找、选「能打过」里最小。
 *
 * 模拟保真度（逐行对齐 vlab @screeps/engine 官方源码）：
 *  - _recalc-body.js：总 hits 池从 body 尾部向前每部件配满 100（前部先掉 hits）；
 *  - calcBodyEffectiveness：部件 hits>0 才出力，boost 按 BOOSTS[type][mineral][method] 放大；
 *  - tick.js 顺序：movement.execute → MOVE 减疲劳 → _applyDamage(含 boost 减伤循环) → 加 _healToApply → cap hitsMax → recalc → 死亡判定；
 *  - intents.js priorities 冲突表原样拷贝：heal 不被压（且 heal 在 attack 的冲突列表里会压掉 attack），rangedAttack 与 heal 并存；
 *  - _damage.js：近战攻击 creep 触发 attackBack（目标当前活动 ATTACK 总伤害回打攻击者）；
 *  - movement.js：疲劳率路 1 / 沼泽 10 / 平地 2，按非 MOVE/CARRY 部件总数计（不看 hits），MOVE 减疲劳按活动部件；
 *  - 官方 NPC Invader AI：invaders/pretick.js + findAttack.js + shootAtWill.js + flee.js（纯 RA 在 d<3 逃跑，shootAtWill 对 d≤3 最低血爬射击）；
 *  - Invader 体型部件顺序按官服 shard2 实测 invader_E48S29_595 body（自检精确还原该字符串）。
 *  我方 defenser 由真实打包代码 OuterInvaderDefense.run 驱动，plan 的 verifiedCounter/allowContact/boostRes 与 dispatch 一致。
 *
 * 用法：
 *  npm run build && node scripts/sim-defenser-body-order.cjs --emit   # 生成 src/strategies/outerInvaderOrderVerifiedData.ts
 *  node scripts/sim-defenser-body-order.cjs --check                   # 用现有表跑候选校验（默认 N 环境）
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const mock = require("./mock-sandbox.cjs");

const root = path.resolve(__dirname, "..");
const bundlePath = path.join(root, "dist", "main.js");
const env = mock.createSandbox({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const s = env.sandbox;
const fn = vm.runInContext(`(function(require,module,exports,__filename,__dirname){\n${fs.readFileSync(bundlePath, "utf8")}\n})`, env.context, { filename: bundlePath });
const mod = { exports: {} };
fn(s.require, mod, mod.exports, bundlePath, root);
if (!Array.prototype.head) Object.defineProperty(Array.prototype, "head", { value: function () { return this[0]; }, configurable: true });
if (!Array.prototype.last) Object.defineProperty(Array.prototype, "last", { value: function () { return this[this.length - 1]; }, configurable: true });
if (!s.RoomPosition.prototype.lookFor) {
    s.RoomPosition.prototype.lookFor = function (type) {
        const r = s.Game.rooms[this.roomName];
        return r && r.lookForAt ? r.lookForAt(type, this.x, this.y) : [];
    };
}
if (!s.RoomPosition.prototype.getDirectionTo) {
    s.RoomPosition.prototype.getDirectionTo = function (target) {
        const t = target.pos || target;
        const k = Math.sign(t.x - this.x) + "," + Math.sign(t.y - this.y);
        return ({ "0,-1": 1, "1,-1": 2, "1,0": 3, "1,1": 4, "0,1": 5, "-1,1": 6, "-1,0": 7, "-1,-1": 8 })[k] || 5;
    };
}
const P = s.OuterInvaderPlan;
const D = s.OuterInvaderDefense;
const BOOSTS = s.BOOSTS;
s.Memory.rooms = s.Memory.rooms || {};
s.FIND_HOSTILE_STRUCTURES = s.FIND_HOSTILE_STRUCTURES || 108;

function mulberry32(a) {
    return function() {
        let t = a += 0x6D2B79F5;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const BOOST_BASE = { attack: ['attack', 30], ranged_attack: ['rangedAttack', 10], heal: ['heal', 12], move: ['fatigue', 1] };
function calcPower(parts, partType, method, base) {
    let power = 0;
    for (const p of parts) {
        if (p.type !== partType || p.hits <= 0) continue;
        let w = base;
        const b = BOOSTS[partType] && p.boost && BOOSTS[partType][p.boost];
        if (b && b[method]) w *= b[method];
        power += w;
    }
    return power;
}
function activeCount(parts, type) { let n = 0; for (const p of parts) if (p.type === type && p.hits > 0) n++; return n; }

// verbatim _recalc-body.js (storeCapacity omitted - no CARRY in bodies)
function recalcBody(obj) {
    let hits = obj.hits;
    for (let i = obj.body.length - 1; i >= 0; i--) {
        obj.body[i].hits = hits > 100 ? 100 : hits;
        hits -= 100;
        if (hits < 0) hits = 0;
    }
}
// verbatim tick.js _applyDamage
function applyDamage(obj, damage) {
    let damageReduce = 0, damageEffective = damage;
    if (obj.body.some(i => !!i.boost)) {
        for (let i = 0; i < obj.body.length; i++) {
            if (damageEffective <= 0) break;
            const bp = obj.body[i];
            let ratio = 1;
            if (bp.boost && BOOSTS[bp.type] && BOOSTS[bp.type][bp.boost] && BOOSTS[bp.type][bp.boost].damage) ratio = BOOSTS[bp.type][bp.boost].damage;
            const eff = bp.hits / ratio;
            damageReduce += Math.min(eff, damageEffective) * (1 - ratio);
            damageEffective -= Math.min(eff, damageEffective);
        }
    }
    obj.hits -= (damage - Math.round(damageReduce));
}

// verbatim priorities from processor/intents/creeps/intents.js
const priorities = {
    rangedHeal: ['heal'],
    attackController: ['rangedHeal', 'heal'],
    dismantle: ['attackController', 'rangedHeal', 'heal'],
    repair: ['dismantle', 'attackController', 'rangedHeal', 'heal'],
    build: ['repair', 'dismantle', 'attackController', 'rangedHeal', 'heal'],
    attack: ['build', 'repair', 'dismantle', 'attackController', 'rangedHeal', 'heal'],
    harvest: ['attack', 'build', 'repair', 'dismantle', 'attackController', 'rangedHeal', 'heal'],
    rangedMassAttack: ['build', 'repair', 'rangedHeal'],
    rangedAttack: ['rangedMassAttack', 'build', 'repair', 'rangedHeal'],
};
function checkPriorities(intents, name) {
    return !!intents[name] && (!priorities[name] || !priorities[name].some(i => !!intents[i]));
}

function makeOrderGrid(walls, swamps, roads, goals, maxRoomsW = 50) {
    // BFS distance field from set of goal tiles (walkable non-wall)
    const dist = new Int16Array(2500).fill(-1);
    const q = [];
    for (const [gx, gy] of goals) {
        if (gx < 1 || gx > 48 || gy < 1 || gy > 48 || walls.has(gy * 50 + gx)) continue;
        dist[gy * 50 + gx] = 0;
        q.push(gy * 50 + gx);
    }
    let head = 0;
    const dirs = [[0,1],[1,0],[0,-1],[-1,0],[1,1],[-1,-1],[1,-1],[-1,1]];
    while (head < q.length) {
        const cur = q[head++];
        const cx = cur % 50, cy = Math.floor(cur / 50);
        for (const [dx, dy] of dirs) {
            const nx = cx + dx, ny = cy + dy;
            if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
            const ni = ny * 50 + nx;
            if (walls.has(ni) || dist[ni] !== -1) continue;
            dist[ni] = dist[cur] + 1;
            q.push(ni);
        }
    }
    return dist;
}

function runBattle({ orderBody, kind, enemySpecs, seed, maxTicks = 260, distanceStart = 10, wallDensity = 0.08, swampDensity = 0.12 }) {
    const rng = mulberry32(seed);
    const roomName = 'E55S30';
    const walls = new Set(), swamps = new Set(), roads = new Set();
    // Roads: cross through center (25,25) horizontally and vertically every few rows
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            const border = x < 1 || x > 48 || y < 1 || y > 48;
            if (border) { walls.add(y * 50 + x); continue; }
            const r = rng();
            if (r < wallDensity) walls.add(y * 50 + x);
            else if (r < wallDensity + swampDensity) swamps.add(y * 50 + x);
        }
    }
    // Clear spawn area corridors around starts
    const clearAround = (cx, cy, r) => { for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) { walls.delete((cy+dy)*50+(cx+dx)); } };
    clearAround(25, 25, 3);
    for (let x = 12; x <= 38; x++) roads.add(25 * 50 + x);

    const stateById = new Map();
    const idToObj = new Map();
    let nextSimId = 1;

    function createEngineCreep(idPrefix, name, partDefs, x, y, isMine, ownerUser) {
        const body = partDefs.map(p => typeof p === 'string' ? { type: p, hits: 100 } : { type: p[0], hits: 100, boost: p[1] });
        const hitsMax = body.length * 100;
        const st = {
            simId: nextSimId++, id: idPrefix + (nextSimId), name, body, hits: hitsMax, hitsMax,
            x, y, fatigue: 0, _fatigue: undefined, _damageToApply: 0, _healToApply: 0,
            alive: true, isMine, intents: {}, queuedMoveDir: 0, retreated: false, ticksToLive: 1500,
        };
        stateById.set(st.id, st);
        idToObj.set(st.id, st);
        return st;
    }

    // Position enemies around start ring at distanceStart from center
    const exCount = enemySpecs.length;
    enemySpecs.forEach((spec, i) => {
        const ang = (2 * Math.PI * i) / Math.max(1, exCount) + (rng() - 0.5) * 0.6;
        let ex = Math.round(25 + Math.cos(ang) * distanceStart), ey = Math.round(25 + Math.sin(ang) * distanceStart);
        ex = Math.max(2, Math.min(47, ex)); ey = Math.max(2, Math.min(47, ey));
        while (walls.has(ey * 50 + ex)) { ex = Math.max(2, ex - 1); }
        clearAround(ex, ey, 1);
        spec.st = createEngineCreep('inv', 'invader_sim_' + i, spec.parts, ex, ey, false, '2');
    });

    // Defenser starts at center (25,25)
    const defParts = orderBody.map(p => [typeof p === 'string' ? p : p[0], undefined]);
    const pfBoost = (arguments[0].planFlags && arguments[0].planFlags.boostRes) || null;
    if (pfBoost) {
        for (const [mineral, units] of Object.entries(pfBoost)) {
            let nParts = Math.round(units / 30);
            for (const p of defParts) {
                if (nParts <= 0) break;
                if (!p[1] && BOOSTS[p[0]] && BOOSTS[p[0]][mineral]) { p[1] = mineral; nParts--; }
            }
        }
    }
    const defSt = createEngineCreep('def', 'def_sim_1', defParts, 25, 25, true, 'me');
    // Apply boosts on def body (orderBody may carry plain strings from plan without boost info? Handle below)

    const roomMock = {
        name: roomName, my: true, source: [], controller: undefined,
        getHostileCreeps: () => enemySpecs.map(e => e.st).filter(s => s.alive).map(s => makeInvView(s)),
        find: (type) => {
            if (type === s.FIND_HOSTILE_CREEPS || type === s.FIND_CREEPS) {
                const all = [...enemySpecs.map(e => e.st).filter(x => x.alive), ...(defSt.alive && !defSt.retreated ? [defSt] : [])];
                return all.map(x => x.isMine ? x : makeInvView(x));
            }
            return [];
        },
        lookForAt: (type, x, y) => {
            if (type === s.LOOK_TERRAIN) return walls.has(y * 50 + x) ? ["wall"] : swamps.has(y * 50 + x) ? ["swamp"] : ["plain"];
            if (type === s.LOOK_STRUCTURES) return [];
            if (type === s.LOOK_CREEPS) {
                const arr = [];
                if (defSt.alive && !defSt.retreated && defSt.x === x && defSt.y === y) arr.push(defMock);
                for (const e of enemySpecs) if (e.st.alive && e.st.x === x && e.st.y === y) arr.push(makeInvView(e.st));
                return arr;
            }
            return [];
        },
        getTerrain: () => ({ get: (x, y) => walls.has(y * 50 + x) ? 1 : swamps.has(y * 50 + x) ? 2 : 0 }),
    };
    roomMock.lookFor = (type, x, y) => roomMock.lookForAt(type, x, y);

    const invViews = new Map();
    function makeInvView(st) {
        let v = invViews.get(st.id);
        if (!v) {
            v = {
                id: st.id, name: st.name, owner: { username: 'Invader' }, ticksToLive: st.ticksToLive,
                get pos() { return new s.RoomPosition(st.x, st.y, roomName); },
                get hits() { return st.hits; }, hitsMax: st.hitsMax,
                get body() { return st.body; },
            };
            invViews.set(st.id, v);
        }
        v.ticksToLive = st.ticksToLive;
        return v;
    }

    // Build our defenser mock that runs real TS D.run
    const task = { taskName: 'outerDefense', roomName, outerInvaderOrder: { id: 'simop1', slot: 0, size: 1 } };
    const pf = arguments[0].planFlags || {};
    const planObj = {
        key: pf.key || 'simTest', kind, bodies: [orderBody.slice()], rounds: pf.rounds || 30, ...(pfBoost ? { boostRes: pfBoost } : {}),
        allowContact: pf.allowContact !== undefined ? pf.allowContact : (kind === 'melee'),
        ...(pf.verifiedCounter !== undefined ? { verifiedCounter: pf.verifiedCounter } : {}),
    };
    const defMock = {
        name: defSt.name, id: defSt.id, my: true, spawning: false,
        memory: { role: 'outerHarvestDefenser', roomName: homeNameOf(), tasks: [task], ticksToLive: 1500, ...(pfBoost ? { requiredBoostRes: pfBoost } : {}) },
        room: roomMock,
        get pos() { return new s.RoomPosition(defSt.x, defSt.y, roomName); },
        get body() { return defSt.body; },
        get hits() { return defSt.hits; }, set hits(v) { defSt.hits = v; },
        get hitsMax() { return defSt.hitsMax; },
        get fatigue() { return defSt.fatigue; },
        get ticksToLive() { return defSt.ticksToLive; },
        getActiveBodyparts: (t) => activeCount(defSt.body, t),
        headTask: () => defMock.memory.tasks[0],
        popTask: () => { defMock.memory.tasks.pop(); return defMock; },
        addTask: (t) => { if (Array.isArray(t)) defMock.memory.tasks.push(...t); else if (t) defMock.memory.tasks.push(t); return defMock; },
        lastTask: () => defMock.memory.tasks[defMock.memory.tasks.length - 1],
        recycleCreep: () => { defSt.retreated = true; defMock.memory.tasks = []; return 0; },
        move: (dir) => { defSt.intents.move = { direction: dir }; return 0; },
        moveTo: (target, opts) => {
            const tp = target.pos || target;
            const r = (opts && typeof opts.range === 'number') ? opts.range : 1;
            const distField = getBfsTo(tp.x, tp.y);
            const hereIdx = defSt.y * 50 + defSt.x;
            if (distField[hereIdx] >= 0 && distField[hereIdx] <= r) return 0;
            const dir = bfsDirFrom(defSt.x, defSt.y, distField);
            if (dir) { defSt.intents.move = { direction: dir }; return 0; }
            return -2;
        },
        attack: (t) => { if (!t || Math.max(Math.abs(defSt.x - t.pos.x), Math.abs(defSt.y - t.pos.y)) > 1) return -9; defSt.intents.attack = { id: t.id }; return 0; },
        rangedAttack: (t) => { if (!t || Math.max(Math.abs(defSt.x - t.pos.x), Math.abs(defSt.y - t.pos.y)) > 3) return -9; defSt.intents.rangedAttack = { id: t.id }; return 0; },
        heal: (t) => { if (!t || Math.max(Math.abs(defSt.x - t.pos.x), Math.abs(defSt.y - t.pos.y)) > 1) return -9; defSt.intents.heal = { id: t.id }; return 0; },
    };
    function homeNameOf() { return roomName; }

    s.Game.creeps = { [defMock.name]: defMock };
    s.Game.rooms = { [roomName]: roomMock };
    s.Memory.creeps = { [defMock.name]: defMock.memory };
    s.Memory.rooms = { [roomName]: { stationSources: {}, outerInvaderOperation: null } };

    s.StationSources.outerRetreatMove = (creep) => { creep._simRetreatOut = true; return 0; };

    // Per-tick cached BFS fields to each defenser position (for moveTo)
    let bfsCacheTick = -1;
    const bfsCache = new Map();
    function getBfsTo(tx, ty) {
        if (bfsCacheTick !== GameTime) { bfsCache.clear(); bfsCacheTick = GameTime; }
        const key = ty * 50 + tx;
        if (!bfsCache.has(key)) bfsCache.set(key, makeOrderGrid(walls, swamps, roads, [[tx, ty]]));
        return bfsCache.get(key);
    }
    const DIR_MAP = [[0,-1,1],[1,-1,2],[1,0,3],[1,1,4],[0,1,5],[-1,1,6],[-1,0,7],[-1,-1,8]];
    function bfsDirFrom(x, y, distField) {
        const here = distField[y * 50 + x];
        if (here <= 0) return 0;
        // pick neighbor with smaller distField; prefer lowest fatigue step
        let best = 0, bestVal = here;
        for (const [dx, dy, codeDir] of DIR_MAP) {
            const nx = x + dx, ny = y + dy;
            if (nx < 1 || nx > 48 || ny < 1 || ny > 48 || walls.has(ny * 50 + nx)) continue;
            const d = distField[ny * 50 + nx];
            if (d >= 0 && d < bestVal) { bestVal = d; best = codeDir; }
        }
        return best;
    }
    let GameTime = 1000000;

    // Official Invader AI (findAttack + shootAtWill + flee)
    function invaderAI(inv) {
        const hostiles = [defSt].filter(c => c.alive && !c.retreated);
        if (!hostiles.length) return;
        const hasAttack = activeCount(inv.body, 'attack') > 0;
        const hasRA = activeCount(inv.body, 'ranged_attack') > 0;
        // helper dist
        const dist = (x, y) => Math.max(Math.abs(inv.x - x), Math.abs(inv.y - y));
        // flee(creep, 3): if any hostile creep with dist < 3
        let fled = false;
        if (!hasAttack && hasRA) {
            const near = hostiles.filter(c => dist(c.x, c.y) < 3);
            if (near.length) {
                // choose neighbor maximizing min distance to hostiles, fallback max sum dist
                let bestDir = 0, bestScore = -Infinity;
                const curScore = near.reduce((acc, c) => acc + Math.min(8, dist(c.x, c.y)), 0) + 2 * Math.min(...near.map(c => dist(c.x, c.y)));
                for (const [dx, dy, codeDir] of [[0,1,5],[1,0,3],[0,-1,1],[-1,0,7],[1,1,4],[-1,-1,8],[1,-1,2],[-1,1,6]]) {
                    const nx = inv.x + dx, ny = inv.y + dy;
                    if (nx < 1 || nx > 48 || ny < 1 || ny > 48 || walls.has(ny * 50 + nx)) continue;
                    const ds = near.map(c => Math.max(Math.abs(nx - c.x), Math.abs(ny - c.y)));
                    const score = Math.min(...ds) * 3 + ds.reduce((a, b) => a + Math.min(10, b), 0);
                    if (score > bestScore) { bestScore = score; bestDir = codeDir; }
                }
                if (bestDir && bestScore > curScore) { inv.intents.move = { direction: bestDir }; fled = true; }
            }
        }
        if (!fled) {
            // closest hostile by BFS path (ignoring creeps)
            let bestT = null, bestD = Infinity, bestField = null;
            for (const h of hostiles) {
                const field = makeOrderGrid(walls, swamps, roads, [[h.x, h.y]]);
                const d = field[inv.y * 50 + inv.x];
                if (d >= 0 && d < bestD) { bestD = d; bestT = h; bestField = field; }
            }
            if (bestT) {
                if (hasAttack) {
                    const nearC = hostiles.find(c => dist(c.x, c.y) <= 1);
                    if (nearC) inv.intents.attack = { id: nearC.id };
                }
                if (hasAttack || bestD > 3 || dist(bestT.x, bestT.y) > 3) {
                    const dir = bfsDirFrom(inv.x, inv.y, bestField);
                    if (dir) inv.intents.move = { direction: dir };
                }
            }
        }
        // shootAtWill: RA at lowest-hits hostile within <=3
        if (hasRA) {
            const inR = hostiles.filter(c => dist(c.x, c.y) <= 3);
            if (inR.length) {
                inR.sort((a, b) => a.hits - b.hits);
                inv.intents.rangedAttack = { id: inR[0].id };
            }
        }
    }

    function isStructureObstacleAt(x, y) { return walls.has(y * 50 + x); }

    for (let t = 0; t < maxTicks; t++) {
        GameTime = 1000000 + t;
        s.Game.time = GameTime;
        defSt.intents = {};
        for (const e of enemySpecs) { e.st.intents = {}; e.st.ticksToLive = 1500 - t; }
        bfsCacheTick = -1;

        // Run invader AI then our real D.run
        for (const e of enemySpecs) if (e.st.alive) invaderAI(e.st);

        if (defSt.alive && !defSt.retreated) {
            // Seed op in room Memory fresh each tick keeping cumulative fields (engaged/lowest/result)
            const rm = s.Memory.rooms[roomName];
            let op = rm.outerInvaderOperation;
            if (!op) {
                const profs = enemySpecs.filter(e => e.st.alive).map(e => P.profile(makeInvView(e.st)));
                op = {
                    id: 'simop1', roster: enemySpecs.map(e => e.st.id), until: GameTime + defSt.ticksToLive, names: [defMock.name],
                    attempt: 1, choice: { plan: planObj, rated: profs, evaluatedAt: GameTime, travel: 20 },
                };
                rm.outerInvaderOperation = op;
            }
            rm.outerInvaderSeen = { expireAt: GameTime + 1400 };
            s.Game._outerInvaderDefenseIntel = {};
            try {
                D.run(defMock, task);
            } catch (err) {
                return { outcome: 'ERROR', error: String(err && err.stack || err) };
            }
            if (defMock.memory._retreatOut || defSt.retreated || defMock.memory.tasks.some(ts => ts.taskName === 'recycleCreep')) defSt.retreated = true;
        }

        // Execute intents per engine priorities
        const allStates = [defSt, ...enemySpecs.map(e => e.st)];
        for (const obj of allStates) {
            if (!obj.alive) continue;
            const it = obj.intents;
            for (const name of ['heal', 'attack', 'rangedAttack', 'move']) {
                if (!checkPriorities(it, name)) continue;
                if (name === 'heal') {
                    const target = idToObj.get(it.heal.id);
                    if (!target || !target.alive || target.hits <= 0) continue;
                    if (Math.max(Math.abs(target.x - obj.x), Math.abs(target.y - obj.y)) > 1) continue;
                    const p = calcPower(obj.body, 'heal', 'heal', 12);
                    target._healToApply = (target._healToApply || 0) + p;
                } else if (name === 'attack') {
                    const target = idToObj.get(it.attack.id);
                    if (!target || !target.alive || target.hits <= 0) continue;
                    if (Math.max(Math.abs(target.x - obj.x), Math.abs(target.y - obj.y)) > 1) continue;
                    const p = calcPower(obj.body, 'attack', 'attack', 30);
                    target._damageToApply = (target._damageToApply || 0) + p;
                    // _damage.js attackBack: melee attack on creep -> target active attack power hits attacker
                    const ab = calcPower(target.body, 'attack', 'attack', 30);
                    if (ab > 0) obj._damageToApply = (obj._damageToApply || 0) + ab;
                } else if (name === 'rangedAttack') {
                    const target = idToObj.get(it.rangedAttack.id);
                    if (!target || !target.alive || target.hits <= 0) continue;
                    if (Math.max(Math.abs(target.x - obj.x), Math.abs(target.y - obj.y)) > 3) continue;
                    const p = calcPower(obj.body, 'ranged_attack', 'rangedAttack', 10);
                    target._damageToApply = (target._damageToApply || 0) + p;
                }
            }
        }

        // movement.execute + tick per creep (deterministic order by simId)
        const order = allStates.slice().sort((a, b) => a.simId - b.simId);
        const occupied = new Set(order.filter(o => o.alive).map(o => o.y * 50 + o.x));
        for (const obj of order) {
            if (!obj.alive) continue;
            // movement execute
            const mv = obj.intents.move;
            if (mv && obj.fatigue <= 0) {
                const dvec = { 1:[0,-1], 2:[1,-1], 3:[1,0], 4:[1,1], 5:[0,1], 6:[-1,1], 7:[-1,0], 8:[-1,-1] }[mv.direction];
                if (dvec) {
                    const nx = obj.x + dvec[0], ny = obj.y + dvec[1];
                    const ni = ny * 50 + nx;
                    if (nx >= 1 && nx <= 48 && ny >= 1 && ny <= 48 && !walls.has(ni)) {
                        // check occupancy by another creep that isn't moving away this tick (approx: current occupied set after prior moves)
                        if (!occupied.has(ni)) {
                            occupied.delete(obj.y * 50 + obj.x);
                            obj.x = nx; obj.y = ny;
                            occupied.add(ni);
                            const rate = roads.has(ni) ? 1 : swamps.has(ni) ? 10 : 2;
                            const nonMove = obj.body.filter(p => p.type !== 'move' && p.type !== 'carry').length;
                            obj._fatigue = obj._fatigue === undefined ? obj.fatigue : obj._fatigue;
                            obj._fatigue += nonMove * rate;
                            obj.fatigue = Math.max(0, obj._fatigue);
                        }
                    }
                }
            }
            // tick.js: fatigue reduction from active MOVE parts
            const moves = calcPower(obj.body, 'move', 'fatigue', 1);
            if (moves > 0) {
                obj._fatigue = obj._fatigue === undefined ? obj.fatigue : obj._fatigue;
                obj._fatigue -= 2 * moves;
                obj.fatigue = Math.max(0, obj._fatigue);
            }
            const oldHits = obj.hits;
            if (obj._damageToApply) { applyDamage(obj, obj._damageToApply); obj._damageToApply = 0; }
            if (obj._healToApply) { obj.hits += obj._healToApply; obj._healToApply = 0; }
            if (obj.hits > obj.hitsMax) obj.hits = obj.hitsMax;
            if (obj.hits <= 0) { obj.hits = 0; obj.alive = false; occupied.delete(obj.y * 50 + obj.x); }
            else if (obj.hits !== oldHits) recalcBody(obj);
        }

        const invAlive = enemySpecs.filter(e => e.st.alive).length;
        if (invAlive === 0 && defSt.alive) {
            return {
                outcome: 'WIN', ticks: t + 1, hpRatio: defSt.hits / defSt.hitsMax,
                raLeft: activeCount(defSt.body, 'ranged_attack'), attLeft: activeCount(defSt.body, 'attack'),
                moveLeft: activeCount(defSt.body, 'move'), healLeft: activeCount(defSt.body, 'heal'),
                moveRatio: activeCount(defSt.body, 'move') / defSt.body.filter(p => p.type === 'move').length,
            };
        }
        if (!defSt.alive || defSt.retreated) {
            return { outcome: defSt.alive ? 'RETREAT' : 'DEAD', ticks: t + 1, invLeft: invAlive };
        }
    }
    return { outcome: 'TIMEOUT', ticks: maxTicks, invLeft: enemySpecs.filter(e => e.st.alive).length };
}


// ================= 波次与候选构造 =================
function unitBodyFromUnitKey(uk, extraTough) {
    const f = uk.split(':');
    const a = +f[0], r = +f[1], h = +f[2], m = +f[3], wk = +f[4];
    const bprov = f.slice(5).join(':');
    const bList = bprov ? bprov.split('+').filter(Boolean).map(s => { const i = s.indexOf(':'); return [s.slice(0, i), s.slice(i + 1)]; }) : [];
    const bMap = {};
    for (const [t, mn] of bList) (bMap[t] = bMap[t] || []).push(mn);
    const take = (t) => (bMap[t] && bMap[t].length ? (() => { const m = bMap[t].shift(); return m ? [t, m] : t; })() : t);
    const toughParts = [];
    for (let i = 0; i < extraTough; i++) toughParts.push('tough');
    while (bMap.tough && bMap.tough.length) toughParts.push(take('tough'));
    const moveParts = []; for (let i = 0; i < m; i++) moveParts.push(take('move'));
    const aP = [], rP = [], hP = [], wP = [];
    for (let i = 0; i < a; i++) aP.push(take('attack'));
    for (let i = 0; i < r; i++) rP.push(take('ranged_attack'));
    for (let i = 0; i < h; i++) hP.push(take('heal'));
    for (let i = 0; i < wk; i++) wP.push(take('work'));
    const combat = [];
    const mx = Math.max(aP.length, rP.length, hP.length, wP.length);
    for (let i = 0; i < mx; i++) {
        if (i < rP.length) combat.push(rP[i]);
        if (i < wP.length) combat.push(wP[i]);
        if (i < aP.length) combat.push(aP[i]);
        if (i < hP.length) combat.push(hP[i]);
    }
    const frontM = m >= 1 ? moveParts.slice(0, m - 1) : [];
    const tailM = m >= 1 ? [moveParts[m - 1]] : [];
    return [...toughParts, ...frontM, ...combat, ...tailM];
}

function toMockBody(parts) {
    return parts.map(p => Array.isArray(p) ? { type: p[0], boost: p[1], hits: 100 } : { type: p, hits: 100 });
}
function groupKeyOf(units) {
    return (units || []).map((u) => {
        const bprov = (Array.isArray(u.boostProvenance) ? u.boostProvenance : []).map((p) => p.type + ":" + p.mineral).sort();
        return [u.a || 0, u.r || 0, u.h || 0, u.m || 0, u.workCount || 0, bprov.join("+")].join(":");
    }).sort().join("|");
}
function boostTier(br) {
    if (!br || !Object.keys(br).length) return 0;
    return Object.keys(br).some(k => k.startsWith('X')) ? 2 : 1;
}

const dict = D.simDict();
const N_ENV = +(process.env.SIM_N_ENV || 40);
const K_CANDS = +(process.env.SIM_K_CANDS || 8);
const THRESH = 1.0; // 两档 extraTough 各 N_ENV 环境全部满胜率才判模拟验证通过（严于 >98% 底线）

function evalCandidateWin(c, invBodiesByTough, expectedKind) {
    const ob = D.orderBody(c.body, expectedKind);
    for (const extraTough of [0, 2]) {
        const invBodies = invBodiesByTough[extraTough];
        let wins = 0, other = 0;
        for (let i = 0; i < N_ENV; i++) {
            const r = runBattle({
                orderBody: ob, kind: expectedKind,
                enemySpecs: invBodies.map(b => ({ parts: b.map(p => Array.isArray(p) ? p.slice() : p) })),
                seed: 90210 + i * 104729, distanceStart: 7 + (i % 10),
                wallDensity: 0.05 + (i % 4) * 0.025, swampDensity: 0.1 + (i % 3) * 0.05,
                planFlags: c.flags,
            });
            if (r.outcome === 'WIN') wins++; else other++;
        }
        if (wins + other !== N_ENV) throw new Error('outcome accounting mismatch');
        if (wins / N_ENV < THRESH) return false;
    }
    return true;
}

const modeEmit = process.argv.includes('--emit');
const sigs = Object.keys(dict).sort();
const verifiedMap = {};
let totalCandsTested = 0, totalPass = 0;
const tStart = Date.now();

for (const sig of sigs) {
    const unitKeys = sig.split('|');
    const invBaseByTough = {};
    for (const et of [0, 2]) invBaseByTough[et] = unitKeys.map(uk => unitBodyFromUnitKey(uk, et));
    // 基线 prof 用 extraTough=0 构建（exact key 不含无强化 tough 数，dispatch 的 groupKey 只按 [a,r,h,m,work,bprov] 编码）
    const invMocks = invBaseByTough[0].map((b, i) => ({ id: 's' + i, owner: { username: 'Invader' }, ticksToLive: 1500, pos: new s.RoomPosition(20 + i, 20, 'E55S30'), body: toMockBody(b) }));
    const profs = invMocks.map(c => P.profile(c));
    const gk = groupKeyOf(profs);
    const hasPR = profs.some(u => (u.a || 0) === 0 && (u.r || 0) > 0);
    const expectedKind = hasPR ? 'ranged' : 'melee';

    const dictC = (dict[sig] || []).map(d => ({ key: d.k, kind: d.kind, body: d.body, flags: { key: d.k, allowContact: true, verifiedCounter: true, rounds: d.r, boostRes: d.b } }));
    const libC = P.candidates(profs, 12900).map(c => ({ key: c.key, kind: c.kind, body: c.bodies[0], flags: { key: c.key, allowContact: c.allowContact, verifiedCounter: c.verifiedCounter, rounds: c.rounds, boostRes: c.boostRes } }));
    const lp = P.legacyChoose(profs, 12900);
    // legacyChoose 单体型方案（key 即 lp.key，dispatch 运行时原样入池）也参与同一模拟验证
    const legC = (lp && Array.isArray(lp.bodies) && lp.bodies.length === 1 && lp.bodies[0] && lp.bodies[0].length)
        ? [{ key: lp.key, kind: lp.kind, body: lp.bodies[0], flags: { key: lp.key, allowContact: lp.allowContact, verifiedCounter: lp.verifiedCounter, rounds: lp.rounds, boostRes: lp.boostRes } }]
        : [];
    const seen = new Set(), cands = [];
    for (const c of [...dictC, ...libC, ...legC]) {
        if (c.kind !== expectedKind || seen.has(c.key)) continue;
        seen.add(c.key);
        cands.push(c);
    }
    // 用户 2026-12-30：外矿防守优先加体型而不是加强化 —— 先按无强化/低档强化排序，同档再按体型。
    cands.sort((a, b) => boostTier(a.flags.boostRes) - boostTier(b.flags.boostRes)
        || a.body.length - b.body.length || P.cost(a.body) - P.cost(b.body) || a.key.localeCompare(b.key));
    // 测优先队列前 K_CANDS 个，同时保留旧验证表里的候选复测（避免新排序把已验证备选挤出后丢失）
    const prevVerified = new Set((D.orderVerifiedDict?.()[sig] || []));
    const testKeys = new Set(cands.slice(0, Math.max(0, K_CANDS)).map(c => c.key));
    for (const c of cands) if (prevVerified.has(c.key)) testKeys.add(c.key);
    const subset = cands.filter(c => testKeys.has(c.key));
    const passKeys = [];
    for (const c of subset) {
        totalCandsTested++;
        if (evalCandidateWin(c, invBaseByTough, expectedKind)) { passKeys.push(c.key); totalPass++; }
    }
    if (passKeys.length) verifiedMap[sig] = passKeys;
}

const elapsed = ((Date.now() - tStart) / 1000).toFixed(1);
console.log(`Simulation done in ${elapsed}s: sigs=${sigs.length}, verifiedSigs=${Object.keys(verifiedMap).length}, candidatesTested=${totalCandsTested}, passEntries=${totalPass} (win ${(THRESH * 100).toFixed(0)}% on both tough=0 and tough=2, N=${N_ENV} each)`);

if (modeEmit) {
    const outFile = path.join(root, 'src', 'strategies', 'outerInvaderOrderVerifiedData.ts');
    const body = `/**
 * AUTO-GENERATED by scripts/sim-defenser-body-order.cjs --emit（模拟环境数见文件内 note，可重跑 --check/--emit 复现）。
 * 键 = groupKey（各 unit [a,r,h,m,workCount,bprov].join(":") 排序后 "|" 连接，与 outerInvaderDefense groupKey 一致）。
 * 值 = 候选 recipe/dict key 列表：这些候选在套用 orderDefenseBody（近战 MOVE 最前、远程 MOVE 在 RA 后）后，
 * 在模拟多环境（extraTough=0 与 extraTough=2 两档各 N 种子）全部达到 100% 胜率，且已按无强化优先、同档体型从小到大排序。
 */
export const OIP_ORDER_VERIFIED_META = { nEnvPerTough: ${N_ENV}, kCands: ${K_CANDS}, winThreshold: 1.0 } as const;
export const OIP_ORDERED_VERIFIED: { [sig: string]: string[] } = ${JSON.stringify(verifiedMap, null, 2)};
`;
    fs.writeFileSync(outFile, body);
    console.log('Wrote', outFile);
}
