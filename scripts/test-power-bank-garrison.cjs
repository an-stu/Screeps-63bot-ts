// PB post-kill behavior regression:
// - PB destroyed => ruin lives only 10 ticks; combat squad must NOT suicide/recycle,
//   should garrison at Chebyshev range 3 from PB center until natural death.
// - PBCarriers reserve distinct range-2 waiting tiles before breakup and move in to
//   withdraw ruin / pickup dropped power immediately.
const assert = require('node:assert/strict');
const mock = require('./mock-sandbox.cjs');
const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const PB = s.StrategyPowerBank;
if (!Array.prototype.head) Object.defineProperty(Array.prototype, 'head', { value() { return this[0]; }, configurable: true });
if (!Array.prototype.last) Object.defineProperty(Array.prototype, 'last', { value() { return this[this.length - 1]; }, configurable: true });

const cheb = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
s.RoomPosition.prototype.isNearTo = function (other) { const p = other && other.pos ? other.pos : other; return p && p.roomName === this.roomName && cheb(this, p) <= 1; };
s.RoomPosition.prototype.inRangeTo = function (other, range) { const p = other && other.pos ? other.pos : other; return p && p.roomName === this.roomName && cheb(this, p) <= range; };
s.RoomPosition.prototype.isCrossRoomNearTo = function (other) { const p = other && other.pos ? other.pos : other; return p && p.roomName === this.roomName && cheb(this, p) <= 1; };
s.RoomPosition.prototype.findInRange = function (type, range) {
    const room = s.Game.rooms && s.Game.rooms[this.roomName];
    const list = type === s.FIND_HOSTILE_CREEPS ? (room && room._hostiles || []) : [];
    return list.filter(h => h && h.pos && h.pos.roomName === this.roomName && cheb(this, h.pos) <= range);
};
s.RoomPosition.prototype.findClosestByRange = function (type) {
    const room = s.Game.rooms && s.Game.rooms[this.roomName];
    const list = type === s.FIND_HOSTILE_CREEPS ? (room && room._hostiles || []) : [];
    return list[0] || null;
};

function makeRoom(name, opts = {}) {
    const walls = opts.walls || new Set();
    const swamp = opts.swamp || new Set();
    const structures = opts.structures || new Map();
    const occupants = opts.occupants || [];
    const roomRef = { occupants };
    const room = {
        name, my: false, memory: {},
        getTerrain: () => ({ get: (x, y) => (walls.has(x + ',' + y) ? 1 : 0) | (swamp.has(x + ',' + y) ? 2 : 0) }),
        lookForAt: (type, x, y) => {
            const key = x + ',' + y;
            if (type === s.LOOK_STRUCTURES) return structures.get(key) || [];
            if (type === s.LOOK_CREEPS) return roomRef.occupants.filter(o => o && o.pos && o.pos.roomName === name && o.pos.x === x && o.pos.y === y);
            return [];
        },
        find: (type) => {
            if (type === s.FIND_HOSTILE_CREEPS) return opts.hostiles || [];
            if (type === s.FIND_RUINS) return opts.ruins || [];
            if (type === s.FIND_DROPPED_RESOURCES) return opts.drops || [];
            return [];
        },
    };
    room._occupants = roomRef.occupants;
    room._hostiles = opts.hostiles || [];
    if (s.Game.rooms) s.Game.rooms[name] = room;
    return room;
}

