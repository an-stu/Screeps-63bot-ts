#!/usr/bin/env node
/**
 * StrategyPillage 目标选择回归测试（直接跑 TS bundle）：
 *  1. 扫描全房间废墟而不是只看最近一座：门口 200 energy 小废墟不会挡住中心大废墟的 T3；
 *  2. 按 RES_PRIORITY_MAP 单位价值排序：XZHO2 优先于 XGHO2/XUH2O，T3 优先于 purifier/X/energy；
 *  3. 同价位选更近的废墟；
 *  4. ZK/UL 等未在 RES_PRIORITY_MAP 的中间化合物仍排在 energy 之前；
 *  5. Store 原型/辅助方法不会被当成资源；只扫 storage/terminal/lab/factory 废墟，忽略 extension/spawn 等。
 */
const assert = require('node:assert/strict');
const mock = require('./mock-sandbox.cjs');

const { sandbox: s } = mock.loadTsBundle({ otherShard: false, extraConstants: mock.loadOfficialConstants() });
const pro = s.StrategyPillage;
assert.ok(pro, 'global.StrategyPillage 应已挂载');
assert.equal(typeof pro.getBestPillageTarget, 'function');

s.Game.time = 1000;
s.Game.shard = { name: 'shard3' };

function makePos(x, y, roomName = 'W32N52') {
    return {
        x, y, roomName,
        getRangeTo(o) {
            const p = o.pos || o;
            return Math.max(Math.abs(x - p.x), Math.abs(y - p.y));
        },
        coverRampart() { return false; },
    };
}

function makeStore(init) {
    const store = Object.assign({}, init);
    store.getUsedCapacity = () => Object.keys(store)
        .filter(k => typeof store[k] === 'number').reduce((a, k) => a + store[k], 0);
    store.getFreeCapacity = () => 0;
    store.getAllResTypeCount = () => Object.keys(store).filter(k => typeof store[k] === 'number' && store[k] > 0).length;
    return store;
}

function makeRuin(x, y, init, structureType = s.STRUCTURE_STORAGE) {
    return { id: `ruin_${x}_${y}`, pos: makePos(x, y), store: makeStore(init), structure: { structureType } };
}

function makeRoom(ruins, extra = {}) {
    return Object.assign({
        name: 'W32N52',
        my: false,
        find(type) {
            assert.equal(type, s.FIND_RUINS);
            return ruins;
        },
        storage: null,
        terminal: null,
    }, extra);
}

function bestFor(ruins, creepPos = [25, 25], extra = {}) {
    const creep = { pos: makePos(creepPos[0], creepPos[1]), room: makeRoom(ruins, extra) };
    return pro.getBestPillageTarget(creep);
}

// 1. 门口 200 energy 小废墟 vs 远处大废墟：必须从大废墟的高价 T3 开始搬
{
    const small = makeRuin(25, 26, { energy: 200 });
    const rich = makeRuin(20, 29, {
        energy: 44177, X: 102638, purifier: 147447, XGHO2: 3000, XUH2O: 3000,
        XZHO2: 3000, ZH2O: 3000, OH: 3802,
    });
    const best = bestFor([small, rich]);
    assert.equal(best.target, rich, '不能只看最近的小废墟');
    assert.equal(best.resType, 'XZHO2', '最高单位价值资源优先：XZHO2 高于 XGHO2 / XUH2O / purifier / X / energy');
    assert.equal(best.amount, 3000);
}

// 2. 同价位（同为 XGHO2）选更近的废墟，即使那里堆量更少
{
    const near = makeRuin(25, 26, { XGHO2: 500 });
    const far = makeRuin(10, 10, { XGHO2: 3000 });
    const best = bestFor([near, far]);
    assert.equal(best.target, near, '同价位优先更近');
    assert.equal(best.resType, 'XGHO2');
}

// 3. T3 全部优先于 purifier / X / energy
{
    const rich = makeRuin(20, 29, { energy: 44177, X: 102638, purifier: 147447, XZH2O: 3000, XZHO2: 3000 });
    const best = bestFor([rich], [20, 28]);
    assert.equal(best.resType, 'XZHO2', 'XZHO2(50) 高于 XZH2O(45) 与 purifier(29)/X(6)/energy(1)');
}

// 4. ZK/UL（RES_PRIORITY_MAP 未列）仍排在 energy 前面
{
    const small = makeRuin(25, 26, { energy: 200 });
    const core = makeRuin(20, 29, { energy: 44177, ZK: 1420, UL: 1390 });
    const best = bestFor([small, core]);
    assert.ok(best.resType === 'ZK' || best.resType === 'UL', `ZK/UL 应优先于 energy，实际 ${best.resType}`);
}

