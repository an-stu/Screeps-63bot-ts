// E51S9 reached RCL7 with slot 50 rejected at (1,27). Exercise the TS bundle.
const assert = require('node:assert/strict');
const mock = require('./mock-sandbox.cjs');
const { sandbox: s } = mock.loadTsBundle({ otherShard:true, extraConstants:mock.loadOfficialConstants() });
const planner = s.ManagerAutoPlanner;
const plan = 'hvgwkwgykyhAjAiufxlxiBhtgufvmwmyfAlAgBkBhCjCgsftfudAeBmBfClCgDkDfrhrlriscBdCeDiDmDfEhEjEkElEiqmqjrbCcDdDdEdFeFiFmFhpipjp';
const positions = s.Utils.decodeLayoutPositions(plan);
const roads = [{x:5,y:22},{x:5,y:24},{x:4,y:25}];
s.Game.cpu.bucket = 5000;
s.Game.time = 1000;
s.RoomPosition.prototype.lookFor = () => [];
function fixture(level = 7) {
    const points = positions.slice();
    if (level === 8) [points[49],points[59]] = [points[59],points[49]];
    const built = points.slice(0,level === 7 ? 49 : 59).map(pos=>({pos,structureType:'extension'}));
    const memory = {
        structMap:{extension:s.Utils.encodePosArray(points),road:s.Utils.encodePosArray(roads)},
        blueprintTierBuild:{rcl:level,nextTick:999},
        autoBuild:{extensionFailure:{tick:999,code:s.ERR_INVALID_TARGET,x:1,y:27}},
    };
    return {
        name:'E51S9',my:true,level,memory,storage:{my:true,pos:{x:7,y:23}},spawn:[],source:[],
        extension:built,constructionSite:[],getTerrain:()=>({get:()=>0}),getHostileCreeps:()=>[],
        find:type=>type===s.FIND_STRUCTURES ? built.concat(roads.map(pos=>({pos,structureType:'road'}))) : [],
    };
}
for (const level of [7,8]) {
    const room = fixture(level);
    const before = room.memory.structMap.extension;
    const attempts = [];
    planner.tryCreateCons = (p,type)=>{ attempts.push([p.x,p.y,type]); return true; };
    planner.tryBuildOnRclChange(room);
    assert.deepEqual(attempts,[[4,23,'extension']]);
    const offset = level === 7 ? 98 : 118;
    const after = room.memory.structMap.extension;
    assert.equal(after.slice(0,offset),before.slice(0,offset));
    assert.equal(after.slice(offset+2),before.slice(offset+2));
    assert.equal(after.slice(offset,offset+2),s.Utils.encodePosArray([{x:4,y:23}]));
}
for (const change of [
    r=>{r.memory.autoBuild.extensionFailure.code=s.ERR_FULL;},
    r=>{r.memory.autoBuild.extensionFailure.tick=1;},
    r=>{r.memory.autoBuild.extensionFailure.x=2;},
    r=>{r.getHostileCreeps=()=>[{}];},
    r=>{r.extension.pop();},
    r=>{r.constructionSite.push({});},
]) {
    const room = fixture();
    change(room);
    planner.tryCreateCons = ()=>assert.fail('unsafe correction');
    planner.restoreLastExtension(room);
    assert.equal(room.memory.structMap.extension,plan);
}
const room = fixture();
planner.tryCreateCons = ()=>false;
planner.restoreLastExtension(room);
assert.equal(room.memory.structMap.extension,plan);
assert.equal(room.memory.autoBuild.extensionFailure.x,1);
console.log('PASS RCL7/8 extension recovery and tier preservation');
