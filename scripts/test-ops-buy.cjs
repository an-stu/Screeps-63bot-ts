#!/usr/bin/env node
/**
 * 房间 ops 不足时市场直接采购（autoBuyRoomOps）回归测试：
 *  - ops 低于目标时从最便宜的有效卖单 deal，按 gap/terminal 余量/运费上限成交；
 *  - ops 充足、价格超上限、terminal 余量/能量不足、开关关闭时不买；
 *  - Memory.marketSettings.opsBuyTarget / opsBuyMaxPrice 生效；
 *  - exec 的通用买入表不再重复处理 ops。
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const pro = s.StrategyMarket;
assert.ok(pro, "StrategyMarket 已挂载");
assert.equal(typeof pro.autoBuyRoomOps, "function");

const OK = s.OK !== undefined ? s.OK : 0;
s.ORDER_SELL = s.ORDER_SELL || "sell";
s.ORDER_BUY = s.ORDER_BUY || "buy";
s.Utils = s.Utils || {};
s.Utils.terminalLinked = () => true;
s.Memory.marketSettings = {};
s.Memory.rooms = {};
s.StrategyMarketPrice.getResTypeHistory = () => 0.5;
pro.getTxCostUnit = () => 0.5;

function makeStore(init, cap = 300000) {
    const st = Object.assign({}, init);
    Object.defineProperties(st, {
        getUsedCapacity: {
            value: function (res) {
                return res === undefined
                    ? Object.keys(st).filter(k => typeof st[k] === "number").reduce((a, k) => a + st[k], 0)
                    : (st[res] || 0);
            },
            enumerable: false,
        },
        getFreeCapacity: {
            value: function (res) { return Math.max(0, cap - (st[res] || 0)); },
            enumerable: false,
        },
    });
    return st;
}

function makeRoom(storageOps, termOps = 0, termEnergy = 50000, termCap = 300000) {
    const storage = { my: true, store: makeStore({ ops: storageOps }, 1000000) };
    const terminal = { my: true, cooldown: 0, _send: false, isActive: () => true, store: makeStore({ ops: termOps, energy: termEnergy }, termCap) };
    return { name: "E51S26", my: true, storage, terminal };
}

let state;
function reset(room, orders, credits = 1e9) {
    state = { deals: [], orders };
    s.Game.rooms = { [room.name]: room };
    s.Game.market.orders = {};
    s.Game.market.credits = credits;
    s.Game.market._dealedOrder = {};
    s.Game.market.deal = (id, amount, roomName) => {
        state.deals.push({ id, amount, roomName });
        return OK;
    };
    pro.getAllOrdersCacheList = (res, type) => {
        assert.equal(res, "ops");
        assert.equal(type, "sell");
        return state.orders;
    };
}
function order(id, price, amount, roomName = "W1N1") {
    return { id, type: "sell", resourceType: "ops", price, amount, remainingAmount: amount, roomName };
}

// 1. ops 不足：按 gap 成交最便宜的卖单
{
    const room = makeRoom(100);
    reset(room, [order("o2", 320, 4000), order("o1", 300, 1000)]);
    assert.equal(pro.autoBuyRoomOps(room), true);
    // 先吃 400 单 1000，再吃 500 单剩余的 1900（gap=2900）
    assert.equal(state.deals.length, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(state.deals[0])), { id: "o1", amount: 1000, roomName: "E51S26" });
    assert.deepEqual(JSON.parse(JSON.stringify(state.deals[1])), { id: "o2", amount: 1900, roomName: "E51S26" });
}

// 2. ops 已达标不买
{
    const room = makeRoom(3000);
    reset(room, [order("o1", 400, 4000)]);
    assert.equal(pro.autoBuyRoomOps(room), false);
    assert.equal(state.deals.length, 0);
}

// 3. 默认上限 350：超过（含实盘高价 522/664）不买；<=350（含运费折算）可买
{
    const room = makeRoom(0, 0, 50000, 300000);
    reset(room, [order("o1", 351, 4000), order("o2", 522.82, 5000), order("o3", 664, 2000)]);
    assert.equal(pro.autoBuyRoomOps(room), false, "351/522/664 均被默认 350 上限拦截");
    assert.equal(state.deals.length, 0);
    reset(room, [order("o1", 349, 4000)]);
    assert.equal(pro.autoBuyRoomOps(room), true);
    assert.equal(state.deals.length, 1);
}

// 4. Memory.marketSettings.opsBuyMaxPrice / opsBuyTarget 覆盖
{
    s.Memory.marketSettings = { opsBuyMaxPrice: 600, opsBuyTarget: 10000 };
    const room = makeRoom(0, 0, 50000, 300000);
    reset(room, [order("o1", 700, 12000)]);
    assert.equal(pro.autoBuyRoomOps(room), false, "700 > 覆盖后的 600");
    reset(room, [order("o1", 500, 12000)]);
    assert.equal(pro.autoBuyRoomOps(room), true);
    assert.equal(state.deals[0].amount, 10000, "目标 10000 决定 gap");
    s.Memory.marketSettings = {};
}

// 5. terminal 余量限制；terminal 能量不足付运费/低于 2000 不买
{
    const room = makeRoom(0, 0, 50000, 500);
    reset(room, [order("o1", 300, 4000)]);
    assert.equal(pro.autoBuyRoomOps(room), true);
    assert.equal(state.deals[0].amount, 500, "受 terminal freeCapacity 限制");

    const lowE = makeRoom(0, 0, 2000, 300000);
    reset(lowE, [order("o1", 300, 4000)]);
    assert.equal(pro.autoBuyRoomOps(lowE), false, "terminal 能量 <= 2000 不买");

    const tight = makeRoom(0, 0, 3000, 300000);
    reset(tight, [order("o1", 300, 4000)]);
    pro.getTxCostUnit = () => 1; // tx=1 energy / ops，可用 1000 energy => 最多 1000 ops
    assert.equal(pro.autoBuyRoomOps(tight), true);
    assert.equal(state.deals[0].amount, 1000, "按 (termE-2000)/txUnit 限制数量");
    pro.getTxCostUnit = () => 0.5;
}

// 6. 开关关闭、credits 不足、订单断链/无效不买
{
    s.Memory.marketSettings = { opsBuyEnabled: false };
    const room = makeRoom(0);
    reset(room, [order("o1", 300, 4000)]);
    assert.equal(pro.autoBuyRoomOps(room), false);
    s.Memory.marketSettings = {};

    reset(room, [order("o1", 300, 4000)], 50000);
    assert.equal(pro.autoBuyRoomOps(room), false, "credits 不足 100000 不买");

    reset(room, [order("o1", 300, 4000)]);
    s.Utils.terminalLinked = () => false;
    assert.equal(pro.autoBuyRoomOps(room), false, "断链订单跳过");
    s.Utils.terminalLinked = () => true;
}

// 7. exec 通用买入表跳过 ops，避免双买
{
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "strategies", "market.ts"), "utf8");
    assert.match(src, /if \(resType === RESOURCE_OPS\) continue;/);
    assert.match(src, /if \(pro\.autoBuyRoomOps\(room\)\) return;/);
}


// 8. 未激活 terminal 不买（RCL<6 不能 deal）
{
    const room = makeRoom(0, 0, 50000, 300000);
    room.terminal.isActive = () => false;
    reset(room, [order("o1", 300, 4000)]);
    assert.equal(pro.autoBuyRoomOps(room), false, "inactive terminal skips ops deal");
    assert.equal(state.deals.length, 0);
}

// 9. GCL terminalProcess 不把 ops 推回供能房（防止买→推回→再买死循环）
{
    const sent = [];
    const gRoom = {
        name: "E59S27", level: 6, my: true,
        terminal: {
            store: makeStore({ ops: 800, energy: 80000, Z: 4000 }),
            isActive: () => true,
            send: (res, amount, to) => { sent.push([res, amount, to]); return s.OK; },
        },
        storage: { store: makeStore({ ops: 0, energy: 50000 }) },
    };
    Object.defineProperty(gRoom.terminal.store, "getResTypeList", { value: function () { return Object.keys(this).filter(k => typeof this[k] === "number" && this[k] > 0); }, enumerable: false });
    const flag = { room: gRoom, memory: {}, pos: { roomName: "E59S27" }, getRoomName: () => "E58S26" };
    const fromRoom = { name: "E58S26", my: true };
    const oldNormal = s.ManagerRooms.getNormalRoom;
    s.ManagerRooms.getNormalRoom = () => [];
    s.StrategyGCLRoom.terminalProcess(flag, fromRoom);
    s.ManagerRooms.getNormalRoom = oldNormal;
    assert.equal(sent.some(x => x[0] === "ops"), false, "ops must NOT be pushed back to supply room by terminalProcess");
    assert.equal(sent.some(x => x[0] === "Z" && x[1] === 4000 && x[2] === "E58S26"), true, "non-avoid resources still pushed normally");
}

console.log("test-ops-buy ok");
