// OP_POWER cycle task: dispatch at bucket>6000, keep burning at bucket>2000 inside cycle;
// other rooms send power/energy only by cycle shortage gap.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

// shard2 keeps 6000/2000 bucket gates; shard3 main burn room 3000 gates tested in test-shard3-power-bucket.cjs
const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const PWR_OP = s.PWR_OPERATE_POWER || 16;

function makeRoom(name, storageEnergy, storagePower, termPower = 3000, termEnergy = 50000) {
    const st = { energy: storageEnergy, power: storagePower, ops: 3000 };
    st.getUsedCapacity = (r) => st[r] || 0;
    const tm = { power: termPower, energy: termEnergy, ops: 3000 };
    tm.getUsedCapacity = (r) => tm[r] || 0;
    tm.getFreeCapacity = () => 100000;
    const sent = [];
    const calls = [];
    const rm = {
        name, level: 8, my: true, memory: {}, hashCode: () => 0,
        storage: { my: true, store: st },
        terminal: {
            my: true, store: tm, cooldown: 0, _send: false,
            getFreeCapacity: () => 100000,
            send(res, amount, to) {
                if (rm.terminal._send) return -6;
                sent.push([res, amount, to]);
                rm.terminal._send = true;
                tm[res] = Math.max(0, (tm[res] || 0) - amount);
                return s.OK;
            },
        },
        powerSpawn: {
            my: true, effects: [], cooldown: 0,
            store: { energy: 5000, power: 100, getFreeCapacity: () => 0 },
            processPower() { calls.push(s.Game.time); return s.OK; },
        },
        _sent: sent, _calls: calls,
    };
    return rm;
}

const rOp = makeRoom("E41S32", 300000, 100000, 3000, 50000);
const rOldPilot = makeRoom("W32N56", 500000, 50000, 3000, 50000);
const rOther = makeRoom("E41S23", 500000, 50000, 3000, 50000);
s.Game.rooms = { E41S32: rOp, W32N56: rOldPilot, E41S23: rOther };
s.Game.powerCreeps = {
    P6: { name: "P6", ticksToLive: 1500, room: rOp, pos: { roomName: "E41S32" }, memory: { roomName: "E41S32" }, powers: { [PWR_OP]: { level: 1, cooldown: 0 } } },
    P1: { name: "P1", ticksToLive: 1500, room: rOldPilot, pos: { roomName: "W32N56" }, memory: { roomName: "W32N56" }, powers: {} },
};
s.StationDefense.conserving = () => false;
s.Utils.terminalLinked = () => true;
s.StrategyResourceBalance.freightBudget = (f, t, r, a) => a;
s.Memory.marketSettings = {};
s.MIN_CPU = false;

// 1. hasOpPowerPc & cycle math (L1 -> perCall 2 * 1000 = 2000 power, 100k energy).
assert.equal(s.StationCarry.hasOpPowerPc(rOp), true);
assert.equal(s.StationCarry.hasOpPowerPc(rOldPilot), false);
const cyc = s.StationCarry.opPowerCycle(rOp);
assert.equal(cyc.perCall, 2);
assert.equal(cyc.duration, 1000);
assert.equal(cyc.powerNeed, 2000, "L1 OP_POWER cycle burns 2,000 power");
assert.equal(cyc.energyNeed, 100000, "L1 OP_POWER cycle needs 100,000 energy");

// 2. New task dispatch requires bucket > 6000 and enough cycle power+energy; no slow burn without window.
s.Game.time = 20000;
s.Game.cpu.bucket = 6000;
s.StationCarry.tryProcessPower(rOp);
assert.equal(rOp.memory.burnTask, undefined, "bucket == 6000 does NOT start new task");
assert.equal(rOp._calls.length, 0);

s.Game.cpu.bucket = 6500;
s.StationCarry.tryProcessPower(rOp);
assert.ok(rOp.memory.burnTask && rOp.memory.burnTask.powerNeed === 2000, "bucket > 6000 starts cycle task with powerNeed 2000");
assert.equal(rOp._calls.length, 0, "no fx window yet -> do not slow-burn before OP_POWER starts");

