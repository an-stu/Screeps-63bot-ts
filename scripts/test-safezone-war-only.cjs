// Safe-zone war-state-only spec & cache (user 2026-12-31: "只有房间进入战争状态才计算安全区"):
// - Peaceful non-fortress rooms: safeZoneForCreep -> null, isCivilianMoveRestricted -> false,
//   safeZoneTick -> false (unless crossShardBuilder holdRelief), and StationSiege.get called at most
//   once per room per tick (old code made one per call: 10500 vs 700 in the 50t x 70-creep case).
// - War/siege rooms & special fortress alert rooms: original safeZone behavior preserved,
//   including pull-protection save/restore, invisible homeRoom alerts, crossShardBuilder holdRelief.
// - Per-tick cache expires every tick (war<->peace transitions on same room object verified).
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const SD = s.StationDefense;

function setupClean() {
    s.Memory.fortresses = {};
    s.Game.flags = {};
    s.Game.rooms = {};
    delete s.Game._fortressEnabled;
    delete s.Game._fortressPlans;
    s.Game.time += 1;
}

let seq = 0;
function makeRoom(name, hostiles = []) {
    return {
        name, my: true, controller: { my: true, level: 8 }, memory: {},
        storage: { pos: { x: 20, y: 20, roomName: name } },
        getHostileCreeps: () => hostiles,
        find: () => [], creeps: () => [], getTerrain: () => ({ get: () => 0 }),
        energyAvailable: 1000, energyCapacityAvailable: 1000,
    };
}

function makeCreep(room, role = "carrier", extra = {}) {
    const mem = Object.assign({ role, roomName: room ? room.name : "E41S29", tasks: [] }, extra.mem || {});
    return Object.assign({
        name: "c_" + (++seq),
        room, pos: { x: 15, y: 15, roomName: room ? room.name : "E41S29" },
        memory: mem, spawning: false, ticksToLive: 1000,
        store: { energy: 100, getUsedCapacity: () => 100 },
        lastTask: () => mem.tasks[mem.tasks.length - 1],
        lastTaskObj: () => undefined,
        moveTo: () => 0, repair: () => 0, withdraw: () => 0, build: () => 0, pickup: () => 0,
    }, extra.props || {});
}

// 1. Peaceful ordinary rooms: no safeZone restriction, no pull lock, StationSiege.get call-count collapse.
{
    setupClean();
    const rooms = [];
    for (let r = 0; r < 14; r++) {
        const room = makeRoom("E4" + r + "S29");
        rooms.push(room);
        s.Game.rooms[room.name] = room;
    }
    const creeps = [];
    for (let i = 0; i < 70; i++) {
        const room = rooms[i % rooms.length];
        creeps.push(makeCreep(room, i % 5 === 0 ? "carrier" : "harvestEnergyKeeper"));
    }
    let getCalls = 0;
    const origGet = s.StationSiege.get.bind(s.StationSiege);
    s.StationSiege.get = (room) => { getCalls++; return origGet(room); };
    for (let t = 0; t < 50; t++) {
        s.Game.time += 1;
        for (const c of creeps) {
            assert.equal(SD.safeZoneForCreep(c), null, "peaceful room safeZoneForCreep is null");
            assert.equal(SD.isCivilianMoveRestricted(c), false, "peaceful room civilian move unrestricted");
            assert.equal(SD.safeZoneTick(c), false, "peaceful room safeZoneTick returns false");
        }
    }
    s.StationSiege.get = origGet;
    assert.ok(getCalls <= 14 * 50, "StationSiege.get called at most once per room per tick in peaceful rooms (got " + getCalls + ", old was 10500)");
    for (const c of creeps) assert.equal(c.memory.dontPullMe, undefined, "peaceful creeps never given pull lock");

    // Non-civilian in war room: safeZoneForCreep returns null and restores pre-existing pull protection.
    const warRoom = rooms[0];
    warRoom._siegeTick = s.Game.time; warRoom._siege = { zone: { minX: 1, maxX: 40, minY: 1, maxY: 40 }, anchor: { x: 20, y: 20, roomName: warRoom.name } };
    const nonCiv = makeCreep(warRoom, "outerHarvestDefenser", { mem: { dontPullMe: false, _w31SafeZonePullState: { hadValue: true, value: false } } });
    assert.equal(SD.safeZoneForCreep(nonCiv), null, "non-civilian not governed by safeZone even in war");
    assert.equal(nonCiv.memory._w31SafeZonePullState, undefined, "stale pull-protection state cleaned on non-civilian");
}
console.log("PASS peaceful call-count collapse and non-civilian handling");

