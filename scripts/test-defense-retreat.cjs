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

test('E56S25 型 3 单位波：优先 vlab 验证的紧凑混搭配置，TTL 门槛用 pathTime 放宽并保留兜底', () => {
    const oldGameTime = sandbox.Game.time;
    const oldRooms = sandbox.Memory.rooms;
    const oldCreeps = sandbox.Game.creeps;
    const oldBoostAble = sandbox.StationLab.boostAble;
    sandbox.Game.time = 100000;
    sandbox.Game.creeps = {};
    try {
        const mkUnit = (id, ra, h, healBoost, ttl) => ({
            id, owner: { username: 'Invader' }, hits: 1000, hitsMax: 1000, ticksToLive: ttl,
            body: [
                ...Array.from({ length: ra }, () => ({ type: 'ranged_attack', hits: 100 })),
                ...Array.from({ length: h }, () => ({ type: 'heal', hits: 100, boost: healBoost })),
                ...Array.from({ length: 5 }, () => ({ type: 'move', hits: 100 })),
            ],
            getActiveBodyparts(type) { return this.body.filter(p => p.type === type && p.hits > 0).length; },
        });
        const units = [mkUnit('r', 3, 0, undefined, 1100), mkUnit('hx', 0, 5, 'XLHO2', 1100), mkUnit('h', 0, 5, undefined, 1100)];
        const spawnRoom = { name: 'E58S26', energyCapacityAvailable: 12900, getEnergyCapacityAvailable() { return 12900; } };
        const data = { id: 's1', roomName: 'E56S25', pathTime: 172, keeperTravelTime: 600 };
        const harRoom = {
            name: 'E56S25', getHostileCreeps: () => units, getHostileStructures: () => [],
            find(type) {
                if (type === sandbox.FIND_HOSTILE_CREEPS) return units;
                if (type === sandbox.FIND_STRUCTURES || type === sandbox.FIND_HOSTILE_STRUCTURES) return [{ structureType: 'keeperLair' }];
                return [];
            },
        };
        sandbox.Memory.rooms = { E56S25: { outerLairCount: 4, stationSources: { s1: data } } };
        sandbox.StationLab.boostAble = () => true;

        const plan = sandbox.StationSources.keeperInvaderSquadPlan(harRoom, spawnRoom, data, 'E56S25');
        assert.ok(plan, 'T3/T1 混合强化库存可用时必须能派紧凑专队（1100t 剩余寿命 > 629t 窗口）');
        assert.equal(plan.key, 'compact_mixed_t3_t1');
        assert.equal(plan.body.length, 24);
        assert.equal(plan.boostRes.LO, 60); assert.equal(plan.boostRes.XKHO2, 240); assert.equal(plan.boostRes.KO, 60);
        assert.equal(Object.keys(plan.boostRes).length, 3);
        assert.equal(plan.fightTicks, 35);

        // 仅 T2 强化可用：选零 T3 的 compact_t2_no_t3
        sandbox.StationLab.boostAble = (_room, boostRes) => !('XKHO2' in boostRes);
        const t2 = sandbox.StationSources.keeperInvaderSquadPlan(harRoom, spawnRoom, data, 'E56S25');
        assert.ok(t2 && t2.key === 'compact_t2_no_t3', '无 T3 时退到全 T2 配置');
        assert.equal(t2.boostRes.LHO2, 30); assert.equal(t2.boostRes.KHO2, 330);
        assert.equal(Object.keys(t2.boostRes).length, 2);

        // 仅 T1 强化可用：选全 T1 配置
        sandbox.StationLab.boostAble = (_room, boostRes) =>
            !('XKHO2' in boostRes) && !('KHO2' in boostRes) && !('LHO2' in boostRes);
        const t1 = sandbox.StationSources.keeperInvaderSquadPlan(harRoom, spawnRoom, data, 'E56S25');
        assert.ok(t1 && t1.key === 'compact_t1_only', '无 T3/T2 时退到全 T1 配置');
        assert.equal(t1.boostRes.LO, 60); assert.equal(t1.boostRes.KO, 570);
        assert.equal(Object.keys(t1.boostRes).length, 2);

        // 只有旧全 T3 资源可用：仍回退 50 部件 heavy_t3_full
        sandbox.StationLab.boostAble = (_room, boostRes) => !!boostRes.XGHO2;
        const heavy = sandbox.StationSources.keeperInvaderSquadPlan(harRoom, spawnRoom, data, 'E56S25');
        assert.ok(heavy && heavy.key === 'heavy_t3_full', '只有全 T3 库存时可回退旧重体型');
        assert.equal(heavy.body.length, 50);

        // 窗口边界：紧凑混搭门槛 = 24*3 + 50 + pathTime(172) + 35 + 300 = 629
        sandbox.StationLab.boostAble = () => true;
        units.forEach(u => { u.ticksToLive = 628; });
        const tooLate = sandbox.StationSources.keeperInvaderSquadPlan(harRoom, spawnRoom, data, 'E56S25');
        assert.equal(tooLate, null, '剩余 TTL 不足以覆盖 生成+强化+行军+战斗+余量 时必须拒绝');
        units.forEach(u => { u.ticksToLive = 630; });
        const justInTime = sandbox.StationSources.keeperInvaderSquadPlan(harRoom, spawnRoom, data, 'E56S25');
        assert.ok(justInTime && justInTime.key === 'compact_mixed_t3_t1', '超过门槛即可派发，不再被 keeperTravelTime=600 拖到 1430');
    } finally {
        sandbox.Game.time = oldGameTime;
        sandbox.Memory.rooms = oldRooms;
        sandbox.Game.creeps = oldCreeps;
        sandbox.StationLab.boostAble = oldBoostAble;
    }
});

