// Regression tests for shard2 E56S25 road & mineral fixes:
// 1. harvestMineralOuterKeeper unloads K every tick near container (not only inside tombstone/drop branch).
// 2. harvestMineralOuterCarry pulls K at capped batch threshold before clearing container energy.
// 3. Roads at 25%~50% hits (incomplete but no construction site) are found and repaired by road builders.
// 4. WORK carriers with energy help build road sites of sibling stations on shared corridors of the same home.
// 5. betterMove avoids active level>2 invader core rooms dynamically and invalidates cached paths when set changes.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const mock = require("./mock-sandbox.cjs");

const STUB_TASK_STUBS = ["outerCarryShouldHold", "outerCarryYieldToLoader", "outerCarryNearbyDrop", "outerCarryDropOff"];

function mkPos(x, y, roomName) {
    return {
        x, y, roomName,
        getRangeTo(o) {
            const p = o && o.pos ? o.pos : o;
            if (!p || p.roomName !== roomName) return 999;
            return Math.max(Math.abs(x - p.x), Math.abs(y - p.y));
        },
        inRangeTo(o, r) { return this.getRangeTo(o) <= r; },
        isNearTo(o) { return this.getRangeTo(o) <= 1; },
        isEqualTo(o) { return this.getRangeTo(o) === 0; },
        isBorder() { return x === 0 || x === 49 || y === 0 || y === 49; },
        findInRange() { const a = []; a.head = () => undefined; return a; },
        lookFor() { const a = []; a.head = () => undefined; return a; },
    };
}

function makeStore(init, cap = 200, capByRes = 2000) {
    const store = Object.assign({}, init);
    const freeTotal = () => Math.max(0, cap - Object.values(store).reduce((a, b) => a + (typeof b === 'number' ? b : 0), 0));
    store.getUsedCapacity = (r) => (r ? (store[r] || 0) : Object.values(store).reduce((a, b) => a + (typeof b === 'number' ? b : 0), 0));
    store.getFreeCapacity = (r) => (r ? Math.min(freeTotal(), (capByRes || cap) - (store[r] || 0)) : freeTotal());
    store.getCapacity = () => cap;
    return store;
}

