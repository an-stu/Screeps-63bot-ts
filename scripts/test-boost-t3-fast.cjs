// Tests for lab.ts boostCreepBodyPart fixes:
// - Never idles far away: approaches lab (range 1) when lab lacks compound/energy (boostCnt=0),
//   or moves near lab cluster (range 3) when compound not yet assigned to a lab (!lab).
// - Outer defenser non-full boost window capped at 80t (incl. old in-flight 200t tasks): on cap expiry
//   pops boost task, clears requiredBoostRes, sets boostDoneTime, and immediately runs next task.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Game.time = 600000;
s.FIND_MY_STRUCTURES = s.FIND_MY_STRUCTURES || 6;

const labPro = s.StationLab || s.stationLab;
assert.ok(labPro, "StationLab global present");

const boostLabObj = {
    id: "labBoost1", structureType: "lab", _used: false,
    pos: { x: 30, y: 30, isEqualTo: (o) => o && o.x === 30 && o.y === 30 },
    store: { XUH2O: 10, energy: 50 }, // only 10 XUH2O -> boostCnt = 0
    boostCreep: () => 0,
};

function makeBoostCreep(role, data, taskExtra = {}) {
    const c = Object.create(s.Creep.prototype);
    const task = { taskName: "boostCreepBodyPart", data, ...taskExtra };
    const nextTask = { taskName: "dummyAfterBoostTask" };
    const calls = { moveTo: [], nextRan: 0 };
    let tasks = [nextTask, task]; // top of stack = task (last element)
    const store = { XUH2O: 0, energy: 50, getFreeCapacity: () => 100, getUsedCapacity: () => 50 };
    c.room = {
        name: "E58S26", memory: {},
        find: (t) => (t === s.FIND_MY_STRUCTURES ? [{ structureType: "lab", pos: { x: 30, y: 30 } }] : []),
    };
    c.pos = {
        x: 20, y: 20, roomName: "E58S26",
        inRangeTo: (o, r) => Math.max(Math.abs((o.pos || o).x - 20), Math.abs((o.pos || o).y - 20)) <= r,
    };
    Object.assign(c, {
        memory: { role, tasks },
        spawning: false,
        body: Array.from({ length: 20 }, () => ({ type: "attack", hits: 100, boost: "XUH2O" })),
        lastTask: () => tasks[tasks.length - 1],
        headTask: () => tasks[0],
        store,
        say: () => 0,
        moveTo: (t, o) => { calls.moveTo.push([t, o]); return 0; },
        popTask: function () { tasks.pop(); this.memory.tasks = tasks; return this; },
        addTask: function (t) { (Array.isArray(t) ? t : [t]).forEach(x => tasks.push(x)); return this; },
        execLastTask: function () { if (tasks[tasks.length - 1] === nextTask) { calls.nextRan++; tasks.pop(); } return this; },
    });
    return { c, calls, getTasks: () => tasks, task };
}

const origSupply = labPro.getBoostSupply, origLab = labPro.getBoostLab;

// 1. boostCnt = 0 -> approaches lab at range 1
labPro.getBoostSupply = () => 500;
labPro.getBoostLab = () => boostLabObj;
{
    const { c, calls, getTasks } = makeBoostCreep("carrier", { XUH2O: 120 });
    c.boostCreepBodyPart();
    assert.equal(getTasks()[getTasks().length - 1].taskName, "boostCreepBodyPart", "task stays on stack waiting for lab resupply");
    assert.equal(calls.moveTo.length, 1, "moves when boostCnt is 0");
    assert.equal(calls.moveTo[0][1]?.range, 1, "moves to range 1 of boost lab so next tick boost can fire");
}

// 2. !lab (compound still in terminal/storage) -> moves near lab cluster at range 3
labPro.getBoostLab = () => null;
{
    const { c, calls } = makeBoostCreep("outerHarvestDefenser", { XUH2O: 120 });
    c.boostCreepBodyPart();
    assert.equal(calls.moveTo.length, 1, "moves toward lab cluster instead of idling on spawn corridor");
    assert.equal(calls.moveTo[0][1]?.range, 3, "stages within range 3 of lab cluster");
}

// 3. Old outer defenser task with 200t boostExpire: cap to boostStart+80 -> immediately expires and clears requiredBoostRes
labPro.getBoostLab = () => boostLabObj;
s.Game.time = 700000;
{
    const { c, calls, getTasks } = makeBoostCreep("outerHarvestDefenser", { XUH2O: 240 },
        { boostStart: s.Game.time - 120, boostExpire: s.Game.time + 80 });
    c.memory.requiredBoostRes = { XUH2O: 240 };
    c.boostCreepBodyPart();
    assert.ok(!getTasks().some(t => t.taskName === "boostCreepBodyPart"), "expired outer defenser boost task popped");
    assert.equal(c.memory.requiredBoostRes, undefined, "requiredBoostRes cleared on outer defenser boost timeout");
    assert.equal(c.memory.boostDoneTime, s.Game.time, "boostDoneTime recorded at timeout");
    assert.equal(calls.nextRan, 1, "next task (outerDefense) executed immediately after pop");
}

labPro.getBoostSupply = origSupply;
labPro.getBoostLab = origLab;
console.log("test-boost-t3-fast ok");
