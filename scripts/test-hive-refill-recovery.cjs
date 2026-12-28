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

// --- Case 1: large 8000-energy load fills 30 extensions in one pass, no task-chain depth overflow ---
{
    const exts = Array.from({ length: 30 }, (_, i) => makeExtension("e" + i, 10 + (i % 5), 10 + Math.floor(i / 5)));
    const storage = { id: "st1", structureType: "storage", pos: { x: 10, y: 10, roomName: "R1" }, store: makeStore(50000, 1000000) };
    const room = {
        name: "R1", spawn: [], extension: exts, storage, terminal: null,
    };
    s.Game.rooms.R1 = room;
    const c = makeCarrier(8000, 8000);
    c.room = room;
    c.memory.tasks.push({ id: "c1", taskName: "fillHive", resType: s.RESOURCE_ENERGY });
    s.Memory._taskChainDeep = undefined;

    c.execLastTask();

    for (const ex of exts) assert.equal(ex.store.energy, 200, `extension ${ex.id} filled`);
    assert.equal(c.store.energy, 2000, "remaining energy kept in bag");
    assert.equal(c.memory.tasks.length, 0, "fillHive popped cleanly after hive full/reserved");
    assert.ok(!c.memory._taskDeep, "no depth-guard pop recorded");
    assert.ok(!s.Memory._taskChainDeep, "task chain depth guard never triggered");
}

// --- Case 2: empty carrier withdraws from storage and fills extensions in one frame ---
{
    const exts = Array.from({ length: 5 }, (_, i) => makeExtension("x" + i, 10, 10));
    const storage = { id: "st2", structureType: "storage", pos: { x: 10, y: 10, roomName: "R1" }, store: makeStore(20000, 1000000) };
    const room = { name: "R1", spawn: [], extension: exts, storage, terminal: null };
    s.Game.rooms.R1 = room;
    const c = makeCarrier(0, 2000);
    c.room = room;
    c.memory.tasks.push({ id: "c2", taskName: "fillHive", resType: s.RESOURCE_ENERGY });
    s.Memory._taskChainDeep = undefined;

    c.execLastTask();

    for (const ex of exts) assert.equal(ex.store.energy, 200, "extension filled after same-frame storage withdraw");
    assert.equal(storage.store.energy, 18000, "storage withdrew 2000 full load");
    assert.equal(c.store.energy, 1000, "1000 energy left in bag after filling 5 extensions");
    assert.equal(c.memory.tasks.length, 0, "clean pop, no leftover stacked tasks");
    assert.ok(!s.Memory._taskChainDeep, "no recursion chain overflow");
}

// --- Case 3: PowerCreep is pushable and goToNearPop clears stale dontPullMe ---
{
    const pc = {
        my: true, name: "P13", powers: {}, usePower: () => 0,
        memory: { role: "OPF", dontPullMe: true, tasks: Object.assign([{ taskName: "goToNearPop", x: 11, y: 6, roomName: "R1" }], { last() { return this[this.length - 1]; } }) },
        pos: { x: 10, y: 6, roomName: "R1", isNearTo: () => true },
        body: undefined,
        moved: null,
        move: (dir) => { pc.moved = dir; return 0; },
        popTask: s.Creep.prototype.popTask,
        execLastTask() { return this; },
    };
    assert.equal(s.BetterMove.unpushableForSwap(pc), false, "PowerCreep is pushable despite body/dontPullMe");

    // goToNearPop clears dontPullMe on PowerCreep
    pc.goToNearPop = s.Creep.prototype.goToNearPop;
    pc.goToNearPop();
    assert.equal(pc.memory.dontPullMe, false, "goToNearPop cleared PowerCreep dontPullMe");
    assert.equal(pc.memory.tasks.length, 0, "goToNearPop popped task on arrival");

    // trySwap pushes the PC off the target tile
    const pos = { x: 10, y: 6, roomName: "R1" };
    const roomMock = {
        lookForAt: (type, x, y) => (type === s.LOOK_CREEPS || type === "creep") ? [] : (x === 10 && y === 6 ? [pc] : []),
    };
    // trySwap calls lookForAt(LOOK_CREEPS, pos) and lookForAt(LOOK_POWER_CREEPS, pos)
    roomMock.lookForAt = (type, p, y) => {
        if (type === s.LOOK_POWER_CREEPS || type === "powerCreep") return (p === 10 || (p && p.x === 10)) ? [pc] : [pc];
        return [];
    };
    const carrier = { pos: { x: 9, y: 7, roomName: "R1" }, room: roomMock, my: true, name: "c_push" };
    const dirBefore = pc.moved;
    const rc = s.BetterMove.trySwap(carrier, pos, true, true);
    assert.equal(rc, 0, "trySwap succeeded on PowerCreep");
    assert.ok(pc.moved !== null && pc.moved !== dirBefore, "PowerCreep received a native move aside");
    assert.ok(pc.moved >= 1 && pc.moved <= 8, "direction valid");

    // Regular civilian creep with dontPullMe is still not pushable
    const npcCreep = { my: true, memory: { role: "carrier", dontPullMe: true }, body: [{ type: s.MOVE }], fatigue: 0 };
    assert.equal(s.BetterMove.unpushableForSwap(npcCreep), true, "dontPullMe creep still protected");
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
