// fillAll / carryAll must ignore zero-quantity leftover keys in store caches.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.RES_PRIORITY_MAP = { energy: 10, H: 5, GH: 1 };

const target = {
    id: "stor1", structureType: "storage",
    pos: { x: 10, y: 10, roomName: "E41S29" },
    store: {
        getFreeCapacity: () => 500000,
    },
};
s.Game.getObjectById = (id) => (id === "stor1" ? target : undefined);

// fillAll: creep store has energy:1200 plus leftover H:0 / O:0 / GH:0 keys from manual decrement.
{
    const store = { energy: 1200, H: 0, O: 0, GH: 0 };
    Object.defineProperty(store, "getResTypeList", { value: s.Store.prototype.getResTypeList });
    const c = Object.create(s.Creep.prototype);
    c.memory = { tasks: [] };
    c.store = store;
    c.execLastTask = function () { this._exec = (this._exec || 0) + 1; return this; };
    c.fillAll(target);
    const types = c.memory.tasks.map(t => t.taskName + ":" + t.resType);
    assert.deepEqual(types, ["fillRes:energy"], "fillAll must not enqueue fillRes for 0-quantity keys");
}

// carryAll: target store has energy plus 0-value H key.
{
    target.store.H = 0;
    target.store.energy = 500;
    Object.defineProperty(target.store, "getResTypeList", { value: s.Store.prototype.getResTypeList, configurable: true });
    const c = Object.create(s.Creep.prototype);
    c.memory = { tasks: [] };
    c.carryAll(target, "registerUsed");
    const types = c.memory.tasks.map(t => t.taskName + ":" + t.resType);
    assert.deepEqual(types, ["carryRes:energy"], "carryAll must not enqueue carryRes for 0-quantity keys");
}

console.log("test-store-task-keys ok");
