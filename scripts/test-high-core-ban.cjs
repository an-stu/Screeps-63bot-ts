// Mature Invader Core (fully grown / deployed, ticksToDeploy undefined, level > 2) temporarily pauses:
// the core room itself AND all outer mines whose cached route passes through that room, until the core
// naturally disappears (collapse timer endTime reached or vision confirms core gone). Flags are NOT removed,
// mining auto-resumes afterwards. Manual Memory.stopOuterMines and stopRemote flags stay independent.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Memory.rooms = s.Memory.rooms || {};
s.FIND_STRUCTURES = s.FIND_STRUCTURES || 106;
s.STRUCTURE_INVADER_CORE = s.STRUCTURE_INVADER_CORE || "invaderCore";
s.STRUCTURE_KEEPER_LAIR = s.STRUCTURE_KEEPER_LAIR || "keeperLair";
s.EFFECT_COLLAPSE_TIMER = s.EFFECT_COLLAPSE_TIMER || 1002;
s.UtilsTask = s.UtilsTask || { taskData: (name) => ({ taskName: name }) };

s.Game.flags = {};
s.Game.rooms = s.Game.rooms || {};
function addFlag(name, roomName) {
    s.Game.flags[name] = { name, pos: { roomName, x: 20, y: 20 }, remove() { delete s.Game.flags[name]; return 0; } };
}
function setCoreMemoryRoom(name, roadRooms) {
    s.Memory.rooms[name] = Object.assign(s.Memory.rooms[name] || {}, {
        stationSources: { src1: { id: "src1", roomName: name, roadPathStr: roadRooms.join(",") + ";abc" } },
    });
}
function coreObj(level, ticksToDeploy, decayInTicks) {
    const o = { structureType: s.STRUCTURE_INVADER_CORE, level, effects: [] };
    if (ticksToDeploy !== undefined) o.ticksToDeploy = ticksToDeploy;
    if (decayInTicks !== undefined) o.effects.push({ effect: s.EFFECT_COLLAPSE_TIMER, endTime: s.Game.time + decayInTicks });
    return o;
}
function visionRoom(name, core) {
    return { name, find: (type) => (type === s.FIND_STRUCTURES ? (core ? [core] : []) : []) };
}
function resetCache() { s.Game._matureCorePauseCache = undefined; s.Game._outerCoreScanTick = undefined; }

s.Game.time = 200000;
s.Memory.stopOuterMines = {};

// 1. Fully grown (ticksToDeploy undefined) level 5 core in E56S26: pause self + transit mines, keep flags.
addFlag("har_E58S26_1", "E56S26");
addFlag("har_E58S26_2", "E57S25");
addFlag("har_E58S26_3", "E59S29");
setCoreMemoryRoom("E56S26", ["E58S26", "E56S26"]);
setCoreMemoryRoom("E57S25", ["E58S26", "E56S26", "E57S25"]); // transit through E56S26
setCoreMemoryRoom("E59S29", ["E58S26", "E59S29"]);            // route avoids E56S26

s.StrategyOuterHarvest.noteInvaderCore(visionRoom("E56S26", coreObj(5, undefined, 70000)), coreObj(5, undefined, 70000));
resetCache();
assert.equal(s.StrategyOuterHarvest.invaderCoreMatureBlocks("E56S26"), true, "core room itself paused by mature core");
assert.equal(s.StrategyOuterHarvest.invaderCoreMatureBlocks("E57S25"), true, "transit outer mine passing through E56S26 paused");
assert.equal(s.StrategyOuterHarvest.invaderCoreMatureBlocks("E59S29"), false, "mine whose route avoids E56S26 not paused");
assert.equal(s.StrategyOuterHarvest.hasStopRemoteFlag("E56S26"), true, "hasStopRemoteFlag pauses core room");
assert.equal(s.StrategyOuterHarvest.hasStopRemoteFlag("E57S25"), true, "hasStopRemoteFlag pauses transit mine");
assert.equal(s.StrategyOuterHarvest.hasStopRemoteFlag("E59S29"), false, "non-transit mine stays open");
assert.ok(s.Game.flags.har_E58S26_1 && s.Game.flags.har_E58S26_2, "har_ flags are KEPT during pause for auto-resume");
assert.equal(s.Memory.highLevelCoreRooms, undefined, "no permanent highLevelCoreRooms blacklist written");

// 2. Not fully grown core (ticksToDeploy > 0) does NOT trigger this mature pause.
s.Game.time += 10;
s.StrategyOuterHarvest.noteInvaderCore(visionRoom("E60S20", coreObj(4, 800, 80000)), coreObj(4, 800, 80000));
s.Memory.rooms.E61S20 = { stationSources: { a: { id: "a", roomName: "E61S20", roadPathStr: "E60S20,E61S20;x" } } };
resetCache();
assert.equal(s.StrategyOuterHarvest.invaderCoreMatureBlocks("E60S20"), false, "undeployed core (ticksToDeploy 800) not treated as fully grown");
assert.equal(s.StrategyOuterHarvest.invaderCoreMatureBlocks("E61S20"), false, "route via undeployed core not paused by mature rule");

