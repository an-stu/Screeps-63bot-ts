// BetterMove Memory-driven avoidRooms & roaming scout recheck regression tests.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const mock = require("./mock-sandbox.cjs");

function loadWithMemory(avoidRooms, shardName = "shard3") {
    const env = mock.createSandbox({ otherShard: shardName === "shard2", extraConstants: mock.loadOfficialConstants() });
    env.sandbox.Game.shard = { name: shardName, ptr: false };
    env.sandbox.Game.map.getRoomLinearDistance = (a, b) => {
        const parse = r => {
            const m = /^([WE])(\d+)([NS])(\d+)$/.exec(r);
            return [m[1] === "E" ? +m[2] : -m[2] - 1, m[3] === "N" ? +m[4] : -m[4] - 1];
        };
        const [x1, y1] = parse(a);
        const [x2, y2] = parse(b);
        return Math.max(Math.abs(x1 - x2), Math.abs(y1 - y2));
    };
    if (avoidRooms !== undefined) env.sandbox.Memory.betterMoveAvoidRooms = avoidRooms;
    const code = fs.readFileSync(path.join(__dirname, "..", "dist", "main.js"), "utf8");
    vm.runInContext(code, env.context, { filename: "dist/main.js" });
    return env.sandbox;
}

// 1. Existing Memory.betterMoveAvoidRooms is respected without re-adding removed hardcoded rooms like W32N52.
{
    const s = loadWithMemory(["W31N59"]);
    const map = s.BetterMove.getAvoidRoomsMap();
    assert.equal(map.W31N59, 1);
    assert.equal(map.W32N52, undefined, "removed room must not come back from hardcoded list");
    assert.equal(map.W33N51, undefined, "hardcoded list must not override existing Memory.betterMoveAvoidRooms");
}

// 2. When Memory.betterMoveAvoidRooms is uninitialized, it seeds defaults into Memory.
{
    const s = loadWithMemory(undefined);
    assert.ok(Array.isArray(s.Memory.betterMoveAvoidRooms));
    assert.ok(s.Memory.betterMoveAvoidRooms.includes("W31N59"));
    assert.ok(!s.Memory.betterMoveAvoidRooms.includes("W32N52"));
}

// 3. inspectAvoidRoom keeps room when occupied with active tower, clears otherwise.
{
    const s = loadWithMemory(["W31N59", "W33N51"]);
    s.Game.time = 60000;
    const hostileRoom = {
        name: "W31N59",
        controller: { my: false, owner: { username: "Daozen" } },
        find: type => type === s.FIND_HOSTILE_STRUCTURES ? [{ structureType: s.STRUCTURE_TOWER, isActive: () => true }] : [],
    };
    s.BetterMove.inspectAvoidRoom(hostileRoom);
    assert.equal(s.BetterMove.getAvoidRoomsMap().W31N59, 1, "active hostile tower keeps room avoided");
    assert.equal(s.Memory.betterMoveAvoidMeta.W31N59.status, "hostile_tower");
    assert.equal(s.Memory.betterMoveAvoidMeta.W31N59.activeTowers, 1);

    const emptyRoom = {
        name: "W33N51",
        controller: { my: false, owner: undefined },
        find: () => [],
    };
    s.BetterMove.inspectAvoidRoom(emptyRoom);
    assert.equal(s.BetterMove.getAvoidRoomsMap().W33N51, undefined, "cleared room must be removed from avoidRooms");
    assert.ok(!s.Memory.betterMoveAvoidRooms.includes("W33N51"));
    assert.equal(s.Memory.betterMoveAvoidMeta.W33N51.status, "cleared");
}

// 4. Roaming scout: 50000t interval, shard3 bucket>=6000 gate, max 1 active scout, bundles multiple nearby overdue rooms.
{
    const s = loadWithMemory(["W31N59", "W31N58", "W33N51"], "shard3");
    s.Game.time = 55000;
    s.Game.rooms = {};
    s.Game.creeps = {};
    s.Game.structures = {};
    s.Memory.betterMoveAvoidMeta = {
        W31N59: { lastCheck: 4000 }, // overdue (51000 >= 50000)
        W31N58: { lastCheck: 4000 }, // overdue (51000 >= 50000)
        W33N51: { lastCheck: 20000 }, // NOT overdue (35000 < 50000)
    };
    const spawned = [];
    s.StationHive = {
        getClosestSpawnRoom: () => ({ name: "W31N55" }),
        trySpawn(room, home, body, role, tasks, mem) {
            spawned.push({ room: room.name, body: [...body], role, tasks: JSON.parse(JSON.stringify(tasks)), mem: JSON.parse(JSON.stringify(mem)) });
            return "scout_roam";
        },
    };
    // Low bucket on shard3 blocks scout dispatch.
    s.Game.cpu.bucket = 3000;
    s.BetterMove.recheckAvoidRooms();
    assert.equal(spawned.length, 0, "shard3 bucket<6000 must not dispatch avoidCheckScout");

    // High bucket dispatches ONE roaming scout carrying both overdue rooms.
    s.Game.cpu.bucket = 7000;
    s.BetterMove.recheckAvoidRooms();
    assert.equal(spawned.length, 1);
    assert.deepEqual(spawned[0].mem.avoidCheckTargets, ["W31N58", "W31N59"]);
    assert.equal(spawned[0].mem.avoidCheckTarget, "W31N58");

    // While scout is alive, never spawn a second one.
    s.Game.creeps = { scout_roam: { memory: { avoidCheckTargets: ["W31N58", "W31N59"], avoidCheckTarget: "W31N58" } } };
    s.BetterMove.recheckAvoidRooms();
    assert.equal(spawned.length, 1, "must keep at most 1 active avoidCheckScout");

    // Scout visits first room, clears it, and rotates to second room before suiciding.
    let suicided = false;
    const sc = Object.assign(Object.create(s.Creep.prototype), {
        memory: { avoidCheckTargets: ["W31N58", "W31N59"], avoidCheckTarget: "W31N58" },
        room: { name: "W31N58", controller: { my: false, owner: undefined }, find: () => [] },
        lastTask: () => ({ taskName: "avoidCheckScout", roomName: "W31N58" }),
        moveTo: () => s.OK,
        suicide: () => { suicided = true; },
    });
    sc.avoidCheckScout();
    assert.equal(suicided, false, "roaming scout must continue to next target room");
    assert.equal(sc.memory.avoidCheckTarget, "W31N59");
    assert.ok(!s.Memory.betterMoveAvoidRooms.includes("W31N58"));

    sc.room = { name: "W31N59", controller: { my: false, owner: undefined }, find: () => [] };
    sc.avoidCheckScout();
    assert.equal(suicided, true, "roaming scout suicides after finishing all targets");
    assert.ok(!s.Memory.betterMoveAvoidRooms.includes("W31N59"));
}

console.log("PASS avoidRooms Memory-driven config, 50000t interval, shard3 bucket gate, and roaming scout");
