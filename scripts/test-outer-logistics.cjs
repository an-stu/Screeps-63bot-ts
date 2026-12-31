const assert = require('node:assert/strict');
const mock = require('./mock-sandbox.cjs');
const {sandbox:s} = mock.loadTsBundle({otherShard:true, extraConstants:mock.loadOfficialConstants()});
const S = s.StationSources;
const R = s.RoomPosition;
R.prototype.getRangeTo = function(obj) {
    const p = obj.pos || obj;
    return Math.max(Math.abs(this.x-p.x),Math.abs(this.y-p.y));
};
R.prototype.isNearTo = function(obj) {return this.getRangeTo(obj)<=1;};
const home='E58S26', transit='E57S26', mine='E56S26';
s.Game.time=1000;
s.Memory.rooms = {[home]:{},[transit]:{},[mine]:{}};
s.Game.rooms={};
const path=[new R(49,12,mine),new R(0,12,transit),new R(48,12,transit),new R(49,12,transit),new R(0,12,home),new R(1,12,home)];
const data={id:'src',roomName:mine,roadPathStr:S.serializeOuterRoadPath(path),pathTime:120};
s.Memory.rooms[mine][S.stationName]={src:data};
const c={room:{name:home},pos:path[5],memory:{roomName:home},getActiveBodyparts:()=>0};
let routes=0,holds=0,blocked=true;
s.Game.map.findRoute=()=>{routes++;return [{room:'E58S25'}];};
s.Game.map.describeExits=()=>({7:transit});
const threat=S.outerTransitThreat, wait=S.outerTransitWait;
S.outerTransitThreat=rn=>blocked && rn===transit;
S.outerTransitWait=(_,rn)=>{assert.equal(rn,transit);holds++;return true;};
const task={roomName:mine,stationId:'src',mineRoom:mine,roadDir:-1};
c.lastTask=()=>task;
c.lastTaskObj=()=>({pos:path[0]});
for(let i=0;i<100;i++){
    s.Game.time++;
    assert.equal(S.moveOuterCarrierOnRoad(c,task,data,-1),true);
    s.Creep.prototype.harvestEnergyOuterCarryRoadBuilder.call(c);
}
assert.equal(holds,200);
assert.equal(routes,0,'cached road must not query map for unrelated detour');
blocked=false;
assert.equal(S.outerTransitHold(c,mine,path,-1),false);
let nextStep;
c.moveTo=point=>{nextStep=point;return s.OK;};
assert.equal(S.moveOuterCarrierOnRoad(c,task,data,-1),true);
assert.equal(nextStep.x,0,'cleared route resumes through the correct exit');
assert.equal(routes,0);
s.Game.rooms[home]={find:()=>[{structureType:'road',pos:path[5]}]};
assert.equal(S.outerRoadSiteCount(data),-1);
assert.equal(S.outerRoadSiteCount(data,true),1);
blocked=true;
assert.equal(S.outerTransitHold({...c,getActiveBodyparts:()=>1},mine,path,-1),false);
assert.equal(S.outerTransitHold({...c,room:{name:mine},pos:path[0]},home,path,1),true);
S.outerTransitThreat=threat;
S.outerTransitWait=wait;
let destination;
S.outerTransitExit({room:{name:mine,findExitTo:()=>7},pos:{findClosestByRange:()=>({x:0,y:12})},
    moveTo:p=>{destination=p;return s.OK;}},home);
assert.deepEqual([destination.roomName,destination.x],[transit,47]);
let scans=0;
const road={hits:1,hitsMax:5000,structureType:s.STRUCTURE_ROAD,pos:path[2]};
s.Game.rooms[transit]={name:transit,lookForAt:(type)=>{scans++;return type===s.LOOK_STRUCTURES?[road]:[];}};
assert.equal(S.nearestOuterRoadRepair(path,path[2]).road,road);
const first=scans;
for(let i=0;i<20;i++)assert.equal(S.nearestOuterRoadRepair(path,path[2]).road,road);
assert.equal(scans,first);
s.Game.rooms[transit]={name:transit,lookForAt:()=>[]};
assert.equal(S.nearestOuterRoadRepair(path,path[2]),undefined);
console.log('PASS cached transit in both directions, builder hold/resume, multi-room exit, shared road scan');

