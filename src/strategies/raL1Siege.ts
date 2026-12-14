/**
 * raL1 拆迁模式（原 modules/strategy_raL1Siege.js，283 行，global.RaL1Siege）。
 *
 * 用户 2026-12-03：目标房被 reserve/claim 后建筑能拆的都拆，但先算好塔和敌对爬的伤害，
 * 不要站桩被打死。
 *
 * 接管条件：目标房 = 旗所在房，且控制器属于别人（owner 或 reservation）；自己房/无主房
 * 仍走原 raL1（所以 tick 在那些情况下一律返回 false）。
 *
 * 规则：
 *  · 目标优先级：塔 → spawn → storage/terminal → lab/factory/nuker/powerSpawn
 *    → extension/link/observer/extractor → container/road → wall/rampart。
 *  · 墙/rampart 只在没有更优先目标、且剩余寿命内拆得完时才打。
 *  · 每个候选攻击位先算「塔 + 射程内敌对爬」的原始伤害，按 TOUGH 减伤、再减自身
 *    每 tick 治疗，得到净掉血；净掉血 > 0 时要求拆完目标后仍留至少 SAFE_MARGIN 血，
 *    否则不接战，优先撤往低火力出口。
 *  · 安全模式直接撤。
 *
 * 导出的全局名：global.RaL1Siege（唯一）。本模块不定义 Creep.prototype 方法。
 */

/** container/road 的优先级（源码字面量 5，也是未列出建筑的缺省优先级）。 */
const PRIORITY_CONTAINER = 5;
/** 墙/rampart 的优先级（源码字面量 6，低于此值的建筑都优先于墙）。 */
const PRIORITY_WALL = 6;

/** 拆建筑的目标优先级表：数字越小越优先。 */
const PRIORITY: any = Object.create(null);
PRIORITY[STRUCTURE_TOWER] = 0;
PRIORITY[STRUCTURE_SPAWN] = 1;
PRIORITY[STRUCTURE_STORAGE] = 2;
PRIORITY[STRUCTURE_TERMINAL] = 2;
PRIORITY[STRUCTURE_LAB] = 3;
PRIORITY[STRUCTURE_FACTORY] = 3;
PRIORITY[STRUCTURE_NUKER] = 3;
PRIORITY[STRUCTURE_POWER_SPAWN] = 3;
PRIORITY[STRUCTURE_EXTENSION] = 4;
PRIORITY[STRUCTURE_LINK] = 4;
PRIORITY[STRUCTURE_OBSERVER] = 4;
PRIORITY[STRUCTURE_EXTRACTOR] = 4;
PRIORITY[STRUCTURE_CONTAINER] = PRIORITY_CONTAINER;
PRIORITY[STRUCTURE_ROAD] = PRIORITY_CONTAINER;
PRIORITY[STRUCTURE_WALL] = PRIORITY_WALL;
PRIORITY[STRUCTURE_RAMPART] = PRIORITY_WALL;

/** 净掉血 > 0 时，拆完目标后还要留下的血（低于它就换位置/撤退）。 */
const SAFE_MARGIN = 800;
/** 净掉血 > 0 时，只有血量高于这个值才允许接战。 */
const MIN_ENGAGE_HP = 2000;
/** 墙/rampart 拆完后必须给寿命留的余量（tick）。 */
const WALL_RESERVE = 400;
/** 塔参战所需的最低能量（与源码的 10 一致）。 */
const TOWER_MIN_ENERGY = 10;
/** 远程攻击的射程（也是敌对爬的远程射程）。 */
const CREEP_ATTACK_RANGE = 3;
/** 候选攻击位相对目标的最大偏移（切比雪夫半径）。 */
const ATTACK_RADIUS = 3;
/** 走路 + 拆完所需的额外 tick 余量。 */
const TARGET_HEADROOM = 50;
/** 撤退后按住多少 tick 不再进目标房（避免普通 raL1 走位把人拖回塔区）。 */
const SIEGE_HOLD_TICKS = 100;
/** 房间中心坐标（被按住/出口兜底时的驻留点）。 */
const ROOM_CENTER = 25;
/** 房间内可行走格的下界（0 是边界墙）。 */
const EDGE_MIN = 1;
/** 房间内可行走格的上界。 */
const EDGE_MAX = 48;
/** 不安全候选位的评分惩罚（源码 1e6）。 */
const SCORE_UNSAFE = 1e6;
/** 净掉血在评分里的权重（源码 100）。 */
const SCORE_NET_WEIGHT = 100;

