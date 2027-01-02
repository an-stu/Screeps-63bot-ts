#!/usr/bin/env node
/**
 * 房间 power 自动售卖回归测试：
 *  1. 每房保留 150000 power，只有超出部分才挂卖单；
 *  2. 低于保留线 / 碎量（<1000）不卖并撤掉残留卖单；同房多卖单收敛为一张；
 *  3. 价格按历史均价、最高外部买价+手续费、最低卖价（带上限）综合定价，不砸盘也不追天价；
 *  4. 剩余挂单量超过 excess 时撤单重挂，避免打穿保留线；
 *  5. 卖单存在时价格变化 >=1% 才改价；storage 超量时派空闲 carrier 往 terminal 补货；
 *  6. powerSellEnabled / powerSellKeep / powerSellMinAmount / powerSellPremium / powerSellMinPrice 生效。
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const pro = s.StrategyMarket;
assert.ok(pro, "StrategyMarket 已挂载");
assert.equal(typeof pro.autoSellPower, "function");
assert.equal(typeof pro.getPowerSellPrice, "function");

const OK = s.OK !== undefined ? s.OK : 0;
const ORDER_SELL = s.ORDER_SELL || "sell";
const ORDER_BUY = s.ORDER_BUY || "buy";
const RESOURCE_POWER = s.RESOURCE_POWER || "power";
s.ORDER_SELL = ORDER_SELL;
s.ORDER_BUY = ORDER_BUY;
s.Game.shard = { name: "shard2" };
s.Game.time = 100000;
s.Game.market.orders = {};
s.Game.market._dealedOrder = {};
s.Game.rooms = {};
s.Memory.marketSettings = {};
s.Memory.rooms = {};
s.Logger = s.Logger || { log: () => {} };
s.StationHive = s.StationHive || {};
s.StationHive.isEnergyAbundant = () => true;
s.Utils = s.Utils || {};
s.Utils.terminalLinked = () => true;
if (s.UtilsTask) {
    s.UtilsTask.task = (target, taskName, regFun, ops) => ({
        taskName, id: target && target.id, resType: ops && ops.resType,
        resCount: ops && ops.resCount, regFun,
    });
}
s.StrategyMarketPrice.getResTypeHistory = () => 2000;
pro.getTxCostUnit = () => 0.5;

function makeStore(init, cap = 300000) {
    const st = Object.assign({}, init);
    const used = (res) => res === undefined
        ? Object.keys(st).filter(k => typeof st[k] === "number").reduce((a, k) => a + st[k], 0)
        : (st[res] || 0);
    Object.defineProperties(st, {
        getUsedCapacity: { value: (res) => used(res), enumerable: false },
        getFreeCapacity: { value: (res) => Math.max(0, cap - used(res)), enumerable: false },
        getCapacity: { value: () => cap, enumerable: false },
    });
    return st;
}
function makeRoom(storagePower, terminalPower, carriers = []) {
    const storage = { id: "st1", my: true, store: makeStore({ power: storagePower, energy: 200000 }, 1000000) };
    const terminal = { id: "tm1", my: true, cooldown: 0, _send: false, isActive: () => true,
        store: makeStore({ power: terminalPower, energy: 50000 }, 300000) };
    const room = { name: "E51S26", my: true, storage, terminal, creeps(role) { return role === "carrier" ? carriers : []; } };
    return room;
}
function makeCarrier() {
    const tasks = [];
    return { id: "c1", name: "c1", isFree: () => true, storeEmpty: () => true, ticksToLive: 500,
        tasks, addTask(t) { tasks.push(...(Array.isArray(t) ? t : [t])); } };
}

let state;
let nextId = 1;
function setPriceStubs(history, asks = [], bids = []) {
    s.StrategyMarketPrice.getResTypeHistory = () => history;
    state.asks = asks.map((p, i) => ({ id: "extS" + i, type: ORDER_SELL, resourceType: RESOURCE_POWER,
        price: p, amount: 5000, remainingAmount: 5000, roomName: "W1N1" }));
    state.bids = bids.map((p, i) => ({ id: "extB" + i, type: ORDER_BUY, resourceType: RESOURCE_POWER,
        price: p, amount: 5000, remainingAmount: 5000, roomName: "W2N2" }));
    pro.getAllOrdersCacheList = (res, type) => {
        assert.equal(res, RESOURCE_POWER);
        return type === ORDER_SELL ? state.asks : state.bids;
    };
}
function reset(room, existingOrders = [], credits = 1e12) {
    state = { created: [], cancelled: [], changed: [], asks: [], bids: [] };
    nextId = 1;
    s.Game.rooms = { [room.name]: room };
    s.Game.market.orders = {};
    for (const o of existingOrders) s.Game.market.orders[o.id] = Object.assign({ type: ORDER_SELL, resourceType: RESOURCE_POWER, roomName: room.name }, o);
    s.Game.market.credits = credits;
    s.Game.market.createOrder = (o) => {
        state.created.push(Object.assign({}, o));
        const id = "new" + (nextId++);
        s.Game.market.orders[id] = { id, type: o.type, resourceType: o.resourceType, price: o.price,
            remainingAmount: o.totalAmount, totalAmount: o.totalAmount, roomName: o.roomName };
        return OK;
    };
    s.Game.market.cancelOrder = (id) => {
        state.cancelled.push(id);
        delete s.Game.market.orders[id];
        return OK;
    };
    s.Game.market.changeOrderPrice = (id, price) => {
        state.changed.push([id, price]);
        if (s.Game.market.orders[id]) s.Game.market.orders[id].price = price;
        return OK;
    };
    setPriceStubs(2000, [1800], [1500]);
}

// 1. 超出 150000 的部分自动挂卖
{
    const room = makeRoom(160000, 3000);
    reset(room);
    pro.autoSellPower(room);
    assert.equal(state.created.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(state.created[0])), {
        type: ORDER_SELL, resourceType: RESOURCE_POWER, price: 2000, totalAmount: 13000, roomName: "E51S26",
    });
    assert.equal(state.created[0].totalAmount, 13000, "只卖 total - 150000");
}

// 2. 保留线以下不卖，并撤掉残留卖单
{
    const room = makeRoom(147000, 3000);
    reset(room, [{ id: "old1", price: 1900, remainingAmount: 5000, totalAmount: 5000 }]);
    pro.autoSellPower(room);
    assert.equal(state.created.length, 0);
    assert.deepEqual(state.cancelled, ["old1"], "跌破保留线时撤掉残留卖单");

    const room2 = makeRoom(150000, 0);
    reset(room2, [{ id: "old2", price: 1900, remainingAmount: 1000, totalAmount: 1000 }]);
    pro.autoSellPower(room2);
    assert.equal(state.created.length, 0, "恰好 150000 不卖");
    assert.deepEqual(state.cancelled, ["old2"]);
}

// 3. 碎量低于最小批量不卖；可配置
{
    const room = makeRoom(150000, 500);
    reset(room);
    pro.autoSellPower(room);
    assert.equal(state.created.length, 0, "excess=500 < 默认 1000 不卖");
    s.Memory.marketSettings = { powerSellMinAmount: 500 };
    pro.autoSellPower(room);
    assert.equal(state.created.length, 1);
    assert.equal(state.created[0].totalAmount, 500);
    s.Memory.marketSettings = {};
}

// 4. 补 terminal：storage 里的 excess 派空闲车搬去 terminal
{
    const carrier = makeCarrier();
    const room = makeRoom(200000, 3000, [carrier]);
    reset(room);
    pro.autoSellPower(room);
    assert.equal(state.created.length, 1);
    assert.equal(state.created[0].totalAmount, 53000);
    assert.equal(carrier.tasks.length, 2, "派一趟 storage -> terminal");
    assert.deepEqual([carrier.tasks[0].taskName, carrier.tasks[0].id, carrier.tasks[0].resType, carrier.tasks[0].resCount],
        ["fillRes", "tm1", RESOURCE_POWER, 50000]);
    assert.deepEqual([carrier.tasks[1].taskName, carrier.tasks[1].id, carrier.tasks[1].resType, carrier.tasks[1].resCount],
        ["carryRes", "st1", RESOURCE_POWER, 50000]);
}

// 5. 同房多卖单收敛为一张；剩余量 > excess 时撤单重挂，防止打穿保留线
{
    const room = makeRoom(157500, 3000); // excess = 10500
    reset(room, [
        { id: "o1", price: 2000, remainingAmount: 6000, totalAmount: 10000 },
        { id: "o2", price: 2000, remainingAmount: 3000, totalAmount: 3000 },
    ]);
    pro.autoSellPower(room);
    assert.deepEqual(state.cancelled, ["o2"], "只留一张 power 卖单");
    assert.equal(state.created.length, 0, "剩余不超过 excess 不额外建单");

    const room2 = makeRoom(157500, 3000); // excess = 10500
    reset(room2, [{ id: "big", price: 2000, remainingAmount: 20000, totalAmount: 20000 }]);
    pro.autoSellPower(room2);
    assert.deepEqual(state.cancelled, ["big"], "挂单剩余量大于 excess 先撤单");
    assert.equal(state.created.length, 1);
    assert.equal(state.created[0].totalAmount, 10500);
}

// 6. 已有卖单：价格变化 >=1% 才改价
{
    const room = makeRoom(160000, 3000);
    reset(room, [{ id: "ord1", price: 1500, remainingAmount: 13000, totalAmount: 13000 }]);
    pro.autoSellPower(room);
    assert.deepEqual(state.changed, [["ord1", 2000]], "明显偏离目标价则改价");
    assert.equal(state.created.length, 0);

    const room2 = makeRoom(160000, 3000);
    reset(room2, [{ id: "ord2", price: 1990, remainingAmount: 13000, totalAmount: 13000 }]);
    pro.autoSellPower(room2);
    assert.equal(state.changed.length, 0, "差异 <1% 不改价避免手续费抖动");
}

// 7. 价格：历史均价 / 最高买价+手续费 / 最低卖价（上限历史*1.5）/ 覆盖价
{
    setPriceStubs(2000, [1800], [1500]);
    assert.equal(pro.getPowerSellPrice(), 2000);
    setPriceStubs(1000, [900], [1200]);
    assert.equal(pro.getPowerSellPrice(), 1272, "覆盖最高买价 +6%，不低于最低卖价");
    setPriceStubs(2000, [2500], [0]);
    assert.equal(pro.getPowerSellPrice(), 2500, "不主动低于最低卖价砸盘");
    setPriceStubs(2000, [10000], [0]);
    assert.equal(pro.getPowerSellPrice(), 3000, "不追异常天价（历史*1.5 封顶）");
    setPriceStubs(0, [], []);
    assert.equal(pro.getPowerSellPrice(), 0.01, "无行情兜底 0.01");
    s.Memory.marketSettings = { powerSellPremium: 2, powerSellMinPrice: 5000 };
    setPriceStubs(1000, [900], [0]);
    assert.equal(pro.getPowerSellPrice(), 5000, "powerSellPremium / powerSellMinPrice 生效");
    s.Memory.marketSettings = {};
}

// 8. 配置：powerSellKeep / powerSellEnabled 开关
{
    const room = makeRoom(160000, 3000);
    reset(room);
    s.Memory.marketSettings = { powerSellKeep: 200000 };
    pro.autoSellPower(room);
    assert.equal(state.created.length, 0, "提高保留线后不卖");
    s.Memory.marketSettings = {};

    reset(room, [{ id: "keep", price: 2000, remainingAmount: 5000, totalAmount: 5000 }]);
    s.Memory.marketSettings = { powerSellEnabled: false };
    pro.autoSellPower(room);
    assert.equal(state.created.length, 0);
    assert.equal(state.cancelled.length, 0, "关闭开关不动订单");
    s.Memory.marketSettings = {};
}

// 9. credits 不足支付订单手续费时不建单
{
    const room = makeRoom(160000, 3000);
    reset(room, [], 100);
    pro.autoSellPower(room);
    assert.equal(state.created.length, 0, "credits < 5% fee 不建单");
}

// 10. 超保留线房间不再被 terminal 内部归位把 power 拉回 storage
{
    const room = makeRoom(150000, 53000);
    s.StrategyResourceBalance.update(room);
    const cache = s.StrategyResourceBalance.resRoomBalanceCache[room.name] || {};
    assert.equal(cache[RESOURCE_POWER], undefined, "excess power 留给卖单，不被内部平衡拉回 storage");
    const low = makeRoom(3000, 5000);
    s.StrategyResourceBalance.update(low);
    const cacheLow = s.StrategyResourceBalance.resRoomBalanceCache[low.name] || {};
    assert.equal(cacheLow[RESOURCE_POWER], 1, "未超保留线的房间仍正常归位");
}

// 11. exec 接线
{
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "strategies", "market.ts"), "utf8");
    assert.match(src, /pro\.autoSellPower\(room\);/);
}

console.log("test-power-sell ok");
