// Centralized power burn must target rooms with an OpPower PC, not hardcoded W32N56.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: false, extraConstants: mock.loadOfficialConstants() });
s.Game.cpu.bucket = 9000;
s.MIN_CPU = false;
s.Game.time = 10000;
s.StationDefense.conserving = () => false;

function makeRoom(name, storageEnergy, storagePower) {
    const calls = [];
    const st = { energy: storageEnergy, power: storagePower, ops: 3000 };
    st.getUsedCapacity = (r) => st[r] || 0;
    const tm = {};
    tm.getUsedCapacity = (r) => tm[r] || 0;
    return {
        name, level: 8, my: true,
        storage: { my: true, store: st },
        terminal: { my: true, store: tm },
        powerSpawn: {
            my: true, effects: [], cooldown: 0,
            store: { energy: 5000, power: 100, getFreeCapacity: () => 0 },
            processPower() { calls.push(s.Game.time); return s.OK; },
        },
        _calls: calls,
    };
}

const rOp = makeRoom("E41S32", 120000, 50000);
const rPilotOld = makeRoom("W32N56", 120000, 5000);
const rOther = makeRoom("E41S23", 120000, 5000);
s.Game.rooms = { E41S32: rOp, W32N56: rPilotOld, E41S23: rOther };
s.Game.powerCreeps = {
    P6: { name: "P6", ticksToLive: 1500, room: rOp, pos: { roomName: "E41S32" }, memory: { roomName: "E41S32" }, powers: { 16: { level: 1, cooldown: 0 } } },
    P1: { name: "P1", ticksToLive: 1500, room: rPilotOld, pos: { roomName: "W32N56" }, memory: { roomName: "W32N56" }, powers: {} },
};

assert.equal(s.StationCarry.hasOpPowerPc(rOp), true, "room with PWR_OPERATE_POWER PC has OpPower");
assert.equal(s.StationCarry.hasOpPowerPc(rPilotOld), false, "old default pilot W32N56 lacks OpPower PC");
assert.equal(s.StationCarry.hasOpPowerPc(rOther), false, "room without OpPower PC is false");

s.Memory.marketSettings = { powerSpawnOtherRooms: false };
s.StationCarry.tryProcessPower(rOp);
s.StationCarry.tryProcessPower(rPilotOld);
s.StationCarry.tryProcessPower(rOther);
assert.equal(rOp._calls.length, 1, "OpPower room burns at 120k energy even with powerSpawnOtherRooms=false");
assert.equal(rPilotOld._calls.length, 0, "W32N56 is no longer a special pilot room");
assert.equal(rOther._calls.length, 0);

// With powerSpawnOtherRooms=true, 120k storage energy is still below non-target open line (150k).
s.Memory.marketSettings = { powerSpawnOtherRooms: true };
s.Game.time = 10001;
s.StationCarry.tryProcessPower(rOp);
s.StationCarry.tryProcessPower(rPilotOld);
assert.equal(rOp._calls.length, 2, "OpPower room uses floor 100k (burns at 120k)");
assert.equal(rPilotOld._calls.length, 0, "non-OpPower room uses open 150k (does not burn at 120k)");

// needOpPowerSpawn ops gate matches actual op cost (200), not hardcoded 400.
const pc = Object.create(s.PowerCreep.prototype);
pc.powers = { 16: { level: 1, cooldown: 0 } };
pc.store = { ops: 220 };
pc.mainRoom = () => rOp;
assert.equal(pc.needOpPowerSpawn(), rOp.powerSpawn, "OpPower PC with ops=220 (>=cost 200, <old 400) can trigger OP_POWER");
pc.store.ops = 150;
assert.equal(pc.needOpPowerSpawn(), false, "OpPower PC below 200 op cost cannot cast");

console.log("test-power-burn-room ok");
