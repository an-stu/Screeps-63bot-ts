#!/usr/bin/env node
/**
 * 外矿 carrier 低寿命空车原地挂机回归（2026-12-30，shard2 E55S25 shard2_79094602_3 线上实测）：
 * 当 carrier 空背包且 ticksToLive < outerCarryReturnTicks + OUTER_CARRIER_LOAD_RETURN_MARGIN 时：
 * 旧 harvestEnergyOuterCarry 跳过 withdraw / 捡能量（要求 !lowForReturn），也不进载货回程分支（要求 store.energy > 0），
 * 导致空车每 tick 直接走到函数末尾 return、永不弹任务回收，在容器旁空转到 TTL=0 自然死亡。
 *
 * 断言（差分非空泛）：
 *  1. 空背包 + lowForReturn（贴身容器有 2000 能量）→ 立即弹出搬运任务挂原生 recycleCreep，不 withdraw、不 moveTo（旧包 FAIL）。
 *  2. 空背包 + 寿命充足（lowForReturn=false）→ 正常从容器 withdraw，不回收（新旧包都应 PASS，保证不误伤健康装货）。
 *  3. 载货 + lowForReturn → 载货回家送货任务（不回收能量、不 recycleCreep）（新旧包都应 PASS）。
 *
 * 用法：npm run build 后 node scripts/test-outer-carrier-lowttl-recycle.cjs [bundlePath]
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

s.Game.flags = {};
s.Game.map.getRoomTerrain = () => ({ get: () => 0 });
s.RoomPosition.prototype.getRangeTo = function (o) {
    if (o && o.pos) o = o.pos;
    return Math.max(Math.abs(this.x - o.x), Math.abs(this.y - o.y));
};
s.RoomPosition.prototype.isNearTo = function (o) { return this.getRangeTo(o) <= 1; };

const code = fs.readFileSync(bundlePath, 'utf8');
const fn = vm.runInContext(`(function(require, module, exports, __filename, __dirname) {\n${code}\n})`, env.context, { filename: bundlePath });
const mod = { exports: {} };
fn(s.require, mod, mod.exports, bundlePath, path.dirname(bundlePath));

if (!Array.prototype.head) Object.defineProperty(Array.prototype, 'head', { value: function () { return this[0]; }, configurable: true });
if (!Array.prototype.last) Object.defineProperty(Array.prototype, 'last', { value: function () { return this[this.length - 1]; }, configurable: true });

const S = s.StationSources;
S.outerRetreatCheck = () => null;
S.outerCarryNearbyDrop = () => null;
if (s.StrategyOuterHarvest) s.StrategyOuterHarvest.hasStopRemoteFlag = () => false;
s.Memory.rooms = s.Memory.rooms || {};
s.Memory.rooms.E55S25 = {
    stationSources: {
        src1: { id: 'src1', roomName: 'E55S25', x: 14, y: 3, pathTime: 194, container: 'cont1' },
    },
};

const RP = s.RoomPosition;
const cont = { id: 'cont1', structureType: 'container', pos: new RP(15, 4, 'E55S25'), store: { energy: 2000, getUsedCapacity: () => 2000, getCapacity: () => 2000, getFreeCapacity: () => 0 } };
const srcObj = { id: 'src1', pos: new RP(14, 3, 'E55S25'), energy: 4000 };
const homeStorage = { id: 'homeStor', structureType: 'storage', pos: new RP(25, 25, 'E58S26'), store: { energy: 500000, getFreeCapacity: () => 500000 } };
const homeRoom = { name: 'E58S26', storage: homeStorage };
s.Game.getObjectById = id => (id === 'cont1' ? cont : (id === 'src1' ? srcObj : null));

function makeCarrier({ ttl, energy }) {
    const c = {
        name: 'test_carrier_' + Math.random().toString(36).slice(2, 8),
        memory: {
            role: 'outerHarvestEnergyCarrier', roomName: 'E58S26',
            tasks: [{ taskName: 'harvestEnergyOuterCarry', id: 'src1', roomName: 'E55S25', x: 14, y: 3 }],
        },
        pos: new RP(16, 5, 'E55S25'), // 与容器 (15,4) 切比雪夫距离 = 1（贴身相邻 isNearTo=true）
        room: { name: 'E55S25', find: () => [], lookForAt: () => [] },
        ticksToLive: ttl, fatigue: 0, hits: 2000, hitsMax: 2000,
        store: {
            energy, getUsedCapacity: () => energy, getCapacity: () => 1000,
            getFreeCapacity: () => 1000 - energy,
        },
        _withdraws: [], _moves: [], _execCalled: 0,
        withdraw(t, r) { this._withdraws.push([t && t.id, r]); return s.OK; },
        moveTo(t, o) { this._moves.push(t); return s.OK; },
        goTo(t) { this._moves.push(t); return s.OK; },
        addTask: s.Creep.prototype.addTask,
        popTask: s.Creep.prototype.popTask,
        headTask: s.Creep.prototype.headTask,
        lastTask: s.Creep.prototype.lastTask,
        storeEmpty: s.Creep.prototype.storeEmpty,
        getPartCnt: () => 0, getActiveBodyparts: () => 0,
        mainRoom: () => homeRoom,
        execLastTask() { this._execCalled++; return this; },
        isNearTo(t) { return this.pos.getRangeTo(t.pos || t) <= 1; },
    };
    c.pos.lookFor = () => [];
    c.pos.isNearTo = function (t) { return Math.max(Math.abs(this.x - (t.pos ? t.pos.x : t.x)), Math.abs(this.y - (t.pos ? t.pos.y : t.y))) <= 1; };
    c.pos.getRangeTo = function (t) { const p = t.pos || t; return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y)); };
    return c;
}

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('PASS', name); }
    catch (e) { failed++; console.error('FAIL', name, '\n ', e && e.stack ? e.stack : e); }
}

test('1. 空背包 + lowForReturn（ttl=100 < 194+50=244）贴身有货容器：立即弹出搬运任务挂 recycleCreep 回收，不空站、不 withdraw（非空泛）', () => {
    const c = makeCarrier({ ttl: 100, energy: 0 });
    c.harvestEnergyOuterCarry = s.Creep.prototype.harvestEnergyOuterCarry;
    c.harvestEnergyOuterCarry();
    const taskNames = c.memory.tasks.map(t => t.taskName);
    assert.deepEqual(taskNames, ['recycleCreep'], '低寿命空车必须把 harvestEnergyOuterCarry 弹掉并替换为 recycleCreep，实际 tasks=' + JSON.stringify(c.memory.tasks));
    assert.equal(c._execCalled, 1, '替换任务后应立即执行一次 execLastTask 启动回收流程');
    assert.equal(c._withdraws.length, 0, '寿命不够回程的空车不应继续从容器装货');
});

test('2. 空背包 + 寿命充足（ttl=800）：贴身正常从有货容器 withdraw，不回收、保留搬运任务（不误伤健康车）', () => {
    const c = makeCarrier({ ttl: 800, energy: 0 });
    c.harvestEnergyOuterCarry = s.Creep.prototype.harvestEnergyOuterCarry;
    c.harvestEnergyOuterCarry();
    assert.equal(c._withdraws.length, 1, '健康空车必须正常 withdraw 容器能量');
    assert.equal(c._withdraws[0][0], 'cont1');
    assert.ok(!c.memory.tasks.some(t => t.taskName === 'recycleCreep'), '健康空车不得被回收');
});

test('3. 载货（energy=500）+ lowForReturn（ttl=100）：仍走载货回家分支，不回收货物（不误伤载货低寿命车）', () => {
    const c = makeCarrier({ ttl: 100, energy: 500 });
    c.harvestEnergyOuterCarry = s.Creep.prototype.harvestEnergyOuterCarry;
    c.harvestEnergyOuterCarry();
    assert.ok(!c.memory.tasks.some(t => t.taskName === 'recycleCreep'), '载货低寿命车不得走空车回收');
    assert.ok(c.memory.tasks.some(t => t.taskName === 'harvestEnergyOuterCarryRoadBuilder' || t.taskName === 'fillRes'), '载货低寿命车应安排回主房送货任务，实际 tasks=' + JSON.stringify(c.memory.tasks));
});

console.log(`test-outer-carrier-lowttl-recycle: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
