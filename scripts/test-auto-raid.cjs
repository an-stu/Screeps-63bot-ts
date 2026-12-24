#!/usr/bin/env node
/**
 * StrategyAutoRaid 全自动拆建掠夺回归测试（直接跑 TS bundle）：
 *  1. 体型 / 强化配方 / ROLE_PRIORITY 正优先级（低桶与 MIN_CPU 仍可执行）。
 *  2. selectAutoRaidGoal 只选 tower/spawn/nuker/powerSpawn/extension 与挡路/压货 rampart，
 *     绝不把 lab/storage/terminal/controller 选成攻击目标。
 *  3. autoRaidM 只用 rangedAttack（禁群攻/近战/dismantle）+ 自奶，清完后转 recycleCreep。
 *  4. selectLootCandidate 非能量按市价优先、能量最后，跳过压 ram 建筑；autoRaidH 回主房按
 *     目标剩余空间限额 transfer（绝不超容量 ERR_FULL 死循环），搬空或收到 autoRetire 自动回收。
 *  5. canTransit / findSafeRoute：他人认领途经房不放行、我方或 controller 0 级无人房放行。
 *  6. StrategyAutoRaid.exec 全自动状态机：发现敌房选最近安全 donor -> 全场最多 1 只 M ->
 *     拆完立刻转 loot 并按 bucket 放开并发 H -> lootDone 退役回收 -> 标记 done 且不重复派。
 */
const assert = require('node:assert/strict');
const mock = require('./mock-sandbox.cjs');

const { sandbox: s } = mock.loadTsBundle({ otherShard: false, extraConstants: mock.loadOfficialConstants() });
const pro = s.StrategyAutoRaid;
assert.ok(pro, 'global.StrategyAutoRaid 已挂载');
assert.equal(typeof s.Creep.prototype.autoRaidM, 'function');
assert.equal(typeof s.Creep.prototype.autoRaidH, 'function');
assert.equal(typeof s.Creep.prototype.autoPrepWork, 'function');
assert.ok(s.ROLE_PRIORITY.dismantleST > 0 && s.ROLE_PRIORITY.dismantleSTHaul > 0);
assert.equal(s.ROLE_PRIORITY_ALLOWED(pro.ROLE_DISMANTLE), true);

s.Game.time = 100000;
s.Game.shard = { name: 'shard3' };
s.MIN_CPU = false;
s.WHO_AM_I = 'an_w';
s.global.WHO_AM_I = 'an_w';

function roomXY(name) {
    const m = name.match(/^([EW])(\d+)([NS])(\d+)$/);
    return { x: m[1] === 'E' ? +m[2] : -+m[2], y: m[3] === 'N' ? -+m[4] : +m[4] };
}
function xyRoom(x, y) {
    return (x >= 0 ? 'E' + x : 'W' + (-x - 1)) + (y >= 0 ? 'S' + y : 'N' + (-y - 1));
}
s.Game.map.getRoomLinearDistance = (a, b) => {
    const pa = roomXY(a), pb = roomXY(b);
    return Math.max(Math.abs(pa.x - pb.x), Math.abs(pa.y - pb.y));
};

const statusByRoom = {};
s.Game.map.getRoomStatus = (rn) => ({ status: statusByRoom[rn] || 'normal' });

function mockFindRoute(from, to, opts) {
    if (from === to) return [];
    const s0 = roomXY(from), s1 = roomXY(to);
    const prev = { [from]: null };
    const q = [from];
    while (q.length) {
        const cur = q.shift();
        if (cur === to) break;
        const cc = roomXY(cur);
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const nx = cc.x + dx, ny = cc.y + dy;
            if (Math.max(Math.abs(nx - s0.x), Math.abs(ny - s0.y)) > 40) continue;
            const rn = xyRoom(nx, ny);
            if (rn in prev) continue;
            if (opts && opts.routeCallback) {
                const cost = opts.routeCallback(rn);
                if (!isFinite(cost) || cost === Infinity) continue;
            }
            prev[rn] = cur;
            q.push(rn);
        }
    }
    if (!(to in prev)) return -1;
    const out = [];
    for (let cur = to; cur !== from; cur = prev[cur]) out.unshift({ room: cur, exit: 1 });
    return out;
}
s.Game.map.findRoute = mockFindRoute;
s.Game.map.getRoomTerrain = () => ({ get: () => 0 });