/** 两点切比雪夫距离（Screeps 的「射程」定义）。 */
const range = (a: any, b: any): number => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

const { afterTough, power } = WarDamageCal;
const healPower = (creep: any): number => power(creep).heal;
const attackPower = (creep: any): number => power(creep).ranged + power(creep).melee;

/** 站在 pos 上每 tick 挨的塔伤总和（含塔的强化倍率）。 */
function towerRawAt(creep: any, pos: any, towers: any): number {
    let raw = 0;
    for (const tower of towers) {
        const distance = range(pos, tower.pos);
        if (tower.store?.[RESOURCE_ENERGY] >= TOWER_MIN_ENERGY) {
            raw += WarDamageCal.calTowerDamage(distance, WarDamageCal.towerMultiplier(tower));
        }
    }
    return raw;
}

/** 站在 pos 上每 tick 挨的敌对爬原始伤害（远程 ≤3 格，近战 ≤1 格）。 */
function creepRawAt(creep: any, pos: any, hostiles: any): number {
    let raw = 0;
    for (const hostile of hostiles) {
        const distance = range(pos, hostile.pos);
        if (distance > CREEP_ATTACK_RANGE) continue;
        const p = power(hostile);
        raw += p.ranged + (distance <= 1 ? p.melee : 0);
    }
    return raw;
}

/** 站在 pos 上的净掉血（原始伤害过 TOUGH 减伤后减去自身每 tick 奶量）。 */
function pressure(creep: any, pos: any, towers: any, hostiles: any): number {
    const raw = towerRawAt(creep, pos, towers) + creepRawAt(creep, pos, hostiles);
    return afterTough(creep, raw) - healPower(creep);
}

/** 控制器是否属于别人（自己房、无主房、Invader/Source Keeper 房都返回 false）。 */
function foreignController(room: any): boolean {
    const controller: any = room && room.controller;
    if (!controller || controller.my) return false;
    const owner: any = controller.owner && controller.owner.username
        || controller.reservation && controller.reservation.username;
    if (!owner || owner === WHO_AM_I) return false;
    if (owner === "Invader" || owner === "Source Keeper") return false;
    return true;
}

/** 目标房里带能量（≥10）的敌对塔列表。 */
function hostileTowers(room: any): any {
    return room.find(FIND_STRUCTURES, {filter: (structure: any) =>
        !structure.my && structure.structureType === STRUCTURE_TOWER
        && (structure.store ? (structure.store[RESOURCE_ENERGY] || 0) : 0) >= TOWER_MIN_ENERGY});
}

/** 可拆目标（按优先级/血量排序）；寿命内拆不完的墙和血牛直接排除。 */
function feasibleTargets(creep: any, room: any): any[] {
    const dps: number = attackPower(creep);
    if (dps <= 0) return [];
    const ttl: number = creep.ticksToLive || CREEP_LIFE_TIME;
    const structures: any[] = room.find(FIND_STRUCTURES, {filter: (structure: any) =>
        !structure.my && structure.hits > 0
        && structure.structureType !== STRUCTURE_CONTROLLER});
    const targets: any[] = [];
    const ramparts: any = new Map<string, any>();
    for (const structure of structures) {
        // 敌对 rampart 罩住的建筑打不到：先拆 rampart，但沿用被罩建筑的优先级，
        // 免得塔/spawn 被墙挡在后面就整个被忽略。
        const cover: any = (structure.pos.lookFor && structure.pos.lookFor(LOOK_STRUCTURES) || [])
            .find((item: any) => item.structureType === STRUCTURE_RAMPART && !item.my);
        const actual: any = cover || structure;
        const priority: number = PRIORITY[structure.structureType] ?? PRIORITY_CONTAINER;
        let target: any = actual.structureType === STRUCTURE_RAMPART ? ramparts.get(actual.id) : null;
        if (target) {
            target.priority = Math.min(target.priority, priority);
            continue;
        }
        const travel = Math.max(1, range(creep.pos, actual.pos));
        const ticks = actual.hits / dps;
        // 墙/rampart 必须先保证寿命够，否则永远拆不完，不要站过去送。
        if (priority >= PRIORITY_WALL && ticks > ttl - WALL_RESERVE) continue;
        if (ticks + travel + TARGET_HEADROOM > ttl) continue;
        target = {structure: actual, priority, travel, ticks};
        targets.push(target);
        if (actual.structureType === STRUCTURE_RAMPART) ramparts.set(actual.id, target);
    }
    targets.sort((a: any, b: any) => a.priority - b.priority
        || a.ticks - b.ticks
        || a.travel - b.travel);
    return targets;
}

