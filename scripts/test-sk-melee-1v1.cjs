#!/usr/bin/env node
/**
 * 用户硬规格回归（2026-12-28）：1 只近战 defenser 独立打 1 只 Source Keeper，要贴脸打掉，不能一直撤退打成「无敌 SK」。
 *
 * 线上现场（shard2 E56S25，爬 shard2_79057093_20，tick≈79057093 出生）：
 *  - 25M21A4H 近战收割者在 (30,9)/(31,8)/(32,7)/(33,6)/(34,5) 之间 21 tick 一周期无限折返，SK 永远满血 5000；
 *  - 根因：源容器 (34,4) 是容器工作位（betterMove costMatrix 成本 40），默认 swampCost=10 让 A* 宁踩无路沼泽 (34,5)
 *    也不踩容器平原 (34,4)；踩沼泽吃 250 疲劳罚站 ~5t 卡在 range 2 被 SK 100/t 远程磨血（自奶只有 48/t），
 *    跌破 hits<4800 触发 keeperHealing 撤退磁滞（须精确奶满 hitsMax 才解除），永远摸不到 range 1。
 *
 * 本测试直接调用打包产物中的真实 Creep.prototype.outerDefense、真实 StationSources.defenseStep /
 * keeperMeleeRetreatStep / outerKeeperMeleeDefenseBody，只桩掉无关的退役/分组辅助，按官方引擎逐字规则跑多 tick 物理结算：
 *  - priorities（heal/rangedHeal 顶掉 attack）、rangedAttack 1~3 格无衰减、近战 attackBackPower、
 *  - movement 疲劳（非 MOVE 部件×地形倍率，tick 内 -2×活跃 MOVE 衰减，tick 初 fatigue>0 不能走）、
 *  - tick.js（先 _damageToApply 后 _healToApply、封顶 hitsMax、_recalc-body 尾部填 100 前部先掉）、
 *  - 官方 keepers/pretick.js SK AI（回 source 1 格内、range≤1 近战、range≤3 按 damageByRange 和 >13 选 mass 或单点）。
 *
 * 用法：npm run build 后 node scripts/test-sk-melee-1v1.cjs [bundlePath]（可传旧 bundle 做非空泛负对照）
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const mockSandbox = require('./mock-sandbox.cjs');

const root = path.resolve(__dirname, '..');
const bundlePath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'dist', 'main.js');

const TERRAIN_STR = "1111111111000000000000001111111111111111111111111111111111100000000000000001111111111111111111111111111111110020000000000000000111111111111111111111111111111122220002000000000000000000211111001111111111111111102202020000000022000000000000000001111100112011111002020000000000020000000022200000011111001000011110000000000022200000000000222222221111100010000011000000000110222020000000000022222211111000000000000000000011111112200000000000200000011110000000000000000000111111112000000000000000000011022000000000000000001111111110000111002200000000200000000000000022000001111111110001111000000000002000000000000000000000002001111100001111000011002000000000000000000000000000001110000011110001111120000000000110000000020000000000000001111000001111100000000011110000000000000000000000111100000001111000000011111110000000000002000000001111000000011100000000111111110000000002020000000011110000001111000000001111111110000000020000000000011000001111110000000011111111100002000200000000000000000111111100000000111111111000000000000000000000000011111111000000001111111110000000002000000000000000111111110000000011111111100000000000000000000000000111111000000000111111111100000000000000011100000022211100000000001111111111000000000000001111100000220000000000000011111111110000000000200011111000000000200020000000111111111000000000000000111100000000000000220000001111111110000000000000001110000000000000002200000011111111100000000000000111100000002000000022000000111111111100000000000001111000000000000000222000001111111111111102000200011110000000000000000022000011111111111111120000002011000000000000000000020000111111111111111000000000000000000000000000000220001111111111111110000000000000001111100000000002200011111111111111100000000000000111111100000000020000111111111111111002001111112001111111000000000200001111111111111111020111111110001111112000000002000011111111111122111001111111100001111110000000000000111111111110002111001111111000022111110000222000001111111111100001111001111100000222111110000000000011100111111000011110000000000000221111100222000000110000001120000011200000000000000111111000200000001000000220000020000000000110000001111100000020200010000002200000000022200011110000011110000000222200110211100000002000002001111100000000000000002222001111111100000000000000011111000000000000000002200011111111000000002000000111111000000000000002000000111111110000000000000001111110000000000011000000001111111100000000000000111111100000000001111000000111111111000000001111111111111000000000111110000011";
const ROAD_PAIRS = [[33, 5], [33, 6], [34, 7], [37, 10], [38, 11], [39, 11], [40, 11], [41, 11], [42, 11], [43, 12], [44, 13], [45, 14], [46, 15], [47, 16], [48, 17], [20, 27], [17, 30], [1, 13], [2, 13], [16, 31], [3, 13], [4, 13], [18, 29], [21, 26], [22, 25], [23, 24], [24, 23], [25, 22], [26, 21], [27, 20], [28, 19], [29, 19], [30, 19], [31, 18], [32, 17], [8, 15], [33, 16], [6, 15], [34, 15], [7, 15], [35, 14], [36, 13], [37, 12], [9, 14], [10, 13], [11, 12], [12, 11], [13, 10], [14, 9], [15, 8], [16, 7], [17, 6], [18, 5], [19, 5], [20, 5], [19, 28], [21, 5], [22, 5], [23, 6], [8, 16], [24, 6], [25, 6], [26, 6], [27, 6], [28, 6], [29, 6], [30, 6], [5, 14], [9, 17], [10, 18], [32, 6], [14, 22], [15, 23], [16, 24], [17, 25], [18, 26], [19, 27], [20, 28], [21, 29], [22, 30], [23, 31], [24, 32], [25, 33], [26, 34], [27, 35], [28, 36], [29, 37], [30, 38], [30, 39], [31, 40], [32, 42], [32, 43], [33, 44], [32, 41], [34, 45], [35, 46], [36, 47], [37, 48], [46, 39], [45, 40], [38, 47], [39, 46], [40, 45], [42, 43], [43, 42], [47, 38], [48, 37], [41, 44], [35, 8], [31, 6], [36, 9], [12, 20], [11, 19], [13, 21], [44, 41]];
const WORK_TILES = new Set(['34,4', '15,32', '7,16']); // 线上实测 roomContainerWorkTiles 全部三项（preferOffSourceContainers 设 40）
const ROOM_NAME = 'E56S25';
const T_WALL = 1, T_SWAMP = 2;

function terrainCode(x, y) {
    if (x < 0 || x > 49 || y < 0 || y > 49) return T_WALL;
    return Number(TERRAIN_STR[y * 50 + x]);
}

const env = mockSandbox.createSandbox({ otherShard: true, extraConstants: mockSandbox.loadOfficialConstants() });
const { sandbox: s } = env;

const terrainObj = { get: (x, y) => terrainCode(x, y) };
const srcSet = new Set([{"x": 35, "y": 3}, {"x": 6, "y": 17}, {"x": 14, "y": 32}].map(p => p.x + ',' + p.y));
s.Game.map.getRoomTerrain = () => terrainObj;
s.Game.getObjectById = () => null;

s.RoomPosition.prototype.getRangeTo = function (other) {
    if (other && other.pos) other = other.pos;
    if (other.roomName && other.roomName !== this.roomName) return 999;
    return Math.max(Math.abs(this.x - other.x), Math.abs(this.y - other.y));
};
s.RoomPosition.prototype.inRangeTo = function (other, r) { return this.getRangeTo(other) <= r; };
s.RoomPosition.prototype.walkable = function () {
    return this.x >= 1 && this.x <= 48 && this.y >= 1 && this.y <= 48
        && terrainCode(this.x, this.y) !== T_WALL && !srcSet.has(this.x + ',' + this.y);
};

const code = fs.readFileSync(bundlePath, 'utf8');
const wrapped = `(function(require, module, exports, __filename, __dirname) {\n${code}\n})`;
const fn = vm.runInContext(wrapped, env.context, { filename: bundlePath });
const mod = { exports: {} };
fn(s.require, mod, mod.exports, bundlePath, path.dirname(bundlePath));

if (!Array.prototype.head) Object.defineProperty(Array.prototype, 'head', { value: function () { return this[0]; }, configurable: true });
if (!Array.prototype.last) Object.defineProperty(Array.prototype, 'last', { value: function () { return this[this.length - 1]; }, configurable: true });

const S = s.StationSources;
const RP = s.RoomPosition;
const SK_BODY_TYPES = [...Array(17).fill('tough'), ...Array(13).fill('move'), ...Array.from({ length: 10 }, () => ['attack', 'ranged_attack']).flat()];

// 隔离无关退役/分组/巡逻辅助（不改战斗移动 defenseStep 与新增 keeperMeleeRetreatStep，保持真实执行）
S.outerRetreatCheck = () => null;
S.squadDefenderShouldRecycle = () => false;
S.outerDefenderIdleShouldRetire = () => false;
S.outerDefensePosts = () => [];
S.parkOuterDefender = () => true;
S.defenderCoreTarget = () => null;
S.outerHostileIsThreat = h => !!(h && (h.getActiveBodyparts('attack') > 0 || h.getActiveBodyparts('ranged_attack') > 0));
S.defenseAllies = room => room.myCreeps;
S.defenseLairsForWork = room => room.lairs;
S.defenseLairs = room => room.lairs;

function effCount(body, part) { return body.filter(p => p.type === part && p.hits > 0).length; }
function recalcBody(body, totalHits) {
    let h = totalHits;
    for (let i = body.length - 1; i >= 0; i--) {
        body[i].hits = h > 100 ? 100 : Math.max(0, h);
        h -= 100; if (h < 0) h = 0;
    }
}

// costMatrix 与线上 betterMove 一致：路 1、源 255、容器工作位 40、其它格 0（0 才按 plainCost/swampCost）
function cmVal(roadsSet, x, y) {
    const k = x + ',' + y;
    if (srcSet.has(k)) return 255;
    if (roadsSet.has(k)) return 1;
    if (WORK_TILES.has(k)) return 40;
    return 0;
}

function astarNextStep(roadsSet, from, goal, range, opts, tempBlocked) {
    const plainCost = opts.plainCost != null ? opts.plainCost : 2;
    const swampCost = opts.swampCost != null ? opts.swampCost : (opts.ignoreSwamps ? 1 : 10);
    const hw = opts.heuristicWeight || 1.2;
    const enterCost = (x, y) => {
        const cm = cmVal(roadsSet, x, y);
        if (cm > 0) return cm === 255 ? Infinity : cm;
        return (terrainCode(x, y) & T_SWAMP) ? swampCost : plainCost;
    };
    const passable = (x, y) => {
        if (x < 1 || x > 48 || y < 1 || y > 48) return false;
        if (cmVal(roadsSet, x, y) === 255 || (terrainCode(x, y) & T_WALL)) return false;
        if (tempBlocked && tempBlocked.has(x + ',' + y)) return false;
        return true;
    };
    const h = (x, y) => Math.max(Math.abs(x - goal.x), Math.abs(y - goal.y)) * hw;
    const dist = new Map([[from.x + ',' + from.y, 0]]), prev = new Map();
    const pq = [[h(from.x, from.y), from.x, from.y]];
    let bestNode = null, iter = 0;
    while (pq.length && iter++ < 3500) {
        let mi = 0;
        for (let i = 1; i < pq.length; i++) if (pq[i][0] < pq[mi][0]) mi = i;
        const [, x, y] = pq.splice(mi, 1)[0];
        if (Math.max(Math.abs(x - goal.x), Math.abs(y - goal.y)) <= range) { bestNode = [x, y]; break; }
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const nx = x + dx, ny = y + dy;
            if (!passable(nx, ny)) continue;
            const ec = enterCost(nx, ny);
            if (!isFinite(ec)) continue;
            const nc = dist.get(x + ',' + y) + ec;
            const k = nx + ',' + ny;
            if (nc < (dist.get(k) ?? Infinity)) {
                dist.set(k, nc); prev.set(k, [x, y]);
                pq.push([nc + h(nx, ny), nx, ny]);
            }
        }
    }
    if (!bestNode) return null;
    let cur = bestNode;
    while (true) {
        const p = prev.get(cur[0] + ',' + cur[1]);
        if (!p) return { x: bestNode[0], y: bestNode[1] };
        if (p[0] === from.x && p[1] === from.y) return { x: cur[0], y: cur[1] };
        cur = p;
    }
}

function makeUnit(kind, id, bodyTypes, x, y, room) {
    const body = bodyTypes.map(t => ({ type: t, hits: 100 }));
    return {
        kind, id, name: id, owner: { username: kind === 'sk' ? 'Source Keeper' : 'an_w' },
        body, hits: bodyTypes.length * 100, hitsMax: bodyTypes.length * 100,
        fatigue: 0, alive: true, room, memory: { role: kind === 'sk' ? 'sk' : 'outerHarvestDefenser', tasks: [] },
        getActiveBodyparts(p) { return effCount(this.body, p); },
        getPartCnt(p) { return this.body.filter(e => e.type === p).length; },
    };
}

/**
 * 用真实 outerDefense 跑 1 近战 vs 1 SK 完整战斗。
 * skSpec: { x, y, source: {x,y}, lair: {x,y} }
 * opts.myStart: {x,y}; opts.myInitHits?: number; opts.roadsSet; opts.lairIdsExtra?
 */