// ── 1. 体型与配方 ──
const mBody = pro.getDismantlerBody();
assert.equal(mBody.length, 50);
assert.equal(mBody[0], s.TOUGH);
assert.equal(mBody.filter(x => x === s.TOUGH).length, 6);
assert.equal(mBody.filter(x => x === s.RANGED_ATTACK).length, 22);
assert.equal(mBody.filter(x => x === s.MOVE).length, 10);
assert.equal(mBody.filter(x => x === s.HEAL).length, 12);
assert.deepEqual(JSON.parse(JSON.stringify(pro.getDismantlerBoost())), { XGHO2: 180, XKHO2: 660, XZHO2: 300, XLHO2: 360 });
const hBody = pro.getHaulerBody();
assert.equal(hBody.length, 50);
assert.equal(hBody.filter(x => x === s.CARRY).length, 40);
assert.equal(hBody.filter(x => x === s.MOVE).length, 10);
assert.deepEqual(JSON.parse(JSON.stringify(pro.getHaulerBoost())), { XKH2O: 1200, XZHO2: 300 });

s.Game.cpu.bucket = 5000;
assert.equal(pro.allowedHaulers(), 4, 'bucket 充足可并发 4 辆');
s.Game.cpu.bucket = 1800;
assert.equal(pro.allowedHaulers(), 2);
s.Game.cpu.bucket = 900;
assert.equal(pro.allowedHaulers(), 1);
s.Game.cpu.bucket = 5000;

// ── 假世界构造 ──
function makeStore(init, totalCap = 1000000) {
    const store = Object.assign({}, init);
    store.getResTypeList = () => Object.keys(store).filter(k => typeof store[k] === 'number' && store[k] > 0);
    store.getUsedCapacity = () => store.getResTypeList().reduce((a, k) => a + store[k], 0);
    store.getFreeCapacity = (res) => {
        if (store._resCap && res && store._resCap[res] !== undefined) return Math.min(store._resCap[res], totalCap - store.getUsedCapacity());
        return Math.max(0, totalCap - store.getUsedCapacity());
    };
    return store;
}

function makeWorld(roomName) {
    const tileMap = {};
    const posCache = {};
    function pos(px, py) {
        const key = px + ',' + py;
        if (!posCache[key]) {
            posCache[key] = {
                x: px, y: py, roomName,
                getRangeTo(o) { const p = o.pos || o; return Math.max(Math.abs(px - p.x), Math.abs(py - p.y)); },
                isNearTo(o) { return this.getRangeTo(o) <= 1; },
                isBorder() { return px === 0 || px === 49 || py === 0 || py === 49; },
                lookFor() { return tileMap[px + ',' + py] || []; },
            };
        }
        return posCache[key];
    }
    const allStructs = [];
    const byId = {};
    function add(type, px, py, extra = {}) {
        const obj = Object.assign({
            id: `${roomName}_${type}_${px}_${py}_${allStructs.length}`,
            structureType: type, my: false, hits: 1000, pos: pos(px, py),
        }, extra);
        (tileMap[px + ',' + py] || (tileMap[px + ',' + py] = [])).push(obj);
        allStructs.push(obj);
        byId[obj.id] = obj;
        return obj;
    }
    function remove(obj) {
        const arr = tileMap[obj.pos.x + ',' + obj.pos.y] || [];
        const i = arr.indexOf(obj); if (i >= 0) arr.splice(i, 1);
        const j = allStructs.indexOf(obj); if (j >= 0) allStructs.splice(j, 1);
        delete byId[obj.id];
    }
    return { roomName, tileMap, pos, allStructs, byId, add, remove };
}