// 3. Inside window cycle: burns continuously at bucket between 2000 and 6000 (and MIN_CPU), pauses only <=2000 without dropping task.
rOp.powerSpawn.effects = [{ power: PWR_OP, level: 1, ticksRemaining: 800 }];
s.Game.cpu.bucket = 4000;
s.MIN_CPU = true;
for (let i = 0; i < 3; i++) {
    s.Game.time = 20010 + i;
    s.StationCarry.tryProcessPower(rOp);
}
assert.equal(rOp._calls.length, 3, "inside cycle keeps burning every tick at bucket 4000 even with MIN_CPU=true");

s.Game.cpu.bucket = 2000;
s.Game.time = 20020;
s.StationCarry.tryProcessPower(rOp);
assert.equal(rOp._calls.length, 3, "bucket <= 2000 pauses this tick");
assert.ok(rOp.memory.burnTask, "task retained at bucket <= 2000");

s.Game.cpu.bucket = 2100;
s.Game.time = 20030;
s.StationCarry.tryProcessPower(rOp);
assert.equal(rOp._calls.length, 4, "resumes at bucket 2100 inside same cycle");

// 4. Window ends -> task cleared and no non-window slow burn.
s.Game.time = rOp.memory.burnTask.end + 5;
rOp.powerSpawn.effects = [];
s.MIN_CPU = false;
s.Game.cpu.bucket = 5000; // <6000 -> expired task cleaned and no new task dispatched
s.StationCarry.tryProcessPower(rOp);
assert.equal(rOp.memory.burnTask, undefined, "expired cycle task cleaned up and no new task below 6000");
s.Game.cpu.bucket = 9000;
s.StationCarry.tryProcessPower(rOp);
assert.equal(rOp._calls.length, 4, "no slow burn outside OP_POWER window");

// 5. Supply from other rooms: no power transfer when target power > cycle need; gap-only transfer when below.
function runSupplyOnce(t) {
    for (const r of [rOldPilot, rOther]) {
        r.terminal._send = false;
        r._sent.length = 0;
        r._burnFeedCarry = false;
    }
    s.Game.time = t; // hashCode 0 -> %10 === 0
    s.StationCarry.tryProcessPower(rOther);
}

// Case A: target power 50,000 (> 2,000) and energy 300,000 (>= 200k) -> zero transfers.
rOp.storage.store.power = 50000;
rOp.storage.store.energy = 300000;
rOp.memory.burnTask = undefined;
runSupplyOnce(20100);
assert.equal(rOther._sent.length, 0, "target power/energy sufficient for cycle -> no transfer");

// Case B: target power 1,000 (< 2,000 cycle need) -> transfer only the gap (1,000).
rOp.storage.store.power = 1000;
rOp.terminal.store.power = 0;
runSupplyOnce(20110);
const pSends = rOther._sent.filter(x => x[0] === s.RESOURCE_POWER);
assert.equal(pSends.length, 1, "power transferred when below cycle need");
assert.equal(pSends[0][1], 1000, "only the 1,000 cycle shortage is sent");
assert.equal(pSends[0][2], "E41S32");

// Case C: target power plenty but storage energy short of cycle need+floor -> energy transferred.
rOp.storage.store.power = 50000;
rOp.storage.store.energy = 50000; // need 200k -> gap 150k
runSupplyOnce(20120);
const eSends = rOther._sent.filter(x => x[0] === s.RESOURCE_ENERGY);
assert.equal(eSends.length, 1, "energy transferred when target below cycle energy need");
assert.ok(eSends[0][1] > 0 && eSends[0][1] <= 30000);

// 6. needOpPowerSpawn bucket gate: only starts window at bucket > 6000.
rOp.storage.store.energy = 300000;
rOp.storage.store.power = 50000;
const pc = Object.create(s.PowerCreep.prototype);
pc.powers = { [PWR_OP]: { level: 1, cooldown: 0 } };
pc.store = { ops: 220 };
pc.mainRoom = () => rOp;
s.Game.cpu.bucket = 6000;
assert.equal(pc.needOpPowerSpawn(), false, "needOpPowerSpawn does not open new window at bucket == 6000");
s.Game.cpu.bucket = 7000;
assert.equal(pc.needOpPowerSpawn(), rOp.powerSpawn, "needOpPowerSpawn opens window at bucket > 6000");

console.log("test-power-burn-room ok");
