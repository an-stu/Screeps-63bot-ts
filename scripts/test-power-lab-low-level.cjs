#!/usr/bin/env node
/**
 * needOpLab 分级阈值回归测试（直接跑 TS bundle）：
 *  - shard2 允许 1~5 级 OPERATE_LAB 都进入施法判定（低级也生效）；
 *  - 其他分片（shard3）保持 4 级门槛，低级 LAB 返回 false；
 *  - 冷却/lab 效果剩余时间/无 otherLabs 等原有门控保持不变。
 */
const assert = require('node:assert/strict');
const mock = require('./mock-sandbox.cjs');

const { sandbox: s } = mock.loadTsBundle({ otherShard: false, extraConstants: mock.loadOfficialConstants() });
const PWR_LAB = s.PWR_OPERATE_LAB || 5;
const stationLabName = s.StationLab.stationName;

s.Game.time = 1;
s.Game.cpu.bucket = 5000;
s.GlobalMIN_CPU = false;
s.isSaveCpu = false;
s.taskDispatchThrottle = false;
s.Memory = s.Memory || {};
s.Memory.marketSettings = {};

function effects(list) {
    const arr = list.slice();
    arr.head = () => arr[0];
    return arr;
}
const labFresh = { id: "lab1", effects: [] };
const labExpiring = { id: "lab2", effects: effects([{ ticksRemaining: 10 }]) };
const labActive = { id: "lab3", effects: effects([{ ticksRemaining: 300 }]) };
let currentLab = labFresh;
s.Game.getObjectById = (id) => id === "lab1" ? currentLab : null;

const room = {
    name: "E51S26",
    memory: { [stationLabName]: { otherLabs: ["lab1"] } },
};

function makePc(level, cooldown = 0) {
    const pc = Object.create(s.PowerCreep.prototype);
    pc.powers = { [PWR_LAB]: { level, cooldown } };
    pc.mainRoom = () => room;
    return pc;
}

// shard2: level 1-5 全部有效
s.Game.shard = { name: "shard2" };
for (const lv of [1, 2, 3, 4, 5]) {
    assert.equal(makePc(lv).needOpLab(), labFresh, `shard2 LAB lvl${lv} 应可触发`);
}
assert.equal(makePc(1, 50).needOpLab(), false, "冷却 >= 50 不触发");
assert.equal(makePc(1).needOpLab(), labFresh, "冷却 < 50 触发");
currentLab = labActive;
assert.equal(makePc(1).needOpLab(), false, "lab 效果剩余 >= 50 时不重复施放");
currentLab = labExpiring;
assert.equal(makePc(1).needOpLab(), labExpiring, "lab 效果剩余 < 50 时补施");
currentLab = labFresh;
delete room.memory[stationLabName].otherLabs;
assert.equal(makePc(1).needOpLab(), false, "没有 otherLabs 时不触发");
room.memory[stationLabName].otherLabs = ["lab1"];

// shard3: 仍要求 level >= 4
s.Game.shard = { name: "shard3" };
for (const lv of [1, 2, 3]) {
    assert.equal(makePc(lv).needOpLab(), false, `shard3 LAB lvl${lv} 不应触发`);
}
assert.equal(makePc(4).needOpLab(), labFresh, "shard3 LAB lvl4 保持原有触发");
assert.equal(makePc(5).needOpLab(), labFresh, "shard3 LAB lvl5 保持原有触发");

// PC 主循环必须真的调用 needOpLab 并挂 OpLab 任务（此前缺挂载导致永远不会施放）
const factoryPcSrc = require("node:fs").readFileSync(
    require("node:path").join(__dirname, "..", "src", "strategies", "factoryPowerCreep.ts"), "utf8");
assert.match(factoryPcSrc, /pc\.needOpLab\(\)/);
assert.match(factoryPcSrc, /UtilsTask\.task\(obj, "OpLab"\)/);

console.log("test-power-lab-low-level ok");
