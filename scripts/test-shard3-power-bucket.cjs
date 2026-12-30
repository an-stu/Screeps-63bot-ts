// shard3 main power-burn room bucket limit -> 3000 (start and sustain), other power rooms unchanged (6000/2000).
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const ST = s.StationCarry;
const origGameShard = s.Game.shard;
const origHasOp = ST.hasOpPowerPc;
const origCycle = ST.opPowerCycle;
const origSupply = ST.supplyBurnRooms;
const origMassCnt = ST.roomMassStoreCnt;

function makeBurnRoom(name, hasFx, processed) {
    const psStore = { power: 100, energy: 5000 };
    const ps = {
        store: psStore,
        effects: hasFx ? [{ power: s.PWR_OPERATE_POWER || 16, level: 3, ticksRemaining: 500 }] : [],
        processPower: () => { processed.n++; return 0; },
    };
    return {
        name, powerSpawn: ps, memory: {},
        storage: { store: { energy: 500000, power: 20000 } },
        terminal: null,
        find: () => [],
    };
}

// Stub dependencies around tryProcessPower so only bucket gate and energy/power checks decide.
ST.opPowerCycle = () => ({ level: 3, perCall: 4, duration: 1000, powerNeed: 4000, energyNeed: 200000 });
ST.supplyBurnRooms = () => {};
ST.roomMassStoreCnt = (r, res) => (res === s.RESOURCE_POWER ? 20000 : 5000);
s.Memory.marketSettings = s.Memory.marketSettings || {};
s.Memory.marketSettings.powerSpawnEnergy = 100000;
const origDefense = s.StationDefense && s.StationDefense.conserving;
if (s.StationDefense) s.StationDefense.conserving = () => false;

try {
    // ── shard3 ──
    s.Game.shard = { name: "shard3" };
    // Mock hasOpPowerPc via Game.powerCreeps map used by real implementation OR override method:
    // Override hasOpPowerPc to map by room.name for clean testing of both gates.
    ST.hasOpPowerPc = (r) => r.name === "E49S31";

    // 1. Sustain during OP_POWER window: main room stops at bucket <= 3000, burns above 3000; non-main room still burns down to >2000.
    {
        const pMain = { n: 0 };
        s.Game.time = 100001;
        s.Game.cpu.bucket = 2500;
        ST.tryProcessPower(makeBurnRoom("E49S31", true, pMain));
        assert.equal(pMain.n, 0, "shard3 main burn room pauses at bucket 2500 (<=3000) during window");

        const pMain2 = { n: 0 };
        s.Game.time = 100002;
        s.Game.cpu.bucket = 3500;
        ST.tryProcessPower(makeBurnRoom("E49S31", true, pMain2));
        assert.equal(pMain2.n, 1, "shard3 main burn room burns at bucket 3500 (>3000)");

        const pOther = { n: 0 };
        s.Game.time = 100003;
        s.Game.cpu.bucket = 2500;
        ST.tryProcessPower(makeBurnRoom("E53S21", true, pOther));
        assert.equal(pOther.n, 1, "shard3 other power room still burns at bucket 2500 (>2000 unchanged)");

        const pOther2 = { n: 0 };
        s.Game.time = 100004;
        s.Game.cpu.bucket = 2000;
        ST.tryProcessPower(makeBurnRoom("E53S21", true, pOther2));
        assert.equal(pOther2.n, 0, "shard3 other power room pauses at bucket <= 2000 unchanged");
    }
    // 2. New burnTask start: main room starts at bucket 3500 (>3000, previously needed >6000), not at 3000; non-main rooms don't start burnTask.
    {
        s.Game.cpu.bucket = 3500;
        const rMain = makeBurnRoom("E49S31", false, { n: 0 });
        ST.tryProcessPower(rMain);
        assert.ok(rMain.memory.burnTask, "shard3 main room opens new burnTask at bucket 3500 (>3000)");

        s.Game.time = 100010;
        s.Game.cpu.bucket = 3000;
        const rMainEq = makeBurnRoom("E49S31", false, { n: 0 });
        ST.tryProcessPower(rMainEq);
        assert.ok(!rMainEq.memory.burnTask, "shard3 main room does NOT open new burnTask at bucket == 3000");

        s.Game.cpu.bucket = 9000;
        const rOther = makeBurnRoom("W32N56", false, { n: 0 });
        ST.tryProcessPower(rOther);
        assert.ok(!rOther.memory.burnTask, "shard3 non-OpPower room unchanged (no new burnTask)");
    }
    // 3. needOpPowerSpawn PC window gate on shard3 main room (bucket >3000) vs non-main room (>6000):
    {
        const roomMain = makeBurnRoom("E49S31", false, { n: 0 });
        roomMain.my = true;
        const pc = {
            powers: { [s.PWR_OPERATE_POWER || 16]: { level: 3, cooldown: 0 } },
            store: { ops: 500 },
            mainRoom: () => roomMain,
        };
        roomMain.storage.store.power = 20000;
        roomMain.storage.store.energy = 500000;
        // roomMassStoreCnt stub returns 5000 for OPS and 20000 for POWER — above 600 ops & 3000 power ✓
        const origGet = s.Game.cpu.bucket;
        s.Game.cpu.bucket = 4000;
        assert.ok(pc && typeof pc.mainRoom === "function");
        const pcProto = s.PowerCreep.prototype;
        assert.equal(pcProto.needOpPowerSpawn.call(pc) !== false, true, "shard3 main room PC opens OP_POWER at bucket 4000 (>3000)");
        s.Game.cpu.bucket = 3000;
        assert.equal(pcProto.needOpPowerSpawn.call(pc), false, "shard3 main room PC does not open OP_POWER at bucket 3000");

        const roomOther = makeBurnRoom("W32N56", false, { n: 0 });
        roomOther.my = true;
        roomOther.storage.store.power = 20000;
        roomOther.storage.store.energy = 500000;
        pc.mainRoom = () => roomOther;
        s.Game.cpu.bucket = 4000;
        assert.equal(pcProto.needOpPowerSpawn.call(pc), false, "shard3 other room PC still requires >6000 bucket at 4000");
        s.Game.cpu.bucket = 6500;
        assert.notEqual(pcProto.needOpPowerSpawn.call(pc), false, "shard3 other room PC opens OP_POWER at bucket 6500");
    }

    // ── non-shard3 ignores CPU bucket ──
    s.Game.shard = { name: "shard2" };
    ST.hasOpPowerPc = (r) => r.name === "W32N56";
    assert.equal(ST.isShard3MainBurnRoom(makeBurnRoom("W32N56", false, { n: 0 })), false, "isShard3MainBurnRoom false on shard2");
    {
        const pMain2 = { n: 0 };
        s.Game.time = 200001;
        s.Game.cpu.bucket = 2500;
        ST.tryProcessPower(makeBurnRoom("W32N56", true, pMain2));
        assert.equal(pMain2.n, 1, "shard2 burns at bucket 2500");
        s.Game.time = 200002;
        s.Game.cpu.bucket = 500;
        ST.tryProcessPower(makeBurnRoom("W32N56", true, pMain2));
        assert.equal(pMain2.n, 2, "shard2 still burns at bucket 500 (CPU bucket gate removed off shard3)");
    }
} finally {
    ST.hasOpPowerPc = origHasOp;
    ST.opPowerCycle = origCycle;
    ST.supplyBurnRooms = origSupply;
    ST.roomMassStoreCnt = origMassCnt;
    if (s.StationDefense && origDefense) s.StationDefense.conserving = origDefense;
    s.Game.shard = origGameShard;
}
console.log("test-shard3-power-bucket ok");
