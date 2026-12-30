// Cross-shard haul full-load & single-courier concurrency spec (user 2026-12-30):
// - 一趟一定搬满（整批 1250），跨 terminal+storage 凑满才出发，绝不发 262/884 这种零头；
// - 只取 reserve 以上富余（溢出搬）；源房富余不够整批时不装零头、不空孵等货爬，超时空车退役；
// - courierCap 默认 1，pro.exec 一次只派一只爬（不同资源也不并发）。
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const SUP = s.StrategyCrossShardSupply;
const HAUL = s.StrategyCrossShardHaul;
const SUPPLY_KEY = "supply:";

function makeStore(init, capPerType = 1250, totalCap = 1250) {
    const store = Object.assign({}, init);
    store.getCapacity = () => totalCap;
    store.getFreeCapacity = (res) => res ? Math.max(0, capPerType - (store[res] || 0)) : Math.max(0, totalCap - store.getUsedCapacity());
    store.getUsedCapacity = (res) => {
        if (res) return store[res] || 0;
        return Object.keys(store).filter((k) => typeof store[k] === "number").reduce((n, k) => n + store[k], 0);
    };
    return store;
}

function makeSourceRoom(name, res, termCnt, storCnt) {
    const termStore = { energy: 100000, [res]: termCnt };
    termStore.getFreeCapacity = (r) => (r ? 200000 - (termStore[r] || 0) : 100000);
    const storStore = { energy: 200000, [res]: storCnt };
    storStore.getFreeCapacity = (r) => (r ? 1000000 - (storStore[r] || 0) : 800000);
    const room = {
        name, my: true, level: 8, energyAvailable: 10000, spawnFailure: false,
        terminal: { id: "tm_" + name, my: true, store: termStore, isActive: () => true, pos: { roomName: name, x: 20, y: 20 } },
        storage: { id: "st_" + name, store: storStore, pos: { roomName: name, x: 22, y: 20 } },
        spawn: [{ id: "sp_" + name, spawning: null, isActive: () => true, pos: { roomName: name, x: 24, y: 20 } }],
    };
    return room;
}

function makeHauler(name, room, res, jobKey, supplyFlag) {
    const store = makeStore({});
    const creep = Object.create(s.Creep.prototype);
    creep.name = name;
    creep.memory = { role: "crossShardHauler", roomName: room.name, tasks: [] };
    creep.ticksToLive = 1400;
    creep.store = store;
    Object.defineProperty(creep, "room", { configurable: true, get() { return s.Game.rooms[this.pos.roomName] || room; } });
    creep.pos = { roomName: room.name, x: 20, y: 20, isNearTo: (t) => Math.max(Math.abs(creep.pos.x - t.pos.x), Math.abs(creep.pos.y - t.pos.y)) <= 1 };
    creep.moveTo = (target) => { creep.pos.x = target.pos.x; creep.pos.y = target.pos.y; creep.pos.roomName = target.pos.roomName || creep.pos.roomName; return 0; };
    creep.goTo = (target) => { creep.pos.roomName = target.roomName || room.name; creep.pos.x = target.x || 25; creep.pos.y = target.y || 25; return 0; };
    creep.withdraw = (source, r, amount) => {
        const have = source.store[r] || 0;
        const take = Math.min(have, amount, store.getFreeCapacity(r));
        if (take <= 0) return s.ERR_NOT_ENOUGH_RESOURCES;
        source.store[r] = have - take;
        store[r] = (store[r] || 0) + take;
        return s.OK;
    };
    creep.transfer = (target, r, amount) => {
        const have = store[r] || 0;
        const take = Math.min(have, amount === undefined ? have : amount);
        store[r] = have - take;
        target.store[r] = (target.store[r] || 0) + take;
        return s.OK;
    };
    creep._retired = false;
    creep._loadsAtDeliver = [];
    creep._everCarried = 0;
    const rawAddTask = creep.addTask.bind(creep);
    creep.addTask = (task) => {
        if (creep._inAdd) return rawAddTask(task);
        creep._inAdd = true;
        try {
            const arr = Array.isArray(task) ? task : [task];
            if (arr.some((x) => x && x.taskName === "crossShardHaulDeliver")) {
                creep._loadsAtDeliver.push(store.getUsedCapacity());
            }
            return rawAddTask(task);
        } finally {
            creep._inAdd = false;
        }
    };
    // Safe single-task dispatcher: never runs moveCrossShardByPath / recycle bodies on the mock.
    creep.execLastTask = function () {
        const t = this.lastTask();
        if (!t) return this;
        if (t.taskName === "crossShardHaulRestock") this.crossShardHaulRestock();
        else if (t.taskName === "crossShardHaulRetire") this._retired = true;
        this._everCarried = Math.max(this._everCarried, this.store.getUsedCapacity());
        return this;
    };
    const route = [{ shard: "shard3", roomName: "E50S30", x: 15, y: 5 }];
    creep.memory.tasks = [{
        taskName: "crossShardHaulRestock", jobKey, resType: res, supply: supplyFlag,
        originShard: "shard3", targetShard: "shard2", targetRoom: "E51S29",
        returnRoom: "E50S30", originRoom: "E50S30", path: route,
    }];
    return creep;
}

