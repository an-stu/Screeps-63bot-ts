// Cross-shard T3 supply regression for shard2/E58S26 (2026-12-29):
// - T3 demand must be summed per-room deficits (not masked by surplus in other rooms).
// - Combat T3 per-room target raised to 3000.
// - Local shard balance must directly terminal.send T3 from a rich room to E58S26.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
assert.equal(s.Game.shard.name, "shard2", "test sandbox is shard2");

const ALL_T3 = ["XGHO2", "XKHO2", "XLHO2", "XUH2O", "XZHO2", "XZH2O", "XLH2O", "XGH2O", "XUHO2", "XKH2O"];

function makeRoom(name, terminalStock, storageStock) {
    const terminalStore = Object.assign({ energy: 50000 }, terminalStock);
    terminalStore.getFreeCapacity = () => 200000;
    const storageStore = Object.assign({}, storageStock);
    const room = {
        name,
        my: true,
        terminal: {
            my: true,
            isActive: () => true,
            cooldown: 0,
            store: terminalStore,
            send(resource, amount, to, description) {
                sends.push({ from: name, to, resource, amount, description });
                return 0;
            },
        },
        storage: { store: storageStore },
    };
    return room;
}

let sends = [];
let published = null;
const donorStock = {};
for (const r of ALL_T3) donorStock[r] = 5000;
const targetStock = {};
for (const r of ALL_T3) targetStock[r] = r === "XGHO2" ? 400 : 3500;

const donor = makeRoom("E51S29", donorStock, { XGHO2: 5000 });
const target = makeRoom("E58S26", targetStock, {});
const rooms = [donor, target];

s.Game.time = 100;
s.Game.rooms = { E51S29: donor, E58S26: target };
s.Game.map.getRoomLinearDistance = () => 2;
s.Game.map.findRoute = (from, to) => [{ room: to }];
s.Memory.rooms = s.Memory.rooms || {};
s.Memory.crossShardSupply = { enabled: true, recentReceipts: [] };
s.ManagerRooms.getNormalRoom = () => rooms;
s.ManagerCrossShard.publishSupplyIntel = (intel) => { published = intel; };
s.ManagerCrossShard.localShardData = {};
s.StrategyResourceBalance.freightBudget = (from, to, res, amount) => amount;

s.StrategyCrossShardSupply.exec();
assert.ok(published && Array.isArray(published.demand), "supply intel published at tick 100");
const xgh = published.demand.find((row) => row.resource === "XGHO2");
assert.ok(xgh, "XGHO2 demand present when E58S26 is below target despite donor surplus");
assert.equal(xgh.shortage, 2600, "XGHO2 shortage = per-room deficit (3000-400), donor surplus does not mask it");
const xk = published.demand.find((row) => row.resource === "XKHO2");
assert.equal(xk, undefined, "XKHO2 at 3500/room has no demand");

// Next destination pass: local balance must push T3 to E58S26 directly via terminal.send.
sends = [];
donor.terminal._send = false;
target.terminal._send = false;
s.Game.time = 110;
s.ManagerCrossShard.localShardData[s.ManagerCrossShard.SUPPLY_INTEL_KEY] = {};
s.StrategyCrossShardSupply.exec();
const sent = sends.find((x) => x.resource === "XGHO2" && x.to === "E58S26");
assert.ok(sent, "local balance sends XGHO2 from rich room to E58S26 without waiting for cross-shard arrival");
assert.equal(sent.from, "E51S29", "donor is rich room");
assert.equal(sent.amount, 1250, "sends full batch up to need");
assert.equal(donor.terminal._send, true, "terminal marked _send after successful send");

console.log("test-crossshard-t3-supply ok");
