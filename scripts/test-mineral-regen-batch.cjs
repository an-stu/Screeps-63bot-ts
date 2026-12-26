#!/usr/bin/env node
/**
 * REGEN_MINERAL 逻辑回归测试：
 *  1. 只在 PC ops >= 保底（默认 200，可配置）时放 OP_MINERAL；
 *  2. 一次性采收状态 regenHarvesting 时不续效果；
 *  3. 矿量低于门槛时不派矿爬（默认 10000，可配置），达到门槛后置标记并派爬；
 *     采收中途矿爬死亡（在役标记已置）仍允许补员；矿采尽后清标记；
 *  4. 没有 REGEN_MINERAL 的房间保持原有“有矿就派”行为；
 *  5. 目标矿采尽/冷却门控不变，无效目标写 100 tick 退避。
 */
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: false, extraConstants: mock.loadOfficialConstants() });
const SM = s.StationMineral;
const PWR_MIN = s.PWR_REGEN_MINERAL || 14;
assert.ok(SM && typeof SM.trySpawnHarKeeper === "function");
assert.equal(typeof SM.mineralRegenOpsFloor, "function");
assert.equal(typeof SM.mineralRegenHarvestAmount, "function");
assert.equal(typeof SM.regenMineralPc, "function");

function effects(list) {
    const arr = list.slice();
    arr.head = () => arr[0];
    return arr;
}

s.Game.time = 10000;
s.Memory.marketSettings = {};
s.Memory.rooms = {};
s.isSaveCpu = false;
s.taskDispatchThrottle = false;

const mineral = { id: "m1", mineralAmount: 0, ticksToRegeneration: 50000, effects: [] };
const room = {
    name: "E49S31",
    memory: { stationMineral: { roomName: "E49S31", id: "m1", creeps: [], container: "c1", spawnTime: 0, resType: "U" } },
    mineral,
    extractor: { id: "ext1" },
    getEnergyCapacityAvailable: () => 12900,
};
s.Game.rooms = { E49S31: room };
s.Game.getObjectById = (id) => id === "m1" ? mineral : (id === "c1" ? { id: "c1" } : null);
s.Game.powerCreeps = {
    P2: { name: "P2", powers: { [PWR_MIN]: { level: 2 } }, memory: { roomName: "E49S31" } },
};

// ── needOpMineral ops 门槛 / 采收期 / 效果剩余 / 采尽矿 ──
const pc = Object.create(s.PowerCreep.prototype);
pc.powers = { [PWR_MIN]: { level: 2, cooldown: 0 } };
pc.store = { ops: 199 };
pc.memory = {};
pc.mainRoom = () => room;

assert.equal(pc.needOpMineral(), false, "ops 199 < 200 不放");
pc.store.ops = 200;
mineral.mineralAmount = 500; mineral.ticksToRegeneration = 0;
assert.equal(pc.needOpMineral(), mineral, "ops 200 达标时活跃矿可放");
room.memory.stationMineral.regenHarvesting = true;
assert.equal(pc.needOpMineral(), false, "一次性采收中不续效果");
delete room.memory.stationMineral.regenHarvesting;

mineral.effects = effects([{ ticksRemaining: 5 }]);
assert.equal(pc.needOpMineral(), false, "效果剩余 5 不重复放");
mineral.effects = effects([{ ticksRemaining: 4 }]);
mineral.mineralAmount = 0;
mineral.ticksToRegeneration = 50000;
assert.equal(pc.needOpMineral(), false, "采尽矿（amount=0）不放，避免无冷却空放");
mineral.mineralAmount = 500;
mineral.ticksToRegeneration = 0;
assert.equal(pc.needOpMineral(), mineral, "活跃矿 + 效果剩余 <5 再次释放");
mineral.effects = [];
assert.equal(pc.needOpMineral(), mineral, "活跃矿无效果释放");
mineral.mineralAmount = 0;
mineral.ticksToRegeneration = 50000;
mineral.effects = [];
assert.equal(pc.needOpMineral(), false, "采尽/再生中的矿不放");
mineral.mineralAmount = 500;
mineral.ticksToRegeneration = 0;
assert.equal(pc.needOpMineral(), mineral, "回到活跃矿");

pc.memory.opMineralBlocked = s.Game.time + 100;
assert.equal(pc.needOpMineral(), false, "无效目标退避期内不重试");
s.Game.time += 101;
assert.equal(pc.needOpMineral(), mineral, "退避结束重试");
s.Game.time = 10000;
delete pc.memory.opMineralBlocked;

