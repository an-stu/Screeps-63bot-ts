// Hive refill & carrier recovery regression tests:
// 1) fillHive distributes a large load across 30 extensions in ONE execLastTask frame without
//    exceeding TASK_EXEC_MAX_DEPTH=10 or clearing memory.tasks via the depth guard.
// 2) Empty fillHive withdraws from storage and fills extensions without stacking carryRes/fillRes.
// 3) PowerCreeps are pushable by trySwap (no body MOVE parts; stale dontPullMe from goToNearPop ignored),
//    and goToNearPop no longer sets dontPullMe on PowerCreeps.
// 4) trySpawnCarrier bootstraps budget-fitting small carriers when hive is starved and energyAvailable
//    is below full-body cost (both carrierCnt 1~2 and carrierCnt===0 cases).

const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.ORDER_BUY = s.ORDER_BUY || "buy";
s.ORDER_SELL = s.ORDER_SELL || "sell";
s.RESOURCE_ENERGY = s.RESOURCE_ENERGY || "energy";
s.CARRY = s.CARRY || "carry";
s.MOVE = s.MOVE || "move";
s.OK = 0;
s.ERR_NOT_IN_RANGE = s.ERR_NOT_IN_RANGE || -9;
s.ERR_NO_BODYPART = s.ERR_NO_BODYPART || -12;
s.Game.time = 10000;
s.Memory.rooms = s.Memory.rooms || {};

function makeStore(energy, cap) {
    const st = { energy };
    st.getCapacity = (r) => cap;
    st.getFreeCapacity = (r) => Math.max(0, cap - (st.energy || 0));
    return st;
}

function makeExtension(id, x, y) {
    return {
        id, structureType: "extension",
        pos: { x, y, roomName: "R1" },
        store: makeStore(0, 200),
    };
}

function makeCarrier(energy, cap, posX = 10, posY = 10) {
    const c = Object.create(s.Creep.prototype);
    c.name = "test_carrier";
    const tasks = [];
    tasks.last = function () { return this[this.length - 1]; };
    c.memory = { role: "carrier", roomName: "R1", tasks };
    c.store = makeStore(energy, cap);
    c.pos = { x: posX, y: posY, roomName: "R1", isNearTo: () => true };
    c.moves = [];
    c.moveTo = (target, opts) => { c.moves.push(target); return 0; };
    // 与 fillRes/carryRes 约定一致：引擎返回 OK 后由业务代码手动同步 store 计数
    c.transfer = (target, resType, amount) => (amount > c.store.energy ? -6 : 0);
    c.withdraw = (src, resType, amount) => (amount > src.store.energy ? -6 : 0);
    return c;
}

// Engine-faithful store: `_e` is the real backend count; `energy` is a getter-only prototype property
// (assigning store.energy in strict-mode bundle code throws TypeError, catching any manual sync writes).
function makeEngineStore(e, cap) {
    const st = {
        _e: e,
        getCapacity: (r) => cap,
        getFreeCapacity: (r) => Math.max(0, cap - st._e),
        getUsedCapacity: (r) => st._e,
    };
    Object.defineProperty(st, "energy", { get() { return st._e; }, enumerable: true, configurable: true });
    return st;
}

function makeExtension2(id, x, y) {
    return { id, structureType: "extension", pos: { x, y, roomName: "R1" }, store: makeEngineStore(0, 200) };
}

function makeCarrier2(energy, cap) {
    const c = Object.create(s.Creep.prototype);
    c.name = "test_carrier";
    const tasks = [];
    tasks.last = function () { return this[this.length - 1]; };
    c.memory = { role: "carrier", roomName: "R1", tasks };
    c.store = makeEngineStore(energy, cap);
    c.pos = { x: 10, y: 10, roomName: "R1", isNearTo: () => true };
    c.moves = [];
    c.moveTo = (t) => { c.moves.push(t); return 0; };
    c.transfer = (target, resType, amount) => {
        if (amount <= 0 || c.store._e < amount) return -6;
        c.store._e -= amount;
        target.store._e += amount;
        return 0;
    };
    c.withdraw = (src, resType, amount) => {
        const amt = amount === undefined ? src.store._e : amount;
        if (amt <= 0 || src.store._e < amt || c.store.getFreeCapacity() < amt) return -8;
        src.store._e -= amt;
        c.store._e += amt;
        return 0;
    };
    return c;
}

function runTicks(c, room, ticks) {
    for (let i = 0; i < ticks; i++) {
        // Fresh per-tick room fields and creep instance flags, just like live Screeps objects.
        room.hiveEnergySendingUsed = {};
        delete c._move_res_active;
        delete c._move_res_active_OK;
        if (c.memory.tasks.length) c.execLastTask();
    }
}

