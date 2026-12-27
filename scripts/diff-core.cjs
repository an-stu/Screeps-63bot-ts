#!/usr/bin/env node
/**
 * 行为差分测试：原 JS 运行时模块 vs TS 打包产物（dist/main.js），在相同真实游戏常量
 * （scripts/fixtures/screeps-constants.json，导出官服 @screeps/common/lib/constants.js 纯数据）
 * 与相同 mock 输入下，对比纯函数/体型计算/伤害治疗/反制决策/市场价格/原型工具的返回值。
 *
 * 严格判定：两侧都必须正常返回（任一侧抛错即失败）且规范化 JSON 相等（对象键排序，忽略键序）。
 * randomInt 等真随机函数改用范围性质断言。每个用例只执行一次（避免副作用影响后续用例）。
 *
 * 依赖旁边的原 JS 仓库（默认 ../Screeps-63bot，可传第一个位置参数指定路径）和已构建的 dist/main.js。
 * 用法：node scripts/diff-core.cjs [原仓库路径]
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const mockSandbox = require("./mock-sandbox.cjs");

const root = path.resolve(__dirname, "..");

function resolveJsRoot() {
    const positional = process.argv.slice(2).find(a => !a.startsWith("--"));
    if (!positional) return path.resolve(root, "..", "Screeps-63bot");
    const abs = path.resolve(positional);
    return fs.existsSync(path.join(abs, "modules")) ? abs : path.dirname(abs);
}

function hostParts(parts, boost) {
    const out = [];
    for (const [type, cnt] of parts) {
        for (let i = 0; i < cnt; i++) {
            const part = { type, hits: 100 };
            if (boost && boost[type]) part.boost = boost[type];
            out.push(part);
        }
    }
    return out;
}

/** 跨 realm 安全的规范化：对象键排序、数值精度收敛到 1e-6、剔除函数引用避免无关噪音。 */
function normHost(v, depth) {
    depth = depth || 0;
    if (v === undefined) return "__UNDEF__";
    if (v === null) return null;
    if (typeof v === "number") return Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : String(v);
    if (typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "function") return "__FUNC__";
    const tag = Object.prototype.toString.call(v);
    if (Array.isArray(v)) return v.map(x => normHost(x, depth + 1));
    if (tag === "[object Map]") {
        return { __map: Array.from(v.entries()).map(([k, val]) => [String(k), normHost(val, depth + 1)]).sort((a, b) => (a[0] < b[0] ? -1 : 1)) };
    }
    if (tag === "[object Set]") return { __set: Array.from(v).map(String).sort() };
    if (typeof v === "object") {
        if (depth > 14) return "__DEEP__";
        const o = {};
        for (const k of Object.keys(v).sort()) {
            const val = normHost(v[k], depth + 1);
            if (val !== "__FUNC__") o[k] = val;
        }
        return o;
    }
    return String(v);
}

