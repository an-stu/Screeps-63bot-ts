// outerNextRoomToward must route around high-core avoid rooms and active NPC transit threat rooms
// when an alternate path exists (E57S26 -> E56S25 via E57S25 instead of crowding at E56S26 gate),
// and only fall back to bare route when no safe detour exists.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Game.time = 800000;
s.Memory.rooms = s.Memory.rooms || {};
s.Memory.rooms.E56S26 = { invaderCore: { level: 5, grown: true, lastSeen: s.Game.time, decayAt: s.Game.time + 60000 } };
s.Memory.rooms.E57S25 = {};

const ST = s.StationSources;
const avoid = s.StrategyOuterHarvest.outerRouteAvoidRooms();
assert.ok(avoid.includes("E56S26"), "E56S26 is in high-core route avoid list");

let sawInfinityForCore = false;
s.Game.map.findRoute = (from, to, opts) => {
    if (opts && typeof opts.routeCallback === "function") {
        if (opts.routeCallback("E56S26") === Infinity) sawInfinityForCore = true;
        return [{ room: "E57S25" }, { room: to }]; // safe detour via E57S25
    }
    return [{ room: "E56S26" }, { room: to }]; // bare route via E56S26
};

ST._outerHops = new Map();
const next = ST.outerNextRoomToward("E57S26", "E56S25");
assert.ok(sawInfinityForCore, "outerNextRoomToward passes routeCallback returning Infinity for high-core room E56S26");
assert.equal(next, "E57S25", "next hop toward E56S25 uses safe detour room E57S25 instead of E56S26");

// outerTransitHold for an unarmed outer carrier in E57S26 targeting E56S25 must NOT hold it at border.
const carrier = {
    my: true, room: { name: "E57S26" }, pos: { roomName: "E57S26", x: 2, y: 25, getRangeTo: () => 1 },
    memory: { roomName: "E58S26" },
    getActiveBodyparts: (t) => (t === s.ATTACK || t === s.RANGED_ATTACK ? 0 : 0),
    moveTo: () => 0,
};
const held = ST.outerTransitHold(carrier, "E56S25");
assert.equal(held, false, "outerTransitHold does not hold carrier in E57S26 when E56S26 is avoided via E57S25");

// Fallback: when avoidance route is ERR_NO_PATH, outerNextRoomToward falls back to bare findRoute.
ST._outerHops = new Map();
s.Game.map.findRoute = (from, to, opts) => (opts && opts.routeCallback ? s.ERR_NO_PATH : [{ room: "E56S26" }]);
const fallbackNext = ST.outerNextRoomToward("E57S26", "E56S25");
assert.equal(fallbackNext, "E56S26", "falls back to bare route when no safe detour route exists");

console.log("test-outer-transit-detour ok");