const p=(x,y)=>new R(x,y,mine);
const lairs=[{id:'a',pos:p(10,10),ticksToSpawn:60},{id:'b',pos:p(16,10),ticksToSpawn:60}];
const sources=[{id:'src',pos:p(9,10)},{id:'other',pos:p(17,10)}];
const loot={creep:{owner:{username:'Source Keeper'},name:'Keepera'},pos:p(13,10),store:{energy:300},ticksToDecay:25};
const drop={pos:p(13,10),resourceType:'energy',amount:500};
const car=(name,id,x)=>({name,pos:p(x,10),memory:{tasks:[{taskName:'harvestEnergyOuterCarry',roomName:mine,id}]},
    ticksToLive:900,store:{getFreeCapacity:()=>500},getActiveBodyparts:()=>1});
const cars=[car('wrong','other',12),car('right','src',9),car('spare','src',7)];
const room={name:mine,find:t=>t===s.FIND_TOMBSTONES?[loot]:t===s.FIND_DROPPED_RESOURCES?[drop]:t===s.FIND_SOURCES?sources:[]};
S.defenseLairs=()=>lairs;
S.defenseHostiles=()=>[];
S.defenseAllies=()=>cars;
const jobs=()=>S.keeperLootAssignments({...room});
assert.equal(jobs().get('right'),loot);
assert.equal(jobs().size,1);
lairs[1].ticksToSpawn=7;
assert.equal(jobs().size,0,'second lair will spawn before exit');
lairs[1].ticksToSpawn=60;
cars[1].fatigue=120;
assert.equal(jobs().get('spare'),loot);
cars[2].ticksToLive=90;
assert.equal(jobs().size,0);
console.log('PASS lair ownership, tomb/drop dedupe, nearby spawn risk, fatigue and TTL');

const mem=s.Memory.rooms[mine];
const light={id:'a',until:s.Game.time+1400,hp:1000,attack:0,ranged:30,heal:0};
mem.outerInvaderIntel={units:[light,{...light,id:'b'}]};
mem.outerLairCount=2;
const patrol={hits:5000,hitsMax:5000,body:S.outerKeeperMeleeDefenseBody().map(type=>({type,hits:100}))};
assert.equal(S.keeperPatrolCanEngage(patrol,mine),true);
const donor={name:home,energyCapacityAvailable:12900};
s.StationLab.boostAble=()=>true;
const plan=()=>S.keeperInvaderSquadPlan(null,donor,data,mine);
assert.equal(plan(),null);
light.ranged=190;
assert.equal(S.keeperPatrolCanEngage(patrol,mine),false);
assert.ok(plan());
mem.outerInvaderIntel.mixed=true;
assert.equal(plan(),null);
mem.outerInvaderIntel.mixed=false;
mem.outerInvaderIntel.units=[light,{...light,id:'h',ranged:0,heal:240}];
assert.ok(plan());
s.Game.time+=900;
assert.equal(plan(),null);
console.log('PASS patrol vs specialist, mixed core hold, attacker/healer wave, expiry');

// A weak NPC wave used to block both patrol respawn and the specialist.
s.Game.time+=1;
const contacts = [0,1].map(i=>({id:'npc'+i,owner:{username:'Invader'},pos:p(20+i,20),
    ticksToLive:1300,hits:1000,body:[...Array(2).fill('tough'),...Array(5).fill('move'),...Array(3).fill('ranged_attack')]
        .map(type=>({type,hits:100}))}));
const skRoom = s.Game.rooms[mine]={name:mine,memory:mem,find:t=>t===s.FIND_HOSTILE_CREEPS?contacts:[],
    getHostileCreeps:()=>contacts,getHostileStructures:()=>[]};
S.defenseHostiles=()=>contacts;
S.outerDefenseAssignmentForSpawn=()=>({station:data});
S.generatorOuterHarDefenseTask=()=>[{taskName:'outerDefense',roomName:mine}];
S.outerDefenseQuota=()=>1;

