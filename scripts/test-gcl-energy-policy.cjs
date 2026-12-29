// GCL room energy policy:
// 1) GCL rooms NEVER sell energy (autoSell cancels residual sell orders, sell() refused,
//    resourceBalance.sellSurplusEnergy refused even at RCL8 with full storage & walls).
// 2) GCL rooms buy energy aggressively even at RCL<6 (autoBuyGCLEnergyBoost has no level>=6 gate):
//    cancels leftover sell orders, dedups own energy buy orders to 1, places >=100k buy orders at
//    competitive prices, and deals cheap external sell orders (never own or expensive orders).
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.ORDER_BUY = s.ORDER_BUY || "buy";
s.ORDER_SELL = s.ORDER_SELL || "sell";
s.RESOURCE_ENERGY = s.RESOURCE_ENERGY || "energy";
s.OK = 0;
s.Game.shard.name = "shard2";
s.Game.time = 10000;

const avgPrice = 10;
const origHist = s.StrategyMarketPrice.getResTypeHistory;
const origCacheList = s.StrategyMarket.getAllOrdersCacheList;
s.StrategyMarketPrice.getResTypeHistory = () => avgPrice;

let extSells = [];
let extBuys = [];
s.StrategyMarket.getAllOrdersCacheList = (resType, type) => {
    if (resType !== s.RESOURCE_ENERGY) return [];
    return type === s.ORDER_SELL ? extSells : extBuys;
};

const orders = {};
s.Game.market.orders = orders;
const calls = { create: [], cancel: [], price: [], deal: [] };
function addOrder(o) {
    o.remainingAmount = o.remainingAmount ?? o.totalAmount ?? o.amount;
    o.amount = o.amount ?? o.remainingAmount;
    orders[o.id] = o;
    return o;
}

const terminalStore = (energy, cap = 300000) => {
    const st = { energy };
    // 模拟线上实测异常 terminal：后端 storeCapacity 为 null，原生 getCapacity/getFreeCapacity 均返回 null
    st.getFreeCapacity = () => null;
    st.getCapacity = () => null;
    st.getUsedCapacity = () => Object.keys(st).reduce((sum, k) => (typeof st[k] === "number" ? sum + st[k] : sum), 0);
    return st;
};
const storageStore = (energy, cap = 1000000) => {
    const st = { energy };
    st.getFreeCapacity = (r) => (r === s.RESOURCE_ENERGY || r === undefined ? cap - (st.energy || 0) : cap - (st[r] || 0));
    st.getCapacity = () => cap;
    return st;
};

const sellCreateImpl = s.Game.market.createOrder;
s.Game.market.createOrder = (opts) => {
    calls.create.push(opts);
    const id = `own_${calls.create.length}`;
    addOrder({ id, ...opts, remainingAmount: opts.totalAmount, amount: opts.totalAmount });
    return id;
};
s.Game.market.cancelOrder = (id) => { calls.cancel.push(id); delete orders[id]; return 0; };
s.Game.market.changeOrderPrice = (id, price) => { calls.price.push([id, price]); if (orders[id]) orders[id].price = price; return 0; };
s.Game.market.calcTransactionCost = (amount) => Math.ceil(amount * 0.1);
s.Game.market.deal = (id, amount, roomName) => {
    calls.deal.push([id, amount, roomName]);
    const o = orders[id] || [...extSells, ...extBuys].find((x) => x.id === id);
    if (!o || !Game.rooms[roomName]) return -1;
    const r = Game.rooms[roomName];
    const fee = Math.ceil(amount * 0.1);
    if (o.type === s.ORDER_SELL) {
        if (r.terminal.store.energy < fee) return -6;
        r.terminal.store.energy += amount - fee;
        o.amount -= amount;
    } else {
        r.terminal.store.energy -= amount + fee;
        o.amount -= amount;
    }
    return 0;
};
const Game = s.Game;

