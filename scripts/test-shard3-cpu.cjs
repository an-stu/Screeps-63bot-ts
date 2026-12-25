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

console.log("PASS shard3 CPU throttling and shard2 efficiency parity");