// ── 2. 目标选择与保护规则 ──
{
    const w = makeWorld('W29N56');
    const lab = w.add(s.STRUCTURE_LAB, 10, 10, { store: makeStore({ XGHO2: 300 }) });
    const labRam = w.add(s.STRUCTURE_RAMPART, 10, 10);
    const sto = w.add(s.STRUCTURE_STORAGE, 12, 10, { store: makeStore({ energy: 500000 }) });
    const term = w.add(s.STRUCTURE_TERMINAL, 14, 10, { store: makeStore({ UL: 5000, energy: 10000 }) });
    const ctrl = w.add(s.STRUCTURE_CONTROLLER || 'controller', 5, 5, { my: false });
    const ext = w.add(s.STRUCTURE_EXTENSION, 20, 10, { hits: 100 });
    const nuker = w.add(s.STRUCTURE_NUKER || 'nuker', 22, 10);
    const ps = w.add(s.STRUCTURE_POWER_SPAWN || 'powerSpawn', 24, 10);
    const tower = w.add(s.STRUCTURE_TOWER, 18, 10);
    const spawn = w.add(s.STRUCTURE_SPAWN, 26, 10);
    const spawnRam = w.add(s.STRUCTURE_RAMPART, 26, 10);

    assert.equal(pro.canShootRaid(lab, w), false);
    assert.equal(pro.canShootRaid(sto, w), false);
    assert.equal(pro.canShootRaid(term, w), false);
    assert.equal(pro.canShootRaid(ctrl, w), false);
    assert.equal(pro.canShootRaid(labRam, w), true);
    assert.equal(pro.canShootRaid(ext, w), true);

    let g = pro.selectAutoRaidGoal({ pos: w.pos(18, 10), room: {} }, w.allStructs, p => p.lookFor());
    assert.equal(g.base, tower, 'tower 最先');
    w.remove(tower);
    g = pro.selectAutoRaidGoal({ pos: w.pos(18, 10), room: {} }, w.allStructs, p => p.lookFor());
    assert.equal(g.target, spawnRam, 'spawn 顶有 ram 先打 ram');
    w.remove(spawnRam);
    g = pro.selectAutoRaidGoal({ pos: w.pos(18, 10), room: {} }, w.allStructs, p => p.lookFor());
    assert.equal(g.base, spawn);
    w.remove(spawn);
    g = pro.selectAutoRaidGoal({ pos: w.pos(18, 10), room: {} }, w.allStructs, p => p.lookFor());
    assert.equal(g.base, nuker, 'nuker 在 spawn 之后、powerSpawn 之前');
    w.remove(nuker);
    g = pro.selectAutoRaidGoal({ pos: w.pos(18, 10), room: {} }, w.allStructs, p => p.lookFor());
    assert.equal(g.base, ps, 'powerSpawn 在 nuker 之后');
    w.remove(ps);
    g = pro.selectAutoRaidGoal({ pos: w.pos(18, 10), room: {} }, w.allStructs, p => p.lookFor());
    assert.equal(g.base, ext, 'extension 最后清');
    w.remove(ext);

    g = pro.selectAutoRaidGoal({ pos: w.pos(18, 10), room: {} }, w.allStructs, p => p.lookFor());
    assert.equal(g.target, labRam, '杀光目标建筑后只拆压 loot 建筑的 rampart 对象，绝不碰下方 lab');
    assert.equal(g.structure.structureType, s.STRUCTURE_RAMPART);
    w.remove(labRam);
    g = pro.selectAutoRaidGoal({ pos: w.pos(18, 10), room: {} }, w.allStructs, p => p.lookFor());
    assert.equal(g, undefined, '无剩余可拆目标（lab/storage/terminal 本体永不入选）');
}