test('紧凑混配强化校验：LO/XKHO2/KO 数量齐全才出发，缺任一种立即回收', () => {
    const oldTime = sandbox.Game.time;
    const oldRooms = sandbox.Memory.rooms;
    const oldCreeps = sandbox.Game.creeps;
    sandbox.Game.time = 50000;
    sandbox.Memory.rooms = {};
    const roomName = 'S56B';
    const enemies = [{
        id: 'inv_mix_chk', name: 'inv_mix_chk', ticksToLive: 1200, hits: 1000, hitsMax: 1000,
        owner: { username: 'Invader' }, my: false, pos: new sandbox.RoomPosition(30, 20, roomName),
        body: [...Array.from({ length: 3 }, () => ({ type: 'ranged_attack', hits: 100 }))],
        getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; },
    }];
    const room = {
        name: roomName, find(t) { return t === sandbox.FIND_HOSTILE_CREEPS ? enemies : []; },
        getHostileCreeps() { return enemies; }, getHostileStructures() { return []; }, hashCode() { return 1; },
    };
    sandbox.Game.rooms = { [roomName]: room, S58: { name: 'S58', spawn: [] } };
    const mk = (label, boosts) => {
        const make = (type, n, boost) => Array.from({ length: n }, () => ({ type, hits: 100, boost }));
        const body = [
            ...(boosts.LO ? make('heal', 2, 'LO') : make('heal', 2)),
            ...(boosts.XKHO2 ? make('ranged_attack', 8, 'XKHO2') : make('ranged_attack', 8)),
            ...(boosts.KO ? make('ranged_attack', 2, 'KO') : make('ranged_attack', 2)),
            ...Array.from({ length: 12 }, () => ({ type: 'move', hits: 100 })),
        ];
        const task = { taskName: 'outerDefense', roomName, id: 's1', keeperInvaderRa: true };
        return {
            name: label, id: label, room, pos: new sandbox.RoomPosition(20, 20, roomName),
            hits: 2400, hitsMax: 2400, ticksToLive: 1300, body,
            memory: { role: 'outerHarvestDefenser', roomName: 'S58', squadBoostRes: { LO: 60, XKHO2: 240, KO: 60 }, tasks: [task] },
            getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; },
            heal() { return 0; }, rangedAttack() { return 0; }, move() { return 0; }, moveTo() { return 0; }, say() { return 0; },
            popTask() { this.memory.tasks.pop(); return this; },
            addTask(t) { this.memory.tasks.push(...(Array.isArray(t) ? t : [t])); return this; },
            execLastTask() { const t = this.memory.tasks[this.memory.tasks.length - 1]; if (t && t.taskName === 'recycleCreep') this.recycled = true; return this; },
        };
    };
    try {
        for (const [missing, boosts] of [
            ['XKHO2', { LO: true, KO: true }],
            ['KO', { LO: true, XKHO2: true }],
            ['LO', { XKHO2: true, KO: true }],
        ]) {
            const c = mk('mix_bad_' + missing, boosts);
            sandbox.Game.creeps = { [c.name]: c };
            sandbox.StationSources.outerDefenseKeeperInvaderRa(c, c.memory.tasks[0]);
            assert.equal(c.recycled, true, 'missing ' + missing + ' must recycle');
        }
        const full = mk('mix_full', { LO: true, XKHO2: true, KO: true });
        sandbox.Game.creeps = { [full.name]: full };
        sandbox.StationSources.outerDefenseKeeperInvaderRa(full, full.memory.tasks[0]);
        assert.equal(full.recycled, undefined, 'complete LO+XKHO2+KO boosts must not recycle');
        assert.equal(full.memory.keeperInvaderRaEngaged, true, 'compact squad with full boosts engages');
    } finally {
        sandbox.Game.time = oldTime;
        sandbox.Memory.rooms = oldRooms;
        sandbox.Game.creeps = oldCreeps;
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

// ---------------------------------------------------------------------------
// T3RA 遇 Source Keeper 的战术回归（shard2 E56S26 shard2_78953521_5 现场：
// 该爬 keeperInvaderRa 打 Invader 时把 SK 当空气、r<=2 原地挨打，清场进 recycleCreep 后不自奶）。
// 模拟器逐行复刻官方引擎：creeps/tick.js 的 _applyDamage/_recalc-body、utils.calcBodyEffectiveness、
// keepers/pretick.js 的 SK AI（不追人、只走回绑定 source；d≤1 attack+ranged，d≤3 ranged，按
// damageByRange 阈值选 rangedAttack/rangedMassAttack）、movement 疲劳与先意图后移动结算顺序。
// ---------------------------------------------------------------------------
const officialBoosts = mockSandbox.loadOfficialConstants().BOOSTS;

function engEff(body, type, method, base) {
    let power = 0;
    for (const p of body) {
        if (!p.hits || p.type !== type) continue;
        let v = base;
        if (p.boost && officialBoosts[type]?.[p.boost]?.[method]) v *= officialBoosts[type][p.boost][method];
        power += v;
    }
    return power;
}

function engRecalcBody(o) {
    let hits = o.hits;
    for (let i = o.body.length - 1; i >= 0; i--) {
        o.body[i].hits = hits > 100 ? 100 : (hits > 0 ? hits : 0);
        hits -= 100;
    }
}

function engApplyDamage(o, damage) {
    if (!damage || damage <= 0) return;
    let damageReduce = 0, damageEffective = damage;
    if (o.body.some(p => !!p.boost)) {
        for (let i = 0; i < o.body.length; i++) {
            if (damageEffective <= 0) break;
            const bp = o.body[i];
            const ratio = (bp.boost && officialBoosts[bp.type]?.[bp.boost]?.damage) || 1;
            const effHits = bp.hits / ratio;
            const m = Math.min(effHits, damageEffective);
            damageReduce += m * (1 - ratio);
            damageEffective -= m;
        }
    }
    o.hits -= (damage - Math.round(damageReduce));
}

const cheb = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
const DIR_OFFSET = { 1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1], 5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1] };

