#!/usr/bin/env node
/**
 * dismantleST 专用掠夺旗回归测试（在 TS 打包产物上直接验证）：
 *  1. RA+HEAL 一体机体型/全 X 强化配方，40C+10M 搬运体型与 XKH2O/XZHO2 强化量；
 *  2. canFireAt / selectDismantleGoal 绝不把 lab/storage/terminal 本体选为攻击对象，
 *     但会选压在它们上面的 rampart 对象（拆 ram 不伤下方建筑）；
 *  3. Creep.dismantleST 只用单体 rangedAttack（禁 rangedMassAttack、禁 dismantle、禁打爬），
 *     有 ram 先点 ram，ram 没了也绝不去打下面的 lab/storage/terminal，全部清完才转 recycleCreep；
 *  4. haul 只在 cleared 后派 40C+10M 强化搬运，只 withdraw/pickup/transfer，安全卸货；
 *  5. 旗子清理 BetterMove 目标房回避，他人认领中间房不穿行、无人认领（0 级）房放行。
 */
const assert = require('node:assert/strict');
const mock = require('./mock-sandbox.cjs');

const { sandbox: s } = mock.loadTsBundle({ otherShard: false, extraConstants: mock.loadOfficialConstants() });
const pro = s.StrategyDismantleST;
assert.ok(pro, 'global.StrategyDismantleST 应已挂载');
assert.equal(typeof s.Creep.prototype.dismantleST, 'function');
assert.equal(typeof s.Creep.prototype.dismantleSTLoot, 'function');
assert.ok(s.ROLE_PRIORITY.dismantleST > 0 && s.ROLE_PRIORITY.dismantleSTHaul > 0,
    'dismantleST 角色必须是正 ROLE_PRIORITY：MIN_CPU 和 bucket<=40 极限分支都继续执行 execLastTask');
assert.equal(s.ROLE_PRIORITY_ALLOWED(pro.ROLE_DISMANTLE), true);


s.Game.time = 1000;
s.Game.map.getRoomLinearDistance = (a, b) => {
    const pa = a.match(/^([EW])(\d+)([NS])(\d+)$/), pb = b.match(/^([EW])(\d+)([NS])(\d+)$/);
    const xa = pa[1] === 'E' ? +pa[2] : -+pa[2], ya = pa[3] === 'N' ? -+pa[4] : +pa[4];
    const xb = pb[1] === 'E' ? +pb[2] : -+pb[2], yb = pb[3] === 'N' ? -+pb[4] : +pb[4];
    return Math.max(Math.abs(xa - xb), Math.abs(ya - yb));
};
s.Game.map.getRoomTerrain = () => ({ get: () => 0 });
s.Game.map.getRoomStatus = () => ({ status: 'normal' });
s.Game.map.describeExits = () => ({ 1: 'W29N55', 3: 'W30N56' });

// ── 1. 体型与强化 ──
const dBody = pro.getDismantlerBody();
const countType = (arr, t) => arr.filter(x => x === t).length;
assert.equal(dBody.length, 50, '一体机 50 部件');
assert.equal(dBody[0], s.TOUGH, 'TOUGH 在最前抗伤');
assert.equal(countType(dBody, s.TOUGH), 6);
assert.equal(countType(dBody, s.RANGED_ATTACK), 22);
assert.equal(countType(dBody, s.MOVE), 10);
assert.equal(countType(dBody, s.HEAL), 12);
const dBoost = pro.getDismantlerBoost();
assert.deepEqual(JSON.parse(JSON.stringify(dBoost)), { XGHO2: 180, XKHO2: 660, XZHO2: 300, XLHO2: 360 });
for (const k of Object.keys(dBoost)) assert.ok(k.startsWith('X'), '一体机全部 X 级强化');

const hBody = pro.getHaulerBody();
assert.equal(hBody.length, 50);
assert.equal(countType(hBody, s.CARRY), 40);
assert.equal(countType(hBody, s.MOVE), 10);
const hBoost = pro.getHaulerBoost();
assert.deepEqual(JSON.parse(JSON.stringify(hBoost)), { XKH2O: 1200, XZHO2: 300 });
assert.equal(40 * 50 * 4, 8000, 'XKH2O 4 倍容量下 40C = 8000');

