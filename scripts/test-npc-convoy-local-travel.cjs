// Regression: local NPC convoy salvage hauler in home room must travel to task.room
// instead of parking at home coordinates that happen to match target-room cargo coords.
const assert = require('node:assert/strict');
const mock = require('./mock-sandbox.cjs');
const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const handler = s.Creep.prototype.npcConvoySalvageLocal;
assert.equal(typeof handler, 'function', 'npcConvoySalvageLocal handler exists');

const cargoName = 'creep6b386becd35228641eb36a3f_8';
const task = {
    taskName: 'npcConvoySalvageLocal',
    id: '6b386becd35228641eb36a3f',
    room: 'E50S20', home: 'E48S19', slot: cargoName, cargo: [cargoName],
    resource: 'XGH2O', deathTick: 2000, expires: 6000, createdTick: 1000,
};
const moves = [];
const creep = {
    name: 'shard2_test_1',
    room: { name: 'E48S19' },
    pos: new s.RoomPosition(39, 23, 'E48S19'),
    store: { getFreeCapacity: () => 1250, [s.RESOURCE_XGH2O]: 0 },
    ticksToLive: 1400,
    memory: { tasks: [task] },
    lastTask() { return this.memory.tasks[this.memory.tasks.length - 1]; },
    moveTo(p, opts) { moves.push({ p, opts }); return s.OK; },
    popTask() { this.memory.tasks.pop(); return this; },
    addTask(t) { this.memory.tasks.push(...(Array.isArray(t) ? t : [t])); return this; },
};
s.Game.time = 1500;
s.Game.rooms = {
    E48S19: { name: 'E48S19' },
    E50S20: { name: 'E50S20' },
};
s.Game.flags = {};
handler.call(creep);
assert.equal(moves.length, 1, 'hauler not yet in target room must move every tick toward task.room');
assert.equal(moves[0].p.roomName, 'E50S20', 'move target is task.room, not home room');
assert.equal(moves[0].p.x, 25);
assert.equal(moves[0].p.y, 25);
assert.equal(creep.memory.tasks.length, 1, 'task stack kept for target-room parking/looting');
assert.equal(creep.memory.tasks[0].taskName, 'npcConvoySalvageLocal');

// If target room is visible, the old code would call salvagePark(creep.room=home) and move within home;
// ensure the result never targets a home tile.
assert.ok(!moves.some(m => m.p.roomName === 'E48S19'), 'never parks via home-room coordinates');
console.log('test-npc-convoy-local-travel ok');