function dirFromDelta(dx, dy) {
    const sx = Math.sign(dx), sy = Math.sign(dy);
    if (!sx && !sy) return 0;
    if (!sx) return sy < 0 ? 1 : 5;
    if (!sy) return sx > 0 ? 3 : 7;
    return sx > 0 ? (sy < 0 ? 2 : 4) : (sy < 0 ? 8 : 6);
}

function makeSkFightSim(cfg) {
    const SB = sandbox;
    const skRoomName = cfg.skRoomName || 'K56';
    const homeName = cfg.homeName || 'K58';
    // 与 Screeps Game.map.describeExits 同格式：键为方向常量数字字符串（1/3/5/7），值为目标房名
    const exitsByRoom = cfg.exitsByRoom || {
        [skRoomName]: { 7: homeName },
        [homeName]: { 3: skRoomName },
    };
    const wallsFn = cfg.wallsFn || (() => false);
    const terrainGrids = {};
    const allRoomNames = [...new Set([skRoomName, homeName, ...Object.values(exitsByRoom[skRoomName] || {}),
        ...Object.keys(exitsByRoom)])];
    for (const rn of allRoomNames) {
        terrainGrids[rn] = Array.from({ length: 50 }, (_, y) =>
            Array.from({ length: 50 }, (_, x) => (wallsFn(x, y, rn) ? 1 : 0)));
    }

    const oldTime = SB.Game.time;
    const oldRooms = SB.Game.rooms;
    const oldMemRooms = SB.Memory.rooms;
    const oldTerrain = SB.Game.map.getRoomTerrain;
    const oldGetObj = SB.Game.getObjectById;
    SB.Game.time = cfg.startTime ?? 10000;
    SB.Game.map.getRoomTerrain = rn => ({
        get(x, y) { return (terrainGrids[rn] && x >= 0 && x <= 49 && y >= 0 && y <= 49) ? terrainGrids[rn][y][x] : 1; },
    });
    SB.Memory.rooms = { [skRoomName]: { stationSources: {} } };

    const spawnPos = new SB.RoomPosition(21, 15, homeName);
    const spawnObj = {
        id: 'spawn_home_sim', structureType: SB.STRUCTURE_SPAWN, x: 21, y: 15, pos: spawnPos,
        recycleCreep(c) { c._recycledBySpawn = true; },
    };
    const roomObjs = {};
    for (const rn of allRoomNames) {
        const exits = exitsByRoom[rn] || {};
        const rObj = {
            name: rn,
            find(t) {
                if (t === SB.FIND_HOSTILE_CREEPS) return allLiveCreeps().filter(c => c.room === rObj && !c.my);
                if (t === SB.FIND_MY_CREEPS) return myCreeps().filter(c => c.room === rObj);
                return [];
            },
            getHostileCreeps() { return allLiveCreeps().filter(c => c.room === rObj && !c.my); },
            getHostileStructures() { return []; },
            lookForAt(type, x, y) {
                if (type !== SB.LOOK_CREEPS) return [];
                return [...myCreeps(), ...sks, ...invs].filter(c => !c._dead && c.room === rObj && c.pos.x === x && c.pos.y === y);
            },
            findExitTo(targetName) {
                const k = Object.keys(exits).find(key => exits[key] === targetName);
                return k !== undefined ? Number(k) : -1;
            },
            spawn: { head: () => spawnObj },
            memory: {},
        };
        roomObjs[rn] = rObj;
    }
    SB.Game.rooms = roomObjs;
    SB.Game.getObjectById = id => (id === spawnObj.id ? spawnObj : null);

    function mkBodyParts(tough, move, attack, ranged, toughBoost, raBoost) {
        const body = [];
        for (let i = 0; i < tough; i++) body.push({ type: SB.TOUGH, hits: 100, boost: toughBoost });
        for (let i = 0; i < move; i++) body.push({ type: SB.MOVE, hits: 100 });
        for (let i = 0; i < attack; i++) {
            body.push({ type: SB.ATTACK, hits: 100 });
            if (ranged > i) body.push({ type: SB.RANGED_ATTACK, hits: 100, boost: raBoost });
        }
        return body;
    }

    const raTypeList = SB.StationSources.keeperInvaderSquadBody().body;
    const raBody = raTypeList.map(t => ({
        type: t, hits: 100,
        boost: t === SB.TOUGH ? 'XGHO2' : (t === SB.RANGED_ATTACK ? 'XKHO2' : undefined),
    }));
    const raStart = cfg.raStart || { x: 25, y: 25, room: skRoomName };
    const ra = {
        id: 'ra_sim_1', name: cfg.raName || 'ra_sim_1', my: true, user: 'me', owner: { username: 'an_w' },
        hits: cfg.raHp ?? 5000, hitsMax: 5000, ticksToLive: 1300, fatigue: 0, spawning: false,
        body: raBody,
        pos: new SB.RoomPosition(raStart.x, raStart.y, raStart.room),
        room: roomObjs[raStart.room],
        memory: {
            role: 'outerHarvestDefenser', roomName: homeName, keeperInvaderRa: true, directRecycle: true,
            squadBoostRes: { XKHO2: 480, XGHO2: 150 }, boostDoneTime: 1,
            tasks: [{ taskName: 'outerDefense', roomName: skRoomName, id: 'src_sim', keeperInvaderRa: true }],
        },
        _intents: {}, _recycledBySpawn: false, _dead: false,
        _trace: { missedHeal: 0, damagedTicks: 0, selfHealTicks: 0, recycleTicks: 0, minSkHistory: [], hpMin: 5000, firstTicks: [] },
        headTask() { return this.memory.tasks[this.memory.tasks.length - 1]; },
        lastTask() { return this.headTask(); },
        popTask() { this.memory.tasks.pop(); return this; },
        addTask(t) { this.memory.tasks.push(...(Array.isArray(t) ? t : [t])); return this; },
        execLastTask() {
            const t = this.headTask();
            if (t && typeof this[t.taskName] === 'function') this[t.taskName]();
            return this;
        },
        mainRoom() { return roomObjs[homeName]; },
        getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; },
        getPartCnt(t) { return this.getActiveBodyparts(t); },
        needUnBoost() { return this.body.filter(p => p.boost && p.hits > 0).length; },
        heal(target) { this._intents.heal = target; return 0; },
        rangedAttack(target) { this._intents.rangedAttack = target; return 0; },
        move(dir) { this._intents.move = { dir }; return 0; },
        moveTo(target, opts) { this._intents.move = { to: target, range: (opts && opts.range) || 0 }; return 0; },
        goTo(obj) { this._intents.move = { to: obj, range: 0 }; return 0; },
        say() { return 0; },
        outerDefense() { SB.Creep.prototype.outerDefense.call(this); },
        recycleCreep() { SB.Creep.prototype.recycleCreep.call(this); },
    };
    engRecalcBody(ra);

    const sks = (cfg.sks || []).map((s, i) => {
        const body = [];
        for (let k = 0; k < 17; k++) body.push({ type: SB.TOUGH, hits: 100 });
        for (let k = 0; k < 13; k++) body.push({ type: SB.MOVE, hits: 100 });
        for (let k = 0; k < 10; k++) {
            body.push({ type: SB.ATTACK, hits: 100 });
            body.push({ type: SB.RANGED_ATTACK, hits: 100 });
        }
        const rn = s.room || skRoomName;
        return {
            id: `sk_${i}`, name: `Keeper_sk_${i}`, user: '3', owner: { username: 'Source Keeper' }, my: false,
            hits: 5000, hitsMax: 5000, fatigue: 0, body,
            pos: new SB.RoomPosition(s.x, s.y, rn), room: roomObjs[rn],
            sourcePos: { x: s.sx ?? s.x, y: s.sy ?? s.y },
            getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; },
        };
    });

    const invs = (cfg.invaders || []).map((v, i) => {
        const rn = v.room || skRoomName;
        const raN = v.ra ?? 2;
        const body = [];
        for (let k = 0; k < raN; k++) body.push({ type: SB.RANGED_ATTACK, hits: 100 });
        for (let k = 0; k < 4; k++) body.push({ type: SB.MOVE, hits: 100 });
        const hp = v.hp ?? 1500;
        return {
            id: `inv_${i}`, name: `Invader_inv_${i}`, user: '2', owner: { username: 'Invader' }, my: false,
            hits: hp, hitsMax: hp, ticksToLive: 1200, fatigue: 0, body,
            pos: new SB.RoomPosition(v.x, v.y, rn), room: roomObjs[rn],
            getActiveBodyparts(t) { return this.body.filter(p => p.type === t && p.hits > 0).length; },
        };
    });

    function myCreeps() { return ra._recycledBySpawn || ra._dead ? [] : [ra]; }
    function allLiveCreeps() { return [...myCreeps(), ...sks.filter(s => s.hits > 0), ...invs.filter(v => v.hits > 0)]; }

    function occupiedByOther(roomName, x, y, self) {
        for (const c of allLiveCreeps()) {
            if (c !== self && c.room.name === roomName && c.pos.x === x && c.pos.y === y) return true;
        }
        return false;
    }

    function stepOnce() {
        SB.Game.time++;
        ra._intents = {};
        const actors = [...sks.filter(s => s.hits > 0), ...invs.filter(v => v.hits > 0), ...myCreeps()];
        for (const c of actors) { c._damageToApply = 0; c._healToApply = 0; c._moveDelta = null; }

        // 1) NPC 意图（keepers/pretick.js + 简化的静态 Invader 远程还手），全部按移动前坐标
        for (const s of sks) {
            if (s.hits <= 0) continue;
            s._skMelee = null; s._skRanged = null; s._skMass = false;
            const ours = myCreeps().filter(c => c.room === s.room);
            const inMelee = ours.filter(c => cheb(s.pos, c.pos) <= 1).sort((a, b) => a.hits - b.hits);
            const inRanged = ours.filter(c => cheb(s.pos, c.pos) <= 3);
            if (inMelee.length) s._skMelee = inMelee[0];
            if (inRanged.length) {
                const rate = [10, 10, 4, 1];
                const massDamage = inRanged.reduce((sum, c) => sum + rate[cheb(s.pos, c.pos)], 0);
                if (massDamage > 13) s._skMass = true;
                else s._skRanged = inRanged.slice().sort((a, b) => a.hits - b.hits)[0];
            }
            if (cheb(s.pos, s.sourcePos) > 1 && s.fatigue === 0) {
                s._moveDelta = { dx: Math.sign(s.sourcePos.x - s.pos.x), dy: Math.sign(s.sourcePos.y - s.pos.y) };
            }
        }
        for (const v of invs) {
            if (v.hits <= 0) continue;
            v._invRanged = null;
            const ours = myCreeps().filter(c => c.room === v.room && cheb(v.pos, c.pos) <= 3).sort((a, b) => a.hits - b.hits);
            if (ours.length) v._invRanged = ours[0];
        }

        // 2) 我方 RA 跑真实任务栈与 outerDefense 入口
        const healPartsBefore = ra.getActiveBodyparts(SB.HEAL);
        if (ra.hits > 0 && !ra._recycledBySpawn) ra.execLastTask();

        // 3) 我方与 NPC 伤害/治疗意图入账（engine intents.js）
        const raShot = ra._intents.rangedAttack;
        if (raShot && !raShot._dead && raShot.hits > 0 && !raShot._recycledBySpawn && cheb(ra.pos, raShot.pos) <= 3) {
            raShot._damageToApply += engEff(ra.body, SB.RANGED_ATTACK, 'rangedAttack', 10);
        }
        const raHeal = ra._intents.heal;
        const selfHealed = raHeal === ra && !!raHeal;
        if (raHeal && raHeal.hits > 0 && !raHeal._recycledBySpawn && cheb(ra.pos, raHeal.pos) <= 1) {
            raHeal._healToApply += engEff(ra.body, SB.HEAL, 'heal', 12);
        }

        for (const s of sks) {
            if (s.hits <= 0) continue;
            if (s._skMelee && s._skMelee.hits > 0 && cheb(s.pos, s._skMelee.pos) <= 1) {
                s._skMelee._damageToApply += engEff(s.body, SB.ATTACK, 'attack', 30);
            }
            if (s._skMass) {
                const rate = { 0: 1, 1: 1, 2: 0.4, 3: 0.1 };
                const power = engEff(s.body, SB.RANGED_ATTACK, 'rangedMassAttack', 10);
                for (const c of myCreeps().filter(c => c.room === s.room && cheb(s.pos, c.pos) <= 3)) {
                    c._damageToApply += Math.round(power * rate[cheb(s.pos, c.pos)]);
                }
            } else if (s._skRanged && s._skRanged.hits > 0 && cheb(s.pos, s._skRanged.pos) <= 3) {
                s._skRanged._damageToApply += engEff(s.body, SB.RANGED_ATTACK, 'rangedAttack', 10);
            }
        }
        for (const v of invs) {
            if (v.hits <= 0 || !v._invRanged || v._invRanged.hits <= 0) continue;
            if (cheb(v.pos, v._invRanged.pos) <= 3) {
                v._invRanged._damageToApply += engEff(v.body, SB.RANGED_ATTACK, 'rangedAttack', 10);
            }
        }

        // 4) 移动（fatigue === 0 才能动；跨房边界按 exitsByRoom 切房），RA 意图若被覆盖以最后一次 move/moveTo 为准
        const movers = [];
        if (ra.hits > 0 && !ra._recycledBySpawn && ra.fatigue === 0 && ra._intents.move) {
            const m = ra._intents.move;
            let dx = 0, dy = 0;
            if (m.dir && DIR_OFFSET[m.dir]) [dx, dy] = DIR_OFFSET[m.dir];
            else if (m.to) {
                const tp = m.to.pos || m.to;
                const tr = (m.to.pos && m.to.pos.roomName) || m.to.roomName || ra.room.name;
                const range = m.range || 0;
                if (tr !== ra.room.name) {
                    const exitDir = ra.room.findExitTo(tr);
                    const off = DIR_OFFSET[exitDir];
                    if (off) [dx, dy] = off;
                } else if (cheb(ra.pos, tp) > range) {
                    dx = Math.sign(tp.x - ra.pos.x);
                    dy = Math.sign(tp.y - ra.pos.y);
                }
            }
            if (dx || dy) movers.push({ c: ra, dx, dy });
        }
        for (const s of sks) {
            if (s.hits > 0 && s.fatigue === 0 && s._moveDelta) movers.push({ c: s, ...s._moveDelta });
        }
        const claimed = new Set();
        for (const mv of movers) {
            const c = mv.c;
            let nx = c.pos.x + mv.dx, ny = c.pos.y + mv.dy;
            let newRoom = c.room;
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) {
                const dirNum = nx < 0 ? 7 : nx > 49 ? 3 : ny < 0 ? 1 : 5;
                const exits = exitsByRoom[c.room.name] || {};
                const exitKey = Object.keys(exits).find(k => Number(k) === dirNum);
                const destName = exitKey ? exits[exitKey] : null;
                if (destName && roomObjs[destName]) {
                    newRoom = roomObjs[destName];
                    nx = nx < 0 ? 49 : nx > 49 ? 0 : nx;
                    ny = ny < 0 ? 49 : ny > 49 ? 0 : ny;
                } else continue;
            }
            if (terrainGrids[newRoom.name][ny][nx] === 1) continue;
            if (occupiedByOther(newRoom.name, nx, ny, c) || claimed.has(`${newRoom.name}:${nx},${ny}`)) continue;
            claimed.add(`${newRoom.name}:${nx},${ny}`);
            const weight = c.body.filter(p => p.type !== SB.MOVE && p.type !== SB.CARRY && p.hits > 0).length;
            c.fatigue = c.fatigue + weight * 2;
            c.pos.x = nx; c.pos.y = ny; c.pos.roomName = newRoom.name;
            c.room = newRoom;
        }

        // 5) tick.js：减疲劳 → 扣血（含 TOUGH 减伤）→ 加治疗 → 重算 body → 死亡判定
        for (const c of [...sks, ...invs, ra]) {
            const moves = engEff(c.body, SB.MOVE, 'fatigue', 1);
            c.fatigue = Math.max(0, c.fatigue - 2 * moves);
            if (c._recycledBySpawn || c._dead) continue;
            engApplyDamage(c, c._damageToApply || 0);
            if (c._healToApply) c.hits += c._healToApply;
            if (c.hits > c.hitsMax) c.hits = c.hitsMax;
            engRecalcBody(c);
            if (c.hits <= 0) { c.hits = 0; c._dead = true; }
        }

        // 6) 逐 tick 遥测：只要有活性 HEAL 部件且执行了任务逻辑，本 tick 必须对自己按下 heal（先扣血后加奶）
        if (!ra._dead && !ra._recycledBySpawn) {
            const topAfter = ra.headTask()?.taskName;
            if (healPartsBefore > 0) {
                ra._trace.damagedTicks++;
                if (!selfHealed) ra._trace.missedHeal++;
            }
            if (selfHealed) ra._trace.selfHealTicks++;
            if (topAfter === 'recycleCreep') ra._trace.recycleTicks++;
            ra._trace.hpMin = Math.min(ra._trace.hpMin, ra.hits);
            const sksHere = sks.filter(s => s.hits > 0 && s.room === ra.room);
            const minSk = sksHere.length ? Math.min(...sksHere.map(s => cheb(ra.pos, s.pos))) : 99;
            ra._trace.minSkHistory.push(minSk);
            ra._trace.firstTicks.push({ t: SB.Game.time, x: ra.pos.x, y: ra.pos.y, room: ra.room.name, hp: ra.hits, minSk, top: topAfter, shotId: raShot?.id || null });
        }
    }

    return {
        ra, sks, invs, roomObjs,
        run(maxTicks, stopFn) {
            let ticks = 0;
            for (let i = 0; i < maxTicks; i++) {
                if (ra._dead || stopFn?.(ra, sks, invs)) break;
                stepOnce();
                ticks++;
            }
            return ticks;
        },
        cleanup() {
            SB.Game.time = oldTime;
            SB.Game.rooms = oldRooms;
            SB.Memory.rooms = oldMemRooms;
            SB.Game.map.getRoomTerrain = oldTerrain;
            SB.Game.getObjectById = oldGetObj;
        },
    };
}