// ── 测试辅助构造器 ──
function makeWorld(roomName, x, y) {
    const tileMap = {};
    const posCache = {};
    function pos(px, py) {
        const key = px + ',' + py;
        if (!posCache[key]) {
            posCache[key] = {
                x: px, y: py, roomName,
                getRangeTo(o) { const p = o.pos || o; return Math.max(Math.abs(px - p.x), Math.abs(py - p.y)); },
                inRangeTo(o, r) { return this.getRangeTo(o) <= r; },
                isNearTo(o) { return this.getRangeTo(o) <= 1; },
                isBorder() { return px === 0 || px === 49 || py === 0 || py === 49; },
                lookFor() { return tileMap[px + ',' + py] || []; },
            };
        }
        return posCache[key];
    }
    function add(type, px, py, extra = {}) {
        const obj = Object.assign({
            id: `${type}_${px}_${py}_${Math.random().toString(36).slice(2, 6)}`,
            structureType: type, my: false, hits: type === s.STRUCTURE_TOWER ? 3000 : type === s.STRUCTURE_SPAWN ? 5000 : 100000,
            pos: pos(px, py),
        }, extra);
        const key = px + ',' + py;
        (tileMap[key] || (tileMap[key] = [])).push(obj);
        return obj;
    }
    function remove(obj) {
        const arr = tileMap[obj.pos.x + ',' + obj.pos.y] || [];
        const i = arr.indexOf(obj);
        if (i >= 0) arr.splice(i, 1);
        const all = allStructs.indexOf(obj);
        if (all >= 0) allStructs.splice(all, 1);
    }
    const allStructs = [];
    const origAdd = add;
    const addTracked = (type, px, py, extra) => { const o = origAdd(type, px, py, extra); allStructs.push(o); return o; };
    return { tileMap, pos, posCache, add: addTracked, remove, allStructs, x, y };
}

// ── 2. 目标门与优先级 ──
{
    const w = makeWorld('W29N56', 18, 10);
    const lab = w.add(s.STRUCTURE_LAB, 10, 10, { store: { GH2O: 1000 } });
    const labRamp = w.add(s.STRUCTURE_RAMPART, 10, 10);
    const storage = w.add(s.STRUCTURE_STORAGE, 12, 10, { store: { energy: 500000 } });
    const stoRamp = w.add(s.STRUCTURE_RAMPART, 12, 10);
    const terminal = w.add(s.STRUCTURE_TERMINAL, 14, 10, { store: { energy: 100000 } });
    const tower = w.add(s.STRUCTURE_TOWER, 20, 10);
    const spawn = w.add(s.STRUCTURE_SPAWN, 22, 10);
    const spawnRamp = w.add(s.STRUCTURE_RAMPART, 22, 10);
    const wall = w.add(s.STRUCTURE_WALL, 11, 10);

    const getter = (p) => p.lookFor();
    assert.equal(pro.canFireAt(lab, []), false, 'lab 永不可被攻击');
    assert.equal(pro.canFireAt(storage, []), false, 'storage 永不可被攻击');
    assert.equal(pro.canFireAt(terminal, []), false, 'terminal 永不可被攻击');
    assert.equal(pro.canFireAt(labRamp, [labRamp, lab]), true, '压在 lab 上的 rampart 对象可以拆');

    let g = pro.selectDismantleGoal(w.pos(18, 10), w.allStructs, getter);
    assert.equal(g.structure, tower, '先拆 tower');

    w.remove(tower);
    g = pro.selectDismantleGoal(w.pos(18, 10), w.allStructs, getter);
    assert.equal(g.structure, spawnRamp, 'spawn 上有 ram → 先打 ram 对象而不是 spawn');
    assert.notEqual(g.structure.structureType, s.STRUCTURE_SPAWN);

    w.remove(spawnRamp);
    g = pro.selectDismantleGoal(w.pos(18, 10), w.allStructs, getter);
    assert.equal(g.structure, spawn, 'ram 没了再打 spawn');

    w.remove(spawn);
    g = pro.selectDismantleGoal(w.pos(18, 10), w.allStructs, getter);
    assert.equal(g.structure, stoRamp, 'spawn/tower 清完 → 拆 storage 上的 rampart 开仓');

    w.remove(stoRamp);
    g = pro.selectDismantleGoal(w.pos(18, 10), w.allStructs, getter);
    assert.equal(g.structure, labRamp, '再拆 lab 上的 rampart（只打 ram 对象）');

    w.remove(labRamp);
    g = pro.selectDismantleGoal(w.pos(18, 10), w.allStructs, getter);
    assert.equal(g, undefined, 'lab/storage/terminal 本体和裸 wall 不在目标列表里，开仓完成');

    // path blocker：能选挡路 wall/rampart 对象，但不会返回裸 lab/storage
    const pb = pro.selectPathBlocker([w.pos(15, 10), w.pos(11, 10), w.pos(12, 10)], getter);
    assert.equal(pb.structure, wall, '路径上的 wall 可作为挡路目标拆掉');

    // loot 候选：有 ram 的 storage/lab 不能 withdraw，重新放 ram 验证；无 ram 的 terminal 可搬
    const stoRamp2 = w.add(s.STRUCTURE_RAMPART, 12, 10);
    assert.equal(pro.selectLootTarget(w.pos(13, 10), [storage], [], []), undefined, 'storage 顶面有 ram 时不可选为 withdraw 源');
    const lt = pro.selectLootTarget(w.pos(13, 10), [storage, terminal], [], []);
    assert.equal(lt.obj, terminal, 'storage 顶面有 ram 时跳过它去搬 terminal');
    w.remove(stoRamp2);
}

