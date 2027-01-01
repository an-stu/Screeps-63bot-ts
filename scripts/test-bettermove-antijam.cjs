// Anti-gridlock regression tests for betterMove (E58S26 spawn/core jam):
// 1. trySwap pushes a blocking creep AND its later moveTo()/move() cannot overwrite that pushed move intent.
// 2. Unpushable blockers (fatigued / no MOVE parts / dontPullMe) return non-OK so betterMoveTo takes temporal bypass.
// 3. Stuck lastPos counter is not capped at 6: sets dontPullMe after >=7 stationary moveTo calls and resets on movement.
// 4. Visible neighbor rooms missing from costMatrixCache get real obstacle cost matrices (link 255, road 1), not emptyCostMatrix.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const mock = require("./mock-sandbox.cjs");

class RealCostMatrix {
    constructor() { this.cells = Object.create(null); }
    get(x, y) { return this.cells[x * 50 + y] || 0; }
    set(x, y, v) { this.cells[x * 50 + y] = v; return this; }
    clone() { const c = new RealCostMatrix(); c.cells = Object.assign(Object.create(null), this.cells); return c; }
}

function createBetterMoveWorld() {
    const env = mock.createSandbox({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
    const s = env.sandbox;
    s.Memory.betterMoveAvoidRooms = [];
    s.Memory.rooms = {};
    s.Game.time = 500000;
    s.Game.shard = { name: "shard2" };
    s.PathFinder.CostMatrix = RealCostMatrix;

    // originMove captured by betterMove = this recorder (never touches real engine).
    const rawMoves = [];
    s.Creep.prototype.move = function (dir) { rawMoves.push([this.name, dir]); return 0; };
    s.Creep.prototype.moveTo = s.Creep.prototype.moveTo || function () { return 0; };

    const structuresByRoom = {};
    const roomFor = (name, extraStructs = []) => {
        const list = extraStructs;
        const r = {
            name, memory: {}, controller: { my: true }, storage: null,
            find: (t) => (t === s.FIND_STRUCTURES ? list : []),
            lookForAt: (t, x, y) => {
                const px = (x && typeof x === 'object') ? x.x : x;
                const py = (x && typeof x === 'object') ? x.y : y;
                if (t === s.LOOK_STRUCTURES) return list.filter(o => o.pos.x === px && o.pos.y === py);
                if (t === s.LOOK_CREEPS) return Object.values(s.Game.creeps).filter(c => c.room === r && c.pos.x === px && c.pos.y === py);
                return [];
            },
            getTerrain: () => ({ get: () => 0 }),
        };
        return r;
    };
    const roomA = roomFor("E58S26", [
        { structureType: "link", pos: { x: 23, y: 16, roomName: "E58S26" } },
        { structureType: "factory", pos: { x: 24, y: 17, roomName: "E58S26" } },
    ]);
    s.Game.rooms.E58S26 = roomA;
    s.Game.map.findRoute = (from, to) => [{ room: "E57S26" }, { room: to }];
    s.Game.map.getRoomTerrain = () => ({ get: () => 0 });

    const code = fs.readFileSync(path.join(__dirname, "..", "dist", "main.js"), "utf8");
    vm.runInContext(code, env.context, { filename: "dist/main.js" });
    // Expose roomA structures list for extra placement in specific tests via closure list
    return { s, rawMoves, roomA, roomFor };
}

function makeCreep(s, name, x, y, room, body) {
    const c = Object.create(s.Creep.prototype);
    const pos = new s.RoomPosition(x, y, room.name);
    Object.assign(c, {
        id: name + "_id", name, my: true, spawning: false, fatigue: 0,
        pos, room, body: body || [{ type: "move", hits: 100 }, { type: "carry", hits: 100 }],
        memory: { roomName: room.name, tasks: [] },
        say: () => 0, getActiveBodyparts: (p) => (p === s.MOVE ? c.body.filter(b => b.type === "move" && b.hits > 0).length : 0),
        store: { getUsedCapacity: () => 0, getFreeCapacity: () => 100, energy: 0 },
        pull: undefined,
    });
    pos.findInRange = (type, range, opts) => {
        const all = Object.values(s.Game.creeps).filter(o => o !== c && (!opts || !opts.filter || opts.filter(o)) && o.room === room
            && Math.max(Math.abs(o.pos.x - pos.x), Math.abs(o.pos.y - pos.y)) <= range);
        return type === s.FIND_POWER_CREEPS ? [] : all;
    };
    s.Game.creeps[name] = c;
    return c;
}

// ── 1: pushed move intent survives later moveTo() and move() in same tick ──
{
    const { s, rawMoves } = createBetterMoveWorld();
    s.PathFinder.search = (from, goal) => ({
        incomplete: false,
        path: [{ x: 23, y: 17, roomName: "E58S26" }, { x: 22, y: 17, roomName: "E58S26" }],
    });

    const A = makeCreep(s, "shard2_A1", 24, 16, s.Game.rooms.E58S26);
    const B = makeCreep(s, "shard2_B1", 23, 17, s.Game.rooms.E58S26);
    const dst = new s.RoomPosition(22, 17, "E58S26");

    const ra = A.moveTo(dst, { reusePath: 20 });
    assert.equal(ra, s.OK, "pusher moveTo returns OK");
    const movesOnB = rawMoves.filter(m => m[0] === "shard2_B1");
    const movesOnA = rawMoves.filter(m => m[0] === "shard2_A1");
    assert.equal(movesOnB.length, 1, "trySwap issued exactly one originMove push on blocker B");
    assert.equal(movesOnA.length, 1, "pusher A issued one originMove step toward next waypoint");

    // B's own task runs later in the SAME tick: must NOT overwrite its pushed move.
    const rb = B.moveTo(new s.RoomPosition(28, 30, "E58S26"), { reusePath: 20 });
    assert.equal(rb, s.OK, "pushed B moveTo returns OK");
    assert.equal(rawMoves.filter(m => m[0] === "shard2_B1").length, 1, "pushed B's later moveTo did NOT overwrite push intent");
    B.move(4);
    assert.equal(rawMoves.filter(m => m[0] === "shard2_B1").length, 1, "pushed B's later direct move() did NOT overwrite push intent");

    // Another pusher C also encountering B in the same tick does NOT change B's pushed direction.
    const C = makeCreep(s, "shard2_C1", 22, 16, s.Game.rooms.E58S26);
    C.moveTo(dst, { reusePath: 20 });
    assert.equal(rawMoves.filter(m => m[0] === "shard2_B1").length, 1, "second pusher does not re-push B in a conflicting direction");
}

// ── 2: unpushable blockers cause temporal bypass instead of blind advance ──
for (const mode of ["fatigue", "noMoveParts", "dontPullMe"]) {
    const { s, rawMoves } = createBetterMoveWorld();
    let searches = 0, bypassSearchSawBlockerCost = false;
    s.PathFinder.search = (from, goal, opts) => {
        searches++;
        if (opts && opts.roomCallback && searches > 1) {
            const m = opts.roomCallback("E58S26");
            if (m && typeof m.get === "function" && m.get(23, 17) === 255) bypassSearchSawBlockerCost = true;
        }
        return {
            incomplete: false,
            // Normal search path goes straight through blocker at (23,17); bypass path detours via (23,15).
            path: searches === 1
                ? [{ x: 23, y: 17, roomName: "E58S26" }, { x: 22, y: 17, roomName: "E58S26" }]
                : [{ x: 24, y: 15, roomName: "E58S26" }, { x: 23, y: 15, roomName: "E58S26" }, { x: 22, y: 17, roomName: "E58S26" }],
        };
    };
    const A = makeCreep(s, "shard2_U1_" + mode, 24, 16, s.Game.rooms.E58S26);
    const body = mode === "noMoveParts" ? [{ type: "carry", hits: 100 }] : [{ type: "move", hits: 100 }];
    const B = makeCreep(s, "shard2_UB_" + mode, 23, 17, s.Game.rooms.E58S26, body);
    if (mode === "fatigue") B.fatigue = 10;
    if (mode === "dontPullMe") B.memory.dontPullMe = true;

    const dst2 = new s.RoomPosition(22, 17, "E58S26");
    A.moveTo(dst2, { reusePath: 20 }); // tick 1: establishes cached path
    s.Game.time++;
    const beforeBypassMoves = rawMoves.length;
    const rc = A.moveTo(dst2, { reusePath: 20 }); // tick 2: cache hit sees unpushable blocker -> bypass
    assert.equal(rc, s.OK, mode + ": moveTo via temporal bypass returns OK");
    assert.equal(rawMoves.filter(m => m[0] === B.name).length, 0, mode + ": unpushable B still never pushed");
    assert.ok(bypassSearchSawBlockerCost && searches >= 2, mode + ": temporal bypass searched with blocker tile set to 255");
    const lastA = rawMoves.filter(m => m[0] === A.name).pop();
    assert.ok(lastA && lastA[1] !== s.BOTTOM_LEFT, mode + ": A moved along bypass path rather than into blocked (23,17)");
}

// ── 3: lastPos stuck counter reaches >=7, sets dontPullMe, resets after moving ──
{
    const { s } = createBetterMoveWorld();
    s.PathFinder.search = () => ({
        incomplete: false,
        path: [{ x: 10, y: 9, roomName: "E58S26" }, { x: 10, y: 8, roomName: "E58S26" }],
    });
    const c = makeCreep(s, "shard2_stuck1", 10, 10, s.Game.rooms.E58S26);
    const dst = new s.RoomPosition(10, 8, "E58S26");
    for (let i = 0; i < 8; i++) {
        s.Game.time++;
        c.moveTo(dst, { reusePath: 20 });
    }
    assert.ok(c.memory.lastPos.time >= 7, "lastPos.time counts past 6 (was capped at 6)");
    assert.equal(c.memory.dontPullMe, true, "stuck creep that keeps calling moveTo gets dontPullMe=true");
    c.pos = new s.RoomPosition(11, 10, "E58S26");
    s.Game.time++;
    c.moveTo(dst, { reusePath: 20 });
    assert.equal(c.memory.dontPullMe, false, "dontPullMe resets to false once creep changes position");
    assert.equal(c.memory.lastPos.time, 0, "lastPos.time resets to 0 on movement");
}

// Stuck outbound traffic in the home room must not hard-lock the entire queue.
for (const [taskName, target, load, locked] of [
    ["harvestEnergyOuterKeeper", "E59S24", 0, false],
    ["harvestEnergyOuterCarry", "E57S26", 0, false],
    ["harvestEnergyOuterCarry", "E57S26", 850, false],
    ["harvestEnergyOuterCarryRoadBuilder", "E58S26", 1500, false],
    ["harvestEnergyOuterKeeper", "E58S26", 0, true],
    ["buildConst", "E59S24", 0, true],
]) {
    const {s, roomA} = createBetterMoveWorld();
    const c = makeCreep(s, "waiting", 23, 15, roomA);
    c.memory.tasks = [{taskName, roomName:target}];
    c.memory.dontPullMe = true;
    c.store.getUsedCapacity = () => load;
    c.memory.lastPos = {x:23,y:15,roomName:roomA.name,time:8};
    c.$moveTo = () => s.OK;
    c.moveTo(new s.RoomPosition(34, 3, roomA.name));
    assert.equal(c.memory.dontPullMe, locked, taskName + " " + target + " load=" + load);
    assert.equal(c.memory.lastPos.t, s.Game.time, "still invalidates stuck path");
}

// ── 4: cross-room roomCallback generates real cost matrix for uncached visible room ──
{
    const { s } = createBetterMoveWorld();
    const roomB = s.Game.rooms.E57S26 = {
        name: "E57S26", memory: {}, controller: { my: false },
        find: (t) => (t === s.FIND_SOURCES ? [{pos:{x:11,y:11,roomName:"E57S26"}}] :
            t === s.FIND_STRUCTURES ? [
            { structureType: "link", pos: { x: 10, y: 10, roomName: "E57S26" } },
        ] : []),
        lookForAt: () => [], getTerrain: () => ({ get: () => 0 }),
    };
    s.Game.rooms.E57S26 = roomB;
    let linkCost = -1, sourceCost = -1;
    s.PathFinder.search = (from, goal, opts) => {
        if (from.roomName !== goal.pos.roomName && opts && opts.roomCallback) {
            const m = opts.roomCallback("E57S26");
            if (m && typeof m.get === "function") { linkCost = m.get(10, 10); sourceCost = m.get(11,11); }
        }
        return { incomplete: false, path: [
            { x: 20, y: 20, roomName: "E58S26" }, { x: 20, y: 20, roomName: "E57S26" }, { x: 21, y: 20, roomName: "E57S26" },
        ] };
    };
    const c = makeCreep(s, "shard2_xroom1", 20, 20, s.Game.rooms.E58S26);
    c.moveTo(new s.RoomPosition(21, 20, "E57S26"), { reusePath: 20 });
    assert.equal(sourceCost, 255, "ordinary cross-room search must not step through a source on plain terrain");
    assert.equal(linkCost, 255, "uncached visible neighbor room callback cost matrix marks link unwalkable (255), not 0");
}

{
    const {s,rawMoves,roomA}=createBetterMoveWorld();
    const arriving=makeCreep(s,"arriving",0,30,roomA);
    const inside=makeCreep(s,"inside",1,29,roomA);
    arriving.moveTo(inside.pos,{range:0});
    assert.ok(!rawMoves.some(([name])=>name==="inside"),"arrival cannot push an interior civilian onto an exit");
}

// Border-safe interior step: a creep starting on an edge tile must step to a
// free interior tile in the same tick (otherwise the engine auto-crosses it
// back), avoiding occupied/adjacent simultaneously-moving tiles.
{
    const {s,rawMoves,roomA}=createBetterMoveWorld();
    const border=makeCreep(s,"borderFree",0,30,roomA);
    border.pos.isBorder=()=>true;
    border.moveTo(new s.RoomPosition(5,30,"E58S26"));
    const last=rawMoves.filter(([name])=>name==="borderFree").pop();
    assert.equal(last && last[1],s.RIGHT,"border creep walks directly inward toward target");
}
{
    const {s,rawMoves,roomA}=createBetterMoveWorld();
    const arriving=makeCreep(s,"borderBlocked",0,30,roomA);
    const inside=makeCreep(s,"borderBlocker",1,29,roomA);
    arriving.pos.isBorder=()=>true;
    inside.pos.isBorder=()=>false;
    arriving.moveTo(inside.pos,{range:0});
    const last=rawMoves.filter(([name])=>name==="borderBlocked").pop();
    assert.equal(last && last[1],s.BOTTOM_RIGHT,"border creep sidesteps occupied tile to a free interior tile");
    assert.ok(!rawMoves.some(([name])=>name==="borderBlocker"),"interior blocker is not pushed onto the border");
}
// E58S26: three loaded carriers returning to one storage in a single-file lane.
// Even after a stop or a cold cache, the rear must not reverse the front pair.
{
    const {s, rawMoves, roomA} = createBetterMoveWorld();
    roomA.getHostileCreeps = () => [];
    const cars = [31, 30, 29].map((x, i) => {
        const c = makeCreep(s, "return" + i, x, x - 12, roomA);
        c.memory.role = "carrier";
        c.memory.tasks = [{taskName:"fillRes", roomName:roomA.name, id:"storage", x:22, y:17}];
        c.store.energy = 950;
        c.store.getUsedCapacity = () => 950;
        return c;
    });
    for (let t=0; t<3; t++) {
        s.Game.time++;
        for (let i=0; i<2; i++) {
            assert.equal(s.BetterMove.trySwap(cars[i], cars[i+1].pos, false, true), s.OK);
        }
        assert.equal(rawMoves.length, 0, "same delivery queue never pushes its leader backwards");
    }
    cars[0].memory.lastPos = {x:31,y:19,roomName:roomA.name,time:497};
    cars[0].memory.dontPullMe = true;
    cars[0].$moveTo = () => s.OK;
    cars[0].moveTo(new s.RoomPosition(22,17,roomA.name));
    assert.equal(cars[0].memory.dontPullMe, false, "home carrier in transit can yield to crossing traffic");
    cars[1].memory.tasks[0].id = "other";
    s.Game.time++;
    s.BetterMove.trySwap(cars[0], cars[1].pos, false, true);
    assert.equal(rawMoves.length, 1, "different destinations keep normal swap policy");
}
// trySwap direction policy: same-direction convoy members must not be pushed
// backward into a tick-by-tick swap loop; oncoming blockers still swap so both pass.
{
    const {s,rawMoves,roomA}=createBetterMoveWorld();
    const A=makeCreep(s,"swapSamePusher",10,10,roomA);
    const B=makeCreep(s,"swapSameBlock",11,10,roomA);
    s.Game.time++;
    B.moveTo(new s.RoomPosition(20,10,"E58S26"),{range:20});
    // 模拟上 tick 引擎结算：B 确实前进一步，A 跟到 B 的原格。
    B.pos=new s.RoomPosition(12,10,"E58S26");
    A.pos=new s.RoomPosition(11,10,"E58S26");
    s.Game.time++;
    const before=rawMoves.length;
    assert.equal(s.BetterMove.trySwap(A,B.pos,false,true),s.OK);
    assert.equal(rawMoves.slice(before).filter(([n])=>n==="swapSameBlock").length,0,
        "same-direction blocker that actually advanced last tick is not pushed backward");
}
// A stalled same-direction blocker (did not move last tick) must not defer forever:
// pusher is allowed to push/swap so a dense convoy can break its deadlock.
{
    const {s,rawMoves,roomA}=createBetterMoveWorld();
    const A=makeCreep(s,"swapStallPusher",10,10,roomA);
    const B=makeCreep(s,"swapStallBlock",11,10,roomA);
    s.Game.time++;
    B.moveTo(new s.RoomPosition(20,10,"E58S26"),{range:20});
    s.Game.time++;
    // B did not move; pusher A advances into B's tile from the west.
    B.moveTo(new s.RoomPosition(20,10,"E58S26"),{range:20});
    const before=rawMoves.length;
    assert.equal(s.BetterMove.trySwap(A,B.pos,false,true),s.OK);
    const pushes=rawMoves.slice(before).filter(([n])=>n==="swapStallBlock");
    assert.equal(pushes.length,1,"stalled same-direction blocker is pushed so pusher is not deadlocked");
}
{
    const {s,rawMoves,roomA}=createBetterMoveWorld();
    const A=makeCreep(s,"swapOppPusher",10,10,roomA);
    const B=makeCreep(s,"swapOppBlock",11,10,roomA);
    s.Game.time++;
    B.moveTo(new s.RoomPosition(0,10,"E58S26"),{range:20});
    s.Game.time++;
    const before=rawMoves.length;
    assert.equal(s.BetterMove.trySwap(A,B.pos,false,true),s.OK);
    const pushes=rawMoves.slice(before).filter(([n])=>n==="swapOppBlock");
    assert.equal(pushes.length,1,"oncoming blocker is still pushed for a real swap");
    assert.equal(pushes[0][1],s.LEFT,"oncoming blocker moves toward pusher old cell (through-swap)");
}
console.log("test-bettermove-antijam ok");