s.Game._outerInvaderDefenseIntel={};
s.Game._outerInvaderCnt={};
const spawned=[];
s.StationHive.trySpawn=(_room,_home,body,role,tasks)=>{spawned.push({body,role,tasks});return 'patrol';};
S.outerRetreatCheck(skRoom);
S.trySpawnOuterDefenser(mine,donor,true);
assert.equal(spawned.length,1);
assert.equal(spawned[0].role,'outerHarvestDefenser');
assert.equal(spawned[0].tasks.length,1);
assert.deepEqual(spawned[0].body,S.outerKeeperMeleeDefenseBody());
s.Game.creeps.patrol={memory:{role:"outerHarvestDefenser"},headTask:()=>spawned[0].tasks[0]};
s.Game.time++;
S.trySpawnOuterDefenser(mine,donor,true);
assert.equal(spawned.length,1);
console.log('PASS missing SK patrol restored once during light wave');

// Inventory and both live and remembered high-core waves must never
// cause an ordinary single defender to be launched.
const defense=s.OuterInvaderDefense;
const heavy=Object.keys(defense.simDict()).find(sig=>sig.includes('0:44:') && !defense.orderVerifiedDict()[sig]);
assert.ok(heavy);
const units=heavy.split('|').map((piece,i)=>{
    const [a,r,h,m,workCount]=piece.split(':').slice(0,5).map(Number);
    const boostProvenance=piece.split(':').slice(5).join(':').split('+').map(entry=>{
        const [type,mineral]=entry.split(':');
        return {type,mineral};
    });
    return {id:'core'+i,a,r,h,m,workCount,attack:a*120,ranged:r*40,heal:0,
        boostProvenance,until:s.Game.time+1400};
});
const core='E15S15';
const op={id:'heavy',names:[],roster:units.map(u=>u.id),until:units[0].until};
s.Memory.rooms[core]={outerLairCount:4,outerInvaderIntel:{units,at:s.Game.time},outerInvaderOperation:op};
assert.equal(defense.dispatch(core,donor,null,()=>[]).handled,true);
assert.equal(op.result,'group-hold');
assert.equal(S.keeperInvaderSquadPlan(null,donor,data,core),null);
const expired={id:'expired',roster:[],names:[],until:null};
s.Memory.rooms[core]={outerInvaderIntel:{mixed:true,raidUntil:s.Game.time-1},outerInvaderOperation:expired};
defense.settleAbsent(core);
assert.equal(expired.result,'expired-unconfirmed');
console.log('PASS no solo launch for unverified core wave; stale mixed intel expires');

// Three remote routes share a diagonal beside an ignored mineral Keeper.
// Preserve both anchors and avoid a search per vehicle or per source.
{
    const roomName='E56S25';
    const at=(x,y)=>new R(x,y,roomName);
    R.prototype.isEqualTo=function(p){return this.x===p.x && this.y===p.y && this.roomName===p.roomName;};
    const room=s.Game.rooms[roomName]={name:roomName,memory:{outerLairCount:4},mineral:{pos:at(38,40)}};
    S.defenseLairs=()=>[{pos:at(37,38)}];
    S.outerMineralOff=()=>true;
    const points=[[39,46],[40,45],[41,44],[42,43],[43,42],[44,41],[45,40]].map(([x,y])=>at(x,y));
    const safe=[[40,46],[41,46],[42,46],[43,46],[44,45],[44,44],[44,43],[44,42],[44,41]].map(([x,y])=>at(x,y));
    let searches=0;
    S.outerRoadRoomCallback=()=>({set(){}});
    S.outerRoadSourceContainerPassThroughs=()=>[];
    s.PathFinder.search=(start,goal,options)=>{
        searches++;
        assert.equal(options.maxRooms,1);
        assert.equal(start.x,39);
        assert.equal(goal.pos.x,44);
        return {path:safe,incomplete:false};
    };
    for (let id=0;id<3;id++) {
        const d={roomName:'E55S25',id:'source'+id};
        const route=S.patchMineralCrossing(points,d);
        assert.ok(route.every(p=>p.getRangeTo(room.mineral.pos)>5));
        assert.equal(route.at(-1).x,45);
        assert.equal(S.patchMineralCrossing(route,d),undefined);
    }
    assert.equal(searches,1);
    delete room._mineralDetours;
    s.PathFinder.search=()=>({incomplete:true,path:[]});
    const d={roomName:'E55S25',id:'failed',roadPathStr:'original'};
    assert.equal(S.patchMineralCrossing(points,d),undefined);
    assert.equal(d.roadPathStr,'original');
    assert.ok(d.nextMineralDetour>s.Game.time);
    console.log('PASS shared mineral Keeper bypass and no-route backoff');
}