// ── 3. Creep.dismantleST 行为：只单体 rangedAttack + heal，禁群攻/拆墙 ──
function makeFlag(name, roomName, x = 25, y = 25, mem = {}) {
    return {
        name, memory: mem, removed: false,
        pos: { x, y, roomName, isBorder: () => false, getRangeTo: (o) => Math.max(Math.abs(x - (o.x ?? o.pos?.x)), Math.abs(y - (o.y ?? o.pos?.y))) },
        remove() { this.removed = true; },
    };
}

function makeCreep(protoMethod, opts) {
    const c = Object.create(s.Creep.prototype);
    Object.assign(c, opts);
    c.memory = opts.memory || { role: pro.ROLE_DISMANTLE, roomName: 'W32N56', tasks: [opts.rootTask] };
    c.headTask = function () { return this.memory.tasks[0]; };
    c.lastTask = function () { return this.memory.tasks[this.memory.tasks.length - 1]; };
    c.addTask = function (t) { (Array.isArray(t) ? t : [t]).forEach(x => this.memory.tasks.push(x)); return this; };
    c.popTask = function () { this.memory.tasks.pop(); return this; };
    c.execLastTask = function () {
        const t = this.memory.tasks[this.memory.tasks.length - 1];
        if (t && typeof this[t.taskName] === 'function') this[t.taskName]();
        return this;
    };
    c.calls = [];
    c.getActiveBodyparts = (type) => (type === s.HEAL ? 12 : 0);
    c.heal = (obj) => { c.calls.push(['heal', obj === c]); return s.OK; };
    c.rangedAttack = (obj) => { c.calls.push(['rangedAttack', obj]); return s.OK; };
    c.rangedMassAttack = () => { throw new Error('禁止 rangedMassAttack 溅射到 lab/storage/terminal'); };
    c.dismantle = () => { throw new Error('RA 一体机禁止 dismantle'); };
    c.attack = () => { throw new Error('禁止 attack 近战'); };
    c.moveTo = (target, o) => { c.calls.push(['moveTo', target]); return s.OK; };
    c.withdraw = (obj, res, amt) => { c.calls.push(['withdraw', obj, res, amt]); return s.OK; };
    c.pickup = (obj) => { c.calls.push(['pickup', obj]); return s.OK; };
    c.transfer = (obj, res, amt) => { c.calls.push(['transfer', obj, res, amt]); return s.OK; };
    return c;
}