// ── 3. autoRaidM 行为：只 rangedAttack + heal，清完 recycle ──
function makeCreep(opts) {
    const c = Object.create(s.Creep.prototype);
    Object.assign(c, opts);
    c.headTask = function () { return this.memory.tasks[0]; };
    c.lastTask = function () { return this.memory.tasks[this.memory.tasks.length - 1]; };
    c.execLastTask = function () {
        const t = this.memory.tasks[this.memory.tasks.length - 1];
        if (t && typeof this[t.taskName] === 'function') this[t.taskName]();
        return this;
    };
    c.calls = [];
    c.getActiveBodyparts = (type) => (type === s.HEAL ? 12 : 0);
    c.heal = () => { c.calls.push(['heal']); return s.OK; };
    c.rangedAttack = (obj) => { c.calls.push(['rangedAttack', obj]); return s.OK; };
    c.rangedMassAttack = () => { throw new Error('禁 rangedMassAttack'); };
    c.dismantle = () => { throw new Error('禁 dismantle'); };
    c.attack = () => { throw new Error('禁 attack'); };
    c.moveTo = (target) => { c.calls.push(['moveTo', target]); return s.OK; };
    c.withdraw = (obj, res, amt) => { c.calls.push(['withdraw', obj, res, amt]); return s.OK; };
    c.pickup = (obj) => { c.calls.push(['pickup', obj]); return s.OK; };
    c.transfer = (obj, res, amt) => { c.calls.push(['transfer', obj, res, amt]); return s.OK; };
    c.recycleCreep = () => { c.recycled = true; };
    return c;
}

{
    const w = makeWorld('W29N56');
    const labAdj = w.add(s.STRUCTURE_LAB, 18, 9, { store: makeStore({ energy: 100 }) });
    const tower = w.add(s.STRUCTURE_TOWER, 20, 10);
    const room = {
        name: 'W29N56', controller: { safeMode: 0 },
        getStructures: () => w.allStructs,
        find: () => [],
        lookForAt: (t, x, y) => (t === s.LOOK_STRUCTURES ? (w.tileMap[x + ',' + y] || []) : []),
    };
    const c = makeCreep({
        pos: w.pos(18, 10), room, hits: 3000, hitsMax: 5000, ticksToLive: 1400, fatigue: 0,
        memory: { role: pro.ROLE_DISMANTLE, roomName: 'W32N56', tasks: [{ taskName: 'autoRaidM', targetRoom: 'W29N56' }] },
    });
    s.Creep.prototype.autoRaidM.call(c);
    assert.deepEqual(c.calls.filter(x => x[0] === 'rangedAttack').map(x => x[1]), [tower]);
    assert.ok(!c.calls.some(x => x[1] === labAdj), '贴身 lab 绝不被打');
    assert.ok(c.calls.some(x => x[0] === 'heal'), '掉血自奶');

    w.remove(tower);
    s.Creep.prototype.autoRaidM.call(c);
    assert.ok(c.memory.tasks.some(t => t.taskName === 'recycleCreep'), '拆完转 recycleCreep');
}

