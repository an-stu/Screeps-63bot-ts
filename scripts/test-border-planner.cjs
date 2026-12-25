// Border planner dual-mode comparison & web-build flag regression test.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ extraConstants: mock.loadOfficialConstants() });
s.COLOR_ORANGE = 7;
s.COLOR_YELLOW = 6;
const planner = s.ManagerPlanner;
const autoPlanner = s.ManagerAutoPlanner;
const defense = s.StationDefense;

// 1. Verify getBlockPutAbleCnt respects strictInnerBorder=true vs false.
const walkable = new s.RoomArray();
const visited = new s.RoomArray();
const queMin = new s.PriorityQueue(true);
const uf = new s.UnionFind(2500);
walkable.init();
visited.init();
uf.init();
for (let x = 0; x < 50; x++) {
    for (let y = 0; y < 50; y++) {
        const isBorderWall = (x === 0 || x === 49 || y === 0 || y === 49) && !(x === 0 && y === 20);
        walkable.set(x, y, isBorderWall ? 0 : 1);
    }
}
const root = 10 * 50 + 10;
for (let x = 1; x <= 48; x++) {
    for (let y = 1; y <= 48; y++) {
        uf.union(root, x * 50 + y);
    }
}
const tarRoot = uf.find(root);
const [, safeAll] = planner.getBlockPutAbleCnt(walkable, visited, queMin, uf, tarRoot, {}, {}, true);
assert.ok(safeAll.length > 0, "expected non-empty safe manor");
assert.equal(safeAll.filter(p => p.x <= 1 || p.x >= 48 || p.y <= 1 || p.y >= 48).length, 0,
    "strictInnerBorder=true must exclude x<=1/x>=48/y<=1/y>=48 even next to wall borders");

visited.init();
queMin.clear();
const [, looseAll] = planner.getBlockPutAbleCnt(walkable, visited, queMin, uf, tarRoot, {}, {}, false);
assert.ok(looseAll.filter(p => p.x === 1 || p.x === 48 || p.y === 1 || p.y === 48).length > 0,
    "strictInnerBorder=false must allow x=1/48,y=1/48 next to natural walls");

// 2. Verify computeManor dual-mode selection rules.
const origWithMode = planner.computeManorWithMode;
function makePlan(ramCount, borderTiles = []) {
    return {
        roomName: "E51S9",
        structMap: {
            spawn: [[10, 10]],
            rampart: Array.from({ length: ramCount }, (_, i) => borderTiles[i] || [5 + (i % 10), 5 + Math.floor(i / 10)]),
            wall: [],
            extension: [],
        },
    };
}

// 2a. diff === 5 -> keep safe
planner.computeManorWithMode = (_rn, _pts, _blk, strict) => strict ? makePlan(25) : makePlan(20, [[1, 22], [1, 33]]);
let chosen = planner.computeManor("E51S9", []);
assert.equal(chosen.borderPlanMode, "safe");
assert.equal(chosen.manualBorderSites.length, 0);

// 2b. diff === 6 (> 5) -> choose loose and collect manualBorderSites
planner.computeManorWithMode = (_rn, _pts, _blk, strict) => strict ? makePlan(26) : makePlan(20, [[1, 22], [1, 33]]);
chosen = planner.computeManor("E51S9", []);
assert.equal(chosen.borderPlanMode, "loose");
assert.equal(chosen.borderPlanReason, "rampart_diff");
assert.equal(chosen.borderRamDiff, 6);
assert.deepEqual(JSON.parse(JSON.stringify(chosen.manualBorderSites)), [
    { x: 1, y: 22, structureType: "rampart" },
    { x: 1, y: 33, structureType: "rampart" },
]);

// 2c. safe fails -> choose loose
planner.computeManorWithMode = (_rn, _pts, _blk, strict) => strict ? undefined : makePlan(18, [[1, 33]]);
chosen = planner.computeManor("E51S9", []);
assert.equal(chosen.borderPlanMode, "loose");
assert.equal(chosen.borderPlanReason, "safe_failed");
assert.deepEqual(JSON.parse(JSON.stringify(chosen.manualBorderSites)), [
    { x: 1, y: 33, structureType: "rampart" },
]);

planner.computeManorWithMode = origWithMode;

// 3. Flag placement & auto-cleanup helpers
s.Game.flags = {};
const createdFlags = [];
const removedFlags = [];
s.RoomPosition.prototype.createFlag = function (name, color, secondaryColor) {
    createdFlags.push({ name, x: this.x, y: this.y, roomName: this.roomName, color, secondaryColor });
    s.Game.flags[name] = {
        name,
        pos: this,
        remove() {
            removedFlags.push(name);
            delete s.Game.flags[name];
        },
    };
    return name;
};

autoPlanner.reportManualBorderSites("E51S9", {
    borderPlanReason: "rampart_diff",
    borderRamDiff: 8,
    manualBorderSites: [{ x: 1, y: 22, structureType: "rampart" }, { x: 1, y: 33, structureType: "rampart" }],
});
assert.equal(createdFlags.length, 2);
assert.equal(createdFlags[0].name, "WB_E51S9_rampart_1_22");
assert.equal(createdFlags[0].color, s.COLOR_ORANGE);
assert.equal(createdFlags[0].secondaryColor, s.COLOR_YELLOW);