function makeRoom(name, level, energyStorage, energyTerminal, isGcl) {
    const flagObj = { name: `GCLRoom_E58S26_P0_left`, memory: {}, getRoomName: () => "E58S26" };
    const r = {
        name, level, my: true, hashCode: () => 0,
        storage: { store: storageStore(energyStorage) },
        terminal: { my: true, cooldown: 0, store: terminalStore(energyTerminal) },
        flags: (prefix) => (isGcl && (!prefix || prefix === "GCLRoom") ? Object.assign([flagObj], { head: () => flagObj }) : Object.assign([], { head: () => undefined })),
    };
    flagObj.room = r;
    s.Game.rooms[name] = r;
    return { r, flagObj };
}

try {
    // --- Case 1: RCL3 GCL room cleans residual sell orders, dedups buy orders, buys aggressively ---
    const { r: gcl, flagObj } = makeRoom("E59S27", 3, 785000, 90000, true);
    addOrder({ id: "gsell1", type: s.ORDER_SELL, resourceType: "energy", roomName: "E59S27", price: 12, totalAmount: 50000 });
    addOrder({ id: "gbuy1", type: s.ORDER_BUY, resourceType: "energy", roomName: "E59S27", price: 5, totalAmount: 50000, remainingAmount: 50000 });
    addOrder({ id: "gbuy2", type: s.ORDER_BUY, resourceType: "energy", roomName: "E59S27", price: 6, totalAmount: 50000, remainingAmount: 50000 });

    const cheapSell = { id: "extS1", type: s.ORDER_SELL, resourceType: "energy", roomName: "E50S50", price: 10.5, amount: 40000 };
    const crazySell = { id: "extS2", type: s.ORDER_SELL, resourceType: "energy", roomName: "E50S50", price: 50, amount: 50000 };
    const selfSell = { id: "selfS", type: s.ORDER_SELL, resourceType: "energy", roomName: "E59S27", price: 9, amount: 50000 };
    extSells = [crazySell, selfSell, cheapSell];
    extBuys = [{ id: "extB1", type: s.ORDER_BUY, resourceType: "energy", roomName: "E51S51", price: 12, amount: 100000 }];

    s.StrategyGCLRoom.autoBuyGCLEnergyBoost(flagObj);
    assert.equal(orders.gsell1, undefined, "GCL residual energy sell order cancelled by buyer");
    assert.equal(calls.cancel.includes("gsell1"), true);
    assert.equal(calls.cancel.includes("gbuy2"), true, "duplicate own energy buy order cancelled");
    assert.ok(orders.gbuy1, "first own buy order kept");
    assert.ok(orders.gbuy1.price >= avgPrice * 1.15, `buy order price competitive (got ${orders.gbuy1.price})`);

    const dealIds = calls.deal.map((d) => d[0]);
    assert.ok(dealIds.includes("extS1"), "cheap external sell order bought via deal");
    assert.ok(!dealIds.includes("extS2"), "overpriced external sell order not bought");
    assert.ok(!dealIds.includes("selfS"), "own sell order never dealt into (self-trade)");

    // --- Case 2: no own buy order -> creates >=100k ORDER_BUY despite RCL3 ---
    delete orders.gbuy1;
    flagObj.memory.lastVis = 0;
    s.Game.time += 20;
    gcl.terminal.store.energy = 80000;
    calls.create.length = 0;
    s.StrategyGCLRoom.autoBuyGCLEnergyBoost(flagObj);
    const created = calls.create.find((c) => c.type === s.ORDER_BUY && c.resourceType === "energy" && c.roomName === "E59S27");
    assert.ok(created, "RCL3 GCL room created energy buy order (no level>=6 gate)");
    assert.ok(created.totalAmount >= 100000, `large batch buy order (got ${created.totalAmount})`);
    assert.ok(created.price >= avgPrice * 1.15);

    // Full storage no longer shuts off terminal imports. Reserve 20k
    // beyond existing compounds, and do not double-spend pending sends.
    const {r:rich,flagObj:richFlag}=makeRoom("RICH",7,1000000,127000,true);
    rich.terminal.store.GH=45000;
    rich.terminal.store.getResTypeList=()=>["energy","GH"];
    const sent=[];
    s.ManagerRooms.getNormalRoom=()=>Array.from({length:10},(_,i)=>({
        name:"supply"+i,terminal:{store:{energy:50000},send:(res,n)=>{sent.push(n);return s.OK;}}
    }));
    s.StationCarry.roomMassStoreCnt=(r,res)=>res==="energy"?500000:40000;
    s.Game.map.getRoomLinearDistance=()=>2;
    s.Utils.terminalLinked=()=>true;
    s.StrategyGCLRoom.terminalProcess(richFlag,{name:"donor"});
    assert.equal(sent.reduce((a,b)=>a+b,0),108000);
    assert.ok(sent.length<=7);
    const prevDeals=calls.deal.length;
    s.StrategyGCLRoom.autoBuyGCLEnergyBoost(richFlag);
    assert.equal(calls.deal.length,prevDeals);
    assert.equal(rich._gclImportSpace,0);
    const {r:bulk,flagObj:bulkFlag}=makeRoom("BULK",7,1000000,100000,true);
    bulk.terminal.store.GH=45000;
    s.StrategyGCLRoom.autoBuyGCLEnergyBoost(bulkFlag);
    assert.equal(calls.create.find(o=>o.roomName==="BULK").totalAmount,135000);

    // --- Case 3: GCL room at RCL8 with full storage & full walls still NEVER sells energy ---
    gcl.level = 8;
    gcl.storage.store = storageStore(900000);
    const normal = makeRoom("NORMAL8", 8, 900000, 90000, false).r;
    s.Game.rooms.NORMAL8 = normal;
    addOrder({ id: "gsell_rcl8", type: s.ORDER_SELL, resourceType: "energy", roomName: "E59S27", price: 10, totalAmount: 50000 });
    calls.create.length = 0;
    calls.deal.length = 0;
    const resAuto = s.StrategyMarket.autoSell(s.RESOURCE_ENERGY, gcl);
    assert.equal(resAuto, undefined, "autoSell refuses GCL energy at RCL8");
    assert.equal(orders.gsell_rcl8, undefined, "autoSell cancels GCL energy sell order even at RCL8");
    assert.equal(calls.create.filter((c) => c.type === s.ORDER_SELL && c.resourceType === "energy").length, 0);

    const resSell = s.StrategyMarket.sell("E59S27", 10, s.RESOURCE_ENERGY, 50000);
    assert.equal(resSell, undefined, "market.sell refuses GCL energy");
    assert.equal(calls.create.filter((c) => c.type === s.ORDER_SELL && c.resourceType === "energy").length, 0);

    s.Game.time = 800; // %40 === 0 with hashCode() === 0
    const resSurplus = s.StrategyResourceBalance.sellSurplusEnergy(gcl);
    assert.equal(resSurplus, 0, "sellSurplusEnergy returns 0 for GCL room");
    assert.equal(calls.deal.filter((d) => d[0].startsWith("extB")).length, 0, "no surplus energy deal into external buy orders");

    // Non-GCL RCL8 room is not blocked by GCL guard in sell()
    const codeNormal = s.StrategyMarket.sell("NORMAL8", 10, s.RESOURCE_ENERGY, 50000);
    assert.equal(codeNormal, "own_" + calls.create.length, "non-GCL RCL8 room sell() still works");

    // --- Case 4: GCL room without terminal/storage or non-GCL flag safety ---
    const { r: gclNoT } = makeRoom("GCLNOT", 3, 50000, 0, true);
    gclNoT.terminal = undefined;
    assert.doesNotThrow(() => s.StrategyGCLRoom.autoBuyGCLEnergyBoost(gclNoT.flags("GCLRoom")[0]));

    console.log("test-gcl-energy-policy: OK");
} finally {
    s.StrategyMarketPrice.getResTypeHistory = origHist;
    s.StrategyMarket.getAllOrdersCacheList = origCacheList;
    s.Game.market.createOrder = sellCreateImpl;
}
