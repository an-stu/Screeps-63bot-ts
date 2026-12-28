// Shard3 CPU throttling regression tests (without slowing shard2).
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

function loadShard(name) {
    const { sandbox: s } = mock.loadTsBundle({
        otherShard: name === "shard2",
        extraConstants: mock.loadOfficialConstants(),
    });
    s.Game.shard = { name, ptr: false };
    s.COLOR_ORANGE = 7;
    s.COLOR_YELLOW = 6;
    s.ORDER_BUY = "buy";
    s.ORDER_SELL = "sell";
    return s;
}

// 1. getAllOrdersCacheList TTL: shard2 stays 10t for L3+ buy; shard3 backs off at low bucket.
{
    const s2 = loadShard("shard2");
    let calls2 = 0;
    s2.Game.market.getAllOrders = () => { calls2++; return [{ id: "o1", price: 1, amount: 1 }]; };
    s2.Game.cpu.bucket = 49;
    s2.Game.time = 1000;
    s2.StrategyMarket.getAllOrdersCacheList(s2.RESOURCE_MACHINE, s2.ORDER_BUY);
    s2.Game.time = 1011;
    s2.StrategyMarket.getAllOrdersCacheList(s2.RESOURCE_MACHINE, s2.ORDER_BUY);
    assert.equal(calls2, 2, "shard2 must refresh L3+ buy orders after 10t even at low bucket");

    const s3 = loadShard("shard3");
    let calls3 = 0;
    s3.Game.market.getAllOrders = () => { calls3++; return [{ id: "o1", price: 1, amount: 1 }]; };
    s3.Game.cpu.bucket = 49;
    s3.Game.time = 1000;
    s3.StrategyMarket.getAllOrdersCacheList(s3.RESOURCE_MACHINE, s3.ORDER_BUY);
    s3.Game.time = 1150;
    s3.StrategyMarket.getAllOrdersCacheList(s3.RESOURCE_MACHINE, s3.ORDER_BUY);
    assert.equal(calls3, 1, "shard3 bucket<5000 must cache L3+ buy orders for 300t");
    s3.Game.time = 1301;
    s3.StrategyMarket.getAllOrdersCacheList(s3.RESOURCE_MACHINE, s3.ORDER_BUY);
    assert.equal(calls3, 2, "shard3 bucket<5000 refreshes after 300t");
    s3.Game.cpu.bucket = 6000;
    s3.Game.time = 1350;
    s3.StrategyMarket.getAllOrdersCacheList(s3.RESOURCE_MACHINE, s3.ORDER_BUY);
    assert.equal(calls3, 2, "shard3 bucket 5000..7999 caches L3+ buy orders for 100t");
    s3.Game.time = 1405;
    s3.StrategyMarket.getAllOrdersCacheList(s3.RESOURCE_MACHINE, s3.ORDER_BUY);
    assert.equal(calls3, 3, "shard3 bucket 5000..7999 refreshes after 100t");
    s3.Game.cpu.bucket = 9000;
    s3.Game.time = 1416;
    s3.StrategyMarket.getAllOrdersCacheList(s3.RESOURCE_MACHINE, s3.ORDER_BUY);
    assert.equal(calls3, 4, "shard3 bucket>=8000 refreshes L3+ buy orders after 10t");
}

// 2. Creep.prototype.goTo: shard3 uses reusePath + ignoreCreeps + ERR_NO_PATH backoff; shard2 does not throttle.
{
    const s3 = loadShard("shard3");
    s3.Game.cpu.bucket = 49;
    s3.Game.time = 2000;
    const seen3 = [];
    const creep3 = Object.assign(Object.create(s3.Creep.prototype), {
        memory: {},
        moveTo(target, opts) {
            seen3.push({ target, opts });
            return s3.ERR_NO_PATH;
        },
    });
    const dest = new s3.RoomPosition(25, 25, "W32N52");
    creep3.goTo(dest);
    assert.equal(seen3.length, 1);
    assert.equal(seen3[0].opts.reusePath, 30);
    assert.equal(seen3[0].opts.ignoreCreeps, true);
    assert.equal(seen3[0].opts.visualizePathStyle, undefined);
    // Within 15 ticks backoff, must not re-search.
    s3.Game.time = 2005;
    creep3.goTo(dest);
    assert.equal(seen3.length, 1, "shard3 goTo must back off after ERR_NO_PATH");
    // After 15 ticks backoff, retries and escalates to 30 ticks.
    s3.Game.time = 2016;
    creep3.goTo(dest);
    assert.equal(seen3.length, 2, "shard3 goTo retries after 15t backoff");
    s3.Game.time = 2040;
    creep3.goTo(dest);
    assert.equal(seen3.length, 2, "shard3 goTo escalates ERR_NO_PATH backoff to 30t");
    s3.Game.time = 2047;
    creep3.goTo(dest);
    assert.equal(seen3.length, 3, "shard3 goTo retries after 30t backoff");

    const s2 = loadShard("shard2");
    s2.Game.cpu.bucket = 49;
    s2.Game.time = 2000;
    const seen2 = [];
    const creep2 = Object.assign(Object.create(s2.Creep.prototype), {
        memory: {},
        moveTo(target, opts) {
            seen2.push({ target, opts });
            return s2.ERR_NO_PATH;
        },
    });
    const dest2 = new s2.RoomPosition(25, 25, "E51S9");
    creep2.goTo(dest2);
    s2.Game.time = 2001;
    creep2.goTo(dest2);
    assert.equal(seen2.length, 2, "shard2 goTo must not throttle");
    assert.ok(seen2[0].opts.visualizePathStyle, "shard2 goTo keeps path visuals");
}