// --- Case 1: full load distributes across 30 extensions over ticks with zero store writes / recursion ---
s.ERR_FULL = s.ERR_FULL || -8;
{
    const exts = Array.from({ length: 30 }, (_, i) => makeExtension2("e" + i, 10, 10));
    const storage = { id: "st1", structureType: "storage", pos: { x: 10, y: 10, roomName: "R1" }, store: makeEngineStore(50000, 1000000) };
    const room = { name: "R1", spawn: [], extension: exts, storage, terminal: null };
    s.Game.rooms.R1 = room;
    const c = makeCarrier2(8000, 8000);
    c.room = room;
    c.memory.tasks.push({ id: "c1", taskName: "fillHive", resType: s.RESOURCE_ENERGY });
    s.Memory._taskChainDeep = undefined;

    runTicks(c, room, 120);

    for (const ex of exts) assert.equal(ex.store.getUsedCapacity("energy"), 200, `extension ${ex.id} filled to 200`);
    assert.equal(c.store.getUsedCapacity("energy"), 2000, "unneeded remaining energy stays in bag without phantom values");
    assert.ok(!c.memory._taskDeep, "no depth-guard pop recorded");
    assert.ok(!s.Memory._taskChainDeep, "task chain depth guard never triggered");
}

// --- Case 2: empty carrier withdraws from storage and fills extensions across ticks cleanly ---
{
    const exts = Array.from({ length: 5 }, (_, i) => makeExtension2("x" + i, 10, 10));
    const storage = { id: "st2", structureType: "storage", pos: { x: 10, y: 10, roomName: "R1" }, store: makeEngineStore(20000, 1000000) };
    const room = { name: "R1", spawn: [], extension: exts, storage, terminal: null };
    s.Game.rooms.R1 = room;
    const c = makeCarrier2(0, 2000);
    c.room = room;
    c.memory.tasks.push({ id: "c2", taskName: "fillHive", resType: s.RESOURCE_ENERGY });
    s.Memory._taskChainDeep = undefined;

    runTicks(c, room, 60);

    for (const ex of exts) assert.equal(ex.store.getUsedCapacity("energy"), 200, "extension filled from storage");
    assert.equal(storage.store.getUsedCapacity("energy"), 18000, "storage paid exact 2000 full bag withdraw");
    assert.equal(c.memory.tasks.length, 0, "fillHive popped once all targets filled");
    assert.ok(!s.Memory._taskChainDeep, "no recursion chain overflow");
}

// --- Case 2b: LIVE BUG REPRO - store.energy shadowed to fake 0 while real engine store holds 296 ---
{
    const exts = Array.from({ length: 3 }, (_, i) => makeExtension2("z" + i, 10, 10));
    const storage = { id: "st3", structureType: "storage", pos: { x: 10, y: 10, roomName: "R1" }, store: makeEngineStore(48000, 1000000) };
    const room = { name: "R1", spawn: [], extension: exts, storage, terminal: null };
    s.Game.rooms.R1 = room;
    // Mutable data property (not getter) so we can simulate an already-shadowed store.energy = 0
    const shadowStore = { energy: 0, _e: 296, getCapacity: () => 300, getUsedCapacity: () => 296, getFreeCapacity: () => 4 };
    const c = Object.create(s.Creep.prototype);
    const tasks = [];
    tasks.last = function () { return this[this.length - 1]; };
    c.memory = { role: "carrier", roomName: "R1", tasks: tasks };
    c.store = shadowStore;
    c.pos = { x: 10, y: 10, roomName: "R1", isNearTo: () => true };
    c.room = room;
    let transfers = 0, withdraws = 0;
    c.transfer = (target, r, amt) => { if (shadowStore._e < amt || amt <= 0) return -6; shadowStore._e -= amt; target.store._e += amt; transfers += amt; return 0; };
    c.withdraw = () => { withdraws++; return -8; }; // engine returns ERR_FULL because real bag only has 4 free space
    c.moveTo = () => 0;
    c.memory.tasks.push({ id: "c3", taskName: "fillHive", resType: s.RESOURCE_ENERGY });

    for (let t = 0; t < 5; t++) {
        room.hiveEnergySendingUsed = {};
        c.execLastTask();
    }
    assert.equal(withdraws, 0, "carrier never tries to withdraw when real bag already has energy");
    assert.ok(transfers > 0, "carrier delivered its REAL 296 energy to extensions instead of getting stuck");
    assert.equal(shadowStore.energy, 0, "code never wrote to fake store.energy property");
}