// ── 1 & 2: mineral keeper & carrier ──
{
    const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
    s.Game.time = 50000;
    s.Memory.rooms = s.Memory.rooms || {};
    const ST = s.StationSources;
    const origRetreat = ST.outerRetreatCheck;
    const STMin = s.StationMineral;
    const origLow = STMin.energyTooLowToMine;
    const origStop = s.StrategyOuterHarvest.hasStopRemoteFlag;
    ST.outerRetreatCheck = () => null;
    STMin.energyTooLowToMine = () => false;
    s.StrategyOuterHarvest.hasStopRemoteFlag = () => false;

    const contPos = mkPos(38, 40, "E56S25");
    const contStore = makeStore({ energy: 300, K: 1200 }, 2000);
    const container = { id: "mcont1", pos: contPos, store: contStore };
    const mineral = { id: "mmin1", mineralType: "K", mineralAmount: 50000 };
    s.Game.getObjectById = (id) => (id === "mcont1" ? container : id === "mmin1" ? mineral : null);
    s.Memory.rooms.E56S25 = s.Memory.rooms.E56S25 || {};
    s.Memory.rooms.E56S25[STMin.stationName] = { container: "mcont1", resType: "K", id: "mmin1" };

    // 1a. Keeper adjacent to (not on) container with 44 K in store: must transfer K even with no tombstone/drop.
    const kTask = { id: "mmin1", roomName: "E56S25", taskName: "harvestMineralOuterKeeper" };
    const transferred = [];
    const harvested = [];
    const mkKeeper = (pos, store) => {
        const c = Object.create(s.Creep.prototype);
        Object.assign(c, {
            pos, room: { name: "E56S25" }, store, ticksToLive: 100,
            headTask: () => kTask,
            transfer: (t, r) => { transferred.push([t.id, r]); return s.OK; },
            harvest: (m) => { harvested.push(m.id); return s.OK; },
            repair: () => s.OK, addTask: () => c, addTaskAndExec: () => c,
            popTask: () => c, execLastTask: () => c, goTo: () => s.OK,
            mainRoom: () => ({ name: "E58S26" }),
        });
        return c;
    };
    // note container is at (38,40); keeper at (39,40) is adjacent (range 1) but not on exact tile
    const k1 = mkKeeper(mkPos(39, 40, "E56S25"), makeStore({ K: 44, energy: 50 }, 200));
    k1.harvestMineralOuterKeeper();
    assert.deepEqual(transferred, [["mcont1", "K"]], "keeper transfers carried K every tick near container without tombstones/drops");

    // 1b. Keeper on container tile with full store (K 200) but container has space: planned unload counts as free space -> harvests.
    transferred.length = 0; harvested.length = 0;
    contStore.K = 1200; // still free in 2000 container
    const k2 = mkKeeper(mkPos(38, 40, "E56S25"), makeStore({ K: 200 }, 200));
    k2.harvestMineralOuterKeeper();
    assert.deepEqual(transferred, [["mcont1", "K"]], "full keeper transfers K before harvest");
    assert.deepEqual(harvested, ["mmin1"], "harvest proceeds when transfer frees capacity this tick");

    // 1c. Keeper full and container completely full: no harvest (avoids ERR_FULL churn).
    transferred.length = 0; harvested.length = 0;
    const origGetObj = s.Game.getObjectById;
    const fullContStore = makeStore({ energy: 1000, K: 1000 }, 2000);
    const fullCont = { id: "mcontFull", pos: contPos, store: fullContStore };
    s.Memory.rooms.E56S25[STMin.stationName].container = "mcontFull";
    s.Game.getObjectById = (id) => (id === "mcontFull" ? fullCont : origGetObj(id));
    const k3 = mkKeeper(mkPos(38, 40, "E56S25"), makeStore({ K: 200 }, 200));
    k3.harvestMineralOuterKeeper();
    assert.equal(transferred.length, 0, "no transfer into a full container");
    assert.equal(harvested.length, 0, "no harvest when store full and container cannot accept K");
    s.Memory.rooms.E56S25[STMin.stationName].container = "mcont1";
    s.Game.getObjectById = origGetObj;

    // 2. Mineral carrier: batch threshold capped at 500, mineral priority over energy, energy clear below batch.
    const storage = { id: "mstor", pos: mkPos(25, 25, "E58S26") };
    s.Game.rooms.E58S26 = { name: "E58S26", storage };
    const carryTask = { id: "mmin1", roomName: "E56S25", homeRoom: "E58S26", taskName: "harvestMineralOuterCarry" };
    const mkCarrier = (pos, store) => {
        const c = Object.create(s.Creep.prototype);
        const withdrawn = [];
        Object.assign(c, {
            pos, room: { name: "E56S25" }, store,
            headTask: () => carryTask,
            withdraw: (t, r) => { withdrawn.push(r); return s.OK; },
            transfer: () => s.OK, moveTo: () => s.OK, mainRoom: () => s.Game.rooms.E58S26,
            _withdrawn: withdrawn,
        });
        return c;
    };
    const nearCont = mkPos(38, 41, "E56S25");
    // K = 600 (< old 0.8*1250=1000), energy = 1400: old code picked energy, new code must pick K.
    container.store = makeStore({ K: 600, energy: 1400 }, 2000);
    const cA = mkCarrier(nearCont, makeStore({}, 1250));
    cA.harvestMineralOuterCarry();
    assert.deepEqual(cA._withdrawn, ["K"], "carrier withdraws K at 600 batch instead of clearing 1400 energy first");

    // K = 300 (< batch), energy = 800 (> 35% of 2000 = 700) -> clears energy.
    container.store = makeStore({ K: 300, energy: 800 }, 2000);
    const cB = mkCarrier(nearCont, makeStore({}, 1250));
    cB.harvestMineralOuterCarry();
    assert.deepEqual(cB._withdrawn, ["energy"], "carrier clears energy above 35% when K below batch");

    // K = 300 (< batch), energy = 400, plenty of container free space -> waits (does not haul tiny K batch or low energy).
    container.store = makeStore({ K: 300, energy: 400 }, 2000);
    const cC = mkCarrier(nearCont, makeStore({}, 1250));
    cC.harvestMineralOuterCarry();
    assert.equal(cC._withdrawn.length, 0, "carrier waits for mineral batch when energy not clogging container");

    ST.outerRetreatCheck = origRetreat;
    STMin.energyTooLowToMine = origLow;
    s.StrategyOuterHarvest.hasStopRemoteFlag = origStop;
}