function makeCreep(name, x, y, room, task, opts = {}) {
    const pos = new s.RoomPosition(x, y, room.name);
    pos.findInRange = (type, range) => {
        if (type !== s.FIND_HOSTILE_CREEPS) return [];
        return (room._hostiles || []).filter(h => h.pos && Math.max(Math.abs(h.pos.x - x), Math.abs(h.pos.y - y)) <= range);
    };
    pos.findClosestByRange = (type) => {
        if (type !== s.FIND_HOSTILE_CREEPS) return null;
        return (room._hostiles || [])[0] || null;
    };
    pos.isCrossRoomNearTo = (other) => {
        const p = other && other.pos ? other.pos : other;
        return p && p.roomName === pos.roomName && Math.max(Math.abs(p.x - x), Math.abs(p.y - y)) <= 1;
    };
    const c = {
        id: name + '_id', name, my: true, room, pos,
        hits: opts.hits ?? 1000, hitsMax: opts.hitsMax ?? 1000,
        ticksToLive: opts.ttl ?? 1000, fatigue: 0, body: [],
        memory: opts.memory || { role: 'PBer', roomName: room.name, tasks: [task] },
        _moves: [], _moveOpts: [], _goTo: [], _suicides: 0, _recycles: 0, _heals: [], _rangedHeals: [], _withdraws: [], _pickups: [], _attacks: [],
        storeUsed() { return opts.storeUsed ?? 0; },
        getActiveBodyparts() { return 0; },
        getPartCnt() { return 0; },
        headTask() { return this.memory.tasks[this.memory.tasks.length - 1]; },
        lastTask() { return this.headTask(); },
        popTask() { this._recycles++; this.memory.tasks.pop(); return this; },
        addTask(t) { this.memory.tasks.push(...(Array.isArray(t) ? t : [t])); return this; },
        execLastTask() { return this; },
        goTo(p) { this._goTo.push(p); return this; },
        moveTo(p, o) { this._moves.push(p); this._moveOpts.push(o); return s.OK; },
        suicide() { this._suicides++; return s.OK; },
        attack(t) { this._attacks.push(t); return s.OK; },
        heal(t) { this._heals.push(t); return s.OK; },
        rangedHeal(t) { this._rangedHeals.push(t); return s.OK; },
        rangedAttack(t) { this._attacks.push(t); return s.OK; },
        rangedMassAttack() { return s.OK; },
        withdraw(t, r) { this._withdraws.push([t, r]); return s.OK; },
        pickup(t) { this._pickups.push(t); return s.OK; },
        say() { return s.OK; },
        mainRoom() { return opts.homeRoom || room; },
        isNearTo(t) { const p = t && t.pos ? t.pos : t; return Math.max(Math.abs(p.x - this.pos.x), Math.abs(p.y - this.pos.y)) <= 1; },
        inRangeTo(t, r) { const p = t && t.pos ? t.pos : t; return Math.max(Math.abs(p.x - this.pos.x), Math.abs(p.y - this.pos.y)) <= r; },
    };
    c.AttackerPB = s.Creep.prototype.AttackerPB;
    c.HealerPB = s.Creep.prototype.HealerPB;
    c.carrierPB = s.Creep.prototype.carrierPB;
    return c;
}

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('PASS', name); }
    catch (e) { failed++; console.error('FAIL', name, '\n ', e && e.stack ? e.stack : e); }
}

// Shared task/flag helpers
const makeTask = (roomName, x, y, flagName = 'pb_test') => ({ taskName: 'AttackerPB', flagName, id: 'pb1', roomName, x, y, index: 0 });

test('PB destroyed: attacker does not suicide/recycle, garrisons at range 3 and holds', () => {
    const oldFlags = s.Game.flags, oldGet = s.Game.getObjectById, oldTime = s.Game.time;
    const room = makeRoom('PBR1');
    const task = makeTask('PBR1', 25, 25);
    const c = makeCreep('atk1', 25, 24, room, task);
    c.memory.tasks = [task];
    s.Game.flags = {};
    s.Game.getObjectById = () => null;
    s.Game.time = 100;
    try {
        c.AttackerPB();
        assert.equal(c._suicides, 0, 'attacker must not suicide after PB destroyed');
        assert.equal(c._recycles, 0, 'attacker must not recycle after PB destroyed');
        assert.ok(c._moves.length >= 1, 'attacker moves onto a range-3 garrison tile');
        const tile = c._moves[c._moves.length - 1];
        assert.equal(Math.max(Math.abs(tile.x - 25), Math.abs(tile.y - 25)), 3, 'garrison tile is Chebyshev range 3 from PB');
        // arrive and hold
        c.pos = new s.RoomPosition(tile.x, tile.y, 'PBR1');
        c.memory.dontPullMe = true;
        c._moves.length = 0;
        c.AttackerPB();
        assert.equal(c._moves.length, 0, 'already on range-3 tile holds position');
        assert.equal(c.memory.dontPullMe, false, 'garrison stays pushable so hauling has priority after PB kill');
        assert.equal(c._suicides, 0);
        assert.equal(c._recycles, 0);
    } finally { s.Game.flags = oldFlags; s.Game.getObjectById = oldGet; s.Game.time = oldTime; }
});