test('T3RA 贴身遇 SK 立即拉离近战圈并自奶还手，不把 SK 当空气站桩挨打', () => {
    const sim = makeSkFightSim({
        raHp: 4900,
        raStart: { x: 25, y: 25, room: 'K56' },
        sks: [{ x: 26, y: 25 }], // 贴身 range 1
        invaders: [{ x: 38, y: 25, hp: 1500 }],
    });
    try {
        sim.run(1);
        const t0 = sim.ra._trace.firstTicks[0];
        assert.equal(t0.top, 'outerDefense', 'still on outerDefense task after dodging adjacent SK');
        assert.equal(t0.minSk > 1, true, `must step out of SK melee range 1 on first tick, got minSk=${t0.minSk}`);
        assert.equal(sim.ra._intents.heal, sim.ra, 'must press self-heal on tick 1 (heals same-tick melee hit)');
        assert.equal(sim.ra._trace.missedHeal, 0, 'zero missed self-heal ticks');
        // 继续跑 40 tick：先拉出近战圈再顺手反杀这只贴身 SK，绝不站着挨打
        sim.run(40);
        assert.equal(sim.ra._dead, false, 'RA survives');
        assert.equal(sim.ra._trace.missedHeal, 0, `no missed self-heal over fight (missed=${sim.ra._trace.missedHeal})`);
        assert.ok(sim.sks[0].hits <= 0, `adjacent Source Keeper is killed by counter-fire (sk hp=${sim.sks[0].hits})`);
        assert.ok(sim.ra.hits >= 4500, `RA keeps high HP while killing adjacent SK (hp=${sim.ra.hits}, minHp=${sim.ra._trace.hpMin})`);
        const early = sim.ra._trace.minSkHistory.slice(0, 10);
        assert.ok(early.slice(1).every(d => d >= 2), `after first escape never returns to SK melee range 1: ${early.join(',')}`);
    } finally {
        sim.cleanup();
    }
});

