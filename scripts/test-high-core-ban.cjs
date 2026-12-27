// High-level Invader Core (level > 2) rooms are banned from outer mining: persistently blocked,
// har_ flags auto-removed, existing outer energy/mineral/reserver creeps immediately recycle.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Memory.rooms = s.Memory.rooms || {};
s.FIND_STRUCTURES = s.FIND_STRUCTURES || 106;
s.STRUCTURE_INVADER_CORE = s.STRUCTURE_INVADER_CORE || "invaderCore";
s.UtilsTask = s.UtilsTask || { taskData: (name) => ({ taskName: name }) };

s.Game.flags = {};
const removedFlags = [];
function addFlag(name, roomName) {
    s.Game.flags[name] = {
        name,
        pos: { roomName, x: 20, y: 20 },
        remove() { removedFlags.push(name); delete s.Game.flags[name]; return 0; },
    };
}
function coreRoom(name, level, ticksToDeploy = 1000) {
    const r = {
        name,
        find(type) {
            if (type === s.FIND_STRUCTURES) return [{ structureType: s.STRUCTURE_INVADER_CORE, level, ticksToDeploy }];
            return [];
        },
    };
    s.Game.rooms[name] = r;
    return r;
}

s.Game.time = 100000;
s.Game._outerCoreScanTick = undefined;

// 1. level=5 core in E56S26: noteInvaderCore records level, blacklists and removes its har_ flags only.
addFlag("har_E58S26_1", "E56S26");
addFlag("har_E58S26_1_extra", "E56S26");
addFlag("har_E58S26_other", "E55S25");
addFlag("stopRemote1", "E56S26");
const rE56 = coreRoom("E56S26", 5, 4123);
s.StrategyOuterHarvest.noteInvaderCore(rE56);

assert.equal(s.Memory.rooms.E56S26.invaderCore.level, 5, "observer memory records core level");
assert.equal(s.Memory.rooms.E56S26.invaderCore.lastSeen, 100000, "lastSeen refreshed");
assert.ok(s.Memory.highLevelCoreRooms.E56S26 && s.Memory.highLevelCoreRooms.E56S26.level === 5, "persistent high core blacklist set");
assert.equal(s.Game.flags.har_E58S26_1, undefined, "first har_ flag removed");
assert.equal(s.Game.flags.har_E58S26_1_extra, undefined, "second har_ flag removed");
assert.ok(s.Game.flags.har_E58S26_other, "other room har_ flag untouched");
assert.ok(s.Game.flags.stopRemote1, "non-har flag in same room untouched");
assert.equal(s.StrategyOuterHarvest.hasStopRemoteFlag("E56S26"), true, "hasStopRemoteFlag blocks high core room");

// 2. level<=2 core rooms remain allowed (unless already Memory.stopOuterMines).
coreRoom("E55S25", 2);
s.Game._outerCoreScanTick = undefined;
s.StrategyOuterHarvest.scanHighLevelCores();
assert.equal(s.StrategyOuterHarvest.hasStopRemoteFlag("E55S25"), false, "level 2 core room is still allowed");
assert.ok(!s.Memory.highLevelCoreRooms.E55S25, "level 2 room not in high core blacklist");
assert.ok(s.Game.flags.har_E58S26_other, "level 2 room har flag kept");

// 3. Unflagged level=3 room in Game.rooms gets blacklisted by periodic scan, and subsequent re-placed har_ flags removed too.
coreRoom("E60S30", 3);
s.Game._outerCoreScanTick = undefined;
s.StrategyOuterHarvest.scanHighLevelCores();
assert.equal(s.StrategyOuterHarvest.hasStopRemoteFlag("E60S30"), true, "scan bans unflagged level 3 core room");
addFlag("har_late_1", "E60S30");
s.Game._outerCoreScanTick = undefined;
s.StrategyOuterHarvest.scanHighLevelCores();
assert.equal(s.Game.flags.har_late_1, undefined, "re-placed har_ flag on blacklisted room gets removed again");

// 4. Existing energy keeper/carrier, mineral keeper/carrier, container builder and reserver immediately recycle.
function checkRecycle(protoFn, label) {
    const c = Object.create(s.Creep.prototype);
    c.name = "c_" + label;
    c.memory = { tasks: [{ taskName: protoFn.replace(/^(Creep\.prototype\.)?/, "") || "outer", roomName: "E56S26", id: "x" }] };
    c.room = { name: "E56S26" };
    c.popped = 0;
    c.recycles = 0;
    c.execed = 0;
    c.popTask = function () { this.popped++; this.memory.tasks.pop(); return this; };
    c.addTask = function (t) { const arr = Array.isArray(t) ? t : [t]; if (arr.some(x => x && x.taskName === "recycleCreep")) this.recycles++; return this; };
    c.execLastTask = function () { this.execed++; return this; };
    s.Creep.prototype[protoFn].call(c);
    assert.equal(c.popped, 1, label + " pops stopped task");
    assert.equal(c.recycles, 1, label + " enqueues recycleCreep");
    assert.equal(c.execed, 1, label + " executes recycle immediately");
}
for (const fn of ["harvestEnergyOuterKeeper", "harvestEnergyOuterCarry", "harvestMineralOuterKeeper",
    "harvestMineralOuterCarry", "buildOuterMineralContainer", "reserveOuterHar"]) {
    checkRecycle(fn, fn);
}

console.log("test-high-core-ban ok");