test('PB destroyed: healer does not recycle/suicide, heals damaged attacker and garrisons range 3 adjacent', () => {
    const oldFlags = s.Game.flags, oldGet = s.Game.getObjectById, oldTime = s.Game.time;
    const room = makeRoom('PBR2');
    const task = { ...makeTask('PBR2', 25, 25), taskName: 'HealerPB' };
    const attackerPos = new s.RoomPosition(22, 25, 'PBR2'); // range 3 from center
    const attacker = {
        id: 'atk_id', name: 'atk', room, pos: attackerPos, hits: 500, hitsMax: 1000,
        isNearTo(t) { const p = t.pos || t; return Math.max(Math.abs(p.x - this.pos.x), Math.abs(p.y - this.pos.y)) <= 1; },
        inRangeTo(t, r) { const p = t.pos || t; return Math.max(Math.abs(p.x - this.pos.x), Math.abs(p.y - this.pos.y)) <= r; },
    };
    room._occupants.push(attacker);
    const c = makeCreep('heal1', 25, 23, room, task, { memory: { role: 'PBer', roomName: 'PBR2', tasks: [task], attacker: 'atk_id' }, hits: 800, hitsMax: 1000 });
    s.Game.flags = {};
    s.Game.getObjectById = (id) => (id === 'atk_id' ? attacker : null);
    s.Game.time = 200;
    try {
        c.HealerPB();
        assert.equal(c._suicides, 0, 'healer must not suicide after PB destroyed');
        assert.equal(c._recycles, 0, 'healer must not recycle after PB destroyed');
        assert.ok(c._rangedHeals.includes(attacker) || c._heals.includes(attacker), 'healer tends damaged attacker');
        assert.ok(c._moves.length >= 1, 'healer moves to a range-3 tile near attacker');
        const tile = c._moves[c._moves.length - 1];
        assert.equal(Math.max(Math.abs(tile.x - 25), Math.abs(tile.y - 25)), 3, 'healer range 3 from PB');
        assert.equal(Math.max(Math.abs(tile.x - attacker.pos.x), Math.abs(tile.y - attacker.pos.y)), 1, 'healer prefers tile adjacent to attacker');
        c.pos = new s.RoomPosition(tile.x, tile.y, 'PBR2');
        c.memory.dontPullMe = true;
        c._moves.length = 0;
        c.HealerPB();
        assert.equal(c.memory.dontPullMe, false, 'garrison healer stays pushable for hauling priority');
    } finally { s.Game.flags = oldFlags; s.Game.getObjectById = oldGet; s.Game.time = oldTime; }
});

test('Flag gone while outside target room: attacker/healer head to PB site (no suicide/recycle)', () => {
    const oldFlags = s.Game.flags, oldGet = s.Game.getObjectById, oldTime = s.Game.time;
    const home = makeRoom('HOME1');
    const taskA = makeTask('PBT', 10, 10, 'pb_flag_gone');
    const atk = makeCreep('atk_move', 5, 5, home, taskA);
    const taskH = { ...taskA, taskName: 'HealerPB' };
    const heal = makeCreep('heal_move', 5, 6, home, taskH, { memory: { role: 'PBer', roomName: 'HOME1', tasks: [taskH] } });
    s.Game.flags = {};
    s.Game.getObjectById = () => null;
    s.Game.time = 300;
    try {
        atk.AttackerPB();
        assert.equal(atk._suicides, 0); assert.equal(atk._recycles, 0);
        assert.equal(atk._goTo.length, 1, 'attacker walks toward PB site');
        heal.HealerPB();
        assert.equal(heal._suicides, 0); assert.equal(heal._recycles, 0);
        assert.equal(heal._goTo.length, 1, 'healer walks toward PB site');
    } finally { s.Game.flags = oldFlags; s.Game.getObjectById = oldGet; s.Game.time = oldTime; }
});