test('T3RA 1~2 只近身 SK 顺手点杀：不贴脸、高血量快速清掉', () => {
    for (const [label, skOffsets, maxTicks, minEndHp] of [
        ['1 SK at range 3', [[3, 0]], 40, 4600],
        ['2 SKs at range 3', [[3, 0], [0, 3]], 60, 4300],
    ]) {
        const sim = makeSkFightSim({
            raStart: { x: 25, y: 25, room: 'K56' },
            sks: skOffsets.map(([dx, dy]) => ({ x: 25 + dx, y: 25 + dy })),
            invaders: [{ x: 44, y: 44, hp: 2000, ra: 1 }],
        });
        try {
            sim.run(maxTicks, () => sim.sks.every(s => s.hits <= 0));
            assert.ok(sim.sks.every(s => s.hits <= 0), `${label}: all nearby SKs must be killed (${sim.sks.map(s => s.hits).join(',')})`);
            assert.equal(sim.ra._dead, false, `${label}: RA survives`);
            assert.ok(sim.ra.hits >= minEndHp, `${label}: RA HP stays high (got ${sim.ra.hits}, expected >=${minEndHp})`);
            assert.ok(sim.ra._trace.minSkHistory.every(d => d >= 3), `${label}: never enters SK range <=2`);
        } finally {
            sim.cleanup();
        }
    }
});