const SETUP_CODE = `
Memory.rooms = Memory.rooms || {};
Memory.flags = Memory.flags || {};
Memory.creeps = Memory.creeps || {};
Memory.marketSettings = Memory.marketSettings || {};
if (typeof ORDER_BUY === 'undefined') globalThis.ORDER_BUY = 'buy';
if (typeof ORDER_SELL === 'undefined') globalThis.ORDER_SELL = 'sell';

function roomCoord(rn) {
    const m = String(rn).match(/^([WE])(\\d+)([NS])(\\d+)$/);
    if (!m) return [0, 0];
    const wx = Number(m[2]), wy = Number(m[4]);
    return [m[1] === 'E' ? wx : -wx - 1, m[3] === 'N' ? wy : -wy - 1];
}
// mock RoomPosition 原生距离方法（两侧同一实现）
RoomPosition.prototype.getRangeTo = function(t) {
    if (t && t.pos) t = t.pos;
    if (!t) return 99;
    if (this.roomName === t.roomName) return Math.max(Math.abs(this.x - t.x), Math.abs(this.y - t.y));
    const rc1 = roomCoord(this.roomName), rc2 = roomCoord(t.roomName);
    return Math.max(Math.abs((t.x + (rc2[0] - rc1[0]) * 50) - this.x), Math.abs((t.y + (rc2[1] - rc1[1]) * 50) - this.y));
};
RoomPosition.prototype.getDistanceTo = function(t) {
    if (t && t.pos) t = t.pos;
    if (!t || this.roomName !== t.roomName) return 999;
    return Math.hypot(this.x - t.x, this.y - t.y);
};
RoomPosition.prototype.inRangeTo = function(t, r) { return this.getRangeTo(t) <= r; };
RoomPosition.prototype.isNearTo = function(t) { return this.getRangeTo(t) <= 1; };

Game.map.getRoomTerrain = function(rn) {
    return { get: function(x, y) {
        if (x === 0 || y === 0 || x === 49 || y === 49) return (x + y) % 3 === 0 ? 2 : 1;
        return ((x * 7 + y * 13 + rn.length) % 19 === 0) ? 1 : (((x + y * 3) % 17 === 0) ? 2 : 0);
    }};
};
Game.market.getAllOrders = function(filter) {
    return Object.values(Game.market.orders || {}).filter(o => !filter || Object.keys(filter).every(k => o[k] === filter[k]));
};
Game.market.calcTransactionCost = function(amount, fromRoom, toRoom) {
    const a = String(fromRoom).charCodeAt(1) + String(fromRoom).length;
    const b = String(toRoom).charCodeAt(1) + String(toRoom).length;
    const factor = Math.min(0.35, 0.05 + Math.abs(a - b) * 0.02);
    return Math.ceil(amount * factor);
};

function mkStore(init) {
    const s = Object.assign({}, init || {});
    const calcUsed = res => {
        if (res) return s[res] || 0;
        let t = 0;
        for (const k of Object.keys(s)) if (typeof s[k] === 'number') t += s[k];
        return t;
    };
    s.getUsedCapacity = res => calcUsed(res);
    s.getFreeCapacity = res => Math.max(0, (s.capacity || 100000) - calcUsed(res));
    s.getCapacity = () => (s.capacity || 100000);
    return s;
}
function mkRoom(o) {
    o = o || {};
    const energyCap = o.energyCap !== undefined ? o.energyCap : 2300;
    const energyNow = o.energyNow !== undefined ? o.energyNow : energyCap;
    const lvl = o.level !== undefined ? o.level : 7;
    const creepsByRole = o.creepsByRole || {};
    const storage = o.storage === null ? null : { id: 'st_' + (o.name || 'W7N3'), structureType: 'storage', store: mkStore(Object.assign({ energy: o.storageEnergy !== undefined ? o.storageEnergy : 50000, capacity: 1000000 }, o.storageStore || {})) };
    const terminal = o.terminal ? { id: 'tm_' + (o.name || 'W7N3'), structureType: 'terminal', store: mkStore(Object.assign({ energy: 10000, capacity: 500000 }, o.terminalStore || {})), cooldown: 0, my: true, pos: new RoomPosition(26, 25, o.name || 'W7N3') } : undefined;
    return {
        name: o.name || 'W7N3', my: o.my !== undefined ? o.my : true,
        level: lvl,
        controller: { my: true, level: lvl, progress: 5000, progressTotal: 100000, ticksToDowngrade: o.downgradeTicks !== undefined ? o.downgradeTicks : 1000, pos: new RoomPosition(25, 25, o.name || 'W7N3') },
        energyAvailable: energyNow, energyCapacityAvailable: energyCap,
        storage, terminal,
        factory: o.factory ? { store: mkStore(Object.assign({ energy: 1000, capacity: 50000 }, o.factoryStore || {})), level: o.factoryLevel || 2, cooldown: o.factoryCooldown || 0, my: true, pos: new RoomPosition(28, 25, o.name || 'W7N3'), structureType: 'factory' } : undefined,
        labs: o.labs || [],
        extension: o.extension || [],
        towers: o.towers || [],
        getEnergyCapacityAvailable: () => energyCap,
        getEnergyAvailable: () => energyNow,
        creeps: (role) => role ? (creepsByRole[role] || []) : Object.values(creepsByRole).flat(),
        find: (type) => (o.findResults && o.findResults[type]) || [],
        getStructures: () => (o.structures || [storage, terminal].filter(Boolean)),
        memory: o.roomMem || {},
        flags: () => o.flags || [],
        getHostileCreeps: () => o.hostiles || [],
        getHostileStructures: () => o.hostileStructs || [],
    };
}
function mkCreepParts(parts, boost) {
    const out = [];
    for (const [type, cnt] of parts) {
        for (let i = 0; i < cnt; i++) {
            const p = { type, hits: 100 };
            if (boost && boost[type]) p.boost = boost[type];
            out.push(p);
        }
    }
    return out;
}
function mkCreep(o) {
    o = o || {};
    const body = o.body || mkCreepParts(o.parts || [['attack', 10], ['ranged_attack', 10], ['move', 20]], o.boost);
    const room = o.room || mkRoom({});
    const c = Object.create(Creep.prototype);
    c.id = o.id || 'creep000000000000000001';
    c.name = o.name || 'c1';
    c.body = body;
    c.hits = o.hits !== undefined ? o.hits : 4000;
    c.hitsMax = o.hitsMax || body.length * 100;
    c.ticksToLive = o.ttl !== undefined ? o.ttl : 1200;
    c.store = mkStore(Object.assign({ energy: 0, capacity: o.storeCap || 100 }, o.store || {}));
    c.pos = o.pos || new RoomPosition(20, 20, room.name);
    c.room = room;
    c.my = o.my !== undefined ? o.my : true;
    c.owner = { username: o.owner || (c.my ? 'an_w' : 'Invader') };
    c.memory = o.memory || { tasks: [], role: o.role || 'carrier' };
    c.fatigue = o.fatigue || 0;
    c.say = function() { return 0; };
    return c;
}
function mkTower(energy, x, y) {
    return { structureType: 'tower', store: mkStore({ energy, capacity: 1000 }), energy, pos: { x, y, roomName: 'W7N3' }, id: 't' + x + y };
}
`;