// ── 4. loot 优先级与回主房限额卸货 ──
{
    const w = makeWorld('W29N56');
    const term = w.add(s.STRUCTURE_TERMINAL, 12, 10, { store: makeStore({ UL: 5000, energy: 100000 }) });
    const sto = w.add(s.STRUCTURE_STORAGE, 14, 10, { store: makeStore({ energy: 400000 }) });
    const labCov = w.add(s.STRUCTURE_LAB, 16, 10, { store: makeStore({ XGH2O: 500 }) });
    w.add(s.STRUCTURE_RAMPART, 16, 10);
    const room = {
        name: 'W29N56', getStructures: () => w.allStructs,
        find: (t) => (t === s.FIND_RUINS ? [] : t === s.FIND_DROPPED_RESOURCES ? [] : w.allStructs),
    };
    const prices = { UL: 30, energy: 0.02 };
    const cr = { pos: w.pos(13, 10), room };
    let best = pro.selectLootCandidate(cr, prices);
    assert.equal(best.res, 'UL', '贵的非能量 UL 优先于能量');
    w.remove(term);
    best = pro.selectLootCandidate(cr, prices);
    assert.equal(best.obj, sto, '跳过错过 rampart 的 lab，去 storage 搬能量');
    assert.equal(best.res, 'energy', '非能量搬完后能量也搬');

    // 回主房卸货限额：storage free 仅 100，terminal free 9000，优先挑空间大的 dest 且绝不超额
    const wHome = makeWorld('W32N56');
    const hSto = wHome.add(s.STRUCTURE_STORAGE, 10, 10, { my: true, store: makeStore({ energy: 1000 }, 5000) });
    hSto.store.getFreeCapacity = () => 100;
    const hTerm = wHome.add(s.STRUCTURE_TERMINAL, 12, 10, { my: true, store: makeStore({ energy: 500 }, 500000) });
    hTerm.store.getFreeCapacity = () => 9000;
    const prevRooms = s.Game.rooms;
    s.Game.rooms = Object.assign({}, prevRooms, {
        W32N56: { name: 'W32N56', my: true, storage: hSto, terminal: hTerm, controller: { level: 8, pos: wHome.pos(8, 8) } },
    });
    const hc = makeCreep({
        pos: wHome.pos(11, 10), room: { name: 'W32N56' }, ticksToLive: 1000,
        memory: { role: pro.ROLE_HAUL, roomName: 'W32N56', hadCargo: true, raidReturn: true, tasks: [{ taskName: 'autoRaidH', targetRoom: 'W29N56' }] },
    });
    hc.store = makeStore({ UL: 8000 });
    hc.store.getUsedCapacity = () => 8000;
    hc.store.getFreeCapacity = () => 0;
    hc.transfer = (obj, res, amt) => {
        hc.calls.push(['transfer', obj, res, amt]);
        assert.ok(amt <= obj.store.getFreeCapacity(res), 'transfer 数量不得超过目标 freeCapacity');
        return s.OK;
    };
    s.Creep.prototype.autoRaidH.call(hc);
    const tr = hc.calls.filter(x => x[0] === 'transfer');
    assert.equal(tr.length, 1);
    assert.equal(tr[0][1], hTerm, '优先卸到剩余空间更大的 terminal');
    assert.equal(tr[0][3], 8000, '本批 8000 小于 terminal 可用 9000，全部一次卸掉');

    // 只剩 500 容量时限额 500，不超量
    hc.store = makeStore({ UL: 8000 });
    hc.store.getUsedCapacity = () => 8000;
    hc.store.getFreeCapacity = () => 0;
    hTerm.store.getFreeCapacity = () => 500;
    hSto.store.getFreeCapacity = () => 200;
    hc.calls.length = 0;
    s.Creep.prototype.autoRaidH.call(hc);
    const tr2 = hc.calls.filter(x => x[0] === 'transfer');
    assert.equal(tr2[0][3], 500, '超容量部分留到下一 tick 再转，绝不卡 ERR_FULL');

    // autoRetire 且空仓 -> 直接回收
    hc.memory.autoRetire = true;
    hc.store = makeStore({});
    hc.store.getUsedCapacity = () => 0;
    s.Creep.prototype.autoRaidH.call(hc);
    assert.ok(hc.memory.tasks.some(t => t.taskName === 'recycleCreep'), '退役且卸空后转 recycleCreep');
    s.Game.rooms = prevRooms;
}

// ── 5. 路线规则：他人认领房不可穿行，0 级无人房/我方房可穿行 ──
{
    s.Game.rooms = {};
    const owners = {
        'W31N56': { o: null, l: 0, t: 1 },
        'W30N56': { o: 'enemy2', l: 5, t: 1 },
        'W32N56': { o: 'an_w', l: 8, t: 1 },
    };
    assert.equal(pro.canTransit('W31N56', 'W32N56', 'W29N56', owners), true, '无人认领房放行');
    assert.equal(pro.canTransit('W32N56', 'W32N56', 'W29N56', owners), true, '出发我方房放行');
    assert.equal(pro.canTransit('W30N56', 'W32N56', 'W29N56', owners), false, '他人认领房禁止穿行');
    assert.equal(pro.canTransit('W33N56', 'W32N56', 'W29N56', owners), false, '归属未知缓存缺失时保守不放行');
}