{
    const room={name:transit,lookForAt:(t,x,y)=>t===s.LOOK_CREEPS && x===48 && y===37 ? [{name:'blocker'}] : []};
    const actor={name:'incoming',pos:new R(49,36,transit),room};
    actor.pos.isBorder=()=>true;
    s.Game.map.getRoomTerrain=()=>({get:()=>0});
    const first=S.outerRoadLanding(actor,new R(48,37,transit));
    assert.deepEqual([first.x,first.y],[48,36]);
    const second=S.outerRoadLanding(actor,new R(48,37,transit));
    assert.deepEqual([second.x,second.y],[48,35]);
    assert.equal(S.outerRoadLanding(actor,new R(0,36,home)),undefined);
    s.Game.time++;
    const third=S.outerRoadLanding(actor,new R(48,37,transit));
    assert.deepEqual([third.x,third.y],[48,36],'landing used-set resets on next tick');
    console.log('PASS occupied border landing selects distinct interior alternatives');
}

// Border path bookkeeping: an off-path interior landing with a stale border
// waypoint must advance to the next interior point instead of walking back
// onto the exit tile; a real exit pair crossing into the next room must not
// be skipped (keeps the crossing column aligned with the cached route).
{
    const p2=[new R(25,2,mine),new R(26,2,mine),new R(26,1,mine),new R(26,0,mine)];
    const data2={roomName:mine,id:'border-skip',roadPathStr:S.serializeOuterRoadPath(p2)};
    const task2={roomName:mine,returnPathIndex:3};
    let target2;
    const c2={name:'border-skip-creep',pos:new R(25,1,mine),room:{name:mine,lookForAt:()=>[]},
        memory:{roomName:home},moveTo:p=>{target2=p;return s.OK;}};
    c2.pos.isBorder=()=>false;
    assert.equal(S.moveOuterCarrierOnRoad(c2,task2,data2,-1,true),true);
    assert.equal(task2.returnPathIndex,2,'stale same-room border waypoint advances to interior path point');
    assert.deepEqual([target2.x,target2.y],[26,1],'targets interior path point, not border tile');
    const p3=[new R(26,2,mine),new R(26,1,mine),new R(26,0,mine),new R(26,49,home)];
    const data3={roomName:mine,id:'border-exit',roadPathStr:S.serializeOuterRoadPath(p3)};
    const task3={roomName:home,returnPathIndex:2};
    let target3;
    const c3={name:'border-exit-creep',pos:new R(25,1,mine),room:{name:mine,lookForAt:()=>[]},
        memory:{roomName:home},moveTo:p=>{target3=p;return s.OK;}};
    c3.pos.isBorder=()=>false;
    assert.equal(S.moveOuterCarrierOnRoad(c3,task3,data3,1,true),true);
    assert.equal(task3.returnPathIndex,2,'exit waypoint paired with next-room border is kept');
    assert.deepEqual([target3.roomName,target3.x,target3.y],[mine,26,0],'crossing targets the same-room exit tile');
    console.log('PASS border waypoint skip keeps interior/crossing direction correct');
}

// A defender passing through a congested exit can push a waiting miner
// onto the border. Walk inward first, then leave the arrival lane clear.
{
    const rn='E41S19', danger='E42S19';
    s.Game.map.describeExits=()=>({3:danger});
    s.Memory.rooms[danger]={outerRetreat:{npc:true,count:2,expireAt:s.Game.time+200}};
    const room={name:rn,find:()=>[],lookForAt:()=>[]};
    const creep={room,memory:{roomName:rn},headTask:()=>({roomName:danger}),pos:new R(49,31,rn)};
    creep.pos.findClosestByRange=()=>null;
    creep.pos.getDirectionTo=p=>{assert.equal(p.x,48);return 7;};
    let intent;
    creep.move=d=>{intent=d;return s.OK;};
    creep.moveTo=p=>{intent=p.x;return s.OK;};
    S.outerRetreatMove(creep,false);
    assert.equal(intent,7);
    creep.pos.x=48;
    S.outerRetreatMove(creep,false);
    assert.equal(intent,47);
    console.log('PASS retreat leaves arrival lane free after a border push');
}

