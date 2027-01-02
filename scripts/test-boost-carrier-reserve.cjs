// Regression: while a defender waits for boost, carrierManager must borrow an empty
// carrier (even one that already has a fillHive task) instead of letting the 80t
// boost window expire while hive energy demand consumes every free carrier.
const assert = require('node:assert/strict');
const mock = require('./mock-sandbox.cjs');
const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
const HL = s.StrategyHighLevel;
assert.equal(typeof HL.reserveBoostCarrier, 'function');
const oldGen = s.StationLab.generatorOperatorBoostTask;
let calls = 0;
s.StationLab.generatorOperatorBoostTask = (room, cap) => {
    calls++;
    return cap > 0 ? [{ taskName: 'fillRes', resType: 'XKHO2', id: 'lab1' }, { taskName: 'carryRes', resType: 'XKHO2' }] : [];
};
function makeCarrier(name, used, free, tasks = []) {
    const c = {
        name, spawning: false, ticksToLive: 1200,
        memory: { role: 'carrier', tasks },
        store: { getFreeCapacity: () => free },
        storeEmpty() { return used === 0; },
        isFree() { return tasks.length === 0; },
        addTask(t) { tasks.push(...(Array.isArray(t) ? t : [t])); return c; },
    };
    return c;
}
try {
    const busyEmpty = makeCarrier('c1', 0, 1650, [{ taskName: 'fillHive' }]);
    const loaded = makeCarrier('c2', 1650, 0, []);
    const room = {
        name: 'E58S26', carryLabs: false,
        _boost_need: [{ XKHO2: 540 }], _boost_waiting: new Set(['XKHO2']),
        creeps: (role) => (role === 'carrier' ? [loaded, busyEmpty] : []),
    };
    assert.equal(HL.reserveBoostCarrier(room), true, 'borrows empty busy carrier for boost');
    assert.equal(calls, 1);
    assert.equal(room.carryLabs, true, 'reserves lab logistics slot');
    assert.equal(busyEmpty.memory.tasks.length, 3, 'boost tasks stacked on top of existing task');
    assert.equal(busyEmpty.memory.tasks[0].taskName, 'fillHive', 'underlying task kept at bottom');
    assert.equal(busyEmpty.memory.tasks[2].taskName, 'carryRes');
    assert.equal(HL.reserveBoostCarrier(room), false, 'no duplicate dispatch while carryLabs active');
    const noNeed = Object.assign({}, room, { carryLabs: false, _boost_waiting: new Set() });
    assert.equal(HL.reserveBoostCarrier(noNeed), false, 'no-op without waiting boost');
} finally {
    s.StationLab.generatorOperatorBoostTask = oldGen;
}
console.log('test-boost-carrier-reserve ok');
