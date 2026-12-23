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

// ── 4. exec 派发：maxUnits、unban 目标房、cleared 后派 40C+10M 强化搬运 ──
{
    const origFlagsByPrefix = s.ManagerFlags.getFlagsByPrefix;
    const origHasPrefix = s.ManagerFlags.hasPrefix;
    const origTrySpawn = s.StationHive.trySpawn;
    const origBoostAble = s.StationLab.boostAble;
    try {
        const w = makeWorld('W29N56', 18, 10);
        const tower = w.add(s.STRUCTURE_TOWER, 20, 10);
        const storage = w.add(s.STRUCTURE_STORAGE, 12, 10, { store: { energy: 400000 } });
        const stoRamp = w.add(s.STRUCTURE_RAMPART, 12, 10);
        const targetRoom = {
            name: 'W29N56', my: false, controller: { owner: { username: 'sidney' }, level: 8, safeMode: 0 },
            getStructures: () => w.allStructs,
            find: (t) => (t === s.FIND_STRUCTURES ? w.allStructs : []),
            lookForAt: (t, x, y) => (t === s.LOOK_STRUCTURES ? (w.tileMap[x + ',' + y] || []) : []),
        };
        const homeRoom = {
            name: 'W32N56', my: true, level: 8, memory: {}, spawn: [{}], lab: [{}, {}, {}, {}, {}],
            energyAvailable: 12900, currentEnergyAvailable: 12900, spawnFailure: false,
            storage: { store: { energy: 100000, getFreeCapacity: () => 500000, getUsedCapacity: () => 100000 } },
        };
        s.Game.rooms = { W29N56: targetRoom, W32N56: homeRoom };
        const flag = makeFlag('dismantleST_W29N56', 'W29N56', 25, 25, { maxUnits: 3, maxHaulers: 2 });
        s.Game.flags = { [flag.name]: flag };
        s.ManagerFlags.getFlagsByPrefix = (p) => (p === 'dismantleST' ? [flag] : []);
        s.ManagerFlags.hasPrefix = (p) => p === 'dismantleST';

        s.BetterMove.getAvoidRoomsMap().W29N56 = 1;
        s.Memory.betterMoveAvoidRooms = ['W29N56', 'W31N53'];

        const spawned = [];
        let seq = 0;
        s.StationHive.trySpawn = (room, homeName, body, role, tasks) => {
            const name = 'mock_' + (++seq);
            const mem = { role, roomName: homeName, tasks: JSON.parse(JSON.stringify(tasks)) };
            // 深拷贝后注册进 Game.creeps，模拟孵化占位计数
            s.Game.creeps[name] = { name, memory: mem, pos: { x: 20, y: 20, roomName: homeName } };
            spawned.push({ name, room: room.name, homeName, body, role, tasks, mem });
            return name;
        };
        s.StationLab.boostAble = () => true;

        // 每 tick 清 _dismantleSTTick（模拟下一 tick）连跑 5 次
        for (let i = 0; i < 5; i++) { s.Game.time++; pro.exec(); }
        assert.equal(spawned.length, 3, 'maxUnits=3 时最多同时 3 只拆解一体机（含孵化占位）');
        assert.ok(spawned.every(u => u.role === pro.ROLE_DISMANTLE && u.tasks[0].taskName === 'dismantleST'));
        assert.equal(spawned[0].tasks[1].taskName, 'boostCreepBodyPart');
        assert.equal(spawned[0].tasks[1].requireFullT3, true, '一体机要求全 T3');
        assert.equal(s.BetterMove.getAvoidRoomsMap().W29N56, undefined, '目标房从运行时 avoidRooms 移除');
        assert.deepEqual(JSON.parse(JSON.stringify(s.Memory.betterMoveAvoidRooms)), ['W31N53'], '只移除目标房，保留其它持久回避房');

        // 清掉 tower，但 storage 上还有 rampart → 仍未 cleared（不能 withdraw），继续补一体机而不是搬运
        s.Game.creeps = {};
        spawned.length = 0;
        w.remove(tower);
        s.Game.time += 10;
        flag.memory.intelTick = 0;
        pro.exec();
        assert.equal(flag.memory.cleared, false, 'storage 上还有 rampart 时不算 cleared');
        assert.ok(spawned.length > 0 && spawned.every(u => u.role === pro.ROLE_DISMANTLE), '继续补拆 ram 的一体机，不提前派搬运');

        // 清掉 storage rampart → cleared，改派 40C+10M 强化搬运
        s.Game.creeps = {};
        spawned.length = 0;
        w.remove(stoRamp);
        s.Game.time += 10;
        flag.memory.intelTick = 0;
        pro.exec();
        s.Game.time += 1; // 每个出兵房每 tick 限 1 只本模块单位，下一 tick 补第 2 只
        flag.memory.intelTick = 0;
        pro.exec();
        assert.equal(flag.memory.cleared, true);
        assert.equal(spawned.length, 2, 'cleared 后按 maxHaulers=2 派强化搬运（单房每 tick 限 1 只）');
        assert.ok(spawned.every(u => u.role === pro.ROLE_HAUL && u.tasks[0].taskName === 'dismantleSTLoot'));
        assert.deepEqual(JSON.parse(JSON.stringify(spawned[0].tasks[1].data)), { XKH2O: 1200, XZHO2: 300 });

        // hauler 搬 storage：先 withdraw，装满后回主房 transfer（每 tick 1 次 transfer）
        const storeMock = {
            energy: 400000,
            getFreeCapacity: () => 800000,
            getUsedCapacity: () => 400000,
            getResTypeList: () => ['energy'],
        };
        storage.store = storeMock;
        const hTask = { taskName: 'dismantleSTLoot', flagName: flag.name, roomName: 'W29N56' };
        const hauler = makeCreep('dismantleSTLoot', {
            room: targetRoom, ticksToLive: 1400,
            pos: w.pos(11, 10),
            store: { energy: 0, getUsedCapacity: () => hauler._used, getFreeCapacity: () => 8000 - hauler._used },
            _used: 0,
            memory: { role: pro.ROLE_HAUL, roomName: 'W32N56', flagName: flag.name, tasks: [hTask] },
        });
        s.Game.creeps.hauler1 = hauler;
        flag.memory.targetCount = 0;
        flag.memory.cleared = true;
        s.Creep.prototype.dismantleSTLoot.call(hauler);
        assert.ok(hauler.calls.some(c => c[0] === 'withdraw' && c[1] === storage), '空仓贴近 storage 时 withdraw');
        assert.ok(!hauler.calls.some(c => c[0] === 'rangedAttack' || c[0] === 'transfer'));

        // 满载回家：主房 storage 一次只收一个 transfer
        hauler._used = 8000;
        hauler.store.energy = 8000;
        hauler.room = homeRoom;
        hauler.pos = { x: 9, y: 9, roomName: 'W32N56', isNearTo: () => true, isBorder: () => false };
        homeRoom.storage.pos = { x: 10, y: 10, roomName: 'W32N56' };
        const cap = homeRoom.storage.store.getFreeCapacity;
        homeRoom.storage.store.getFreeCapacity = () => 500000;
        s.Creep.prototype.dismantleSTLoot.call(hauler);
        assert.equal(hauler.calls.filter(c => c[0] === 'transfer').length, 1, '每 tick 只发 1 次 transfer 回家卸货');

        // 归属路线判定：他人认领中间房禁止，0 级/无 owner 房放行
        const owners = { W30N55: { o: null, l: 0, t: s.Game.time }, W31N54: { o: 'someoneElse', l: 8, t: s.Game.time } };
        assert.equal(pro.transitAllowed('W30N55', 'W31N55', 'W29N56', owners), true, '0 级无人认领房可通行');
        assert.equal(pro.transitAllowed('W31N54', 'W31N55', 'W29N56', owners), false, '他人认领房不可穿行');
        assert.equal(pro.transitAllowed('W31N54', 'W31N55', 'W31N54', owners), true, '终点目标房可放行');
    } finally {
        s.ManagerFlags.getFlagsByPrefix = origFlagsByPrefix;
        s.ManagerFlags.hasPrefix = origHasPrefix;
        s.StationHive.trySpawn = origTrySpawn;
        s.StationLab.boostAble = origBoostAble;
        s.Game.creeps = {};
        s.Game.flags = {};
        s.Game.rooms = {};
    }
}

console.log('PASS dismantleST flag: RA+HEAL 一体机目标保护/拆 ram 开仓、40C+10M 强化搬运、安全路线与回避清理');