// Multi-dock selection around storage keeps outer routes from all converging on
// one storage-adjacent tile (E58S26 gridlock). Also verify new path search aims
// at the station's preferred dock instead of generic range-1 storage goal.
{
    const roomName='E80S40';
    const storagePos=new R(22,17,roomName);
    const blocked=new Map([
        ['21,18',{structureType:s.STRUCTURE_LAB}],
        ['23,16',{structureType:s.STRUCTURE_LINK}],
        ['23,18',{structureType:s.STRUCTURE_TERMINAL}],
    ]);
    const spawnRoom={
        name:roomName, storage:{pos:storagePos},
        getTerrain:()=>({get:(x,y)=>(x===20&&y===17)?s.TERRAIN_MASK_WALL:0}),
        lookForAt:(type,x,y)=>{
            const key=x+','+y;
            if(type===s.LOOK_STRUCTURES) return blocked.has(key)?[blocked.get(key)]:[];
            return [];
        },
    };
    const docks=S.outerStorageDocks(spawnRoom);
    assert.equal(docks.length,5,'walkable storage neighbors are candidate docks');
    assert.ok(!docks.some(d=>blocked.has(d.x+','+d.y)),'blocked structure neighbors excluded');
    const spread=new Set();
    for(let i=0;i<40;i++){
        const d=S.outerPreferredDock(spawnRoom,{roomName:'E81S41',id:'dock-station-'+i});
        assert.ok(d && docks.some(x=>x.x===d.x&&x.y===d.y));
        spread.add(d.x+','+d.y);
    }
    assert.equal(spread.size,5,'station hash spreads routes across all five docks');
    const a=S.outerPreferredDock(spawnRoom,{roomName:'E81S41',id:'stable-id'});
    const b=S.outerPreferredDock(spawnRoom,{roomName:'E81S41',id:'stable-id'});
    assert.deepEqual([a.x,a.y],[b.x,b.y],'dock choice deterministic');
    const dock=S.outerPreferredDock(spawnRoom,{roomName:'E76S36',id:'dock-src'});

    const data={id:'dock-src',roomName:'E76S36',x:5,y:5,container:'dock-cont',roadPathStr:'',roadPathTick:0};
    const origGetObject=s.Game.getObjectById, origSearch=s.PathFinder.search;
    const origTrim=S.trimOuterRoadSourceApproach, origPass=S.outerRoadSourceContainerPassThroughs;
    let goalPos;
    s.Game.getObjectById=id=>id==='dock-cont'?{id,pos:{x:5,y:5,roomName:'E76S36'}}:origGetObject.call(s.Game,id);
    S.trimOuterRoadSourceApproach=p=>({path:p,containerPos:null});
    S.outerRoadSourceContainerPassThroughs=()=>[];
    s.PathFinder.search=(from,goal)=>{
        goalPos=goal.pos;
        const p=[{x:5,y:5,roomName:'E76S36'},{x:10,y:10,roomName:'E76S36'},{x:goal.pos.x,y:goal.pos.y,roomName:goal.pos.roomName}];
        p.last=function(){return this[this.length-1];};
        return {incomplete:false,path:p};
    };
    try {
        const ret=S.ensureOuterRoadPath(data,spawnRoom);
        assert.ok(ret&&ret.length>=2,'ensureOuterRoadPath succeeds with dock goal');
        assert.deepEqual([goalPos.x,goalPos.y],[dock.x,dock.y],'PathFinder goal targets preferred dock, not generic storage range1');
        assert.deepEqual([data.roadPathStr.length>0,data.outerDockRetryAt], [true,undefined]);
    } finally {
        s.Game.getObjectById=origGetObject; s.PathFinder.search=origSearch;
        S.trimOuterRoadSourceApproach=origTrim; S.outerRoadSourceContainerPassThroughs=origPass;
    }
    console.log('PASS outer routes distribute storage docks deterministically');
}