test('pbCarrierWaitSlot assigns distinct walkable range-2 ring slots; carrierPB moves there and avoids blocking range 1', () => {
    const oldFlags = s.Game.flags, oldGet = s.Game.getObjectById, oldTime = s.Game.time;
    const room = makeRoom('PBR3', { walls: new Set(['27,25']) }); // block one ring-2 tile
    const carriers = [];
    for (let i = 0; i < 4; i++) {
        const task = { taskName: 'carrierPB', flagName: 'pb_c', id: 'pb1', roomName: 'PBR3', x: 25, y: 25 };
        const c = makeCreep('pc' + i, 20 + i, 20, room, task, { memory: { role: 'PBCarrier', roomName: 'PBR3', tasks: [task] } });
        c.id = 'pc' + i + '_id';
        carriers.push(c);
    }
    const flag = { name: 'pb_c', pos: { roomName: 'PBR3', x: 25, y: 25 }, memory: { x: 25, y: 25, roomName: 'PBR3', id: 'pb1', carrier: carriers.map(c => c.id), attacker: {} } };
    const pb = { id: 'pb1', pos: new s.RoomPosition(25, 25, 'PBR3'), hits: 100, hitsMax: 1000 };
    s.Game.flags = { [flag.name]: flag };
    s.Game.getObjectById = (id) => (id === 'pb1' ? pb : carriers.find(c => c.id === id) || null);
    s.Game.time = 400;
    try {
        const slots = carriers.map(c => PB.pbCarrierWaitSlot(flag, c));
        assert.ok(slots.every(Boolean), 'all carriers get a wait slot');
        for (const sl of slots) {
            assert.equal(Math.max(Math.abs(sl.x - 25), Math.abs(sl.y - 25)), 2, 'carrier wait slot is range 2 from PB');
        }
        assert.equal(new Set(slots.map(p => p.x + ',' + p.y)).size, slots.length, 'wait slots are distinct');
        assert.ok(!slots.some(p => p.x === 27 && p.y === 25), 'wall tile never chosen');
        // repeated call keeps the same slot
        const again = PB.pbCarrierWaitSlot(flag, carriers[0]);
        assert.equal(again.x, slots[0].x); assert.equal(again.y, slots[0].y);
        // carrierPB moves to its assigned wait slot while PB alive
        carriers[0].carrierPB();
        assert.equal(carriers[0]._moves.length, 1, 'carrier moves to assigned wait slot');
        assert.equal(carriers[0]._moves[0].x, slots[0].x);
        assert.equal(carriers[0]._moves[0].y, slots[0].y);
        assert.equal(carriers[0]._recycles, 0);
    } finally { s.Game.flags = oldFlags; s.Game.getObjectById = oldGet; s.Game.time = oldTime; }
});

