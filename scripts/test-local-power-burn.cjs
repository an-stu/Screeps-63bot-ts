// Non-shard3 (shard2 etc.) local power burn spec (user 2026-12-30):
// - no centralized burning, no cross-room supplyBurnRooms transfers, no CPU bucket check;
// - burn ONLY when power AND energy are abundant (hysteresis: start storage E>=150k & mass power>=5000,
//   sustain until storage E<100k or mass power<=3000 keep reserve), protecting room economy energy;
// - fill gate is identical to burn gate; shard3 centralized gates unchanged.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const ST = s.StationCarry;
const PWR_OP = s.PWR_OPERATE_POWER || 16;
const RATIO = s.POWER_SPAWN_ENERGY_RATIO || 50;

assert.equal(s.Game.shard.name, "shard2", "test runs under non-shard3 shard");

function makeLocalRoom(name, storageEnergy, storagePower, termPower = 3000, psPower = 100, psEnergy = 5000) {
    const st = { energy: storageEnergy, power: storagePower, ops: 3000 };
    st.getUsedCapacity = (r) => st[r] || 0;
    const tm = { energy: 50000, power: termPower, ops: 3000 };
    tm.getUsedCapacity = (r) => tm[r] || 0;
    const sent = [];
    const calls = [];
    const psStore = {
        energy: psEnergy, power: psPower,
        getFreeCapacity: (r) => (r === s.RESOURCE_POWER ? Math.max(0, 100 - psStore.power) : Math.max(0, 5000 - psStore.energy)),
        getCapacity: (r) => (r === s.RESOURCE_POWER ? 100 : 5000),
    };
    const rm = {
        name, level: 8, my: true, memory: {},
        storage: { id: "st_" + name, my: true, pos: { roomName: name, x: 24, y: 25 }, store: st },
        terminal: {
            id: "tm_" + name, my: true, pos: { roomName: name, x: 26, y: 25 }, store: tm, cooldown: 0,
            getFreeCapacity: () => 50000,
            send(...args) { sent.push(args); return s.OK; },
        },
        powerSpawn: {
            id: "ps_" + name, my: true, pos: { roomName: name, x: 25, y: 24 }, effects: [], cooldown: 0, store: psStore,
            processPower() {
                const fx = rm.powerSpawn.effects.find((e) => e.power === PWR_OP && e.ticksRemaining > 0);
                const amount = fx ? 1 + (s.POWER_INFO[PWR_OP].effect[fx.level - 1] || 0) : 1;
                if (psStore.power < amount || psStore.energy < amount * RATIO) return s.ERR_NOT_ENOUGH_RESOURCES;
                psStore.power -= amount;
                psStore.energy -= amount * RATIO;
                calls.push([s.Game.time, amount]);
                return s.OK;
            },
        },
        _sent: sent, _calls: calls,
    };
    return rm;
}

const origConserving = s.StationDefense.conserving;
const origRoomCreeps = {};
let t = 500000;
s.StationDefense.conserving = () => false;
s.Memory.marketSettings = {};

