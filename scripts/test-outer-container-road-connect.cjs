// Regression for shard2/E49S28: a source route starting on a sibling source's container tile
// must be locally detoured so the own container connects to the road network.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");
const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });

const ST = s.StationSources;
const stName = ST.stationName || "stationSources";
s.Game.time = 900000;
s.Memory.rooms = s.Memory.rooms || {};
s.Memory.rooms.E49S28 = {
    [stName]: {
        srcB: { id: "srcB", roomName: "E49S28", x: 14, y: 23, containerPos: { x: 14, y: 24 } },
        srcA: { id: "srcA", roomName: "E49S28", x: 14, y: 22, containerPos: { x: 13, y: 23 } },
    },
};
const roadMap = { "15:25": 1 };
const room = {
    name: "E49S28",
    memory: s.Memory.rooms.E49S28,
    source: [{ pos: { x: 14, y: 22 } }, { pos: { x: 14, y: 23 } }],
    lookForAt(type, x, y) {
        if ((type === s.LOOK_STRUCTURES || type === "structure") && roadMap[x + ":" + y]) return [{ structureType: "road" }];
        return [];
    },
};
s.Game.rooms = { E49S28: room };
s.Game.map.getRoomTerrain = () => ({ get: () => 0 });

const data = { id: "srcA", roomName: "E49S28", x: 14, y: 22, containerPos: { x: 13, y: 23 } };
const path = [
    { x: 14, y: 24, roomName: "E49S28" },
    { x: 15, y: 25, roomName: "E49S28" },
    { x: 16, y: 26, roomName: "E49S28" },
];
const repaired = ST.spliceOuterRoadWorkTiles(path, "E49S28:14:24", data);
assert.ok(repaired, "start crossing on foreign container must be locally detoured");
assert.equal(repaired.crossingSig, "", "crossing signature cleared after detour");
const pts = repaired.path;
assert.ok(!pts.some((p) => p.x === 14 && p.y === 24), "route no longer crosses sibling container (14,24)");
assert.ok(pts.some((p) => p.x === 15 && p.y === 25), "existing corridor anchor (15,25) preserved");
assert.ok(Math.max(Math.abs(pts[0].x - 13), Math.abs(pts[0].y - 23)) === 1,
    "new route first point is adjacent to own container (13,23), got " + pts[0].x + "," + pts[0].y);

// Container placement must not pick a tile already used as a sibling route point.
ST.outerHomeRoom = () => "E58S26";
const siblingPath = [
    { x: 14, y: 24, roomName: "E49S28" },
    { x: 15, y: 25, roomName: "E49S28" },
];
s.Memory.rooms.E49S28[stName].srcA.roadPathStr = ST.serializeOuterRoadPath(siblingPath);
const chosen = ST.preferredOuterSourceContainerPosition(room, { id: "srcB", pos: { x: 14, y: 23, roomName: "E49S28" } });
assert.ok(chosen, "container position chosen");
assert.ok(!(chosen.x === 14 && chosen.y === 24), "container selection avoids sibling route tile (14,24)");

console.log("test-outer-container-road-connect ok");