function simulateOneVsOne(myBodyParts, skSpec, myStart, options = {}) {
    const roadsSet = options.roadsSet || new Set(ROAD_PAIRS.map(r => r[0] + ',' + r[1]));
    const room = { name: ROOM_NAME, skList: [], myCreeps: [], lairs: [{ id: 'lair1', pos: new RP(skSpec.lair.x, skSpec.lair.y, ROOM_NAME) }], getTerrain: () => terrainObj };
    const sk = makeUnit('sk', 'sk1', SK_BODY_TYPES, skSpec.x, skSpec.y, room);
    sk.source = skSpec.source;
    sk.getHostileCreepsDummy = null;
    const my = makeUnit('my', 'my1', myBodyParts, myStart.x, myStart.y, room);
    if (options.myInitHits) my.hits = options.myInitHits;
    my.pos = new RP(myStart.x, myStart.y, ROOM_NAME);
    sk.pos = new RP(skSpec.x, skSpec.y, ROOM_NAME);
    room.skList = [sk];
    room.myCreeps = [my];
    room.getHostileCreeps = () => sk.alive ? [sk] : [];
    room.lookForAt = (type, x, y) => {
        if (type === s.LOOK_CREEPS || type === 'creep') return [my, sk].filter(c => c.alive && c.pos.x === x && c.pos.y === y);
        if (type === s.LOOK_STRUCTURES || type === 'structure') return roadsSet.has(x + ',' + y) ? [{ structureType: s.STRUCTURE_ROAD || 'road', pos: { x, y } }] : [];
        return [];
    };
    my.pos.findInRange = (type, range, fopts) => room.myCreeps.filter(e => {
        if (e.pos.x === undefined) return false;
        const d = Math.max(Math.abs(e.pos.x - my.pos.x), Math.abs(e.pos.y - my.pos.y));
        return d <= range && (fopts && fopts.filter ? fopts.filter(e) : true);
    });
    const objMap = { sk1: sk };
    s.Memory.rooms = s.Memory.rooms || {}; s.Memory.rooms[ROOM_NAME] = Object.assign({}, s.Memory.rooms[ROOM_NAME], { outerLairCount: (room.lairs && room.lairs.length) || 1 });
    s.Game.getObjectById = id => objMap[id] || null;

    my.memory.tasks = [{ taskName: 'outerDefense', id: 'srcTaskId', roomName: ROOM_NAME, x: skSpec.source.x, y: skSpec.source.y, defenseGroup: 0 }];
    my.headTask = function () { return this.memory.tasks[0]; };

    const stats = { meleeAttackExecuted: 0, healExecutedOnMeleeTick: 0, maxSkDamage: 0, offRoadSwampSteps: 0 };
    my.attack = function (t) {
        const d = this.pos.getRangeTo(t.pos);
        this._atk = t;
        if (effCount(this.body, 'attack') <= 0) return -12;
        return d <= 1 ? 0 : -9;
    };
    my.rangedAttack = function () { return -12; };
    my.heal = function (t) {
        const d = this.pos.getRangeTo(t.pos);
        this._healT = t;
        return d <= 1 ? 0 : -9;
    };
    my.rangedHeal = function (t) {
        const d = this.pos.getRangeTo(t.pos);
        this._rhealT = t;
        return d <= 3 ? 0 : -9;
    };
    my.moveTo = function (g, o) {
        const p = g.pos || g;
        this._moveWish = { x: p.x, y: p.y, r: (o && o.range != null) ? o.range : 0, opts: o || {} };
        return 0;
    };
    my.outerDefense = s.Creep.prototype.outerDefense;

    const maxTicks = options.maxTicks || 400;
    let killTick = -1;
    for (let t = 1; t <= maxTicks; t++) {
        s.Game.time = t;
        my._atk = null; my._healT = null; my._rhealT = null; my._moveWish = null;
        // SK pretick（官方 keepers/pretick.js）
        sk._skInt = {};
        sk._moveWish = null;
        if (sk.alive) {
            const tgts = [my].filter(m => m.alive);
            const inM = tgts.filter(m => sk.pos.getRangeTo(m.pos) <= 1);
            const inR = tgts.filter(m => sk.pos.getRangeTo(m.pos) <= 3);
            if (sk.source && sk.pos.getRangeTo(sk.source) > 1) sk._moveWish = { x: sk.source.x, y: sk.source.y, r: 1, opts: { plainCost: 2, swampCost: 10 } };
            if (inM.length) sk._skInt.attack = inM.slice().sort((a, b) => a.hits - b.hits)[0];
            if (inR.length) {
                const md = inR.reduce((sum, c) => sum + [10, 10, 4, 1][sk.pos.getRangeTo(c.pos)], 0);
                if (md > 13) sk._skInt.rangedMassAttack = true;
                else sk._skInt.rangedAttack = inR.slice().sort((a, b) => a.hits - b.hits)[0];
            }
        }
        // 真实 outerDefense 调用
        if (my.alive) my.outerDefense();
        // 意图结算（先按 tick 初位置，heal/rangedHeal 顶掉 attack，attack 与 rangedAttack 可共存，SK attack+RA 也可共存）
        const intentsOf = u => {
            if (u === my) {
                const it = {};
                if (my._healT) it.heal = my._healT;
                if (my._rhealT) it.rangedHeal = my._rhealT;
                if (my._atk) it.attack = my._atk;
                return it;
            }
            return sk._skInt || {};
        };
        for (const u of [my, sk]) {
            if (!u.alive) continue;
            const it = intentsOf(u);
            const pri = { attack: ['heal', 'rangedHeal'] };
            const canDo = name => it[name] !== undefined && (!pri[name] || !pri[name].some(k => it[k] !== undefined));
            if (canDo('heal')) {
                const tg = it.heal;
                if (tg.alive && u.pos.getRangeTo(tg.pos) <= 1) {
                    tg._heal = (tg._heal || 0) + 12 * effCount(u.body, 'heal');
                    if (u === my && tg === my && dxyPos(my, sk) <= 1) stats.healExecutedOnMeleeTick++;
                }
            }
            if (canDo('attack')) {
                const tg = it.attack;
                if (tg.alive && u.pos.getRangeTo(tg.pos) <= 1) {
                    tg._dmg = (tg._dmg || 0) + 30 * effCount(u.body, 'attack');
                    u._dmg = (u._dmg || 0) + 30 * effCount(tg.body, 'attack'); // attackBackPower
                    if (u === my) stats.meleeAttackExecuted++;
                }
            }
            if (it.rangedAttack) {
                const tg = it.rangedAttack;
                if (tg.alive && u.pos.getRangeTo(tg.pos) <= 3) tg._dmg = (tg._dmg || 0) + 10 * effCount(u.body, 'ranged_attack');
            }
            if (it.rangedMassAttack) {
                const ap = 10 * effCount(u.body, 'ranged_attack');
                for (const tg of [my, sk]) {
                    if (!tg.alive || tg === u || tg.owner.username === u.owner.username) continue;
                    if (u.pos.getRangeTo(tg.pos) <= 3) tg._dmg = (tg._dmg || 0) + Math.round(ap * ({ 0: 1, 1: 1, 2: 0.4, 3: 0.1 })[u.pos.getRangeTo(tg.pos)]);
                }
            }
        }
        // 移动阶段
        for (const u of [my, sk]) {
            if (!u.alive || !u._moveWish) continue;
            if (u.fatigue > 0 || effCount(u.body, 'move') <= 0) continue;
            const w = u._moveWish;
            if (Math.max(Math.abs(u.pos.x - w.x), Math.abs(u.pos.y - w.y)) <= w.r) continue;
            const others = [my, sk].filter(o => o.alive && o !== u);
            let st = astarNextStep(roadsSet, { x: u.pos.x, y: u.pos.y }, { x: w.x, y: w.y }, w.r, w.opts || {}, null);
            if (st && others.some(o => o.pos.x === st.x && o.pos.y === st.y)) {
                const tb = new Set(others.map(o => o.pos.x + ',' + o.pos.y));
                st = astarNextStep(roadsSet, { x: u.pos.x, y: u.pos.y }, { x: w.x, y: w.y }, w.r, w.opts || {}, tb);
            }
            if (st && !others.some(o => o.pos.x === st.x && o.pos.y === st.y)) {
                u.pos.x = st.x; u.pos.y = st.y;
                const nonMove = u.body.filter(p => p.type !== 'move' && p.type !== 'carry').length;
                const isRoad = roadsSet.has(st.x + ',' + st.y);
                const rate = isRoad ? 1 : ((terrainCode(st.x, st.y) & T_SWAMP) ? 10 : 2);
                u.fatigue += nonMove * rate;
                if (u === my && (terrainCode(st.x, st.y) & T_SWAMP) && !isRoad) stats.offRoadSwampSteps++;
            }
        }
        // tick.js 结算
        for (const u of [my, sk]) {
            if (!u.alive) continue;
            u.fatigue = Math.max(0, u.fatigue - 2 * effCount(u.body, 'move'));
            u.hits -= (u._dmg || 0); u.hits += (u._heal || 0);
            u._dmg = 0; u._heal = 0;
            if (u.hits > u.hitsMax) u.hits = u.hitsMax;
            if (u.hits <= 0) { u.alive = false; u.hits = 0; }
            else recalcBody(u.body, u.hits);
        }
        stats.maxSkDamage = Math.max(stats.maxSkDamage, sk.hitsMax - sk.hits);
        if (!sk.alive) { killTick = t; break; }
        if (!my.alive) break;
    }
    return { win: !sk.alive, killTick, myAlive: my.alive, myHp: my.hits, myActiveA: effCount(my.body, 'attack'), skHp: sk.hits, stats, myPos: [my.pos.x, my.pos.y], skPos: [sk.pos.x, sk.pos.y] };
}