// 5. Store 的可枚举辅助方法不能当资源选中
{
    const store = makeStore({ energy: 200 });
    store.helperValue = 'not-a-resource';
    const ruin = { id: 'r1', pos: makePos(20, 20), store, structure: { structureType: s.STRUCTURE_STORAGE } };
    const best = bestFor([ruin]);
    assert.equal(best.resType, 'energy', '只应统计数值资源键');
}

// 6. 只搬 storage/terminal/lab/factory 废墟；extension/spawn 等小废墟即使有高价资源也跳过
{
    const spawnRuin = makeRuin(25, 26, { energy: 300, XGHO2: 5000 }, s.STRUCTURE_SPAWN);
    const extRuin = makeRuin(25, 27, { energy: 200 }, s.STRUCTURE_EXTENSION);
    const labRuin = makeRuin(24, 26, { energy: 2000 });
    labRuin.structure.structureType = s.STRUCTURE_LAB;
    const best = bestFor([spawnRuin, extRuin, labRuin]);
    assert.equal(best.target, labRuin, '忽略 spawn/extension 废墟，只从 lab/storage/terminal/factory 废墟选');
    assert.equal(best.resType, 'energy');
    const onlySpawn = bestFor([spawnRuin, extRuin]);
    assert.equal(onlySpawn, undefined, '没有允许类型废墟时不返回目标');
}

// 7. 己方 terminal 不搬；无 rampart 覆盖的非己方 terminal 参与排序
{
    const enemyTerm = {
        id: 't1', my: false, pos: makePos(21, 30),
        store: makeStore({ XUH2O: 3000 }), structureType: s.STRUCTURE_TERMINAL,
    };
    const ruin = makeRuin(20, 29, { energy: 1000 });
    const best = bestFor([ruin], [25, 25], { terminal: enemyTerm });
    assert.equal(best.target, enemyTerm);
    assert.equal(best.resType, 'XUH2O');

    const ownTerm = Object.assign({}, enemyTerm, { my: true });
    const bestOwn = bestFor([ruin], [25, 25], { my: true, terminal: ownTerm });
    assert.equal(bestOwn.target, ruin, '己方 terminal 交给资源平衡处理');
}

// 8. 强化 pillager：4C1M4C1M... 满体型 50 部件 + 全 T3 boost (XKH2O 1200 + XZHO2 300)
{
    const body = pro.getBoostPillagerBodyConfig(5600);
    assert.equal(body.length, 50, '满体型应为 50 部件');
    for (let i = 0; i < 50; i++) {
        assert.equal(body[i], i % 5 === 4 ? s.MOVE : s.CARRY, `第 ${i} 部件应符合 4C1M 交错排列`);
    }
    assert.equal(pro.getBoostPillagerBodyConfig(2500).length, 50);
    assert.equal(pro.getBoostPillagerBodyConfig(2250).length, 45);

    const spawned = [];
    let checkedBoost = null;
    let boostOpts = null;
    s.Game.time = 3000;
    s.Game.creeps = {};
    const flag = {
        name: 'pillage_W32N52_boost_1',
        pos: makePos(21, 30, 'W32N52'),
        memory: { spawnRoom: 'W33N53' },
        getRoomName: () => 'W32N52',
    };
    const spawnRoom = {
        name: 'W33N53',
        my: true,
        level: 8,
        storage: {},
        hashCode: () => 0,
        getEnergyCapacityAvailable: () => 5600,
    };
    s.Game.rooms = { W33N53: spawnRoom };
    s.ManagerFlags = { getFlagsByPrefix: () => [flag] };
    s.StationLab = {
        boostAble(_room, resMap) { checkedBoost = JSON.parse(JSON.stringify(resMap)); return true; },
        generatorBoostResTask(resMap, _room, opts) {
            boostOpts = opts;
            return [{ taskName: 'boostCreepBodyPart', data: resMap }];
        },
    };
    s.StationHive = {
        trySpawn(_room, _home, spawnBody, role, tasks) {
            spawned.push({ spawnBody: [...spawnBody], role, tasks: JSON.parse(JSON.stringify(tasks)) });
        },
    };
    pro.exec(spawnRoom);
    assert.deepEqual(checkedBoost, { XKH2O: 1200, XZHO2: 300 });
    assert.deepEqual(JSON.parse(JSON.stringify(boostOpts)), { requireFullT3: true });
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].role, 'pillager');
    assert.equal(spawned[0].spawnBody.length, 50);
    assert.equal(spawned[0].tasks[0].taskName, 'pillage');
    assert.equal(spawned[0].tasks[1].taskName, 'boostCreepBodyPart');
}

console.log('test-pillage ok');