// ── 6. 全自动状态机端到端（mock 世界） ──
{
    const wHome = makeWorld('W32N56');
    const homeStorage = wHome.add(s.STRUCTURE_STORAGE, 10, 10, {
        my: true, store: makeStore({ energy: 100000, XKHO2: 5000, XLHO2: 5000, XGHO2: 5000, XZHO2: 5000, XKH2O: 5000 }, 1000000),
    });
    const homeTerminal = wHome.add(s.STRUCTURE_TERMINAL, 12, 10, { my: true, store: makeStore({ energy: 50000 }) });
    const homeRooms = {};
    const allLabs = [];
    for (let i = 0; i < 4; i++) {
        const lab = wHome.add(s.STRUCTURE_LAB, 20 + i, 20, { my: true, store: makeStore({ energy: 1800 }), cooldown: 0 });
        allLabs.push(lab);
    }
    const hSpawn = wHome.add(s.STRUCTURE_SPAWN, 15, 15, { my: true, spawning: false });
    const homeObj = {
        name: 'W32N56', my: true, memory: {},
        controller: { level: 8, owner: { username: 'an_w' }, pos: wHome.pos(25, 25) },
        storage: homeStorage, terminal: homeTerminal, lab: allLabs, spawn: [hSpawn],
    };
    const wTar = makeWorld('W29N56');
    const tLab = wTar.add(s.STRUCTURE_LAB, 10, 10, { store: makeStore({}) });
    const tSto = wTar.add(s.STRUCTURE_STORAGE, 12, 10, { store: makeStore({ energy: 1000 }) });
    const tTerm = wTar.add(s.STRUCTURE_TERMINAL, 14, 10, { store: makeStore({ UL: 9000, energy: 5000 }) });
    const tTower = wTar.add(s.STRUCTURE_TOWER, 20, 20);
    const tStructArr = () => [tLab, tSto, tTerm, ...(wTar.allStructs.includes(tTower) ? [tTower] : [])];
    const targetObj = {
        name: 'W29N56', my: false,
        controller: { level: 8, owner: { username: 'sidney' }, safeMode: 0, pos: wTar.pos(25, 25) },
        getStructures: () => tStructArr(),
        find: (t) => {
            if (t === s.FIND_STRUCTURES) return tStructArr();
            return [];
        },
        lookForAt: (t, x, y) => (t === s.LOOK_STRUCTURES ? (wTar.tileMap[x + ',' + y] || []) : []),
    };

    const transitRoom = 'W31N56';
    const prevGameRooms = s.Game.rooms, prevGameCreeps = s.Game.creeps, prevGetObj = s.Game.getObjectById;
    const prevTrySpawn = s.StationHive.trySpawn;
    const objMap = Object.assign({}, wHome.byId, wTar.byId);
    s.Game.getObjectById = (id) => objMap[id] || null;
    s.Game.rooms = {
        W32N56: homeObj,
        W29N56: targetObj,
        [transitRoom]: { name: transitRoom, controller: { level: 0, owner: null }, observer: null },
    };
    // 加一栋我方 observer 房防队列异常（不启用队列也无妨）
    s.Game.creeps = {};
    s.Memory = s.Memory || {};
    s.Memory.autoRaid = undefined;
    s.Memory.dismantleSTOwners = {};

    const spawned = [];
    s.StationHive.trySpawn = (room, targetRoomName, body, role, tasks) => {
        const nm = `mock_${role}_${++s.Game.time}_${spawned.length}`;
        const m = { name: nm, memory: { role, roomName: room.name, tasks: JSON.parse(JSON.stringify(tasks)) }, spawning: false, ticksToLive: 1500, store: makeStore({}) };
        s.Game.creeps[nm] = m;
        spawned.push({ name: nm, kind: role === pro.ROLE_HAUL ? 'H' : role === pro.ROLE_DISMANTLE ? 'M' : 'P', home: room.name, targetRoomName });
        return nm;
    };

    try {
        // 预置 owners：W29N56 敌方、途经 W31N56 无人（或绕开任何敌方途经）
        // 指定候选与已知归属（模拟观测已回）
        s.Memory.autoRaid = {
            active: null, done: {}, skip: {}, noRoute: {},
            owners: { W29N56: { o: 'sidney', l: 8, t: s.Game.time }, [transitRoom]: { o: null, l: 0, t: s.Game.time } },
            fixedLabs: {}, candidates: ['W29N56'], reports: {}, dlv: {},
        };
        s.Game.map.findRoute = (from, to, opts) => {
            if (from === to) return [];
            const path = [{ room: transitRoom }, { room: to }];
            if (opts && opts.routeCallback) {
                for (const step of path) { const c = opts.routeCallback(step.room); if (!isFinite(c) || c === Infinity) return -1; }
            }
            return path;
        };
        // 确保 W32N56 -> W29N56 的最短路不被他人认领：W31N56 无 owner 放行
        pro.exec();
        assert.ok(s.Memory.autoRaid.active, '发现目标后激活任务');
        assert.equal(s.Memory.autoRaid.active.room, 'W29N56');
        assert.equal(s.Memory.autoRaid.active.phase, 'raid');

        // 第一 tick 已出 1 只 M；连续跑 30 tick 不得出第 2 只
        const mSpawned1 = spawned.filter(x => x.kind === 'M').length;
        assert.equal(mSpawned1, 1, 'raid 阶段最多同时 1 只 M');
        s.Game.cpu.bucket = 8000;
        for (let i = 0; i < 30; i++) { s.Game.time += 5; pro.exec(); }
        assert.equal(spawned.filter(x => x.kind === 'M').length, 1, 'M 未死/未清完前绝不重复派第二只');

        // 模拟 M 拆完目标建筑与压货 rampart
        wTar.remove(tTower);
        tSto.store = makeStore({ energy: 500000 });
        tTerm.store = makeStore({ UL: 9000, energy: 10000 });
        s.Game.time += 10;
        pro.exec();
        assert.equal(s.Memory.autoRaid.active && s.Memory.autoRaid.active.phase, 'loot', 'killLeft=0 立刻进入搬运阶段');

        // bucket 8000 -> 最多同时 4 辆 H（含正在生成的）
        for (let i = 0; i < 30; i++) { s.Game.time += 60; pro.exec(); }
        const hActiveCount = Object.values(s.Game.creeps).filter(c => c.memory.role === pro.ROLE_HAUL).length;
        assert.equal(hActiveCount, 4, 'CPU 桶充足时最多并发 4 辆搬运');

        // 模拟搬运在目标搬完非能量和能量（allLootLeft = false）并持续 > 300 tick
        tSto.store = makeStore({}); tTerm.store = makeStore({});
        for (let i = 0; i < 20; i++) { s.Game.time += 100; pro.exec(); }
        assert.equal(s.Memory.autoRaid.active && s.Memory.autoRaid.active.lootDone, true, '全部物资(含能量)搬空 300 tick 后判定 lootDone');
        const anyRetire = Object.values(s.Game.creeps).some(c => c.memory.role === pro.ROLE_HAUL && c.memory.autoRetire);
        assert.ok(anyRetire, 'lootDone 后向在场搬运下达自动退役回收');

        // 模拟所有 H 已回家卸货并回收消失（以及 M 回收）
        for (const n of Object.keys(s.Game.creeps)) {
            if (s.Game.creeps[n].memory.role === pro.ROLE_HAUL || s.Game.creeps[n].memory.role === pro.ROLE_DISMANTLE) delete s.Game.creeps[n];
        }
        pro.exec();
        assert.equal(s.Memory.autoRaid.active, null, '所有搬运回收后清空 active');
        assert.ok(s.Memory.autoRaid.done['W29N56'], '目标房间写入 done 表');

        // 再跑多轮不得再次选中已完成房间重复出兵
        const beforeRe = spawned.length;
        for (let i = 0; i < 20; i++) { s.Game.time += 200; pro.exec(); }
        assert.equal(spawned.length, beforeRe, '已完成房间不重复出兵');
    } finally {
        s.Game.rooms = prevGameRooms;
        s.Game.creeps = prevGameCreeps;
        s.Game.getObjectById = prevGetObj;
        s.StationHive.trySpawn = prevTrySpawn;
    }
}