function runUntilLeftOrRetired(s, creep, maxTicks = 400) {
    for (let i = 0; i < maxTicks; i++) {
        s.Game.time += 1;
        creep.execLastTask();
        if (creep._retired) return { outcome: "retire", load: creep.store.getUsedCapacity(), ticks: i + 1, names: creep.memory.tasks.map((t) => t.taskName) };
        if (!creep.memory.tasks.some((t) => t.taskName === "crossShardHaulRestock")) {
            return { outcome: "left-restock", load: creep.store.getUsedCapacity(), ticks: i + 1, names: creep.memory.tasks.map((t) => t.taskName) };
        }
    }
    return { outcome: "still-waiting", load: creep.store.getUsedCapacity(), ticks: maxTicks, names: creep.memory.tasks.map((t) => t.taskName) };
}

const origShard = s.Game.shard;
const origRooms = s.Game.rooms;
const origCreeps = s.Game.creeps;
const origHauls = s.Memory.crossShardHauls;
const origSupply = s.Memory.crossShardSupply;
const origMaxInflight = s.Memory.crossShardHaulMaxInFlight;
const origThrottle = s.taskDispatchThrottle;
const origTrySpawn = s.StationHive.trySpawn;
const origLoadLimit = SUP.loadLimit;
const origShardData = s.ManagerCrossShard.shardData;
const origRoutes = s.ManagerCrossShard.getPortalRoute || null;
void origRoutes;

