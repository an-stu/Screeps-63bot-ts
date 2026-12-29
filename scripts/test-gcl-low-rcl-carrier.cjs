// GCL RCL<6 GCLCarrier: spawns even when terminal exists (inactive), caps fleet at 4,
// protects home supply reserve, and keeps >=2 low-RCL upgraders.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const GCL = s.StrategyGCLRoom;
assert.ok(GCL, "StrategyGCLRoom global exists");

const fakeObjects = {};
s.Game.getObjectById = (id) => fakeObjects[id] || null;
s.Game.powerCreeps = {};
let spawnedSeq = 0;
const spawnCalls = [];
s.StationHive.trySpawn = (spawnRoom, targetRoom, body, role, tasks) => {
    const taskName = tasks && tasks[0] && tasks[0].taskName;
    spawnCalls.push({ role, taskName, bodyLen: body.length });
    const id = "mock_gcl_" + (++spawnedSeq);
    fakeObjects[id] = { id, ticksToLive: 1500 };
    return id;
};
s.StationLab.boostAbleLevel = () => -1;
s.StationLab.generatorBoostLevelTask = () => [];

function setup({ level = 5, termActive = false, storageE = 0, homeStorageE = 150000, homeTermE = 0 }) {
    spawnCalls.length = 0;
    const storage = { store: { energy: storageE }, pos: { x: 13, y: 11 } };
    const terminal = {
        store: { energy: 363 },
        isActive: () => termActive,
    };
    const homeStorage = { id: 'homeStorageId', pos: { x: 20, y: 20, roomName: 'E58S26' }, store: { energy: homeStorageE } };
    const homeTerm = { id: 'homeTermId', pos: { x: 20, y: 21, roomName: 'E58S26' }, store: { energy: homeTermE }, isActive: () => true };
    const homeRoom = {
        name: "E58S26",
        storage: homeStorage,
        terminal: homeTerm,
        creeps: (role) => (role === "carrier" ? [{}] : []),
    };
    const flag = {
        name: "GCLRoom_E58S26_P0_left",
        pos: { roomName: "E59S27" },
        room: null,
        memory: { upgrader: [], carrier: [] },
        getNameSplit: () => ["GCLRoom", "E58S26", "P0", "left"],
        getRoom: () => homeRoom,
        getRoomName: () => "E58S26",
    };
    const room = {
        name: "E59S27",
        my: true,
        level,
        controller: { isPowerEnabled: true, level, progress: 1000, progressTotal: 100000 },
        storage,
        terminal,
        lab: [],
        tower: [],
    };
    flag.room = room;
    s.Game.flags = { [flag.name]: flag };
    return { flag, room, homeRoom, homeStorage, homeTerm, storage };
}

function countTasks(taskName) {
    return spawnCalls.filter(c => c.taskName === taskName).length;
}

// Register spawned carriers into flag.memory.carrier like RegisterGCLCarrier does, one spawn per execSpawn pass.
function runCarrierPass(env, passes = 1) {
    for (let i = 0; i < passes; i++) {
        spawnCalls.length = 0;
        s.Game.time += 1;
        // Remove upgrader side effects from measurement by pre-filling upgrader quota check via upgrader list size 20 when only testing carriers:
        GCL.execSpawn(env.flag);
    }
}

// 1. RCL5 with existing inactive terminal: GCLCarrier IS spawned (old code's !room.terminal blocked it).
const env1 = setup({ level: 5, termActive: false, storageE: 0 });
runCarrierPass(env1, 1);
assert.equal(countTasks("GCLCarrier"), 1, "RCL<6 with terminal present must still spawn GCLCarrier");

// 2. Fleet cap = 4 and upgrader floor = 2 over many passes.
// Simulate real registration of GCLCarrier tasks into flag.memory.carrier and GCLUpgrader into upgrader.
const origTrySpawn = s.StationHive.trySpawn;
let lastFlag = env1.flag;
s.StationHive.trySpawn = (spawnRoom, targetRoom, body, role, tasks) => {
    const res = origTrySpawn(spawnRoom, targetRoom, body, role, tasks);
    const tn = tasks && tasks[0] && tasks[0].taskName;
    if (tn === "GCLCarrier") env1.flag.memory.carrier.push("mock_reg_" + res);
    if (tn === "GCLUpgraderNoStorage") env1.flag.memory.upgrader.push("mock_upg_" + res);
    return res;
};
const origGetObj = s.Game.getObjectById;
s.Game.getObjectById = (id) => {
    if (String(id).startsWith("mock_reg_") || String(id).startsWith("mock_upg_")) return { id, ticksToLive: 1200 };
    return origGetObj(id);
};
for (let i = 0; i < 8; i++) {
    s.Game.time += 200; // clear lastSpawnUpgrade throttle so upgrader quota logic is exercised
    GCL.execSpawn(env1.flag);
}
assert.equal(env1.flag.memory.carrier.length, 4, "GCLCarrier concurrent count capped at 4");
assert.equal(env1.flag.memory.upgrader.length, 2, "RCL<6 keeps at least 2 GCLUpgraders even when storage energy is 0");
s.StationHive.trySpawn = origTrySpawn;
s.Game.getObjectById = origGetObj;