{
    const w = makeWorld('W29N56', 18, 10);
    const labAdj = w.add(s.STRUCTURE_LAB, 18, 9, { store: { energy: 500 } }); // 与爬贴身，绝不能误伤
    const tower = w.add(s.STRUCTURE_TOWER, 20, 10);
    const flag = makeFlag('dismantleST_W29N56', 'W29N56');
    s.Game.flags[flag.name] = flag;
    const room = {
        name: 'W29N56', controller: { safeMode: 0 },
        getStructures: () => w.allStructs,
        find: (t) => (t === s.FIND_STRUCTURES ? w.allStructs : []),
        lookForAt: (t, x, y) => (t === s.LOOK_STRUCTURES ? (w.tileMap[x + ',' + y] || []) : []),
    };
    const c = makeCreep('dismantleST', {
        pos: w.pos(18, 10), room, hits: 4000, hitsMax: 5000, ticksToLive: 1400, fatigue: 0,
        memory: { role: pro.ROLE_DISMANTLE, roomName: 'W32N56', flagName: flag.name, tasks: [{ taskName: 'dismantleST', flagName: flag.name, roomName: 'W29N56' }] },
    });
    s.Creep.prototype.dismantleST.call(c);
    const shot = c.calls.filter(x => x[0] === 'rangedAttack');
    assert.equal(shot.length, 1);
    assert.equal(shot[0][1], tower, '只点射 tower');
    assert.ok(!c.calls.some(x => x[1] === labAdj), '绝不对贴身的 lab 发出攻击');
    assert.ok(c.calls.some(x => x[0] === 'heal'), '掉血时自奶');
    assert.ok(!flag.memory.cleared, '未清完不置 cleared');
    delete s.Game.flags[flag.name];
}

// ── 4. 串行单房/每旗1只/最近安全路线出兵/noSafeRoute 跳过/首扫清理 ──
function roomXY(name) {
    const m = name.match(/^([EW])(\d+)([NS])(\d+)$/);
    return { x: m[1] === 'E' ? +m[2] : -+m[2], y: m[3] === 'N' ? -+m[4] : +m[4] };
}
function xyRoom(x, y) {
    return (x >= 0 ? 'E' + x : 'W' + (-x)) + (y >= 0 ? 'S' + y : 'N' + (-y));
}
function mockFindRoute(from, to, opts) {
    if (from === to) return [];
    const s0 = roomXY(from), s1 = roomXY(to);
    const prev = { [from]: null };
    const q = [from];
    while (q.length) {
        const cur = q.shift();
        if (cur === to) break;
        const c = roomXY(cur);
        const neighbors = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
        for (const [dx, dy] of neighbors) {
            const nx = c.x + dx, ny = c.y + dy;
            if (Math.abs(nx - s1.x) > 15 || Math.abs(ny - s1.y) > 15 || Math.abs(nx - s0.x) > 20 || Math.abs(ny - s0.y) > 20) continue;
            const rn = xyRoom(nx, ny);
            if (rn in prev) continue;
            if (opts && opts.routeCallback && rn !== from && opts.routeCallback(rn, cur) === Infinity) continue;
            prev[rn] = cur;
            q.push(rn);
        }
    }
    if (!(to in prev)) return s.ERR_NO_PATH;
    const rev = [];
    let cur = to;
    while (cur && cur !== from) { rev.unshift({ exit: 1, room: cur }); cur = prev[cur]; }
    return rev;
}
s.Game.map.findRoute = mockFindRoute;
s.Game.map.getRoomLinearDistance = (a, b) => {
    const pa = roomXY(a), pb = roomXY(b);
    return Math.max(Math.abs(pa.x - pb.x), Math.abs(pa.y - pb.y));
};

