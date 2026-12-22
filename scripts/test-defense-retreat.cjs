#!/usr/bin/env node
/**
 * 外矿防守撤退与塔治疗的回归测试（在 TS 打包产物上直接验证）。
 *
 * 覆盖线上实测问题（shard2 E52S29）：
 *  1. 撤退出口目标不能把墙格或爬自身坐标塞进列表（self-target moveTo 返回 OK 会卡住撤退循环）；
 *  2. 爬站在非主房边界格上时，outerRetreatMove 必须真的发出移动/离开指令，不能原地钉死挨打；
 *  3. 已接战 kiter 短暂机动（几十 tick 未命中但未掉血崩坏）不能被 26-tick 停滞误判成 retreated；
 *  4. 和平期塔治疗只派够覆盖伤员缺口的塔，不能 6 座塔全打一个轻伤员。
 *
 * 用法：先 npm run build，再 node scripts/test-defense-retreat.cjs [bundlePath]
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const bundlePath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'dist', 'main.js');

// 用共享沙箱加载器，但允许指定 bundle 路径（负对照跑基线包）
const mockSandbox = require('./mock-sandbox.cjs');
const code = fs.readFileSync(bundlePath, 'utf8');
const env = mockSandbox.createSandbox({ otherShard: true, extraConstants: mockSandbox.loadOfficialConstants() });
const { sandbox } = env;
sandbox.RoomPosition.prototype.getRangeTo = function (other) {
    if (other && other.pos) other = other.pos;
    if (other.roomName === this.roomName) return Math.max(Math.abs(this.x - other.x), Math.abs(this.y - other.y));
    const toG = p => {
        const m = p.roomName.match(/^([EW])(\d+)([NS])(\d+)$/);
        const rx = m[1] === 'E' ? Number(m[2]) : -Number(m[2]) - 1;
        const ry = m[3] === 'N' ? Number(m[4]) : -Number(m[4]) - 1;
        return { x: rx * 50 + p.x, y: -ry * 50 + p.y };
    };
    const a = toG(this), b = toG(other);
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
};
sandbox.RoomPosition.prototype.getDirectionTo = function (t) {
    if (t && t.pos) t = t.pos;
    const dx = Math.sign(t.x - this.x), dy = Math.sign(t.y - this.y);
    return [[8, 1, 2], [7, 0, 3], [6, 5, 4]][dy + 1][dx + 1];
};
sandbox.RoomPosition.prototype.walkable = function () {
    const g = sandbox.Game.map.getRoomTerrain(this.roomName);
    return this.x >= 0 && this.x <= 49 && this.y >= 0 && this.y <= 49 && g.get(this.x, this.y) !== 1;
};
sandbox.RoomPosition.prototype.isNearTo = function (o) { return this.getRangeTo(o) <= 1; };
sandbox.RoomPosition.prototype.lookFor = function () { return []; };
sandbox.RoomPosition.prototype.findInRange = function () { return []; };
sandbox.RoomPosition.prototype.isBorder = function () { return this.x === 0 || this.x === 49 || this.y === 0 || this.y === 49; };
sandbox.RoomPosition.prototype.findClosestByRange = function (arg) {
    let arr = Array.isArray(arg) ? arg : (arg === sandbox.FIND_HOSTILE_CREEPS && this.roomObj ? this.roomObj.getHostileCreeps() : []);
    let best = null, bd = 1e9;
    for (const item of arr) { const d = this.getRangeTo(item.pos || item); if (d < bd) { bd = d; best = item; } }
    return best;
};

const wrapped = `(function(require, module, exports, __filename, __dirname) {\n${code}\n})`;
const fn = vm.runInContext(wrapped, env.context, { filename: bundlePath });
const mod = { exports: {} };
fn(sandbox.require, mod, mod.exports, bundlePath, path.dirname(bundlePath));

if (!Array.prototype.minBy) Object.defineProperty(Array.prototype, 'minBy', { value: function (fn) { return this.slice().sort((a, b) => fn(a) - fn(b))[0]; }, configurable: true });
let passed = 0;
function test(name, fnBody) {
    try { fnBody(); passed++; console.log('PASS', name); }
    catch (e) { console.error('FAIL', name, '\n ', e.message); process.exitCode = 1; }
}

// 构造一张西侧出口在 y=20..24、北出口在 x=10..12、四角有墙的简单地形
function makeTerrain(wallExtra = () => false) {
    const grid = Array.from({ length: 50 }, () => new Array(50).fill(0));
    for (let y = 0; y < 50; y++) for (let x = 0; x < 50; x++) {
        const border = x === 0 || x === 49 || y === 0 || y === 49;
        if (border) grid[y][x] = 1;
    }
    for (let y = 20; y <= 24; y++) { grid[y][0] = 0; grid[y][49] = 0; }
    for (let x = 10; x <= 12; x++) { grid[0][x] = 0; grid[49][x] = 0; }
    for (let y = 0; y < 50; y++) for (let x = 0; x < 50; x++) if (wallExtra(x, y)) grid[y][x] = 1;
    return grid;
}
const T1 = makeTerrain();
sandbox.Game.map.getRoomTerrain = (rn) => ({
    get(x, y) { if (x < 0 || x > 49 || y < 0 || y > 49) return 1; return T1[y][x]; },
});
sandbox.Game.map.describeExits = (rn) => {
    if (rn === 'R2') return { 7: 'R1', 1: 'R0' };
    if (rn === 'R1') return { 3: 'R2' };
    return { 7: 'R1' };
};

function withMemoryRooms(fnBody) {
    const oldRooms = sandbox.Memory.rooms;
    sandbox.Memory.rooms = {};
    try { fnBody(); } finally { sandbox.Memory.rooms = oldRooms; }
}

test('outerRetreatExitTargets 不含墙格与自身位置，当前在边界格时给出跨房目标', () => withMemoryRooms(() => {
    sandbox.Game.rooms = {};
    const creep = { pos: new sandbox.RoomPosition(10, 0, 'R2') };
    const hunter = { pos: new sandbox.RoomPosition(14, 4, 'R2') };
    const targets = sandbox.StationSources.outerRetreatExitTargets(creep, hunter);
    assert.ok(Array.isArray(targets) && targets.length > 0, 'must return candidate targets');
    for (const t of targets) {
        assert.ok(!(t.roomName === 'R2' && t.x === 10 && t.y === 0), `must not contain self tile: ${t.x},${t.y}`);
        const g = sandbox.Game.map.getRoomTerrain(t.roomName);
        assert.notEqual(g.get(t.x, t.y), 1, `target ${t.roomName}(${t.x},${t.y}) must not be a wall`);
    }
    assert.ok(targets.some(t => t.roomName === 'R0' || t.roomName === 'R1'),
        'standing on north border must offer direct across-border target');
}));

test('outerRetreatMove 在非主房边界格上不会反复 moveTo 自身原地不动', () => withMemoryRooms(() => {
    const roomObj = {
        name: 'R2',
        find(type) { return type === sandbox.FIND_HOSTILE_CREEPS ? [hunterCreep] : []; },
        getHostileCreeps() { return [hunterCreep]; },
        lookForAt() { return []; },
    };
    const moveCalls = [];
    const hunterCreep = {
        id: 'h1', name: 'inv', owner: { username: 'Invader' }, my: false,
        pos: new sandbox.RoomPosition(14, 5, 'R2'),
        getActiveBodyparts: (p) => (p === 'attack' || p === 'ranged_attack' ? 1 : 0),
        body: [{ type: 'attack', hits: 100 }],
    };
    const task = { taskName: 'outerDefense', id: 'src1', roomName: 'R2' };
    const creep = {
        name: 'c1', pos: new sandbox.RoomPosition(10, 0, 'R2'), room: roomObj, hits: 3000, hitsMax: 3000,
        fatigue: 0, memory: { role: 'outerHarvestDefenser', roomName: 'R1', tasks: [task] },
        getActiveBodyparts: (p) => (p === 'heal' ? 2 : p === 'ranged_attack' ? 13 : 15),
        store: {}, headTask() { return task; }, popTask() { this.memory.tasks.pop(); return this; },
        addTask(t) { this.memory.tasks.push(t); return this; },
        heal() { return 0; }, drop() { return 0; },
        move(dir) { this.moves = (this.moves || 0) + 1; return 0; },
        moveTo(target) {
            const p = target.pos || target;
            moveCalls.push([p.x, p.y, p.roomName]);
            if (p.x === this.pos.x && p.y === this.pos.y && p.roomName === this.pos.roomName) return 0;
            this.movedOnce = true;
            return 0;
        },
        posGetRange: 5,
    };
    creep.pos.getRangeTo = sandbox.RoomPosition.prototype.getRangeTo;
    creep.pos.roomObj = roomObj;
    sandbox.Game.rooms = { R2: roomObj };
    sandbox.StationSources.outerRetreatMove(creep, false);
    assert.ok(!moveCalls.some(([x, y, r]) => x === 10 && y === 0 && r === 'R2'),
        `outerRetreatMove must not moveTo self position: ${JSON.stringify(moveCalls)}`);
    assert.ok(creep.movedOnce || (creep.moves || 0) > 0, 'outerRetreatMove must issue a real move step');
}));

test('已接战 kiter 机动窗口（36 tick 未命中）不会被误判 stalled 满血撤退', () => {
    const oldTime = sandbox.Game.time;
    const roomName = 'T1';
    const room = {
        name: roomName,
        find(t) { return t === sandbox.FIND_HOSTILE_CREEPS ? [enemy] : []; },
        getHostileCreeps() { return [enemy]; },
        hashCode() { return 1; },
    };
    const enemy = {
        id: 'e_stall_1', name: 'inv_s', ticksToLive: 1500, hits: 1000, hitsMax: 1000, owner: { username: 'Invader' }, my: false,
        pos: { x: 25, y: 25, roomName },
        body: Array.from({ length: 10 }, () => ({ type: 'move', hits: 100 })),
    };
    enemy.body = [
        { type: 'tough', hits: 100 }, { type: 'tough', hits: 100 },
        { type: 'ranged_attack', hits: 100 }, { type: 'move', hits: 100 },
        { type: 'move', hits: 100 }, { type: 'move', hits: 100 },
        { type: 'move', hits: 100 }, { type: 'move', hits: 100 },
    ];
    const raBody = [...Array.from({ length: 4 }, () => 'ranged_attack'), ...Array.from({ length: 6 }, () => 'move'), 'heal'];
    let inRange = true;
    const kiter = {
        id: 'k_stall', name: 'k_stall', hits: 1200, hitsMax: 1200, spawning: false, fatigue: 0,
        room, pos: new sandbox.RoomPosition(22, 25, roomName),
        body: raBody.map(t => ({ type: t, hits: 100 })), memory: { role: 'outerHarvestDefenser', tasks: [] },
        getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; },
        heal() { return 0; }, attack() { return -7; },
        rangedAttack(target) { return inRange ? 0 : -7; },
        move() { return 0; }, moveTo() { return 0; }, popTask() { return this; }, addTask() { return this; },
    };
    kiter.pos.getRangeTo = sandbox.RoomPosition.prototype.getRangeTo;
    sandbox.Game.rooms = { [roomName]: room };
    sandbox.Memory.rooms = { [roomName]: { outerInvaderIntel: { at: 1000, units: [{ id: enemy.id, hp: 1000, attack: 0, ranged: 10, heal: 0, a: 0, r: 1, h: 0, m: 5, boosts: [], boostProvenance: [], until: 999999 }], signature: 's', mixed: false, unknown: false }, outerInvaderOperation: {
        id: 'op_stall', roster: [enemy.id], until: 999999, names: [kiter.name], attempt: 1, home: roomName,
        choice: { signature: 's', plan: { key: 'test-ranged', kind: 'ranged', bodies: [raBody], rounds: 16, allowContact: true }, travel: 20, rated: [{ id: enemy.id, hp: 1000, attack: 0, ranged: 10, heal: 0, boosts: [] }] },
    } } };
    kiter.memory.tasks.push({ taskName: 'outerDefense', roomName, outerInvaderOrder: { id: 'op_stall', size: 1 } });
    sandbox.Game.creeps = { [kiter.name]: kiter };
    const op = sandbox.Memory.rooms[roomName].outerInvaderOperation;
    // 先发一枪建立 engaged / lastProgress
    sandbox.Game.time = 20000;
    sandbox.OuterInvaderDefense.run(kiter, kiter.memory.tasks[0]);
    assert.equal(op.engaged, 20000, 'kiter engaged and landed first shot');
    // 35 tick 机动不出射程（不命中）
    inRange = false;
    for (let t = 1; t <= 35; t++) {
        sandbox.Game.time = 20000 + t;
        sandbox.OuterInvaderDefense.run(kiter, kiter.memory.tasks[0]);
    }
    assert.equal(op.result, undefined, `36 ticks of maneuvering must not cause false retreated at full HP (got ${op.result})`);
    // 真正长期停滞仍应撤退（推进到 80 tick 无接触）
    for (let t = 36; t <= 90; t++) {
        sandbox.Game.time = 20000 + t;
        sandbox.OuterInvaderDefense.run(kiter, kiter.memory.tasks[0]);
        if (op.result) break;
    }
    assert.equal(op.result, 'retreated', 'prolonged real stall still retreats');
    sandbox.Game.time = oldTime;
});

test('和平期塔治疗按缺口限量，优先高治疗量塔', () => {
    const oldTime = sandbox.Game.time;
    sandbox.Game.time = 30000;
    const injured = { id: 'c_hurt', name: 'c_hurt', pos: { x: 20, y: 20 }, hits: 3000, hitsMax: 3150 };
    const mkTower = (id, d, healPower) => {
        const t = {
            id, structureType: 'tower', _used: false,
            pos: { x: 20 + d, y: 20, getRangeTo() { return d; } },
            store: { energy: 5000 }, heals: 0,
            heal(target) { this.heals++; return 0; }, repair() { return 0; }, attack() { return 0; },
        };
        return t;
    };
    // 距离 3 的塔治疗 400 可单独覆盖 150 缺口，其余远塔不应开火
    const towers = [mkTower('t_near', 3, 400), mkTower('t_far1', 30, 100), mkTower('t_far2', 35, 100)];
    const arrWithMinBy = (items) => {
        const a = items.slice();
        a.minBy = (fn) => a.slice().sort((x, y) => fn(x) - fn(y))[0];
        return a;
    };
    const room = {
        name: 'TH1', memory: {}, controller: { my: true, safeMode: 0 },
        tower: towers,
        getHostileCreeps() { return []; },
        hashCode() { return 1; },
        getStructures() { return []; },
        find(type, opts) {
            if (type === sandbox.FIND_MY_CREEPS || type === 101) {
                const items = [injured];
                return arrWithMinBy(opts && opts.filter ? items.filter(opts.filter) : items);
            }
            return arrWithMinBy([]);
        },
    };
    sandbox.Game.rooms = { TH1: room };
    sandbox.FIND_MY_POWER_CREEPS = 201;
    sandbox.FIND_MY_CREEPS = 101;
    if (sandbox.StationDefense) sandbox.StationDefense.checkSafeMode = () => {};
    sandbox.StationTower.lastUpdateMap.TH1 = 0;
    sandbox.StationTower.lastHostileTimeMap.TH1 = sandbox.Game.time;
    sandbox.Game._injuredRoomTick = { TH1: sandbox.Game.time };
    sandbox.StationTower.exec(room);
    const totalHeals = towers.reduce((s, t) => s + t.heals, 0);
    assert.equal(totalHeals, 1, `only one close tower needed for 150 HP gap, got ${totalHeals} towers firing`);
    assert.equal(towers[0].heals, 1, 'closest strongest-heal tower picked');
    sandbox.Game.time = oldTime;
});

test('传入 preferRoom 时优先回主房方向的最近出口，不被远处非主房出口吸引绕路', () => {
    const creep = { pos: new sandbox.RoomPosition(20, 26, 'R2') };
    const hunter = { pos: new sandbox.RoomPosition(30, 18, 'R2') };
    // R2 exits: 3 (east, x=49) -> 'R1' (home), 5 (south, y=49) -> 'R2S'
    const oldExits = sandbox.Game.map.describeExits;
    sandbox.Game.map.describeExits = (rn) => rn === 'R2' ? { 3: 'R1', 5: 'R2S' } : {};
    try {
        const targets = sandbox.StationSources.outerRetreatExitTargets(creep, hunter, 'R1');
        assert.ok(Array.isArray(targets) && targets.length > 0);
        assert.equal(targets[0].roomName, 'R2');
        assert.equal(targets[0].x, 49, `first target should be on home east border x=49, got ${targets[0].x},${targets[0].y}`);
        assert.ok(Math.abs(targets[0].y - creep.pos.y) <= 4, `home exit should be near creep y=26, got y=${targets[0].y}`);
    } finally {
        sandbox.Game.map.describeExits = oldExits;
    }
});

test('T3RA 专项：2 只 T3 XKHO2 高火力小队放行，2 只未强化低火力仍拒绝（视野内与无视野一致）', () => {
    const oldGameTime = sandbox.Game.time;
    const oldRooms = sandbox.Memory.rooms;
    const oldCreeps = sandbox.Game.creeps;
    const oldBoostAble = sandbox.StationLab.boostAble;
    sandbox.Game.time = 100000;
    sandbox.Game.creeps = {};
    sandbox.StationLab.boostAble = () => true;
    try {
        const t3Ranger = (id) => ({
            id, owner: { username: 'Invader' }, hits: 1000, ticksToLive: 1200,
            body: [
                { type: 'tough', hits: 100, boost: 'XGHO2' }, { type: 'tough', hits: 100, boost: 'XGHO2' },
                { type: 'ranged_attack', hits: 100, boost: 'XKHO2' }, { type: 'ranged_attack', hits: 100, boost: 'XKHO2' }, { type: 'ranged_attack', hits: 100, boost: 'XKHO2' },
                ...Array.from({ length: 5 }, () => ({ type: 'move', hits: 100 })),
            ],
            getActiveBodyparts(type) { return this.body.filter(p => p.type === type && p.hits > 0).length; },
        });
        const t1Ranger = (id) => ({
            id, owner: { username: 'Invader' }, hits: 1000, ticksToLive: 1200,
            body: [
                { type: 'tough', hits: 100 }, { type: 'tough', hits: 100 },
                { type: 'ranged_attack', hits: 100 }, { type: 'ranged_attack', hits: 100 }, { type: 'ranged_attack', hits: 100 },
                ...Array.from({ length: 5 }, () => ({ type: 'move', hits: 100 })),
            ],
            getActiveBodyparts(type) { return this.body.filter(p => p.type === type && p.hits > 0).length; },
        });
        const spawnRoom = { name: 'E58S26', energyCapacityAvailable: 12900, getEnergyCapacityAvailable() { return 12900; } };
        const data = { id: 's1', roomName: 'E56S26', pathTime: 100, keeperTravelTime: 100 };
        const makeHarRoom = (invs) => ({
            name: 'E56S26', getHostileCreeps: () => invs,
            getHostileStructures: () => [],
            find(type) {
                if (type === sandbox.FIND_HOSTILE_CREEPS) return invs;
                if (type === sandbox.FIND_STRUCTURES || type === sandbox.FIND_HOSTILE_STRUCTURES) return [{ structureType: 'keeperLair' }];
                return [];
            },
        });

        sandbox.Memory.rooms = { E56S26: { outerLairCount: 4, stationSources: { s1: data } } };
        const t3Plan = sandbox.StationSources.keeperInvaderSquadPlan(makeHarRoom([t3Ranger('t1'), t3Ranger('t2')]), spawnRoom, data, 'E56S26');
        assert.ok(t3Plan, '2 T3 XKHO2 invaders (240 ranged/t combined) must trigger T3RA squad plan');
        assert.equal(t3Plan.boostRes.XKHO2, 480);
        assert.equal(t3Plan.boostRes.XGHO2, 150);
        assert.equal(t3Plan.body.length, 50);
        assert.equal(t3Plan.body[0], 'tough');
        assert.equal(t3Plan.body[5], 'heal');
        assert.equal(t3Plan.body[9], 'ranged_attack');
        assert.equal(t3Plan.body[25], 'move');

        sandbox.Memory.rooms = { E56S26: { outerLairCount: 4, stationSources: { s1: data } } };
        const t1Plan = sandbox.StationSources.keeperInvaderSquadPlan(makeHarRoom([t1Ranger('u1'), t1Ranger('u2')]), spawnRoom, data, 'E56S26');
        assert.equal(t1Plan, null, '2 unboosted 3RA invaders (60 ranged/t combined) must still reject T3RA squad');

        sandbox.Memory.rooms = {
            E56S26: {
                outerLairCount: 4, stationSources: { s1: data },
                outerInvaderIntel: { unknown: false, units: [
                    { id: 't1', attack: 0, ranged: 120, heal: 0, until: sandbox.Game.time + 1200 },
                    { id: 't2', attack: 0, ranged: 120, heal: 0, until: sandbox.Game.time + 1200 },
                ] },
            },
        };
        const blindPlan = sandbox.StationSources.keeperInvaderSquadPlan(null, spawnRoom, data, 'E56S26');
        assert.ok(blindPlan, 'no-vision branch must also pass 2 T3 XKHO2 intel units with ranged=120 each');
    } finally {
        sandbox.Game.time = oldGameTime;
        sandbox.Memory.rooms = oldRooms;
        sandbox.Game.creeps = oldCreeps;
        sandbox.StationLab.boostAble = oldBoostAble;
    }
});

test('repairWall keeps its stand until within repair range across a storage contour', () => {
    const ctx = sandbox;
    const pos = (x,y) => new ctx.RoomPosition(x,y,"E53S21");
    const room = {name:"E53S21",storage:{pos:pos(6,14)}};
    const wall = {id:"wall",structureType:"rampart",room,pos:pos(18,26)};
    const worker = {room, memory:{repairWallStand:{key:"wall",x:15,y:23}}};
    for (const y of [26,25,24]) {
        worker.pos = pos(11,y);
        const stand = ctx.StationDefense.repairWallApproachPos(worker,wall);
        assert.deepEqual([stand?.x,stand?.y],[15,23]);
    }
    worker.pos = pos(15,23);
    assert.equal(ctx.StationDefense.repairWallApproachPos(worker,wall),null);
});

test('T3RA 动态强化校验：缺 XGHO2 盾或缺 XKHO2 RA 提前回收，满编双强化不误回收', () => {
    const oldTime = sandbox.Game.time;
    const oldRooms = sandbox.Memory.rooms;
    const oldCreeps = sandbox.Game.creeps;
    sandbox.Game.time = 50000;
    sandbox.Memory.rooms = {};
    const roomName = 'S56';
    const enemies = [{
        id: 'inv_t3_chk', name: 'inv_t3_chk', ticksToLive: 1200, hits: 1000, hitsMax: 1000,
        owner: { username: 'Invader' }, my: false, pos: new sandbox.RoomPosition(30, 20, roomName),
        body: [...Array.from({ length: 3 }, () => ({ type: 'ranged_attack', hits: 100, boost: 'XKHO2' })),
               ...Array.from({ length: 5 }, () => ({ type: 'move', hits: 100 }))],
        getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; },
    }];
    const room = {
        name: roomName, find(t) { return t === sandbox.FIND_HOSTILE_CREEPS ? enemies : []; },
        getHostileCreeps() { return enemies; }, getHostileStructures() { return []; }, hashCode() { return 1; },
    };
    const homeRoom = { name: 'S58', spawn: [] };
    sandbox.Game.rooms = { [roomName]: room, S58: homeRoom };
    const mkK = (xkN, xgN) => {
        const body = [
            ...Array.from({ length: xgN }, () => ({ type: 'tough', hits: 100, boost: 'XGHO2' })),
            ...Array.from({ length: 5 - xgN }, () => ({ type: 'tough', hits: 100 })),
            ...Array.from({ length: 4 }, () => ({ type: 'heal', hits: 100 })),
            ...Array.from({ length: xkN }, () => ({ type: 'ranged_attack', hits: 100, boost: 'XKHO2' })),
            ...Array.from({ length: 16 - xkN }, () => ({ type: 'ranged_attack', hits: 100 })),
            ...Array.from({ length: 25 }, () => ({ type: 'move', hits: 100 })),
        ];
        const task = { taskName: 'outerDefense', roomName, id: 's1', keeperInvaderRa: true };
        return {
            name: 'k_chk_' + xkN + '_' + xgN, id: 'k_chk_' + xkN + '_' + xgN, room, pos: new sandbox.RoomPosition(20, 20, roomName),
            hits: 5000, hitsMax: 5000, ticksToLive: 1300, body, memory: { role: 'outerHarvestDefenser', roomName: 'S58', squadBoostRes: { XKHO2: 480, XGHO2: 150 }, tasks: [task] },
            getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; },
            heal() { return 0; }, rangedAttack() { return 0; }, move() { return 0; }, moveTo() { return 0; }, say() { return 0; },
            popTask() { this.memory.tasks.pop(); return this; },
            addTask(t) { this.memory.tasks.push(...(Array.isArray(t) ? t : [t])); return this; },
            execLastTask() { const t = this.memory.tasks[this.memory.tasks.length - 1]; if (t && t.taskName === 'recycleCreep') this.recycledFlag = true; return this; },
        };
    };
    try {
        const badXg = mkK(16, 4);
        sandbox.Game.creeps = { [badXg.name]: badXg };
        sandbox.StationSources.outerDefenseKeeperInvaderRa(badXg, badXg.memory.tasks[0]);
        assert.equal(badXg.recycledFlag, true, 'only 4/5 XGHO2 TOUGH must recycle before fighting');
        assert.equal(badXg.memory.directRecycle, true);

        const badRa = mkK(15, 5);
        sandbox.Game.creeps = { [badRa.name]: badRa };
        sandbox.StationSources.outerDefenseKeeperInvaderRa(badRa, badRa.memory.tasks[0]);
        assert.equal(badRa.recycledFlag, true, 'only 15/16 XKHO2 RA must recycle before fighting');

        const full = mkK(16, 5);
        sandbox.Game.creeps = { [full.name]: full };
        sandbox.StationSources.outerDefenseKeeperInvaderRa(full, full.memory.tasks[0]);
        assert.equal(full.recycledFlag, undefined, 'fully boosted 16 XKHO2 + 5 XGHO2 must NOT recycle prematurely');
        assert.equal(full.memory.keeperInvaderRaEngaged, true, 'full squad marks engaged');
    } finally {
        sandbox.Game.time = oldTime;
        sandbox.Memory.rooms = oldRooms;
        sandbox.Game.creeps = oldCreeps;
    }
});

console.log(`done: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`);