// ── 3: damaged road 25%~50% band repair ──
{
    const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
    s.Game.time = 60000;
    s.Memory.rooms = s.Memory.rooms || {};
    const ST = s.StationSources;
    const origComplete = ST.outerRoadComplete;
    const origRetreat = ST.outerRetreatCheck;
    ST.outerRoadComplete = () => false;
    ST.outerRetreatCheck = () => null;

    const lowRoad = { structureType: s.STRUCTURE_ROAD, hits: 2200, hitsMax: 5000, pos: mkPos(20, 27, "E56S25") };
    const okRoad = { structureType: s.STRUCTURE_ROAD, hits: 4800, hitsMax: 5000, pos: mkPos(20, 28, "E56S25") };
    const pathPts = [{ x: 20, y: 26, roomName: "E56S25" }, { x: 20, y: 27, roomName: "E56S25" }, { x: 20, y: 28, roomName: "E56S25" }];
    const roadPathStr = ST.serializeOuterRoadPath(pathPts);
    const data = { id: "roadSrc1", roomName: "E56S25", x: 20, y: 26, roadPathStr };
    s.Memory.rooms.E56S25 = s.Memory.rooms.E56S25 || {};
    s.Memory.rooms.E56S25[ST.stationName] = { roadSrc1: data };
    const roomObj = {
        name: "E56S25", memory: {},
        find: (t) => (t === s.FIND_MY_CONSTRUCTION_SITES ? [] : []),
        lookForAt: (t, x, y) => {
            if (t !== s.LOOK_STRUCTURES) return [];
            if (x === 20 && y === 27) return [lowRoad];
            if (x === 20 && y === 28) return [okRoad];
            return [];
        },
    };
    s.Game.rooms.E56S25 = roomObj;

    const path = ST.getOuterRoadPath(data);
    const posFar = mkPos(20, 22, "E56S25"); // range 5 to (20,27), range 6 to (20,28)
    const found = ST.nearestOuterRoadRepair(path, posFar);
    assert.ok(found && found.road === lowRoad, "nearestOuterRoadRepair finds 2200-hit road on route and ignores 4800 healthy road");

    const calls = { repair: [], move: [], build: [] };
    const task = { taskName: "harvestEnergyOuterCarryRoadBuilder", mineRoom: "E56S25", stationId: "roadSrc1", roomName: "E56S25", keepBuilding: true, roadDir: 1, pathIndex: 0 };
    const c = Object.create(s.Creep.prototype);
    Object.assign(c, {
        pos: posFar, room: roomObj, store: { energy: 500 }, ticksToLive: 1200,
        lastTask: () => task, headTask: () => task,
        lastTaskObj: () => ({ pos: { x: 25, y: 25, roomName: "E58S26" } }),
        getPartCnt: (p) => (p === s.WORK ? 2 : 0), getActiveBodyparts: (p) => (p === s.WORK ? 2 : 0),
        repair: (r) => { calls.repair.push(r); return s.OK; },
        build: (t) => { calls.build.push(t); return s.OK; },
        moveTo: (t, o) => { calls.move.push([t, o]); return s.OK; },
    });
    c.harvestEnergyOuterCarryRoadBuilder();
    assert.equal(calls.repair.length, 0, "does not repair out of range 3");
    assert.equal(calls.move.length, 1, "moves into repair range 3 of damaged road when pendingRepair out of range");
    assert.equal(calls.move[0][0], lowRoad);

    c.pos = mkPos(20, 25, "E56S25"); // range 2 to (20,27)
    c.harvestEnergyOuterCarryRoadBuilder();
    assert.deepEqual(calls.repair, [lowRoad], "repairs damaged road at 2200/5000 hits (<50%) when within range 3");
    assert.equal(calls.build.length, 0);

    ST.outerRoadComplete = origComplete;
    ST.outerRetreatCheck = origRetreat;
}