// 2. War room (siege active): civilian safeZone computed, pull protection set, movement restricted; back to peace restores.
{
    setupClean();
    const room = makeRoom("E41S30");
    s.Game.rooms[room.name] = room;
    const c = makeCreep(room, "carrier", { mem: { dontPullMe: false } });
    c.pos.x = 40; c.pos.y = 40;

    s.Game.time += 1;
    room._siegeTick = s.Game.time;
    room._siege = {
        zone: { minX: 5, maxX: 35, minY: 5, maxY: 35 },
        anchor: { x: 20, y: 20, roomName: room.name },
        safe: (p) => p.x >= 5 && p.x <= 35 && p.y >= 5 && p.y <= 35,
    };
    const info = SD.safeZoneForCreep(c);
    assert.ok(info && info.siege, "war/siege room computes safeZone info for civilian");
    assert.equal(c.memory.dontPullMe, true, "war civilian given pull protection");
    assert.ok(c.memory._w31SafeZonePullState, "_w31SafeZonePullState recorded original dontPullMe value");
    assert.equal(SD.isCivilianMoveRestricted(c), true, "war civilian move restricted");

    s.Game.time += 1;
    room._siegeTick = s.Game.time; room._siege = undefined;
    assert.equal(SD.safeZoneForCreep(c), null, "peace restored on next tick (per-tick cache not stale)");
    assert.equal(c.memory.dontPullMe, false, "original dontPullMe=false restored after leaving war");
    assert.equal(c.memory._w31SafeZonePullState, undefined, "pull state marker removed");
    assert.equal(SD.isCivilianMoveRestricted(c), false, "peace civilian move unrestricted");
}
console.log("PASS war room safeZone behavior and pull-protection restore");

// 3. Fortress special-defense alert rules (invisible homeRoom via Memory.rooms, disabled config, no-config alert ignored).
{
    setupClean();
    const zone = { minX: 10, maxX: 30, minY: 10, maxY: 30 };
    const specialRoom = makeRoom("E41S29");
    s.Game.rooms[specialRoom.name] = specialRoom;

    specialRoom.memory._w31SafeZoneUntil = s.Game.time + 50;
    s.Game.time += 1; delete s.Game._fortressEnabled; delete s.Game._fortressPlans;
    const c0 = makeCreep(specialRoom, "carrier");
    assert.equal(SD.safeZoneForCreep(c0), null, "non-special room ignores _w31SafeZoneUntil memory without fortress config");

    s.Memory.fortresses.E41S29 = { enabled: true, safeZone: zone, perimeterTiles: [[20, 10]] };
    s.Game.time += 1; delete s.Game._fortressEnabled; delete s.Game._fortressPlans;
    const c1 = makeCreep(specialRoom, "carrier");
    const info1 = SD.safeZoneForCreep(c1);
    assert.ok(info1 && info1.cfg && info1.cfg.safeZone, "fortress room with active alert computes safeZone");
    assert.equal(info1.roomName, "E41S29");

    // Invisible homeRoom (creep physically in peaceful visible room E41S31, home fortress E41S30 invisible but alert active):
    s.Memory.fortresses.E41S30 = { enabled: true, safeZone: zone, perimeterTiles: [[20, 10]] };
    const curRoom = makeRoom("E41S31");
    s.Game.rooms[curRoom.name] = curRoom;
    s.Game.time += 1; delete s.Game._fortressEnabled; delete s.Game._fortressPlans;
    s.Memory.rooms = s.Memory.rooms || {};
    s.Memory.rooms.E41S30 = Object.assign(s.Memory.rooms.E41S30 || {}, { _w31SafeZoneUntil: s.Game.time + 50 });
    const cHome = makeCreep(curRoom, "carrier", { mem: { roomName: "E41S30" } });
    const infoHome = SD.safeZoneForCreep(cHome);
    assert.ok(infoHome && infoHome.roomName === "E41S30", "creep outside home returns to home fortress safeZone when home alert active (invisible homeRoom via Memory.rooms)");

    s.Memory.fortresses.E41S29 = { enabled: false, safeZone: zone };
    s.Game.time += 1; delete s.Game._fortressEnabled; delete s.Game._fortressPlans;
    const c2 = makeCreep(specialRoom, "carrier");
    assert.equal(SD.safeZoneForCreep(c2), null, "disabled fortress config produces null safeZone even with alert memory");
}
console.log("PASS fortress special-defense alert and invisible homeRoom cases");

// 4. crossShardBuilder holdRelief in peaceful room & _nukeEvacMoveAuthorized bypass.
{
    setupClean();
    const room = makeRoom("E41S31");
    s.Game.rooms[room.name] = room;
    s.StrategyBuildCrossShard = { holdRelief: (c) => { c._hrCalled = (c._hrCalled || 0) + 1; return true; } };
    const cb = makeCreep(room, "crossShardBuilder");
    assert.equal(SD.safeZoneTick(cb), true, "crossShardBuilder holdRelief still honored in peaceful non-war room");
    assert.equal(cb._hrCalled, 1);

    const nuc = makeCreep(room, "carrier", { props: { _nukeEvacMoveAuthorized: true } });
    assert.equal(SD.safeZoneForCreep(nuc), null, "nuke-evac authorized creep bypasses safeZone");
}
console.log("PASS crossShardBuilder holdRelief and nuke-evac bypass");

console.log("test-safezone-war-only ok");
