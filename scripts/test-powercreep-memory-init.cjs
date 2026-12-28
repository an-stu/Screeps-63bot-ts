#!/usr/bin/env node
/**
 * 回归测试：ManagerCreeps.init 必须为本地存活 PowerCreep 初始化 memory.tasks 数组（2026-12-28）。
 *
 * 线上根因（shard2 实测）：5 只本地存活 PowerCreep（P0/P8/P12/P13/P14）的 Memory.powerCreeps[name]
 * 为 {}（无 tasks/role），ManagerCreeps.init 只对普通爬 Memory.creeps 补 tasks、对 PC 只删不补；
 * 官方 PowerCreep.prototype.memory getter 缺项时仅创建 {}，isFree/execLastTask 访问 .tasks.length 每 tick
 * 抛 TypeError（errorCount ~+5.5/tick），且在 Game.time % 10 === 0 时让 init 内的 checkPowerCreepRoomPowered
 * 抛错中断，跳过后面的按房 setCreepsList 分组。
 *
 * 非空泛验证：
 *  - 修复前 bundle：init 抛 TypeError、setCreepsList 未执行、PC.isFree 仍抛错 → 测试 FAIL；
 *  - 修复后 bundle：init 完整跑完、本地 PC tasks 初始化且已有任务不被清空、跨 shard PC 不建本地记忆。
 *
 * 用法：npm run build 后 node scripts/test-powercreep-memory-init.cjs [bundlePath]
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const mockSandbox = require('./mock-sandbox.cjs');

const root = path.resolve(__dirname, '..');
const bundlePath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'dist', 'main.js');
const env = mockSandbox.createSandbox({ otherShard: true, extraConstants: mockSandbox.loadOfficialConstants() });
const s = env.sandbox;

const code = fs.readFileSync(bundlePath, 'utf8');
const fn = vm.runInContext(`(function(require, module, exports, __filename, __dirname) {\n${code}\n})`, env.context, { filename: bundlePath });
const mod = { exports: {} };
fn(s.require, mod, mod.exports, bundlePath, path.dirname(bundlePath));

// 复刻官方引擎 PowerCreep.prototype.memory getter/setter（power-creeps.js:75-97：无 _memory 缓存，直接读写 globals.Memory.powerCreeps）
Object.defineProperty(s.PowerCreep.prototype, 'memory', {
    configurable: true,
    get() {
        const M = s.Memory;
        if (!M.powerCreeps) M.powerCreeps = {};
        return M.powerCreeps[this.name] = M.powerCreeps[this.name] || {};
    },
    set(v) {
        if (!s.Memory.powerCreeps) s.Memory.powerCreeps = {};
        s.Memory.powerCreeps[this.name] = v;
    },
});

s.Memory.rooms = s.Memory.rooms || {};
if (s.StationDefense) { s.StationDefense.safeZoneTick = () => false; s.StationDefense.safeZoneForCreep = () => {}; }
if (s.StationSources) s.StationSources.outerHostileSafetyFlee = () => false;

const LOCAL_SHARD = s.LOCAL_SHARD_NAME || (s.Game.shard && s.Game.shard.name) || 'shard2';

function makePc(name, shardVal, ttl, memInit) {
    const pc = new s.PowerCreep();
    pc.name = name;
    pc.shard = shardVal;
    pc.ticksToLive = ttl;
    pc.pos = new s.RoomPosition(5, 5, 'E9S9');
    pc.room = { name: 'E9S9', my: false };
    pc.powers = {};
    pc.store = { getFreeCapacity: () => 100, ...(typeof s.RESOURCE_OPS !== 'undefined' ? {} : {}) };
    pc.usePower = () => 0;
    s.Game.powerCreeps[name] = pc;
    if (memInit !== undefined) {
        s.Memory.powerCreeps = s.Memory.powerCreeps || {};
        s.Memory.powerCreeps[name] = memInit;
    }
    return pc;
}

let passed = 0, failed = 0;
function test(name, fnBody) {
    try { fnBody(); passed++; console.log('PASS', name); }
    catch (e) { failed++; console.error('FAIL', name, '\n ', e && e.stack ? e.stack : e); }
}

test('1. 5 只本地存活 PC memory 为 {} 时 init 不抛错、补 tasks、跑完按房 setCreepsList，且不污染跨片 PC 记忆', () => {
    s.Memory.powerCreeps = {};
    s.Game.powerCreeps = {};
    s.Game.creeps = {};
    s.Game.rooms = {};
    delete s.Game._alivePowerCreeps; delete s.Game._coreObjects;
    s.Game.time = 10; // 同时触发 checkPowerCreepRoomPowered（%10）与 powerCreepsGenerateOps（%5）

    const localNames = ['P0', 'P8', 'P12', 'P13', 'P14'];
    const localPcs = localNames.map(n => makePc(n, LOCAL_SHARD, 2000, {}));
    // 带已有任务与字段的本地 PC：不能被清空已有任务
    const busyPc = makePc('P_BUSY', LOCAL_SHARD, 1500, { tasks: [{ taskName: 'renewMainRoom' }], roomName: 'E99S99', keepMe: 7 });
    // 跨片 PC（本片视角 ticksToLive 为 null）与仅跨片 shard 不同的 PC：清理后 init 不应为其创建 tasks 记忆
    makePc('P_OTHER_A', 'otherShardX', null, undefined);
    makePc('P_OTHER_B', 'otherShardX', null, {});

    // 普通爬用于验证 init 尾部按房分组逻辑完整执行（旧版在 line 116 checkPowerCreepRoomPowered 抛错会跳过这段）
    let setListCalled = 0;
    s.Game.rooms.E1S1 = {
        name: 'E1S1',
        my: true,
        setCreepsList(list) { setListCalled++; this.list = list; },
    };
    s.Game.creeps.C1 = {
        name: 'C1', hits: 100, hitsMax: 100,
        pos: { x: 5, y: 5, roomName: 'E1S1', roomNameStr: 'E1S1' },
        memory: { role: 'worker', roomName: 'E1S1', tasks: [] },
    };
    s.Game.creeps.C1.pos.roomName = 'E1S1';
    s.Memory.creeps = { C1: { role: 'worker', roomName: 'E1S1', tasks: [] } };
    // room.creeps 相关缓存函数不依赖未挂载字段：只验证 setCreepsList 被调用

    // 真实 execLastTask / isFree（PowerCreep.prototype 从 Creep.prototype 复制）不得抛错
    assert.equal(typeof localPcs[0].isFree, 'function', 'PowerCreep.prototype.isFree 存在');
    assert.equal(typeof localPcs[0].execLastTask, 'function', 'PowerCreep.prototype.execLastTask 存在');

    s.ManagerCreeps.init(); // 旧版在此抛 TypeError

    for (const pc of localPcs) {
        assert.ok(Array.isArray(pc.memory.tasks), pc.name + ' memory.tasks 必须是数组');
        assert.equal(pc.isFree(), true, pc.name + ' isFree 应为 true 且不抛错');
        assert.doesNotThrow(() => pc.execLastTask(), pc.name + ' execLastTask 不应抛错');
    }
    assert.ok(Array.isArray(busyPc.memory.tasks) && busyPc.memory.tasks.length === 1
        && busyPc.memory.tasks[0].taskName === 'renewMainRoom' && busyPc.memory.keepMe === 7,
        '已有任务的 PC 记忆字段与任务必须原样保留');
    assert.ok(!Object.prototype.hasOwnProperty.call(s.Memory.powerCreeps, 'P_OTHER_A'), '跨片 PC P_OTHER_A 不应在本地 Memory.powerCreeps 残留条目');
    assert.ok(!Object.prototype.hasOwnProperty.call(s.Memory.powerCreeps, 'P_OTHER_B'), '跨片 PC P_OTHER_B 不应在本地 Memory.powerCreeps 残留条目');
    assert.ok(setListCalled >= 1, 'init 尾部按房 setCreepsList 必须执行（证明未在 checkPowerCreepRoomPowered 中断）');
});

test('2. 多 tick 连续 init + 无 pc.shard 私服兼容 + tasks 非数组脏值修复', () => {
    s.Memory.powerCreeps = {};
    s.Game.powerCreeps = {};
    const psPc = makePc('P_PS', undefined, 800, {}); // 私服无 pc.shard 视作本地
    const dirtyPc = makePc('P_DIRTY', LOCAL_SHARD, 900, { tasks: null, custom: 3 });
    for (const t of [1, 2, 3, 5, 10, 20, 21]) {
        delete s.Game._alivePowerCreeps; delete s.Game._coreObjects;
        s.Game.time = t;
        assert.doesNotThrow(() => s.ManagerCreeps.init(), `tick ${t} init 不应抛错`);
    }
    assert.ok(Array.isArray(psPc.memory.tasks), '私服无 shard 字段本地 PC 也应补 tasks');
    assert.ok(Array.isArray(dirtyPc.memory.tasks) && dirtyPc.memory.custom === 3, 'tasks 脏值修复为 [] 且保留其它字段');
});


test('3. 端到端：缺失 roomName/role 的本地 PC 经 init 按 OPF 旗恢复后，真实 StrategyFactoryPowerCreep.execRoom 成功派上任务（非空泛）', () => {
    delete s.Game._alivePowerCreeps; delete s.Game._coreObjects;
    s.Memory.powerCreeps = {};
    s.Game.powerCreeps = {};
    s.Game.flags = {};
    const roomName = 'E_HOME';
    const roomObj = { name: roomName, my: true };
    const ps = { structureType: s.STRUCTURE_POWER_SPAWN || 'powerSpawn', id: 'ps_home_1', room: roomObj, my: true, isActive: () => true };
    roomObj.powerSpawn = ps;
    const storage = { id: 'stor_home_1', pos: new s.RoomPosition(24, 15, roomName) };
    roomObj.storage = storage;
    s.Game.rooms[roomName] = roomObj;

    const flag = new s.Flag();
    flag.name = 'OPF_P77';
    flag.pos = new s.RoomPosition(22, 16, roomName);
    flag.room = roomObj;
    flag.memory = {};
    if (typeof flag.getNameSplit !== 'function') flag.getNameSplit = () => flag.name.split('_');
    s.Game.flags[flag.name] = flag;

    const pc = makePc('P77', LOCAL_SHARD, 2000, {}); // memory 只有 {}，之后 init 前模拟未补状态
    pc.store = { [s.RESOURCE_OPS]: 500, getFreeCapacity: () => 100 };
    pc.needGetOps = () => false;
    pc.needGenerateOps = () => false;
    pc.needOpStorage = () => storage; // 命中 execRoom 的 OpStorage 分支（走真实 addTask / UtilsTask.task）
    pc.mainRoom = function () { return s.Game.rooms[this.memory.roomName]; };
    pc.isFree = s.PowerCreep.prototype.isFree || function () { return !this.memory.tasks.length; };
    if (typeof pc.isFree !== 'function' || pc.isFree.toString().indexOf('native') >= 0) {
        pc.isFree = function () { return this.memory.tasks.length === 0; };
    }
    // 使用 bundle 内真实 PowerCreep.prototype.addTask（复制自 Creep.prototype）
    assert.equal(typeof s.PowerCreep.prototype.addTask, 'function', 'addTask 原型方法存在');
    if (pc.isFree.toString().indexOf('memory.tasks') < 0) pc.isFree = function () { return this.memory.tasks.length === 0; };

    // 前置条件（非空泛）：修复前 init 状态下 execRoom 因 pc.mainRoom() 为 undefined 直接拒绝，不派任务
    pc.memory = {}; // 清回空 {}（模拟 0.78.881 前未自愈状态）
    s.StrategyFactoryPowerCreep.execRoom(flag);
    assert.ok(!pc.memory.tasks || pc.memory.tasks.length === 0, '前置条件：无 roomName 时 execRoom 必须派不上任务（复现挂机根因）');

    // 执行真实 ManagerCreeps.init 修复 memory，再跑真实 execRoom
    delete s.Game._alivePowerCreeps; delete s.Game._coreObjects;
    s.ManagerCreeps.init();
    assert.equal(pc.memory.roomName, roomName, 'init 必须从 OPF 旗恢复 memory.roomName');
    assert.equal(pc.memory.role, 'OPF', 'init 必须补 role=OPF');
    assert.ok(Array.isArray(pc.memory.tasks), 'tasks 必须是数组');
    assert.equal(pc.mainRoom().name, roomName, 'pc.mainRoom() 必须恢复指向主房');

    s.StrategyFactoryPowerCreep.execRoom(flag);
    assert.ok(Array.isArray(pc.memory.tasks) && pc.memory.tasks.length === 1, 'init 修复后 execRoom 必须成功派上 1 个任务');
    assert.equal(pc.memory.tasks[0].taskName, 'OpStorage', '派发的任务应为 OpStorage');
    assert.equal(pc.isFree(), false, '有任务后 isFree 必须为 false（正在干活而非挂机）');
});

console.log(`test-powercreep-memory-init: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