// ── 4: shared corridor road site help by sibling WORK carrier ──
{
    const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
    s.Game.time = 70000;
    s.Memory.rooms = s.Memory.rooms || {};
    const ST = s.StationSources;
    const origRetreat = ST.outerRetreatCheck;
    ST.outerRetreatCheck = () => null;
    const saved = {};
    for (const k of STUB_TASK_STUBS) { saved[k] = ST[k]; }
    ST.outerCarryShouldHold = () => false;
    ST.outerCarryYieldToLoader = () => false;
    ST.outerCarryNearbyDrop = () => undefined;
    ST.outerCarryDropOff = (h) => h.storage;

    const e55Path = ST.serializeOuterRoadPath([
        { x: 10, y: 10, roomName: "E55S25" }, { x: 38, y: 47, roomName: "E56S25" },
        { x: 40, y: 20, roomName: "E57S26" }, { x: 25, y: 25, roomName: "E58S26" },
    ]);
    const ownPath = ST.serializeOuterRoadPath([
        { x: 35, y: 3, roomName: "E56S25" }, { x: 25, y: 25, roomName: "E58S26" },
    ]);
    s.Memory.rooms.E55S25 = s.Memory.rooms.E55S25 || {};
    s.Memory.rooms.E55S25[ST.stationName] = {
        e55SrcA: { id: "e55SrcA", roomName: "E55S25", pathOriginRoom: "E58S26", roadPathStr: e55Path },
    };
    const ownData = { id: "ownSrcB", roomName: "E56S25", pathOriginRoom: "E58S26", roadPathStr: ownPath, container: "ownContB" };
    s.Memory.rooms.E56S25 = s.Memory.rooms.E56S25 || {};
    s.Memory.rooms.E56S25[ST.stationName] = { ownSrcB: ownData };

    const sharedSite = { my:true, structureType: s.STRUCTURE_ROAD, id: "sharedSite1", pos: { x: 38, y: 47, roomName: "E56S25" } };
    const offRouteSite = { structureType: s.STRUCTURE_ROAD, id: "offRouteSite", pos: { x: 12, y: 12, roomName: "E56S25" } };
    const containerObj = { id: "ownContB", pos: mkPos(38, 44, "E56S25"), store: makeStore({ energy: 800 }, 2000) };
    const roomObj = {
        name: "E56S25", memory: {},
        find: (t) => (t === s.FIND_MY_CONSTRUCTION_SITES ? [sharedSite, offRouteSite] : []),
        lookForAt: () => [],
    };
    s.Game.rooms.E56S25 = roomObj;
    s.Game.rooms.E58S26 = { name: "E58S26", storage: { id: "homeStor", pos: mkPos(25, 25, "E58S26") } };
    s.Game.getObjectById = (id) => (id === "ownContB" ? containerObj : id === sharedSite.id ? sharedSite : null);

    const home = s.Game.rooms.E58S26;
    const mkWorkCarrier = (pos) => {
        const events = [];
        const c = Object.create(s.Creep.prototype);
        const task = { taskName: "harvestEnergyOuterCarry", roomName: "E56S25", id: "ownSrcB" };
        Object.assign(c, {
            pos, room: roomObj, ticksToLive: 1400, memory: {},
            store: makeStore({ energy: 600 }, 1250),
            headTask: () => task,
            storeEmpty: () => false, getPartCnt: (p) => (p === s.WORK ? 2 : 0), getActiveBodyparts: (p) => (p === s.WORK ? 2 : 0),
            mainRoom: () => home,
            withdraw: () => s.OK, pickup: () => s.OK, transfer: () => s.OK,
            moveTo: (t, o) => { events.push(["move", t.id || t.x]); return s.OK; },
            build: (t) => { events.push(["build", t.id]); return s.OK; },
            addTask: () => c, popTask: () => c, execLastTask: () => c,
            _events: events,
        });
        return c;
    };

    containerObj.pos = mkPos(38, 45, "E56S25");
    const nearSite = mkWorkCarrier(mkPos(38, 46, "E56S25"));
    nearSite.harvestEnergyOuterCarry();
    assert.deepEqual(nearSite._events, [["build", "sharedSite1"]], "WORK carrier builds nearby sibling station road site on shared route");

    containerObj.pos = mkPos(38, 44, "E56S25");
    const farSite = mkWorkCarrier(mkPos(38, 43, "E56S25")); // range 4 to (38,47)
    farSite.harvestEnergyOuterCarry();
    assert.deepEqual(farSite._events, [["move", "sharedSite1"]], "WORK carrier moves within build range 3 toward sibling shared site");

    farSite.pos = mkPos(38,44,"E56S25");
    containerObj.pos = mkPos(38,42,"E56S25");
    farSite.harvestEnergyOuterCarry();
    assert.deepEqual(farSite._events[1], ["build","sharedSite1"], "stick to work after leaving the container");
    const loaded = mkWorkCarrier(mkPos(38,44,"E56S25"));
    loaded.store = makeStore({energy:1250},1250);
    let dispatched;
    loaded.addTask = tasks => { dispatched=tasks; return loaded; };
    ST.outerRoadComplete = () => false;
    loaded.harvestEnergyOuterCarry();
    assert.equal(dispatched.taskName,"harvestEnergyOuterCarryRoadBuilder");
    assert.equal(dispatched.roadDir,1);
    assert.deepEqual(loaded._events,[], "full carrier does not switch back to the dock");

    // Off-route road site in same room is NOT selected by nearestOuterSharedRoadSite.
    const direct = ST.nearestOuterSharedRoadSite("E58S26", mkPos(12, 11, "E56S25"), 25);
    assert.equal(direct, undefined, "off-route construction site in same room is not treated as shared route work");

    ST.outerCarryShouldHold = saved.outerCarryShouldHold;
    ST.outerCarryYieldToLoader = saved.outerCarryYieldToLoader;
    ST.outerCarryNearbyDrop = saved.outerCarryNearbyDrop;
    ST.outerCarryDropOff = saved.outerCarryDropOff;
}

