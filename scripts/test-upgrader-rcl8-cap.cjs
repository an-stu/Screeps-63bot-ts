#!/usr/bin/env node
/**
 * RCL8 upgrader 硬上限回归（用户 2026-12-31，shard2/E58S26 出现两只 upgrader）：
 * RCL8 升级速度上限 15 e/t，一只 15W 已饱和，任何时刻最多一只；旧 spawnTime 提前补员
 * 判据不得在已有 upgrader 时再孵第二只；遗留多只时应降级多余者。
 */
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Game.time = 800000;
s.Game.shard = { name: "shard2" };
s.Game.gcl = { level: 30 };
s.Memory.rooms = {};
s.Memory.creeps = {};

const SU = s.StationUpgrade;
s.StationDefense.conserving = () => false;
s.StationDefense.civilianSpawnPaused = () => false;
s.StationLab.boostAbleLevel = () => -1;
let spawns = [];
const origTrySpawn = s.StationHive.trySpawn;
s.StationHive.trySpawn = (room, roomName, body, role, tasks) => {
    spawns.push({ room: roomName, body: body.slice(), role, tasks });
    return role + "_spawned";
};

function makeCreep(roomName, id, ttl, spawning = false) {
    return {
        id, name: id, spawning, ticksToLive: ttl,
        body: Array.from({ length: 25 }, (_, i) => ({ type: i < 2 ? "carry" : i < 8 ? "move" : "work", hits: 100 })),
        memory: { role: "upgrader", roomName, tasks: [{ taskName: "upgradeKeeper" }] },
    };
}

function makeRoom(level, upgraders, spawnTimeAge = 5000) {
    const roomName = "E58S26";
    const byId = {};
    upgraders.forEach((c) => { byId[c.id] = c; });
    const container = { id: "cont", structureType: "container", pos: { x: 27, y: 38, roomName } };
    const link = { id: "link", structureType: "link", pos: { x: 28, y: 37, roomName }, store: { energy: 0 } };
    byId.cont = container; byId.link = link;
    const flags = () => {
        const a = [];
        a.head = () => undefined;
        return a;
    };
    const room = {
        name: roomName, level, my: true, memory: {
            stationUpgrade: {
                creeps: upgraders.map((c) => c.id), container: "cont", link: "link",
                spawnTime: s.Game.time - spawnTimeAge, pathTime: 21,
            },
        },
        storage: { store: { energy: 500000 } },
        energyAvailable: 12900, currentEnergyAvailable: 12900,
        getEnergyCapacityAvailable: () => 12900,
        extension: Array(30).fill({}),
        controller: {
            id: "ctrl", pos: { x: 28, y: 38, roomName },
            ticksToDowngrade: 200000, progress: 0, progressTotal: 1,
        },
        flags,
        creeps(role, spawned = true) {
            let list = upgraders.slice();
            if (role) list = list.filter((c) => c.memory.role === role);
            if (spawned) list = list.filter((c) => c.spawning !== true);
            return list;
        },
    };
    s.Memory.rooms[roomName] = room.memory;
    s.Game.rooms = { [roomName]: room };
    s.Game.getObjectById = (id) => byId[id] || null;
    room._byId = byId;
    return room;
}

function test(name, fn) {
    spawns = [];
    fn();
    console.log("PASS", name);
}

test("1. RCL8 已有 1 只 upgrader + 陈旧 spawnTime >1500：绝不再孵第二只", () => {
    const old = makeCreep("E58S26", "upg_old", 900);
    const room = makeRoom(8, [old], 5000);
    SU.spawnUpgrader(room);
    assert.equal(spawns.length, 0, "no second RCL8 upgrader spawned");
    assert.equal(old.memory.role, "upgrader", "lone upgrader stays upgrader");
});

test("2. RCL8 已有 2 只 upgrader（历史遗留）：不孵新只，保留高 TTL 一只、多余转 worker", () => {
    const old = makeCreep("E58S26", "upg_old2", 300);
    const fresh = makeCreep("E58S26", "upg_new2", 1200);
    const room = makeRoom(8, [old, fresh], 5000);
    SU.spawnUpgrader(room);
    assert.equal(spawns.length, 0, "no new upgrader spawned while two exist");
    assert.equal(old.memory.role, "worker", "older excess upgrader demoted to worker");
    assert.ok(Array.isArray(old.memory.tasks) && old.memory.tasks.length === 0, "demoted upgrader tasks cleared");
    assert.equal(fresh.memory.role, "upgrader", "higher-TTL upgrader kept");
    assert.equal(room.creeps("upgrader", false).length, 1, "exactly one active RCL8 upgrader remains");
});

test("3. RCL8 没有 upgrader：满足条件时仍正常补 1 只（15W 体型）", () => {
    const room = makeRoom(8, [], 5000);
    SU.spawnUpgrader(room);
    assert.equal(spawns.length, 1, "spawns one upgrader when count is zero");
    assert.equal(spawns[0].role, "upgrader");
    assert.equal(spawns[0].body.filter((p) => p === "work").length, 15, "15W RCL8 body");
    assert.equal(spawns[0].body.length, 25, "25-part RCL8 body");
});

test("4. RCL<8 多 upgrader 逻辑保持：5 只降级到 4 只上限且不补员", () => {
    const list = [1, 2, 3, 4, 5].map((i) => makeCreep("E58S26", "upg_low" + i, 300 + i * 100));
    const room = makeRoom(7, list, 5000);
    SU.spawnUpgrader(room);
    assert.equal(spawns.length, 0, "no spawn above low-RCL cap");
    assert.equal(room.creeps("upgrader", false).length, 4, "low-RCL capped at 4 upgraders");
    assert.equal(list.filter((c) => c.memory.role === "worker").length, 1, "excess low-RCL upgrader demoted");
});

s.StationHive.trySpawn = origTrySpawn;
console.log("test-upgrader-rcl8-cap ok");
