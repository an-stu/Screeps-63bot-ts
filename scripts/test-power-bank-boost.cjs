// PB policy: NO_BOOST for uncontested rooms; contest memory gates L1/L2 and extra waves.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const PB = s.StrategyPowerBank;
const NO_BOOST = 0, BOOST_L1 = 2, BOOST_L2 = 3;

s.Game.map = { getRoomLinearDistance: () => 10 };

// 1. getPBBoostLevel: uncontested never boosts (not even TOUGH), contested L2 -> L1 -> NO_BOOST.
const room = { name: "E41S19", my: true, memory: {}, hashCode: () => 0, spawn: [1, 2, 3] };
s.StationLab.boostAbleLevel = () => 1;
s.StationLab.boostAble = () => true;
assert.equal(PB.getPBBoostLevel(room, "E39S20", false), NO_BOOST, "uncontested PB must be NO_BOOST");
assert.equal(PB.getPBBoostLevel(room, "W30N53", false), NO_BOOST, "uncontested legacy hostile room must also be NO_BOOST");
assert.equal(PB.getPBBoostLevel(room, "E39S20", true), BOOST_L2, "contested with L2 stock uses L2");

s.StationLab.boostAble = (r, map) => map[s.BOOST_RES.rangedAttack[0]] === 180;
assert.equal(PB.getPBBoostLevel(room, "E39S20", true), BOOST_L1, "contested without L2 stock falls to L1");

s.StationLab.boostAble = () => false;
assert.equal(PB.getPBBoostLevel(room, "E39S20", true), NO_BOOST, "contested without L1/L2 uses NO_BOOST, never TOUGH-only boost");

// 2. pbWaveBlocked caps: 4 waves normally, 8 when contested, bypassed underAttack.
assert.equal(PB.pbWaveBlocked({ memory: { boostModel: 0, index: 5 } }, false, false), true);
assert.equal(PB.pbWaveBlocked({ memory: { boostModel: 0, index: 5 } }, false, true), false);
assert.equal(PB.pbWaveBlocked({ memory: { boostModel: 0, index: 8 } }, false, true), true);
assert.equal(PB.pbWaveBlocked({ memory: { boostModel: 0, index: 30 } }, true, true), false);

// 3. exec on shard2: spawn selection, contest memory recording, faster extra waves.
s.Memory = {};
s.taskDispatchThrottle = false;
s.Game.time = 79020000;
s.Game.map = { getRoomLinearDistance: () => 10 };

let flags = [];
s.ManagerFlags.getFlagsByPrefix = () => flags;
s.ManagerFlags.getFlagsByPrefixAndRoom = (prefix, rn) => (prefix === "powerBank" && rn === "E41S19" ? flags : []);
PB.spawnRoomMiningBroken = () => false;
s.StationHive.spawnAble = () => true;
const spawned = [];
s.StationHive.trySpawn = (r, n, body, role, tasks) => {
    spawned.push({ role, body, tasks });
    return true;
};
const bank = { id: "pb1", hits: 600000, pos: { x: 5, y: 33, roomName: "E39S20" } };
s.Game.getObjectById = (id) => (id === "pb1" ? bank : undefined);
s.Game.rooms = { E41S19: room };

function makeFlag(name, targetRoom, index, lastSpawnTime) {
    return {
        name,
        pos: { roomName: targetRoom, x: 5, y: 33 },
        memory: {
            id: "pb1", power: 5839, disappearTime: s.Game.time + 4000,
            roomName: targetRoom, index, boostModel: 0, pathTime: 126,
            lastSpawnTime, attacker: {},
        },
        getRoomName: () => "E41S19",
        removed: false,
        remove() { this.removed = true; },
    };
}

// Scenario A: uncontested room with full TOUGH-boost stock -> spawns NO_BOOST attacker/healer.
let f1 = makeFlag("powerBank_E41S19_E39S20_5_33", "E39S20", 0, 0);
flags = [f1];
s.Game.rooms.E39S20 = { getHostileCreeps: () => [] };
s.Memory.powerBankAttackedRooms = {};
s.StationLab.boostAble = () => true;
PB.exec(room);
let attackers = spawned.filter(x => x.role === "PBer" && x.tasks[0].taskName === "AttackerPB");
assert.equal(attackers.length, 1, "uncontested wave spawns one attacker");
assert.equal(attackers[0].tasks.length, 1, "NO_BOOST attacker must have no boost task");
assert.equal(f1.memory.boostModel, 0);
assert.equal(f1.removed, false);

// Scenario B: in contest memory (raider gone now) -> shorter respawn (474 < 500 < 1324), cap relaxed past 4, NO_BOOST fallback.
spawned.length = 0;
f1.memory.index = 4;
f1.memory.lastSpawnTime = s.Game.time - 500;
s.Memory.powerBankAttackedRooms = { E39S20: { user: "Raider", tick: s.Game.time - 500 } };
s.StationLab.boostAble = () => false;
PB.exec(room);
attackers = spawned.filter(x => x.role === "PBer" && x.tasks[0].taskName === "AttackerPB");
assert.equal(attackers.length, 1, "contested flag respawns faster even at index 4 without L1/L2");
assert.equal(attackers[0].tasks.length, 1, "fallback contested wave is NO_BOOST without TOUGH boost task");
assert.equal(f1.memory.index, 5);
assert.equal(f1.memory.lastSpawnTime, s.Game.time);

// Scenario C: contested cap stops at index 8.
spawned.length = 0;
f1.memory.index = 8;
f1.memory.lastSpawnTime = s.Game.time - 5000;
PB.exec(room);
assert.equal(spawned.filter(x => x.role === "PBer").length, 0, "contested flag stops beyond index 8");

// Scenario D: active player raider is written into Memory.powerBankAttackedRooms and boosts L2.
s.Memory.powerBankAttackedRooms = {};
const raider = { owner: { username: "Raider" }, pos: { inRangeTo: () => true }, body: [{ type: s.ATTACK, hits: 100 }] };
const f2 = makeFlag("powerBank_E41S19_E40S23_16_12", "E40S23", 0, 0);
flags = [f1, f2];
s.Game.rooms.E40S23 = { getHostileCreeps: () => [raider] };
s.StationLab.boostAble = () => true;
PB.exec(room);
assert.equal(s.Memory.powerBankAttackedRooms.E40S23?.user, "Raider");
assert.equal(s.Memory.powerBankAttackedRooms.E40S23?.tick, s.Game.time);
assert.equal(f2.memory.boostModel, BOOST_L2, "underAttack with L2 stock spawns L2 wave");

console.log("test-power-bank-boost ok");