// ── 7. 默认目标范围收敛：绝不自动打未指定的第三方邻居房 ──
{
    const prevRooms = s.Game.rooms;
    const prevMemAr = s.Memory.autoRaid;
    const mkOwn = (n) => ({ name: n, my: true, controller: { level: 8, owner: { username: 'an_w' } }, lab: [1,2,3,4], spawn: [1], storage: { store: {} } });
    const wHomeRooms = { W31N55: mkOwn('W31N55'), W32N56: mkOwn('W32N56') };
    s.Game.rooms = wHomeRooms;
    s.Memory.autoRaidInclude = undefined;
    s.Memory.autoRaidAllNeighbors = false;
    const ar = {
        active: null, done: {}, skip: {}, noRoute: {},
        owners: {
            W29N56: { o: 'sidney', l: 8, t: s.Game.time },
            W33N57: { o: 'thirdParty', l: 8, t: s.Game.time },
            W33N51: { o: 'thirdParty2', l: 7, t: s.Game.time },
        },
        fixedLabs: {}, candidates: [], reports: {}, dlv: {},
    };
    pro._obsT = {};
    pro.refreshCandidates(ar);
    assert.ok(ar.candidates.includes('W29N56'), '指定 sidney 目标进入候选');
    assert.ok(!ar.candidates.includes('W33N57'), '非指定第三方邻居 W33N57 绝不自动纳入');
    assert.ok(!ar.candidates.includes('W33N51'), '非指定第三方邻居 W33N51 绝不自动纳入');
    s.Memory.autoRaidInclude = ['W33N57'];
    pro.refreshCandidates(ar);
    assert.ok(ar.candidates.includes('W33N57'), '只有用户显式写进 Memory.autoRaidInclude 才允许追加其它目标');
    s.Memory.autoRaidInclude = undefined;
    s.Game.rooms = prevRooms;
    s.Memory.autoRaid = prevMemAr;
}

