// 2026-12-28 shard2 E58S26 regression: while an outer mine is under NPC invader raid,
// non-combat carriers still inside the home room must not freeze on roads/core lanes.
// outerRetreatMove must park them on a safe off-road tile at the route exit (outside storage core,
// spawn hatch zones, structures/sites, and the mine's cached road lane), keep the
// chosen tile cached across ticks, and leave creeps already on a safe tile still.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Game.time = 800000;
s.Memory.rooms = s.Memory.rooms || {};
const ST = s.StationSources;
const HOME = "H1", MINE = "E55S25";
const K = (x, y) => x * 50 + y;

function makeRoom(roads = [], storageAt = [10, 10], spawnAt = [15, 15]) {
    const roadSet = new Set(roads.map(([x, y]) => K(x, y)));
    const spawns = spawnAt ? [{ pos: { x: spawnAt[0], y: spawnAt[1], roomName: HOME } }] : [];
    const room = {
        name: HOME,
        storage: { pos: { x: storageAt[0], y: storageAt[1], roomName: HOME } },
        controller: { pos: { x: 25, y: 25, roomName: HOME }, my: true, level: 8 },
        getTerrain: () => ({ get: () => 0 }),
        lookForAt: (type, x, y) => {
            if (type === s.LOOK_STRUCTURES) {
                return roadSet.has(K(x, y)) ? [{ structureType: s.STRUCTURE_ROAD }] : [];
            }
            return [];
        },
        getHostileCreeps: () => [],
        find: (type) => {
            if (type === s.FIND_MY_SPAWNS) return spawns;
            if (type === s.FIND_CREEPS) return room._creeps || [];
            return [];
        },
    };
    return room;
}

function makeCreep(name, x, y, room, mineRoom, moves) {
    const task = { taskName: "harvestEnergyOuterCarry", id: "srcOut", roomName: mineRoom, x: 10, y: 10 };
    const c = {
        name, my: true, room, pos: new s.RoomPosition(x, y, room.name), fatigue: 0,
        memory: { role: "outerHarvestEnergyCarrier", roomName: HOME, tasks: [task] },
        store: { energy: 0 },
        headTask: () => task,
        mainRoom: () => ({ name: HOME, storage: room.storage }),
        getActiveBodyparts: () => 0,
        moveTo: (target, opts) => { moves.push({ x: target.x, y: target.y, opts }); return s.OK; },
    };
    c.pos.findClosestByRange = () => null;
    return c;
}