test('PB destroyed: carrier prefers ruin withdrawal then dropped power pickup, no recycle while power remains', () => {
    const oldFlags = s.Game.flags, oldGet = s.Game.getObjectById, oldTime = s.Game.time;
    const ruin = { id: 'ruin1', type: 'ruin', pos: new s.RoomPosition(25, 25, 'PBR4'), store: { [s.RESOURCE_POWER]: 5000 } };
    const drop = { id: 'drop1', type: 'energy', pos: new s.RoomPosition(25, 25, 'PBR4'), resourceType: s.RESOURCE_POWER, amount: 5000 };
    const room = makeRoom('PBR4', { ruins: [ruin], drops: [drop] });
    const task = { taskName: 'carrierPB', flagName: 'pb_gone', id: 'pb1', roomName: 'PBR4', x: 25, y: 25 };
    const c = makeCreep('pc_ruin', 26, 25, room, task, { memory: { role: 'PBCarrier', roomName: 'PBR4', tasks: [task] } });
    s.Game.flags = {};
    s.Game.getObjectById = () => null;
    s.Game.time = 500;
    try {
        c.carrierPB();
        assert.equal(c._withdraws.length, 1, 'carrier withdraws power from ruin');
        assert.equal(c._withdraws[0][0], ruin);
        assert.equal(c._withdraws[0][1], s.RESOURCE_POWER);
        assert.equal(c._recycles, 0, 'must not recycle while ruin power exists');
        room._drops = [drop]; // switch room.find to dropped power only
        room.find = (type) => type === s.FIND_DROPPED_RESOURCES ? [drop] : type === s.FIND_RUINS ? [] : [];
        c._withdraws.length = 0;
        c.carrierPB();
        assert.equal(c._pickups.length, 1, 'falls back to dropped power pickup after ruin decays');
        assert.equal(c._pickups[0], drop);
        assert.equal(c._recycles, 0);
    } finally { s.Game.flags = oldFlags; s.Game.getObjectById = oldGet; s.Game.time = oldTime; }
});


test('pbCarrierWaitSlot prefers plain/road over swamp around the reservation ring', () => {
    const oldFlags = s.Game.flags, oldGet = s.Game.getObjectById, oldTime = s.Game.time;
    const swamp = new Set();
    for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== 2) continue;
        const key = (25 + dx) + ',' + (25 + dy);
        if (key !== '23,25') swamp.add(key);
    }
    const room = makeRoom('PBR5', { swamp });
    const task = { taskName: 'carrierPB', flagName: 'pb_sw', id: 'pb1', roomName: 'PBR5', x: 25, y: 25 };
    const c = makeCreep('pc_sw', 20, 20, room, task, { memory: { role: 'PBCarrier', roomName: 'PBR5', tasks: [task] } });
    const flag = { name: 'pb_sw', pos: { roomName: 'PBR5', x: 25, y: 25 }, memory: { x: 25, y: 25, roomName: 'PBR5', id: 'pb1', carrier: [c.id], attacker: {} } };
    s.Game.flags = { [flag.name]: flag };
    s.Game.getObjectById = (id) => (id === 'pb1' ? { id: 'pb1', pos: new s.RoomPosition(25, 25, 'PBR5') } : (id === c.id ? c : null));
    s.Game.time = 410;
    try {
        const slot = PB.pbCarrierWaitSlot(flag, c);
        assert.ok(slot, 'gets a wait slot');
        assert.equal(slot.x, 23, 'picks the plain tile near the ideal angle instead of swamp');
        assert.equal(slot.y, 25);
        assert.equal(Math.max(Math.abs(slot.x - 25), Math.abs(slot.y - 25)), 2);
    } finally { s.Game.flags = oldFlags; s.Game.getObjectById = oldGet; s.Game.time = oldTime; }
});

test('pbCarrierWaitSlot avoids a narrow ring-2 choke and falls back to safe outer ring 4 slots', () => {
    const oldFlags = s.Game.flags, oldGet = s.Game.getObjectById, oldTime = s.Game.time;
    const walls = new Set();
    for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== 2) continue;
        const key = (25 + dx) + ',' + (25 + dy);
        if (key !== '25,23') walls.add(key); // only one ring-2 gap into the PB chamber
    }
    const room = makeRoom('PBR6', { walls });
    const carriers = [];
    for (let i = 0; i < 2; i++) {
        const task = { taskName: 'carrierPB', flagName: 'pb_ch', id: 'pb1', roomName: 'PBR6', x: 25, y: 25 };
        const c = makeCreep('pc_ch' + i, 20, 20, room, task, { memory: { role: 'PBCarrier', roomName: 'PBR6', tasks: [task] } });
        c.id = 'pc_ch' + i + '_id';
        carriers.push(c);
    }
    const flag = { name: 'pb_ch', pos: { roomName: 'PBR6', x: 25, y: 25 }, memory: { x: 25, y: 25, roomName: 'PBR6', id: 'pb1', carrier: carriers.map(c => c.id), attacker: {} } };
    s.Game.flags = { [flag.name]: flag };
    s.Game.getObjectById = (id) => (id === 'pb1' ? { id: 'pb1', pos: new s.RoomPosition(25, 25, 'PBR6') } : carriers.find(c => c.id === id) || null);
    s.Game.time = 420;
    try {
        const slots = carriers.map(c => PB.pbCarrierWaitSlot(flag, c));
        assert.ok(slots.every(Boolean), 'falls back to outer safe slots rather than the choke');
        for (const sl of slots) {
            assert.equal(Math.max(Math.abs(sl.x - 25), Math.abs(sl.y - 25)), 4, 'fallback wait slot is on range-4 ring');
            assert.ok(!(sl.x === 25 && sl.y === 23), 'never occupies the only ring-2 corridor tile');
        }
        assert.equal(new Set(slots.map(p => p.x + ',' + p.y)).size, 2, 'outer slots distinct');
    } finally { s.Game.flags = oldFlags; s.Game.getObjectById = oldGet; s.Game.time = oldTime; }
});