test('T3RA 多只 SK 围攻且已掉血：风筝拉开脱战、持续自奶回血不站桩', () => {
    const sim = makeSkFightSim({
        raHp: 4450, // HEAL 部件仍在血量带 4100~4500 内（活性 >0）
        raStart: { x: 25, y: 25, room: 'K56' },
        sks: [{ x: 27, y: 25 }, { x: 23, y: 25 }, { x: 25, y: 27 }],
        invaders: [{ x: 44, y: 44, hp: 2500, ra: 1 }],
    });
    try {
        sim.run(60);
        assert.equal(sim.ra._dead, false, `RA must survive 3-SK swarm (hp=${sim.ra.hits})`);
        assert.equal(sim.ra._trace.missedHeal, 0, 'must press self-heal on every tick with active HEAL parts');
        assert.ok(sim.ra._trace.selfHealTicks > 0, 'scenario is non-vacuous: RA actually self-healed');
        assert.ok(sim.ra.hits >= 3500, `RA survives 3-SK disengage without collapse (got ${sim.ra.hits})`);
        // 脱战后不再回退进 SK 射程圈（minSk ≥4 全程无乒乓），也不再掉血
        const later = sim.ra._trace.minSkHistory.slice(15);
        assert.ok(later.every(d => d >= 4), `after disengage never re-enters SK range <=3: min=${Math.min(...later)}`);
        const hpsAfter20 = sim.ra._trace.firstTicks.slice(20).map(t => t.hp);
        assert.ok(hpsAfter20.every(h => h >= hpsAfter20[0]), `HP must not keep bleeding after disengage: ${hpsAfter20.slice(0, 8).join(',')}`);
    } finally {
        sim.cleanup();
    }
});