// 攒够批量后停止续效果（矿量 >= 10000）
mineral.mineralAmount = 10000;
mineral.ticksToRegeneration = 0;
mineral.effects = [];
assert.equal(pc.needOpMineral(), false, "矿量达批量后不再续 REGEN 效果");
mineral.mineralAmount = 500;
assert.equal(pc.needOpMineral(), mineral, "低于批量恢复续效果");

// 配置覆盖
s.Memory.marketSettings.mineralRegenOpsFloor = 500;
pc.store.ops = 499;
assert.equal(pc.needOpMineral(), false, "opsFloor 配置 500");
pc.store.ops = 500;
assert.equal(pc.needOpMineral(), mineral);
s.Memory.marketSettings = {};
pc.store.ops = 200;

// ── OpMineral 失败退避（无效目标） ──
let popped = 0;
const opPc = Object.create(s.PowerCreep.prototype);
opPc.powers = { [PWR_MIN]: { level: 2, cooldown: 0 } };
opPc.memory = {};
opPc.pos = { inRangeTo: () => true };
mineral.mineralAmount = 500; mineral.ticksToRegeneration = 0;
opPc.lastTaskObj = () => mineral;
opPc.usePower = () => s.ERR_INVALID_TARGET;
opPc.popTask = () => { popped++; return opPc; };
opPc.execLastTask = () => {};
opPc.OpMineral();
assert.equal(popped, 1);
assert.equal(opPc.memory.opMineralBlocked, s.Game.time + 100, "无效目标写 100 tick 退避");

// ── trySpawnHarKeeper：攒量门槛 / 采收期补员 / 无 PC 原行为 / 采尽清标记 ──
let spawnCalls = 0;
s.StationHive.trySpawn = () => { spawnCalls++; return "miner1"; };
const realCanMine = SM.canMine.bind(SM);
const realPolicy = SM.getMiningPolicy;
SM.getMiningPolicy = () => ({ mine: false, stop: Infinity });
assert.equal(realCanMine(room, { resType: "U" }), true, "有 REGEN_MINERAL 的房间允许采低价矿");
const savedPcs = s.Game.powerCreeps;
s.Game.powerCreeps = {};
assert.equal(realCanMine(room, { resType: "U" }), false, "无 REGEN_MINERAL 时仍按价格政策拒采");
s.Game.powerCreeps = savedPcs;
SM.getMiningPolicy = realPolicy;
SM.canMine = () => true;
const data = room.memory.stationMineral;
mineral.ticksToRegeneration = 0;

mineral.mineralAmount = 5000;
SM.trySpawnHarKeeper(room);
assert.equal(spawnCalls, 0, "有 REGEN_MINERAL 且 5000 < 10000 不派矿爬");
assert.equal(data.regenHarvesting, undefined);

mineral.mineralAmount = 10000;
mineral.effects = effects([{ ticksRemaining: 80 }]);
SM.trySpawnHarKeeper(room);
assert.equal(spawnCalls, 0, "达标但 REGEN 效果未到期时不派矿爬（防止采空又被补矿）");
assert.equal(data.regenHarvesting, undefined);
mineral.effects = [];
SM.trySpawnHarKeeper(room);
assert.equal(spawnCalls, 1, "效果到期后派矿爬");
assert.equal(data.regenHarvesting, true, "进入一次性采收标记");

// 采收中途矿量降到门槛下但标记已置：允许补员
mineral.mineralAmount = 3000;
data.creeps = [];
spawnCalls = 0;
SM.trySpawnHarKeeper(room);
assert.equal(spawnCalls, 1, "采收标记期内允许继续补员直至采完");

// 矿采尽：清标记、不派爬
mineral.mineralAmount = 0;
mineral.ticksToRegeneration = 50000;
data.creeps = [];
spawnCalls = 0;
SM.trySpawnHarKeeper(room);
assert.equal(spawnCalls, 0);
assert.equal(data.regenHarvesting, undefined, "采尽后清 regenHarvesting（下一轮重新攒）");

// 可配置门槛：房间级/全局级
s.Memory.marketSettings.mineralRegenHarvestAmount = 2000;
mineral.mineralAmount = 2000;
mineral.ticksToRegeneration = 0;
data.regenHarvesting = undefined;
spawnCalls = 0;
SM.trySpawnHarKeeper(room);
assert.equal(spawnCalls, 1, "marketSettings 门槛 2000 生效");
assert.equal(data.regenHarvesting, true);
s.Memory.marketSettings = {};
data.regenHarvesting = undefined;

// 没有 REGEN_MINERAL 的房间：有矿就派（原逻辑）
s.Game.powerCreeps = {};
mineral.mineralAmount = 500;
spawnCalls = 0;
SM.trySpawnHarKeeper(room);
assert.equal(spawnCalls, 1, "无 REGEN_MINERAL PC 时保持有矿就派");

console.log("test-mineral-regen-batch ok");
