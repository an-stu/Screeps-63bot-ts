// Outer road pathfinding and cached road reuse must avoid high-level invader core rooms (level > 2,
// including still-deploying cores like E56S26) so new/recomputed outer roads do not cross them.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Memory.rooms = s.Memory.rooms || {};
s.Game.time = 400000;

s.Memory.rooms.E56S26 = { invaderCore: { level: 5, lastSeen: s.Game.time, deployAt: s.Game.time + 800 } };
s.Memory.rooms.E60S10 = { invaderCore: { level: 2, lastSeen: s.Game.time, deployAt: s.Game.time } };
s.Memory.rooms.E61S10 = { invaderCore: { level: 3, grown: true, lastSeen: s.Game.time - 50000, decayAt: s.Game.time - 10 } }; // already decayed

const ST = s.StationSources;
assert.equal(typeof ST.outerRoadAvoidsRoom, "function", "outerRoadAvoidsRoom exported");
assert.equal(typeof ST.outerRoadCachedHitsAvoid, "function", "outerRoadCachedHitsAvoid exported");
assert.equal(typeof s.StrategyOuterHarvest.outerRouteAvoidRooms, "function", "outerRouteAvoidRooms exported");

const avoidList = s.StrategyOuterHarvest.outerRouteAvoidRooms();
assert.ok(avoidList.includes("E56S26"), "level 5 core room included in route avoid list even before fully grown");
assert.ok(!avoidList.includes("E60S10"), "level 2 core room not in high core route avoid list");
assert.ok(!avoidList.includes("E61S10"), "already decayed core room not in route avoid list");

assert.equal(ST.outerRoadAvoidsRoom("E56S26", "E58S26", "E56S25"), true, "PathFinder avoid check true for E56S26");
assert.equal(ST.outerRoadAvoidsRoom("E58S26", "E58S26", "E56S25"), false, "home endpoint room never blocked");
assert.equal(ST.outerRoadAvoidsRoom("E56S25", "E58S26", "E56S25"), false, "mine endpoint room never blocked");

// Build valid roadPathStr via serializer
const mkPath = (rooms) => rooms.map(([rn, x, y]) => ({ roomName: rn, x, y }));
const safeStr = ST.serializeOuterRoadPath(mkPath([["E56S25", 5, 5], ["E57S25", 20, 20], ["E58S26", 25, 24]]));
const crossStr = ST.serializeOuterRoadPath(mkPath([["E56S25", 5, 5], ["E56S26", 20, 20], ["E58S26", 25, 24]]));

assert.equal(ST.outerRoadCachedHitsAvoid(crossStr, "E58S26", "E56S25"), true, "cached path crossing E56S26 flagged");
assert.equal(ST.outerRoadCachedHitsAvoid(safeStr, "E58S26", "E56S25"), false, "cached path avoiding E56S26 clean");

// ensureOuterRoadPath invalidates cross-core cached path and searches with avoidance roomCallback
const data = {
    id: "src_1", roomName: "E56S25", x: 5, y: 5, container: "cont_1",
    roadPathStr: crossStr, roadPathTick: s.Game.time,
};
s.Game.getObjectById = (id) => id === "cont_1" ? { id: "cont_1", pos: { x: 5, y: 5, roomName: "E56S25" } } : null;
const spawnRoom = { name: "E58S26", storage: { pos: { x: 25, y: 25, roomName: "E58S26" } } };

const origWalkable = ST.outerRoadWalkable;
const origTrim = ST.trimOuterRoadSourceApproach;
const origSave = ST.saveOuterRoadPath;
const origGet = ST.getOuterRoadPath;
ST.outerRoadWalkable = () => true;
ST.trimOuterRoadSourceApproach = (p) => ({ path: p, containerPos: null });
const withLast = (a) => { a.last = function () { return this[this.length - 1]; }; return a; };
ST.getOuterRoadPath = (d) => withLast(d.roadPathStr === crossStr
    ? [{ x: 5, y: 5, roomName: "E56S25" }, { x: 20, y: 20, roomName: "E56S26" }, { x: 25, y: 24, roomName: "E58S26" }]
    : [{ x: 5, y: 5, roomName: "E56S25" }, { x: 20, y: 20, roomName: "E57S25" }, { x: 25, y: 24, roomName: "E58S26" }]);
let searchCalls = 0, sawAvoidFalse = false;
const origSearch = s.PathFinder.search;
s.PathFinder.search = (from, goal, opts) => {
    searchCalls++;
    if (opts.roomCallback) {
        if (opts.roomCallback("E56S26") === false) sawAvoidFalse = true;
    }
    return { incomplete: false, path: withLast([
        { x: 5, y: 5, roomName: "E56S25" }, { x: 20, y: 20, roomName: "E57S25" }, { x: 25, y: 24, roomName: "E58S26" }, { x: 25, y: 25, roomName: "E58S26" },
    ]) };
};
// serializeOuterRoadPath used by saveOuterRoadPath -> real pro.serializeOuterRoadPath; stub save to capture room list directly
const savedStrs = [];
ST.saveOuterRoadPath = (d, path) => { const st = ST.serializeOuterRoadPath(path); savedStrs.push(st); d.roadPathStr = st; return path; };

const ret = ST.ensureOuterRoadPath(data, spawnRoom);
assert.ok(ret && ret.length >= 2, "ensureOuterRoadPath returned recomputed detour path");
assert.ok(searchCalls >= 1, "cross-core cached road invalidated and PathFinder.search invoked");
assert.ok(sawAvoidFalse, "PathFinder roomCallback returns false for E56S26");
assert.ok(savedStrs.length >= 1, "new avoiding road path saved");
assert.equal(data.roadPathStr.indexOf(";") >= 0 && data.roadPathStr.slice(0, data.roadPathStr.indexOf(";")).split(",").includes("E56S26"), false, "saved road route avoids E56S26");

// Second run with clean cached path should reuse cache without re-searching
data.roadPathStr = safeStr; data.roadPathTick = s.Game.time;
const beforeCalls = searchCalls;
ST.ensureOuterRoadPath(data, spawnRoom);
assert.equal(searchCalls, beforeCalls, "clean cached road reused without PathFinder re-search");

ST.outerRoadWalkable = origWalkable; ST.trimOuterRoadSourceApproach = origTrim; ST.saveOuterRoadPath = origSave; ST.getOuterRoadPath = origGet;
s.PathFinder.search = origSearch;

console.log("test-outer-core-road-avoid ok");