test('T3RA 清完 Invader 后先脱离近旁 SK 再回收，且回收全程受损必自奶直至 spawn 回收', () => {
    const sim = makeSkFightSim({
        raHp: 4350,
        raStart: { x: 25, y: 25, room: 'K56' },
        sks: [{ x: 28, y: 25 }], // range 3 的 SK 守着回程方向附近
        invaders: [], // Invader 已清空 -> 触发回收判定
    });
    try {
        sim.run(1);
        const t0 = sim.ra._trace.firstTicks[0];
        assert.equal(t0.top, 'outerDefense', `must not blind-switch to recycleCreep next to SK on tick 1 (got ${t0.top})`);
        assert.equal(sim.ra._intents.heal, sim.ra, 'must heal self immediately on clear tick near SK');
        const recycledIn = sim.run(400, r => r._recycledBySpawn);
        assert.equal(sim.ra._recycledBySpawn, true, `wounded RA must reach home spawn and be recycled (ticks=${recycledIn}, pos=${sim.ra.pos.x},${sim.ra.pos.y}, room=${sim.ra.room.name})`);
        assert.equal(sim.ra._dead, false, 'RA never died');
        assert.ok(sim.ra._trace.recycleTicks > 0, 'actually passed through recycleCreep task phase (non-vacuous)');
        assert.ok(sim.ra._trace.damagedTicks > 10, 'non-vacuous: many active-HEAL ticks occurred');
        assert.equal(sim.ra._trace.missedHeal, 0, `every tick with active HEAL must self-heal (missed=${sim.ra._trace.missedHeal})`);
        assert.equal(sim.ra.memory.keeperRaRetreatAt, undefined, 'temporary retreat timer cleaned from memory');
    } finally {
        sim.cleanup();
    }
});

test('recycleCreep 原型：活性 HEAL 时持续自奶且不挡赶路，HEAL 全毁不空放', () => {
    const oldRooms = sandbox.Memory.rooms;
    try {
        sandbox.Memory.rooms = {};
        const roomName = 'R_HOME';
        const otherName = 'R_OUT';
        const pos = new sandbox.RoomPosition(10, 10, otherName);
        let healed = 0, moved = 0, healActive = 4;
        const home = { name: roomName, spawn: { head: () => ({ id: 'sp1', structureType: sandbox.STRUCTURE_SPAWN, pos: new sandbox.RoomPosition(20, 20, roomName) }) } };
        const out = { name: otherName };
        const creep = {
            hits: 3000, hitsMax: 5000, ticksToLive: 1200, memory: { directRecycle: true, tasks: [] },
            room: out, pos,
            headTask() { return { taskName: 'recycleCreep' }; },
            mainRoom() { return home; },
            getActiveBodyparts(t) { return t === sandbox.HEAL ? healActive : 0; },
            needUnBoost() { return 0; },
            heal(t) { assert.equal(t, creep); healed++; return 0; },
            goTo() { moved++; },
            moveTo() { moved++; },
            say() { return 0; },
            isNearTo() { return false; },
        };
        sandbox.Creep.prototype.recycleCreep.call(creep);
        assert.equal(healed, 1, 'recycler heals itself on cross-room leg');
        assert.equal(moved, 1, 'healing does not suppress movement');
        creep.hits = creep.hitsMax;
        healed = 0; moved = 0;
        sandbox.Creep.prototype.recycleCreep.call(creep);
        assert.equal(healed, 1, 'full-HP recycler also presses heal to cover same-tick incoming damage');
        assert.equal(moved, 1);
        creep.hits = 3500; creep.room = home; creep.pos = new sandbox.RoomPosition(12, 12, roomName);
        healed = 0; moved = 0;
        sandbox.Creep.prototype.recycleCreep.call(creep);
        assert.equal(healed, 1, 'recycler heals itself on in-home leg too');
        assert.equal(moved, 1);
        healActive = 0;
        healed = 0; moved = 0;
        sandbox.Creep.prototype.recycleCreep.call(creep);
        assert.equal(healed, 0, 'zero active HEAL parts -> no wasted heal intent');
        assert.equal(moved, 1);
    } finally {
        sandbox.Memory.rooms = oldRooms;
    }
});

test('T3RA 在途经 Keeper 房遇 SK 贴近先绕开还手；追 Invader 不走进 SK 贴身圈', () => {
    // 在途：目标房 K56 仍有 Invader，但 RA 还在途经房 K55，房内有 SK 在 range 3
    const transit = makeSkFightSim({
        raStart: { x: 25, y: 25, room: 'K55' },
        exitsByRoom: { K55: { 3: 'K56', 7: 'K58' }, K56: { 7: 'K55' }, K58: { 3: 'K55' } },
        sks: [{ x: 25, y: 22, room: 'K55' }],
        invaders: [{ x: 30, y: 30, room: 'K56', hp: 1500 }],
    });
    try {
        transit.run(3);
        const t0 = transit.ra._trace.firstTicks[0];
        assert.equal(t0.room, 'K55', 'still in transit room');
        assert.equal(t0.top, 'outerDefense', 'not retired while target room still has Invaders');
        assert.ok(t0.minSk > 3, `steps out of SK range 3 during transit dodge (minSk=${t0.minSk})`);
        assert.equal(t0.shotId, 'sk_0', 'shoots the nearby Source Keeper instead of ignoring it');
    } finally {
        transit.cleanup();
    }

    // 追击：SK 挡在 RA 与 Invader 之间的直线路径上（起初距 RA 5 格），RA 不得贴进 SK range ≤2
    const approach = makeSkFightSim({
        raStart: { x: 20, y: 25, room: 'K56' },
        sks: [{ x: 25, y: 25 }],
        invaders: [{ x: 32, y: 25, hp: 1500, ra: 1 }],
    });
    try {
        approach.run(150, r => approach.invs.every(v => v.hits <= 0) && approach.sks.every(s => s.hits <= 0));
        assert.ok(approach.sks.every(s => s.hits <= 0), `blocking SK along path is handled (sk hp=${approach.sks[0].hits})`);
        assert.ok(approach.invs.every(v => v.hits <= 0), 'Invader also cleared');
        assert.equal(approach.ra._dead, false, 'RA survives');
        assert.ok(approach.ra.hits >= 4200, `RA keeps high HP through SK+Invader fight (hp=${approach.ra.hits})`);
        assert.ok(approach.ra._trace.minSkHistory.every(d => d >= 3), `never steps into SK range <=2 (min=${Math.min(...approach.ra._trace.minSkHistory)})`);
    } finally {
        approach.cleanup();
    }
});


