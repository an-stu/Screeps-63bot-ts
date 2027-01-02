// Regression tests for shard3 low-bucket CPU guards:
// - MIN_CPU stretches economyInterval to 18/21t;
// - shard3 low bucket throttles idle factory planning (24t sleep + one getProduceType per tick);
// - keeper on a skipped-harvest tick early-returns without resolving link objects;
// - telemetry segment drops to 30t cadence under shard3 low bucket.
const assert = require('node:assert/strict');
const mock = require('./mock-sandbox.cjs');
const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
if (!Array.prototype.head) Object.defineProperty(Array.prototype, 'head', { value() { return this[0]; }, configurable: true });
const oldShard = s.Game.shard, oldCpu = s.Game.cpu, oldTime = s.Game.time, oldThrottle = s.taskDispatchThrottle;
s.taskDispatchThrottle = true;

// 1) economyInterval
s.Game.shard = { name: 'shard3' };
s.MIN_CPU = true;
s.Game.cpu = { bucket: 1800, limit: 20 };
assert.equal(s.StrategyHighLevel.economyInterval(), 18, 'MIN_CPU mid-low bucket 18t');
s.Game.cpu.bucket = 900;
assert.equal(s.StrategyHighLevel.economyInterval(), 21, 'MIN_CPU very low bucket 21t');
s.Game.cpu.bucket = 3500;
assert.equal(s.StrategyHighLevel.economyInterval(), 14, 'MIN_CPU higher bucket back to 14t');
s.MIN_CPU = false;
s.Game.cpu.bucket = 1800;
assert.equal(s.StrategyHighLevel.economyInterval(), 14, 'non-MIN_CPU unchanged 14t under 5000');

// 2) factory low bucket: one getProduceType per tick, 24t idle sleep
{
    const oldGet = s.StationFactory.getProduceType;
    let calls = 0;
    s.StationFactory.getProduceType = () => { calls++; return undefined; };
    const mkRoom = (name, hash) => ({
        name, hashCode: () => hash,
        factory: { level: 1, cooldown: 0, store: { getAllResTypeCount: () => 0 } },
        memory: { stationFactory: { stat: 'clear', lastCooldown: 0 } },
    });
    const r1 = mkRoom('R1', 1), r2 = mkRoom('R2', 2);
    s.Game.time = 2000;
    s.Game.cpu = { bucket: 1800, limit: 20 };
    s.StationFactory.exec(r1);
    s.StationFactory.exec(r2);
    assert.equal(calls, 1, 'only one factory plan call per low-bucket tick');
    assert.equal(r1.memory.stationFactory.lastCooldown, 2024, 'idle factory sleeps 24t on shard3 low bucket');
    assert.ok(r2.memory.stationFactory.lastCooldown > 2000, 'blocked factory reschedules');
    calls = 0;
    s.Game.time = 2100;
    s.Game.cpu.bucket = 4000;
    const r3 = mkRoom('R3', 3), r4 = mkRoom('R4', 4);
    s.StationFactory.exec(r3);
    s.StationFactory.exec(r4);
    assert.equal(calls, 2, 'normal bucket keeps per-room factory checks');
    assert.equal(r3.memory.stationFactory.lastCooldown, 2103, 'normal shard3 sleep remains 3t');
    s.StationFactory.getProduceType = oldGet;
}

// 3) keeper skipped-harvest tick early-return before link lookups
{
    const oldGet = s.Game.getObjectById;
    const oldStation = s.StationSources;
    const contPos = { isEqualTo: () => true, lookFor: () => [] };
    const srcPos = { isNearTo: () => true, roomName: 'K1' };
    const container = { id: 'cont1', pos: contPos, store: { getFreeCapacity: () => 100, getUsedCapacity: () => 100 } };
    const source = { id: 'src1', pos: srcPos, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300 };
    const link = { id: 'link1', store: { energy: 800, getUsedCapacity: () => 800 }, hits: 800, hitsMax: 800 };
    const station = { container: 'cont1', link: 'link1', lastPowerTime: 0, lastPowerLevel: 0 };
    s.Memory.rooms = s.Memory.rooms || {};
    s.Memory.rooms.K1 = { stationSources: { src1: station } };
    const lookups = [];
    s.Game.getObjectById = (id) => {
        lookups.push(id);
        return id === 'cont1' ? container : id === 'src1' ? source : id === 'link1' ? link : null;
    };
    const oldSkip = s.StationSources.skipKeeperHarvestForCpu;
    let skip = true;
    s.StationSources.skipKeeperHarvestForCpu = () => skip;
    const task = { taskName: 'harvestEnergyKeeper', roomName: 'K1', id: 'src1' };
    const creep = {
        room: { name: 'K1' }, pos: { x: 0, y: 0, roomName: 'K1', lookFor: () => [] },
        ticksToLive: 1502, // %3=2, %6=2: no maintenance/drop tick
        store: { getFreeCapacity: () => 100 },
        memory: { dontPullMe: false },
        headTask: () => task,
        harvest: () => { throw new Error('must be skipped'); },
        getPartCnt: () => 10, transfer: () => 0, withdraw: () => 0, repair: () => 0, build: () => 0,
    };
    s.Creep.prototype.harvestEnergyKeeper.call(creep);
    assert.ok(!lookups.includes('link1'), 'early return skips link lookup on skipped harvest tick');
    assert.equal(creep.memory.dontPullMe, true, 'dontPullMe refreshed');
    // due maintenance tick must still resolve the link and run maintenance path
    lookups.length = 0;
    creep.ticksToLive = 1500;
    s.Creep.prototype.harvestEnergyKeeper.call(creep);
    assert.ok(lookups.includes('link1'), 'due maintenance tick still resolves link');
    s.StationSources.skipKeeperHarvestForCpu = oldSkip;
    s.Game.getObjectById = oldGet;
}

// 4) telemetry segment cadence on shard3 low bucket
{
    s.Game.shard = { name: 'shard3' };
    s.Game.cpu = { bucket: 1800, limit: 20, getUsed: () => 1 };
    s.Game.rooms = {};
    s.Memory.codeHealth = {};
    s.Memory.stats = {};
    s.RawMemory = s.RawMemory || { segments: {} };
    s.RawMemory.segments = {};
    s.Game.time = 1001; // 1001%10 != 0 and 1001%30 != 0
    s.HelperTelemetrySegment.exec();
    assert.equal(s.RawMemory.segments[90], undefined, 'no segment write off low-bucket cadence');
    s.Game.time = 1020; // %30 == 0
    s.HelperTelemetrySegment.exec();
    assert.ok(typeof s.RawMemory.segments[90] === 'string' && s.RawMemory.segments[90].length > 0,
        'writes on 30t low-bucket cadence');
}

s.Game.shard = oldShard; s.Game.cpu = oldCpu; s.Game.time = oldTime; s.taskDispatchThrottle = oldThrottle;
console.log('test-shard3-cpu-guards ok');