// 3. restoreLastExtension cleans up orphaned WB_ flag when relocating border extension.
{
    const s2 = loadShard("shard2");
    const plan = "hvgwkwgykyhAjAiufxlxiBhtgufvmwmyfAlAgBkBhCjCgsftfudAeBmBfClCgDkDfrhrlriscBdCeDiDmDfEhEjEkElEiqmqjrbCcDdDdEdFeFiFmFhpipjp";
    const positions = s2.Utils.decodeLayoutPositions(plan);
    const roads = [{ x: 5, y: 22 }, { x: 5, y: 24 }, { x: 4, y: 25 }];
    const built = positions.slice(0, 49).map(pos => ({ pos, structureType: "extension" }));
    let removed = false;
    s2.Game.time = 1000;
    s2.Game.cpu.bucket = 5000;
    s2.Game.flags = {
        WB_E51S9_extension_1_27: { remove() { removed = true; delete s2.Game.flags.WB_E51S9_extension_1_27; } },
    };
    s2.RoomPosition.prototype.lookFor = () => [];
    const room = {
        name: "E51S9",
        my: true,
        level: 7,
        memory: {
            structMap: { extension: s2.Utils.encodePosArray(positions), road: s2.Utils.encodePosArray(roads) },
            blueprintTierBuild: { rcl: 7, nextTick: 999 },
            autoBuild: { extensionFailure: { tick: 999, code: s2.ERR_INVALID_TARGET, x: 1, y: 27 } },
        },
        storage: { my: true, pos: { x: 7, y: 23 } },
        spawn: [],
        source: [],
        extension: built,
        constructionSite: [],
        getTerrain: () => ({ get: () => 0 }),
        getHostileCreeps: () => [],
        find: type => type === s2.FIND_STRUCTURES ? built.concat(roads.map(pos => ({ pos, structureType: "road" }))) : [],
    };
    s2.ManagerAutoPlanner.tryCreateCons = () => true;
    assert.equal(s2.ManagerAutoPlanner.restoreLastExtension(room), true);
    assert.equal(removed, true, "restoreLastExtension must remove orphaned WB_ flag for relocated slot");
}

// 4. depositProfitableCooldown: shard3 bucket<1000 skips heavy market compute; negative cache prevents retry spam.
{
    const s3 = loadShard("shard3");
    let quoteCalls = 0;
    s3.StrategyMarket.depositUnitValue = () => { quoteCalls++; return undefined; };
    s3.Game.cpu.bucket = 500;
    s3.Game.time = 3000;
    assert.equal(s3.StrategyMarket.depositProfitableCooldown({ name: "E41S23" }, s3.RESOURCE_BIOMASS), undefined);
    assert.equal(quoteCalls, 0, "shard3 bucket<1000 must skip depositUnitValue on cache miss");

    s3.Game.cpu.bucket = 3000;
    assert.equal(s3.StrategyMarket.depositProfitableCooldown({ name: "E41S23" }, s3.RESOURCE_BIOMASS), undefined);
    assert.equal(quoteCalls, 1);
    s3.Game.time = 3500;
    assert.equal(s3.StrategyMarket.depositProfitableCooldown({ name: "E41S23" }, s3.RESOURCE_BIOMASS), undefined);
    assert.equal(quoteCalls, 1, "shard3 must cache negative depositProfitableCooldown result for 1000t");
}

// 5. depositL0Quote cross-tick cache on shard3.
{
    const s3 = loadShard("shard3");
    let orderCalls = 0;
    s3.Game.market.getAllOrders = () => { orderCalls++; return []; };
    s3.Game.cpu.bucket = 3000;
    s3.Game.time = 4000;
    s3.StrategyMarket.depositL0Quote({ name: "E41S23" }, s3.RESOURCE_BIOMASS);
    const firstCalls = orderCalls;
    assert.ok(firstCalls > 0);
    s3.Game.time = 4400;
    // Fresh room object simulates next tick.
    s3.StrategyMarket.depositL0Quote({ name: "E41S23" }, s3.RESOURCE_BIOMASS);
    assert.equal(orderCalls, firstCalls, "shard3 must reuse global _l0QuoteCache across ticks for 600t");
}