/** 目标周围所有能打到它的可走格（半径 1~reach，去掉墙、边界与不可站立建筑）。 */
function attackPositions(room: any, target: any, reach = 3): any[] {
    const terrain: any = Game.map.getRoomTerrain(room.name);
    const positions: any[] = [];
    for (let dx = -ATTACK_RADIUS; dx <= ATTACK_RADIUS; dx++) for (let dy = -ATTACK_RADIUS; dy <= ATTACK_RADIUS; dy++) {
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        if (distance < 1 || distance > reach) continue;
        const x = target.pos.x + dx;
        const y = target.pos.y + dy;
        if (x < EDGE_MIN || x > EDGE_MAX || y < EDGE_MIN || y > EDGE_MAX) continue;
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
        const pos = new RoomPosition(x, y, room.name);
        if (pos.lookFor?.(LOOK_STRUCTURES).some((s: any) => s.structureType === STRUCTURE_RAMPART
            ? !s.my && !s.isPublic : OBSTACLE_OBJECT_TYPES.includes(s.structureType))) continue;
        positions.push(pos);
    }
    return positions;
}

/** 在候选攻击位里挑净掉血最小、路程最近的一个；不安全的位置评分会被顶高。 */
function pickPosition(creep: any, target: any, room: any, towers: any, hostiles: any): any {
    let best: any = null;
    const p = power(creep);
    for (const pos of attackPositions(room, target.structure, p.ranged ? 3 : 1)) {
        // HEAL and ATTACK are mutually exclusive. Budget no self-heal in melee.
        const net = pressure(creep, pos, towers, hostiles)
            + (p.melee && range(pos, target.structure.pos) <= 1 ? p.heal : 0);
        const travel = range(creep.pos, pos);
        const dps = p.ranged + (range(pos, target.structure.pos) <= 1 ? p.melee : 0);
        const totalTicks = travel + Math.ceil(target.structure.hits / dps);
        if (totalTicks > (creep.ticksToLive || CREEP_LIFE_TIME)) continue;
        const hpAfter = creep.hits - Math.max(0, net) * totalTicks;
        const safe = net <= 0
            ? true
            : creep.hits > MIN_ENGAGE_HP && hpAfter > SAFE_MARGIN;
        const score = (safe ? 0 : SCORE_UNSAFE) + Math.max(0, net) * SCORE_NET_WEIGHT + travel;
        if (!best || score < best.score) {
            best = {pos, net, travel, hpAfter, safe, score};
        }
    }
    return best;
}

/** 撤往综合代价最低（路程 × 火力）的出口（找不到就回房中心），并顺手自奶。 */
function retreat(creep: any, room: any, towers: any): void {
    // 站到目标房外按住一段时间：否则普通 raL1 走位下一 tick 又把人拖回塔房，
    // 在边界上来回挨打。
    creep.memory.siegeHold = Game.time + SIEGE_HOLD_TICKS;
    const exits: any[] = room.find(FIND_EXIT);
    const hostiles: any[] = room.getHostileCreeps?.() || room.find(FIND_HOSTILE_CREEPS);
    let target: any;
    let best = Infinity;
    for (const exit of exits) {
        const travel = Math.max(1, range(creep.pos, exit));
        const loss = Math.max(0, pressure(creep, exit, towers, hostiles));
        const cost = travel * (1 + loss);
        if (cost < best) { best = cost; target = exit; }
    }
    if (!target) target = new RoomPosition(ROOM_CENTER, ROOM_CENTER, room.name);
    creep.moveTo(target, {reusePath: 5, maxRooms: 1});
    creep.heal(creep);
}