// 3. RCL6 with active terminal: no GCLCarrier spawned (centerCarrier may spawn but uses GCLCenterCarrier task).
const env2 = setup({ level: 6, termActive: true, storageE: 0 });
runCarrierPass(env2, 1);
assert.equal(countTasks("GCLCarrier"), 0, "RCL>=6 with active terminal stops GCLCarrier");

// 4. RCL6 but terminal inactive (e.g. downgraded/rebuilding): GCLCarrier allowed.
const env3 = setup({ level: 6, termActive: false, storageE: 10000 });
runCarrierPass(env3, 1);
assert.equal(countTasks("GCLCarrier"), 1, "RCL>=6 with inactive terminal still uses GCLCarrier");

// 5. Home supply floor: low home storage (<30k) and low terminal (<20k) blocks new carrier spawns and loading.
const env4 = setup({ level: 5, termActive: false, storageE: 0, homeStorageE: 20000, homeTermE: 5000 });
runCarrierPass(env4, 3);
assert.equal(countTasks("GCLCarrier"), 0, "no new GCLCarrier when home donors below reserve floors");

// GCLCarrier prototype loading behavior on a mock carrier creep.
function runCarrierMethod(env) {
    const added = [];
    const c = Object.create(s.Creep.prototype);
    c.store = { energy: 0 };
    c.storeEmpty = () => true;
    c.room = env.room;
    c.pos = { roomName: env.room.name, inRangeTo: () => true };
    c.headTask = () => ({ id: env.flag.name, taskName: "GCLCarrier" });
    c.addTask = (t) => { added.push(t); return c; };
    c.moveTo = () => 0;
    c.GCLCarrier();
    return added;
}
const loadLow = runCarrierMethod(env4);
assert.equal(loadLow.length, 0, "GCLCarrier does not pull from home storage below 30k floor");

// Fallback to home terminal energy when home storage low but terminal rich.
const env5 = setup({ level: 5, termActive: false, storageE: 0, homeStorageE: 20000, homeTermE: 60000 });
const loadTerm = runCarrierMethod(env5);
assert.equal(loadTerm.length, 1, "GCLCarrier falls back to home terminal surplus energy");
assert.equal(loadTerm[0].id, 'homeTermId', 'withdraws from terminal donor');
assert.equal(loadTerm[0].taskName, 'carryRes', 'loads via carryRes task');

// Normal load from home storage above 30k.
const env6 = setup({ level: 5, termActive: false, storageE: 0, homeStorageE: 150000 });
const loadSt = runCarrierMethod(env6);
assert.equal(loadSt.length, 1, "GCLCarrier withdraws from home storage above reserve floor");

assert.equal(loadSt[0].id, "homeStorageId", "withdraws from home storage id");
console.log("test-gcl-low-rcl-carrier ok");

// An existing Terminal can supply local withdrawals even before send is available.
for (const level of [1,2,3,4,5]) {
    const stocked=setup({level,termActive:false,storageE:900000});
    stocked.room.terminal.store.energy=230000;
    runCarrierPass(stocked,1);
    assert.equal(countTasks('GCLCarrier'),0,'no unnecessary external hauling at level '+level);
}
const combined=setup({level:4,termActive:false,storageE:110000});
combined.room.terminal.store.energy=220000;
runCarrierPass(combined,1);
assert.equal(countTasks('GCLCarrier'),0,'combine both stores');
const close=setup({level:5,termActive:false,storageE:120000});
close.room.controller.progress=s.CONTROLLER_LEVELS[5]-125000;
close.flag.memory.upgrader=['liveT3'];
fakeObjects.liveT3={room:close.room,ticksToLive:1000,body:[{type:'work',hits:100,boost:'XGH2O'}]};
runCarrierPass(close,1);
assert.equal(countTasks('GCLCarrier'),0,'active boost can finish remaining progress');
delete close.room._needsGclHaul;
delete fakeObjects.liveT3.body[0].boost;
runCarrierPass(close,1);
assert.equal(countTasks('GCLCarrier'),1,'same stock without boost needs backup');
console.log('PASS combined local GCL reserve, low-RCL haul stop and restart');