// ── 5: betterMove dynamic high-core avoidance & cache invalidation ──
{
    const env = mock.createSandbox({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
    const s = env.sandbox;
    s.Memory.betterMoveAvoidRooms = [];
    s.Game.time = 80000;
    s.Memory.rooms = s.Memory.rooms || {};
    s.Game.shard = { name: "shard2" };
    s.Creep.prototype.move = function () { return 0; }; // originMove captured by betterMove
    const code = fs.readFileSync(path.join(__dirname, "..", "dist", "main.js"), "utf8");
    vm.runInContext(code, env.context, { filename: "dist/main.js" });

    s.Memory.rooms.E56S26 = { invaderCore: { level: 5, grown: true, lastSeen: s.Game.time, decayAt: s.Game.time + 50000 } };
    assert.ok(s.StrategyOuterHarvest.outerRouteAvoidRooms().includes("E56S26"));

    let routeCalls = 0, searchCalls = 0, lastRouteCost = null, lastCbE56S26 = null;
    let routeRooms = [{ room: "E57S25" }, { room: "E56S25" }];
    s.Game.map.findRoute = (from, to, opts) => {
        routeCalls++;
        lastRouteCost = opts.routeCallback("E56S26");
        return routeRooms;
    };
    s.PathFinder.search = (from, goal, opts) => {
        searchCalls++;
        if (opts && opts.roomCallback) lastCbE56S26 = opts.roomCallback("E56S26");
        return { incomplete: false, path: [
            { x: 11, y: 10, roomName: "E57S26" }, { x: 12, y: 10, roomName: "E57S26" }, { x: 13, y: 10, roomName: "E57S26" },
        ] };
    };

    const c = Object.create(s.Creep.prototype);
    Object.assign(c, {
        my: true, spawning: false, name: "bm_dyn_test_1", fatigue: 0,
        pos: new s.RoomPosition(10, 10, "E57S26"), room: { name: "E57S26", storage: null, lookForAt: () => [], find: () => [] },
        body: [{ type: "move", hits: 100 }], memory: { roomName: "E57S26" }, move: () => s.OK,
    });
    const dst = new s.RoomPosition(10, 10, "E56S25");
    c.moveTo(dst, { reusePath: 20 });
    assert.equal(lastRouteCost, Infinity, "findRoute routeCallback gives Infinity for active level 5 core room E56S26");

    // Route roomCallback defense: even if a stale route includes E56S26, roomCallbackWithRoute returns false for it.
    routeRooms = [{ room: "E56S26" }, { room: "E56S25" }];
    const c2 = Object.create(s.Creep.prototype);
    Object.assign(c2, {
        my: true, spawning: false, name: "bm_dyn_test_2", fatigue: 0,
        pos: new s.RoomPosition(10, 10, "E57S26"), room: { name: "E57S26", storage: null, lookForAt: () => [], find: () => [] },
        body: [{ type: "move", hits: 100 }], memory: { roomName: "E57S26" }, move: () => s.OK,
    });
    c2.moveTo(dst, { reusePath: 20 });
    assert.equal(lastCbE56S26, false, "PathFinder roomCallback rejects E56S26 even inside candidate route");

    // Cache invalidation: repeat moveTo with safe route and no new high-core room -> cache hit; then add new avoid room -> cache invalidated.
    routeRooms = [{ room: "E57S25" }, { room: "E56S25" }];
    const c3 = Object.create(s.Creep.prototype);
    Object.assign(c3, {
        my: true, spawning: false, name: "bm_dyn_test_3", fatigue: 0,
        pos: new s.RoomPosition(10, 10, "E57S26"), room: { name: "E57S26", storage: null, lookForAt: () => [], find: () => [] },
        body: [{ type: "move", hits: 100 }], memory: { roomName: "E57S26" }, move: () => s.OK,
    });
    const rCalls0 = routeCalls;
    c3.moveTo(dst, { reusePath: 20 });
    const rCallsAfterFirst = routeCalls;
    assert.ok(rCallsAfterFirst > rCalls0, "first moveTo computes cross-room route");
    c3.moveTo(dst, { reusePath: 20 });
    assert.equal(routeCalls, rCallsAfterFirst, "second identical moveTo reuses cached path without re-routing");
    s.Game.time++;
    s.Memory.rooms.E57S28 = { invaderCore: { level: 3, grown: true, lastSeen: s.Game.time, decayAt: s.Game.time + 5000 } };
    c3.moveTo(dst, { reusePath: 20 });
    assert.ok(routeCalls > rCallsAfterFirst, "new high-core avoid room invalidates previously cached path");

    // Already inside a newly avoided room: the origin must remain searchable.
    const trapped = Object.create(s.Creep.prototype);
    Object.assign(trapped,{my:true,spawning:false,name:"core_escape",fatigue:0,
        pos:new s.RoomPosition(38,1,"E56S26"),room:{name:"E56S26",find:()=>[],lookForAt:()=>[]},
        body:[{type:"move",hits:100}],memory:{roomName:"E58S26"}});
    routeRooms = [{room:"E57S26"},{room:"E58S26"}];
    lastCbE56S26 = false;
    trapped.moveTo(new s.RoomPosition(22,17,"E58S26"));
    assert.notEqual(lastCbE56S26,false,"the origin is traversable to escape a newly avoided room");
    assert.equal(lastRouteCost,Infinity,"an escape must not reopen the core to through traffic");

    // Core removed -> no longer avoided.
    s.Game.time++;
    delete s.Memory.rooms.E56S26.invaderCore;
    c.moveTo(new s.RoomPosition(11, 11, "E57S26"), { reusePath: 1 }); // same-room call resets toPos away from E56S26
    c.moveTo(new s.RoomPosition(12, 10, "E56S26"), { reusePath: 20 }); // explicit destination inside E56S26 allowed too
    // after core removed, routeCallback to another target room through E56S26 should be finite:
    routeRooms = [{ room: "E56S26" }, { room: "E56S25" }];
    const c4 = Object.create(s.Creep.prototype);
    Object.assign(c4, {
        my: true, spawning: false, name: "bm_dyn_test_4", fatigue: 0,
        pos: new s.RoomPosition(10, 10, "E57S26"), room: { name: "E57S26", storage: null, lookForAt: () => [], find: () => [] },
        body: [{ type: "move", hits: 100 }], memory: { roomName: "E57S26" }, move: () => s.OK,
    });
    c4.moveTo(new s.RoomPosition(20, 10, "E56S25"), { reusePath: 20 });
    assert.notEqual(lastRouteCost, Infinity, "room is no longer avoided once high-level core record cleared");
}

console.log("test-road-mineral-fix ok");