try {
    // 0. courierCap default is 1; explicit override still works within bounds.
    s.Game.shard = { name: "shard3", ptr: false };
    delete s.Memory.crossShardHaulMaxInFlight;
    assert.equal(SUP.courierCap(), 1, "default courierCap is 1 (one courier at a time, was 6)");
    s.Memory.crossShardHaulMaxInFlight = 3;
    assert.equal(SUP.courierCap(), 3, "explicit override to 3 still honored");
    s.Memory.crossShardHaulMaxInFlight = 99;
    assert.equal(SUP.courierCap(), 6, "override clamped to MAX_COURIERS=6");
    delete s.Memory.crossShardHaulMaxInFlight;

    // 1. Split stock across terminal (700) and storage (600): neither holds 1250 alone, room has 1300 -> loads FULL 1250.
    {
        const room = makeSourceRoom("E49S31", "zynthium_bar", 700, 600);
        s.Game.rooms = { E49S31: room };
        const job = {
            supply: true, lifetime: true, batch: 1250, reserve: 0, sourceRoom: "E49S31", targetRoom: "E51S29",
            targetShard: "shard2", returnRoom: "E50S30", path: [{ shard: "shard3", roomName: "E50S30", x: 15, y: 5 }],
            enabled: true, delivered: 0, done: false, inFlight: {},
        };
        s.Memory.crossShardHauls = { "supply:zynthium_bar": job };
        s.Memory.crossShardSupply = { enabled: true, history: [] };
        const creep = makeHauler("H_split", room, "zynthium_bar", "supply:zynthium_bar", true);
        job.inFlight[creep.name] = { amount: 0, tick: s.Game.time, at: Date.now(), lifecycleDelivered: 0 };
        s.Game.creeps = { [creep.name]: creep };
        // Terminal & storage placed 2 tiles apart: creep starts adjacent to terminal only, must walk to storage for rest.
        // Stub loadLimit -> full batch (intel not needed for load-path unit test).
        SUP.loadLimit = () => 1250;
        s.ManagerCrossShard.addCrossShardRequest = () => {};

        const r = runUntilLeftOrRetired(s, creep, 30);
        assert.equal(r.outcome, "left-restock", "split terminal+storage load completes and leaves restock");
        assert.deepEqual(creep._loadsAtDeliver, [1250], "departed exactly once with exactly 1250 load");
        assert.equal(creep.store.zynthium_bar, 1250, "loaded FULL 1250 across terminal(700) + storage(550)");
        assert.equal(room.storage.store.zynthium_bar, 50, "remaining 50 left in storage (700->0 terminal, 600->50 storage)");
        assert.ok(r.names.includes("crossShardHaulDeliver") && r.names.includes("moveCrossShardByPath"), "pushed deliver+travel tasks once full");
    }

    // 2. Live reproduction: tiny shortage 262 & surplus above reserve only 262 -> NEVER load or ship 262; retires empty after wait.
    {
        const res = "zynthium_bar";
        // reserve 1500, total stock 1762 -> surplus above reserve = 262 (< 1250).
        const room = makeSourceRoom("E49S31", res, 1762, 0);
        s.Game.rooms = { E49S31: room };
        const job = {
            supply: true, lifetime: true, batch: 1250, reserve: 1500, sourceRoom: "E49S31", targetRoom: "E51S29",
            targetShard: "shard2", returnRoom: "E50S30", path: [{ shard: "shard3", roomName: "E50S30", x: 15, y: 5 }],
            enabled: true, delivered: 0, done: false, inFlight: {},
        };
        s.Memory.crossShardHauls = { "supply:zynthium_bar": job };
        s.Memory.crossShardSupply = { enabled: true, history: [], recheckAfter: {} };
        const creep = makeHauler("H_262", room, res, "supply:zynthium_bar", true);
        job.inFlight[creep.name] = { amount: 0, tick: s.Game.time, at: Date.now(), lifecycleDelivered: 0 };
        s.Game.creeps = { [creep.name]: creep };
        SUP.loadLimit = () => 1250;

        const r = runUntilLeftOrRetired(s, creep, 320);
        assert.equal(creep._everCarried, 0, "262 surplus above reserve is NEVER withdrawn into creep (never carries 262)");
        assert.equal(creep._loadsAtDeliver.length, 0, "never receives crossShardHaulDeliver for a 262 partial batch");
        assert.equal(r.outcome, "retire", "empty creep retires after stock-wait timeout instead of lingering");
        assert.equal(room.terminal.store[res], 1762, "reserve and partial surplus untouched in room terminal");
    }

    // 3. Non-supply manual job: source room stock only 300 (< 1250 batch) -> does NOT load 300 or depart; once stock >= 1250 loads full 1250.
    {
        const room = makeSourceRoom("E49S31", "GH", 200, 100); // total 300
        s.Game.rooms = { E49S31: room };
        const job = {
            supply: false, batch: 1250, amount: 30000, delivered: 0, sourceRoom: "E49S31", targetRoom: "E51S29",
            targetShard: "shard2", returnRoom: "E50S30", path: [{ shard: "shard3", roomName: "E50S30", x: 15, y: 5 }],
            enabled: true, inFlight: {},
        };
        s.Memory.crossShardHauls = { manualGH: job };
        const creep = makeHauler("H_manual", room, "GH", "manualGH", false);
        s.Game.creeps = { [creep.name]: creep };

        for (let i = 0; i < 10; i++) { s.Game.time += 1; creep.execLastTask(); }
        assert.equal(creep.store.getUsedCapacity(), 0, "manual job with 300 stock does not load 300 crumbs");
        assert.equal(creep.lastTask().taskName, "crossShardHaulRestock", "stays on restock waiting for full batch stock");

        // Add stock: terminal +250 (total 550? need 1250 -> add +1000 terminal = 1200, storage +100 = 1300)
        room.terminal.store.GH += 1000; // term 1200, storage 100 -> total 1300 >= 1250
        room.storage.store.GH = 100;
        const r = runUntilLeftOrRetired(s, creep, 20);
        assert.equal(r.outcome, "left-restock");
        assert.deepEqual(creep._loadsAtDeliver, [1250], "manual job departed once with exactly 1250");
        assert.equal(creep.store.GH, 1250, "once total stock reaches 1300, loads full 1250 (1200 terminal + 50 storage)");
    }

    // 3b. Non-supply multi sourceRooms: primary has only 300, secondary has 1300 -> loads full 1250 from secondary, not 300 from primary.
    {
        const r1 = makeSourceRoom("R_primary", "GH", 300, 0);
        r1.name = "E41S32";
        const r2 = makeSourceRoom("E49S31", "GH", 500, 800); // total 1300 across containers
        s.Game.rooms = { E41S32: r1, E49S31: r2 };
        const job = {
            supply: false, batch: 1250, amount: 30000, delivered: 0, sourceRoom: "E41S32", sourceRooms: ["E49S31"],
            targetRoom: "E51S29", targetShard: "shard2", returnRoom: "E50S30",
            path: [{ shard: "shard3", roomName: "E50S30", x: 15, y: 5 }], enabled: true, inFlight: {},
        };
        s.Memory.crossShardHauls = { manualGH2: job };
        const creep = makeHauler("H_multi", r1, "GH", "manualGH2", false);
        // Start adjacent to r1's terminal? r1 lacks full batch so code picks r2 and goTo's to r2's room.
        s.Game.rooms = { E41S32: r1, E49S31: r2 };
        s.Game.time += 1;
        creep.execLastTask(); // issues goTo toward E49S31 (our goTo mock moves pos to E49S31)
        const r = runUntilLeftOrRetired(s, creep, 20);
        assert.equal(r.outcome, "left-restock");
        assert.deepEqual(creep._loadsAtDeliver, [1250], "loads full 1250 from secondary sourceRoom rather than 300 from primary");
        assert.equal(r2.terminal.store.GH + r2.storage.store.GH, 1300 - 1250, "secondary room stock dropped by exactly 1250");
    }

    // 4. pro.exec concurrency cap: 3 supply jobs all with full-batch source surplus, default cap -> spawns ONLY 1 courier total.
    {
        s.Game.shard = { name: "shard3", ptr: false };
        delete s.Memory.crossShardHaulMaxInFlight;
        s.taskDispatchThrottle = false;
        const rO = makeSourceRoom("E49S31", "O", 5000, 5000);
        s.Game.rooms = { E49S31: rO };
        // For other resources stock lives in same room's terminal/store map.
        rO.terminal.store.wire = 5000; rO.terminal.store.purifier = 5000;
        s.Game.time = 100000;
        const mkJob = (res) => ({
            supply: true, lifetime: true, batch: 1250, reserve: 1000, resource: res, sourceRoom: "E49S31",
            targetRoom: "E51S29", targetShard: "shard2", originShard: "shard3", returnRoom: "E50S30",
            path: [{ shard: "shard3", roomName: "E50S30", x: 15, y: 5 }], enabled: true, delivered: 0, done: false, inFlight: {},
        });
        s.Memory.crossShardHauls = { "supply:O": mkJob("O"), "supply:wire": mkJob("wire"), "supply:purifier": mkJob("purifier") };
        SUP.loadLimit = (job) => (job.done ? 0 : 1250);
        const spawned = [];
        s.StationHive.trySpawn = (room, roomName, body, role, tasks) => {
            const name = "spawned_" + (spawned.length + 1);
            spawned.push({ name, res: tasks.find((t) => t.resType)?.resType, role, bodyLen: body.length });
            return name;
        };
        HAUL.exec();
        assert.equal(spawned.length, 1, "with default cap, crossShardHaul.pro.exec spawns exactly ONE courier across multiple ready jobs");
        assert.equal(spawned[0].bodyLen, 50, "hauler body is 25 MOVE + 25 CARRY = 50 parts (1250 capacity)");

        // With explicit Memory.crossShardHaulMaxInFlight = 2, spawns 2 (override respected).
        s.Memory.crossShardHaulMaxInFlight = 2;
        // Make first spawned job no longer block second spawn check (jobs 2 & 3 still empty inFlight; totalInFlight already 1 -> spawns 1 more to reach 2).
        HAUL.exec();
        assert.equal(spawned.length, 2, "explicit cap=2 override allows up to 2 in flight");
        delete s.Memory.crossShardHaulMaxInFlight;

        // Source surplus < full batch (only 800 surplus above reserve 1000 for O2): spawns ZERO for that job even if under cap.
        const rLow = makeSourceRoom("E51S29", "X", 1800, 0); // reserve 1000 -> surplus 800 < 1250
        s.Game.rooms.E51S29 = rLow;
        s.Memory.crossShardHauls = {
            "supply:X": {
                supply: true, lifetime: true, batch: 1250, reserve: 1000, resource: "X", sourceRoom: "E51S29",
                targetRoom: "E51S29", targetShard: "shard2", originShard: "shard3", returnRoom: "E50S30",
                path: [{ shard: "shard3", roomName: "E50S30", x: 15, y: 5 }], enabled: true, delivered: 0, done: false, inFlight: {},
            },
        };
        // Note sourceRoom E51S29 has candidate.spawn — yes makeSourceRoom provides spawn.
        SUP.loadLimit = () => 1250;
        spawned.length = 0;
        HAUL.exec();
        assert.equal(spawned.length, 0, "source surplus 800 (<1250 full batch) -> pro.exec spawns ZERO haulers (no 2500-energy creep spawned to wait)");
    }

    SUP.loadLimit = origLoadLimit;
    // 5. nextAssignment: tiny shortage (262) with hub surplus 262 -> never hands out a loadable job; surplus >=1250 -> hands out job.
    {
        s.Game.shard = { name: "shard3", ptr: false };
        const room = makeSourceRoom("E49S31", "zynthium_bar", 1800, 0); // surplus over 1500 reserve = 300 (>=250 but <1250)
        s.Game.rooms = { E49S31: room };
        s.ManagerRooms.getNormalRoom = () => [room];
        s.ManagerCrossShard.SUPPLY_INTEL_KEY = s.ManagerCrossShard.SUPPLY_INTEL_KEY || "supplyIntel";
        s.ManagerCrossShard.shardData = {
            shard2: {
                [s.ManagerCrossShard.SUPPLY_INTEL_KEY]: {
                    at: Date.now(),
                    gateways: { E50S30: { room: "E51S29", free: 100000 } },
                    demand: [{ resource: "zynthium_bar", shortage: 262, score: 1 }],
                },
            },
        };
        s.Memory.crossShardHauls = {};
        s.Memory.crossShardSupply = {
            enabled: true, route: { portal: "E50S30", from: "E49S31", to: "E51S29" }, recheckAfter: {}, recentReceipts: [],
        };
        const current = { resource: "currentRes", sourceRoom: "E49S31", targetRoom: "E51S29", returnRoom: "E50S30", path: [{ shard: "shard3", roomName: "E50S30", x: 15, y: 5 }] };
        const c1 = SUP.nextAssignment(current);
        assert.ok(!c1 || !c1.job, "surplus 300 (<1250 full batch) never returns a loadable {job} assignment");

        // Raise hub surplus above 1250: reserve 1500 -> need stock >= 2750 (use 2800 -> surplus 1300).
        room.terminal.store.zynthium_bar = 2800;
        const c2 = SUP.nextAssignment(current);
        assert.ok(c2 && c2.job && c2.job.resource === "zynthium_bar", "once hub surplus >=1250 (1300) nextAssignment returns the full-batch job");
        assert.equal(SUP.loadLimit(c2.job), 1250, "loadLimit for that job is full 1250 even though shortage was 262");
    }
} finally {
    s.Game.shard = origShard;
    s.Game.rooms = origRooms;
    s.Game.creeps = origCreeps;
    s.Memory.crossShardHauls = origHauls;
    s.Memory.crossShardSupply = origSupply;
    if (origMaxInflight === undefined) delete s.Memory.crossShardHaulMaxInFlight;
    else s.Memory.crossShardHaulMaxInFlight = origMaxInflight;
    s.taskDispatchThrottle = origThrottle;
    s.StationHive.trySpawn = origTrySpawn;
    SUP.loadLimit = origLoadLimit;
    s.ManagerCrossShard.shardData = origShardData;
}

console.log("test-crossshard-full-load ok");
