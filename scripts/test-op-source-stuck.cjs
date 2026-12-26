#!/usr/bin/env node
/**
 * OpSource 不可达判定回归测试：
 *  - 连续 14 tick 原地不动不标记不可达（容忍刚出生/被挤住的临时堵路）；
 *  - 连续 15 tick 原地不动才标记 opSourceUnreachable（200t TTL）并弹栈；
 *  - 持续移动时始终保持可达（stuck 计数不涨）。
 */
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: false, extraConstants: mock.loadOfficialConstants() });
const PWR_SRC = s.PWR_REGEN_SOURCE || 13;
s.Game.time = 50000;

const source = { id: "src1", pos: { roomName: "E58S26", x: 5, y: 31, getRangeTo: () => 20 }, effects: [] };
s.Game.getObjectById = (id) => id === "src1" ? source : null;

function makePc(x) {
    const pc = Object.create(s.PowerCreep.prototype);
    pc.powers = { [PWR_SRC]: { level: 4, cooldown: 0 } };
    pc.memory = {};
    pc.pos = { roomName: "E58S26", x, y: 17, inRangeTo: () => false, getRangeTo: () => 10 };
    pc.moveTo = () => 0;
    pc.lastTaskObj = () => source;
    pc.popTask = function () { this._popped = (this._popped || 0) + 1; if (this.memory) delete this.memory.tasks; return this; };
    pc.execLastTask = () => {};
    pc.OpMineral = () => {};
    return pc;
}

// 1. 原地 14 tick 不标记，第 15 tick 才标记并弹栈
{
    const pc = makePc(10);
    for (let i = 0; i < 14; i++) {
        s.Game.time++;
        pc.OpSource();
        assert.equal(pc.memory.opSourceUnreachable, undefined, "第 " + (i + 1) + " tick 不应误判不可达");
        assert.equal(pc._popped || 0, 0);
    }
    s.Game.time++;
    pc.OpSource();
    assert.ok(pc.memory.opSourceUnreachable && pc.memory.opSourceUnreachable.src1 >= s.Game.time + 199,
        "连续 15 tick 不动才标记不可达（TTL 200t）");
    assert.equal(pc._popped, 1, "标记不可达后弹栈");
}

// 2. 一直移动永不标记
{
    const pc = makePc(10);
    for (let i = 0; i < 30; i++) {
        pc.pos.x++;
        s.Game.time++;
        pc.OpSource();
        assert.equal(pc.memory.opSourceUnreachable, undefined, "移动中不标记不可达");
    }
    assert.equal(pc._popped || 0, 0);
}

console.log("test-op-source-stuck ok");
