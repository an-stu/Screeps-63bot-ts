// Spawn hatch exit anti-block tests:
// 1. rescueWaitingSpawns clears hatch exit when all walkable neighbors blocked AND no adjacent empty tile exists
//    (uses BFS chain moves via native move bypassing push-guard; frees at least one hatch tile).
// 2. Proactive trigger at remainingTime <= 3 (before spawn actually stalls at 0).
// 3. Multiple waiting spawns in same room handled in the same pass.
// 4. betterMove generateCostMatrix sets hatch neighbor cost to 15 (walkable), normal roads still 1, obstacles 255.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

class RealCostMatrix {
    constructor() { this.cells = Object.create(null); }
    get(x, y) { return this.cells[x * 50 + y] || 0; }
    set(x, y, v) { this.cells[x * 50 + y] = v; return this; }
    clone() { const c = new RealCostMatrix(); c.cells = Object.assign(Object.create(null), this.cells); return c; }
}

// ── Part 1: hatch cost matrix penalty ──
{
    const env = mock.createSandbox({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
    const s = env.sandbox;
    s.Memory.betterMoveAvoidRooms = [];
    s.Game.time = 500000;
    s.PathFinder.CostMatrix = RealCostMatrix;
    s.Creep.prototype.move = () => 0;
    const code = require("fs").readFileSync(require("path").join(__dirname, "..", "dist", "main.js"), "utf8");
    require("vm").runInContext(code, env.context, { filename: "dist/main.js" });

    const structs = [
        { structureType: "spawn", pos: { x: 21, y: 15 } },
        { structureType: "extension", pos: { x: 22, y: 15 } },
        { structureType: "road", pos: { x: 22, y: 14 } }, // hatch neighbor (22,14)
        { structureType: "road", pos: { x: 30, y: 30 } }, // non-hatch road
    ];
    const room = {
        name: "E58S26", memory: {}, controller: { my: true },
        find: (t) => (t === s.FIND_STRUCTURES ? structs : []),
        lookForAt: () => [], getTerrain: () => ({ get: () => 0 }),
    };
    s.Game.rooms.E58S26 = room;
    let hatchCost = -1, normRoadCost = -1, extCost = -1;
    s.PathFinder.search = (from, goal, opts) => {
        const m = opts && opts.roomCallback ? opts.roomCallback("E58S26") : null;
        if (m && typeof m.get === "function") {
            hatchCost = m.get(22, 14); normRoadCost = m.get(30, 30); extCost = m.get(22, 15);
        }
        return { incomplete: false, path: [{ x: 22, y: 14, roomName: "E58S26" }, { x: 25, y: 20, roomName: "E58S26" }] };
    };
    const c = Object.create(s.Creep.prototype);
    const pos = new s.RoomPosition(20, 14, "E58S26");
    Object.assign(c, { my: true, spawning: false, name: "hc1", pos, room, body: [{ type: "move", hits: 100 }], fatigue: 0, memory: {} });
    pos.findInRange = () => [];
    c.moveTo(new s.RoomPosition(25, 20, "E58S26"), { reusePath: 10 });
    assert.equal(hatchCost, 15, "spawn hatch neighbor road cost raised to 15 (penalized)");
    assert.equal(normRoadCost, 1, "non-hatch road keeps cost 1");
    assert.equal(extCost, 255, "obstacle extension stays unwalkable 255");
}

// ── Part 2: chain rescue & proactive/multi-spawn ──
{
    const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
    s.Game.time = 600000;
    const ST = s.StationHive;
    assert.equal(typeof s.BetterMove.moveNative, "function", "BetterMove.moveNative exposed");

    function buildRoomWithBlockedSpawns(remTime) {
        // Two spawns: S1 at (21,15) (hatch (22,14) and (22,16)), S2 at (25,25) (hatch (26,24) and (24,24) etc — define custom hatch neighbors via obstacles)
        const terrainWalls = new Set();
        const obstacleTiles = new Set();
        const key = (x, y) => x * 50 + y;

        // Build S1 neighborhood like live: only (22,14) & (22,16) walkable around (21,15)
        for (const [x, y] of [[20,14],[20,15],[20,16]]) terrainWalls.add(key(x,y));
        for (const [x, y] of [[21,14],[21,16],[22,15]]) obstacleTiles.add(key(x,y));
        // Around (22,14): only (21,13) (has creep B), rest obstacles/walls except (23,15)? Make (23,15) obstacle extension so (21,13) is ONLY non-spawn neighbor of (22,14)!
        for (const [x, y] of [[23,15],[23,14],[23,13],[22,13]]) obstacleTiles.add(key(x, y));
        // Around (21,13): make (20,12) EMPTY free non-hatch target, other neighbors obstacles/walls so chain must be (22,14)->(21,13)->(20,12)
        for (const [x, y] of [[20,13],[21,12],[22,12],[22,11],[20,11],[19,12],[19,11],[19,13]]) {
            if (x <= 19) obstacleTiles.add(key(x, y)); else obstacleTiles.add(key(x, y));
        }
        // Around (22,16) blocker: fill all its neighbors with obstacles except hatch/spawn so BFS doesn't cheat through it (not needed — BFS finds chain from (22,14) first)

        // S2 at (25,25): hatch neighbors only (26,25) and (26,26) walkable; others walls/obstacles
        for (const [x, y] of [[24,24],[24,25],[24,26],[25,24],[25,26],[26,24]]) {
            if (x === 25 && (y === 24 || y === 26)) obstacleTiles.add(key(x, y));
            else if (x === 24) terrainWalls.add(key(x, y));
            else obstacleTiles.add(key(x, y));
        }

        const creeps = [];
        const mkCreep = (name, x, y, opts = {}) => {
            const c = {
                name, my: true, spawning: false, room: null,
                pos: { x, y, roomName: "E58S26" },
                memory: {}, _dirs: [],
                ...opts,
            };
            c.move = (dir) => { c._dirs.push(dir); return 0; };
            creeps.push(c);
            return c;
        };
        // Blockers on S1 hatch tiles: A at (22,14), D at (22,16); chain helper B at (21,13)
        mkCreep("cA", 22, 14);
        mkCreep("cD", 22, 16);
        mkCreep("cB", 21, 13);
        // Blockers on S2 hatch tiles (26,25) & (26,26) plus chain neighbors -> place direct free tile near them
        // Simplify S2: its neighbors (26,25) has creep E; E can step to (27,25) which is empty walkable -> ensure (27,25) walkable
        mkCreep("cE", 26, 25);
        mkCreep("cF", 26, 26);

        const structs = [];
        for (const k of obstacleTiles) structs.push({ structureType: "extension", pos: { x: Math.floor(k / 50), y: k % 50 } });
        const spawns = [
            { pos: { x: 21, y: 15 }, spawning: { remainingTime: remTime, name: "n1" } },
            { pos: { x: 25, y: 25 }, spawning: { remainingTime: remTime, name: "n2" } },
        ];
        for (const sp of spawns) { sp.structureType = "spawn"; structs.push(sp); }

        const room = {
            name: "E58S26", my: true, spawn: spawns,
            getTerrain: () => ({ get: (x, y) => terrainWalls.has(key(x, y)) ? 1 : 0 }),
            lookForAt: (type, x, y) => {
                if (type === s.LOOK_STRUCTURES) return structs.filter(o => o.pos.x === x && o.pos.y === y);
                if (type === s.LOOK_CREEPS) return creeps.filter(c => c.pos.x === x && c.pos.y === y);
                return [];
            },
        };
        for (const c of creeps) c.room = room;
        return { room, creeps };
    }

    const nativeCalls = [];
    const origMoveNative = s.BetterMove.moveNative;
    s.BetterMove.moveNative = (c, dir) => { nativeCalls.push([c.name, c.pos.x, c.pos.y, dir]); return 0; };
    try {
        const { room } = buildRoomWithBlockedSpawns(0);
        ST.rescueWaitingSpawns([room]);
        const aDirs = nativeCalls.filter(x => x[0] === "cA").map(x => x[3]);
        const bDirs = nativeCalls.filter(x => x[0] === "cB").map(x => x[3]);
        assert.ok(aDirs.length >= 1, "blocker A on hatch tile (22,14) received native move via chain");
        assert.ok(bDirs.length >= 1, "chain neighbor B on (21,13) also moved to free tile (20,12)");
        assert.equal(aDirs[0], s.TOP_LEFT, "cA moves TOP_LEFT to (21,13)");
        assert.equal(bDirs[0], s.TOP_LEFT, "cB moves TOP_LEFT to empty (20,12)");

        // Proactive trigger remainingTime = 2
        nativeCalls.length = 0;
        s.Game.time += 1;
        const r2 = buildRoomWithBlockedSpawns(2).room;
        ST.rescueWaitingSpawns([r2]);
        assert.ok(nativeCalls.some(x => x[0] === "cA"), "proactive rescue triggers at remainingTime=2 before spawn stalls");

        // Multiple blocked spawns in same room handled in one pass: S2 hatch tile (26,25) or (26,26) also gets moves
        nativeCalls.length = 0;
        s.Game.time += 1;
        ST.rescueWaitingSpawns([room]);
        const s2Moves = nativeCalls.filter(x => (x[1] === 26 && (x[2] === 25 || x[2] === 26)) || x[0] === "cE" || x[0] === "cF");
        assert.ok(nativeCalls.some(x => x[0] === "cA"), "S1 handled in multi-spawn pass");
        assert.ok(s2Moves.length > 0, "S2 spawn (25,25) also handled in same pass, got " + JSON.stringify(nativeCalls));
    } finally {
        s.BetterMove.moveNative = origMoveNative;
    }
}

console.log("test-spawn-hatch-rescue ok");
