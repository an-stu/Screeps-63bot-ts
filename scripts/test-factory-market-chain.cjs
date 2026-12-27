#!/usr/bin/env node
/**
 * shard2 工厂低频选品与 metal/alloy 净收益比价回归测试（在 TS 打包产物上运行真实函数）。
 *
 * 背景（线上实测根因）：
 *  1. `chainPlan` 每 10 tick 重算且把卡在 factory.store 的尾货计入全 shard 库存、中间品有零散库存就截断递归，
 *     导致 plan.need 漏掉 frame 等缺口，L5 房本地 frame=1 时 rankedBatch 返回空、L5 停产 machine 退压 bar；
 *  2. 链中间品 frame/hydraulics 被 getBestCommoditiesToSell 拿去市场外卖，而 hydraulics 单卖 factoryQuote
 *     又不 viable，上游不造/下游不够；
 *  3. `highLevel.ts carrierManager` 里工厂进料/清货任务包在 `if (StorageCarryEnergyTasks.length)` 内且排在
 *     核弹之后，前面把车用完或能量任务为空就派不出车，E51S29 3 个 frame 在 factory.store 躺 135+ tick；
 *  4. `STAT_PRODUCE` 用 `store[type] === components[type]` 提前清厂，2 批料做 1 批就 clear 重来；
 *  5. `alloy` 低于 3000 才产、不挂卖、metal 原矿溢出直接卖，不看 alloy 与 metal 谁净收益高。
 *
 * 用法：先 npm run build，再 node scripts/test-factory-market-chain.cjs [bundlePath]
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const bundlePath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'dist', 'main.js');
const mockSandbox = require('./mock-sandbox.cjs');

if (!Array.prototype.head) Object.defineProperty(Array.prototype, 'head', { value: function () { return this[0]; }, configurable: true });
if (!Array.prototype.last) Object.defineProperty(Array.prototype, 'last', { value: function () { return this[this.length - 1]; }, configurable: true });
if (!Array.prototype.sum) Object.defineProperty(Array.prototype, 'sum', { value: function () { return this.reduce((a, b) => a + b, 0); }, configurable: true });
if (!Array.prototype.maxBy) Object.defineProperty(Array.prototype, 'maxBy', { value: function (fn) { return this.reduce((best, x) => (best === undefined || fn(x) > fn(best) ? x : best), undefined); }, configurable: true });
if (!Array.prototype.minBy) Object.defineProperty(Array.prototype, 'minBy', { value: function (fn) { return this.reduce((best, x) => (best === undefined || fn(x) < fn(best) ? x : best), undefined); }, configurable: true });

const env = mockSandbox.createSandbox({ otherShard: true, extraConstants: mockSandbox.loadOfficialConstants() });
const { sandbox } = env;
const code = fs.readFileSync(bundlePath, 'utf8');
const fn = vm.runInContext(`(function(require, module, exports, __filename, __dirname) {\n${code}\n})`, env.context, { filename: bundlePath });
const mod = { exports: {} };
fn(sandbox.require, mod, mod.exports, bundlePath, path.dirname(bundlePath));

const S = sandbox;
Object.assign(S, {
    ORDER_BUY: S.ORDER_BUY || 'buy', ORDER_SELL: S.ORDER_SELL || 'sell',
    OK: S.OK || 0, ERR_INVALID_TARGET: S.ERR_INVALID_TARGET !== undefined ? S.ERR_INVALID_TARGET : -7,
    ERR_NOT_ENOUGH_RESOURCES: S.ERR_NOT_ENOUGH_RESOURCES !== undefined ? S.ERR_NOT_ENOUGH_RESOURCES : -6,
    ERR_BUSY: S.ERR_BUSY !== undefined ? S.ERR_BUSY : -4,
    ERR_TIRED: S.ERR_TIRED !== undefined ? S.ERR_TIRED : -11,
    FIND_FLAGS: S.FIND_FLAGS || 107,
});
S.Memory.rooms = S.Memory.rooms || {};
S.Utils = S.Utils || {};
S.Utils.terminalLinked = () => true;
S.StationDefense = S.StationDefense || {};
S.StationDefense.conserving = () => false;

// 内置市场外部状态（所有测试共享同一 VM 沙箱，用 resetMarket 隔离）
const state = {
    hist: {},
    info: {},          // calculateAllCommoditiesProfit 返回的 commodities 表
    marketPriceMap: {},
    basePriceMap: {},
    externalOrders: [],
    createdOrders: [],
    deals: [],
    canceled: [],
    orderSeq: 1,
    roomLevels: {},    // roomName -> OPF PC 等级（0 = 非 OPF 普通房）
    rooms: [],
};

function makeStore(initial = {}, cap = 300000) {
    const st = Object.assign({}, initial);
    Object.defineProperties(st, {
        getUsedCapacity: { value: function (res) { return res === undefined ? Object.keys(st).reduce((s, k) => s + (st[k] || 0), 0) : (st[res] || 0); }, enumerable: false },
        getFreeCapacity: { value: function (res) { return Math.max(0, cap - st.getUsedCapacity(res)); }, enumerable: false },
        getAllResTypeCount: { value: function () { return Object.keys(st).filter(k => (st[k] || 0) > 0).reduce((s, k) => s + st[k], 0); }, enumerable: false },
        getResTypeList: { value: function () { return Object.keys(st).filter(k => (st[k] || 0) > 0); }, enumerable: false },
        getCapacity: { value: function () { return cap; }, enumerable: false },
    });
    return st;
}

function makeRoom(name, opts = {}) {
    const stInitial = opts.storage || {};
    const teInitial = opts.terminal || {};
    const faInitial = opts.factoryStore || {};
    const st = makeStore(stInitial, opts.storageCap || 900000);
    const te = makeStore(teInitial, 300000);
    const fa = makeStore(faInitial, 50000);
    const room = {
        name, my: true, level: 8, _L: opts.L || 0, hashCode: () => (opts.hash || 7),
        storage: { id: name + '_storage', pos: { x: 20, y: 20, roomName: name }, store: st },
        terminal: { id: name + '_terminal', pos: { x: 24, y: 24, roomName: name }, my: true, store: te, cooldown: 0, _send: false, isActive: () => true },
        factory: opts.noFactory ? null : {
            id: name + '_factory', pos: { x: 25, y: 25, roomName: name },
            level: opts.factoryLevel !== undefined ? opts.factoryLevel : (opts.L || 0),
            cooldown: 0, store: fa, effects: [],
            produce: (resType) => {
                const c = S.COMMODITIES[resType];
                for (const k in c.components) if ((fa[k] || 0) < c.components[k]) return S.ERR_NOT_ENOUGH_RESOURCES;
                for (const k in c.components) fa[k] -= c.components[k];
                fa[resType] = (fa[resType] || 0) + c.amount;
                room.factory.cooldown = c.cooldown;
                return S.OK;
            },
        },
        _opf: (opts.L || 0) > 0,
        find: (type) => (type === S.FIND_FLAGS && room._opf ? [{ name: 'OPF_PC_' + name, pos: { x: 10, y: 10 }, getNameSplit: () => ['OPF', 'PC'] }] : []),
        flags: () => [],
        link: [],
        container: [],
        energyCapacityAvailable: 20000,
        energyAvailable: 20000,
        getEnergyAvailable: () => 20000,
        creeps: (role) => {
            if (role && role !== 'carrier') return [];
            return room._creeps || [];
        },
        _creeps: opts.creeps || [],
        memory: opts.memory || {},
    };
    return room;
}

function buildProfitInfo(key) {
    const r = S.COMMODITIES[key];
    const override = state.info[key] || {};
    const totalCost = override.totalCost !== undefined ? override.totalCost : 1000;
    const marketPrice = override.marketPrice !== undefined ? override.marketPrice : totalCost * 2;
    const level = r?.level || 0;
    const componentDetails = {};
    if (r?.components) for (const k of Object.keys(r.components)) componentDetails[k] = { amount: r.components[k], price: state.hist[k] || 10, cost: r.components[k] * (state.hist[k] || 10) };
    const profit = marketPrice - totalCost;
    return {
        level, totalCost, marketPrice, profit,
        profitMargin: totalCost > 0 ? profit / totalCost * 100 : 0,
        minimumSellPrice: totalCost * 1.15, suggestedPrice: marketPrice,
        components: r?.components || {}, componentDetails,
    };
}

let clock = 100000;
function resetMarket() {
    clock += 100000; // 单调递增时钟，避免模块内缓存 TTL 跨用例残留
    // 给全部资源一个正的默认历史价，避免 chainCost/factoryQuote 因 0 价返回 Infinity/undefined
    const allRes = S.RESOURCES_ALL || Object.keys(S.COMMODITIES || {});
    state.hist = { energy: 50, ops: 5, G: 1000 };
    for (const r of allRes) if (!(r in state.hist)) state.hist[r] = 100;
    state.hist.metal = 100; state.hist.alloy = 2000; state.hist.zynthium_bar = 800; state.hist.Z = 100;
    state.marketPriceMap = {}; state.basePriceMap = {};
    state.info = {};
    for (const k of Object.keys(S.COMMODITIES || {})) state.info[k] = buildProfitInfo(k);
    state.externalOrders = [];
    state.createdOrders = [];
    state.deals = [];
    state.canceled = [];
    state.roomLevels = {};
    state.rooms = [];
    S.Game.rooms = {};
    S.Game.market.orders = {};
    S.Game.market.credits = 100000000000;
    S.Game.time = 100000;
    S.Memory.marketSettings = { slowPassTicks: 40 };
    delete S.Memory.t3BoostSell;
    delete S.Memory.factoryChain;
    delete S.Memory.commodityWatch;
    delete S.Game._factoryPlan;
    S.Memory.cpuFeatures = S.Memory.cpuFeatures || {};
}

S.StrategyMarketPrice.getResTypeHistory = (k) => state.hist[k] || 0;
S.StrategyMarketPrice.getMarketPriceMap = () => {
    if (!Object.keys(state.marketPriceMap).length) {
        for (const k of Object.keys(state.info)) state.marketPriceMap[k] = state.info[k].marketPrice;
        for (const k of Object.keys(state.hist)) if (!(k in state.marketPriceMap)) state.marketPriceMap[k] = state.hist[k];
    }
    return state.marketPriceMap;
};
S.StrategyMarketPrice.getBaseResTypeHistory = () => {
    if (!Object.keys(state.basePriceMap).length) for (const k of Object.keys(state.hist)) state.basePriceMap[k] = state.hist[k];
    return state.basePriceMap;
};
S.StrategyMarketPrice.getRecentDailyHigh = (k) => (state.info[k] ? state.info[k].marketPrice : 0);
S.StrategyMarketPrice.getHistory = () => [];
S.StrategyMarketPrice.calculateAllCommoditiesProfit = () => ({ commodities: state.info, minimumMargin: 15 });

S.Game.market.getAllOrders = (filter) => {
    const all = state.externalOrders.concat(Object.values(S.Game.market.orders));
    return all.filter(o => (!filter || (!filter.type || o.type === filter.type) && (!filter.resourceType || o.resourceType === filter.resourceType)));
};
S.StrategyMarket.getAllOrdersCacheList = (res, type) =>
    S.Game.market.getAllOrders({ resourceType: res, type });
S.Game.market.calcTransactionCost = () => 0;
S.Game.market.createOrder = (spec) => {
    const id = 'myorder_' + (state.orderSeq++);
    const o = Object.assign({ id, remainingAmount: spec.totalAmount, type: spec.type }, spec);
    S.Game.market.orders[id] = o;
    state.createdOrders.push(o);
    return S.OK;
};
S.Game.market.cancelOrder = (id) => {
    if (S.Game.market.orders[id]) {
        delete S.Game.market.orders[id];
        state.canceled.push(id);
        return S.OK;
    }
    return S.ERR_INVALID_TARGET;
};
S.Game.market.getOrderById = (id) => S.Game.market.orders[id] || state.externalOrders.find(o => o.id === id) || null;
S.Game.market.deal = (id, amount, roomName) => {
    const o = S.Game.market.orders[id] || state.externalOrders.find(x => x.id === id);
    if (!o || o.amount < amount) return S.ERR_INVALID_TARGET;
    state.deals.push({ id, amount, roomName, resourceType: o.resourceType, price: o.price, type: o.type });
    o.amount -= amount;
    if (o.remainingAmount !== undefined) o.remainingAmount -= amount;
    return S.OK;
};

S.ManagerRooms.getNormalRoom = () => state.rooms;
S.StrategyFactoryPowerCreep.getPowerFactoryLevel = (r) => state.roomLevels[r.name] || r._L || 0;
S.StrategyFactoryPowerCreep.getPowerCreep = (r) => ({
    ticksToLive: 1000, store: { ops: 500 }, mainRoom: () => r, name: 'PC_' + r.name,
});
if (S.StationHive) S.StationHive.isEnergyAbundant = () => true;
if (S.ManagerFlags) S.ManagerFlags.getFlagsByPrefix = () => Object.values(S.Game.rooms)
    .filter(r => (S.StrategyFactoryPowerCreep.getPowerFactoryLevel(r) || 0) > 0)
    .map(r => ({ name: 'OPF_PC_' + r.name, pos: { roomName: r.name } }));

function addExternalOrder(resourceType, type, price, amount, roomName = 'W50N50') {
    const o = { id: 'ext_' + (state.orderSeq++), resourceType, type, price, amount, remainingAmount: amount, roomName };
    state.externalOrders.push(o);
    return o;
}

function refreshInfo() {
    state.marketPriceMap = {};
    state.basePriceMap = {};
    for (const k of Object.keys(S.COMMODITIES)) {
        const prev = state.info[k] || {};
        state.info[k] = buildProfitInfo(k);
        if (prev.profitMargin !== undefined && !(state.info[k]._manual)) state.info[k] = prev;
    }
}

let passed = 0;
function test(name, fnBody) {
    try { fnBody(); passed++; console.log('PASS', name); }
    catch (e) { console.error('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; }
}

// ---------------------------------------------------------------------------
test('depositL0Quote：alloy 净收益高时 makeL0=true，全链成本含原矿机会成本与 bar/能量投入（精确口径）', () => {
    resetMarket();
    // metal 买单 100、alloy 买单 2000、zynthium_bar 卖单 800、Z 买单 100、能量历史 50
    state.hist.metal = 100; state.hist.alloy = 2000; state.hist.Z = 100; state.hist.energy = 50;
    addExternalOrder('metal', 'buy', 100, 10000);
    addExternalOrder('alloy', 'buy', 2000, 10000);
    addExternalOrder('zynthium_bar', 'sell', 800, 5000);
    addExternalOrder('Z', 'buy', 100, 5000);
    const room = makeRoom('E41S19', { L: 0 });
    const q = S.StrategyMarket.depositL0Quote(room, 'metal');
    assert.equal(q.valid, true);
    assert.equal(q.rawNetUnit, 100, 'rawNetUnit = 买单净价 100');
    assert.equal(q.l0NetUnit, 2000, 'l0NetUnit = 买单净价 2000');
    // 自压 bar：5*Z(100) + 2*energy(50) = 600，低于买 bar 800 → 用自压成本 600
    assert.equal(q.barCostPerUnit, 600);
    // 每批 20 alloy：bar 20*600=12000 + energy 40*50=2000 = 14000
    assert.equal(q.otherCostPerBatch, 14000);
    assert.equal(q.rawBatchRevenue, 100 * 100); // 10000
    assert.equal(q.l0BatchRevenue, 20 * 2000);  // 40000
    assert.equal(q.netProfitPerBatch, 40000 - (10000 + 14000)); // +16000
    assert.equal(q.unitCost, 1200);
    assert.equal(q.floorUnit, 1200);
    assert.equal(q.makeL0, true);
});

test('depositL0Quote：metal 直卖更赚时 makeL0=false（alloy 售价低于 metal+投入全成本）', () => {
    resetMarket();
    state.hist.metal = 600; state.hist.alloy = 1500; state.hist.Z = 100; state.hist.energy = 50;
    addExternalOrder('metal', 'buy', 600, 10000);
    addExternalOrder('alloy', 'buy', 1500, 10000);
    addExternalOrder('zynthium_bar', 'sell', 800, 5000);
    addExternalOrder('Z', 'buy', 100, 5000);
    const room = makeRoom('E41S19', { L: 0 });
    const q = S.StrategyMarket.depositL0Quote(room, 'metal');
    assert.equal(q.rawNetUnit, 600);
    assert.equal(q.l0NetUnit, 1500);
    assert.equal(q.rawBatchRevenue, 60000);
    assert.equal(q.l0BatchRevenue, 30000);
    assert.equal(q.netProfitPerBatch, 30000 - (60000 + 14000));
    assert.equal(q.makeL0, false);
});

test('autoSellDeposit：L0 更赚时撤 metal 卖单并挂 alloy 卖单（>=floorUnit，保留周转底仓）', () => {
    resetMarket();
    state.hist.metal = 100; state.hist.alloy = 2000; state.hist.Z = 100; state.hist.energy = 50;
    addExternalOrder('metal', 'buy', 100, 10000);
    addExternalOrder('alloy', 'buy', 2000, 10000);
    addExternalOrder('zynthium_bar', 'sell', 800, 5000);
    addExternalOrder('Z', 'buy', 100, 5000);
    const room = makeRoom('E41S19', { L: 0, storage: { metal: 103740, alloy: 4000 }, terminal: { energy: 50000 } });
    S.StrategyMarket.autoSellDeposit(room);
    // 第一次调用：metal 卖单尚无 -> 本次挂 alloy；再预置一个 metal 卖单验证下一次被撤
    S.StrategyMarket.autoSellDeposit(room);
    assert.equal(Object.values(S.Game.market.orders).filter(o => o.resourceType === 'metal' && o.type === 'sell').length, 0, 'L0 模式下不得有 metal 原矿卖单');
    const aOrders = Object.values(S.Game.market.orders).filter(o => o.resourceType === 'alloy' && o.type === 'sell');
    assert.equal(aOrders.length, 1, 'L0 模式下挂 1 张 alloy 卖单');
    assert.ok(aOrders[0].price >= 1200, 'alloy 挂单价不低于全成本 floorUnit');
    assert.ok(aOrders[0].totalAmount <= 4000 - 1200 + 1, 'alloy 挂卖量不超过扣除周转底仓后的余量');

    // 放入一张旧的 metal 卖单，验证被撤
    const mOrd = { id: 'old_metal_sell', type: 'sell', resourceType: 'metal', roomName: room.name, price: 100, totalAmount: 500, remainingAmount: 500 };
    S.Game.market.orders[mOrd.id] = mOrd;
    S.StrategyMarket.autoSellDeposit(room);
    assert.equal(S.Game.market.orders[mOrd.id], undefined, '切到 alloy 模式后旧 metal 卖单被撤掉');
});

test('autoSellDeposit：metal 更赚时撤 alloy 卖单、卖溢出 metal，低于 keep 自动撤旧 metal 单', () => {
    resetMarket();
    state.hist.metal = 600; state.hist.alloy = 1500; state.hist.Z = 100; state.hist.energy = 50;
    addExternalOrder('metal', 'buy', 600, 10000);
    addExternalOrder('alloy', 'buy', 1500, 10000);
    addExternalOrder('zynthium_bar', 'sell', 800, 5000);
    addExternalOrder('Z', 'buy', 100, 5000);
    const aOrd = { id: 'old_alloy_sell', type: 'sell', resourceType: 'alloy', roomName: 'E41S19', price: 1500, totalAmount: 2000, remainingAmount: 2000 };
    S.Game.market.orders[aOrd.id] = aOrd;
    const room = makeRoom('E41S19', { L: 0, storage: { metal: 100000, alloy: 4800 }, terminal: { metal: 5000, energy: 50000 } });
    // 显式开启 baseDepositKeep = 100000 才测试原矿直卖（代码默认已改为 -1 不单卖原矿）
    S.Memory.marketSettings.baseDepositKeep = 100000;
    state.deals.length = 0;
    S.StrategyMarket.autoSellDeposit(room);
    assert.equal(S.Game.market.orders[aOrd.id], undefined, 'raw 模式下 alloy 卖单被撤');
    // 有净价达标的外部买单(600 >= 570)时直接 deal 卖出溢出 5000 metal（免 5% 挂单费、立即回款）
    const dealtMetal = state.deals.filter(d => d.resourceType === 'metal' && d.type === 'buy');
    assert.equal(dealtMetal.reduce((s, d) => s + d.amount, 0), 5000, '优先直接吃可达高价买单成交 5000 metal');

    // 无达标买单时挂 resting 卖单，且低于 keep 自动撤单
    state.externalOrders = state.externalOrders.filter(o => !(o.resourceType === 'metal' && o.type === 'buy'));
    state.hist.metal = 600;
    room.storage.store.metal = 100000;
    room.terminal.store.metal = 5000;
    S.StrategyMarket.autoSellDeposit(room);
    const mOrders = Object.values(S.Game.market.orders).filter(o => o.resourceType === 'metal' && o.type === 'sell' && o.roomName === room.name);
    assert.equal(mOrders.length, 1);
    assert.equal(mOrders[0].totalAmount, 105000 - 100000, 'metal 挂卖量 = 超 keep(10万) 的溢出量 5000');

    // metal 跌破 keep → 撤掉残留卖单（旧代码无此撤单逻辑）
    room.storage.store.metal = 80000;
    room.terminal.store.metal = 0;
    S.StrategyMarket.autoSellDeposit(room);
    assert.equal(Object.values(S.Game.market.orders).filter(o => o.resourceType === 'metal' && o.type === 'sell' && o.roomName === room.name).length, 0, '低于 keep 撤掉 metal 卖单');
});

function setupOpfChainRooms(opts = {}) {
    resetMarket();
    state.hist = Object.assign(state.hist, { energy: 50, ops: 2, U: 2, L: 2, K: 2, Z: 2, O: 2, H: 2, X: 2, G: 10 });
    for (const k of Object.keys(S.COMMODITIES)) {
        const r = S.COMMODITIES[k];
        const lv = r.level || 0;
        state.info[k] = buildProfitInfo(k);
        // 默认设高价使其它 L5 商品不进入 viable，只让指定目标 viable（下方显式加买单与市价）
        if (lv >= 1) state.info[k] = Object.assign(buildProfitInfo(k), { marketPrice: 100, totalCost: 1000 });
    }
    // 指定 viable 商品及单价
    const viable = opts.viable || { machine: { bid: 50000000, market: 45000000, cost: 8000000, depth: 10 }, essence: { bid: 65000000, market: 60000000, cost: 15000000, depth: 8 } };
    for (const [k, v] of Object.entries(viable)) {
        state.info[k] = Object.assign(state.info[k] || buildProfitInfo(k), { marketPrice: v.market, totalCost: v.cost });
        addExternalOrder(k, 'buy', v.bid, v.depth || 20, 'W50N50');
    }
    // machine/essence 链的中间品 marketPrice 很低（不单独触发其它系列无谓消费）但不必进 viable
    const levels = { E34S29: 1, E41S29: 2, E51S29: 3, E58S26: 4, E51S26: 5 };
    const rooms = {};
    for (const [name, L] of Object.entries(levels)) {
        const r = makeRoom(name, Object.assign({ L, storage: { energy: 150000, Z: 20000, U: 20000, O: 20000, H: 20000, X: 20000 }, terminal: {} }, (opts.roomOpts && opts.roomOpts[name]) || {}));
        state.roomLevels[name] = L;
        rooms[name] = r;
        S.Game.rooms[name] = r;
    }
    state.rooms = Object.values(rooms);
    return rooms;
}

test('chainPlan：低频缓存（间隔内不重算不换目标）+ 链需求不被零散中间品或卡厂 factory.store 尾货截断', () => {
    const rooms = setupOpfChainRooms();
    // 在 L4 房 factory.store 塞 30 个 hydraulics 尾货（未搬进 storage/terminal）+ 别处零散 tube/fixtures
    rooms.E58S26.factory.store.hydraulics = 30;
    rooms.E41S29.storage.store.tube = 500; // 一些零散 tube（不足抵扣目标）
    S.Game.time = clock;
    const plan = S.StationFactory.chainPlan();
    assert.ok(plan && plan.v === 2, '返回 v2 低频计划');
    assert.ok(plan.sell.includes('machine'), 'plan.sell 包含 machine');
    assert.ok(plan.sell.includes('essence'), 'plan.sell 包含 essence');
    assert.ok(plan.needUnits.machine > 0, 'machine 有净需求单位数');
    assert.ok(plan.needUnits.hydraulics > 0, 'hydraulics 有净需求（未被卡在 factory.store 的 30 个尾货抵扣）');
    assert.ok(plan.needUnits.frame > 0, 'frame 需求被展开出来（旧逻辑此处漏 frame）');
    assert.ok(plan.needUnits.tube > 0 || plan.needUnits.fixtures > 0, '上游 tube/fixtures 链需求被展开');
    assert.ok(plan.localTargets.E51S26.frame >= 2, 'L5 房 frame 本地缓冲目标 >= 一批用量(2)');

    // 间隔内改市场报价也不重算（模拟「隔很远时间测一次」）
    const firstTick = plan.tick;
    S.Game.time = firstTick + 2000; // 默认间隔 3000，仍在窗口内
    for (const o of state.externalOrders) if (o.resourceType === 'machine') o.price = 1;
    const plan2 = S.StationFactory.chainPlan();
    assert.equal(plan2.tick, firstTick, '间隔内 plan.tick 不变');
    assert.ok(plan2.sell.includes('machine'), '间隔内主卖商品列表不抖动');

    // 超过间隔后重算，新行情生效（machine 已降到 1，viable 变 false → 掉出 sell）
    S.Game.time = firstTick + 3000;
    for (const o of state.externalOrders) if (o.resourceType === 'machine') o.amount = 0;
    const plan3 = S.StationFactory.chainPlan();
    assert.equal(plan3.tick, S.Game.time, '超过间隔重新评估一次');
    assert.ok(!plan3.sell.includes('machine'), '重评后无利可图的 machine 不再列入主卖');
});

test('shard2 L5 选产：本地凑齐 machine 料就产 machine；frame 只有 1 个缺料时优先做本房能产的其他 viable L5 填缝', () => {
    const rooms = setupOpfChainRooms({
        viable: {
            machine: { bid: 50000000, market: 45000000, cost: 8000000, depth: 10 },
            essence: { bid: 65000000, market: 60000000, cost: 15000000, depth: 8 },
            device: { bid: 30000000, market: 25000000, cost: 8000000, depth: 5 },
        },
        roomOpts: {
            E51S26: { storage: { energy: 150000, hydraulics: 4, frame: 4, fixtures: 12, tube: 48 } },
        },
    });
    S.Game.time = clock;
    const r5 = rooms.E51S26;
    const out1 = S.StationFactory.highLevel(r5);
    assert.ok(out1, 'L5 选出了生产批次');
    // essence 缺 emanation/spirit 本房做不了 → machine 可产且计划内优先于非主目标
    assert.equal(out1.produceResType, 'machine', 'essence 本房缺料时选本房料齐的 machine');
    for (const [k, n] of out1.needs) {
        assert.ok(S.StationCarry.roomMassStoreCnt(r5, k) >= n, `needs 中 ${k}(${n}) 本房现货足够`);
    }

    // machine 本房 frame 只有 1（不足一批 2 个）→ 不产 machine，改产本房料齐的 viable device 填缝（不停工）
    r5.storage.store.frame = 1;
    // 给 device 备料：circuit:1, microchip:3, crystal:110, ghodium_melt:150, energy:64
    Object.assign(r5.storage.store, { circuit: 5, microchip: 20, crystal: 500, ghodium_melt: 500, energy: 150000 });
    const out2 = S.StationFactory.highLevel(r5);
    assert.ok(out2, 'machine 缺 frame 时 L5 仍有填缝生产不空转');
    assert.equal(out2.produceResType, 'device', '改产本房可做的 viable 商品 device');

    // device 也做不了时（清空 circuit/microchip/crystal）→ highLevel 返回 undefined，退回 noLevel 填缝（不卡死报错）
    r5.storage.store.circuit = 0; r5.storage.store.microchip = 0; r5.storage.store.crystal = 0;
    const out3 = S.StationFactory.highLevel(r5);
    assert.equal(out3, undefined, '本房任何 L5 都凑不齐一批时 highLevel 返回 undefined 交由 noLevel 填缝');
});

test('shard2 L4/L3 链中间品：即使单品 factoryQuote.viable=false（如 hydraulics 单卖亏），只要主链需要且本房料齐就生产', () => {
    const rooms = setupOpfChainRooms({
        viable: {
            machine: { bid: 50000000, market: 45000000, cost: 8000000, depth: 10 },
        },
        roomOpts: {
            E51S26: { storage: { energy: 150000 } }, // L5 无 hydraulics 库存
            E58S26: { L: 4, storage: { energy: 150000, liquid: 600, fixtures: 12, tube: 60, purifier: 2000 } },
        },
    });
    S.Game.time = clock;
    const r4 = rooms.E58S26;
    // hydraulics 给一个极低买价使单品 factoryQuote.viable = false
    addExternalOrder('hydraulics', 'buy', 1000, 50, 'W50N50');
    state.info.hydraulics = Object.assign(state.info.hydraulics, { marketPrice: 1000, totalCost: 5000 });
    const qHy = S.StrategyMarket.factoryQuote(r4, 'hydraulics');
    assert.equal(qHy.viable, false, '前置条件：hydraulics 单独卖确实不 viable');

    const plan = S.StationFactory.chainPlan();
    assert.ok(plan.needUnits.hydraulics > 0, 'machine 主链需要 hydraulics（needUnits > 0）');

    const out = S.StationFactory.highLevel(r4);
    assert.ok(out && out.produceResType === 'hydraulics', 'L4 房为链生产 hydraulics，不受单品 viable=false 拦截');
    for (const [k, n] of out.needs) {
        assert.ok(S.StationCarry.roomMassStoreCnt(r4, k) >= n, `hydraulics 批次进料 ${k} 本房现货足够`);
    }
});

test('getProduceType：shard2 能量未低到救急线（<8万）时不让电池解压插队抢占高级链工厂', () => {
    const rooms = setupOpfChainRooms({
        viable: { machine: { bid: 50000000, market: 45000000, cost: 8000000, depth: 10 } },
        roomOpts: {
            E34S29: { L: 1, storage: { energy: 120000, battery: 500, alloy: 10000, zynthium_bar: 5000 }, terminal: {} },
        },
    });
    S.Game.time = clock;
    const r1 = rooms.E34S29;
    // 覆盖 energyCheck 返回解压电池，确保测的是 getProduceType 的排序策略
    const origEnergyCheck = S.StationFactory.energyCheck;
    S.StationFactory.energyCheck = () => ({ produceResType: 'energy', needs: [['battery', 300]] });
    try {
        const prod = S.StationFactory.getProduceType(r1);
        assert.ok(prod && prod.produceResType !== 'energy', '能量 12 万时不优先解压电池，先干工厂生产/链货');
    } finally {
        S.StationFactory.energyCheck = origEnergyCheck;
    }
});

test('noLevel：L0 净收益更高时突破旧 3000 alloy 上限继续合成；原矿更赚时不造 alloy', () => {
    resetMarket();
    state.hist = Object.assign(state.hist, { energy: 50, Z: 100 });
    addExternalOrder('metal', 'buy', 100, 100000);
    addExternalOrder('alloy', 'buy', 3000, 100000);
    addExternalOrder('zynthium_bar', 'sell', 800, 5000);
    addExternalOrder('Z', 'buy', 100, 5000);
    state.info.alloy = Object.assign(buildProfitInfo('alloy'), { marketPrice: 3000, totalCost: 2000 });
    const room = makeRoom('E41S19', { L: 0, storage: { metal: 100000, alloy: 5000, zynthium_bar: 20000, energy: 100000 }, terminal: {} });
    room.find = () => [];
    const outL0 = S.StationFactory.noLevel(room);
    assert.ok(outL0 && outL0.produceResType === 'alloy', 'alloy 已有 5000（>旧上限 3000）但 alloy 比 metal 赚时继续产 alloy');

    // 切到 metal 更赚行情 → 不造 alloy（zynthium_bar 充足也不靠压 alloy 消耗 metal）
    S.Game.time += 500;
    state.hist.metal = 600; state.hist.alloy = 1500;
    state.info.alloy = Object.assign(state.info.alloy, { marketPrice: 1500 });
    for (const o of state.externalOrders) {
        if (o.resourceType === 'metal' && o.type === 'buy') o.price = 600;
        if (o.resourceType === 'alloy' && o.type === 'buy') o.price = 1500;
    }
    const room2 = makeRoom('E41S19', { L: 0, storage: { metal: 100000, alloy: 0, zynthium_bar: 20000, energy: 100000 }, terminal: {} });
    room2.find = () => [];
    // Memory.marketSettings.compressBars 不设 → 也不压 bar → noLevel 直接 undefined
    const outRaw = S.StationFactory.noLevel(room2);
    assert.ok(!outRaw || outRaw.produceResType !== 'alloy', 'metal 直卖更赚时不把 metal 合成 alloy');
});

test('STAT_PRODUCE 状态机：2 批 machine 进料第 1 批做完（恰好剩 1 批）不误切 clear，第 2 批做完才 clear', () => {
    resetMarket();
    const room = makeRoom('E51S26', {
        L: 5,
        storage: { energy: 150000 },
        factoryStore: { hydraulics: 2, frame: 4, fixtures: 6, tube: 24, energy: 128 },
    });
    S.Memory.rooms.E51S26 = { stationFactory: { stat: 'produce', produce: { produceResType: 'machine', needs: [['hydraulics', 2], ['frame', 4], ['fixtures', 6], ['tube', 24], ['energy', 128]] }, powered: true, lastCooldown: S.Game.time } };
    room.memory = S.Memory.rooms.E51S26;
    const m = room.memory.stationFactory;

    S.StationFactory.exec(room);
    assert.equal(room.factory.store.hydraulics, 1, '第 1 批消耗 1 hydraulics 后剩 1');
    assert.equal(room.factory.store.machine, 1, '产出第 1 个 machine');
    assert.equal(m.stat, 'produce', '还剩 1 整批直接料，状态保持 produce 不切 clear');

    // 推进 600 tick 冷却结束做第 2 批
    S.Game.time += 600;
    room.factory.cooldown = 0;
    S.StationFactory.exec(room);
    assert.equal(room.factory.store.machine, 2, '连续产出第 2 个 machine');
    assert.equal(m.stat, 'clear', '两批料用完（不足下一批）才进入 clear');
});

test('generatorFillTask：clear 把工厂货物清往 terminal（供 terminal.send/deal 直接用）且已有 carrier 领任务时不重复派车', () => {
    resetMarket();
    const room = makeRoom('E51S29', { L: 3, factoryStore: { frame: 3 }, memory: { stationFactory: { stat: 'clear' } } });
    room._creeps = [];
    const tasks = S.StationFactory.generatorFillTask(room);
    assert.equal(tasks.length, 2);
    assert.equal(tasks[0].taskName, 'fillAllTask');
    assert.equal(tasks[0].id, room.terminal.id, 'fillAllTask 目标为 terminal 而非 storage');

    room._creeps = [{ memory: { tasks: [{ taskName: 'carryRes', regFun: 'registerFactoryCarry' }] } }];
    assert.equal(S.StationFactory.generatorFillTask(room).length, 0, '已有 carrier 任务栈含 registerFactoryCarry 时返回空不重复派');
});

test('carrierManager：StorageCarryEnergyTasks 为空且没多余 carrier 时，工厂 clear/fill 任务依然能派给空闲 carrier', () => {
    resetMarket();
    const room = makeRoom('E51S29', { L: 3, factoryStore: { frame: 3 }, storage: { energy: 0 }, memory: { stationFactory: { stat: 'clear' } } });
    // 造一只符合 carrierManager 过滤条件的假 carrier
    const c = {
        name: 'c_test', ticksToLive: 200,
        store: makeStore({}, 1000),
        memory: { tasks: [] },
        isFree() { return (this.memory.tasks || []).length === 0; },
        storeEmpty() { return this.store.getUsedCapacity() === 0; },
        addTask(t) { if (!t) return; if (t.taskName) this.memory.tasks.push(t); else if (Array.isArray(t)) t.forEach(x => this.addTask(x)); },
        popTask() { return this.memory.tasks.pop(); },
    };
    room._creeps = [c];

    // 用桩隔离 carrierManager 中非本测试关心的子步骤，走真实 carrierManager 主链
    const H = S.StrategyHighLevel;
    const stubbed = [
        [H, 'dumpNonEnergyCargo'], [H, 'relieveSourceOverflow'], [H, 'carrierOperatorBoost'],
        [H, 'cleanDirtyContainers'], [H, 'attachPickupForEmptyFill'], [H, 'refuelWaitingBoost'],
        [H, 'dispatchBoostCarrier'], [H, 'carrierOperatorBoost'],
    ];
    const saved = stubbed.map(([o, k]) => [o, k, o[k]]);
    const savedFns = [
        [S.StationHive, 'HiveNeedToFill', S.StationHive.HiveNeedToFill],
        [S.StationTower, 'generatorFillEnergyTasks', S.StationTower.generatorFillEnergyTasks],
        [S.StationTower, 'invaderThreat', S.StationTower.invaderThreat],
        [S.StationSources, 'generatorCarryEnergyFromLinkTask', S.StationSources.generatorCarryEnergyFromLinkTask],
        [S.StationCarry, 'generatorFillPowerSpawnTask', S.StationCarry.generatorFillPowerSpawnTask],
        [S.StationCarry, 'generatorFillNukerTask', S.StationCarry.generatorFillNukerTask],
        [S.StationCarry, 'generatorPickTask', S.StationCarry.generatorPickTask],
        [S.StationMineral, 'generatorCarryMineralTask', S.StationMineral.generatorCarryMineralTask],
        [S.StationUpgrade, 'generatorFillEnergyTask', S.StationUpgrade.generatorFillEnergyTask],
    ];
    try {
        stubbed.forEach(([o, k]) => { o[k] = () => {}; });
        S.StationHive.HiveNeedToFill = () => false;
        S.StationTower.generatorFillEnergyTasks = () => [];
        S.StationTower.invaderThreat = () => false;
        S.StationSources.generatorCarryEnergyFromLinkTask = () => [];
        S.StationCarry.generatorFillPowerSpawnTask = () => [];
        // 核弹任务故意留一个“贪心桩”：若走到旧尾部代码且前面有车会被核弹吃掉
        S.StationCarry.generatorFillNukerTask = () => [{ taskName: 'fillNuker', id: 'nuker1' }];
        S.StationCarry.generatorPickTask = () => [];
        S.StationMineral.generatorCarryMineralTask = () => [];
        S.StationUpgrade.generatorFillEnergyTask = () => [];

        H.carrierManager(room);
        const fTasks = c.memory.tasks.filter(t => t.regFun === 'registerFactoryCarry');
        assert.ok(fTasks.length > 0, 'StorageCarryEnergyTasks 为空且只有 1 只 carrier 时仍成功派出了工厂任务');
    } finally {
        saved.forEach(([o, k, v]) => { o[k] = v; });
        savedFns.forEach(([o, k, v]) => { o[k] = v; });
    }
});

test('getBestCommoditiesToSell：链急需的 frame/hydraulics 不被列入外卖，低频主卖 machine 确保进售价表', () => {
    setupOpfChainRooms({
        viable: { machine: { bid: 50000000, market: 45000000, cost: 8000000, depth: 10 } },
    });
    S.Game.time = 100000;
    // 给 frame/hydraulics 构造很高单品毛利率（模仿线上 frame 110%、hydraulics 129%）
    state.info.frame = Object.assign(buildProfitInfo('frame'), { level: 3, profit: 3000000, profitMargin: 110, minimumSellPrice: 5000000 });
    state.info.hydraulics = Object.assign(buildProfitInfo('hydraulics'), { level: 4, profit: 12000000, profitMargin: 129, minimumSellPrice: 18000000 });
    const plan = S.StationFactory.chainPlan();
    assert.ok(plan.needUnits.frame > 0 && plan.needUnits.hydraulics > 0, '前置：frame/hydraulics 均为链急需');
    assert.equal(S.StrategyMarket.chainReservedForSale('frame'), true);
    assert.equal(S.StrategyMarket.chainReservedForSale('machine'), false);
    const best = S.StrategyMarket.getBestCommoditiesToSell(false);
    assert.equal(best.frame, undefined, '链急需 frame 不在最佳售卖表');
    assert.equal(best.hydraulics, undefined, '链急需 hydraulics 不在最佳售卖表');
    assert.ok(best.machine && best.machine.price > 0, 'machine 进入最佳售卖表可正常出售');
});

test('链补料买入：maxBuyPrice 预算内的小批量高价 frame 能被买入，超过预算则不买入', () => {
    const rooms = setupOpfChainRooms({
        viable: { machine: { bid: 50000000, market: 45000000, cost: 8000000, depth: 10 } },
    });
    S.Game.time = clock;
    const plan = S.StationFactory.chainPlan();
    assert.ok(plan.maxBuyPrice.frame > 0, 'plan.maxBuyPrice 给 frame 算出了正买价上限');
    // 给 L5 房挂低于 maxBuyPrice 的 frame 卖单，L5 房本地无 frame → gap > 0 应触发 buySome(deal)
    addExternalOrder('frame', 'sell', Math.floor(plan.maxBuyPrice.frame * 0.8), 10, 'W50N50');
    const r5 = rooms.E51S26;
    S.StrategyMarket.autoBuyChainComponents([r5]);
    const frameDeals = state.deals.filter(d => d.resourceType === 'frame');
    assert.ok(frameDeals.length > 0, '预算内便宜的 frame 卖单被 deal 吃进 L5 房');

    // 行情变贵（超过 maxBuyPrice）→ 不再买
    state.deals.length = 0;
    addExternalOrder('frame', 'sell', Math.ceil(plan.maxBuyPrice.frame * 1.5), 10, 'W50N50');
    r5.storage.store.frame = 0; r5.terminal.store.frame = 0;
    S.StrategyMarket.autoBuyChainComponents([r5]);
    assert.equal(state.deals.filter(d => d.resourceType === 'frame').length, 0, '到手价高于 maxBuyPrice 时不乱买');
});

test('exec 商品 deal：低频主卖 machine 买单净价高于全成本底线即成交（不被日高溢价 0.5% 差值卡住）', () => {
    setupOpfChainRooms({ viable: { machine: { bid: 50000000, market: 45000000, cost: 8000000, depth: 5 } } });
    // machine 全链 chainCost 较大时 floor 上升：将 chainCost 相关原料价抬高使 q.cost 约 33.5M，floor 约 38.5M，
    // 而历史均价/日高设为 49.7M、最高买价设为 49.45M（精确复刻线上 floor=49.71M vs bid=49.46M 卡单场景）。
    state.hist.metal = 350; state.hist.Z = 120; state.hist.energy = 78;
    for (const r of Object.keys(S.COMMODITIES)) {
        const lv = S.COMMODITIES[r].level || 0;
        if (lv >= 1) state.info[r] = Object.assign(state.info[r], { marketPrice: r === 'machine' ? 45400000 : state.info[r].marketPrice });
    }
    state.info.machine = Object.assign(state.info.machine, { marketPrice: 45407788, totalCost: 8436535 });
    state.externalOrders = state.externalOrders.filter(o => o.resourceType !== 'machine');
    addExternalOrder('machine', 'buy', 49456196, 5, 'E10N20');
    // 直接桩 chainCost 让 q.cost 可控（chainCost 是 pure 成本函数，不影响 exec 逻辑本身）
    const origChainCost = S.StrategyMarket.chainCost;
    S.StrategyMarket.chainCost = (k) => (k === 'machine' ? 33532901 : 1000);
    const q = S.StrategyMarket.factoryQuote(S.Game.rooms.E51S26, 'machine');
    assert.ok(q && q.viable, '前置：machine factoryQuote viable');
    assert.ok(q.floor < 49456196 && 49456196 - q.floor > 1e6, `前置：q.floor(${Math.round(q.floor)}) < 买单净价`);

    const room = S.Game.rooms.E51S26;
    room.terminal.store.machine = 2;
    room.terminal.store.energy = 100000;
    room.terminal.store.getUsedCapacity('machine');
    S.StrategyMarket.shouldRunMarketRoom = () => true;
    const origGetPrice = S.StrategyMarketPrice.getResTypeHistory;
    S.StrategyMarketPrice.getResTypeHistory = (k) => (k === 'machine' ? 45407788 : state.hist[k] || 0);
    // 日高设为 49713703（> 最高买价），旧逻辑 maxPrice >= 49.71M 不成交
    S.StrategyMarketPrice.getRecentDailyHigh = (k) => (k === 'machine' ? 49713703 : 0);
    try {
        S.StrategyMarket.exec(room, true);
        const deals = state.deals.filter(d => d.resourceType === 'machine');
        assert.ok(deals.length > 0, 'machine 成功 deal 成交卖给市场买单');
        assert.equal(deals[0].type, 'buy');
        assert.equal(deals[0].roomName, 'E51S26', 'deal 第三参为本房（卖方）房名 E51S26');
        assert.ok(deals[0].amount >= 1);
    } finally {
        S.StrategyMarket.chainCost = origChainCost;
        S.StrategyMarketPrice.getResTypeHistory = origGetPrice;
    }
});

test('autoBuyHighProfitComponents：1000% 单品门槛下 candidates=[] 时仍执行低频链补料买 frame', () => {
    const rooms = setupOpfChainRooms({
        viable: { machine: { bid: 50000000, market: 45000000, cost: 8000000, depth: 10 } },
    });
    // 把所有商品历史毛利率压到 <1000%（模拟线上 diagBuy.candidates=[]）
    for (const k of Object.keys(state.info)) {
        const d = state.info[k];
        if (k !== 'machine') d.profitMargin = 200; // machine profitMargin 也 < 1000
        else d.profitMargin = 438;
    }
    const r5 = rooms.E51S26;
    r5.storage.store.frame = 0; r5.terminal.store.frame = 0;
    const plan = S.StationFactory.chainPlan();
    assert.ok(plan.maxBuyPrice.frame > 0);
    addExternalOrder('frame', 'sell', Math.floor(plan.maxBuyPrice.frame * 0.7), 20, 'W50N50');
    state.deals.length = 0;
    S.StrategyMarket.autoBuyHighProfitComponents();
    assert.deepEqual(Array.from(S.Memory.diagBuy.candidates), [], '前置：1000% 门槛下 candidates 为空');
    state.deals.length = 0;
    S.StrategyMarket.autoBuyChainComponents();
    assert.ok(state.deals.some(d => d.resourceType === 'frame'), 'candidates 为空时 autoBuyChainComponents 依然成交 frame');
});


test('chainRemainingNeed：缓存选品期内按实时 storage+terminal 现货闭环扣减，补足停造、消耗后恢复补产', () => {
    resetMarket();
    const r = makeRoom('E51S29', { L: 3, storage: { frame: 0 }, terminal: {} });
    S.Game.rooms[r.name] = r;
    S.ManagerRooms.getNormalRoom = () => [r];
    const plan = { v: 2, tick: clock - 10, needUnits: { frame: 20 }, initStock: { frame: 0 } };
    assert.equal(S.StationFactory.chainRemainingNeed(plan, 'frame'), 20);
    // 在 factory.store 放 20 个卡厂尾货不算现货 → 仍需 20
    r.factory.store.frame = 20;
    assert.equal(S.StationFactory.chainRemainingNeed(plan, 'frame'), 20);
    // 搬进 storage 现货达到目标 → 剩余需求归零（不再超产）
    r.factory.store.frame = 0; r.storage.store.frame = 20;
    S.Game.time = clock + 1;
    assert.equal(S.StationFactory.chainRemainingNeed(plan, 'frame'), 0);
    // 被下游消耗 → 剩余需求恢复
    r.storage.store.frame = 2;
    S.Game.time = clock + 2;
    assert.equal(S.StationFactory.chainRemainingNeed(plan, 'frame'), 18);
});

test('noLevel 的 ghodium_melt 专用分支：读取 plan.needBars（不是旧 need），按缺口小批（≤2周期）压制', () => {
    resetMarket();
    const room = makeRoom('E41S19', { L: 0, storage: { G: 20000, energy: 100000, ghodium_melt: 0 }, terminal: {} });
    room.find = () => [];
    const origCP = S.StationFactory.chainPlan;
    S.StationFactory.chainPlan = () => ({ v: 2, tick: S.Game.time, needBars: { ghodium_melt: 500 }, needUnits: {}, chainInputs: {} });
    try {
        const out = S.StationFactory.noLevel(room);
        assert.ok(out && out.produceResType === 'ghodium_melt', 'needBars 触发 ghodium_melt 专用压制分支');
        const gNeed = out.needs.find(p => p[0] === 'G');
        // 500 根缺口 → ceil(500/100)=5 批，封顶 2 周期 → 2*100=200 根 bar，每根 5G → 1000 G
        assert.ok(gNeed && gNeed[1] === 1000, `ghodium_melt 压制量按 2 周期 1000 G 封顶，实际 ${gNeed && gNeed[1]}`);
    } finally {
        S.StationFactory.chainPlan = origCP;
        delete S.Game._meltPlanned;
    }
});

test('needBalanceWithPowerFactoryRoom：同目标线不往返（zero ping-pong），且供货方 storage 余货会派 carrier 补进 terminal', () => {
    resetMarket();
    const rA = makeRoom('A_ROOM', { L: 4, storage: { energy: 100000 }, terminal: { energy: 50000 } });
    const rB = makeRoom('B_ROOM', { L: 4, storage: { energy: 100000, composite: 300 }, terminal: { energy: 50000 } });
    // 给 A/B 造 id 可用、可 addTask 的假 carrier
    const mkC = () => {
        const st = makeStore({}, 1000);
        const c = { ticksToLive: 200, store: st, memory: { tasks: [] }, isFree() { return !this.memory.tasks.length; }, storeEmpty() { return true; }, addTask(t) { if (t.taskName) this.memory.tasks.push(t); else t.forEach(x => this.addTask(x)); } };
        return c;
    };
    const cB = mkC();
    rB._creeps = [cB];
    rA.creeps = () => [];
    rB.creeps = role => (!role || role === 'carrier') ? rB._creeps : [];
    rA.flags = () => []; rB.flags = () => [];
    rA.terminal.send = (res, amount, toName) => {
        rA.terminal.store[res] = (rA.terminal.store[res] || 0) - amount;
        const dest = rA.name === toName ? rA : (toName === rB.name ? rB : null);
        if (dest) dest.terminal.store[res] = (dest.terminal.store[res] || 0) + amount;
        return S.OK;
    };
    rB.terminal.send = (res, amount, toName) => {
        rB.terminal.store[res] = (rB.terminal.store[res] || 0) - amount;
        if (toName === rA.name) rA.terminal.store[res] = (rA.terminal.store[res] || 0) + amount;
        return S.OK;
    };
    // A、B 的 localTargets 都含 composite（目标同为 100）；B 初始 stock 300（storage 里），terminal 只有 0
    S.Memory.factoryChain = {
        v: 2, tick: clock, score: { composite: 100 },
        localTargets: { A_ROOM: { composite: 100 }, B_ROOM: { composite: 100 } },
        l5Order: [], chainInputs: { composite: true },
    };
    S.ManagerRooms.getNormalRoom = () => [rA, rB];
    S.StrategyResourceBalance.freightBudget = (fromRoom, toName, res, amount) => amount;

    // 相位对齐到 A 的 10-tick 调拨 tick
    S.Game.time = clock + ((10 - (clock % 10)) % 10) + (rA.hashCode() % 10 === 0 ? 0 : 0);
    while ((S.Game.time + rA.hashCode()) % 10 !== 0) S.Game.time++;
    S.StrategyResourceBalance.needBalanceWithPowerFactoryRoom(rA);
    // A 自己 stock 0 < 100 想拉，B stock 300 > 100 有 surplus 但 B terminal 里 composite=0 → B 派 carrier 搬 storage→terminal，且 A 本轮不凭空拉货
    assert.equal(S.StationCarry.roomMassStoreCnt(rA, 'composite'), 0, 'terminal 无货时不凭空 send');
    assert.ok(cB.memory.tasks.length >= 2, 'B 供货方派出了 storage→terminal 的 carrier 搬运任务');

    // 手动执行该 carrier 任务（把 storage composite 搬到 terminal）
    const tasks = cB.memory.tasks.slice().reverse();
    cB.memory.tasks = [];
    for (const t of tasks) {
        if (t.taskName === 'carryRes') {
            const amt = Math.min(t.resCount, rB.storage.store[t.resType] || 0);
            rB.storage.store[t.resType] -= amt; cB.store[t.resType] = (cB.store[t.resType] || 0) + amt;
        } else if (t.taskName === 'fillRes') {
            const amt = Math.min(cB.store[t.resType] || 0, t.resCount || cB.store[t.resType]);
            rB.terminal.store[t.resType] = (rB.terminal.store[t.resType] || 0) + amt; cB.store[t.resType] -= amt;
        }
    }
    // 连续模拟 60 轮 A、B 各自 10-tick 调拨：A 收到后总搬运次数有限、不会出现 A→B 和 B→A 反复互拉
    let movesAB = 0, movesBA = 0;
    for (const r of [rA, rB]) {
        const origSend = r.terminal.send;
        r.terminal.send = (res, amount, toName) => {
            const rc = origSend(res, amount, toName);
            if (rc === 0) { if (toName === rA.name) movesAB += amount; else movesBA += amount; }
            return rc;
        };
    }
    for (let round = 0; round < 60; round++) {
        S.Game.time += 10;
        rA.terminal._send = false; rB.terminal._send = false;
        while ((S.Game.time + rA.hashCode()) % 10 !== 0) S.Game.time++;
        S.StrategyResourceBalance.needBalanceWithPowerFactoryRoom(rA);
        while ((S.Game.time + rB.hashCode()) % 10 !== 0) S.Game.time++;
        S.StrategyResourceBalance.needBalanceWithPowerFactoryRoom(rB);
    }
    assert.ok(S.StationCarry.roomMassStoreCnt(rA, 'composite') > 0, 'A 最终收到了 composite');
    assert.ok(movesAB + movesBA < 400, `搬运总量有界不循环倒运（A收 ${movesAB}，B收 ${movesBA}）`);
    assert.equal(S.StationCarry.roomMassStoreCnt(rA, 'composite') + S.StationCarry.roomMassStoreCnt(rB, 'composite'), 300, 'composite 总量守恒无复制/丢失');
});


test('depositL0Quote 估值以真实买单净价为准：复刻线上 cell 虚高挂卖价场景，不再误判 makeL0=true', () => {
    resetMarket();
    // 复刻线上 shard3 cell：真实买单 bidL0=1632，而历史均价 3432 → 挂卖价 listL0≈3261（挂卖价×0.95=3098 虚高）。
    // 用 alloy/metal 对构造同构：alloy 历史价设 3432、真实买单 1632，metal 净价 ~219、zbar 自压 ~1844 → unitCost ~3041。
    state.hist.metal = 218; state.hist.alloy = 3432.48; state.hist.Z = 360; state.hist.energy = 52;
    addExternalOrder('metal', 'buy', 218, 100000);
    addExternalOrder('alloy', 'buy', 1632, 100000);
    addExternalOrder('zynthium_bar', 'sell', 1850, 5000); // 买 bar 1850，自压 5*360+2*52=1904 → 取低者 1850
    addExternalOrder('Z', 'buy', 360, 5000);
    const room = makeRoom('E41S23', { L: 0 });
    const q = S.StrategyMarket.depositL0Quote(room, 'metal');
    assert.equal(q.l0NetUnit, 1632, `l0NetUnit 应取真实买单净价 1632 而非挂卖期望价，实际 ${q.l0NetUnit}`);
    assert.ok(q.unitCost > 3000, `unitCost(${q.unitCost}) 应大于 3000`);
    assert.equal(q.makeL0, false, '真实买单价远低于全成本时 makeL0 必须为 false（旧逻辑被虚高挂卖价误导为 true）');
});

test('shard3 不再挂 cell L0 卖单并撤掉现有 cell 卖单（即使 makeL0 为 true 也不挂）', () => {
    resetMarket();
    const prevShard = S.Game.shard.name;
    S.Game.shard.name = 'shard3';
    try {
        const origQ = S.StrategyMarket.depositL0Quote;
        S.StrategyMarket.depositL0Quote = (room, dep) => dep === 'biomass'
            ? { makeL0: true, floorUnit: 3041, rawNetUnit: 218, l0NetUnit: 3098, valid: true }
            : origQ(room, dep);
        try {
            const cellOrd = { id: 'old_cell_1', type: 'sell', resourceType: 'cell', roomName: 'E49S31', price: 3261, totalAmount: 748909, remainingAmount: 748909 };
            S.Game.market.orders[cellOrd.id] = cellOrd;
            const room = makeRoom('E49S31', { L: 0, storage: { cell: 750109, biomass: 50000 }, terminal: { cell: 100, energy: 50000 } });
            S.StrategyMarket.autoSellDeposit(room);
            assert.equal(S.Game.market.orders[cellOrd.id], undefined, 'shard3 本房原有 cell 卖单被撤掉');
            assert.equal(state.createdOrders.filter(o => o.resourceType === 'cell' && o.type === 'sell').length, 0, 'shard3 不再新建任何 cell L0 卖单');
            assert.equal(Object.values(S.Game.market.orders).filter(o => o.resourceType === 'cell' && o.type === 'sell').length, 0, '本房无残留 cell 卖单');
        } finally {
            S.StrategyMarket.depositL0Quote = origQ;
        }
    } finally {
        S.Game.shard.name = prevShard;
    }
});

test('shard3 高级链：181 个 organism 库存时不超产 organism、改产其它计划内高级品；organism 按全成本底线吃高价买单不被日高卡死', () => {
    const prevShard = S.Game.shard.name;
    S.Game.shard.name = 'shard3';
    const origFQ = S.StrategyMarket.factoryQuote;
    const origDH = S.StrategyMarketPrice.getRecentDailyHigh;
    const origGetRooms = S.ManagerRooms.getNormalRoom;
    try {
        S.Game.time = clock += 200000;
        S.Memory.marketSettings = { slowPassTicks: 40 };
        delete S.Memory.factoryChain;
        S.Game._factoryPlan = undefined;
        // organism 全成本 cost 38.2M、floor 43.9M、可达买单 net 73.8M、profit 35.6M（unit 比 machine 赚得多 → 排 l5Order 第一）
        S.StrategyMarket.factoryQuote = (room, key, cycles) => {
            if (key === 'organism') return { viable: true, profit: 35.6e6, cost: 38.2e6, net: 73.8e6, floor: 43.9e6, depth: 5 };
            if (key === 'machine') return { viable: true, profit: 10.6e6, cost: 34.7e6, net: 49.4e6, floor: 39.9e6, depth: 5 };
            return undefined;
        };
        const r5 = makeRoom('E55S31', {
            L: 5,
            storage: { energy: 195000, organoid: 30, liquid: 2000, tissue: 200, cell: 50000, hydraulics: 4, frame: 8, fixtures: 12, tube: 48 },
            terminal: { organism: 181, energy: 60000 },
        });
        r5.terminal.store.getUsedCapacity('organism');
        state.rooms = [r5];
        S.ManagerRooms.getNormalRoom = () => [r5];
        S.Game.rooms.E55S31 = r5;
        state.roomLevels.E55S31 = 5;
        state.info.organism = Object.assign(buildProfitInfo('organism'), { level: 5, totalCost: 10e6, marketPrice: 75e6, profit: 65e6, profitMargin: 650 });
        state.info.machine = Object.assign(state.info.machine || buildProfitInfo('machine'), { level: 5, totalCost: 10e6, marketPrice: 45e6, profit: 35e6, profitMargin: 350 });

        const plan = S.StationFactory.chainPlan();
        assert.equal(plan.v, 2);
        assert.ok(plan.sell.includes('organism'), 'shard3 低频选品把高利润的 organism 选入 plan.sell');
        assert.equal(plan.l5Order[0], 'organism', 'organism 单位周期净收益最高排在 l5Order 首位');

        // organism 库存 181 远超目标 → L5 不继续堆 organism，改产计划内库存未达标的 machine（高级品不停产）
        const prod = S.StationFactory.getProduceType(r5);
        assert.ok(prod && prod.produceResType === 'machine', `organism 积压时不重复产 organism 而改产 machine，实际 ${prod && prod.produceResType}`);

        // 售卖：日高 8500 万（高于所有真实买单 7380/7268/7052 万），底线 4395 万 → 一轮多笔成交 organism
        addExternalOrder('organism', 'buy', 73801490, 1, 'W41S27');
        addExternalOrder('organism', 'buy', 72681267, 5, 'W50N20');
        addExternalOrder('organism', 'buy', 70522562, 4, 'E20N50');
        S.StrategyMarketPrice.getRecentDailyHigh = (k) => (k === 'organism' ? 85000000 : 0);
        S.StrategyMarket.shouldRunMarketRoom = () => true;
        state.deals.length = 0;
        S.StrategyMarket.exec(r5, true);
        const ogDeals = state.deals.filter(d => d.resourceType === 'organism' && d.type === 'buy');
        assert.ok(ogDeals.length >= 2, `一轮成交多笔 organism 买单（实际 ${ogDeals.length} 笔）`);
        const soldAmt = ogDeals.reduce((s, d) => s + d.amount, 0);
        assert.equal(soldAmt, 10, '吃下 1+5+4 共 10 个 organism 买单');
        for (const d of ogDeals) assert.ok(d.price >= 43.9e6, '成交价远高于全成本底线 43.9M');
    } finally {
        S.Game.shard.name = prevShard;
        S.StrategyMarket.factoryQuote = origFQ;
        S.StrategyMarketPrice.getRecentDailyHigh = origDH;
        S.ManagerRooms.getNormalRoom = origGetRooms;
    }
});


test('plan.sell 主卖品独立闸门之前执行：即使 shouldRunMarketRoom=false、terminal._send=true 也照常成交 organism', () => {
    const prevShard = S.Game.shard.name;
    S.Game.shard.name = 'shard3';
    const origFQ = S.StrategyMarket.factoryQuote;
    const origSMR = S.StrategyMarket.shouldRunMarketRoom;
    const origDH = S.StrategyMarketPrice.getRecentDailyHigh;
    try {
        S.Game.time = clock += 200000;
        S.Memory.marketSettings = { slowPassTicks: 40 };
        S.StrategyMarket.factoryQuote = (room, key) => key === 'organism'
            ? { viable: true, profit: 35.6e6, cost: 38.2e6, net: 73.8e6, floor: 43.9e6, depth: 5 } : undefined;
        S.StrategyMarketPrice.getRecentDailyHigh = () => 85000000;
        const r5 = makeRoom('E55S31', { L: 5, storage: { energy: 195000 }, terminal: { organism: 100, energy: 60000 } });
        r5.terminal._send = true; // 本 tick 已被 terminal.send 占用标记
        S.ManagerRooms.getNormalRoom = () => [];
        S.Game.rooms.E55S31 = r5;
        S.Memory.factoryChain = { v: 2, tick: S.Game.time, interval: 3000, sell: ['organism'], l5Order: ['organism'],
            targetStock: { organism: 8 }, needUnits: {}, chainInputs: {}, score: {}, localTargets: {}, maxBuyPrice: {} };
        S.StrategyMarket.shouldRunMarketRoom = () => false;
        S.StrategyMarketPrice.getHistory = () => [];
        S.Game.market.deal = (id, amount, roomName) => {
            const o = S.Game.market.orders[id] || state.externalOrders.find(x => x.id === id);
            if (!o) return S.ERR_INVALID_TARGET;
            state.deals.push({ id, amount, roomName, resourceType: o.resourceType, price: o.price, type: o.type });
            o.amount -= amount;
            return S.OK;
        };
        state.externalOrders = [];
        addExternalOrder('organism', 'buy', 73801490, 1, 'W41S27');
        addExternalOrder('organism', 'buy', 72681267, 5, 'W50N20');
        addExternalOrder('organism', 'buy', 70522562, 4, 'E20N50');
        state.deals.length = 0;
        S.StrategyMarket.exec(r5, true);
        const deals = state.deals.filter(d => d.resourceType === 'organism');
        assert.ok(deals.length >= 3, `shouldRunMarketRoom=false 与 _send=true 下仍成交了 ${deals.length} 笔 organism`);
        assert.equal(deals.reduce((s, d) => s + d.amount, 0), 10);
    } finally {
        S.Game.shard.name = prevShard;
        S.StrategyMarket.factoryQuote = origFQ;
        S.StrategyMarket.shouldRunMarketRoom = origSMR;
        S.StrategyMarketPrice.getRecentDailyHigh = origDH;
    }
});

function t3TestSetup(batchCfg = {}) {
    resetMarket();
    S.ManagerRooms.getNormalRoom = () => state.rooms;
    S.Game.shard.name = 'shard3';
    S.Memory.marketSettings = Object.assign({ slowPassTicks: 40, t3SellCheckTicks: 50, t3SellCooldown: 50, t3SellKeep: 15000 }, batchCfg);
    S.Game.market.changeOrderPrice = (id, price) => {
        const o = S.Game.market.orders[id];
        if (!o) return S.ERR_INVALID_TARGET;
        state.priceChanges = state.priceChanges || [];
        state.priceChanges.push([id, price]);
        o.price = price;
        return S.OK;
    };
    state.priceChanges = [];
}

test('shard3 T3 高价小批售卖：只在 shard3 且开关开启时执行', () => {
    const prevShard = S.Game.shard.name, prevCP = S.Game.market.changeOrderPrice;
    try {
        t3TestSetup();
        const r = makeRoom('E41S23', { storage: { XKHO2: 50000 }, terminal: { XKHO2: 3000 } });
        state.rooms.push(r); S.Game.rooms[r.name] = r;
        S.Game.shard.name = 'shard2';
        S.StrategyMarket.autoSellT3Boost();
        assert.equal(state.createdOrders.length, 0, 'shard2 不触发 shard3 T3 售卖');
        S.Game.shard.name = 'shard3';
        S.Memory.marketSettings.t3SellEnabled = false;
        S.Game.time += 100;
        S.StrategyMarket.autoSellT3Boost();
        assert.equal(state.createdOrders.length, 0, 't3SellEnabled=false 不挂新单');
    } finally {
        S.Game.shard.name = prevShard; S.Game.market.changeOrderPrice = prevCP;
    }
});

test('shard3 T3 售卖：默认每批 3000，战斗 T3 均价×3、普通 T3 均价×2，不低于外部最低卖价', () => {
    const prevShard = S.Game.shard.name, prevCP = S.Game.market.changeOrderPrice;
    try {
        t3TestSetup();
        const r = makeRoom('E41S23', { storage: { XKHO2: 50000 }, terminal: { XKHO2: 3000 } });
        state.rooms.push(r); S.Game.rooms[r.name] = r;
        state.hist.XKHO2 = 1000;
        addExternalOrder('XKHO2', 'sell', 4500, 500, 'W50N50'); // 外部最低卖价 4500 > 战斗均价*3=3000
        S.StrategyMarket.autoSellT3Boost();
        assert.equal(state.createdOrders.length, 1);
        const o1 = state.createdOrders[0];
        assert.equal(o1.totalAmount, 3000);
        assert.equal(o1.type, S.ORDER_SELL || 'sell');
        assert.ok(o1.price >= 4500, `挂价 ${o1.price} 不得低于外部最低卖价 4500`);

        // 战斗 T3 外部卖价极低（1200）时，仍按均价×3=6000 挂；普通 T3 同均价按 ×2=4000 挂
        resetMarket(); t3TestSetup(); state.hist.XKHO2 = 2000;
        const r2 = makeRoom('E41S23', { storage: { XKHO2: 50000 }, terminal: { XKHO2: 3000 } });
        state.rooms.push(r2); S.Game.rooms[r2.name] = r2;
        addExternalOrder('XKHO2', 'sell', 1200, 500, 'W50N50');
        S.StrategyMarket.autoSellT3Boost();
        assert.equal(state.createdOrders.length, 1);
        assert.ok(state.createdOrders[0].price >= 6000, `战斗 T3 外部低价 1200 时挂价 ${state.createdOrders[0].price} 仍应 ≥6000`);

        resetMarket(); t3TestSetup(); state.hist.XGH2O = 2000;
        const r3 = makeRoom('E41S23', { storage: { XGH2O: 50000 }, terminal: { XGH2O: 3000 } });
        state.rooms.push(r3); S.Game.rooms[r3.name] = r3;
        addExternalOrder('XGH2O', 'sell', 1200, 500, 'W50N50');
        S.StrategyMarket.autoSellT3Boost();
        assert.equal(state.createdOrders.length, 1);
        assert.ok(state.createdOrders[0].price === 4000, `普通 T3 均价 2000 默认×2 应挂 4000，实际 ${state.createdOrders[0].price}`);

        // 自定义普通倍率旋钮 t3SellPremium
        resetMarket(); t3TestSetup({ t3SellPremium: 2.5 }); state.hist.XGH2O = 2000;
        const r5 = makeRoom('E41S23', { storage: { XGH2O: 50000 }, terminal: { XGH2O: 3000 } });
        state.rooms.push(r5); S.Game.rooms[r5.name] = r5;
        S.StrategyMarket.autoSellT3Boost();
        assert.ok(state.createdOrders[0].price === 5000, `t3SellPremium=2.5 普通 T3 均价 2000 应挂 5000，实际 ${state.createdOrders[0].price}`);

        // 自定义战斗倍率旋钮 t3CombatSellPremium
        resetMarket(); t3TestSetup({ t3CombatSellPremium: 2.5 }); state.hist.XKHO2 = 2000;
        const r4 = makeRoom('E41S23', { storage: { XKHO2: 50000 }, terminal: { XKHO2: 3000 } });
        state.rooms.push(r4); S.Game.rooms[r4.name] = r4;
        S.StrategyMarket.autoSellT3Boost();
        assert.ok(state.createdOrders[0].price === 5000, `t3CombatSellPremium=2.5 应挂 5000，实际 ${state.createdOrders[0].price}`);
    } finally {
        S.Game.shard.name = prevShard; S.Game.market.changeOrderPrice = prevCP;
    }
});

test('shard3 T3 售卖：默认余量线 100000，余量不够丰富时不卖', () => {
    const prevShard = S.Game.shard.name, prevCP = S.Game.market.changeOrderPrice;
    try {
        t3TestSetup();
        delete S.Memory.marketSettings.t3SellKeep; // 用代码默认 100000
        const r1 = makeRoom('E41S23', { storage: { XKHO2: 50000 }, terminal: { XKHO2: 3000 } }); // 总 53000
        state.rooms.push(r1); S.Game.rooms[r1.name] = r1;
        S.StrategyMarket.autoSellT3Boost();
        assert.equal(state.createdOrders.length, 0, '库存仅 5.3 万不足 10 万默认余量线时绝不卖');

        const rich = makeRoom('E41S32', { storage: { XKHO2: 120000 }, terminal: { XKHO2: 3000 } }); // 总 123000
        state.rooms.push(rich); S.Game.rooms[rich.name] = rich;
        S.Game.time += 100;
        S.StrategyMarket.autoSellT3Boost();
        assert.equal(state.createdOrders.length, 1, '库存 12.3 万超过 10 万保留线后才卖');
    } finally {
        S.Game.shard.name = prevShard; S.Game.market.changeOrderPrice = prevCP;
    }
});

test('shard3 T3 售卖：已有卖单改价只升不降', () => {
    const prevShard = S.Game.shard.name, prevCP = S.Game.market.changeOrderPrice;
    try {
        t3TestSetup({ t3SellMaxOrders: 1 });
        const r = makeRoom('E41S23', { storage: { XKHO2: 50000 }, terminal: { XKHO2: 3000 } });
        state.rooms.push(r); S.Game.rooms[r.name] = r;
        state.hist.XKHO2 = 1000;
        addExternalOrder('XKHO2', 'sell', 1800, 500, 'W50N50');
        S.Game.market.orders.own1 = { id: 'own1', type: S.ORDER_SELL || 'sell', resourceType: 'XKHO2',
            price: 5000, remainingAmount: 2000, totalAmount: 3000, roomName: r.name };
        S.StrategyMarket.autoSellT3Boost();
        assert.equal(state.priceChanges.length, 0, '目标价低于现价时绝不降价改价');
        assert.equal(S.Game.market.orders.own1.price, 5000);

        // 市场最低卖价涨到 6000（高出现价 20%）→ 向上调价一次
        state.externalOrders = state.externalOrders.filter(o => !(o.resourceType === 'XKHO2' && o.type === 'sell'));
        addExternalOrder('XKHO2', 'sell', 6000, 500, 'W51N50');
        S.Game.time += 100;
        S.StrategyMarket.autoSellT3Boost();
        assert.equal(state.priceChanges.length, 1, '市场涨价后只上调一次价格');
        assert.ok(S.Game.market.orders.own1.price >= 6000);
        assert.equal(state.createdOrders.length, 0, '在挂上限为 1 时不重复建新单');
    } finally {
        S.Game.shard.name = prevShard; S.Game.market.changeOrderPrice = prevCP;
    }
});

test('shard3 T3 售卖：全片同品种在挂张数上限与 6000 单量硬上限、每房保留量保护', () => {
    const prevShard = S.Game.shard.name, prevCP = S.Game.market.changeOrderPrice;
    try {
        t3TestSetup({ t3SellBatch: 20000, t3SellMaxOrders: 2, t3SellKeep: 5000 });
        for (let i = 0; i < 4; i++) {
            const r = makeRoom('E41S2' + i, { storage: { XKHO2: 50000 }, terminal: { XKHO2: 7000 } });
            state.rooms.push(r); S.Game.rooms[r.name] = r;
        }
        state.hist.XKHO2 = 1000;
        for (let i = 0; i < 20; i++) {
            S.Game.time += 100;
            S.StrategyMarket.autoSellT3Boost();
        }
        const xkOrders = Object.values(S.Game.market.orders).filter(o => o.resourceType === 'XKHO2' && o.type === (S.ORDER_SELL || 'sell'));
        assert.equal(xkOrders.length, 2, '全 shard3 同品种在挂不超过 2 张');
        assert.ok(xkOrders.every(o => o.totalAmount === 6000), '配置传 20000 也被硬上限夹到 6000/批');

        // 保留量保护：库存扣掉 keep 后不够一整批则不挂
        resetMarket(); t3TestSetup({ t3SellKeep: 5000 });
        const poor = makeRoom('E41S23', { storage: { XKHO2: 1000 }, terminal: { XKHO2: 3000 } }); // 总 4000 < keep 5000
        state.rooms.push(poor); S.Game.rooms[poor.name] = poor;
        S.Game.time += 200;
        S.StrategyMarket.autoSellT3Boost();
        assert.equal(state.createdOrders.length, 0, '本房库存未超保留量时不挂新单');
    } finally {
        S.Game.shard.name = prevShard; S.Game.market.changeOrderPrice = prevCP;
    }
});

test('shard3 T3 售卖在 exec 顶部触发：shouldRunMarketRoom=false 与 salesOnly=true 也不被饿住', () => {
    const prevShard = S.Game.shard.name, prevCP = S.Game.market.changeOrderPrice;
    const origSMR = S.StrategyMarket.shouldRunMarketRoom, origDealP = S.StrategyMarket.dealPlannedCommodities;
    try {
        t3TestSetup({ t3SellCheckTicks: 50 });
        S.StrategyMarket.shouldRunMarketRoom = () => false;
        S.StrategyMarket.dealPlannedCommodities = () => {};
        const r = makeRoom('E41S23', { storage: { XKHO2: 50000 }, terminal: { XKHO2: 3000 } });
        state.rooms.push(r); S.Game.rooms[r.name] = r;
        state.hist.XKHO2 = 1000;
        addExternalOrder('XKHO2', 'sell', 1800, 500, 'W50N50');
        S.StrategyMarket.exec(r, true);
        assert.equal(state.createdOrders.length, 1, 'shouldRunMarketRoom=false 时仍应挂出 T3 卖单');
        assert.equal(state.createdOrders[0].totalAmount, 3000);
    } finally {
        S.Game.shard.name = prevShard; S.Game.market.changeOrderPrice = prevCP;
        S.StrategyMarket.shouldRunMarketRoom = origSMR;
        S.StrategyMarket.dealPlannedCommodities = origDealP;
    }
});

test('L0 挂卖价必须覆盖 5% 挂单费（net >= floorUnit）且低价旧单会上调', () => {
    resetMarket();
    state.hist.metal = 100; state.hist.alloy = 2000; state.hist.Z = 100; state.hist.energy = 50;
    addExternalOrder('metal', 'buy', 100, 10000);
    addExternalOrder('alloy', 'buy', 2000, 10000);
    addExternalOrder('zynthium_bar', 'sell', 800, 5000);
    addExternalOrder('Z', 'buy', 100, 5000);
    const room = makeRoom('E41S19', { L: 0, storage: { metal: 10000, alloy: 4000 }, terminal: { energy: 50000 } });
    // 预置一张低于保本挂价(1200/0.95≈1263.16)的旧 alloy 卖单
    S.Game.market.orders.low_l0 = { id: 'low_l0', type: 'sell', resourceType: 'alloy', roomName: room.name, price: 1220, totalAmount: 2000, remainingAmount: 2000 };
    const origCP = S.Game.market.changeOrderPrice;
    S.Game.market.changeOrderPrice = (id, price) => {
        if (S.Game.market.orders[id]) { S.Game.market.orders[id].price = price; return S.OK; }
        return S.ERR_INVALID_TARGET;
    };
    try {
        S.StrategyMarket.autoSellDeposit(room);
        assert.ok(S.Game.market.orders.low_l0.price >= 1200 / 0.95, `旧 L0 卖单应上调至 >=${(1200 / 0.95).toFixed(2)}，实际 ${S.Game.market.orders.low_l0.price}`);
        assert.ok(S.Game.market.orders.low_l0.price * 0.95 >= 1200, '扣 5% 挂单费后净得不低于 floorUnit(1200)');
    } finally {
        S.Game.market.changeOrderPrice = origCP;
    }
});

test('netBidUnit / getMineralSellPrice 过滤 1 单位异常灰尘单与自家订单', () => {
    resetMarket();
    state.hist.metal = 100;
    addExternalOrder('metal', 'buy', 99999, 1, 'W50N50'); // 1 单位拉盘异常单
    addExternalOrder('metal', 'buy', 150, 500, 'W51N50');  // 正常买单
    S.Game.market.orders.own_buy = { id: 'own_buy', type: 'buy', resourceType: 'metal', price: 8888, amount: 5000, remainingAmount: 5000, roomName: 'E41S19' };
    assert.equal(S.StrategyMarket.netBidUnit('metal', 'E41S19'), 150, 'netBidUnit 忽略 1 单位异常单和自家单');
    const sellP = S.StrategyMarket.getMineralSellPrice('metal');
    assert.ok(sellP < 200 && sellP >= 150 * 1.05, `getMineralSellPrice(${sellP}) 不被异常单或自家单拉飞且覆盖 5% 挂单费`);
});

test('depositProfitableCooldown：市场能低价买到原矿时压低可挖 cooldown，绝不亏能量硬挖', () => {
    resetMarket();
    state.hist.metal = 100; state.hist.alloy = 1200; state.hist.Z = 100; state.hist.energy = 50;
    addExternalOrder('metal', 'buy', 100, 10000);
    addExternalOrder('metal', 'sell', 120, 10000); // 市场 120 cr 就能买到大额 metal
    const room = makeRoom('E41S19', { L: 0 });
    const origGetRooms = S.ManagerRooms.getNormalRoom;
    S.ManagerRooms.getNormalRoom = () => [room];
    try {
        const cd = S.StrategyMarket.depositProfitableCooldown(room, 'metal', 150, 1, 100);
        assert.ok(cd !== undefined && cd < 10, `metal 只要 120cr 且 energy=50cr 时，可盈利 cooldown(${cd}) 应远低于 100`);
    } finally {
        S.ManagerRooms.getNormalRoom = origGetRooms;
    }
});

test('autoBuyMineral 与 autoSellMineral 共用 mineralTargetNeed，消除 labNeed 区间自买自卖；autoBuySome 受 priceCap 与 globalCap 约束', () => {
    resetMarket();
    const r1 = makeRoom('E41S19', { storage: { U: 30000, energy: 200000 }, terminal: { U: 0, energy: 50000 }, memory: { stationLab: { centerLabs: ['a', 'b'] } } });
    const r2 = makeRoom('E42S19', { storage: { U: 1000, energy: 200000 }, terminal: { U: 0, energy: 50000 } });
    state.rooms = [r1, r2];
    S.Game.rooms = { E41S19: r1, E42S19: r2 };
    const origGetRooms = S.ManagerRooms.getNormalRoom;
    S.ManagerRooms.getNormalRoom = () => [r1, r2];
    const origHold = S.global.BOOST_RES_HOLD, origRx = S.global.LAB_REACTIONS;
    S.global.BOOST_RES_HOLD = { UH: 100000 };
    S.global.LAB_REACTIONS = { UH: ['U', 'H'] };
    state.hist.U = 5; state.hist.energy = 50;
    try {
        // 全局 U = 31000，基础线 = 2*6000+10000 = 22000，含 labNeed = 72000 → 必须不触发卖矿！
        S.StrategyMarket.autoSellMineral(r1);
        assert.equal(Object.values(S.Game.market.orders).filter(o => o.type === 'sell' && o.resourceType === 'U').length, 0, '未达含 labNeed 的目标线时不得挂卖 U');
        // autoBuySome 严格受 priceCap 与 globalCap 约束
        addExternalOrder('utrium_bar', 'buy', 500, 1000, 'W50N50');
        state.createdOrders.length = 0;
        S.StrategyMarket.autoBuySome('utrium_bar', 3000, 120, 2000);
        const barOrders = state.createdOrders.filter(o => o.resourceType === 'utrium_bar');
        assert.equal(barOrders.length, 1, 'globalCap=2000 只在一个缺货房挂 1 单（不给所有房各挂 3000）');
        assert.ok(barOrders[0].price <= 120, `bar 买价(${barOrders[0].price}) 不得突破 priceCap(120)`);
        assert.ok(barOrders[0].totalAmount <= 2000, `bar 买量(${barOrders[0].totalAmount}) 不得突破 globalCap(2000)`);
    } finally {
        S.ManagerRooms.getNormalRoom = origGetRooms;
        S.global.BOOST_RES_HOLD = origHold; S.global.LAB_REACTIONS = origRx;
    }
});

test('autoBuyHighProfitComponents 不得误撤 OPF 房合法的 energy / 基础矿物买单', () => {
    const rooms = setupOpfChainRooms({ viable: { machine: { bid: 50000000, market: 45000000, cost: 8000000, depth: 5 } } });
    // 给 machine 设为历史高毛利(>1000%)但实际买单低导致 realMargin 失败 → 进入 skippedCandidates
    state.info.machine = Object.assign(buildProfitInfo('machine'), {
        level: 5, profitMargin: 1500, marketPrice: 50000000, totalCost: 1000,
        components: { energy: 1000, Z: 1000, metal: 1000 },
        componentDetails: { energy: { price: 50 }, Z: { price: 100 }, metal: { price: 100 } },
    });
    state.externalOrders = state.externalOrders.filter(o => o.resourceType !== 'machine');
    addExternalOrder('machine', 'buy', 1000, 5, 'W50N50'); // 低买单触发 skippedCandidates
    S.Game.market.orders.opf_e = { id: 'opf_e', type: 'buy', resourceType: 'energy', roomName: rooms.E51S26.name, price: 50, totalAmount: 50000, remainingAmount: 50000 };
    S.Game.market.orders.opf_z = { id: 'opf_z', type: 'buy', resourceType: 'Z', roomName: rooms.E51S26.name, price: 100, totalAmount: 10000, remainingAmount: 10000 };
    S.StrategyMarket.autoBuyHighProfitComponents();
    assert.ok(S.Game.market.orders.opf_e, 'OPF 房 energy 买单受保护不得被误撤');
    assert.ok(S.Game.market.orders.opf_z, 'OPF 房 Z 矿物买单受保护不得被误撤');
});

test('chainPlan.maxBuyPrice 递归覆盖整条 L5→L1 链中间品（含 fixtures/tube/composite）', () => {
    setupOpfChainRooms({ viable: { machine: { bid: 50000000, market: 45000000, cost: 8000000, depth: 10 } } });
    S.Game.time = clock;
    const plan = S.StationFactory.chainPlan();
    for (const k of ['hydraulics', 'frame', 'fixtures', 'tube', 'composite']) {
        assert.ok(plan.maxBuyPrice[k] > 0, `maxBuyPrice 应覆盖中间品 ${k}，实际 ${plan.maxBuyPrice[k]}`);
    }
});

test('noLevel：小批原矿(500 metal)可正常造 5 周期 alloy；shard3 不造非链死 L0', () => {
    resetMarket();
    const prevShard = S.Game.shard.name;
    try {
        // shard2 alloy 更赚时，500 metal（< 旧 3000 批门槛）也能造 5 周期 = 100 alloy
        S.Game.shard.name = 'shard2';
        state.hist.metal = 100; state.hist.alloy = 3000; state.hist.Z = 100; state.hist.energy = 50;
        addExternalOrder('metal', 'buy', 100, 10000);
        addExternalOrder('alloy', 'buy', 3000, 10000);
        addExternalOrder('zynthium_bar', 'sell', 800, 5000);
        addExternalOrder('Z', 'buy', 100, 5000);
        const r2 = makeRoom('E41S19', { L: 0, storage: { metal: 500, zynthium_bar: 500, energy: 100000 }, terminal: {} });
        r2.find = () => [];
        const outSmall = S.StationFactory.noLevel(r2);
        assert.ok(outSmall && outSmall.produceResType === 'alloy', '500 metal 小库存也能按 5 周期产 alloy');
        assert.equal(outSmall.needs.find(p => p[0] === 'metal')[1], 500);

        // shard3 非链 L0（chainPlan 不包含 alloy）不无条件压原矿
        S.Game.shard.name = 'shard3';
        const origCP = S.StationFactory.chainPlan;
        S.StationFactory.chainPlan = () => ({ v: 2, tick: S.Game.time, needUnits: {}, initStock: {}, chainInputs: {}, needBars: {} });
        try {
            const r3 = makeRoom('E41S23', { L: 0, storage: { metal: 100000, zynthium_bar: 5000, energy: 100000 }, terminal: {} });
            r3.find = () => [];
            const outS3 = S.StationFactory.noLevel(r3);
            assert.ok(!outS3 || outS3.produceResType !== 'alloy', 'shard3 非链 L0 不再无条件压制 3000 个死货');
        } finally {
            S.StationFactory.chainPlan = origCP;
        }
    } finally {
        S.Game.shard.name = prevShard;
    }
});

test('depositUnitValue 使用实际 L5 工厂房调用 factoryQuote，且 depositProfitableCooldown 缓存 200 tick 避免 init CPU 尖峰', () => {
    resetMarket();
    delete S.global._depCdCache;
    state.hist.metal = 300; state.hist.energy = 50;
    const home = makeRoom('E41S29', { L: 2 });
    const l5 = makeRoom('E51S26', { L: 5 });
    state.roomLevels.E51S26 = 5;
    state.rooms = [home, l5];
    const origGetRooms = S.ManagerRooms.getNormalRoom;
    const origFQ = S.StrategyMarket.factoryQuote;
    let fqCalls = 0;
    const seenRooms = [];
    S.ManagerRooms.getNormalRoom = () => [home, l5];
    S.StrategyMarket.factoryQuote = (room, key) => {
        fqCalls++;
        seenRooms.push(room.name);
        if (room.name === 'E51S26' && key === 'machine') return { viable: true, profit: 18000000, cost: 27000000, net: 45000000, depth: 5 };
        return { viable: false, profit: 0 };
    };
    try {
        const cd1 = S.StrategyMarket.depositProfitableCooldown(home, 'metal', 150, 1, 100);
        assert.deepEqual(seenRooms, ['E51S26'], '必须用实际 L5 工厂房 E51S26 估值而非出兵房 E41S29');
        assert.ok(cd1 === 100, `L5 machine 利润丰厚时应保留高 cooldown 上限，实际 ${cd1}`);
        const callsAfterFirst = fqCalls;
        S.Game.time += 50;
        const cd2 = S.StrategyMarket.depositProfitableCooldown(home, 'metal', 150, 1, 100);
        assert.equal(cd2, cd1);
        assert.equal(fqCalls, callsAfterFirst, '200 tick 缓存窗口内不重复调用 factoryQuote');
    } finally {
        S.ManagerRooms.getNormalRoom = origGetRooms;
        S.StrategyMarket.factoryQuote = origFQ;
    }
});

test('chainPlan：L5 PC 临时阵亡时按 factory.level===5 维持计划且纳入全部 4 个 viable L5；chainReservedForSale 锁住全部 L5 组件', () => {
    const rooms = setupOpfChainRooms({
        viable: {
            machine: { bid: 45670000, market: 45670000, cost: 8500000, depth: 5 },
            essence: { bid: 90160000, market: 83170000, cost: 14740000, depth: 3 },
            device: { bid: 62270000, market: 65790000, cost: 5600000, depth: 5 },
            organism: { bid: 74880000, market: 73070000, cost: 7630000, depth: 5 },
        },
    });
    // 模拟 shard2 P8 阵亡：getPowerFactoryLevel(E51S26) = 0，但 factory.level = 5 且存在 OPF 旗帜
    state.roomLevels.E51S26 = 0;
    rooms.E51S26._L = 0;
    rooms.E51S26.factory.level = 5;
    rooms.E51S26.flags = (p) => (p === 'OPF' ? [{ name: 'OPF_P8', pos: { roomName: 'E51S26' } }] : []);
    // 再造一座升级到 L5 但没有 OPF 旗帜的房间，确认不得给它生成 localTargets
    const noFlagL5 = makeRoom('E48S41', { L: 0, factoryLevel: 5, storage: { energy: 150000 }, terminal: {} });
    noFlagL5.flags = () => [];
    state.rooms.push(noFlagL5);
    // 把 hydraulics 放进库存使 needUnits.hydraulics 可能为 0，仍须锁住不外卖
    S.Game.time = clock + 5000;
    delete S.Game._factoryPlan;
    delete S.Memory.factoryChain;
    const plan = S.StationFactory.chainPlan();
    assert.ok(plan && plan.v === 2, 'L5 PC 阵亡但房内有 OPF 旗帜时 chainPlan 依然维持不瘫痪');
    assert.ok(plan.localTargets.E51S26 && Object.keys(plan.localTargets.E51S26).length > 0, '有 OPF 旗帜的 E51S26 仍保留 localTargets 预备料');
    assert.equal(plan.localTargets.E48S41, undefined, '无 OPF 旗帜的 E48S41 不得生成 localTargets 盲送原料');
    for (const l5 of ['machine', 'essence', 'device', 'organism']) {
        assert.ok(plan.sell.includes(l5), `全部 4 个 viable L5 均应纳入 plan.sell：缺 ${l5}`);
    }
    plan.needUnits.hydraulics = 0;
    assert.equal(S.StrategyMarket.chainReservedForSale('hydraulics'), true, '即使短期 needUnits=0，L5 直接组件 hydraulics 也不得单独外卖');
    assert.equal(S.StrategyMarket.chainReservedForSale('organoid'), true, 'L5 直接组件 organoid 不得单独外卖');
    assert.equal(S.StrategyMarket.chainReservedForSale('machine'), false, 'L5 成品自身允许成交');
});

test('autoSellDeposit 默认 baseDepositKeep=-1：不挂卖原矿且自动撤掉残留原矿卖单', () => {
    resetMarket();
    state.hist.metal = 600; state.hist.alloy = 1000; state.hist.Z = 100; state.hist.energy = 50;
    addExternalOrder('metal', 'buy', 600, 10000);
    const oldOrd = { id: 'old_raw_m', type: 'sell', resourceType: 'metal', roomName: 'E41S29', price: 650, totalAmount: 20000, remainingAmount: 20000 };
    S.Game.market.orders[oldOrd.id] = oldOrd;
    const room = makeRoom('E41S29', { L: 0, storage: { metal: 400000 }, terminal: { metal: 5000, energy: 50000 } });
    S.StrategyMarket.autoSellDeposit(room);
    assert.equal(S.Game.market.orders[oldOrd.id], undefined, '默认不卖原矿：残留 metal 卖单被撤');
    assert.equal(state.createdOrders.filter(o => o.resourceType === 'metal').length, 0, '不新建原矿卖单');
});

console.log(`done: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`);