test('pbCarrierWaitSlot skips isolated pocket tiles unreachable from outside or PB ring', () => {
    const oldFlags = s.Game.flags, oldGet = s.Game.getObjectById, oldTime = s.Game.time;
    const walls = new Set(['26,24', '26,25', '26,26', '27,24', '27,26', '28,24', '28,25', '28,26']);
    const room = makeRoom('PBR7', { walls });
    const task = { taskName: 'carrierPB', flagName: 'pb_pk', id: 'pb1', roomName: 'PBR7', x: 25, y: 25 };
    const c = makeCreep('pc_pk', 20, 20, room, task, { memory: { role: 'PBCarrier', roomName: 'PBR7', tasks: [task] } });
    const flag = { name: 'pb_pk', pos: { roomName: 'PBR7', x: 25, y: 25 }, memory: { x: 25, y: 25, roomName: 'PBR7', id: 'pb1', carrier: [c.id], attacker: {} } };
    s.Game.flags = { [flag.name]: flag };
    s.Game.getObjectById = (id) => (id === 'pb1' ? { id: 'pb1', pos: new s.RoomPosition(25, 25, 'PBR7') } : (id === c.id ? c : null));
    s.Game.time = 430;
    try {
        const slot = PB.pbCarrierWaitSlot(flag, c);
        assert.ok(slot, 'gets a reachable ring-2 slot');
        assert.ok(!(slot.x === 27 && slot.y === 25), 'isolated walled pocket is never selected');
        assert.equal(Math.max(Math.abs(slot.x - 25), Math.abs(slot.y - 25)), 2);
    } finally { s.Game.flags = oldFlags; s.Game.getObjectById = oldGet; s.Game.time = oldTime; }
});

test('waiting carrier clears dontPullMe and ruin approach stops at range 1 instead of stacking on center', () => {
    const oldFlags = s.Game.flags, oldGet = s.Game.getObjectById, oldTime = s.Game.time;
    const ruins = [];
    const room = makeRoom('PBR8', { ruins });
    const task = { taskName: 'carrierPB', flagName: 'pb_rg', id: 'pb1', roomName: 'PBR8', x: 25, y: 25 };
    const c = makeCreep('pc_rg', 20, 20, room, task, { memory: { role: 'PBCarrier', roomName: 'PBR8', tasks: [task] } });
    const flag = { name: 'pb_rg', pos: { roomName: 'PBR8', x: 25, y: 25 }, memory: { x: 25, y: 25, roomName: 'PBR8', id: 'pb1', carrier: [c.id], attacker: {} } };
    const pb = { id: 'pb1', pos: new s.RoomPosition(25, 25, 'PBR8'), hits: 1000, hitsMax: 1000 };
    s.Game.flags = { [flag.name]: flag };
    s.Game.getObjectById = (id) => (id === 'pb1' ? pb : (id === c.id ? c : null));
    s.Game.time = 440;
    try {
        const slot = PB.pbCarrierWaitSlot(flag, c);
        c.pos = new s.RoomPosition(slot.x, slot.y, 'PBR8');
        c.memory.dontPullMe = true;
        c.carrierPB();
        assert.equal(c.memory.dontPullMe, false, 'carrier parked at wait slot must stay swappable for the squad');
        assert.equal(c._moves.length, 0, 'already on its wait slot holds');
        // PB destroyed -> ruin appears; carrier at range 2 should move only to range 1, then withdraw
        ruins.push({ id: 'ruin_rg', type: 'ruin', pos: new s.RoomPosition(25, 25, 'PBR8'), store: { [s.RESOURCE_POWER]: 1500 } });
        s.Game.flags = {};
        s.Game.getObjectById = () => null;
        c.carrierPB();
        assert.equal(c._moves.length, 1, 'moves toward ruin');
        assert.equal(c._moveOpts[0].range, 1, 'stops at adjacent tile, not center');
        assert.equal(c._withdraws.length, 1, 'issues withdraw once adjacent');
    } finally { s.Game.flags = oldFlags; s.Game.getObjectById = oldGet; s.Game.time = oldTime; }
});