try {
    // 1. Abundant power+energy -> burns locally even at very low CPU bucket and without OP_POWER fx / PC.
    {
        const r = makeLocalRoom("E34S29", 240000, 50000, 3000);
        s.Game.rooms = { E34S29: r };
        s.Game.cpu.bucket = 1200; // below every legacy threshold (2000/3000/6000)
        for (let i = 0; i < 50; i++) {
            t += 1;
            s.Game.time = t;
            ST.tryProcessPower(r);
            ST.tryProcessPower(r); // same-tick second call must be deduped
        }
        assert.equal(r._calls.length, 50, "burns exactly once per tick over 50 ticks at bucket 1200 with no fx and no PC");
        assert.equal(r._sent.length, 0, "no cross-room terminal.send shipping for centralized burn");
        assert.equal(r.powerSpawn.store.power, 100 - 50, "powerSpawn consumed 50 power");
        assert.equal(r.powerSpawn.store.energy, 5000 - 50 * RATIO, "powerSpawn consumed 50*50 energy");
        assert.equal(r.memory.burnTask, undefined, "no centralized burnTask created on shard2");
        assert.equal(r.memory.localPowerBurn, true, "localPowerBurn hysteresis state on");
    }

    // 2. Energy guard: storage energy below open threshold (150k) must NOT start burning even with abundant power.
    {
        const r = makeLocalRoom("E41S19", 90000, 170000, 3000); // live shard2 low-energy room profile
        for (let i = 0; i < 20; i++) {
            t += 1;
            s.Game.time = t;
            ST.tryProcessPower(r);
        }
        assert.equal(r._calls.length, 0, "room with storage energy 90k does NOT burn");
        assert.equal(r.powerSpawn.store.power, 100, "powerSpawn power untouched when not burning");
    }

    // 3. Hysteresis: start at >=150k, keep burning between 100k..150k, stop below 100k; resume once >=150k.
    {
        const r = makeLocalRoom("E51S29", 150000, 40000, 3000);
        s.Game.time = ++t;
        ST.tryProcessPower(r);
        assert.equal(r._calls.length, 1, "starts at storage energy == 150000");

        r.storage.store.energy = 130000;
        s.Game.time = ++t;
        ST.tryProcessPower(r);
        assert.equal(r._calls.length, 2, "keeps burning at 130k inside hysteresis band");

        r.storage.store.energy = 99999;
        s.Game.time = ++t;
        ST.tryProcessPower(r);
        assert.equal(r._calls.length, 2, "stops burning below 100k energy floor");

        r.storage.store.energy = 140000;
        s.Game.time = ++t;
        ST.tryProcessPower(r);
        assert.equal(r._calls.length, 2, "does NOT immediately restart at 140k until back above open line 150k");

        r.storage.store.energy = 155000;
        s.Game.time = ++t;
        ST.tryProcessPower(r);
        assert.equal(r._calls.length, 3, "restarts once storage energy recovers to >=150k");
    }

    // 4. Power guard: needs >=5000 total mass-store power (incl. 3000 terminal baseline) to start; stops at <=3000 reserve.
    {
        const r = makeLocalRoom("LowPower", 200000, 1000, 3000); // mass power = 4000 (< 5000)
        s.Game.time = ++t;
        ST.tryProcessPower(r);
        assert.equal(r._calls.length, 0, "mass power 4000 (only 1000 surplus over 3000 keep) does NOT start burn");

        r.storage.store.power = 2000; // mass power = 5000
        s.Game.time = ++t;
        ST.tryProcessPower(r);
        assert.equal(r._calls.length, 1, "mass power 5000 (2000 surplus) starts burn");

        // Simulate local stock depleting down to 3000 reserve (powerSpawn itself also holds some).
        r.storage.store.power = 0;
        r.terminal.store.power = 0;
        r.powerSpawn.store.power = 3000; // massStoreCnt counts storage+terminal only -> 0
        s.Game.time = ++t;
        ST.tryProcessPower(r);
        assert.equal(r._calls.length, 1, "stops burning when mass-store power drops to/below 3000 reserve");
    }

    // 5. Only powerSpawn's own buffer matters for each shot; missing fx burns 1/tick, active fx burns via engine wrapper.
    {
        const r = makeLocalRoom("E48S19", 200000, 60000, 3000, 20, 1000);
        r.powerSpawn.effects = [{ power: PWR_OP, level: 5, ticksRemaining: 500 }]; // 1+5 = 6 per call
        s.Game.cpu.bucket = 10;
        s.Game.time = ++t;
        ST.tryProcessPower(r);
        assert.equal(r._calls.length, 1);
        assert.equal(r._calls[0][1], 6, "OP_POWER L5 fx burns 6 power per shot");
        assert.equal(r.powerSpawn.store.power, 14);
        assert.equal(r.powerSpawn.store.energy, 1000 - 300);

        // 2 shots left on powerSpawn (14 -> 12 -> 6 -> 0 after 3 shots), energy sufficient: burns until powerSpawn buffer < 6.
        for (let i = 0; i < 5; i++) {
            s.Game.time = ++t;
            ST.tryProcessPower(r);
        }
        assert.equal(r.powerSpawn.store.power, 2, "stops processPower cleanly when powerSpawn buffer cannot cover fx amount");
    }

    // 6. StationDefense.conserving still blocks local burn on shard2 (siege/nuke energy safety preserved).
    {
        const r = makeLocalRoom("SiegeRoom", 300000, 100000, 3000);
        s.StationDefense.conserving = () => true;
        s.Game.time = ++t;
        ST.tryProcessPower(r);
        assert.equal(r._calls.length, 0, "conserving mode still suppresses power burning on shard2");
        s.StationDefense.conserving = () => false;
    }

    // 7. Fill gate and burn gate are strictly identical on non-shard3 (no dead-zone, no idle-room carrier waste).
    {
        // Allowed room with partially drained powerSpawn -> fill tasks generated (energy + power).
        const r = makeLocalRoom("FillYes", 200000, 60000, 3000, 20, 2000);
        s.Game.rooms = { FillYes: r };
        s.Game.time = ++t;
        s.Game.powerCreeps = {}; // no OpPower PC at all
        const tasks = ST.generatorFillPowerSpawnTask(r, true);
        assert.ok(tasks.length >= 3, "burn-allowed room generates fillAllTask + power carry + energy carry tasks");
        assert.ok(r._calls.length >= 1, "generatorFillPowerSpawnTask also drives burning");

        // Energy not abundant (80k): even if powerSpawn energy is 0 and power 0, no fill and no burn.
        const rLow = makeLocalRoom("FillNoE", 80000, 100000, 3000, 0, 0);
        s.Game.rooms.FillNoE = rLow;
        s.Game.time = ++t;
        const lowTasks = ST.generatorFillPowerSpawnTask(rLow, true);
        assert.equal(lowTasks.length, 0, "low-energy room gets zero powerSpawn refill tasks");
        assert.equal(rLow._calls.length, 0, "low-energy room gets zero burn calls");

        // Power below 5000 start line (mass power 3500): no fill, no burn even with plenty energy.
        const rLowP = makeLocalRoom("FillNoP", 200000, 500, 3000, 0, 0);
        s.Game.rooms.FillNoP = rLowP;
        s.Game.time = ++t;
        const lowPTasks = ST.generatorFillPowerSpawnTask(rLowP, true);
        assert.equal(lowPTasks.length, 0, "low-power-surplus room gets zero powerSpawn refill tasks");
        assert.equal(rLowP._calls.length, 0, "low-power-surplus room gets zero burn calls");
    }

    // 8. shard3 centralized behavior is NOT affected by localPowerBurnEnabled (still respects bucket 3000 gate).
    {
        s.Game.shard = { name: "shard3", ptr: false };
        const r3 = makeLocalRoom("E49S31", 200000, 100000, 3000, 100, 5000);
        r3.powerSpawn.effects = [{ power: PWR_OP, level: 3, ticksRemaining: 900 }];
        s.Game.powerCreeps = {
            P_OP: { name: "P_OP", ticksToLive: 1500, room: r3, pos: { roomName: "E49S31" }, memory: { roomName: "E49S31" }, powers: { [PWR_OP]: { level: 3, cooldown: 0 } } },
        };
        s.Game.rooms = { E49S31: r3 };
        s.Game.cpu.bucket = 2500; // mainBurn needs >3000 -> must pause on shard3 even though energy/power plentiful
        s.Game.time = ++t;
        ST.tryProcessPower(r3);
        assert.equal(r3._calls.length, 0, "shard3 main burn room still pauses at bucket 2500 (concentrated spec unchanged)");
        s.Game.cpu.bucket = 3500;
        s.Game.time = ++t;
        ST.tryProcessPower(r3);
        assert.equal(r3._calls.length, 1, "shard3 main burn room burns at bucket 3500 with fx");
        s.Game.shard = { name: "shard2", ptr: false };
    }
} finally {
    s.StationDefense.conserving = origConserving;
}

console.log("test-local-power-burn ok");