function dxyPos(a, b) { return Math.max(Math.abs(a.pos.x - b.pos.x), Math.abs(a.pos.y - b.pos.y)); }

let passed = 0, failed = 0;
function test(name, fnBody) {
    try { fnBody(); passed++; console.log('PASS', name); }
    catch (e) { failed++; console.error('FAIL', name, '\n ', e && e.stack ? e.stack : e); }
}

if (require.main === module) {
test('1. defenseStep 默认 3 参行为完全等价 {range}，第 4 参 opts 合并生效，疲劳>0 不动', () => {
    const calls = [];
    const c = { fatigue: 0, memory: { role: 'outerHarvestDefenser' }, moveTo(t, o) { calls.push([t, o]); return 0; } };
    const tgt = { pos: { x: 10, y: 10 } };
    S.defenseStep(c, tgt, 3);
    assert.equal(JSON.stringify(calls[0][1]), JSON.stringify({ range: 3 }), '3 参调用 moveTo opts 必须仍只有 {range:3}');
    S.defenseStep(c, tgt, 1, { ignoreSwamps: true, plainCost: 2, swampCost: 50 });
    assert.equal(JSON.stringify(calls[1][1]), JSON.stringify({ range: 1, ignoreSwamps: true, plainCost: 2, swampCost: 50 }), '4 参 opts 合并');
    c.fatigue = 5;
    S.defenseStep(c, tgt, 1, { swampCost: 50 });
    assert.equal(calls.length, 2, '有疲劳时不调用 moveTo');
});

test('2. keeperMeleeRetreatStep 返回相邻非无路沼泽撤退格且优先一步脱离到 range≥4', () => {
    assert.equal(typeof S.keeperMeleeRetreatStep, 'function', 'keeperMeleeRetreatStep 已导出');
    const roadsSet = new Set(ROAD_PAIRS.map(r => r[0] + ',' + r[1]));
    // 把爬放在 (33,6) 路格（紧邻 (34,5)/(34,6) 沼泽，向西南/西/西北有非沼泽格可退到离 SK(36,4) 更远）
    const c = { pos: new RP(33, 6, ROOM_NAME) };
    const h = { pos: new RP(36, 4, ROOM_NAME) };
    const room = { getTerrain: () => terrainObj, lookForAt: (type) => type === s.LOOK_CREEPS ? [] : (roadsSet.has('0,0') ? [] : []) };
    // 精确按坐标返回道路列表
    room.lookForAt = (type, x, y) => {
        if (type === s.LOOK_CREEPS || type === 'creep') return [];
        if (type === s.LOOK_STRUCTURES || type === 'structure') return roadsSet.has(x + ',' + y) ? [{ structureType: 'road' }] : [];
        return [];
    };
    c.room = room;
    const p = new RP(33, 6, ROOM_NAME); p.room = room; c.pos = p;
    const hp = new RP(36, 4, ROOM_NAME); hp.room = room; h.pos = hp;
    const step = S.keeperMeleeRetreatStep(c, h);
    assert.ok(step, '应给出撤退步');
    const offSwamp = (terrainCode(step.x, step.y) & T_SWAMP) && !roadsSet.has(step.x + ',' + step.y);
    assert.ok(!offSwamp, '撤退步绝不能选无路沼泽格 ' + step.x + ',' + step.y);
    assert.ok(Math.max(Math.abs(step.x - 33), Math.abs(step.y - 6)) <= 1, '必须是相邻格');
});

test('3. 非 Keeper 近战（Invader）行为与旧逻辑等价：range 1 只 attack 不 heal；range 2 moveTo 只传 {range:1} 不带绕沼泽参数', () => {
    const roadsSet = new Set(ROAD_PAIRS.map(r => r[0] + ',' + r[1]));
    const room = { name: ROOM_NAME, skList: [], myCreeps: [], lairs: [], getTerrain: () => terrainObj };
    const inv = makeUnit('inv', 'inv1', [...Array(5).fill('move'), ...Array(5).fill('attack')], 12, 10, room);
    inv.owner = { username: 'Invader' };
    inv.pos = new RP(12, 10, ROOM_NAME);
    room.skList = [inv]; room.getHostileCreeps = () => [inv];
    room.lookForAt = () => [];
    s.Memory.rooms = s.Memory.rooms || {}; s.Memory.rooms[ROOM_NAME] = Object.assign({}, s.Memory.rooms[ROOM_NAME], { outerLairCount: 1 });
    s.Game.getObjectById = id => (id === 'invId' ? inv : null);

    for (const [cx, cy] of [[11, 10], [10, 10]]) {
        const my = makeUnit('my', 'myNonK', S.outerKeeperMeleeDefenseBody(), cx, cy, room);
        my.pos = new RP(cx, cy, ROOM_NAME);
        my.hits = 3000; // 残血以检验 meleeStrike 不 heal 优先级
        my.memory.defenseGroup = undefined;
        my.memory.targetId = 'invId';
        my.memory.tasks = [{ taskName: 'outerDefense', id: 'src', roomName: ROOM_NAME, x: 12, y: 10 }];
        my.headTask = function () { return this.memory.tasks[0]; };
        my.pos.findInRange = () => []; my.pos.findClosestByRange = arr => arr[0];
        const log = [];
        my.attack = t => { log.push(['attack']); return this === my ? (my.pos.getRangeTo(t.pos) <= 1 ? 0 : -9) : -9; };
        my.heal = () => { log.push(['heal']); return 0; };
        my.rangedHeal = () => { log.push(['rangedHeal']); return 0; };
        my.moveTo = (g, o) => { log.push(['moveTo', o]); return 0; };
        my.outerDefense = s.Creep.prototype.outerDefense;
        s.Game.time += 1;
        my.outerDefense();
        if (cx === 11) {
            assert.ok(log.some(x => x[0] === 'attack'), 'range 1 必须 attack');
            assert.ok(!log.some(x => x[0] === 'heal' || x[0] === 'rangedHeal'), '非 Keeper 近战 meleeStrike 时不得自奶顶掉攻击');
        } else {
            const mt = log.filter(x => x[0] === 'moveTo');
            assert.ok(mt.length >= 1, 'range 2 非 Keeper 近战应 moveTo 接近');
            assert.equal(JSON.stringify(mt[0][1]), JSON.stringify({ range: 1 }), '非 Keeper 近战 moveTo opts 必须仍是纯 {range:1}（未夹带绕沼泽参数）');
        }
    }
});

test('4. 核心 1v1：精确复刻线上 E56S25 (31,8) 爬打 (36,4) SK，必须贴脸击杀 SK 且自己存活（旧版在此永久 0 伤害卡死）', () => {
    const body = S.outerKeeperMeleeDefenseBody(); // 真实生产体型 [M20,A21,H4,M5]
    const r = simulateOneVsOne(body, { x: 36, y: 4, source: { x: 35, y: 3 }, lair: { x: 39, y: 3 } }, { x: 31, y: 8 }, { maxTicks: 300 });
    assert.ok(r.win, `近战必须在 300t 内单杀 Source Keeper，实际 SK 剩血 ${r.skHp}，我方位置 ${r.myPos} SK位置 ${r.skPos} maxDmg=${r.stats.maxSkDamage}`);
    assert.ok(r.killTick > 0 && r.killTick <= 120, `击杀耗时应 ≤120t（合理预期 ~11t），实际 ${r.killTick}`);
    assert.ok(r.myAlive && r.myHp > 0, '单杀后我方近战必须存活，myHp=' + r.myHp);
    assert.ok(r.stats.meleeAttackExecuted >= 1, '必须真实执行过贴身 attack（不能靠风筝/撤退蒙混）');
    assert.equal(r.stats.healExecutedOnMeleeTick, 0, '贴身近战出手 tick 不能执行自奶把 attack 顶掉');
});

test('5. 多起始位 1v1：E56S25 三个源/巢区域各取多个可行走起始格，每只独立近战都能击杀单只 Source Keeper 并存活', () => {
    const body = S.outerKeeperMeleeDefenseBody();
    const cases = [
        [30, 6, 34, 3, 35, 3, 39, 3],
        [28, 8, 34, 4, 35, 3, 39, 3],
        [33, 7, 35, 4, 35, 3, 39, 3],
        [25, 10, 36, 4, 35, 3, 39, 3],
        [31, 8, 34, 3, 35, 3, 39, 3],
        [29, 12, 34, 4, 35, 3, 39, 3],
        [12, 20, 7, 16, 6, 17, 8, 18],
        [12, 14, 7, 16, 6, 17, 8, 18],
        [11, 21, 7, 16, 6, 17, 8, 18],
        [14, 12, 7, 16, 6, 17, 8, 18],
        [9, 13, 7, 16, 6, 17, 8, 18],
        [13, 19, 7, 16, 6, 17, 8, 18],
        [20, 25, 15, 31, 14, 32, 19, 37],
        [10, 26, 15, 32, 14, 32, 19, 37],
        [19, 35, 15, 33, 14, 32, 19, 37],
        [12, 38, 15, 31, 14, 32, 19, 37],
        [9, 28, 15, 32, 14, 32, 19, 37],
        [22, 31, 15, 33, 14, 32, 19, 37],
    ];
    for (const [sx, sy, kx, ky, px, py, lx, ly] of cases) {
        assert.ok(terrainCode(sx, sy) !== T_WALL && !srcSet.has(sx + ',' + sy), `起点(${sx},${sy}) 必须是可行走非源格（测试夹具合法性）`);
        assert.ok(terrainCode(kx, ky) !== T_WALL && !srcSet.has(kx + ',' + ky), `SK(${kx},${ky}) 必须是可行走非源格（测试夹具合法性）`);
        const r = simulateOneVsOne(body, { x: kx, y: ky, source: { x: px, y: py }, lair: { x: lx, y: ly } }, { x: sx, y: sy }, { maxTicks: 350 });
        assert.ok(r.win && r.myAlive, `1v1 起始(${sx},${sy}) 对 SK(${kx},${ky}) 必须击杀并存活：win=${r.win} myAlive=${r.myAlive} skHp=${r.skHp} maxDmg=${r.stats.maxSkDamage}`);
    }
});

console.log(`test-sk-melee-1v1: ${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
}
module.exports = { simulateOneVsOne, S, s, RP, terrainCode, SK_BODY_TYPES };