// Calling again does not duplicate existing flags
autoPlanner.reportManualBorderSites("E51S9", {
    borderPlanReason: "rampart_diff",
    borderRamDiff: 8,
    manualBorderSites: [{ x: 1, y: 22, structureType: "rampart" }],
});
assert.equal(createdFlags.length, 2);

// 4. StationDefense records ERR_INVALID_TARGET, creates web-build flag once, and removes it once site/structure exists.
s.Game.flags = {};
createdFlags.length = 0;
removedFlags.length = 0;
s.Game.time = 5000;
s.Game.constructionSites = { a: {}, b: {} };
const attempts = [];
const sitesByPos = {};
const withHead = arr => {
    arr.head = () => arr[0];
    arr.filter = function (fn) { return withHead(Array.prototype.filter.call(this, fn)); };
    return arr;
};
s.RoomPosition.prototype.lookFor = function (type) {
    if (type === s.LOOK_CONSTRUCTION_SITES) return withHead((sitesByPos[this.x + "," + this.y] || []).slice());
    return withHead([]);
};
s.RoomPosition.prototype.isTerrainWall = function () { return true; };
s.RoomPosition.prototype.nearPos = function () { return []; };
s.RoomPosition.prototype.createConstructionSite = function (structType) {
    attempts.push([this.x, this.y, structType]);
    if (this.x === 1 && this.y === 33) return s.ERR_INVALID_TARGET;
    if (this.x === 2 && this.y === 33) return s.OK;
    return s.ERR_FULL;
};

const room = {
    name: "E51S9",
    my: true,
    level: 7,
    storage: { my: true },
    memory: {
        structMap: {
            rampart: s.Utils.encodePosArray([{ x: 1, y: 33 }, { x: 2, y: 33 }]),
        },
        autoBuild: {},
    },
    controller: { pos: new s.RoomPosition(10, 10, "E51S9") },
    find: () => [],
    getStructures: () => [],
};

defense.update(room);
assert.deepEqual(attempts, [[1, 33, "rampart"], [2, 33, "rampart"]], "must continue past failed (1,33)");
assert.deepEqual(JSON.parse(JSON.stringify(room.memory.autoBuild.rampartFailure)), {
    tick: 5000,
    code: s.ERR_INVALID_TARGET,
    structType: "rampart",
    x: 1,
    y: 33,
    globalSites: 2,
});
assert.ok(s.Game.flags["WB_E51S9_rampart_1_33"], "must place web-build flag for blocked border rampart");

// Once user places rampart construction site at (1, 33), flag is auto-removed.
sitesByPos["1,33"] = [{ structureType: "rampart" }];
defense.update(room);
assert.equal(s.Game.flags["WB_E51S9_rampart_1_33"], undefined, "must remove flag once site exists");
delete sitesByPos["1,33"];

// Re-place flag, then verify ERR_FULL does not overwrite ERR_INVALID_TARGET.
defense.update(room);
assert.ok(s.Game.flags["WB_E51S9_rampart_1_33"]);
s.RoomPosition.prototype.createConstructionSite = function () { return s.ERR_FULL; };
room.memory.structMap.rampart = s.Utils.encodePosArray([{ x: 2, y: 33 }]);
defense.update(room);
assert.equal(room.memory.autoBuild.rampartFailure.code, s.ERR_INVALID_TARGET);
assert.equal(room.memory.autoBuild.rampartFailure.x, 1);

// OK on previously failed tile clears rampartFailure and removes flag.
room.memory.structMap.rampart = s.Utils.encodePosArray([{ x: 1, y: 33 }]);
s.RoomPosition.prototype.createConstructionSite = function () { return s.OK; };
defense.update(room);
assert.equal(room.memory.autoBuild.rampartFailure, undefined);
assert.equal(s.Game.flags["WB_E51S9_rampart_1_33"], undefined);

// Force plating on a tile that already has a rampart construction site must not record failure.
room.memory.structMap.rampart = "";
const platedPos = new s.RoomPosition(7, 23, "E51S9");
sitesByPos["7,23"] = [{ structureType: "rampart" }];
room.getStructures = () => [{ pos: platedPos, structureType: "spawn" }];
s.RoomPosition.prototype.createConstructionSite = function () { return s.ERR_INVALID_TARGET; };
defense.update(room);
assert.equal(room.memory.autoBuild.rampartFailure, undefined);

// 5. ManagerAutoPlanner.tryCreateCons places & cleans up border flag for extension ERR_INVALID_TARGET.
s.Game.flags = {};
s.RoomPosition.prototype.createConstructionSite = function () { return s.ERR_INVALID_TARGET; };
s.Game.rooms = {
    E51S9: {
        name: "E51S9",
        constructionSite: [],
        memory: {},
    },
};
const extPos = new s.RoomPosition(1, 27, "E51S9");
autoPlanner.tryCreateCons(extPos, s.STRUCTURE_EXTENSION);
assert.ok(s.Game.flags["WB_E51S9_extension_1_27"], "must place flag for blocked border extension");
sitesByPos["1,27"] = [{ structureType: s.STRUCTURE_EXTENSION }];
autoPlanner.tryCreateCons(extPos, s.STRUCTURE_EXTENSION);
assert.equal(s.Game.flags["WB_E51S9_extension_1_27"], undefined, "must remove extension flag once site exists");

console.log("PASS border planner dual-mode comparison, web-build flags, and rampart diagnostics");