function buildCases() {
    const cases = [];
    // opts.tsSpec = true：TS 有意升级而与冻结 JS 不同的函数（JS 冻结规则：不回改 JS，改为只在 TS 侧
    // 运行 expr 返回 true 的自身规格断言；expr 内自包含构造场景并恢复全局桩）。
    const add = (group, expr, opts) => cases.push({ group, expr, tsSpec: !!(opts && opts.tsSpec) });

    for (const s of ["", "a", "W7N3", "strategy_outerHarvest_123", "0.78.811", "很长的中文测试字符串用于哈希校验"]) {
        add("Utils.hashCode", `Utils.hashCode(${JSON.stringify(s)})`);
    }
    for (let seed = -5; seed <= 50; seed += 5) add("Utils.rnd", `Utils.rnd(${seed})`);
    for (const b of [["work", "carry", "move"], ["tough", "attack", "move"], ["claim", "move"], Array(25).fill("carry").concat(Array(25).fill("move"))]) {
        add("Utils.getBodyEnergyNeed", `Utils.getBodyEnergyNeed(${JSON.stringify(b)})`);
    }
    for (const pts of [[{ x: 0, y: 0 }, { x: 49, y: 49 }, { x: 25, y: 13 }], [{ x: 10, y: 20, roomName: "W7N3" }, { x: 30, y: 40, roomName: "E12S5" }]]) {
        add("Utils.encodePosArray", `Utils.encodePosArray(${JSON.stringify(pts)})`);
        add("Utils.roundtripPosArray", `Utils.decodePosArray(Utils.encodePosArray(${JSON.stringify(pts)})).map(p=>[p.x,p.y,p.roomName||null])`);
    }
    for (const [lo, hi] of [[2, 3], [10, 25], [50, 50], [7, 14], [5, 6]]) {
        add("Utils.randomIntBounds", `(function(){ for(let i=0;i<100;i++){ const v=Utils.randomInt(${lo},${hi}); if(typeof v!=='number'||v<${lo}||v>${hi}) return 'bad:'+v; } return true; })()`);
    }
    for (const t of [{ taskName: "x", taskArgs: { a: 1 } }, { taskName: "y" }]) add("UtilsTask.cloneTask", `UtilsTask.cloneTask(${JSON.stringify(t)})`);
    add("UtilsTask.task", `UtilsTask.task({ name: 'obj1', pos: { roomName: 'W7N3' } }, 'fillRes', 'fillResTask')`);

    for (const cfg of [
        { work: 5, carry: 5, move: 5 }, { work: 16, move: 16 }, { carry: 25, move: 25 },
        { tough: 10, attack: 10, heal: 5, move: 25 }, { work: 20, carry: 10, move: 20 },
        { ranged_attack: 15, heal: 5, move: 20 }, { claim: 2, move: 2 }, { work: 50, move: 50 }, { move: 1 },
    ]) {
        add("ManagerCreeps.calcBodyPart", `ManagerCreeps.calcBodyPart(${JSON.stringify(cfg)})`);
        add("ManagerCreeps.getBodyEnergyNeed", `ManagerCreeps.getBodyEnergyNeed(ManagerCreeps.calcBodyPart(${JSON.stringify(cfg)}))`);
    }

    for (const d of [1, 2, 3, 5, 8, 10, 15, 20, 21, 30]) add("WarDamageCal.calTowerDamage", `WarDamageCal.calTowerDamage(${d})`);
    for (const e of [0, 5, 10, 50, 100, 500, 1000]) add("WarDamageCal.towerMultiplier", `WarDamageCal.towerMultiplier(mkTower(${e},10,10))`);
    for (const dmg of [100, 500, 1000, 5000]) {
        for (const tough of [0, 100, 500, 1000]) add("WarDamageCal.afterTough", `WarDamageCal.afterTough(${dmg}, ${tough}, 1)`);
    }
    const warBodies = [
        [["attack", 10], ["move", 10]], [["ranged_attack", 20], ["move", 20]], [["work", 20], ["move", 10]],
        [["heal", 10], ["move", 10]], [["dismantle", 10], ["move", 10]], [["tough", 10], ["ranged_attack", 15], ["heal", 5], ["move", 20]],
    ];
    for (const parts of warBodies) {
        for (const boost of [null, { attack: "UH2O", work: "UHO2" }, { ranged_attack: "KHO2", heal: "LHO2" }, { attack: "XUH2O", ranged_attack: "XKHO2", heal: "XLHO2" }, { work: "XZHO2" }]) {
            const pStr = JSON.stringify(parts), bStr = JSON.stringify(boost);
            add("WarDamageCal.power", `WarDamageCal.power(mkCreep({body: mkCreepParts(${pStr}, ${bStr})}))`);
            add("WarDamageCal.rawHealCapacity", `WarDamageCal.rawHealCapacity(mkCreep({body: mkCreepParts(${pStr}, ${bStr})}), 1)`);
        }
    }

    for (const st of ["spawn", "tower", "extension", "road", "container", "storage", "link", "lab", "terminal", "factory", "extractor", "nuker", "observer", "powerSpawn", "rampart", "constructedWall", null]) {
        add("StationWork.buildSitePriority", `StationWork.buildSitePriority(${JSON.stringify(st ? { structureType: st } : null)})`);
    }
    for (const cap of [200, 300, 550, 800, 1300, 2300, 5600, 8000, 12900]) {
        for (const dep of [true, false]) {
            const rExpr = `mkRoom({energyCap:${cap}, energyNow:${dep ? Math.min(cap, 300) : cap}, creepsByRole:${dep ? "{worker:[],carrier:[]}" : "{worker:[1],carrier:[1]}"}})`;
            add("StationWork.lowBody", `StationWork.getLowLevelWorkerBodyConfig(${rExpr})`);
            for (const bud of ["undefined", "200", "800"]) {
                add("StationWork.midBody", `StationWork.getMiddleLevelWorkerBodyConfig(${rExpr}, ${bud})`);
                add("StationWork.highBody", `StationWork.getHighLevelWorkerBodyConfig(${rExpr}, ${bud})`);
            }
        }
    }

    for (const lvl of [4, 6, 7, 8]) {
        add("StationDefense.params", `(function(){
            Memory.rooms.W7N3 = { conserveWhenIsolated: false };
            Game.flags = {};
            const r = mkRoom({level:${lvl}, roomMem: Memory.rooms.W7N3});
            return { conserving: StationDefense.conserving(r), wallHits: StationDefense.wallHitsTarget(r), workerTarget: StationDefense.workerTarget(r), maxWorker: StationDefense.maxWorkerCount(r), minUp: StationDefense.minUpgraderCount(r), maxUp: StationDefense.maxUpgraderCount(r), repairBoost: StationDefense.repairWorkerBoost(r), repairCap: StationDefense.repairWorkerCap(r), safeActive: StationDefense.safeZoneActive(r), inSafe: StationDefense.inSafeZone(r, {x:20,y:20}) };
        })()`);
        add("StationDefense.paramsFortressMem", `(function(){
            Memory.rooms.W7N3 = { safeZone: {minX:15,minY:15,maxX:35,maxY:35} };
            Memory.fortresses = Memory.fortresses || {}; Memory.fortresses.W7N3 = { safeZone: {minX:15,minY:15,maxX:35,maxY:35}, enabled: true };
            const r = mkRoom({level:${lvl}, roomMem: Memory.rooms.W7N3});
            const res = { special: StationDefense.specialConfig(r), inSafe: StationDefense.inSafeZone(r, {x:20,y:20}), inSafeOut: StationDefense.inSafeZone(r, {x:5,y:5}) };
            delete Memory.fortresses.W7N3;
            return res;
        })()`);
    }
    add("StationDefense.conservingFlag", `(function(){
        const fl = Object.create(Flag.prototype); fl.name = 'conserve_W7N3'; fl.pos = { roomName: 'W7N3', x: 10, y: 10 }; fl.memory = {};
        Game.flags.conserve_W7N3 = fl;
        const v = StationDefense.conserving(mkRoom({level:8}));
        delete Game.flags.conserve_W7N3;
        return v;
    })()`);

    for (const e of [300, 800, 2300, 5600, 8000, 12900]) {
        for (const isOut of [false, true]) {
            for (const lvl of [5, 7, 8]) {
                add("StationSources.getHarvesterBodyConfig", `StationSources.getHarvesterBodyConfig(${e}, ${isOut}, ${lvl}, ${isOut ? "{keeperSource:true}" : "{}"})`);
                add("StationSources.getHarvesterBodyConfigPower", `StationSources.getHarvesterBodyConfig(${e}, ${isOut}, ${lvl}, {keeperSource:${isOut}, lastPowerTime: Game.time - 10, lastPowerLevel: 3, energyCapacity: 6000})`);
            }
        }
        add("StationSources.getMineralHarvesterBodyConfig", `StationSources.getMineralHarvesterBodyConfig(${e})`);
        add("StationSources.getReverserBodyConfig", `StationSources.getReverserBodyConfig(${e})`);
        add("StationMineral.getHarvesterBodyConfig", `StationMineral.getHarvesterBodyConfig(${e})`);
        for (const maxPart of [6, 12, 20, 33]) {
            add("StationSources.getOuterHarCarrierBodyConfig", `StationSources.getOuterHarCarrierBodyConfig(${e}, ${maxPart}, 0)`);
            for (const carryT of [5, 10, 20, 40]) add("StationSources.outerPaverBody", `StationSources.outerPaverBody(${e}, ${carryT}, 1, false)`);
        }
        for (const carryT of [10, 25, 40]) add("StationSources.getOuterHarCarrierBodyConfig3", `StationSources.getOuterHarCarrierBodyConfig(${e}, 20, ${carryT})`);
    }
    // TS 有意升级（T3RA XGHO2 盾 + 16 RA 体型），冻结 JS 仍为旧体型，按 JS 冻结规则改 TS 自身规格断言。
    add("StationSources.keeperInvaderSquadBody", `(function(){
        const c = StationSources.keeperInvaderSquadBody();
        return !!(c && Array.isArray(c.body) && c.body.length === 50
            && c.body[0] === 'tough' && c.body[4] === 'tough'
            && c.body[5] === 'heal' && c.body[8] === 'heal'
            && c.body[9] === 'ranged_attack' && c.body[24] === 'ranged_attack'
            && c.body[25] === 'move' && c.body[49] === 'move'
            && c.boostRes && c.boostRes.XKHO2 === 480 && c.boostRes.XGHO2 === 150);
    })()`, { tsSpec: true });
    add("StationSources.keeperInvaderMeleeBody", "StationSources.outerKeeperMeleeDefenseBody()");
    add("StationSources.serializeRoadPath", `(function(){
        const paths = [
            [new RoomPosition(10,10,'W7N3'), new RoomPosition(11,10,'W7N3'), new RoomPosition(12,11,'W7N3')],
            [new RoomPosition(0,25,'W7N3'), new RoomPosition(1,25,'W7N4')]
        ];
        return paths.map(p => { try { const s = StationSources.serializeOuterRoadPath(p); return { s, ok: typeof s === 'string' }; } catch(e) { return 'E:' + e.message; } });
    })()`);

    const classBodies = [
        hostParts([["ranged_attack", 5], ["move", 5], ["heal", 3]]),
        hostParts([["attack", 5], ["move", 5]]),
        hostParts([["work", 10], ["carry", 5], ["move", 5]]),
    ];
    classBodies.forEach((body, bi) => {
        const cExpr = `mkCreep({id:'hc_${bi}', my:false, owner:'Invader', body:${JSON.stringify(body)}, pos:new RoomPosition(10,10,'W7N4')})`;
        add("StationSources.outerInvaderIsAggressive", `StationSources.outerInvaderIsAggressive(${cExpr})`);
        add("StationSources.outerHostileIsThreat", `StationSources.outerHostileIsThreat(${cExpr})`);
        add("StationSources.outerInvaderThreatCount", `(function(){ Game._outerInvaderCnt = {}; const rm = mkRoom({name:'W7N4', hostiles:[${cExpr}]}); return { threat: StationSources.outerInvaderThreatCount(rm), count: StationSources.outerInvaderCount(rm) }; })()`);
    });

    for (const cap of [300, 800, 2300, 5600, 12900]) {
        add("StationCarry.getCarrierBodyConfig", `StationCarry.getCarrierBodyConfig(mkRoom({energyCap:${cap}, energyNow:${cap}}), undefined)`);
        add("StationCarry.getCarrierBodyConfigB", `StationCarry.getCarrierBodyConfig(mkRoom({energyCap:${cap}, energyNow:${cap}}), ${cap})`);
    }
    add("StationCarry.roomMassStoreCnt", `(function(){ const r = mkRoom({terminal:true, storageEnergy: 12345, storageStore:{U: 678}, terminalStore:{U: 222}}); return [StationCarry.roomMassStoreCnt(r, 'energy'), StationCarry.roomMassStoreCnt(r, 'U'), StationCarry.isRoomMassStore(r, r.storage), StationCarry.roomMassStoreCnt(r, 'power')]; })()`);

    for (const se of [10000, 100000, 500000]) {
        for (const ce of [5000, 50000]) {
            const rExpr = `mkRoom({storageEnergy:${se}, energyNow:${ce}})`;
            add("StationMineral.energyTooLowToMine", `StationMineral.energyTooLowToMine(${rExpr})`);
            for (const rt of ["L", "U", "metal", "energy"]) {
                add("StationMineral.getMiningPolicy", `StationMineral.getMiningPolicy(${JSON.stringify(rt)})`);
                add("StationMineral.canMine", `StationMineral.canMine(${rExpr}, {resType: ${JSON.stringify(rt)}})`);
            }
        }
    }

    for (const lvl of [3, 5, 7]) {
        for (const stock of [1000, 50000, 200000]) {
            add("StationUpgrade.coverageAndStock", `(function(){
                const upg = (ttl, len, spawning) => ({ ticksToLive: ttl, spawning, body: new Array(len).fill({type:'work'}), memory: { tasks: [] } });
                const r = mkRoom({level:${lvl}, storageEnergy:${stock}, creepsByRole:{ upgrader: [upg(1200,30,false), upg(50,30,false), upg(undefined,30,true), upg(400,25,true)] } });
                return { cov: StationUpgrade.upgraderCoverageCount(r), blocked: StationUpgrade.isSpawnBlockedByEnergyStock(r) };
            })()`);
        }
    }

    add("StationLab.boostMapData", "({ labKeysLen: LAB_REACTIONS_KEYS.length, boostResKeys: Object.keys(BOOST_RES).sort().slice(0, 20) })");
    for (const have of [0, 500, 5000]) {
        add("StationLab.boostAble", `StationLab.boostAble(mkRoom({ storageEnergy: ${have * 10}, storageStore: { XUH2O: ${have}, UH2O: ${have}, energy: ${have} } }), { XUH2O: 300 })`);
    }

    const invaderSpecs = [
        { parts: [["ranged_attack", 10], ["move", 10], ["heal", 2]], boost: null },
        { parts: [["ranged_attack", 20], ["move", 20], ["heal", 5]], boost: { ranged_attack: "KO", heal: "LO" } },
        { parts: [["attack", 15], ["move", 15], ["tough", 5]], boost: null },
        { parts: [["attack", 10], ["heal", 5], ["move", 15]], boost: { attack: "UH" } },
        { parts: [["ranged_attack", 15], ["move", 15], ["heal", 5]], boost: { ranged_attack: "KHO2", heal: "LHO2" } },
        { parts: [["heal", 20], ["move", 20]], boost: { heal: "XLHO2" } },
        { parts: [["tough", 10], ["attack", 15], ["move", 15], ["heal", 5]], boost: null },
        { parts: [["ranged_attack", 25], ["move", 25], ["tough", 10], ["heal", 5]], boost: { ranged_attack: "XKHO2", heal: "XLHO2", tough: "XGHO2" } },
    ];
    const invaderGroups = [
        [0], [1], [2], [3], [4], [5], [6], [7], [0, 0], [1, 1], [2, 2], [0, 3], [1, 3], [2, 5], [4, 5], [0, 1, 2],
        [3, 3, 5], [4, 4, 1], [0, 0, 0, 0], [1, 2, 3, 5], [7, 5], [7, 7], [6, 6, 5], [1, 5, 5], [0, 2, 7],
    ];
    for (const g of invaderGroups) {
        for (const cap of [2300, 5600, 8000, 12900, 20000]) {
            // TS 有意升级：choose 优先返回 vlab 实测验证的 verifiedCounter 反击库方案（含多档强化与无强化候选），
            // 与冻结 JS 旧解析体型不同，按 JS 冻结规则改为 TS 自身规格断言（结构合法、成本不超 cap、确定性）。
            add("OuterInvaderPlan.choose", `(function(){
                const specs = ${JSON.stringify(invaderSpecs)};
                const g = ${JSON.stringify(g)};
                const units = g.map((idx, j) => mkCreep({ id: 'inv_' + idx + '_' + j, my: false, owner: 'Invader', body: mkCreepParts(specs[idx].parts, specs[idx].boost), pos: new RoomPosition(10+j, 10, 'W7N4'), ttl: 1300 - j*50 }));
                const profiles = units.map(u => OuterInvaderPlan.profile(u));
                if (profiles.some(p => !p)) return false;
                const plan = OuterInvaderPlan.choose(units, ${cap});
                if (!plan) return true;
                if (!Array.isArray(plan.bodies) || !plan.bodies.length || !plan.bodies[0].length || plan.bodies[0].length > 50) return false;
                if (OuterInvaderPlan.cost(plan.bodies[0]) > ${cap}) return false;
                if (!Number.isFinite(plan.rounds) || plan.rounds < 1) return false;
                if (plan.verifiedCounter !== true && !plan.kind) return false;
                return JSON.stringify(OuterInvaderPlan.choose(units, ${cap})) === JSON.stringify(plan);
            })()`, { tsSpec: true });
        }
        add("OuterInvaderPlan.predicates", `(function(){
            const specs = ${JSON.stringify(invaderSpecs)};
            const g = ${JSON.stringify(g)};
            const units = g.map((idx, j) => mkCreep({ id: 'u_' + j + '_' + idx, my: false, owner: 'Invader', body: mkCreepParts(specs[idx].parts, specs[idx].boost), ttl: 1200 }));
            return { light: OuterInvaderPlan.lightWave(units), general: OuterInvaderPlan.isGeneralSquad(units), pair: OuterInvaderPlan.isTestedRangerPair(units), hyb: OuterInvaderPlan.isTestedHybridPair(units), fh: OuterInvaderPlan.isTestedFighterHealerPair(units), bhy: OuterInvaderPlan.isTestedBoostedHybridRangerPair(units), melee: OuterInvaderPlan.isTestedMeleePair(units), rh: OuterInvaderPlan.isTestedRangedHybridPair(units), rnh: OuterInvaderPlan.isTestedRangedHealerPair(units), cost0: units[0] ? OuterInvaderPlan.cost(units[0].body || []) : 0 };
        })()`);
    }

    // choose 对单爬总 HP>1000 有保守过滤；补一组小 HP 输入确保大量走非空方案分支（避免“两边恒 null”空泛通过）
    const smallHpSpecs = [
        { parts: [["ranged_attack", 5], ["move", 4]], boost: null },
        { parts: [["ranged_attack", 4], ["move", 3], ["heal", 1]], boost: null },
        { parts: [["ranged_attack", 5], ["move", 3]], boost: { ranged_attack: "XKHO2" } },
        { parts: [["attack", 5], ["move", 3]], boost: null },
        { parts: [["attack", 4], ["move", 4]], boost: { attack: "XUH2O" } },
        { parts: [["heal", 5], ["move", 4]], boost: { heal: "XLHO2" } },
        { parts: [["ranged_attack", 3], ["move", 2]], boost: null },
    ];
    const smallHpGroups = [
        [0], [1], [2], [3], [4], [5], [0, 1], [1, 1], [0, 2], [3, 4], [3, 5], [0, 5],
        [6, 6, 6], [1, 1, 1], [0, 1, 2], [2, 5], [4, 5], [2, 6],
    ];
    for (const g of smallHpGroups) {
        for (const cap of [5600, 8000, 12900, 20000]) {
            // TS 有意升级（同 choose）：smallHpChoose 同样改 TS 自身规格断言并累计非空方案计数供非空自检。
            add("OuterInvaderPlan.smallHpChoose", `(function(){
                const specs = ${JSON.stringify(smallHpSpecs)};
                const g = ${JSON.stringify(g)};
                const units = g.map((idx, j) => {
                    const body = [];
                    for (const [type, cnt] of specs[idx].parts) for (let k = 0; k < cnt; k++) body.push({ type, hits: 100, boost: specs[idx].boost ? specs[idx].boost[type] : undefined });
                    return { id: 'shp_' + idx + '_' + j, ticksToLive: 1000, body };
                });
                const plan = OuterInvaderPlan.choose(units, ${cap});
                globalThis.__oicSmallNonNull = (globalThis.__oicSmallNonNull || 0) + (plan ? 1 : 0);
                if (!plan) return true;
                if (!Array.isArray(plan.bodies) || !plan.bodies.length || !plan.bodies[0].length || plan.bodies[0].length > 50) return false;
                return OuterInvaderPlan.cost(plan.bodies[0]) <= ${cap};
            })()`, { tsSpec: true });
        }
    }

    for (const m of ["getHighWayBoostRangeAttack", "getBoostWork", "getBoostCleanWork", "getBoostCleanWorkRangeAttack", "getCleanWork", "getInRoomBoostAttack", "getBoostAttack", "getBoostRangeAttack", "getBoostRangeAttackWithHeal", "getBoostHeal", "getBoostHealRA", "getBoostWallRangeAttack", "getBoostWallWork", "getR2H2ra", "getR2H2heal"]) {
        add(`teamL2.${m}`, `teamL2.${m}()`);
    }

    const marketSetup = `
        Game.market.credits = 500000;
        Game.market.getHistory = function(res) {
            const arr = [];
            for (let i = 0; i < 14; i++) {
                arr.push({ timestamp: (Game.time - i * 3600) * 1000, transactions: 100 + i * 3, avgPrice: ((String(res).length * 13 + i * 7) % 50) + 1, stdPrice: 20 });
            }
            return arr;
        };
        Game.market.orders = {
            o1: { id: 'o1', type: 'sell', resourceType: 'energy', roomName: 'W7N3', price: 40, amount: 10000, totalAmount: 10000, active: true },
            o2: { id: 'o2', type: 'buy', resourceType: 'energy', roomName: 'W7N4', price: 30, amount: 5000, totalAmount: 5000, active: true },
            o3: { id: 'o3', type: 'sell', resourceType: 'U', roomName: 'W7N3', price: 15, amount: 1000, totalAmount: 1000, active: true },
            o4: { id: 'o4', type: 'sell', resourceType: 'silicon', roomName: 'W7N3', price: 20, amount: 2000, totalAmount: 2000, active: true }
        };
    `;
    add("StrategyMarketPrice.full", `(function(){ ${marketSetup}
        return {
            sell: StrategyMarketPrice.getSellPrice(),
            autoBuy: StrategyMarketPrice.getAutoBuyDepoPrice(),
            baseHist: (() => { const h = StrategyMarketPrice.getBaseResTypeHistory(); delete h.ops; return h; })(),
            map: StrategyMarketPrice.getMarketPriceMap(),
            resE: StrategyMarketPrice.getResTypeHistory('energy'),
            resU: StrategyMarketPrice.getResTypeHistory('U'),
            highE: StrategyMarketPrice.getRecentDailyHigh('energy')
        };
    })()`);

    // TS 兜底价表 DEFAULT_PRICE 中 ops 为 1，冻结 JS 在 shard2 分支为 0；按 JS 冻结规则用 TS 自身规格断言。
    add("StrategyMarketPrice.baseHistOps", "StrategyMarketPrice.getBaseResTypeHistory().ops === 1", { tsSpec: true });

    add("StrategyResourceBalance.costs", `(function(){
        Game.rooms = {
            W7N3: mkRoom({name:'W7N3', level:8, storageEnergy: 300000, terminalStore: { energy: 80000 }}),
            W7N4: mkRoom({name:'W7N4', level:7, storageEnergy: 10000, terminalStore: { energy: 5000 }})
        };
        Memory.rooms.W7N3 = {}; Memory.rooms.W7N4 = {};
        const out = [];
        for (const [a,b] of [['W7N3','W7N4'],['W7N3','W12N9'],['W1N1','W5N5']]) {
            out.push({ a, b, cost: StrategyResourceBalance.txUnitCost(a, b) });
        }
        out.push({ worth: StrategyResourceBalance.energySendWorthIt('W7N3','W7N4', 10000) });
        out.push({ spread: StrategyResourceBalance.energyMarketSpread('W7N3', 'W7N4') });
        delete Game.rooms.W7N3; delete Game.rooms.W7N4;
        return out;
    })()`);

    add("RoomPosition.geometry", `(function(){
        const out = [];
        for (const [x,y,rn] of [[0,0,'W1N1'],[49,49,'E2S3'],[25,25,'W7N3'],[0,49,'W0N0'],[1,35,'W5N8']]) {
            const p = new RoomPosition(x, y, rn);
            out.push({ x, y, rn, border: p.isBorder(), hash: p.hashCode(), near1: p.nearPos(1).length, near3: p.nearPos(3).length, wall: p.isTerrainWall() });
        }
        const pairs = [[[1,35,'W5N8'],[48,35,'W6N8']], [[49,0,'E1N1'],[0,0,'E2N2']], [[10,10,'W1N1'],[40,20,'W1N1']], [[0,0,'W1N1'],[49,49,'W2N1']]];
        for (const [a,b] of pairs) {
            const pa = new RoomPosition(a[0],a[1],a[2]), pb = new RoomPosition(b[0],b[1],b[2]);
            out.push({ crossRange: pa.crossRoomGetRangeTo(pb), getRangeTo: pa.getRangeTo(pb) });
        }
        const d = [];
        for (const dir of [1,2,3,4,5,6,7,8]) {
            const q = new RoomPosition(49, 0, 'E1N1').getDirectPos(dir);
            d.push([q.x, q.y, q.roomName]);
        }
        return { out, d };
    })()`);

    add("RoomArray.ops", `(function(){
        const arr = new RoomArray(); arr.init(); arr.set(10, 20, 42); arr.set(0, 0, 7);
        const seen = []; arr.forNear((x,y,v)=>seen.push([x,y,v]), 10, 20, 2);
        const uf = new UnionFind(5); uf.init(); uf.union(1,2); uf.union(2,3);
        return { get: arr.get(10,20), at00: arr.get(0,0), nearCount: seen.length, sum: seen.reduce((s,x)=>s+(x[2]||0),0), uf12: uf.same(1,2), uf14: uf.same(1,4) };
    })()`);

    add("Creep.protoHelpers", `(function(){
        const c = mkCreep({ parts: [['attack', 8], ['tough', 4], ['move', 12], ['ranged_attack', 6]], boost: { attack: 'UH2O', tough: 'GO' }, store: { energy: 50, capacity: 100 } });
        return { atk: c.getPartCnt('attack'), unboostAtk: c.getUnBoostPartCnt('attack'), toughCnt: c.getPartCnt('tough'), possibleRangeDamage: c.possibleRangeDamage ? c.possibleRangeDamage(1) : null, storeEmpty: c.storeEmpty(), storeFull: c.storeFull(), freeCap: c.freeCapacity() };
    })()`);

    add("WarCache.towerMap", `(function(){
        Memory.rooms.W7N3 = {};
        const tw = [mkTower(100, 20, 20), mkTower(0, 30, 30)];
        Game.rooms.W7N3 = mkRoom({ towers: tw, structures: tw });
        const map = WarCache.getTowerDamageRoomArray('W7N3');
        const res = map ? { d00: map.get(0,0), d20: map.get(20,20), d25: map.get(25,25), d49: map.get(49,49) } : null;
        delete Game.rooms.W7N3;
        return { hasMap: !!map, sample: res, memTower: Memory.rooms.W7N3.tower };
    })()`);

    for (const parts of [1, 2, 4]) {
        add("StrategyPowerBank.zorteaTopBoostLevel", `StrategyPowerBank.zorteaTopBoostLevel(mkRoom({labs:[]}), 'damage', ${parts})`);
    }
    add("StrategyPowerBank.waveDamage", `(function(){ try { return StrategyPowerBank.waveDamage({pos:new RoomPosition(10,10,'W7N3')}, {hits: 100000, pos: new RoomPosition(12,12,'W7N3')}); } catch(e) { return 'E:'+e.message; } })()`);
    // TS shard2 低频净收益选品升级（冻结 JS 为 10-tick chainPlan）：非空场景 TS 自身规格断言。
    add("StationFactory.chainPlan", `(function(){
        if (!(Game.shard.name === 'shard2' || Game.shard.name === 'shard3')) return StationFactory.chainPlan() === undefined;
        const saved = { getRooms: ManagerRooms.getNormalRoom, fq: StrategyMarket.factoryQuote,
            gl: StrategyFactoryPowerCreep.getPowerFactoryLevel, mem: Memory.factoryChain, ms: Memory.marketSettings, t: Game.time };
        try {
            Memory.marketSettings = Object.assign({}, Memory.marketSettings || {}, { factoryPickInterval: 1000 });
            const st = { energy: 200000 };
            const mkSt = (o) => Object.assign({}, o, { getUsedCapacity: k => o[k] || 0, getFreeCapacity: () => 100000 });
            const r5 = { name: 'W99N99', factory: { store: mkSt({}) }, storage: { store: mkSt(st) }, terminal: { store: mkSt(st) } };
            const r3 = { name: 'W98N99', factory: { store: mkSt({}) }, storage: { store: mkSt(st) }, terminal: { store: mkSt(st) } };
            ManagerRooms.getNormalRoom = () => [r5, r3];
            StrategyFactoryPowerCreep.getPowerFactoryLevel = r => (r === r5 ? 5 : (r === r3 ? 3 : 0));
            StrategyMarket.factoryQuote = (room, key) => key === 'machine'
                ? { viable: true, profit: 12000000, cost: 33000000, net: 49400000, depth: 5 } : undefined;
            Game.time = 5000000;
            const p1 = StationFactory.chainPlan();
            Game.time = 5000500;
            const p2 = StationFactory.chainPlan();
            Game.time = 5001000;
            const p3 = StationFactory.chainPlan();
            return !!(p1 && p1.v === 2 && p1.sell.includes('machine')
                && p1.needUnits && p1.needUnits.frame > 0 && p1.needUnits.hydraulics > 0
                && p2.tick === p1.tick && p3.tick === 5001000);
        } catch (e) { return false; }
        finally {
            ManagerRooms.getNormalRoom = saved.getRooms; StrategyMarket.factoryQuote = saved.fq;
            StrategyFactoryPowerCreep.getPowerFactoryLevel = saved.gl; Memory.factoryChain = saved.mem;
            Memory.marketSettings = saved.ms; Game.time = saved.t; Game._factoryPlan = undefined;
        }
    })()`, { tsSpec: true });
    add("StationFactory.getProduceType", `(function(){
        const origCP = StationFactory.chainPlan, origFQ = StrategyMarket.factoryQuote;
        try {
            if (!(Game.shard.name === 'shard2' || Game.shard.name === 'shard3')) return typeof StationFactory.getProduceType === 'function';
            const st = { energy: 150000, hydraulics: 4, frame: 8, fixtures: 12, tube: 48 };
            const storeObj = Object.assign({}, st, { getUsedCapacity: k => st[k] || 0, getFreeCapacity: () => 100000, getAllResTypeCount: () => 1, getUsedCapacityAll: 0 });
            const r5 = { name: 'W97N99', my: true, factory: { level: 5, store: storeObj }, storage: { store: storeObj }, terminal: { store: storeObj },
                find: (t) => [{ name: 'OPF_PC', getNameSplit: () => ['OPF', 'PC'] }] };
            storeObj.getUsedCapacity = k => st[k] || 0;
            const savedGetPC = StrategyFactoryPowerCreep.getPowerCreep, savedGL = StrategyFactoryPowerCreep.getPowerFactoryLevel;
            StrategyFactoryPowerCreep.getPowerFactoryLevel = () => 5;
            StrategyFactoryPowerCreep.getPowerCreep = () => ({ ticksToLive: 1000, store: { ops: 500 }, mainRoom: () => r5 });
            StationFactory.chainPlan = () => ({ v: 2, tick: Game.time, l5Order: ['machine'], sell: ['machine'],
                targetStock: { machine: 8 }, needUnits: { machine: 4 }, chainInputs: { machine: true }, score: { machine: 1 }, localTargets: {} });
            StrategyMarket.factoryQuote = () => ({ viable: true, profit: 10, cost: 10, net: 30, depth: 5 });
            const out = StationFactory.getProduceType(r5);
            StrategyFactoryPowerCreep.getPowerCreep = savedGetPC; StrategyFactoryPowerCreep.getPowerFactoryLevel = savedGL;
            return !!(out && out.produceResType === 'machine');
        } catch (e) { return false; }
        finally { StationFactory.chainPlan = origCP; StrategyMarket.factoryQuote = origFQ; }
    })()`, { tsSpec: true });

    add("OuterInvaderDefense.observeSKMixed", `(function(){
        Memory.rooms.W7N4 = {};
        const inv = mkCreep({ id:'inv1', my:false, owner:'Invader', body: mkCreepParts([['ranged_attack', 3], ['move', 3]]), pos: new RoomPosition(10,10,'W7N4'), ttl: 800 });
        const sk = mkCreep({ id:'sk1', my:false, owner:'Source Keeper', body: mkCreepParts([['attack', 10], ['move', 10]]), pos: new RoomPosition(20,20,'W7N4'), ttl: 400 });
        const room = mkRoom({ name: 'W7N4' });
        room.find = (type) => type === FIND_HOSTILE_CREEPS ? [inv, sk] : [];
        try { return OuterInvaderDefense.observe(room); } catch (e) { return 'E:' + e.message; }
    })()`);

    return cases;
}

