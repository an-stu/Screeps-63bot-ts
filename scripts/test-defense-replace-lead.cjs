#!/usr/bin/env node
/**
 * 外矿防守爬接替提前量回归测试（直接跑 TS bundle）：
 *  1. travel 优先用被接替者岗位（outerDefense 任务的矿点）pathTime，不再取全房最坏；
 *  2. 拿不到岗位信息时退回全房最大 pathTime；
 *  3. defSpawnQueueWait 按半衰期衰减，旧的无时间戳峰值不再永久生效；
 *  4. 新实测 wait 与旧衰减峰值取 max 并封顶 600，同时刷新时间戳；
 *  5. trySpawnOuterDefenser 确实把 front 传给 outerDefenseReplaceLead 且走 record 包装。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mock = require('./mock-sandbox.cjs');

const { sandbox: s } = mock.loadTsBundle({ otherShard: false, extraConstants: mock.loadOfficialConstants() });
const pro = s.StationSources;
assert.ok(pro, 'global.StationSources 应已挂载');
assert.equal(typeof pro.defenseQueueWait, 'function');
assert.equal(typeof pro.recordDefenseSpawnQueueWait, 'function');
assert.equal(typeof pro.outerDefenseReplaceLead, 'function');

const BEGIN = 100000;
s.Game.time = BEGIN;
s.Memory.marketSettings = {};
s.Memory.rooms = {
    E56S26: {
        stationSources: {
            sA: { id: 'sA', roomName: 'E56S26', x: 10, y: 10, pathTime: 94 },
            sB: { id: 'sB', roomName: 'E56S26', x: 20, y: 20, pathTime: 132 },
            sC: { id: 'sC', roomName: 'E56S26', x: 30, y: 30, pathTime: 90 },
        },
    },
};

const frontA = { headTask: () => ({ taskName: 'outerDefense', id: 'sA' }) };
const base = 150 + 10 + 100;

// 1. 岗位 pathTime（sA=94）而非全房最大 132
assert.equal(pro.outerDefenseReplaceLead('E56S26', { memory: {} }, frontA), base + 94 + 150,
    '有岗位时 travel=94，lead=504');
// 2. 无 front / 岗位找不到 → 退回全房最大 pathTime 132
assert.equal(pro.outerDefenseReplaceLead('E56S26', { memory: {} }), base + 132 + 150,
    '无岗位信息退回全房最大 132，lead=542');
assert.equal(pro.outerDefenseReplaceLead('E56S26', { memory: {} },
    { headTask: () => ({ taskName: 'outerDefense', id: 'unknown' }) }), base + 132 + 150);
assert.equal(pro.outerDefenseReplaceLead('E56S26', { memory: {} },
    { memory: { tasks: [{ taskName: 'outerDefense', id: 'sA' }] } }), base + 94 + 150,
    '兼容没有 headTask 的测试桩，读 memory.tasks[0]');

// 3. defSpawnQueueWait 衰减（半衰期 1000 tick）
s.Game.time = BEGIN;
const decayMem = { defSpawnQueueWait: 240, defSpawnQueueWaitAt: BEGIN };
const decayRoom = { memory: decayMem };
assert.equal(pro.defenseQueueWait(decayRoom), 240);
s.Game.time = BEGIN + 1000;
assert.ok(Math.abs(pro.defenseQueueWait(decayRoom) - 120) < 1e-6, '1000 tick 后衰减到一半');
s.Game.time = BEGIN + 2000;
assert.ok(Math.abs(pro.defenseQueueWait(decayRoom) - 60) < 1e-6, '2000 tick 后衰减到 1/4');
assert.equal(pro.defenseQueueWait({ memory: { defSpawnQueueWait: 243 } }), 0,
    '旧的无时间戳峰值按 0 处理，不再永久生效');
assert.equal(pro.defenseQueueWait({ memory: {} }), 0);

// 衰减值参与 lead：无时间戳旧值 243 也要回落到保底 150
s.Game.time = BEGIN;
const freshSpawn = { memory: { defSpawnQueueWait: 243, defSpawnQueueWaitAt: BEGIN } };
assert.equal(pro.outerDefenseReplaceLead('E56S26', freshSpawn, frontA), base + 94 + 243);
const legacySpawn = { memory: { defSpawnQueueWait: 243 } };
assert.equal(pro.outerDefenseReplaceLead('E56S26', legacySpawn, frontA), base + 94 + 150,
    '无时间戳的旧 243 按 0 衰减，落到 150 保底');
s.Game.time = BEGIN + 500;
const decayedMid = pro.defenseQueueWait(freshSpawn);
assert.ok(decayedMid > 150 && decayedMid < 243);
assert.ok(Math.abs(pro.outerDefenseReplaceLead('E56S26', freshSpawn, frontA) - (base + 94 + decayedMid)) < 1e-6);
s.Game.time = BEGIN + 1000;
assert.equal(pro.outerDefenseReplaceLead('E56S26', freshSpawn, frontA), base + 94 + 150,
    '衰减到低于 150 保底后回到 504');

// 4. 记录新样本：与衰减峰值取 max，封顶 600，刷新时间戳
s.Game.time = BEGIN;
const recMem = { defSpawnQueueWait: 240, defSpawnQueueWaitAt: BEGIN };
const recRoom = { memory: recMem };
pro.recordDefenseSpawnQueueWait(recRoom, 30);
assert.equal(recMem.defSpawnQueueWait, 240);
assert.equal(recMem.defSpawnQueueWaitAt, BEGIN);
s.Game.time = BEGIN + 1000;
pro.recordDefenseSpawnQueueWait(recRoom, 30);
assert.equal(recMem.defSpawnQueueWait, 120, '旧峰值 240 衰减到 120，仍高于新样本 30');
assert.equal(recMem.defSpawnQueueWaitAt, BEGIN + 1000);
s.Game.time = BEGIN + 2000;
pro.recordDefenseSpawnQueueWait(recRoom, 200);
assert.equal(recMem.defSpawnQueueWait, 200, '新样本高于衰减值 60 时取新样本');
s.Game.time = BEGIN + 3000;
pro.recordDefenseSpawnQueueWait(recRoom, 999);
assert.equal(recMem.defSpawnQueueWait, 600, '封顶 600');

// 5. 调用点确实传 front 并用衰减记录函数
const src7 = fs.readFileSync(path.join(__dirname, '..', 'src', 'stations', 'sources_pro7.ts'), 'utf8');
assert.match(src7, /outerDefenseReplaceLead\(targetName,\s*spawnRoom,\s*front\)/);
assert.match(src7, /recordDefenseSpawnQueueWait\(spawnRoom,\s*Game\.time - front\.memory\.replaceRequestAt\)/);

console.log('test-defense-replace-lead ok');
