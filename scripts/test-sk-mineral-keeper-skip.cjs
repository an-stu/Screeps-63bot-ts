#!/usr/bin/env node
/**
 * 用户硬规格回归（2026-12-29）：
 *  1) E56S25 等不采矿物的 SK 房不去击杀 mineral 的 Source Keeper（即便有搬运车/矿工贴近它 8 格内）；
 *  2) keeperOnly 满血 keeper 目标平级按「离自己最近」选，不按 id 字典序跨图乱追；
 *  3) 不采矿物且防守编制 1 只时，岗位分组为单组且只包含活跃能量巢（3 个），不含 mineral 巢。
 *
 * 测试调用真实打包 bundle 的 Creep.prototype.outerDefense、StationSources.outerDefenseLairGroups /
 * outerDefensePosts / defenseLairsForWork（不桩这些被测函数本身）。
 * 用法：npm run build 后 node scripts/test-sk-mineral-keeper-skip.cjs [bundlePath]
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const mockSandbox = require('./mock-sandbox.cjs');

const root = path.resolve(__dirname, '..');
const bundlePath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'dist', 'main.js');
const TERRAIN_STR = "1111111111000000000000001111111111111111111111111111111111100000000000000001111111111111111111111111111111110020000000000000000111111111111111111111111111111122220002000000000000000000211111001111111111111111102202020000000022000000000000000001111100112011111002020000000000020000000022200000011111001000011110000000000022200000000000222222221111100010000011000000000110222020000000000022222211111000000000000000000011111112200000000000200000011110000000000000000000111111112000000000000000000011022000000000000000001111111110000111002200000000200000000000000022000001111111110001111000000000002000000000000000000000002001111100001111000011002000000000000000000000000000001110000011110001111120000000000110000000020000000000000001111000001111100000000011110000000000000000000000111100000001111000000011111110000000000002000000001111000000011100000000111111110000000002020000000011110000001111000000001111111110000000020000000000011000001111110000000011111111100002000200000000000000000111111100000000111111111000000000000000000000000011111111000000001111111110000000002000000000000000111111110000000011111111100000000000000000000000000111111000000000111111111100000000000000011100000022211100000000001111111111000000000000001111100000220000000000000011111111110000000000200011111000000000200020000000111111111000000000000000111100000000000000220000001111111110000000000000001110000000000000002200000011111111100000000000000111100000002000000022000000111111111100000000000001111000000000000000222000001111111111111102000200011110000000000000000022000011111111111111120000002011000000000000000000020000111111111111111000000000000000000000000000000220001111111111111110000000000000001111100000000002200011111111111111100000000000000111111100000000020000111111111111111002001111112001111111000000000200001111111111111111020111111110001111112000000002000011111111111122111001111111100001111110000000000000111111111110002111001111111000022111110000222000001111111111100001111001111100000222111110000000000011100111111000011110000000000000221111100222000000110000001120000011200000000000000111111000200000001000000220000020000000000110000001111100000020200010000002200000000022200011110000011110000000222200110211100000002000002001111100000000000000002222001111111100000000000000011111000000000000000002200011111111000000002000000111111000000000000002000000111111110000000000000001111110000000000011000000001111111100000000000000111111100000000001111000000111111111000000001111111111111000000000111110000011";
const SRCS = [{"id": "59f1a6cc82100e1594f409f4", "x": 35, "y": 3}, {"id": "59f1a6cc82100e1594f409f6", "x": 6, "y": 17}, {"id": "59f1a6cc82100e1594f409f8", "x": 14, "y": 32}];
const LAIRS = [{"id": "59f1a6cc82100e1594f409f5", "x": 39, "y": 3}, {"id": "59f1a6cc82100e1594f409f7", "x": 8, "y": 18}, {"id": "59f1a6cc82100e1594f409f9", "x": 19, "y": 37}, {"id": "59f1a6cc82100e1594f409fa", "x": 37, "y": 38}];
const ROAD_KEYS = new Set([[33, 5], [33, 6], [34, 7], [37, 10], [38, 11], [39, 11], [40, 11], [41, 11], [42, 11], [43, 12], [44, 13], [45, 14], [46, 15], [47, 16], [48, 17], [20, 27], [17, 30], [1, 13], [2, 13], [16, 31], [3, 13], [4, 13], [18, 29], [21, 26], [22, 25], [23, 24], [24, 23], [25, 22], [26, 21], [27, 20], [28, 19], [29, 19], [30, 19], [31, 18], [32, 17], [8, 15], [33, 16], [6, 15], [34, 15], [7, 15], [35, 14], [36, 13], [37, 12], [9, 14], [10, 13], [11, 12], [12, 11], [13, 10], [14, 9], [15, 8], [16, 7], [17, 6], [18, 5], [19, 5], [20, 5], [19, 28], [21, 5], [22, 5], [23, 6], [8, 16], [24, 6], [25, 6], [26, 6], [27, 6], [28, 6], [29, 6], [30, 6], [5, 14], [9, 17], [10, 18], [32, 6], [14, 22], [15, 23], [16, 24], [17, 25], [18, 26], [19, 27], [20, 28], [21, 29], [22, 30], [23, 31], [24, 32], [25, 33], [26, 34], [27, 35], [28, 36], [29, 37], [30, 38], [30, 39], [31, 40], [32, 42], [32, 43], [33, 44], [32, 41], [34, 45], [35, 46], [36, 47], [37, 48], [46, 39], [45, 40], [38, 47], [39, 46], [40, 45], [42, 43], [43, 42], [47, 38], [48, 37], [41, 44], [35, 8], [31, 6], [36, 9], [12, 20], [11, 19], [13, 21], [44, 41]].map(r => r[0] + ',' + r[1]));
const WORK_TILES = new Set(['34,4', '15,32', '7,16']);
const MINERAL = { id: 'minK_obj', mineralType: 'K', x: 38, y: 40, mineralAmount: 10000 };

function tc(x, y) { return (x < 0 || x > 49 || y < 0 || y > 49) ? 1 : Number(TERRAIN_STR[y * 50 + x]); }
function eff(body, p) { return body.filter(b => b.type === p && b.hits > 0).length; }
function recalc(body, total) {
    let h = total;
    for (let i = body.length - 1; i >= 0; i--) { body[i].hits = h > 100 ? 100 : Math.max(0, h); h -= 100; if (h < 0) h = 0; }
}

function loadEnv() {
    const env = mockSandbox.createSandbox({ otherShard: true, extraConstants: mockSandbox.loadOfficialConstants() });
    const s = env.sandbox;
    const terrainObj = { get: (x, y) => tc(x, y) };
    s.Game.map.getRoomTerrain = () => terrainObj;
    const fn = vm.runInContext(`(function(require, module, exports, __filename, __dirname) {\n${fs.readFileSync(bundlePath, 'utf8')}\n})`, env.context, { filename: bundlePath });
    const mod = { exports: {} };
    fn(s.require, mod, mod.exports, bundlePath, path.dirname(bundlePath));
    s.RoomPosition.prototype.getRangeTo = function (o) {
        if (o && o.pos) o = o.pos;
        if (o.roomName && o.roomName !== this.roomName) return 999;
        return Math.max(Math.abs(this.x - o.x), Math.abs(this.y - o.y));
    };
    s.RoomPosition.prototype.inRangeTo = function (o, r) { return this.getRangeTo(o) <= r; };
    s.RoomPosition.prototype.findInRange = function (type, r, opts) {
        const room = s.Game.rooms[this.roomName];
        const list = room ? (type === s.FIND_HOSTILE_CREEPS ? room.getHostileCreeps() : room.myCreeps.filter(c => c.alive)) : [];
        const arr = list.filter(e => Math.max(Math.abs(e.pos.x - this.x), Math.abs(e.pos.y - this.y)) <= r);
        return opts && opts.filter ? arr.filter(opts.filter) : arr;
    };
    s.RoomPosition.prototype.findClosestByRange = function (arr) {
        let best = null, bd = 1e9;
        for (const it of (arr || [])) { const d = Math.max(Math.abs(it.pos.x - this.x), Math.abs(it.pos.y - this.y)); if (d < bd) { bd = d; best = it; } }
        return best;
    };
    s.RoomPosition.prototype.walkable = function () {
        return this.x >= 1 && this.x <= 48 && this.y >= 1 && this.y <= 48 && tc(this.x, this.y) !== 1 && !SRCS.some(k => k.x === this.x && k.y === this.y);
    };
    s.RoomPosition.prototype.lookFor = function (type) {
        const room = s.Game.rooms[this.roomName];
        if (!room) return [];
        if (type === 'terrain' || type === s.LOOK_TERRAIN) return [tc(this.x, this.y) === 1 ? 'wall' : (tc(this.x, this.y) === 2 ? 'swamp' : 'plain')];
        if (type === s.LOOK_STRUCTURES || type === 'structure') return room.lookForAt ? room.lookForAt(s.LOOK_STRUCTURES, this.x, this.y) : [];
        return [];
    };
    if (s.PathFinder && !s.PathFinder.search) s.PathFinder.search = () => ({ incomplete: false, path: [] });
    else if (s.PathFinder) s.PathFinder.search = () => ({ incomplete: false, path: [{ x: 0, y: 0 }] });
    return { s, terrainObj };
}

function astarStep(from, goal, range, opts) {
    const plain = opts.plainCost != null ? opts.plainCost : 2;
    const swamp = opts.swampCost != null ? opts.swampCost : 10;
    const cm = (x, y) => {
        const k = x + ',' + y;
        if (SRCS.some(o => o.x === x && o.y === y)) return 255;
        if (ROAD_KEYS.has(k)) return 1;
        if (WORK_TILES.has(k)) return 40;
        return 0;
    };
    const costE = (x, y) => { const c = cm(x, y); return c > 0 ? c : ((tc(x, y) & 2) ? swamp : plain); };
    const ok = (x, y) => x >= 1 && x <= 48 && y >= 1 && y <= 48 && tc(x, y) !== 1 && cm(x, y) !== 255;
    const q = [[0, from.x, from.y]], seen = new Map([[from.x + ',' + from.y, 0]]), prev = new Map();
    let best = null, it = 0;
    while (q.length && it++ < 3000) {
        let mi = 0; for (let i = 1; i < q.length; i++) if (q[i][0] < q[mi][0]) mi = i;
        const [c, x, y] = q.splice(mi, 1)[0];
        if (Math.max(Math.abs(x - goal.x), Math.abs(y - goal.y)) <= range) { best = [x, y]; break; }
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const nx = x + dx, ny = y + dy;
            if (!ok(nx, ny)) continue;
            const nc = c + costE(nx, ny), k = nx + ',' + ny;
            if (nc < (seen.get(k) ?? Infinity)) { seen.set(k, nc); prev.set(k, [x, y]); q.push([nc, nx, ny]); }
        }
    }
    if (!best) return null;
    let cur = best;
    while (true) {
        const p = prev.get(cur[0] + ',' + cur[1]);
        if (!p) return { x: best[0], y: best[1] };
        if (p[0] === from.x && p[1] === from.y) return { x: cur[0], y: cur[1] };
        cur = p;
    }
}

function makeWorld(s, terrainObj) {
    const RP = s.RoomPosition;
    const S = s.StationSources;
    s.Memory.rooms = s.Memory.rooms || {};
    s.Memory.rooms.E56S25 = { outerLairCount: 4, stationSources: {} };
    s.Memory.marketSettings = {};
    // 只桩与战斗/岗位无关的退役辅助
    S.outerRetreatCheck = () => null;
    S.squadDefenderShouldRecycle = () => false;
    S.outerDefenderIdleShouldRetire = () => false;
    S.parkOuterDefender = () => true;
    S.defenderCoreTarget = () => null;

    const lairObjs = LAIRS.map(l => ({ id: l.id, structureType: s.STRUCTURE_KEEPER_LAIR || 'keeperLair', pos: new RP(l.x, l.y, 'E56S25') }));
    const srcObjs = SRCS.map(o => ({ id: o.id, pos: new RP(o.x, o.y, 'E56S25'), effects: [] }));
    const mineralObj = { id: MINERAL.id, mineralType: 'K', pos: new RP(MINERAL.x, MINERAL.y, 'E56S25'), mineralAmount: 5000 };
    const sks = [], myCreeps = [], objMap = {};
    s.Game.getObjectById = id => objMap[id] || null;

    function mkSk(idSuffix, lairIdx, x, y) {
        const lairId = LAIRS[lairIdx].id;
        const body = [...Array(17).fill('tough'), ...Array(13).fill('move'), ...Array.from({ length: 10 }, () => ['attack', 'ranged_attack']).flat()].map(t => ({ type: t, hits: 100 }));
        const sk = {
            id: idSuffix, name: 'Keeper' + lairId, owner: { username: 'Source Keeper' },
            body, hits: 5000, hitsMax: 5000, alive: true, pos: new RP(x, y, 'E56S25'),
            getActiveBodyparts(p) { return eff(this.body, p); },
            getPartCnt(p) { return this.body.filter(b => b.type === p).length; },
        };
        sks.push(sk); objMap[sk.id] = sk;
        return sk;
    }
    function mkMy(name, role, x, y) {
        const isDef = role === 'outerHarvestDefenser';
        const types = isDef ? S.outerKeeperMeleeDefenseBody() : [...Array(15).fill('carry'), ...Array(15).fill('move')];
        const c = {
            name, owner: { username: 'an_w' }, role,
            memory: { role, roomName: 'E58S26', tasks: isDef ? [{ taskName: 'outerDefense', id: SRCS[0].id, roomName: 'E56S25', x: SRCS[0].x, y: SRCS[0].y }] : [{ taskName: 'harvestEnergyOuterCarry', roomName: 'E56S25' }] },
            body: types.map(t => ({ type: t, hits: 100 })), hits: types.length * 100, hitsMax: types.length * 100,
            alive: true, pos: new RP(x, y, 'E56S25'), room: room, fatigue: 0,
            getActiveBodyparts(p) { return eff(this.body, p); },
            getPartCnt(p) { return this.body.filter(b => b.type === p).length; },
            headTask() { return this.memory.tasks[0]; },
        };
        c.attack = function (t) { this._atk = t; return c.pos.getRangeTo(t.pos) <= 1 ? 0 : -9; };
        c.heal = function (t) { this._healT = t; return c.pos.getRangeTo(t.pos) <= 1 ? 0 : -9; };
        c.rangedHeal = function (t) { this._rhealT = t; return c.pos.getRangeTo(t.pos) <= 3 ? 0 : -9; };
        c.rangedAttack = function (t) { this._raT = t; return c.pos.getRangeTo(t.pos) <= 3 ? 0 : -9; };
        c.moveTo = function (g, o) { const p = g.pos || g; c._mw = { x: p.x, y: p.y, r: (o && o.range != null) ? o.range : 0, opts: o || {} }; return 0; };
        if (isDef) { c.outerDefense = s.Creep.prototype.outerDefense; c.memory.defenseGroup = 0; c.memory.defenseLairIds = 'old-group'; }
        myCreeps.push(c); objMap[c.name] = c;
        return c;
    }

    const room = {
        name: 'E56S25', memory: s.Memory.rooms.E56S25, lairs: lairObjs, myCreeps, sks,
        getTerrain: () => terrainObj,
        getHostileStructures: () => lairObjs,
        getHostileCreeps: () => sks.filter(k => k.alive),
        find(type) {
            if (type === s.FIND_SOURCES) return srcObjs;
            if (type === s.FIND_MINERALS) return [mineralObj];
            if (type === s.FIND_HOSTILE_STRUCTURES) return lairObjs;
            if (type === s.FIND_STRUCTURES) return lairObjs;
            if (type === s.FIND_MY_CREEPS) return myCreeps.filter(c => c.alive);
            if (type === s.FIND_HOSTILE_CREEPS) return sks.filter(k => k.alive);
            if (type === s.FIND_MY_STRUCTURES) return [];
            return [];
        },
        lookForAt(type, x, y) {
            if (type === s.LOOK_CREEPS || type === 'creep') return [...myCreeps, ...sks].filter(c => c.alive && c.pos.x === x && c.pos.y === y);
            if (type === s.LOOK_STRUCTURES || type === 'structure') return ROAD_KEYS.has(x + ',' + y) ? [{ structureType: 'road' }] : [];
            return [];
        },
    };
    for (const c of myCreeps) c.room = room;
    s.Game.rooms = { E56S25: room };
    return { room, sks, myCreeps, objMap, mkSk, mkMy, S, RP, lairObjs, srcObjs };
}

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('PASS', name); }
    catch (e) { failed++; console.error('FAIL', name, '\n ', e && e.stack ? e.stack : e); }
}

test('1. 多 tick 真实 outerDefense：有搬运车贴近 mineral keeper（≤8格）时也绝不锁定/伤害/击杀 mineral keeper，而能量 keeper 被正常击杀', () => {
    const { s, terrainObj } = loadEnv();
    const w = makeWorld(s, terrainObj);
    const lairFa = LAIRS.find(l => l.pos || (l.x === 37 && l.y === 38));
    const faIdx = LAIRS.findIndex(l => l.x === 37 && l.y === 38);
    assert.ok(faIdx >= 0, '找到 mineral 巢 (37,38)');
    // mineral keeper 放在 (37,38) 附近，且 id 字典序远小于能量 keeper（旧代码按 id 排序会优先选它）
    const minKeeper = w.mkSk('00000000000000000000m1', faIdx, 38, 39);
    const enIdx = LAIRS.findIndex(l => l.id !== LAIRS[faIdx].id);
    // 放一个能量源巢 keeper（f5 lair (39,3) -> 放在 (36,4)）
    const f5Idx = LAIRS.findIndex(l => l.x === 39 && l.y === 3);
    const enKeeper = w.mkSk('zzzzzzzzzzzzzzzzzzzzen', f5Idx, 36, 4);
    // 两名搬运车紧贴 mineral keeper（距它 <8 格，落在旧「距友军≤8」分支内）
    const car1 = w.mkMy('carrier_near1', 'outerHarvestEnergyCarrier', 33, 40);
    const car2 = w.mkMy('carrier_near2', 'outerHarvestEnergyCarrier', 34, 39);
    const def = w.mkMy('def_single', 'outerHarvestDefenser', 32, 20);

    // 前置：defenseLairsForWork 必须为 3 个能量巢（不含 mineral 巢）
    const workLairs = w.S.defenseLairsForWork(w.room);
    assert.equal(workLairs.length, 3, 'defenseLairsForWork 应为 3 个能量巢');
    assert.ok(workLairs.every(l => l.id !== LAIRS[faIdx].id), 'defenseLairsForWork 不含 mineral 巢');
    assert.ok(def.pos.getRangeTo(minKeeper.pos) <= 8 || Math.max(Math.abs(33 - minKeeper.pos.x), Math.abs(40 - minKeeper.pos.y)) <= 8, '搬运车距 mineral keeper ≤8 格');

    let minTargetTicks = 0, minAttackSeen = 0;
    for (let t = 1; t <= 200; t++) {
        s.Game.time = t;
        for (const c of w.myCreeps) { c._atk = null; c._healT = null; c._rhealT = null; c._mw = null; }
        if (def.alive) def.outerDefense();
        if (def.memory.targetId === minKeeper.id) minTargetTicks++;
        if (def._atk === minKeeper || def._raT === minKeeper) minAttackSeen++;
        // 只结算对我方/目标爬的伤害（简化物理，足够验证目标选择是否攻击 mineral keeper）
        for (const c of w.myCreeps) {
            if (!c.alive) continue;
            if (c._atk && c._atk.alive && c.pos.getRangeTo(c._atk.pos) <= 1) {
                c._atk.hits = Math.max(0, c._atk.hits - 30 * eff(c.body, 'attack'));
                if (c._atk.hits <= 0) c._atk.alive = false;
            }
            if (c._healT && c._healT.alive) c._healT.hits = Math.min(c._healT.hitsMax, c._healT.hits + 48);
            if (c._mw && c.fatigue <= 0) {
                const st = astarStep({ x: c.pos.x, y: c.pos.y }, { x: c._mw.x, y: c._mw.y }, c._mw.r, c._mw.opts);
                if (st && !w.myCreeps.concat(w.sks).some(o => o !== c && o.alive && o.pos.x === st.x && o.pos.y === st.y)) {
                    c.pos.x = st.x; c.pos.y = st.y;
                    const nonM = c.body.filter(b => b.type !== 'move').length;
                    c.fatigue = nonM * (ROAD_KEYS.has(st.x + ',' + st.y) ? 1 : ((tc(st.x, st.y) & 2) ? 10 : 2));
                }
            }
            c.fatigue = Math.max(0, c.fatigue - 2 * eff(c.body, 'move'));
        }
    }
    assert.equal(minTargetTicks, 0, `mineral keeper 被锁定次数必须为 0，实际 ${minTargetTicks}`);
    assert.equal(minAttackSeen, 0, `mineral keeper 被攻击次数必须为 0，实际 ${minAttackSeen}`);
    assert.ok(minKeeper.alive && minKeeper.hits === 5000, `mineral keeper 必须完好无损（满血存活），实际 hp=${minKeeper.hits} alive=${minKeeper.alive}`);
    assert.ok(!enKeeper.alive || enKeeper.hits < enKeeper.hitsMax, '能量 keeper 必须被防守爬正常追打/击杀（证明没有干脆全体罢工）');
});

test('2. keeperOnly 两只同血量满血能量 keeper：选离爬最近的，不按 id 字典序选远的', () => {
    const { s, terrainObj } = loadEnv();
    const w = makeWorld(s, terrainObj);
    const f5Idx = LAIRS.findIndex(l => l.x === 39 && l.y === 3);
    const f7Idx = LAIRS.findIndex(l => l.x === 8 && l.y === 18);
    // 近 keeper id 字典序大（zz_near，巢 f5 旁 (36,4)），远 keeper id 字典序小（aa_far，巢 f7 旁 (8,18)）
    const nearK = w.mkSk('zz_near', f5Idx, 36, 4);
    const farK = w.mkSk('aa_far', f7Idx, 8, 18);
    const def = w.mkMy('def_near_test', 'outerHarvestDefenser', 35, 7);
    w.objMap[def.name] = def;
    s.Game.time = 5;
    def._atk = null; def._mw = null;
    def.outerDefense();
    assert.equal(def.memory.targetId, nearK.id, `满血同 HP 应选最近能量 keeper ${nearK.id}，实际选中 ${def.memory.targetId}`);
});

test('3. 不采矿物且防守配额 1 只：outerDefenseLairGroups 为单组只含 3 个活跃能量巢，outerDefensePosts 覆盖全部 3 能量巢', () => {
    const { s, terrainObj } = loadEnv();
    const w = makeWorld(s, terrainObj);
    const def = w.mkMy('def_group_test', 'outerHarvestDefenser', 35, 7);
    w.objMap[def.name] = def;
    assert.equal(w.S.outerDefenseQuota(w.room, 'E56S25'), 1, '默认防守配额为 1');
    const allLairs = w.S.defenseLairs(w.room);
    const groups = w.S.outerDefenseLairGroups(w.room, allLairs);
    assert.equal(groups.length, 1, '岗位分组应为 1 组');
    assert.equal(groups[0].length, 3, '该组应包含全部 3 个能量巢');
    const gIds = groups[0].map(l => l.id);
    assert.ok(!gIds.includes(LAIRS.find(l => l.x === 37 && l.y === 38).id), '岗位分组绝不能包含 mineral 巢');
    const posts = w.S.outerDefensePosts(def);
    assert.equal(posts.length, 3, '单只防守爬 outerDefensePosts 应覆盖全部 3 个能量巢');
    assert.ok(posts.every(p => gIds.includes(p.id)), 'outerDefensePosts 与活跃能量巢一致');
});

console.log(`test-sk-mineral-keeper-skip: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