function runShard(otherShard, jsRoot, extraConstants) {
    const cases = buildCases();
    const js = mockSandbox.loadJsRuntime({ otherShard, jsRoot, extraConstants });
    const ts = mockSandbox.loadTsBundle({ otherShard, extraConstants });
    vm.runInContext(SETUP_CODE, js.context);
    vm.runInContext(SETUP_CODE, ts.context);

    const runClean = (ctx) => cases.map(c => {
        try {
            const val = vm.runInContext(c.expr, ctx, { timeout: 20000 });
            return { ok: true, json: JSON.stringify(normHost(val)) };
        } catch (e) {
            return { ok: false, err: String((e && e.message) || e) };
        }
    });

    const runTsSpec = () => cases.map(c => {
        if (!c.tsSpec) return { ok: true, json: null };
        try {
            const val = vm.runInContext(c.expr, ts.context, { timeout: 20000 });
            return { ok: true, json: JSON.stringify(normHost(val)) };
        } catch (e) {
            return { ok: false, err: String((e && e.message) || e) };
        }
    });

    const rJs = runClean(js.context);
    const rTs = runClean(ts.context);
    const rSpec = runTsSpec();
    const failures = [];
    let nonNullSmallPlans = 0;
    for (let i = 0; i < cases.length; i++) {
        if (cases[i].tsSpec) {
            const s = rSpec[i];
            if (!s.ok || s.json !== 'true') {
                failures.push({
                    group: cases[i].group,
                    expr: "[TS自身规格断言] " + cases[i].expr.replace(/\s+/g, " ").slice(0, 140),
                    js: "(JS冻结，跳过对拍)",
                    ts: s.ok ? String(s.json) : "THROW: " + s.err,
                });
            }
            continue;
        }
        const a = rJs[i], b = rTs[i];
        if (cases[i].group === "OuterInvaderPlan.smallHpChoose" && a.ok && b.ok) {
            const parsedA = JSON.parse(a.json), parsedB = JSON.parse(b.json);
            if (parsedA.plan && parsedB.plan) nonNullSmallPlans++;
        }
        if (!a.ok || !b.ok || a.json !== b.json) {
            failures.push({
                group: cases[i].group,
                expr: cases[i].expr.replace(/\s+/g, " ").slice(0, 160),
                js: a.ok ? a.json.slice(0, 350) : "THROW: " + a.err,
                ts: b.ok ? b.json.slice(0, 350) : "THROW: " + b.err,
            });
        }
    }
    const tsSmallNonNull = vm.runInContext("globalThis.__oicSmallNonNull || 0", ts.context);
    if (tsSmallNonNull < 20) {
        failures.push({
            group: "SelfCheck.nonVacuousChoose",
            expr: "require TS smallHpChoose nonNull >= 20",
            js: String(nonNullSmallPlans),
            ts: String(tsSmallNonNull),
        });
    }
    return { shard: otherShard ? "shard2" : "shard3", total: cases.length, matched: cases.length - failures.filter(f => f.group !== "SelfCheck.nonVacuousChoose").length, nonNullSmallPlans, failures };
}