test('E56S25 4 单位重奶波：最小 RA 体型/强化，TTL 紧时切更快配置，无 T3 退 T1', () => {
    const oldGameTime = sandbox.Game.time;
    const oldRooms = sandbox.Memory.rooms;
    const oldCreeps = sandbox.Game.creeps;
    const oldBoostAble = sandbox.StationLab.boostAble;
    sandbox.Game.time = 100000;
    sandbox.Game.creeps = {};
    try {
        const mkUnit = (id, ra, h, healBoost, ttl) => ({
            id, owner: { username: 'Invader' }, hits: 1000, hitsMax: 1000, ticksToLive: ttl,
            body: [
                ...Array.from({ length: ra }, () => ({ type: 'ranged_attack', hits: 100 })),
                ...Array.from({ length: h }, () => ({ type: 'heal', hits: 100, boost: healBoost })),
                ...Array.from({ length: 5 }, () => ({ type: 'move', hits: 100 })),
            ],
            getActiveBodyparts(type) { return this.body.filter(p => p.type === type && p.hits > 0).length; },
        });
        const units = [
            mkUnit('r', 3, 0, undefined, 1100),
            mkUnit('h1', 0, 5, 'XLHO2', 1100),
            mkUnit('h2', 0, 5, 'XLHO2', 1100),
            mkUnit('h3', 0, 5, 'XLHO2', 1100),
        ];
        const spawnRoom = { name: 'E58S26', energyCapacityAvailable: 12900, getEnergyCapacityAvailable() { return 12900; } };
        const data = { id: 's1', roomName: 'E56S25', pathTime: 150, keeperTravelTime: 600 };
        const harRoom = {
            name: 'E56S25', getHostileCreeps: () => units, getHostileStructures: () => [],
            find(type) {
                if (type === sandbox.FIND_HOSTILE_CREEPS) return units;
                if (type === sandbox.FIND_STRUCTURES || type === sandbox.FIND_HOSTILE_STRUCTURES) return [{ structureType: 'keeperLair' }];
                return [];
            },
        };
        sandbox.Memory.rooms = { E56S25: { outerLairCount: 4, stationSources: { s1: data } } };
        sandbox.StationLab.boostAble = () => true;

        const plan = sandbox.StationSources.keeperInvaderSquadPlan(harRoom, spawnRoom, data, 'E56S25');
        assert.ok(plan, '4 单位重奶波必须能派专队');
        assert.equal(plan.key, 'compact_ra18_t3', '优先最小可胜体型 18RA+18M');
        assert.equal(plan.body.length, 36);
        assert.equal(plan.boostRes.XKHO2, 540);
        assert.equal(plan.boostRes.XGHO2, undefined, '不再需要 XGHO2 盾');
        assert.equal(plan.fightTicks, 36);

        // TTL 变紧（640t）：18RA 方案 644t 放不下，自动切清场更快的 20RA（633t）
        units.forEach(u => { u.ticksToLive = 640; });
        const fast = sandbox.StationSources.keeperInvaderSquadPlan(harRoom, spawnRoom, data, 'E56S25');
        assert.ok(fast && fast.key === 'compact_ra20_t3', 'TTL 紧时切清场 13t 的 20RA 配置');
        assert.equal(fast.body.length, 40);
        assert.equal(fast.boostRes.XKHO2, 600);
        assert.equal(fast.fightTicks, 13);

        units.forEach(u => { u.ticksToLive = 632; });
        assert.equal(sandbox.StationSources.keeperInvaderSquadPlan(harRoom, spawnRoom, data, 'E56S25'), null,
            '所有重奶配置窗口都放不下时拒绝盲派');

        // 无 XKHO2 但 KO 充足：退 T1 37RA 配置
        units.forEach(u => { u.ticksToLive = 1100; });
        sandbox.StationLab.boostAble = (_room, br) => !('XKHO2' in br) && !!br.KO;
        const t1 = sandbox.StationSources.keeperInvaderSquadPlan(harRoom, spawnRoom, data, 'E56S25');
        assert.ok(t1 && t1.key === 'compact_t1_ra37', '无 T3 时退全 T1 KO 配置');
        assert.equal(t1.boostRes.KO, 1110);
        assert.equal(t1.body.length, 50);

        // 只有 XGHO2 / 旧重装资源时不能再用 640dps 的 16RA（打不穿 720 治疗）
        sandbox.StationLab.boostAble = (_room, br) => !!br.XGHO2;
        assert.equal(sandbox.StationSources.keeperInvaderSquadPlan(harRoom, spawnRoom, data, 'E56S25'), null,
            '不允许退回打不穿重奶的旧 16RA 重装');
    } finally {
        sandbox.Game.time = oldGameTime;
        sandbox.Memory.rooms = oldRooms;
        sandbox.Game.creeps = oldCreeps;
        sandbox.StationLab.boostAble = oldBoostAble;
    }
});
console.log(`done: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`);