test('PB destroyed: squad yields to hauling while ruin/drop power remains, then garrisons range 3', () => {
    const oldFlags = s.Game.flags, oldGet = s.Game.getObjectById, oldTime = s.Game.time;
    const ruins = [{ id: 'ruin_h', type: 'ruin', pos: new s.RoomPosition(25, 25, 'PBR9'), store: { [s.RESOURCE_POWER]: 800 } }];
    const room = makeRoom('PBR9', { ruins });
    const task = makeTask('PBR9', 25, 25);
    const atk = makeCreep('atk_h', 25, 26, room, task);
    atk.memory.dontPullMe = true;
    s.Game.flags = {};
    s.Game.getObjectById = () => null;
    s.Game.time = 450;
    try {
        atk.AttackerPB();
        assert.equal(atk.memory.dontPullMe, false, 'yielding squad is swappable');
        assert.equal(atk._moves.length, 0, 'holds position for carriers while power is still in ruin');
        assert.equal(atk._suicides, 0); assert.equal(atk._recycles, 0);
        ruins[0].store[s.RESOURCE_POWER] = 0;
        atk.AttackerPB();
        assert.ok(atk._moves.length >= 1, 'moves to range-3 garrison after power collected');
        const tile = atk._moves[atk._moves.length - 1];
        assert.equal(Math.max(Math.abs(tile.x - 25), Math.abs(tile.y - 25)), 3);
    } finally { s.Game.flags = oldFlags; s.Game.getObjectById = oldGet; s.Game.time = oldTime; }
});


test('PB gone: attacker does not stall waiting for healer at distance 2, moves to range-3 post', () => {
    const oldFlags = s.Game.flags, oldGet = s.Game.getObjectById, oldTime = s.Game.time;
    const room = makeRoom('PBR10');
    const task = makeTask('PBR10', 25, 25);
    const atk = makeCreep('atk_gap', 25, 26, room, task, { memory: { role: 'PBer', roomName: 'PBR10', tasks: [task], pbHealerId: 'heal_gap_id' } });
    const healPos = new s.RoomPosition(24, 28, 'PBR10');
    const healer = { id: 'heal_gap_id', name: 'heal_gap', room, pos: healPos, hits: 5000, hitsMax: 5000 };
    s.Game.flags = {};
    s.Game.getObjectById = (id) => (id === 'heal_gap_id' ? healer : null);
    s.Game.time = 460;
    try {
        atk.AttackerPB();
        assert.equal(atk._moves.length, 1, 'attacker proceeds to its own range-3 garrison tile');
        const tile = atk._moves[0];
        assert.equal(Math.max(Math.abs(tile.x - 25), Math.abs(tile.y - 25)), 3);
        assert.equal(atk._suicides, 0); assert.equal(atk._recycles, 0);
    } finally { s.Game.flags = oldFlags; s.Game.getObjectById = oldGet; s.Game.time = oldTime; }
});

console.log(`test-power-bank-garrison: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
