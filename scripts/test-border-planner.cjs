// Border planner & defense rampart diagnostic regression test.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ extraConstants: mock.loadOfficialConstants() });
const planner = s.ManagerPlanner;
const defense = s.StationDefense;

// 1. Verify getBlockPutAbleCnt excludes x<=1 / x>=48 / y<=1 / y>=48 even next to natural walls.
const walkable = new s.RoomArray();
const visited = new s.RoomArray();
const queMin = new s.PriorityQueue(true);
const uf = new s.UnionFind(2500);
walkable.init();
visited.init();
uf.init();
for (let x = 0; x < 50; x++) {
    for (let y = 0; y < 50; y++) {
        // Make x=0/49 and y=0/49 natural walls except one exit at (0, 20)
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
const putAbleCacheMap = {};
const allCacheMap = {};
const [innerList, allList] = planner.getBlockPutAbleCnt(
    walkable, visited, queMin, uf, tarRoot, putAbleCacheMap, allCacheMap
);
assert.ok(allList.length > 0, "expected non-empty manor");
assert.ok(innerList.length > 0, "expected non-empty inner manor");
const borderHitAll = allList.filter(p => p.x <= 1 || p.x >= 48 || p.y <= 1 || p.y >= 48);
const borderHitInner = innerList.filter(p => p.x <= 1 || p.x >= 48 || p.y <= 1 || p.y >= 48);
assert.equal(borderHitAll.length, 0, "allCacheMap must exclude x<=1/x>=48/y<=1/y>=48 even next to wall borders");
assert.equal(borderHitInner.length, 0, "innerPutAbleList must exclude x<=1/x>=48/y<=1/y>=48 even next to wall borders");

// 2. Verify StationDefense records ERR_INVALID_TARGET on border rampart without blocking next tile,
//    ignores benign already-queued site errors during force plating, and clears failure on OK.
s.Game.time = 5000;
s.Game.constructionSites = { a: {}, b: {} };
const attempts = [];
const sitesByPos = {};
s.RoomPosition.prototype.lookFor = function (type) {
    if (type === s.LOOK_CONSTRUCTION_SITES) return sitesByPos[this.x + "," + this.y] || [];
    return [];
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

// ERR_FULL must not overwrite an active ERR_INVALID_TARGET diagnostic.
attempts.length = 0;
s.RoomPosition.prototype.createConstructionSite = function (structType) {
    attempts.push([this.x, this.y, structType]);
    return s.ERR_FULL;
};
room.memory.structMap.rampart = s.Utils.encodePosArray([{ x: 2, y: 33 }]);
defense.update(room);
assert.equal(room.memory.autoBuild.rampartFailure.code, s.ERR_INVALID_TARGET);
assert.equal(room.memory.autoBuild.rampartFailure.x, 1);

// OK on the previously failed tile clears rampartFailure.
room.memory.structMap.rampart = s.Utils.encodePosArray([{ x: 1, y: 33 }]);
s.RoomPosition.prototype.createConstructionSite = function () { return s.OK; };
defense.update(room);
assert.equal(room.memory.autoBuild.rampartFailure, undefined);

// Force plating on a tile that already has a rampart construction site must not record failure.
room.memory.structMap.rampart = "";
const platedPos = new s.RoomPosition(7, 23, "E51S9");
sitesByPos["7,23"] = [{ structureType: "rampart" }];
room.getStructures = () => [{ pos: platedPos, structureType: "spawn" }];
s.RoomPosition.prototype.createConstructionSite = function () { return s.ERR_INVALID_TARGET; };
defense.update(room);
assert.equal(room.memory.autoBuild.rampartFailure, undefined);

console.log("PASS border planner exclusion and rampart failure diagnostics");
