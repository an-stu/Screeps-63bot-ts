// During NPC invader retreat on mineRoom:
// 1. Carriers already outside mineRoom heading home (roadDir !== -1) pass outerCarrierReturningDuringRetreat.
// 2. harvestEnergyOuterCarryRoadBuilder does NOT divert them to outerRetreatMove; it continues toward home road waypoints.
// 3. outerRetreatMove for non-adjacent outside rooms (side == null) moves direction=+1 (toward home), never -1 toward mine,
//    and falls back to moveTo(home.storage) if cached-road movement fails.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Game.time = 800000;
s.Memory.rooms = s.Memory.rooms || {};
const ST = s.StationSources;

const origRS = ST.outerRetreatState, origRC = ST.outerRetreatCheck, origRM = ST.outerRetreatMove,
      origMoveRoad = ST.moveOuterCarrierOnRoad, origRoadMoveTo = ST.moveToOuterRoadPoint,
      origNearSite = ST.nearestOuterRoadSite, origNearRep = ST.nearestOuterRoadRepair,
      origRoadComplete = ST.outerRoadComplete, origSide = ST.outerRetreatMineSide,
      origEdge = ST.outerRetreatEdgeDistance;

try {
    // 1. outerCarrierReturningDuringRetreat under NPC retreat
    ST.outerRetreatState = (rn) => (rn === "E56S25" ? { npc: true, count: 5 } : null);
    assert.equal(ST.outerCarrierReturningDuringRetreat({ room: { name: "E57S26" } }, { mineRoom: "E56S25", roadDir: 1 }), true,
        "home-bound carrier outside mine allowed during NPC retreat");
    assert.equal(ST.outerCarrierReturningDuringRetreat({ room: { name: "E57S26" } }, { mineRoom: "E56S25", roadDir: -1 }), false,
        "outgoing carrier (roadDir=-1) not treated as returning");
    assert.equal(ST.outerCarrierReturningDuringRetreat({ room: { name: "E56S25" } }, { mineRoom: "E56S25", roadDir: 1 }), false,
        "carrier still inside mine room not treated as outside returning");

    // 2. harvestEnergyOuterCarryRoadBuilder keeps home-bound carrier moving instead of outerRetreatMove
    ST.outerRetreatCheck = (rn) => (rn === "E56S25" ? { npc: true, count: 5 } : null);
    const roadPts = [{ x: 31, y: 1, roomName: "E57S26" }, { x: 32, y: 1, roomName: "E57S26" }, { x: 49, y: 27, roomName: "E57S26" }, { x: 1, y: 27, roomName: "E58S26" }];
    const data = { id: "stRet1", roomName: "E56S25", roadPathStr: ST.serializeOuterRoadPath(roadPts) };
    s.Memory.rooms.E56S25 = { stationSources: { stRet1: data } };
    ST.outerRoadComplete = () => true;
    ST.nearestOuterRoadSite = () => undefined;
    ST.nearestOuterRoadRepair = () => undefined;
    let retreatCalled = 0, roadMoves = [];
    ST.outerRetreatMove = () => { retreatCalled++; return 0; };
    ST.moveToOuterRoadPoint = (c, t, pt) => { roadMoves.push(pt.x + "," + pt.y); return 0; };

    const task = { taskName: "harvestEnergyOuterCarryRoadBuilder", mineRoom: "E56S25", stationId: "stRet1", roomName: "E58S26", roadDir: 1, pathIndex: 0 };
    const homeStorage = { id: "homeStor", pos: { x: 25, y: 25, roomName: "E58S26" }, structureType: "storage" };
    const creep = Object.create(s.Creep.prototype);
    Object.assign(creep, {
        pos: { x: 31, y: 1, roomName: "E57S26", isBorder: () => false, isNearTo: () => false, inRangeTo: () => false, lookFor: () => { const a = []; a.head = () => undefined; a.filter = () => a; return a; }, createConstructionSite: () => 0 },
        room: { name: "E57S26" }, store: { energy: 1400 }, ticksToLive: 900,
        lastTask: () => task, headTask: () => task, lastTaskObj: () => homeStorage,
        getPartCnt: () => 2, getActiveBodyparts: () => 2,
        mainRoom: () => ({ name: "E58S26", storage: homeStorage }),
        moveTo: () => 0,
    });
    creep.harvestEnergyOuterCarryRoadBuilder();
    assert.equal(retreatCalled, 0, "home-bound loaded carrier not sent to outerRetreatMove during NPC mine retreat");
    assert.ok(roadMoves.length >= 1, "roadBuilder advanced home along road waypoints");

    // 3. outerRetreatMove !side branch uses direction=+1 and fallback moveTo(home.storage)
    ST.outerRetreatMove = origRM;
    ST.outerRetreatState = (rn) => (rn === "E56S25" ? { npc: true } : null);
    ST.outerRetreatMineSide = () => null;
    ST.outerRetreatEdgeDistance = () => -2;
    const dirs = [];
    ST.moveOuterCarrierOnRoad = (c, t, d, dir) => { dirs.push(dir); return true; };
    const rcCalls = [];
    const rtCreep = {
        pos: { x: 29, y: 1, roomName: "E57S26", findClosestByRange: () => null, getRangeTo: () => 10 }, room: { name: "E57S26", find: () => [], lookForAt: () => [] },
        store: {}, fatigue: 0, memory: { roomName: "E58S26" },
        headTask: () => ({ taskName: "harvestEnergyOuterCarry", roomName: "E56S25", id: "stRet1" }),
        mainRoom: () => ({ name: "E58S26", storage: homeStorage }),
        moveTo: (t, o) => { rcCalls.push(t); return 0; },
        getActiveBodyparts: () => 0,
    };
    ST.outerRetreatMove(rtCreep, false);
    assert.deepEqual(dirs, [1], "non-adjacent retreat move dir +1, got " + JSON.stringify(dirs) + " rcCalls " + rcCalls.length);

    dirs.length = 0; rcCalls.length = 0;
    ST.moveOuterCarrierOnRoad = (c, t, d, dir) => { dirs.push(dir); return false; };
    ST.outerRetreatMove(rtCreep, false);
    assert.deepEqual(dirs, [1], "still attempts direction +1 before fallback");
    assert.deepEqual(rcCalls, [homeStorage], "falls back to moveTo(home.storage) when cached-road move fails");

    console.log("test-outer-retreat-return ok");
} finally {
    ST.outerRetreatState = origRS; ST.outerRetreatCheck = origRC; ST.outerRetreatMove = origRM;
    ST.moveOuterCarrierOnRoad = origMoveRoad; ST.moveToOuterRoadPoint = origRoadMoveTo;
    ST.nearestOuterRoadSite = origNearSite; ST.nearestOuterRoadRepair = origNearRep;
    ST.outerRoadComplete = origRoadComplete; ST.outerRetreatMineSide = origSide;
    ST.outerRetreatEdgeDistance = origEdge;
}