/** 主判定：接管这只爬这一 tick 的走位/攻击；返回 true 表示已接管。 */
function tick(creep: any, flag: any): boolean {
    if (!creep || !flag) return false;
    if (creep.room.name !== flag.pos.roomName) {
        // 被按住的爬在目标房外等，不每 tick 重新钻进塔区；hold 会过期，
        // 之后（或有援军时）可以再试一次。
        if (creep.memory.siegeHold > Game.time) {
            creep.heal(creep);
            creep.moveTo(new RoomPosition(ROOM_CENTER, ROOM_CENTER, creep.room.name), {reusePath: 10});
            return true;
        }
        return false;
    }
    const room: any = creep.room;
    if (!foreignController(room)) {
        delete creep.memory.siegeHold;
        return false;
    }
    const towers: any[] = hostileTowers(room);
    const hostiles: any[] = room.find(FIND_HOSTILE_CREEPS);
    if (room.controller && room.controller.safeMode) {
        retreat(creep, room, towers);
        return true;
    }
    // Once the battery is down, stop a breakable defender from shooting
    // through the rest of the demolition. Stay out of contact with melee.
    const p = power(creep);
    if (!towers.length && p.ranged) {
        const inRange = hostiles.filter((e: any) => !e.spawning && e.owner?.username !== "lp136"
            && range(creep.pos, e.pos) <= 3 && !e.pos.coverRampart?.()
            && (power(e).ranged || power(e).melee || power(e).heal));
        const focus = inRange.map((e: any) => ({e, score: WarDamageCal.volleyScore(e, p.ranged, hostiles)}))
            .filter((t: any) => t.score > 0).sort((a: any, b: any) => b.score - a.score)[0];
        if (focus && pressure(creep, creep.pos, towers, hostiles) <= 0) {
            creep.rangedAttack(focus.e);
            if (p.heal) creep.heal(creep);
            const melee = inRange.filter((e: any) => power(e).melee && range(creep.pos, e.pos) <= 2);
            if (melee.length) {
                const path = PathFinder.search(creep.pos, melee.map((e: any) => ({pos: e.pos, range: 2})),
                    {flee: true, maxRooms: 1, maxOps: 300}).path;
                if (path.length) creep.move(creep.pos.getDirectionTo(path[0]));
            }
            return true;
        }
    }
    const targets: any[] = feasibleTargets(creep, room);
    if (!targets.length) {
        // 有建筑但一只爬拆不完：撤出房间，别去撞墙/地堡。
        const all: any[] = room.find(FIND_STRUCTURES, {filter: (structure: any) =>
            !structure.my && structure.hits > 0
            && structure.structureType !== STRUCTURE_CONTROLLER});
        if (all.length) {
            retreat(creep, room, towers);
            return true;
        }
        delete creep.memory.siegeHold;
        return false;
    }
    const target: any = targets[0];
    const pick: any = pickPosition(creep, target, room, towers, hostiles);
    if (!pick || !pick.safe) {
        retreat(creep, room, towers);
        return true;
    }
    const dist = range(creep.pos, target.structure.pos);
    if (p.ranged && dist <= 3) creep.rangedAttack(target.structure);
    else if (p.ranged) {
        const guard = hostiles.find((e: any) => !e.spawning && e.owner?.username !== "lp136"
            && range(creep.pos, e.pos) <= 3 && !e.pos.coverRampart?.());
        if (guard) creep.rangedAttack(guard);
    }
    if (p.melee && dist <= 1) creep.attack(target.structure);
    else if (p.heal) creep.heal(creep);
    if (!creep.pos.isEqualTo(pick.pos)) creep.moveTo(pick.pos, {range: 0, reusePath: 5});
    creep.memory.siege = {
        tick: Game.time, target: target.structure.id,
        type: target.structure.structureType, net: pick.net, safe: pick.safe,
    };
    delete creep.memory.siegeHold;
    return true;
}

/** 对外 API：伤害评估、目标筛选、走位挑选、撤退与主判定。 */
const pro: any = {
    foreignController,
    healPower,
    attackPower,
    afterTough,
    towerRawAt,
    creepRawAt,
    pressure,
    feasibleTargets,
    pickPosition,
    retreat,
    tick,
    attackPositions,
};

global.RaL1Siege = pro;

export { pro as raL1Siege };