// 6. shard2: all features forced on, no MIN_CPU / isSaveCpu / taskDispatchThrottle at low bucket; shard3 unchanged.
{
    const s2 = loadShard("shard2");
    s2.Memory.cpuFeatures.npcConvoy = false;
    s2.Memory.cpuFeatures.market = false;
    s2.Memory.mincpu = true;
    s2.Memory.taskDispatchThrottle = true;
    s2.isSaveCpu = true;
    s2.MIN_CPU = true;
    s2.Game.cpu.bucket = 300;
    s2.Game.time = 1000;
    assert.equal(s2.isCpuFeatureEnabled("npcConvoy"), true, "shard2 isCpuFeatureEnabled must ignore explicit false");
    assert.equal(s2.isCpuFeatureEnabled("chat"), false, "chat is not forced on by shard2 all-features rule");
    s2.Memory.cpuFeatures.chat = true;
    assert.equal(s2.isCpuFeatureEnabled("chat"), true, "chat can still be explicitly opted in");
    delete s2.Memory.cpuFeatures.chat;
    assert.equal(s2.module.exports.loop(), undefined);
    assert.equal(s2.isSaveCpu, false, "shard2 must never enable isSaveCpu");
    assert.equal(s2.MIN_CPU, false, "shard2 must never enter MIN_CPU even with mincpu flag and bucket 300");
    assert.equal(s2.taskDispatchThrottle, false, "shard2 must disable taskDispatchThrottle");
    assert.equal(s2.Memory.mincpu, undefined, "shard2 clears stale Memory.mincpu");
    assert.equal(s2.Memory.cpuFeatures.npcConvoy, true, "shard2 rewrites Memory.cpuFeatures to true");
    assert.equal(s2.Memory.cpuFeatures.market, true);
    assert.equal(s2.StrategyAutoRaid.allowedHaulers(), 4, "shard2 autoRaid haulers not bucket-throttled");

    const s3 = loadShard("shard3");
    s3.Memory.cpuFeatures.market = false;
    s3.Memory.mincpu = true;
    s3.Game.cpu.bucket = 500;
    s3.Game.time = 1000;
    assert.equal(s3.isCpuFeatureEnabled("market"), false, "shard3 still respects Memory.cpuFeatures false");
    assert.equal(s3.module.exports.loop(), undefined);
    assert.equal(s3.MIN_CPU, true, "shard3 keeps MIN_CPU CPU-saving rule");
}

// RCL8 renewal was dispatched but then frozen for hundreds of ticks at
// the boost lab (E59S38) and on top of a full container (W33N53).
{
    const s = loadShard("shard3");
    s.Game.cpu.bucket = 975;
    const controller = {my:true, level:8, ticksToDowngrade:71546};
    s.Game.rooms.W33N53 = {controller};
    const creep = {memory:{roomName:"W33N53", tasks:[{taskName:"boostCreepBodyPart"}]}};
    assert.equal(s.ROLE_PRIORITY_ALLOWED("upgrader", creep), true);
    creep.memory.tasks[0].taskName = "upgradeKeeper";
    controller.ticksToDowngrade = 80001;
    assert.equal(s.ROLE_PRIORITY_ALLOWED("upgrader", creep), true);
    assert.equal(s.ROLE_PRIORITY_ALLOWED("worker", creep), false);
    assert.equal(s.ROLE_PRIORITY_ALLOWED("upgrader"), false);
    controller.my = false;
    assert.equal(s.ROLE_PRIORITY_ALLOWED("upgrader", creep), false);
    controller.my = true;
    controller.level = 7;
    assert.equal(s.ROLE_PRIORITY_ALLOWED("upgrader", creep), false);
    controller.level = 8;
    s.Game.cpu.bucket = 40;
    assert.equal(s.ROLE_PRIORITY_ALLOWED("upgrader", creep), false);
}