const reset=setup({level:8,termActive:true,storageE:990000});
reset.room.terminal.store.energy=95000;
runCarrierPass(reset,1);
assert.equal(countTasks("GCLClaim"),0,"give imports time before starting the next cycle");
reset.room.terminal.store.energy=240000;
runCarrierPass(reset,1);
assert.equal(countTasks("GCLClaim"),1,"high reserve permits normal reset");
const isolated=setup({level:8,termActive:true,storageE:990000});
runCarrierPass(isolated,1);
s.Game.time+=301;
runCarrierPass(isolated,1);
assert.equal(countTasks("GCLClaim"),1,"lack of imports must not lock a mature GCL room");

// Center carrier always tops off real free space first, even above 950k.
function balance(storageEnergy, terminalEnergy, free, inbound=false) {
    const {room,flag}=setup({level:7,termActive:true,storageE:storageEnergy});
    room.storage.id='storage';
    room.storage.store.getFreeCapacity=()=>free;
    room.terminal.id='terminal';
    room.terminal.pos={x:13,y:9,roomName:room.name};
    room.terminal.store.energy=terminalEnergy;
    room._gclInbound=inbound;
    room.tower.head=room.lab.head=()=>undefined;
    let tasks;
    const c={room,headTask:()=>({id:flag.name}),ticksToLive:1400,memory:{},
        store:{isEmpty:()=>true},pos:{isEqualTo:()=>true,findInRange:()=>({head:()=>undefined})},
        addTaskAndExec:t=>{tasks=t;}};
    s.Creep.prototype.GCLCenterCarrier.call(c);
    return tasks;
}
assert.equal(balance(960000,175000,40000)[0].id,'storage');
assert.equal(balance(999200,220000,800)[0].resCount,800);
assert.equal(balance(1600000,190000,900000)[0].id,'storage');
assert.equal(balance(1000000,125000,0),undefined);
assert.equal(balance(987000,99000,13000),undefined);
assert.equal(balance(1000000,35000,0)[0].id,'terminal');
assert.equal(balance(1000000,35000,0,true),undefined);
const waitStorage=setup({level:8,termActive:true,storageE:920000});
waitStorage.room.terminal.store.energy=250000;
runCarrierPass(waitStorage,1);
assert.equal(countTasks("GCLClaim"),0,"near reset a rich terminal alone does not replace filling storage");
waitStorage.room.storage.store.energy=999000;
runCarrierPass(waitStorage,1);
assert.equal(countTasks("GCLClaim"),1);
console.log('PASS storage first, partial load, expanded capacity, emergency and reset');

// The reset gate follows the active storage bonus, not the assigned PC.
function reserveCase(level, energy, terminal=235000, other=0, waited=0, ttl=500) {
    const env=setup({level:8,termActive:true,storageE:energy});
    env.storage.store.X=other;
    env.storage.effects=level?[{effect:s.PWR_OPERATE_STORAGE,level,ticksRemaining:ttl}]:[];
    env.room.terminal.store.energy=terminal;
    if(waited) env.flag.memory.reserveWaitSince=s.Game.time-waited;
    runCarrierPass(env,1);
    return countTasks("GCLClaim");
}
for(const [level,capacity] of [1000000,1500000,2000000,3000000,5000000,8000000].entries()){
    assert.equal(reserveCase(level,capacity-10000),1);
    assert.equal(reserveCase(level,capacity-10001),0);
    const min=Math.min(capacity*0.9,1850200-235000);
    assert.equal(reserveCase(level,min-1,235000,0,301),0);
    assert.equal(reserveCase(level,min,235000,0,301),1);
}
assert.equal(reserveCase(1,1440000,235000,50000),1);
assert.equal(reserveCase(1,990000,235000,0,0,0),1);
assert.equal(reserveCase(4,1615200,0,0,301),0);
assert.equal(reserveCase(4,1850200,0,0,301),1);
s.Game.powerCreeps.P0={ticksToLive:900,isFree:()=>true,powers:{[s.PWR_OPERATE_STORAGE]:{level:5}},needOpStorage:()=>false};
assert.equal(reserveCase(0,990000),1);
s.Game.powerCreeps.P0.isFree=()=>false;
assert.equal(reserveCase(2,990000,235000,0,301),0);
const lost=setup({level:0,termActive:false,storageE:0});
lost.room.my=false;
runCarrierPass(lost,1);
assert.equal(countTasks("GCLClaim"),1);
console.log('PASS GCL reserve levels 0-5, expired effects, PC busy/free, non-energy stock and reclaim');