const origState = ST.outerRetreatState, origSide = ST.outerRetreatMineSide, origEdge = ST.outerRetreatEdgeDistance;
try {
    ST.outerRetreatState = (rn) => (rn === MINE ? { npc: true, count: 3 } : null);
    ST.outerRetreatMineSide = () => null; // non-adjacent mine (E55S25/E56S25 from E58S26)
    ST.outerRetreatEdgeDistance = () => -2;

    const route = (x, y, id = "srcOut") => ({ id, roomName: MINE,
        roadPathStr: ST.serializeOuterRoadPath([{x, y, roomName: HOME}]) });
    s.Memory.rooms[MINE] = { stationSources: { srcOut: route(0, 27) } };

    // 1. Creep frozen on a core road tile relocates to a safe off-road tile.
    {
        const room = makeRoom([[11, 12], [15, 8]]); // (15,8) road must be skipped
        const creep = makeCreep("c_jam", 11, 12, room, MINE, []);
        room._creeps = [creep];
        const moves = [];
        creep.moveTo = (target, opts) => { moves.push({ x: target.x, y: target.y, opts }); return s.OK; };
        ST.outerRetreatMove(creep, false);
        assert.equal(moves.length, 1, "jammed raid-wait carrier must issue a parking move");
        const t = moves[0];
        assert.notDeepEqual([t.x, t.y], [11, 12], "must not moveTo own tile");
        assert.notDeepEqual([t.x, t.y], [15, 8], "must not park on a road tile");
        assert.ok(Math.max(Math.abs(t.x - 10), Math.abs(t.y - 10)) > 4, "must leave storage 4-tile core");
        assert.ok(Math.max(Math.abs(t.x - 15), Math.abs(t.y - 15)) > 2, "must leave spawn 2-tile hatch zone");
        assert.notDeepEqual([t.x, t.y], [10, 10], "must not park on storage");
        assert.equal(t.opts && t.opts.range, 0, "parking move uses exact tile");
        assert.equal(creep.memory.outerRaidWaitRoom, MINE, "raid wait room is recorded");
        assert.deepEqual(creep.memory.outerRetreatPark && [creep.memory.outerRetreatPark.x, creep.memory.outerRetreatPark.y],
            [t.x, t.y], "chosen parking tile is cached in memory");
    }

    // 2. Cached parking tile is reused on the next tick instead of rescanning.
    {
        const room = makeRoom([[11, 12], [15, 8]]);
        const moves = [];
        const creep = makeCreep("c_cache", 11, 12, room, MINE, moves);
        room._creeps = [creep];
        ST.outerRetreatMove(creep, false);
        assert.equal(moves.length, 1);
        const first = [moves[0].x, moves[0].y];
        s.Game.time += 1;
        ST.outerRetreatMove(creep, false);
        assert.equal(moves.length, 2, "still moving toward cached park tile next tick");
        assert.deepEqual([moves[1].x, moves[1].y], first, "parking target stays stable across ticks");
        s.Game.time -= 1;
    }

    // Existing interior parking memory must not keep a carrier near storage.
    {
        const room = makeRoom([[2, 27]]);
        const used = new Set();
        for (let i = 0; i < 14; i++) {
            const moves = [];
            const c = makeCreep("queue"+i, 15, 15, room, MINE, moves);
            c.memory.outerRetreatPark = {x: 16, y: 15, room: HOME, t: s.Game.time};
            ST.outerRetreatMove(c, false);
            const [m] = moves;
            assert.ok(m && [2,3].includes(m.x) && Math.abs(m.y-27) <= 12);
            assert.notEqual(K(m.x,m.y), K(2,27));
            used.add(K(m.x,m.y));
        }
        assert.equal(used.size, 14);
    }
    // 3. Creep already on a safe off-road tile stays put (no move intent).
    {
        const room = makeRoom([[11, 12], [15, 8]]);
        const moves = [];
        const creep = makeCreep("c_parked", 2, 27, room, MINE, moves);
        room._creeps = [creep];
        ST.outerRetreatMove(creep, false);
        assert.equal(moves.length, 0, "creep already parked safely must not move");
        assert.equal(creep.memory.outerRetreatPark, undefined, "no leftover parking target when already parked");
    }

    // 4. Cached road lane tile is avoided even when it is otherwise free.
    {
        const room = makeRoom([[11, 12]]);
        const moves = [];
        const creep = makeCreep("c_lane", 11, 12, room, MINE, moves);
        room._creeps = [creep];

        const path = [{x:0,y:27,roomName:HOME},{ x: 2, y: 27, roomName: HOME }];
        s.Memory.rooms[MINE] = { stationSources: { srcOut: { id: "srcOut", roomName: MINE, roadPathStr: ST.serializeOuterRoadPath(path) } } };
        ST.outerRetreatMove(creep, false);
        assert.equal(moves.length, 1);
        assert.notDeepEqual([moves[0].x, moves[0].y], [2, 27], "must not park on the mine's cached road lane");
        s.Memory.rooms[MINE].stationSources.srcOut = route(0, 16);
    }

    // The first carrier should clear a narrow entrance without taking the follower's slot.
    {
        const room = makeRoom([[4, 17]], [30, 30], null);
        const lead = makeCreep("lead", 3, 16, room, MINE, []);
        const tail = makeCreep("tail", 4, 17, room, MINE, []);
        tail.memory.outerRaidWaitRoom = MINE;
        tail.memory.outerRetreatPark = { x: 2, y: 15, room: HOME, t: s.Game.time };
        lead.pos.findInRange = () => [lead, tail];
        const moves = [];
        lead.pos.getDirectionTo = (x, y) => [x, y];
        lead.move = dir => { moves.push(dir); return s.OK; };
        ST.outerRetreatMove(lead, false);
        assert.deepEqual(moves, [[2, 16]]);
        assert.ok(room._outerRetreatParkClaims.has(K(2, 16)));
        tail.pos = new s.RoomPosition(2, 15, HOME);
        ST.outerRetreatMove(lead, false);
        assert.equal(moves.length, 1, "safe neighbors do not trigger mutual shuffling");
    }
    for (const [x,y,tx,ty] of [[49,21,47,21],[20,0,20,2],[21,49,21,47]]) {
        const moves = [];
        s.Memory.rooms[MINE].stationSources.srcOut = route(x, y);
        ST.outerRetreatMove(makeCreep("other", 20, 20, makeRoom(), MINE, moves), false);
        assert.deepEqual([moves[0].x,moves[0].y], [tx,ty]);
    }
    {
        const room = makeRoom();
        room.getTerrain = () => ({get: x => x <= 3 ? s.TERRAIN_MASK_WALL : 0});
        s.Memory.rooms[MINE].stationSources.srcOut = route(0, 27);
        const moves = [];
        const c = makeCreep("overflow", 20, 20, room, MINE, moves);
        ST.outerRetreatMove(c, false);
        assert.equal(moves[0].x, 4);
        c.pos = new s.RoomPosition(4, 27, HOME);
        c.pos.findClosestByRange = () => null;
        s.Game.time++;
        ST.outerRetreatMove(c, false);
        assert.equal(moves.length, 1, "overflow slot stays stable");
    }
    console.log("test-outer-retreat-park ok");
} finally {
    ST.outerRetreatState = origState;
    ST.outerRetreatMineSide = origSide;
    ST.outerRetreatEdgeDistance = origEdge;
}