// 7. shard2 execLocal: auto-watch E50S30 from SCOUT_WATCH_ROOMS -> auto flag + intel + haulers (boosted 1x or 33C17M squad).
function runLocalConvoyScenario(boostOk) {
    const s2 = loadShard("shard2");
    s2.Game.flags = {};
    s2.Game.creeps = {};
    s2.ManagerFlags.getFlagsByPrefix = () => [];
    s2.Game.map.getRoomLinearDistance = () => 1;
    const createdFlags = [];
    s2.RoomPosition.prototype.createFlag = function (name) {
        createdFlags.push(name);
        s2.Game.flags[name] = { name, memory: {}, remove() { delete s2.Game.flags[name]; } };
        return name;
    };
    const cargo = {
        name: "creep" + "a".repeat(24) + "_5",
        my: false,
        owner: { id: "59ce491bd1d0df62f816a8e6", username: "Screeps" },
        store: { XGH2O: 5000, getUsedCapacity: () => 5000 },
        body: [{ type: s2.CARRY, hits: 100 }],
        ticksToLive: 200,
        pos: { x: 36, y: 21 },
        getActiveBodyparts: () => 0,
    };
    const home = {
        name: "E51S29", my: true, storage: { my: true, store: {} },
        currentEnergyAvailable: 100000, energyAvailable: 100000, level: 8,
    };
    const target = {
        name: "E50S30", controller: {},
        getHostileCreeps: () => [cargo],
        find: () => [],
    };
    s2.Game.rooms = { E51S29: home, E50S30: target };
    s2.StationLab.boostAble = () => boostOk;
    s2.StationLab.generatorBoostResTask = (need) => ({ head: () => ({ taskName: "generatorBoostRes", need }) });
    const spawned = [];
    s2.StationHive.trySpawn = (h, targetRoom, body, role, tasks) => {
        spawned.push({ room: targetRoom, body, role, tasks });
        return "haul" + spawned.length;
    };
    s2.Game.time = 1000;
    s2.StrategyNpcConvoy.execLocal();
    return { s2, createdFlags, spawned, cargo };
}

{
    const r = runLocalConvoyScenario(true);
    assert.ok(r.createdFlags.includes("npcConvoy_E51S29_E50S30"), "scanning E50S30 auto-creates npcConvoy flag without manual setup");
    const intel = r.s2.Memory.npcConvoyLocal.E50S30;
    assert.ok(intel && intel.amount === 5000 && intel.resource === "XGH2O", "local intel recorded");
    assert.equal(r.spawned.length, 1, "boost plan dispatches first boosted hauler immediately");
    assert.equal(r.spawned[0].role, "npcSalvage");
    assert.equal(r.spawned[0].tasks[0].taskName, "npcConvoySalvageLocal");
    const body = r.spawned[0].body;
    assert.equal(body.filter(p => p === r.s2.CARRY).length, 25);
    assert.equal(body.filter(p => p === r.s2.MOVE).length, 25);
    assert.ok(r.spawned[0].tasks.some(t => t.taskName === "generatorBoostRes"), "boosted 25C/25M carries XKH2O boost task");
    // Simulate 1 active hauler: capacity is 5,000 (one-trip full load), must not spawn extra haulers.
    r.s2.Game.creeps.h1 = { memory: { tasks: [{ taskName: "npcConvoySalvageLocal", room: "E50S30" }] } };
    r.s2.Game.time = 1010;
    r.s2.StrategyNpcConvoy.execLocal();
    assert.equal(r.spawned.length, 1, "boosted plan capped at 1 hauler for 5,000 cargo");

    const f = runLocalConvoyScenario(false);
    assert.equal(f.spawned.length, 1);
    const fb = f.spawned[0].body;
    assert.equal(fb.length, 50);
    assert.equal(fb.filter(p => p === f.s2.CARRY).length, 33);
    assert.equal(fb.filter(p => p === f.s2.MOVE).length, 17);
    assert.equal(f.spawned[0].tasks.length, 1, "33C17M fallback needs no lab boost task");
    // Simulate 3 big haulers -> next spawn is the small remainder body (50 left -> 1C1M); then capped at 4 total.
    for (let i = 1; i <= 3; i++) f.s2.Game.creeps["a" + i] = { memory: { tasks: [{ taskName: "npcConvoySalvageLocal", room: "E50S30" }] } };
    f.s2.Game.time = 1010;
    f.s2.StrategyNpcConvoy.execLocal();
    assert.equal(f.spawned.length, 2, "after 3 big haulers exactly 1 small remainder hauler is spawned");
    const sb = f.spawned[1].body;
    assert.equal(sb.filter(p => p === f.s2.CARRY).length, 1, "small remainder hauler has 1 CARRY (50 capacity)");
    assert.equal(sb.filter(p => p === f.s2.MOVE).length, 1);
    f.s2.Game.creeps.a4 = { memory: { tasks: [{ taskName: "npcConvoySalvageLocal", room: "E50S30" }] } };
    f.s2.Game.time = 1020;
    f.s2.StrategyNpcConvoy.execLocal();
    assert.equal(f.spawned.length, 2, "4 active haulers reach total capacity 5,000 -> no further spawn");
}

console.log("PASS shard3 CPU throttling and shard2 efficiency parity");