// ── 8. 硬白名单兜底：旧 Memory 残留非目标 active/candidates 也会被清掉并回收单位 ──
{
    const prevRooms = s.Game.rooms, prevCreeps = s.Game.creeps, prevAr = s.Memory.autoRaid;
    s.Game.rooms = {};
    const offUnit = { name: 'offM1', memory: { role: pro.ROLE_DISMANTLE, roomName: 'W32N56', tasks: [{ taskName: 'autoRaidM', targetRoom: 'W33N57' }] }, spawning: false, execLastTask() { this.recycleCreep(); }, recycleCreep() { this.wasRecycled = true; } };
    s.Game.creeps = { offM1: offUnit };
    s.Memory.autoRaid = {
        active: { room: 'W33N57', donor: 'W32N56', phase: 'raid', phaseAt: s.Game.time, mNames: {}, mLost: 0 },
        done: {}, skip: {}, noRoute: {}, owners: {}, fixedLabs: {},
        candidates: ['W33N57', 'W33N51'], reports: {}, dlv: {},
    };
    pro._obsT = {};
    // 临时桩掉 donor 查找避免无 donor 环境下空转报错
    const prevDonor = pro.pickDonor;
    pro.pickDonor = () => undefined;
    try {
        pro.exec();
        assert.ok(!s.Memory.autoRaid.active || s.Memory.autoRaid.active.room !== 'W33N57', '非目标残留 active 立即作废');
        assert.ok(offUnit.memory.tasks.some(x => x.taskName === 'recycleCreep'), '非目标残留 M 转 recycleCreep');
        const badLeft = s.Memory.autoRaid.candidates.filter(x => !pro.isAllowedTarget(x));
        assert.deepEqual(badLeft, [], '非目标候选不被选择且不允许残留执行');
    } finally {
        pro.pickDonor = prevDonor;
        s.Game.rooms = prevRooms; s.Game.creeps = prevCreeps; s.Memory.autoRaid = prevAr;
    }
}

console.log('test-auto-raid.cjs: ALL ASSERTIONS PASSED');