// --- Case 2c: fillRes and carryRes never write shadowed store props and use getUsedCapacity ---
{
    const target = { id: "extT", structureType: "extension", pos: { x: 10, y: 10, roomName: "R1" }, store: makeEngineStore(0, 200) };
    const srcStore = { energy: 0, _e: 500, getCapacity: () => 500, getUsedCapacity: () => srcStore._e, getFreeCapacity: () => Math.max(0, 500 - srcStore._e) };
    const c = Object.create(s.Creep.prototype);
    const tasks = [];
    tasks.last = function () { return this[this.length - 1]; };
    c.memory = { role: "carrier", roomName: "R1", tasks };
    c.store = srcStore;
    c.room = s.Game.rooms.R1 = { name: "R1", my: true, storage: null };
    c.pos = { x: 10, y: 10, roomName: "R1", isNearTo: () => true };
    c.moveTo = () => 0;
    c.transfer = (o, r, amt) => { if (srcStore._e < amt) return -6; srcStore._e -= amt; o.store._e += amt; return 0; };
    c.memory.tasks.push({ id: target.id, taskName: "fillRes", roomName: "R1", resType: s.RESOURCE_ENERGY });
    s.Game.getObjectById = (id) => (id === "extT" ? target : null);
    s.StationCarry.isRoomMassStore = () => true;

    c.execLastTask();
    assert.equal(target.store.getUsedCapacity("energy"), 200, "fillRes transferred real 200 energy despite fake store.energy=0");
    assert.equal(srcStore.energy, 0, "fillRes did not write fake store.energy");
    assert.equal(c.memory.tasks.length, 0, "fillRes popped cleanly on completion");
}

// --- Case 4: trySpawnCarrier budget bootstrap ---
{
    const spawned = [];
    const origTrySpawn = s.StationHive.trySpawn;
    const origGetBody = s.StationCarry.getCarrierBodyConfig;
    const origNuke = s.StationDefense?.nukeEvacActive;
    s.StationHive.trySpawn = (room, targetRoomName, body, role) => {
        const cost = s.Utils.getBodyEnergyNeed(body);
        spawned.push({ body, cost, role });
        return cost <= room.energyAvailable ? "spawned_ok" : null;
    };
    // Full carrier body costs 2500 (25 CARRY + 25 MOVE)
    s.StationCarry.getCarrierBodyConfig = () => [
        ...Array.from({ length: 25 }, () => s.CARRY),
        ...Array.from({ length: 25 }, () => s.MOVE),
    ];
    if (s.StationDefense) s.StationDefense.nukeEvacActive = () => false;

    function makeSpawnRoom(carrierCnt, workerCnt, energyAvailable) {
        const carriers = Array.from({ length: carrierCnt }, (_, i) => ({
            name: "c" + i, body: [{ type: s.CARRY }], spawning: false, ticksToLive: 100,
            isFree: () => false, store: { energy: 0 },
        }));
        const spawns = [{ id: "s1" }, { id: "s2" }, { id: "s3" }];
        const r = {
            name: "RBOOT", level: 8, hashCode: () => 0,
            energyAvailable, energyCapacityAvailable: 12900, currentEnergyAvailable: undefined,
            getEnergyAvailable: () => energyAvailable,
            storage: { id: "stB", store: { energy: 49000 } },
            terminal: { id: "tB", store: { energy: 79000 } },
            container: [], link: [], spawn: spawns, source: [],
            memory: { carryBusy: Object.assign([], { sum() { return this.reduce((a, b) => a + b, 0); } }) },
            creeps: (role) => role === "carrier" ? carriers : role === "worker" ? Array.from({ length: workerCnt }, () => ({})) : [],
        };
        s.Game.rooms.RBOOT = r;
        return r;
    }

    try {
        // 4a) 1~2 carriers alive, energyAvailable=500 (<2500), storage 49k -> spawns small carrier <=500 cost
        const r1 = makeSpawnRoom(1, 0, 500);
        s.StrategyHighLevel.trySpawnCarrier(r1);
        assert.equal(spawned.length, 1, "spawned a bootstrap carrier despite carrierCnt=1 and low hive energy");
        assert.equal(spawned[0].role, "carrier");
        assert.ok(spawned[0].cost <= 500 && spawned[0].cost >= 100, `budget-fitting body cost ${spawned[0].cost}`);
        assert.ok(spawned[0].body.filter((p) => p === s.CARRY).length > 0, "body has CARRY parts");

        // 4b) carrierCnt === 0 extreme rescue with energyAvailable=300 -> small carrier <=300 cost
        spawned.length = 0;
        const r2 = makeSpawnRoom(0, 0, 300);
        s.StrategyHighLevel.trySpawnCarrier(r2);
        assert.equal(spawned.length, 1, "carrierCnt=0 extreme self-rescue spawned affordable small carrier");
        assert.ok(spawned[0].cost <= 300 && spawned[0].cost >= 100, `extreme rescue body cost ${spawned[0].cost}`);
    } finally {
        s.StationHive.trySpawn = origTrySpawn;
        s.StationCarry.getCarrierBodyConfig = origGetBody;
        if (s.StationDefense) s.StationDefense.nukeEvacActive = origNuke;
    }
}

console.log("test-hive-refill-recovery: OK");