// 3. Level <= 2 mature core does NOT trigger (>2 threshold).
s.Game.time += 10;
s.StrategyOuterHarvest.noteInvaderCore(visionRoom("E62S20", coreObj(2, undefined, 70000)), coreObj(2, undefined, 70000));
resetCache();
assert.equal(s.StrategyOuterHarvest.invaderCoreMatureBlocks("E62S20"), false, "level 2 mature core not > 2 threshold");

// 4. Natural disappearance by collapse endTime -> pause lifts automatically without deleting flags.
s.Game.time += 70050; // beyond E56S26 decayAt
resetCache();
assert.equal(s.StrategyOuterHarvest.invaderCoreMatureBlocks("E56S26"), false, "pause lifts after natural collapse endTime");
assert.equal(s.StrategyOuterHarvest.invaderCoreMatureBlocks("E57S25"), false, "transit mine resumes after core natural disappearance");
assert.ok(s.Game.flags.har_E58S26_1 && s.Game.flags.har_E58S26_2, "har flags still intact after auto-resume");

// 5. Vision confirms core gone before decayAt -> pause lifts immediately.
s.Game.time = 300000;
const grown = coreObj(3, undefined, 50000);
s.StrategyOuterHarvest.noteInvaderCore(visionRoom("E56S26", grown), grown);
resetCache();
assert.equal(s.StrategyOuterHarvest.invaderCoreMatureBlocks("E56S26"), true, "level 3 mature core pauses too");
s.StrategyOuterHarvest.noteInvaderCore(visionRoom("E56S26", null), null);
resetCache();
assert.equal(s.Memory.rooms.E56S26.invaderCore, undefined, "core memory cleared on confirmed absence");
assert.equal(s.StrategyOuterHarvest.hasStopRemoteFlag("E56S26"), false, "pause lifts on vision-confirmed disappearance");
assert.equal(s.StrategyOuterHarvest.hasStopRemoteFlag("E57S25"), false, "transit mine also unpaused on disappearance");

// 6. Periodic scan clears stale invaderCore memory on visible rooms without core and cleans legacy highLevelCoreRooms.
s.Memory.rooms.E56S26.invaderCore = { level: 5, grown: true, lastSeen: s.Game.time, decayAt: s.Game.time + 5000 };
s.Memory.highLevelCoreRooms = { E56S26: { level: 5 } };
s.Game.rooms.E56S26 = visionRoom("E56S26", null);
s.StrategyOuterHarvest.scanHighLevelCores();
assert.equal(s.Memory.highLevelCoreRooms, undefined, "legacy permanent blacklist key cleaned");
assert.equal(s.Memory.rooms.E56S26.invaderCore, undefined, "scan clears invaderCore memory when core absent in room");

// 7. Existing outer roles immediately recycle while paused by mature core (via hasStopRemoteFlag).
const matureNow = coreObj(5, undefined, 60000);
s.StrategyOuterHarvest.noteInvaderCore(visionRoom("E56S26", matureNow), matureNow);
function checkRecycle(protoFn, label) {
    const c = Object.create(s.Creep.prototype);
    c.name = "c_" + label;
    c.memory = { tasks: [{ taskName: "outer", roomName: "E56S26", id: "x" }] };
    c.room = { name: "E56S26" };
    c.popped = 0; c.recycles = 0; c.execed = 0;
    c.popTask = function () { this.popped++; this.memory.tasks.pop(); return this; };
    c.addTask = function (t) { const arr = Array.isArray(t) ? t : [t]; if (arr.some(x => x && x.taskName === "recycleCreep")) this.recycles++; return this; };
    c.execLastTask = function () { this.execed++; return this; };
    s.Creep.prototype[protoFn].call(c);
    assert.equal(c.popped, 1, label + " pops paused task");
    assert.equal(c.recycles, 1, label + " enqueues recycleCreep");
    assert.equal(c.execed, 1, label + " executes recycle immediately");
}
for (const fn of ["harvestEnergyOuterKeeper", "harvestEnergyOuterCarry", "harvestMineralOuterKeeper",
    "harvestMineralOuterCarry", "buildOuterMineralContainer", "reserveOuterHar"]) {
    checkRecycle(fn, fn);
}

// 8. Manual Memory.stopOuterMines and stopRemote flag still respected and independent.
s.Memory.stopOuterMines["E99S99"] = true;
assert.equal(s.StrategyOuterHarvest.hasStopRemoteFlag("E99S99"), true, "manual stopOuterMines still respected");

console.log("test-high-core-ban ok (mature level>2 pause self+transit until natural disappearance)");
