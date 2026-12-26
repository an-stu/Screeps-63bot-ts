// One-off scouters (outerInvaderScout incl. SK-room & legacy keeperReturning & tripwire exit) suicide on completion, never recycle.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Memory.rooms = s.Memory.rooms || {};

s.StationSources.outerInvaderCount = () => 0;
if (s.ManagerRooms) s.ManagerRooms.refreshRoom = () => {};
s.FIND_HOSTILE_CREEPS = s.FIND_HOSTILE_CREEPS || 102;
s.FIND_STRUCTURES = s.FIND_STRUCTURES || 106;
s.FIND_HOSTILE_STRUCTURES = s.FIND_HOSTILE_STRUCTURES || 108;
s.STRUCTURE_KEEPER_LAIR = s.STRUCTURE_KEEPER_LAIR || "keeperLair";

function makeScout({ roomName = "E55S26", home = "E58S26", arriveBy = 1000, extraTask = {}, hasLair = false, roomInWorld = true, creepRoomName = roomName } = {}) {
    const task = Object.assign({ taskName: "outerInvaderScout", roomName, home, arriveBy }, extraTask);
    const memory = { role: "outerInvaderScout", tasks: [task] };
    s.Memory.rooms[home] = Object.assign(s.Memory.rooms[home] || {}, { outerInvaderScout: "scout1" });
    s.Memory.rooms[roomName] = { stationSources: {} };
    const worldRoom = roomInWorld ? {
        name: roomName,
        getHostileCreeps: () => [],
        find: (type) => (type === s.FIND_STRUCTURES && hasLair ? [{ structureType: s.STRUCTURE_KEEPER_LAIR }] : []),
        getStructures: () => (hasLair ? [{ structureType: s.STRUCTURE_KEEPER_LAIR }] : []),
    } : undefined;
    if (roomInWorld) s.Game.rooms[roomName] = worldRoom;
    else delete s.Game.rooms[roomName];

    const c = Object.create(s.Creep.prototype);
    c.name = "scout1";
    c.memory = memory;
    c.room = { name: creepRoomName };
    c.pos = { x: 3, y: 3, roomName: creepRoomName };
    c.suicided = false;
    c.recycleTasksAdded = 0;
    c.suicide = () => { c.suicided = true; return "suicided"; };
    c.popTask = function () { this.memory.tasks.pop(); return this; };
    c.addTask = function (t) { if (JSON.stringify(t).indexOf("recycle") >= 0) this.recycleTasksAdded++; this.memory.tasks.push(t); return this; };
    return c;
}

s.Game.time = 500;
// 1. Normal one-off scout arriving in room with SK keeper lair: suicides immediately, no keeperReturning / recycle.
const c1 = makeScout({ roomName: "E55S26", hasLair: true });
c1.outerInvaderScout();
assert.equal(c1.suicided, true, "SK-room one-off scout suicides on arrival instead of recycling");
assert.equal(c1.recycleTasksAdded, 0, "no recycle task added");
assert.equal(s.Memory.rooms.E58S26.outerInvaderScout, undefined, "clears home.outerInvaderScout registry");

// 2. Legacy in-flight task with keeperReturning=true also suicides immediately.
const c2 = makeScout({ roomName: "E55S26", hasLair: true, extraTask: { keeperReturning: true }, creepRoomName: "E58S27" });
c2.outerInvaderScout();
assert.equal(c2.suicided, true, "legacy keeperReturning scout suicides on the spot instead of walking home");

// 3. Tripwire scout when watch ends (cfg inactive) suicides immediately.
s.CrossShardGarrison = { config: () => ({ active: false }), reportTripwire: () => ({ enemies: [] }) };
const c3 = makeScout({ roomName: "E50S20", extraTask: { garrisonTripwire: true }, creepRoomName: "E50S21" });
c3.outerInvaderScout();
assert.equal(c3.suicided, true, "ended tripwire scout suicides immediately rather than recycling at home");
assert.equal(s.Memory.rooms.E58S26.outerInvaderScout, undefined, "tripwire exit clears home registry");

// 4. Active tripwire watch continues without suicide while still valid.
s.CrossShardGarrison = { config: () => ({ active: true }), reportTripwire: () => ({ enemies: [] }) };
const c4 = makeScout({ roomName: "E50S20", extraTask: { garrisonTripwire: true }, creepRoomName: "E50S20" });
c4.moveTo = () => 0;
c4.outerInvaderScout();
assert.equal(c4.suicided, false, "active tripwire watch is not killed early");

console.log("test-scout-suicide ok");