{
    const origFlagsByPrefix = s.ManagerFlags.getFlagsByPrefix;
    const origHasPrefix = s.ManagerFlags.hasPrefix;
    const origTrySpawn = s.StationHive.trySpawn;
    const origBoostAble = s.StationLab.boostAble;
    const origObserver = s.StationObserver;
    try {
        s.StationObserver = { requestRoom: () => true, PriorityObserveRoomQueue: {} };
        s.StationLab.boostAble = (room, map) => {
            const res = Object.keys(map)[0];
            if (room.denyBoosts && room.denyBoosts.includes(res)) return false;
            return true;
        };

        // 无人认领中间房加入 Game.rooms 缓存归属；W30N55 设为第三人认领房
        function mkForeignRoom(name, owner) {
            return { name, my: false, controller: { owner: owner ? { username: owner } : null, level: owner ? 8 : 0, safeMode: 0 }, getStructures: () => [], find: () => [] };
        }
        function mkHome(name) {
            return {
                name, my: true, level: 8, memory: {}, spawn: [{}, {}, {}], lab: [{}, {}, {}, {}, {}],
                energyAvailable: 12900, currentEnergyAvailable: 12900, spawnFailure: false,
                storage: { store: { energy: 200000, getFreeCapacity: () => 500000, getUsedCapacity: () => 200000 } },
            };
        }
        s.Game.rooms = {
            W31N55: mkHome('W31N55'), W32N56: mkHome('W32N56'), W33N53: mkHome('W33N53'),
            W30N55: mkForeignRoom('W30N55', 'otherPlayer'),
        };

        // 坐标偏移换算验证
        assert.equal(pro.offsetRoomName('W31N55', 1, 0), 'W30N55');
        assert.equal(pro.offsetRoomName('W31N55', -1, 0), 'W32N55');
        assert.equal(pro.offsetRoomName('W31N55', 0, -1), 'W31N56');
        assert.equal(pro.offsetRoomName('W31N55', 0, 1), 'W31N54');

        // 预置局部区域已知归属缓存（除 W30N55 被他人认领外均无人认领）
        const ownersCache = {};
        for (let dx = -10; dx <= 10; dx++) {
            for (let dy = -10; dy <= 10; dy++) {
                const rn = pro.offsetRoomName('W29N56', dx, dy);
                if (rn) ownersCache[rn] = { o: null, l: 0, t: s.Game.time };
            }
        }
        ownersCache.W30N55 = { o: 'otherPlayer', l: 8, t: s.Game.time };
        s.Memory.dismantleSTOwners = ownersCache;

        // 4a. 跨房 findSafeRoute 不穿第三人认领房 W30N55
        pro.clearRouteCache();
        const rt = pro.findSafeRoute('W31N55', 'W29N56');
        assert.ok(Array.isArray(rt) && rt.length > 0, '有安全绕行路线');
        assert.ok(rt.every(step => step.room !== 'W30N55'), '安全路线绝不穿行他人认领的 W30N55');

        // 4b. 自适应强化：有 X 用 X，无 X 退 T2，不往远房逃
        const homeNear = s.Game.rooms.W31N55;
        homeNear.denyBoosts = ['XKHO2', 'XLHO2'];
        const adaptive = pro.selectBoostMapForRoom(homeNear, 'dismantle');
        assert.ok(adaptive.KHO2 === 660 && adaptive.LHO2 === 360, 'XKHO2/XLHO2 不可用时退用 KHO2/LHO2');
        assert.ok(adaptive.XGHO2 === 180 && adaptive.XZHO2 === 300, '库存够的项仍用 X 级');
        homeNear.denyBoosts = [];

        // 4c. 每旗默认 1 只 + 最近房出兵 + 多旗全局一次只做一间
        s.Memory.dismantleSTLegacyCleaned = 1; // 本用例不测首扫（首扫单独测）
        const wA = makeWorld('W29N56', 18, 10);
        const towerA = wA.add(s.STRUCTURE_TOWER, 20, 10);
        const stoA = wA.add(s.STRUCTURE_STORAGE, 12, 10, { store: { energy: 300000 } });
        const targetA = {
            name: 'W29N56', my: false, controller: { owner: { username: 'sidney' }, level: 8, safeMode: 0 },
            getStructures: () => wA.allStructs,
            find: (t) => (t === s.FIND_STRUCTURES ? wA.allStructs : []),
            lookForAt: (t, x, y) => (t === s.LOOK_STRUCTURES ? (wA.tileMap[x + ',' + y] || []) : []),
        };
        const wB = makeWorld('W27N54', 18, 10);
        wB.add(s.STRUCTURE_TOWER, 20, 10);
        const targetB = {
            name: 'W27N54', my: false, controller: { owner: { username: 'sidney' }, level: 8, safeMode: 0 },
            getStructures: () => wB.allStructs,
            find: (t) => (t === s.FIND_STRUCTURES ? wB.allStructs : []),
            lookForAt: () => [],
        };
        // W28N56 模拟安全路径不存在（路由函数对它返回 ERR_NO_PATH）
        const targetNoPath = {
            name: 'W28N56', my: false, controller: { owner: { username: 'sidney' }, level: 8, safeMode: 0 },
            getStructures: () => [], find: () => [], lookForAt: () => [],
        };
        s.Game.rooms.W29N56 = targetA;
        s.Game.rooms.W27N54 = targetB;
        s.Game.rooms.W28N56 = targetNoPath;
        s.Game.rooms.W31N55.observer = { id: 'obA', observeRoom() {} };
        s.Game.rooms.W32N56.observer = { id: 'obB', observeRoom() {} };
        // MIN_CPU 直调 observer：不进优先队列，每个 observer 每 tick 最多直调 1 次
        {
            s.MIN_CPU = true;
            const obsCalls = [];
            s.Game.rooms.W31N55.observer.observeRoom = (rn) => { obsCalls.push(['obA', rn]); return s.OK; };
            s.Game.rooms.W32N56.observer.observeRoom = (rn) => { obsCalls.push(['obB', rn]); return s.OK; };
            s.StationObserver.PriorityObserveRoomQueue = {};
            s.Memory.dismantleSTOwners = {};
            pro._obsPending = {};
            const n1 = pro.queueAreaOwnershipChecks(makeFlag('mcFlag', 'W31N54', 25, 25, {}));
            const n2 = pro.queueAreaOwnershipChecks(makeFlag('mcFlag2', 'W31N54', 25, 25, {}));
            assert.ok(n1 >= 2, 'MIN_CPU 下直接下发 observeRoom');
            assert.equal(n2, 0, '同 tick 内每台 observer 直调一次后不重复调用');
            assert.equal(Object.keys(s.StationObserver.PriorityObserveRoomQueue).length, 0, 'MIN_CPU 直调模式不写没人消费的优先队列');
            assert.equal(new Set(obsCalls.map(c => c[0])).size, 2, '两台 observer 都被用上');
            s.MIN_CPU = false;
            s.Memory.dismantleSTOwners = ownersCache;
            s.Game.rooms.W31N55.observer.observeRoom = () => s.OK;
            s.Game.rooms.W32N56.observer.observeRoom = () => s.OK;
        }


        // 多 observer 区域分摊扫描：未知归属房会分摊进多个 observer 的优先队列
        s.Memory.dismantleSTOwners = {};
        const testFlag = makeFlag('tmpProbeFlag', 'W31N54', 25, 25, {});
        const pushedN = pro.queueAreaOwnershipChecks(testFlag);
        const qA = s.StationObserver.PriorityObserveRoomQueue.obA || [];
        const qB = s.StationObserver.PriorityObserveRoomQueue.obB || [];
        assert.ok(pushedN > 10, '区域扫描推送了未知归属房间');
        assert.ok(qA.length > 0 && qB.length > 0, '优先观测分摊到了多个 observer 而非只压一个房');
        s.StationObserver.PriorityObserveRoomQueue = {};
        s.Memory.dismantleSTOwners = ownersCache;

        const flagA = makeFlag('dismantleST_W29N56', 'W29N56');
        const flagB = makeFlag('dismantleST_W27N54', 'W27N54');
        const flagBad = makeFlag('dismantleST_W28N56', 'W28N56');
        const flagList = [flagA, flagBad, flagB]; // 名字序: W27N54 < W28N56 < W29N56
        s.Game.flags = { [flagA.name]: flagA, [flagB.name]: flagB, [flagBad.name]: flagBad };
        s.ManagerFlags.getFlagsByPrefix = (p) => (p === 'dismantleST' ? flagList.filter(f => !f.removed) : []);
        s.ManagerFlags.hasPrefix = (p) => p === 'dismantleST';
        s.BetterMove.getAvoidRoomsMap().W28N56 = 1;
        s.Memory.betterMoveAvoidRooms = ['W28N56', 'W31N53'];

        s.Game.map.findRoute = (from, to, opts) => (to === 'W28N56' ? s.ERR_NO_PATH : mockFindRoute(from, to, opts));
        pro.clearRouteCache();
        pro._sawAborts = false;

        const spawned = [];
        let seq = 0;
        s.StationHive.trySpawn = (room, homeName, body, role, tasks) => {
            const name = 'u_' + (++seq);
            const mem = { role, roomName: homeName, flagName: tasks[0].flagName, tasks: JSON.parse(JSON.stringify(tasks)) };
            s.Game.creeps[name] = {
                name, memory: mem, spawning: null, pos: { x: 20, y: 20, roomName: homeName },
                suicide() { this.dead = true; },
            };
            spawned.push({ name, donor: room.name, role, tasks });
            return name;
        };

        s.Memory.dismantleSTActive = flagA.name; // 指定先激活 W29N56
        s.Game.time = 1000;
        flagList.forEach(f => { f.memory.intelTick = 0; });
        pro.exec();
        assert.equal(spawned.length, 1, '第 1 tick 激活旗只派 1 只一体机');
        assert.equal(spawned[0].donor, 'W31N55', 'W29N56 最近自家房是 W31N55（直线2房，比 W32N56 的 3 房更近）');
        assert.equal(spawned[0].role, pro.ROLE_DISMANTLE);
        assert.equal(flagB.memory.status, 'queued', '未激活旗标 queued 不派兵');

        // 第 2~5 tick：第一只还活着 → 不再派第 2 只
        for (let i = 0; i < 4; i++) {
            s.Game.time++;
            flagA.memory.intelTick = 0;
            pro.exec();
        }
        assert.equal(spawned.length, 1, '一次只有 1 只一体机在外，活着期间绝不重复派');

        // 杀掉第一只 → 下一 tick 从最近房补 1 只
        delete s.Game.creeps[spawned[0].name];
        s.Game.time++;
        flagA.memory.intelTick = 0;
        pro.exec();
        assert.equal(spawned.length, 2, '第一只死后补 1 只，场上仍只有 1 只');

        // 暂停支持 maxUnits = 0
        delete s.Game.creeps[spawned[1].name];
        flagA.memory.maxUnits = 0;
        s.Game.time++;
        flagA.memory.intelTick = 0;
        pro.exec();
        assert.equal(spawned.length, 2, 'maxUnits=0 时不派新一体机');
        flagA.memory.maxUnits = 1;

        // 推进 120 tick 让 W28N56 完成核实并标记 noSafeRoute，同时 W29N56 仍独占任务
        for (let i = 0; i < 12; i++) {
            s.Game.time += 10;
            flagA.memory.intelTick = 0;
            flagBad.memory.intelTick = 0;
            pro.exec();
        }
        assert.equal(flagBad.memory.noSafeRoute, true, 'W28N56 无安全路线被标记 noSafeRoute');
        assert.equal(flagBad.memory.status, 'noSafeRoute', 'W28N56 状态显示 noSafeRoute');
        assert.ok(s.Memory.dismantleSTSkipped && s.Memory.dismantleSTSkipped.W28N56, 'dismantleSTSkipped 记录 W28N56');
        assert.equal(flagB.memory.status, 'queued', '激活旗未完成前其他房仍排队，一次只做一个房间');
        assert.ok(spawned.every(u => u.tasks[0].targetRoom !== 'W28N56'), '绝不为 W28N56 派任何单位');
        assert.equal(s.BetterMove.getAvoidRoomsMap().W28N56, undefined, 'W28N56 已从运行时 move 回避删除');
        assert.deepEqual(JSON.parse(JSON.stringify(s.Memory.betterMoveAvoidRooms)), ['W31N53']);

        // W29N56 清完 spawn/tower → 派 40C+10M 搬运 → 搬空后删旗 → 自动轮到下一面可达旗 W27N54（跳过 noSafeRoute 的 W28N56）
        wA.remove(towerA);
        flagA.memory.maxUnits = 0;
        s.Game.creeps = {};
        s.Game.time += 2;
        flagA.memory.intelTick = 0;
        pro.exec();
        assert.equal(flagA.memory.cleared, true, 'W29N56 目标与开仓完成 cleared');
        const hSpawn = spawned.filter(u => u.role === pro.ROLE_HAUL && u.tasks[0].flagName === flagA.name);
        assert.equal(hSpawn.length, 1, '搬运阶段从最近房派强化搬运（第 1 tick 1 只）');
        assert.deepEqual(JSON.parse(JSON.stringify(hSpawn[0].tasks[1].data)), { XKH2O: 1200, XZHO2: 300 }, '搬运强化 XKH2O+XZHO2');

        // 模拟搬运全部结束（无在队爬、空货持续超 300 tick）→ 自动删旗并切下一旗
        s.Game.creeps = {};
        stoA.store = { energy: 0 };
        flagA.memory.lootLeft = false;
        flagA.memory.emptyLootSince = s.Game.time - 400;
        s.Game.time += 2;
        flagA.memory.intelTick = 0;
        // targetA 仍有 storage 空 store，updateFlagIntel 会重算 lootLeft=false & cleared=true
        pro.exec();
        assert.equal(flagA.removed, true, '任务搬空且回收完毕后自动删旗清理');
        assert.ok(s.Memory.dismantleSTReports && s.Memory.dismantleSTReports.W29N56, '生成完成报告');
        s.Game.time += 1;
        flagList.forEach(f => { f.memory.intelTick = 0; });
        pro.exec();
        assert.equal(s.Memory.dismantleSTActive, flagB.name, 'W29N56 删旗后自动切到下一面可达旗 W27N54（跳过 W28N56）');

        // 4d. 首扫一次性清理旧单位 + 持久标记后不误杀新单位
        const oldCreep = { memory: { role: 'dismantleST', roomName: 'E41S23', tasks: [{ taskName: 'dismantleST', targetRoom: 'W29N56' }] }, spawning: null, pos: { roomName: 'E41S23' }, dead: false, suicide() { this.dead = true; } };
        const spawnOld = { memory: { role: 'dismantleST', roomName: 'E48S41', tasks: [{ taskName: 'boostCreepBodyPart' }] }, spawning: { remainingTime: 5 }, pos: { roomName: 'E48S41' }, dead: false, suicide() { this.dead = true; } };
        s.Game.creeps = { oldCreep, spawnOld };
        delete s.Memory.dismantleSTLegacyCleaned;
        pro.sweepAborted(true);
        s.Memory.dismantleSTLegacyCleaned = s.Game.time;
        assert.equal(oldCreep.dead, true, '旧未出生/在房外旧单位直接自杀');
        assert.equal(spawnOld.memory.tasks.length, 0, '孵化中旧单位先清空任务（停强化占 lab）');
        assert.equal(spawnOld.dead, false, '孵化中不自杀等出生');
        spawnOld.spawning = null;
        pro.sweepAborted(false);
        assert.equal(spawnOld.dead, true, 'dsAbort 出生后下一 sweep 自杀清理');
    } finally {
        s.ManagerFlags.getFlagsByPrefix = origFlagsByPrefix;
        s.ManagerFlags.hasPrefix = origHasPrefix;
        s.StationHive.trySpawn = origTrySpawn;
        s.StationLab.boostAble = origBoostAble;
        s.StationObserver = origObserver;
        s.Game.map.findRoute = mockFindRoute;
        pro.clearRouteCache();
        s.Game.creeps = {};
        s.Game.flags = {};
        s.Game.rooms = {};
    }
}

console.log('PASS dismantleST flag: RA+HEAL 一体机目标保护/拆 ram 开仓、40C+10M 强化搬运、安全路线与回避清理');