function main() {
    const distFile = path.join(root, "dist", "main.js");
    if (!fs.existsSync(distFile)) {
        console.error("缺少 dist/main.js：先跑 npm run build");
        process.exit(1);
    }
    const jsRoot = resolveJsRoot();
    if (!fs.existsSync(path.join(jsRoot, "modules", "main_mount.js"))) {
        console.error(`找不到原 JS 仓库模块目录：${path.join(jsRoot, "modules")}`);
        process.exit(1);
    }
    const extraConstants = mockSandbox.loadOfficialConstants();
    const results = [runShard(false, jsRoot, extraConstants), runShard(true, jsRoot, extraConstants)];
    let failCount = 0;
    for (const r of results) {
        console.log(`diff-core ${r.shard}: ${r.matched}/${r.total} 用例输出一致（含双方零抛错；小 HP 非空反制方案 ${r.nonNullSmallPlans} 例）`);
        if (r.failures.length) {
            failCount += r.failures.length;
            console.log(`❌ ${r.shard} 失败样例（前 15 条）：`);
            for (const f of r.failures.slice(0, 15)) {
                console.log(`   [${f.group}] ${f.expr}\n     JS: ${f.js}\n     TS: ${f.ts}`);
            }
        }
    }
    process.exit(failCount ? 1 : 0);
}

main();
