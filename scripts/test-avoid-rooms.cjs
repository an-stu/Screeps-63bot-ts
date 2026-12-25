// BetterMove Memory-driven avoidRooms & periodic scout recheck regression tests.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

function loadWithMemory(avoidRooms) {
    const env = mock.createSandbox({ otherShard: false, extraConstants: mock.loadOfficialConstants() });
    if (avoidRooms !== undefined) env.sandbox.Memory.betterMoveAvoidRooms = avoidRooms;
    const fs = require("node:fs");
    const path = require("node:path");
    const vm = require("node:vm");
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
    s.Game.time = 50000;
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

// 4. recheckAvoidRooms dispatches a single scout after interval (30000t) and records timeout if killed.
{
    const s = loadWithMemory(["W31N59", "W33N51"]);
    s.Game.time = 40000;
    s.Game.rooms = {};
    s.Game.creeps = {};
    s.Game.structures = {};
    s.Memory.betterMoveAvoidMeta = {
        W31N59: { lastCheck: 5000 }, // overdue (>30000)
        W33N51: { lastCheck: 35000 }, // not overdue
    };
    const spawned = [];
    s.StationHive = {
        getClosestSpawnRoom: () => ({ name: "W31N55" }),
        trySpawn(room, home, body, role, tasks, mem) {
            spawned.push({ room: room.name, body: [...body], role, tasks: JSON.parse(JSON.stringify(tasks)), mem: JSON.parse(JSON.stringify(mem)) });
            return "scout_1";
        },
    };
    s.BetterMove.recheckAvoidRooms();
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].mem.avoidCheckTarget, "W31N59");
    assert.equal(spawned[0].tasks[0].taskName, "avoidCheckScout");
    assert.equal(s.Memory.betterMoveAvoidMeta.W31N59.status, "scouting");

    // Scout killed before reporting -> after 1500t timeout, mark unreachable_or_killed and wait next cycle.
    s.Game.time = 41600;
    s.BetterMove.recheckAvoidRooms();
    assert.equal(s.Memory.betterMoveAvoidMeta.W31N59.status, "unreachable_or_killed");
    assert.equal(s.Memory.betterMoveAvoidMeta.W31N59.lastCheck, 41600);
    assert.equal(spawned.length, 1, "must not immediately respawn scout after timeout");
}

console.log("PASS avoidRooms Memory-driven config and periodic scout recheck");
