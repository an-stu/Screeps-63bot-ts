/**
 * 同分片 NPC 车队拦截 + 跨片/本地 salvage（原 modules/strategy_npcConvoy.js）。
 *
 * 导出的 global：`global.StrategyNpcConvoy`（enabled / watches / recordObservation /
 * exec / execSalvage / execSalvageIntel / execScoutWatch / execLocal），另外保留
 * 跨片的 mission 入口原名：`global.missionFunc.npcConvoySalvageReady`、
 * `global.missionFunc.npcConvoySalvageStage`、`global.missionFunc.npcConvoySalvageAuto`、
 * `global.missionCallBack.npcConvoySalvageReadyAcknowledged`。
 * 挂到引擎原型上的任务入口：`Creep.prototype.npcConvoyIntercept`、
 * `Creep.prototype.npcConvoySalvage`、`Creep.prototype.npcConvoySalvageLocal`。
 *
 * 三块能力都是 opt-in，且都只用「本 tick 的真实视野」，绝不用过期情报：
 *  · 同片拦截：shard2 的 E50S30，observer 看到静止的 system 补给车队才派强化小队；
 *  · 跨片 salvage：shard2 侦察 → shard3 建任务出兵 → 过虫洞抢 5,000 XGH2O 墓碑；
 *  · 本地 salvage：Memory.npcConvoyLocalWatch 里的房间，就近主房派 25C/25M 蹲墓碑。
 */

/** 拦截只在这个分片上生效。 */
const TARGET_SHARD = "shard2";
/** 拦截目标房（虫洞房）。 */
const TARGET_ROOM = "E50S30";
/** 没有观察结果时补看目标房的间隔（tick）。 */
const RECHECK_INTERVAL = 37;
/** CPU 桶低于此值不派兵。 */
const MIN_BUCKET = 6500;
/** 出兵房到目标房允许的最远线性距离。 */
const MAX_ROUTE_ROOMS = 3;
/** 出动门槛：并行孵化 + 实验室强化 + 交火余量（tick）。 */
const LAUNCH_FLOOR = 150 + 200 + 120;
/** 剩余寿命低于此值就回家（tick）。 */
const RETURN_FLOOR = 80;
/** 单一资源的最低可抢量。 */
const MIN_LOOT = 1500;
/** 搬运车用的强化资源。 */
const CARGO_BOOST = "XKH2O";
/** 战斗爬体型。 */
const FIGHTER: any = { tough: [6, "XGHO2"], move: [13, "XZHO2"], ranged_attack: [20, "XKHO2"], heal: [11, "XLHO2"] };
/** 搬运爬体型（25C/25M）。 */
const HAULER: any = { carry: [25, CARGO_BOOST], move: [25] };
/** 用户 2026-12-07：搬运爬体型用 1C1M 交替（[CARRY,MOVE]×N），不用 25C+25M 分组。 */
function haulerBody(count = HAULER.carry[0]): any[] {
    const body: any[] = [];
    for (let i = 0; i < count; i++) body.push(CARRY, MOVE);
    return body;
}

/** 最近一次 observer 对目标房的确认（{room, observerId, tick}）。 */
let visibleBy: any;
/** 下一次补看目标房的 tick。 */
let nextObserve = 0;
/** 市场历史价缓存：resource → {tick, price}。 */
const priceCache: any = Object.create(null);
/** 买单深度缓存：resource → {tick, orders}。 */
const buyDepth: any = Object.create(null);

/** 三开关全开且在本方目标分片时才启用拦截。 */
function enabled(): boolean {
    return Game.shard.name === TARGET_SHARD && isCpuFeatureEnabled("npcConvoy")
        && isCpuFeatureEnabled("combat") && isCpuFeatureEnabled("observer");
}

/** 该房间是不是我们要盯的拦截目标房。 */
function watches(roomName: any): boolean { return roomName === TARGET_ROOM && enabled(); }

/** 房间是否是 RCL8 的自有房。 */
function rcl8(room: any): boolean {
    return !!(room && room.controller && room.controller.my && room.controller.level === 8);
}

/** RCL8 自有房且 observer 可用。 */
function observerReady(room: any): boolean {
    return rcl8(room) && room.observer && room.observer.my && room.observer.isActive();
}

/** 记下 observer 的观察结果，作为下一 tick 唯一合法的决策依据。 */
function recordObservation(room: any, roomName: any, visibleTick: any): void {
    if (watches(roomName) && observerReady(room) && visibleTick === Game.time + 1)
        visibleBy = { room: room.name, observerId: room.observer.id, tick: visibleTick };
}

/**
 * 算出兵房到目标房的路线（含出兵房本身）；自身无 observer、距离过远或路线过长都不派。
 * 路线上优先走我方控制房，其次走每 10 格一条的过道格。
 */
function routeFor(room: any): any {
    if (!observerReady(room) || Game.map.getRoomLinearDistance(room.name, TARGET_ROOM) > MAX_ROUTE_ROOMS) return undefined;
    const route: any = Game.map.findRoute(room.name, TARGET_ROOM, {
        routeCallback(name: any) {
            const visible = Game.rooms[name];
            if (visible?.controller?.my) return 1;
            const coords = /^[WE](\d+)[NS](\d+)$/.exec(name);
            return coords && (+coords[1] % 10 === 0 || +coords[2] % 10 === 0) && !visible?.controller?.owner ? 1 : Infinity;
        },
    });
    if (Array.isArray(route) && route.length > 0 && route.length <= MAX_ROUTE_ROOMS)
        return [room.name, ...route.map((step: any) => step.room)];
    return undefined;
}

/** 切比雪夫距离。 */
function range(a: any, b: any): number { return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)); }

/** 系统账号（portal 事件归属它，不是 "Invader" 阵营）的用户名与 id 兜底。 */
const SYSTEM_USERNAME = "Screeps";
const SYSTEM_USER_ID = "59ce491bd1d0df62f816a8e6";
const SYSTEM_CARGO_NAME = /^creep([a-f\d]{24})_\d+$/;
// 线上环境没有 NPC_CONVOY_RESOURCE 常量（会 ReferenceError），用固定字符串。
const NPC_CONVOY_RESOURCE = "XGH2O";

/** 该爬是否属于系统账号：username 在 API/游戏中可能不可读，所以 id 兜底。 */
function systemOwned(creep: any): boolean {
    const owner = creep && creep.owner;
    return !!owner && (owner.id === SYSTEM_USER_ID || owner.username === SYSTEM_USERNAME);
}

/** 是否为系统补给车队爬的名字（creep<24hex>_n）。 */
function isSystemCargoName(name: any): boolean {
    return SYSTEM_CARGO_NAME.test(String(name || ""));
}

/** 取 NPC 车队的批次 id（creep<24hex>_n 中的 24 位 hex），非系统车队返回 undefined。 */
function convoyGroup(creep: any): any {
    if (!creep || creep.my || !systemOwned(creep)) return undefined;
    return SYSTEM_CARGO_NAME.exec(creep.name)?.[1];
}

/** 房间内的 portal 列表（结构不会变，按房缓存）。 */
function portalPositions(room: any): any[] {
    if (!room._npcConvoyPortals) room._npcConvoyPortals = room.find(FIND_STRUCTURES, { filter: (s: any) => s.structureType === STRUCTURE_PORTAL });
    return room._npcConvoyPortals;
}

/** 房间敌对爬：优先用项目扩展的 getHostileCreeps（内部有缓存）。 */
function hostileCreeps(room: any): any[] { return room.getHostileCreeps ? room.getHostileCreeps() : room.find(FIND_HOSTILE_CREEPS); }

/** 有主 / power creeps / 塔 / 别批次护送队都算危险房。 */
function dangerousRoom(room: any, group: any): boolean {
    return !!(room.controller?.owner || room.find(FIND_HOSTILE_POWER_CREEPS).length
        || room.find(FIND_HOSTILE_STRUCTURES, { filter: (s: any) => s.structureType === STRUCTURE_TOWER }).length
        || hostileCreeps(room).some((e: any) => convoyGroup(e) !== group));
}

/** 某身体部件的强化倍率（没强化按 1）。 */
function boostValue(part: any, action: any): number {
    return (BOOSTS as any)[part.type]?.[part.boost]?.[action] ?? 1;
}

/** 某种身体部件的等效输出（乘强化倍率，只算未受伤的部件）。 */
function power(creep: any, type: any, action: any, base: any): number {
    return creep.body.reduce((v: number, p: any) => v + (p.type === type && p.hits > 0 ? base * boostValue(p, action) : 0), 0);
}

/**
 * 我方小队能否吃下这批货：敌方最坏集火 × 我方护甲后仍在我方治疗量的 98% 以内，
 * 且我方远程输出要超过敌方治疗的 1.25 倍。
 */
function withinCombatBudget(cargo: any, escorts: any[]): boolean {
    const worstIncoming = escorts.reduce((sum: number, e: any) => sum + power(e, ATTACK, "attack", ATTACK_POWER)
        + power(e, RANGED_ATTACK, "rangedAttack", RANGED_ATTACK_POWER), 0);
    const worstHeal = escorts.reduce((sum: number, e: any) => sum + power(e, HEAL, "heal", HEAL_POWER), 0);
    const cargoArmor = cargo.body.reduce((min: number, p: any) => p.type === TOUGH && p.hits > 0 ? Math.min(min, boostValue(p, "damage")) : min, 1);
    const armor = (BOOSTS as any)[TOUGH][FIGHTER.tough[1]].damage;
    return worstIncoming * armor <= FIGHTER.heal[0] * HEAL_POWER * (BOOSTS as any)[HEAL][FIGHTER.heal[1]].heal * 0.98
        && FIGHTER.ranged_attack[0] * RANGED_ATTACK_POWER * (BOOSTS as any)[RANGED_ATTACK][FIGHTER.ranged_attack[1]].rangedAttack * cargoArmor > worstHeal * 1.25;
}

/** Object.fromEntries 的 es2018 等价实现（lib 只到 es2018）。 */
function fromEntries(pairs: any[]): any {
    const out: any = {};
    for (const pair of pairs) out[pair[0]] = pair[1];
    return out;
}

/** 把「部件 → [数量, 强化资源]」展开成孵化用的部件数组。 */
function materialize(spec: any): any[] {
    return Object.entries(spec).reduce((out: any[], entry: any) => out.concat(Array(entry[1][0]).fill(entry[0])), [] as any[]);
}

/** 体型需要的强化矿物量（每部件 LAB_BOOST_MINERAL）。 */
function minerals(spec: any): any {
    return fromEntries(Object.values(spec).filter((v: any) => v[1]).map((v: any) => [v[1], v[0] * LAB_BOOST_MINERAL]));
}

/** 按车数放大强化矿物需求。 */
function scaledMinerals(spec: any, count: any): any {
    return fromEntries(Object.entries(minerals(spec)).map(([r, q]: any) => [r, q * count]));
}

/** 该爬是否已完全按 spec 强化（受伤掉块的部件不计入）。 */
function fullyBoosted(creep: any, spec: any): boolean {
    return Object.entries(spec).every(([type, pair]: any) => {
        const count = pair[0]; const boost = pair[1];
        return creep.body.filter((p: any) => p.type === type && p.hits > 0 && (!boost || p.boost === boost)).length >= count;
    });
}

/** 资源估价：手填 Memory.npcConvoyPrices 优先，否则 7 天成交量加权均价（缓存 1500 tick）。 */
function estimatePrice(resource: any): number {
    const manual = Memory.npcConvoyPrices?.[resource];
    if (Number.isFinite(manual) && manual > 0) return manual;
    const cache = priceCache[resource];
    if (cache && Game.time - cache.tick < 1500) return cache.price;
    const rawHistory: any[] = (global.StrategyMarketPrice?.getHistory
        ? global.StrategyMarketPrice.getHistory(resource)
        : Game.market.getHistory(resource)) || [];
    const entries = rawHistory.slice(-7);
    let n = 0; let sum = 0;
    for (const e of entries) if (e.volume > 0 && e.avgPrice > 0) { n += e.volume; sum += e.volume * e.avgPrice; }
    const price = n ? sum / n : 0;
    priceCache[resource] = { tick: Game.time, price };
    return price;
}

/** 货物估值：手填价优先，否则按买单深度逐档吃（缓存 300 tick）。 */
function estimateLootValue(resource: any, amount: any): number {
    const ownUsePrice = Memory.npcConvoyPrices?.[resource];
    if (Number.isFinite(ownUsePrice) && ownUsePrice > 0) return ownUsePrice * amount;
    let quote = buyDepth[resource];
    if (!quote || Game.time - quote.tick >= 300) {
        const rawOrders: any[] = (global.StrategyMarket?.getAllOrdersCacheList
            ? global.StrategyMarket.getAllOrdersCacheList(resource, ORDER_BUY)
            : Game.market.getAllOrders({ type: ORDER_BUY, resourceType: resource })) || [];
        const orders = rawOrders
            .filter((o: any) => o.price > 0 && (o.remainingAmount ?? o.amount) > 0).sort((a: any, b: any) => b.price - a.price);
        quote = buyDepth[resource] = { tick: Game.time, orders };
    }
    let value = 0;
    for (const order of quote.orders) {
        const quantity = Math.min(amount, order.remainingAmount ?? order.amount);
        value += quantity * order.price;
        amount -= quantity;
        if (amount <= 0) break;
    }
    return value;
}

/**
 * 值不值得出动：车队可能在跑、护送队也可能拦住，所以只按 65% 回收率折算，
 * 并要求收益达到成本的 1.20 倍。
 */
function worthLaunching(resource: any, amount: any, bodies: any[], boost: any): boolean {
    const value = estimateLootValue(resource, amount); const energyPrice = estimatePrice(RESOURCE_ENERGY);
    if (!value || !energyPrice) return false;
    let cost = (bodies.reduce((n: number, body: any) => n + Utils.getBodyEnergyNeed(body), 0)
        + (Object.values(boost) as any[]).reduce((n: number, v: any) => n + v, 0) / LAB_BOOST_MINERAL * LAB_BOOST_ENERGY) * energyPrice;
    for (const [r, qty] of Object.entries(boost) as [string, any][]) {
        const unit = estimatePrice(r);
        if (!unit) return false;
        cost += qty * unit;
    }
    return value * 0.65 >= cost * 1.20;
}

/**
 * 从当前 tick 的实况里挑一批值得打的货：在房内侧、寿命够走到、不在 portal 边、
 * 护送队打不过我们、货物够多且回收价值覆盖成本。
 */
function plan(home: any, room: any, route: any, oldAttempt: any): any {
    if (!route || !home.storage || home.storage.store[RESOURCE_ENERGY] < 50000) return undefined;
    const hostiles = hostileCreeps(room); const portals = portalPositions(room);
    const capacity = HAULER.carry[0] * CARRY_CAPACITY * (BOOSTS as any)[CARRY][CARGO_BOOST].capacity;
    const bodies = [materialize(FIGHTER), haulerBody()];
    const boost = { ...minerals(FIGHTER), ...minerals(HAULER) };
    const cost = bodies.reduce((n: number, b: any) => n + Utils.getBodyEnergyNeed(b), 0);
    if ((home.currentEnergyAvailable ?? home.energyAvailable) < cost
        || home.find(FIND_MY_SPAWNS).filter((s: any) => !s.spawning && s.isActive() && !home.spawnedMap?.[s.id]).length < 2) return undefined;
    for (const cargo of hostiles) {
        const group = convoyGroup(cargo);
        if (!group || group === oldAttempt || !cargo.store || !cargo.body.some((b: any) => b.type === CARRY)
            || !Number.isFinite(cargo.ticksToLive) || cargo.ticksToLive < LAUNCH_FLOOR + (route.length - 1) * 50
            || Math.min(cargo.pos.x, cargo.pos.y, 49 - cargo.pos.x, 49 - cargo.pos.y) < 6
            || portals.some((p: any) => range(cargo.pos, p.pos) <= 5) || dangerousRoom(room, group)
            || !withinCombatBudget(cargo, hostiles)) continue;
        const resource = Object.keys(cargo.store).filter((r: string) => cargo.store[r] >= MIN_LOOT).sort((a: string, b: string) => cargo.store[b] - cargo.store[a])[0];
        if (resource && worthLaunching(resource, Math.min(cargo.store[resource], capacity), bodies, boost)
            && StationLab.boostAble(home, boost)) return { cargo, group, resource, bodies };
    }
    return undefined;
}

/** 拦截调度：优先用本 tick 的 observer 结果，没有就定期让 observer 补看一眼目标房。 */
function exec(): void {
    if (!enabled()) return;
    let state = Memory.npcConvoy;
    const op = state?.op;
    if (op) {
        if (Game.time - op.start < 5 || Game.creeps[op.fighter] || Game.creeps[op.hauler]) return;
        delete state.op;
    }
    if (MIN_CPU || (global.isSaveCpu !== false && Game.cpu.bucket < MIN_BUCKET)) return;
    if (visibleBy?.tick === Game.time) {
        const home = Game.rooms[visibleBy.room]; const room = Game.rooms[TARGET_ROOM];
        const attempt = state?.until > Game.time ? state.attempted : undefined;
        if (room && observerReady(home) && (home.observer as any)?.id === visibleBy.observerId) {
            const route = routeFor(home); const p = plan(home, room, route, attempt);
            if (p) {
                state = Memory.npcConvoy || (Memory.npcConvoy = {});
                state.op = { start: Game.time, route, group: p.group, target: p.cargo.id, resource: p.resource, deadline: Game.time + p.cargo.ticksToLive - 20 };
                state.attempted = p.group;
                state.until = Game.time + p.cargo.ticksToLive + 50;
                const task = (kind: any, spec: any): any[] => [UtilsTask.taskData("npcConvoyIntercept", undefined, { kind, group: p.group, route }), ...StationLab.generatorBoostResTask(minerals(spec), home)];
                state.op.fighter = StationHive.trySpawn(home, home.name, p.bodies[0], "npcConvoy", task("fighter", FIGHTER));
                if (state.op.fighter) state.op.hauler = StationHive.trySpawn(home, home.name, p.bodies[1], "npcConvoy", task("hauler", HAULER));
                if (!state.op.hauler) state.op.returning = true;
                return;
            }
        }
    }
    // observer 的常规轮转结果同样算数；轮转漏了这个房就补一次优先扫描（不在合法分片绝不补）。
    if (Game.time < nextObserve) return;
    nextObserve = Game.time + RECHECK_INTERVAL;
    const home = (Object.values(Game.rooms) as any[]).filter(observerReady).sort((a: any, b: any) =>
        Game.map.getRoomLinearDistance(a.name, TARGET_ROOM) - Game.map.getRoomLinearDistance(b.name, TARGET_ROOM)).find((r: any) => routeFor(r));
    if (home) StationObserver.requestRoom(TARGET_ROOM, home.name, true);
}

/** 把房间里的 portal 格子标成不可通行。 */
function avoidPortals(room: any, matrix: any): any {
    for (const p of portalPositions(room)) matrix.set(p.pos.x, p.pos.y, 255);
    return matrix;
}

/** 单房内移动：避开 portal，限 1 房、600 ops、路径复用 3 tick。 */
function moveLocal(creep: any, target: any, rangeGoal: any): void {
    creep.moveTo(target, {
        range: rangeGoal, maxRooms: 1, maxOps: 600, reusePath: 3,
        costCallback: (name: any, matrix: any) => avoidPortals(creep.room, matrix),
    });
}

/** 被近战贴身或被远程压制时先躲；返回 0 无需躲、-1 无路可躲、1 已让路。 */
function dodge(creep: any, enemies: any[], waitingForPickup: any): number {
    const threats = enemies.filter((e: any) => (e.getActiveBodyparts(ATTACK) > 0 && creep.pos.inRangeTo(e, 2))
        || (waitingForPickup && e.getActiveBodyparts(RANGED_ATTACK) > 0 && creep.pos.inRangeTo(e, 3)));
    if (!threats.length) return 0;
    const flee = PathFinder.search(creep.pos, threats.map((e: any) => ({ pos: e.pos, range: waitingForPickup ? 4 : 3 })), {
        flee: true, maxRooms: 1, maxOps: 400,
        roomCallback: () => avoidPortals(creep.room, new PathFinder.CostMatrix()),
    });
    if (!flee.path.length) return -1;
    creep.move(creep.pos.getDirectionTo(flee.path[0]));
    return 1;
}

/** 沿 route 前进/后退一房，到边缘后 move 到下一房；返回是否还在路上。 */
function followRoute(creep: any, route: any[], direction: any): boolean {
    const index = route.indexOf(creep.room.name); const next = index >= 0 && route[index + direction];
    if (!next) return false;
    const exit = Game.map.findExit(creep.room.name, next);
    if (exit < 0) return false;
    const edge = creep.pos.findClosestByRange(exit);
    if (!edge) return false;
    if (creep.pos.isEqualTo(edge)) creep.move(exit);
    else moveLocal(creep, edge, 0);
    return true;
}

/** 回家：本 shard 还没回来就顺 route 反向走；回出兵房后卸货，卸空即回收。 */
function returnHome(creep: any, task: any): void {
    if (Game.shard.name !== TARGET_SHARD) return; // 绝不用 portal 追人或回家
    if (creep.room.name !== task.route[0]) { followRoute(creep, task.route, -1); return; }
    if (!creep.store.isEmpty()) {
        const target = [creep.room.storage, creep.room.terminal].find((s: any) => s?.my && s.store.getFreeCapacity() > 0);
        const resource = Object.keys(creep.store).find((r: string) => creep.store[r] > 0);
        if (target && resource && creep.transfer(target, resource) === ERR_NOT_IN_RANGE) moveLocal(creep, target, 1);
        return;
    }
    creep.popTask().addTask(UtilsTask.taskData("recycleCreep"));
}

/** 车队消失后找墓碑：最近 15 tick 的最后射击点上有「新出现」的 container 才算抢到。 */
function inspectLoot(op: any, room: any): any {
    const shot = op.lastShot;
    if (!shot || Game.time - shot.tick > 15) return undefined;
    return room.lookForAt(LOOK_STRUCTURES, shot.x, shot.y).find((s: any) => s.structureType === STRUCTURE_CONTAINER
        && !shot.previous.includes(s.id) && s.store?.[op.resource] > 0);
}

/** 拦截爬主循环：先自愈/强化，再按 route 抵进，掉血、危险或过期立即回家。 */
(Creep.prototype as any).npcConvoyIntercept = function (this: any): void {
    const task = this.lastTask(); const op = Memory.npcConvoy?.op;
    if (task.kind === "fighter" && this.hits < this.hitsMax) this.heal(this);
    if (!op || op.group !== task.group || op.returning || !enabled() || !rcl8(Game.rooms[task.route[0]])
        || MIN_CPU || this.ticksToLive <= RETURN_FLOOR + 50 * (task.route.length - 1)) {
        if (op?.group === task.group) op.returning = true;
        return returnHome(this, task);
    }
    const isFighter = task.kind === "fighter";
    if (!fullyBoosted(this, isFighter ? FIGHTER : HAULER)) { op.returning = true; return returnHome(this, task); }
    if (Game.time >= op.deadline && !op.loot) { op.returning = true; return returnHome(this, task); }
    const lastSafe = task.route[task.route.length - 2];
    if (!isFighter) {
        if (!this.store.isEmpty()) { op.returning = true; return returnHome(this, task); }
        if (!op.loot && !Game.creeps[op.fighter] && Game.time - op.start >= 5) { op.returning = true; return returnHome(this, task); }
        if (this.room.name === lastSafe) op.staged = true;
        const targetRoom = Game.rooms[TARGET_ROOM];
        if (!op.loot || !targetRoom || hostileCreeps(targetRoom).length || dangerousRoom(targetRoom, op.group)) {
            if (this.room.name === TARGET_ROOM) { op.returning = true; return returnHome(this, task); }
            if (!op.staged) followRoute(this, task.route, 1);
            return;
        }
        if (this.room.name !== TARGET_ROOM) { followRoute(this, task.route, 1); return; }
        const stash: any = Game.getObjectById(op.loot);
        if (!stash || stash.structureType !== STRUCTURE_CONTAINER || !(stash.store?.[op.resource] > 0)) { op.returning = true; return; }
        if (this.withdraw(stash, op.resource) === ERR_NOT_IN_RANGE) moveLocal(this, stash, 1);
        return;
    }
    if (!op.hauler || !Game.creeps[op.hauler]) { if (Game.time - op.start >= 5) op.returning = true; return; }
    if (this.room.name !== TARGET_ROOM) { if (op.staged) followRoute(this, task.route, 1); return; }
    const room = this.room;
    if (this.hits < this.hitsMax * 0.65 || dangerousRoom(room, op.group)) { op.returning = true; return returnHome(this, task); }
    const cargo: any = Game.getObjectById(op.target);
    if (!cargo || cargo.pos.roomName !== TARGET_ROOM) {
        if (!op.loot) op.loot = inspectLoot(op, room)?.id;
        if (!op.loot || !Game.getObjectById(op.loot) || Game.time > op.deadline + 120) op.returning = true;
        else if (dodge(this, hostileCreeps(room), true) < 0) op.returning = true;
        return;
    }
    const enemies = hostileCreeps(room);
    if (convoyGroup(cargo) !== op.group || !withinCombatBudget(cargo, enemies)) { op.returning = true; return returnHome(this, task); }
    if (this.pos.inRangeTo(cargo, 3) && this.rangedAttack(cargo) === OK) {
        op.lastShot = {
            tick: Game.time, x: cargo.pos.x, y: cargo.pos.y,
            previous: cargo.pos.lookFor(LOOK_STRUCTURES).filter((s: any) => s.structureType === STRUCTURE_CONTAINER).map((s: any) => s.id),
        };
    }
    const moved = dodge(this, enemies, false);
    if (moved < 0) { op.returning = true; return returnHome(this, task); }
    if (!moved && !this.pos.inRangeTo(cargo, 3)) moveLocal(this, cargo, 3);
};

// ── 跨片 salvage：shard3 出兵 → 过虫洞 → shard2 抢 5,000 XGH2O 墓碑 ──────────
/** 出兵分片。 */
const SALVAGE_ORIGIN = "shard3";
/** 抢货分片。 */
const SALVAGE_TARGET = "shard2";
/**
 * 跨虫洞 salvage 路线档案（用户 2026-12-06 增加 E50S20）。
 * `Memory.npcConvoySalvageProfileRoom` 选当前目标房（缺省 E40S30），两片都要设。
 * 档案：home=出兵房、route=shard3 侧到虫洞房的路线、out=shard3 侧入口虫洞、
 * back=shard2 侧回程虫洞、wait=入口虫洞旁待命格（shard3 侧房间内）。
 */
const SALVAGE_PROFILES: { [room: string]: any } = {
    E40S30: {
        room: "E40S30", home: "E41S32",
        route: ["E41S32", "E40S32", "E40S31", "E40S30"],
        out: { shard: SALVAGE_ORIGIN, roomName: "E40S30", x: 14, y: 8 },
        back: { shard: SALVAGE_TARGET, roomName: "E40S30", x: 30, y: 37 },
        wait: [[11, 11], [10, 12], [12, 11], [11, 12]],
    },
    // shard3 E53S21(RCL8) → 虫洞 (22,5) → shard2 E50S20；回程虫洞坐标见 back。
    E50S20: {
        room: "E50S20", home: "E53S21",
        route: ["E53S21", "E53S20", "E52S20", "E51S20", "E50S20"],
        out: { shard: SALVAGE_ORIGIN, roomName: "E50S20", x: 22, y: 5 },
        back: { shard: SALVAGE_TARGET, roomName: "E50S20", x: 4, y: 15 },
        wait: [[19, 5], [20, 4], [20, 6], [21, 4], [21, 6]],
    },
};
const SALVAGE_DEFAULT_ROOM = "E40S30";
/** 当前生效的档案字段（由 applySalvageProfile 按 Memory 切换）。 */
let SALVAGE_ROOM = "E40S30";
let SALVAGE_HOME = "E41S32";
let SALVAGE_ROUTE: any[] = SALVAGE_PROFILES.E40S30.route;
let SALVAGE_OUT: any = SALVAGE_PROFILES.E40S30.out;
let SALVAGE_BACK: any = SALVAGE_PROFILES.E40S30.back;
let SALVAGE_WAIT: any[] = SALVAGE_PROFILES.E40S30.wait;

/** 按 `Memory.npcConvoySalvageProfileRoom` 切换当前 salvage 目标（缺省 E40S30）。 */
function applySalvageProfile(): any {
    const name = (Memory as any).npcConvoySalvageProfileRoom || SALVAGE_DEFAULT_ROOM;
    const profile = SALVAGE_PROFILES[name] || SALVAGE_PROFILES[SALVAGE_DEFAULT_ROOM];
    SALVAGE_ROOM = profile.room;
    SALVAGE_HOME = profile.home;
    SALVAGE_ROUTE = profile.route;
    SALVAGE_OUT = profile.out;
    SALVAGE_BACK = profile.back;
    SALVAGE_WAIT = profile.wait;
    return profile;
}
/** 剩余寿命低于此值必须回程（tick）。 */
const SALVAGE_RETURN_TTL = 220;
/** 墓碑落地宽限（tick）。 */
const SALVAGE_LOOT_GRACE = 12;
/** stage 情报的有效期（ms）与重发间隔（tick）。 */
const SALVAGE_STAGE_MAX_AGE_MS = 90000;
const SALVAGE_STAGE_REFRESH = 12;
/** scout 报 stage 前要求场面稳定多少 tick。 */
const SALVAGE_STABLE_TICKS = 4;
/**
 * 自动任务的提前量：实测 4 只 25C/25M 要 3 spawn 两轮 300 tick，加上强化/行军/过洞
 * 约 250 tick，650 留 100 tick 余量；900 会让强化车在无主房空等太久。
 */
const SALVAGE_AUTO_LEAD = 650;
/** 无视野时申请 observer 的间隔、扫描周期与 intel 重发间隔。 */
const SALVAGE_INTEL_INTERVAL = 37;
const SALVAGE_INTEL_SCAN = 3;
const SALVAGE_INTEL_RESEND = 300;
/** 剩余寿命低于此值的车队不值得跨片跑（tick）。 */
const SALVAGE_INTEL_MIN_TTL = 250;
/** scouter 补派失败后的重试间隔（tick）。 */
const SCOUT_WATCH_RETRY = 50;

/**
 * scouter 补视野（用户 2026-11-29 / 11-30）：E40S30 / E50S30 是虫洞房，shard2 的
 * observer 还没建，先用 1-MOVE scouter 维持视野；observer 一旦可见就完全交给它。
 */
const SCOUT_WATCH_ROOMS = [
    { room: "E40S30", home: "E41S29", x: 25, y: 25 },
    { room: "E50S30", home: "E51S29", x: 25, y: 25 },
    // 用户 2026-12-06：shard2/E50S20 是另一条跨虫洞 salvage 路线，shard2 的
    // observer 看不到（E34S29 距离 16），用 1-MOVE scouter 维持视野供 intel 扫描。
    { room: "E50S20", home: "E48S19", x: 25, y: 25 },
];

/** 模块级状态：下次申请 salvage observer / 扫描 intel 的 tick。 */
let nextSalvageObserver = 0;
let nextSalvageIntel = 0;

/** scouter 补视野：有视野（observer 或健康 scouter）就不派，快老死才补一只。 */
function execScoutWatch(): void {
    if (Game.shard.name !== TARGET_SHARD || !isCpuFeatureEnabled("scouter")) return;
    const state = Memory.npcConvoyScout || (Memory.npcConvoyScout = {});
    for (const watch of SCOUT_WATCH_ROOMS) {
        const home = Game.rooms[watch.home];
        if (!home || !home.my || !home.spawn || !home.spawn.length) continue;
        const prev = state[watch.room];
        const tracked = prev && typeof prev === "object" ? prev.name : undefined;
        const tracker = tracked && Game.creeps[tracked];
        if (Game.rooms[watch.room]) {
            // 有视野：observer 已覆盖，或 scouter 还健康，都不用再派
            if (!tracker || (tracker.ticksToLive || 0) > 60) continue;
        } else if (tracker) continue;
        const lastTick = prev && typeof prev === "object" ? prev.tick : Number(prev);
        if (Number.isFinite(lastTick) && Game.time - lastTick < SCOUT_WATCH_RETRY) continue;
        // observer 能看就不用常驻 scouter（用户 2026-12-06）：E40S30 已在 E34S29
        // 观测者的 10 房范围内，观测轮转看到 NPC 小队时 execSalvageIntel 照常
        // 投递 intel、由 shard3 建对应搬运任务。没有 observer 覆盖的房间
        // （如 E50S30）继续用 1-MOVE scouter。
        if (typeof StationObserver !== "undefined" && StationObserver.requestRoom
            && StationObserver.requestRoom(watch.room, watch.home, true)) {
            state[watch.room] = { tick: Game.time, observer: true };
            continue;
        }
        // 空闲 spawn + 够付 50 能量才试：失败会置 spawnFailure，挡掉本 tick 后续孵化
        if (home.getEnergyAvailable() < 50) continue;
        if (!home.spawn.some((e: any) => !e.spawning && (home.level === 8 || e.isActive()))) continue;
        const task = UtilsTask.taskOutView("scoutwatch:" + watch.room, watch.room, watch.x, watch.y, "goToPop");
        home.spawnFailure = false;
        const name = StationHive.trySpawn(home, home.name, [MOVE], "scouter", [task]);
        if (name) state[watch.room] = { tick: Game.time, name };
    }
}

/**
 * 从可见房间里提取最值得回收的一批：同组、静止、有 CARRY 与货物、寿命够长。
 * 只返回一份 intel；deathTick 用本 shard 时钟，虫洞两端各自换算。
 */
function convoyIntel(room: any): any {
    const groups: any = Object.create(null);
    for (const creep of hostileCreeps(room)) {
        const id = convoyGroup(creep);
        if (!id || !creep.store || !creep.body.some((b: any) => b.type === CARRY && b.hits > 0)) continue;
        if (!Number.isFinite(creep.ticksToLive) || creep.ticksToLive <= 0) continue;
        const used = creep.store.getUsedCapacity ? creep.store.getUsedCapacity() : 0;
        if (!used) continue;
        const g = groups[id] || (groups[id] = { id, cargo: [], totals: Object.create(null), ttl: 0 });
        g.cargo.push(creep);
        g.ttl = Math.max(g.ttl, creep.ticksToLive);
        for (const r of Object.keys(creep.store)) {
            if (creep.store[r] > 0) g.totals[r] = (g.totals[r] || 0) + creep.store[r];
        }
    }
    let best: any;
    for (const g of Object.values(groups) as any[]) {
        if (!g.cargo.length || g.ttl < SALVAGE_INTEL_MIN_TTL || dangerousRoom(room, g.id)) continue;
        const resource = Object.keys(g.totals).sort((a: string, b: string) => g.totals[b] - g.totals[a])[0];
        if (!resource) continue;
        const cargo = g.cargo.filter((c: any) => (c.store[resource] || 0) >= MIN_LOOT)
            .sort((a: any, b: any) => (b.store[resource] || 0) - (a.store[resource] || 0))
            .slice(0, SALVAGE_WAIT.length);
        if (!cargo.length) continue;
        const amount = cargo.reduce((n: number, c: any) => n + c.store[resource], 0);
        if (!worthLaunching(resource, amount, cargo.map(() => haulerBody()), scaledMinerals(HAULER, cargo.length))) continue;
        const intel = {
            id: g.id, shard: SALVAGE_TARGET, tick: Game.time, deathTick: Game.time + g.ttl,
            deathTicks: fromEntries(cargo.map((c: any) => [c.name, Game.time + c.ticksToLive])),
            ttl: g.ttl, resource, cargo: cargo.map((c: any) => c.name),
            amounts: fromEntries(cargo.map((c: any) => [c.name, c.store[resource]])),
        };
        if (!best || intel.ttl < best.ttl) best = intel;
    }
    return best;
}

/** 发布 salvage intel：同一个 id + resource + deathTick + cargo 在 300 tick 内不重发。 */
function publishSalvageIntel(intel: any): void {
    const sent = Memory.npcConvoyIntel || (Memory.npcConvoyIntel = {});
    const last = sent[intel.id];
    if (last && last.resource === intel.resource && last.deathTick === intel.deathTick
        && last.cargo.join() === intel.cargo.join()
        && Game.time - last.tick < SALVAGE_INTEL_RESEND) return;
    for (const id of Object.keys(sent)) {
        if (Game.time - (sent[id].tick || 0) > 3000) delete sent[id];
    }
    sent[intel.id] = {
        tick: Game.time, deathTick: intel.deathTick,
        resource: intel.resource, cargo: intel.cargo,
    };
    ManagerCrossShard.addCrossShardRequest(SALVAGE_ORIGIN,
        { func: "npcConvoySalvageAuto", data: intel },
        "npcConvoySalvageAuto:" + intel.id + ":" + Game.time);
}

/**
 * shard2 侧侦察：房间有视野（scouter/observer/过洞的回收爬）就扫描并投递 intel，
 * 没有视野就向任意可用 observer 申请观测（有了 observer 自动切换）。
 */
function execSalvageIntel(): void {
    applySalvageProfile();
    // 回收不依赖同片拦截开关（shard2 上 npcConvoy 是 opt-in，默认关）；
    // 只要开了跨片通道就能自动建任务。
    if (Game.shard.name !== SALVAGE_TARGET || MIN_CPU
        || !isCpuFeatureEnabled("crossShard")
        || !global.ManagerCrossShard) return;
    const room = Game.rooms[SALVAGE_ROOM];
    if (!room) {
        if (Game.time < nextSalvageObserver) return;
        nextSalvageObserver = Game.time + SALVAGE_INTEL_INTERVAL;
        const home = (Object.values(Game.rooms) as any[]).filter(observerReady)
            .sort((a: any, b: any) => Game.map.getRoomLinearDistance(a.name, SALVAGE_ROOM)
                - Game.map.getRoomLinearDistance(b.name, SALVAGE_ROOM))[0];
        if (home && global.StationObserver) StationObserver.requestRoom(SALVAGE_ROOM, home.name, true);
        return;
    }
    if (Game.time < nextSalvageIntel) return;
    nextSalvageIntel = Game.time + SALVAGE_INTEL_SCAN;
    const intel = convoyIntel(room);
    if (intel) publishSalvageIntel(intel);
}

/** 敌方爬的危险半径：远程 4 格、近战 2 格、无武器 0。 */
function salvageDamageBuffer(creep: any): number {
    if (creep.getActiveBodyparts(RANGED_ATTACK) > 0) return 4;
    return creep.getActiveBodyparts(ATTACK) > 0 ? 2 : 0;
}

/**
 * 每 tick 的战场快照（按房间缓存）。2026-11-30 实测：护送队不会主动攻击没有攻击性
 * 的爬（1-MOVE scout 贴身站 22+ tick 满血），所以健康的护送队不算威胁、可以贴墓碑；
 * 一旦 convoy 里有成员掉血说明已开战，立刻恢复避让。
 */
function salvageField(room: any, task: any): any {
    const cache = room._salvageField;
    if (cache?.tick === Game.time && cache.id === task.id) return cache;
    const hostiles = hostileCreeps(room);
    const convoy = hostiles.filter((c: any) => convoyGroup(c) === task.id);
    const engaged = convoy.some((c: any) => c.hits < c.hitsMax);
    const threats = hostiles.map((c: any) => ({ pos: c.pos, range: salvageDamageBuffer(c), expected: convoy.includes(c) }))
        .filter((t: any) => t.range && (!t.expected || engaged));
    // 无武装外来者会抢货但打不了我们；它们占的格子仍然封掉。
    const blocked = !!(room.controller?.owner || room.find(FIND_HOSTILE_POWER_CREEPS).length
        || room.find(FIND_HOSTILE_STRUCTURES, { filter: (s: any) => s.structureType === STRUCTURE_TOWER }).length
        || threats.some((t: any) => !t.expected));
    const cargo = convoy.filter((c: any) => task.cargo.includes(c.name) && c.store?.[task.resource] > 0);
    return room._salvageField = { tick: Game.time, id: task.id, blocked, engaged, convoy, threats, cargo };
}

/** 该位置是否被任一威胁的半径覆盖。 */
function salvageThreatened(field: any, pos: any): boolean {
    return field.threats.some((t: any) => range(t.pos, pos) <= t.range);
}

/** 生成安全通行矩阵（按 field 缓存）：墙/非我方 rampart/爬/威胁半径全部封死。 */
function salvageSafeMatrix(room: any, field: any): any {
    if (field.matrix) return field.matrix;
    const matrix = avoidPortals(room, new PathFinder.CostMatrix());
    for (const s of room.find(FIND_STRUCTURES)) {
        if (OBSTACLE_OBJECT_TYPES.includes(s.structureType)
            || (s.structureType === STRUCTURE_RAMPART && !s.my && !s.isPublic)) matrix.set(s.pos.x, s.pos.y, 255);
    }
    for (const c of room.find(FIND_CREEPS)) matrix.set(c.pos.x, c.pos.y, 255);
    for (const t of field.threats) {
        for (let x = Math.max(t.pos.x - t.range, 0); x <= Math.min(t.pos.x + t.range, 49); x++)
            for (let y = Math.max(t.pos.y - t.range, 0); y <= Math.min(t.pos.y + t.range, 49); y++) matrix.set(x, y, 255);
    }
    return field.matrix = matrix;
}

/** 在安全矩阵里找一条到 goals 的路；路不完整或踩到封死格就放弃。 */
function salvageSearch(room: any, field: any, start: any, goals: any[]): any {
    if (!goals.length) return undefined;
    const matrix = salvageSafeMatrix(room, field);
    const result = PathFinder.search(start, goals, {
        maxRooms: 1, maxOps: 700, plainCost: 2, swampCost: 5,
        roomCallback: (name: any) => name === room.name ? matrix : false,
    });
    if (!result.incomplete && result.path.every((p: any) => matrix.get(p.x, p.y) < 255)) return result.path;
    return undefined;
}

/** 找贴身位：先看邻格，没有安全路才逐圈外扩到 5 格（scout 至少 2 格）。 */
function salvageNearCargo(room: any, field: any, start: any, cargo: any, scout: any = false): any {
    if (salvageThreatened(field, start)) return undefined;
    let matrix: any; let terrain: any;
    const minRange = scout ? 2 : 1;
    const onPortal = portalPositions(room).some((p: any) => range(p.pos, start) === 0);
    for (let distance = minRange; distance <= 5; distance++) {
        if (!onPortal && range(start, cargo.pos) >= minRange && range(start, cargo.pos) <= distance) return [];
        matrix ??= salvageSafeMatrix(room, field);
        terrain ??= Game.map.getRoomTerrain(room.name);
        const goals: any[] = [];
        for (let x = Math.max(1, cargo.pos.x - distance); x <= Math.min(48, cargo.pos.x + distance); x++) {
            for (let y = Math.max(1, cargo.pos.y - distance); y <= Math.min(48, cargo.pos.y + distance); y++) {
                if (range({ x, y }, cargo.pos) < minRange || matrix.get(x, y) >= 255 || terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
                goals.push({ pos: new RoomPosition(x, y, room.name), range: 0 });
            }
        }
        const path = salvageSearch(room, field, start, goals);
        if (path) return path;
    }
    return undefined;
}

/** 按路径走第一步（空路径不动）。 */
function salvageMoveStep(creep: any, path: any): void {
    if (path?.length) creep.move(creep.pos.getDirectionTo(path[0]));
}

/** 把爬停到 cargo 旁边：zone 不变且已到位就不重新寻路。 */
function salvagePark(creep: any, task: any, field: any, cargo: any, scout: any = false): boolean {
    const zone = `${cargo.name}:${cargo.pos.x}:${cargo.pos.y}:` + field.threats.map((t: any) => `${t.pos.x}/${t.pos.y}/${t.range}`).join(";");
    const park = task.stagePark;
    if (park?.zone === zone && range(creep.pos, park) === 0) return true;
    const path = salvageNearCargo(creep.room, field, creep.pos, cargo, scout);
    if (!path) return false;
    const destination = path[path.length - 1] || creep.pos; // 源用 path.at(-1)，lib 只到 es2018
    task.stagePark = { zone, x: destination.x, y: destination.y };
    salvageMoveStep(creep, path);
    return true;
}

/** 当前位置被威胁覆盖时先逃一格；返回是否处理过（无需处理返回 false）。 */
function salvageAvoidDanger(creep: any, field: any): boolean {
    if (!salvageThreatened(field, creep.pos)) return false;
    const matrix = salvageSafeMatrix(creep.room, field);
    const result = PathFinder.search(creep.pos, field.threats.map((t: any) => ({ pos: t.pos, range: t.range + 1 })),
        { flee: true, maxRooms: 1, maxOps: 450, roomCallback: () => matrix });
    const step = result.path[0];
    if (step && matrix.get(step.x, step.y) < 255) salvageMoveStep(creep, [step]);
    return true;
}

/** stage 情报是否是「刚刚」观测的（跨 shard 传输有延迟，过期就作废）。 */
function salvageStageCurrent(data: any): boolean {
    const age = Date.now() - data?.observedAt;
    return age >= 0 && age <= SALVAGE_STAGE_MAX_AGE_MS;
}

/** shard3 侧接收 stage 通报：校验 id/shard/tick/slots 后写进 cfg.stageHint。 */
function salvageStageReceived(data: any): boolean {
    const cfg = Memory.npcConvoySalvage;
    if (Game.shard.name !== SALVAGE_ORIGIN || !cfg || cfg.id !== data?.id || data.shard !== SALVAGE_TARGET
        || !Number.isSafeInteger(data.tick) || data.tick >= cfg.deathTick || !salvageStageCurrent(data)
        || !Array.isArray(data.slots) || !data.slots.length || data.slots.some((s: any) => !cfg.cargo.includes(s))) return false;
    if (!cfg.stageHint || data.tick > cfg.stageHint.tick)
        cfg.stageHint = { tick: data.tick, observedAt: data.observedAt, slots: data.slots };
    return true;
}

/** scout 侧：车队场面稳定 SALVAGE_STABLE_TICKS tick 后，定期把可蹲的 slot 发回 shard3。 */
function salvageScoutStage(creep: any, task: any, field: any): void {
    const sample = field.convoy.map((c: any) => `${c.name}:${c.pos.x}:${c.pos.y}:${salvageDamageBuffer(c)}`).sort().join(";");
    if (task.stageSample !== sample) {
        task.stageSample = sample;
        task.stageSince = Game.time;
        return;
    }
    if (Game.time - task.stageSince < SALVAGE_STABLE_TICKS) return;
    const cargo = field.cargo[0];
    if (!cargo) return;
    if (Game.time < task.deathTick && Game.time - (task.stagePublished ?? -Infinity) >= SALVAGE_STAGE_REFRESH) {
        const back = portalPositions(creep.room).find((p: any) => p.pos.x === SALVAGE_BACK.x
            && p.pos.y === SALVAGE_BACK.y && p.destination?.shard === SALVAGE_ORIGIN);
        if (!back || (Number.isFinite(back.ticksToDecay)
            && back.ticksToDecay <= task.deathTick - Game.time + SALVAGE_RETURN_TTL)) return;
        const landing = back.pos;
        const slots = field.cargo.filter((c: any) => salvageNearCargo(creep.room, field, landing, c)).map((c: any) => c.name);
        task.stagePublished = Game.time;
        if (slots.length) ManagerCrossShard.addCrossShardRequest(SALVAGE_ORIGIN, {
            func: "npcConvoySalvageStage",
            data: { id: task.id, shard: SALVAGE_TARGET, tick: Game.time, observedAt: Date.now(), slots },
        }, `npcConvoySalvageStage:${task.id}:${Game.time}`);
    }
    salvagePark(creep, task, field, cargo, true);
}

/** 房里属于本任务的墓碑（cargo 名单内且还有目标资源）。 */
function salvageLoot(room: any, task: any): any[] {
    return room.find(FIND_TOMBSTONES).filter((t: any) => task.cargo.includes(t.creep?.name)
        && t.store?.[task.resource] > 0);
}

/** shard3 侧接收 ready 通报：确认所有 cargo 都过期后才开抢。 */
function salvageReady(data: any): boolean {
    const cfg = Memory.npcConvoySalvage;
    if (Game.shard.name !== SALVAGE_ORIGIN || !cfg || cfg.id !== data?.id
        || data.shard !== SALVAGE_TARGET || !(data.tick >= cfg.deathTick)
        || !Array.isArray(data.available) || !data.available.length
        || data.available.some((name: any) => !cfg.cargo.includes(name))) return false;
    if (!cfg.ready) cfg.ready = { tick: data.tick, seenAt: Game.time, available: data.available };
    return true;
}

/** shard2 侧 scout 收到 ready 回执：打标记，本 tick 之后就可以自杀。 */
function salvageReadyAcknowledged(request: any): void {
    const data = request?.data;
    if (Game.shard.name !== SALVAGE_TARGET || !data?.scout) return;
    const task = Game.creeps[data.scout]?.lastTask();
    if (task?.taskName === "npcConvoySalvage" && task.slot === "scout"
        && task.id === data.id && task.readySent !== undefined) task.readyAcknowledged = true;
}

/** Memory.npcConvoySalvage 的合法性校验（id 格式、cargo 名单、时钟字段齐备）。 */
function validSalvage(cfg: any): boolean {
    return !!(cfg && typeof cfg.id === "string" && /^[a-f\d]{24}$/.test(cfg.id)
        && Number.isSafeInteger(cfg.deathTick) && Number.isSafeInteger(cfg.launchUntil)
        && typeof cfg.resource === "string" && Array.isArray(cfg.cargo)
        && cfg.cargo.length > 0 && cfg.cargo.length <= SALVAGE_WAIT.length
        && new Set<any>(cfg.cargo).size === cfg.cargo.length
        && cfg.cargo.every((n: any) => typeof n === "string" && n.startsWith("creep" + cfg.id + "_")));
}

/** intel 合法性校验（字段齐备、货名与车队 id 对应、死亡 tick 精确）。 */
function validSalvageIntel(data: any): boolean {
    return !!(data && typeof data.id === "string" && /^[a-f\d]{24}$/.test(data.id)
        && data.shard === SALVAGE_TARGET && typeof data.resource === "string" && data.resource
        && Number.isSafeInteger(data.tick) && Number.isSafeInteger(data.deathTick)
        && data.deathTick > data.tick
        && Array.isArray(data.cargo) && data.cargo.length > 0
        && data.cargo.length <= SALVAGE_WAIT.length
        && new Set<any>(data.cargo).size === data.cargo.length
        && data.cargo.every((n: any) => typeof n === "string" && n.startsWith("creep" + data.id + "_"))
        && (!data.deathTicks || data.cargo.every((n: any) => Number.isSafeInteger(data.deathTicks[n]))));
}

/** 任务是否已经收尾（所有 slot 都记了 finished）。 */
function salvageMissionDone(cfg: any): boolean {
    return !!(cfg && cfg.ready && Array.isArray(cfg.cargo)
        && cfg.cargo.every((slot: any) => cfg.finished && Number.isFinite(cfg.finished[slot])));
}

/**
 * shard3 侧自动建任务（power bank 式：观测即创建，无需人工写 Memory）。
 * deathTick 用 shard2 时钟（爬在 shard2 上按它判断过期），launchAt/launchUntil 用
 * shard3 时钟（孵化发生在 shard3）；同 id 的 intel 只补字段，不覆盖已有进度。
 */
function salvageAuto(data: any): boolean {
    applySalvageProfile();
    if (Game.shard.name !== SALVAGE_ORIGIN || !validSalvageIntel(data)) return false;
    const cfg = Memory.npcConvoySalvage;
    if (cfg && cfg.id !== data.id && !salvageMissionDone(cfg)
        && Game.time < (cfg.expiresAt || cfg.launchUntil || 0)) {
        // 上一批还在任务窗口里，先不覆盖；下一批 intel 会再投递
        return true;
    }
    const ttl = data.deathTick - data.tick;
    const same = cfg && cfg.id === data.id;
    const deathTicks = data.deathTicks
        ? fromEntries(Object.entries(data.deathTicks).filter(([name]: any) => data.cargo.includes(name)))
        : (same && cfg.deathTicks ? cfg.deathTicks : undefined);
    const next: any = {
        id: data.id, deathTick: deathTicks ? Math.min(...(Object.values(deathTicks) as any[])) : data.deathTick,
        auto: true,
        launchAt: Math.max(Game.time, Game.time + ttl - SALVAGE_AUTO_LEAD),
        launchUntil: Game.time + ttl + 200,
        expiresAt: Game.time + ttl + 400,
        resource: data.resource,
        cargo: data.cargo.slice(0, SALVAGE_WAIT.length),
        intel: { tick: data.tick, observedAt: Date.now() },
    };
    if (deathTicks) next.deathTicks = deathTicks;
    if (same) {
        for (const key of ["units", "crossed", "finished", "ready", "stageHint", "staged", "unboosted"]) {
            if (cfg[key]) next[key] = cfg[key];
        }
        next.launchUntil = Math.max(next.launchUntil, cfg.launchUntil || 0);
        next.expiresAt = Math.max(next.expiresAt, cfg.expiresAt || 0);
        if (!next.deathTicks && cfg.deathTicks) next.deathTicks = cfg.deathTicks;
    }
    Memory.npcConvoySalvage = next;
    Logger?.log?.("npcConvoySalvage", "auto mission " + data.id + " ttl=" + ttl
        + " cargo=" + next.cargo.length + " " + data.resource);
    return true;
}

/** shard3 侧孵化：scout + 每只 cargo 一只强化搬运车，按 slot 补齐并跳过已交付/已过洞的。 */
function execSalvage(): void {
    applySalvageProfile();
    const cfg = Memory.npcConvoySalvage;
    if (Game.shard.name !== SALVAGE_ORIGIN || !validSalvage(cfg) || Game.time > cfg.launchUntil
        || !isCpuFeatureEnabled("crossShard") || MIN_CPU) return;
    if (Number.isFinite(cfg.launchAt) && Game.time < cfg.launchAt) return;
    const room = Game.rooms[SALVAGE_HOME];
    if (!rcl8(room) || !room.storage) return;
    const units = cfg.units || (cfg.units = {});
    for (const slot of ["scout", ...cfg.cargo]) {
        const current = units[slot];
        if (current) {
            // 过洞后 origin 上 Game.creeps 查不到名字，不能当死亡重复孵：crossed 已写进 cfg，
            // 仍在本 shard 孵化队列里的名字也算活着。
            const alive = Game.creeps[current]
                || room.spawn.some((s: any) => s.spawning && s.spawning.name === current);
            const delivered = slot === "scout" ? !!cfg.ready : cfg.finished?.[slot] !== undefined;
            if (alive || delivered || cfg.crossed?.[slot]) continue;
            delete units[slot];
        }
        if (!room.spawn.some((s: any) => !s.spawning && !room.spawnedMap?.[s.id] && s.isActive())) continue;
        const scout = slot === "scout";
        const body = scout ? [MOVE] : haulerBody();
        if ((room.currentEnergyAvailable ?? room.energyAvailable) < Utils.getBodyEnergyNeed(body)) continue;
        const boost = scout ? undefined : minerals(HAULER);
        if (boost && (!global.StationLab || !StationLab.boostAble(room, boost))) continue;
        const task = UtilsTask.taskData("npcConvoySalvage", undefined, {
            id: cfg.id, slot, cargo: cfg.cargo, resource: cfg.resource,
            deathTick: cfg.deathTicks?.[slot] ?? cfg.deathTick,
        });
        const boostTasks = boost ? StationLab.generatorBoostResTask(boost, room) : [];
        room.spawnFailure = false;
        const name = StationHive.trySpawn(room, room.name, body, "npcSalvage", [task, ...boostTasks]);
        if (name) units[slot] = name;
    }
}

/** 让爬过虫洞：发 moveCrossShardByPath 任务并立刻执行（找不到对口 portal 就不动）。 */
function salvageCross(creep: any, from: any, destination: any): boolean {
    const portal = portalPositions(creep.room).find((p: any) => p.pos.x === from.x && p.pos.y === from.y
        && p.destination?.shard === destination);
    if (!portal) return false;
    creep.addTask(UtilsTask.taskData("moveCrossShardByPath", undefined, {
        path: [from], expectedDestShard: destination, peaceful: true,
    }));
    creep.execLastTask();
    return true;
}

/** 卸完货去实验室脱强化：优先专用卸载容器，被占或没实验室就用任意邻接 lab。 */
function salvageUnboost(creep: any, task: any): void {
    const room = creep.room;
    const labs = (room.lab || []).filter((lab: any) => lab.my && lab.isActive() && !lab.cooldown && !lab._used);
    if (!labs.length) return;
    // 反料直接掉进专用容器；容器被占时退回任意 lab（会掉在普通格子上）。
    const berth = global.StationLab?.getUnboostContainer?.(room);
    const atBerth = berth && creep.pos.isEqualTo(berth);
    const canUseBerth = berth && labs.some((lab: any) => lab.pos.isNearTo(berth));
    if (canUseBerth && !atBerth && !room._salvageBerthClaimed
        && !berth.pos.lookFor(LOOK_CREEPS).length) {
        room._salvageBerthClaimed = true;
        return moveLocal(creep, berth, 0);
    }
    const target = labs.find((lab: any) => creep.pos.isNearTo(lab));
    if (!target) return moveLocal(creep, creep.pos.findClosestByRange(labs) || labs[0], 1);
    if (target.unboostCreep(creep) === OK) {
        target._used = true;
        task.unboostAt = Game.time;
    }
}

/** 回家流程：卸货 → 脱强化 → 捡回强化掉落 → 记 finished/unboosted → 回收。 */
function salvageReturn(creep: any, task: any): void {
    task.returning = true;
    if (Game.shard.name === SALVAGE_TARGET && creep.room.name === SALVAGE_ROOM) {
        const field = salvageField(creep.room, task);
        if (field.threats.length) {
            if (salvageAvoidDanger(creep, field)) return;
            const portal = new RoomPosition(SALVAGE_BACK.x, SALVAGE_BACK.y, SALVAGE_ROOM);
            if (salvageThreatened(field, portal)) return;
            if (range(creep.pos, portal) > 1) {
                return salvageMoveStep(creep, salvageSearch(creep.room, field, creep.pos, [{ pos: portal, range: 1 }]));
            }
        }
        salvageCross(creep, SALVAGE_BACK, SALVAGE_ORIGIN);
        return;
    }
    if (Game.shard.name !== SALVAGE_ORIGIN) return;
    if (creep.room.name !== SALVAGE_HOME) { followRoute(creep, SALVAGE_ROUTE, -1); return; }
    // 卸货要在改负重之前，顺路捡到的强化反料也算；只有真正抢到的货记 delivered。
    const resource = creep.store[task.resource] > 0 ? task.resource
        : Object.keys(creep.store).find((key: string) => typeof creep.store[key] === "number" && creep.store[key] > 0);
    const amount = creep.store[resource] || 0;
    if (amount) {
        const target = [creep.room.storage, creep.room.terminal].find((o: any) => o?.my && o.store.getFreeCapacity(resource) > 0);
        if (!target) return;
        const deliver = Math.min(amount, target.store.getFreeCapacity(resource));
        const result = creep.transfer(target, resource, deliver);
        if (result === ERR_NOT_IN_RANGE) moveLocal(creep, target, 1);
        else if (result === OK && resource === task.resource) task.delivered = (task.delivered || 0) + deliver;
        return;
    }
    if (creep.body.some((part: any) => part.boost)) return salvageUnboost(creep, task);
    if (task.unboostAt && !task.checkedBoostDrop) {
        // 容器会自动接住反料；普通格子上要把掉出来的资源捡回来
        const drop = creep.pos.lookFor(LOOK_RESOURCES).find((r: any) => r.resourceType === CARGO_BOOST && r.amount > 0);
        task.checkedBoostDrop = true;
        if (drop && creep.pickup(drop) === OK) return;
    }
    const cfg = Memory.npcConvoySalvage;
    if (cfg?.id === task.id && task.slot !== "scout") {
        // 重复 crew / 晚到的空车不能把已交付的 5000 覆盖成 0
        (cfg.finished || (cfg.finished = {}))[task.slot] =
            Math.max(cfg.finished?.[task.slot] || 0, task.delivered || 0);
        if (task.unboostAt) (cfg.unboosted || (cfg.unboosted = {}))[task.slot] = Game.time;
    }
    creep.popTask().addTask(UtilsTask.taskData("recycleCreep"));
}

/** 跨片 salvage 爬主循环（任务 npcConvoySalvage，slot = scout 或 cargo 名）。 */
(Creep.prototype as any).npcConvoySalvage = function (this: any): void {
    applySalvageProfile();
    const task = this.lastTask(); const scout = task.slot === "scout"; const shard = Game.shard.name;
    const cfg = shard === SALVAGE_ORIGIN ? Memory.npcConvoySalvage : undefined;
    if (scout && ((cfg?.ready && cfg.id === task.id)
        || (shard === SALVAGE_TARGET && task.readyAcknowledged))) { this.suicide(); return; }
    const scoutAwaitingAck = scout && shard === SALVAGE_TARGET && task.readySent !== undefined;
    if (task.returning || (this.ticksToLive <= SALVAGE_RETURN_TTL && !scoutAwaitingAck)) return salvageReturn(this, task);
    if (shard === SALVAGE_ORIGIN) {
        if (cfg?.id !== task.id || !isCpuFeatureEnabled("crossShard")) return salvageReturn(this, task);
        if (!scout && (!fullyBoosted(this, HAULER) || this.store.getCapacity() < 5000)) {
            // 强化任务可能在发出意图后立刻弹掉，所以回家判否前要再看一次快照
            if (this.room.name === SALVAGE_HOME) {
                task.boostCheckStarted ??= Game.time;
                if (Game.time <= task.boostCheckStarted + 2) return;
            }
            return salvageReturn(this, task);
        }
        if (this.room.name !== SALVAGE_ROOM) { followRoute(this, SALVAGE_ROUTE, 1); return; }
        if (scout || cfg.ready?.available.includes(task.slot)) {
            if (salvageCross(this, SALVAGE_OUT, SALVAGE_TARGET))
                (cfg.crossed || (cfg.crossed = {}))[task.slot] = Game.time;
            return;
        }
        if (cfg.ready) return salvageReturn(this, task);
        if (salvageStageCurrent(cfg.stageHint) && cfg.stageHint.slots.includes(task.slot)) {
            if (salvageCross(this, SALVAGE_OUT, SALVAGE_TARGET))
                (cfg.crossed || (cfg.crossed = {}))[task.slot] = Game.time;
            return;
        }
        const slot = SALVAGE_WAIT[task.cargo.indexOf(task.slot)];
        if (!slot) return salvageReturn(this, task);
        const wait = new RoomPosition(slot[0], slot[1], SALVAGE_ROOM);
        if (!this.pos.isEqualTo(wait)) moveLocal(this, wait, 0);
        else if (!cfg.staged?.[task.slot]) (cfg.staged || (cfg.staged = {}))[task.slot] = Game.time;
        return;
    }
    if (shard !== SALVAGE_TARGET || this.room.name !== SALVAGE_ROOM) return;
    const field = salvageField(this.room, task);
    if (field.blocked) return salvageReturn(this, task);
    if (salvageAvoidDanger(this, field)) return;
    // 每只 cargo 用自己的 deathTick：先死的先抢，不等整队（别的玩家也会抢）。
    const safe = Game.time >= task.deathTick;
    if (scout) {
        if (safe && !scoutAwaitingAck) {
            const available = salvageLoot(this.room, task).map((t: any) => t.creep.name);
            if (available.length && ManagerCrossShard.addCrossShardRequest(SALVAGE_ORIGIN, {
                func: "npcConvoySalvageReady", callBack: "npcConvoySalvageReadyAcknowledged",
                data: { id: task.id, shard: SALVAGE_TARGET, tick: Game.time, available, scout: this.name },
            }, "npcConvoySalvage:" + task.id)) task.readySent = Game.time;
        }
        if (task.readySent !== undefined) return;
        if (field.cargo.length) return salvageScoutStage(this, task, field);
        const wait = new RoomPosition(24, 43, SALVAGE_ROOM); // scout 蹲点：车队位南侧
        if (!this.pos.inRangeTo(wait, 1)) moveLocal(this, wait, 1);
        return;
    }
    if ((this.store[task.resource] || 0) > 0) return salvageReturn(this, task);
    if (!safe) {
        const cargo = field.cargo.find((c: any) => c.name === task.slot);
        if (!cargo) {
            if (Game.time >= task.deathTick - 1 && Game.time <= task.deathTick + 2) return;
            return salvageReturn(this, task);
        }
        if (Game.time > task.deathTick + 2) return salvageReturn(this, task);
        if (!salvagePark(this, task, field, cargo)) return salvageReturn(this, task);
        return;
    }
    const stash = salvageLoot(this.room, task).find((t: any) => t.creep.name === task.slot);
    if (!stash) {
        // 墓碑在死亡 tick 末才落地；给几 tick 宽限，过期才回家。
        if (Game.time <= task.deathTick + SALVAGE_LOOT_GRACE) return;
        return salvageReturn(this, task);
    }
    if (this.withdraw(stash, task.resource) === ERR_NOT_IN_RANGE) moveLocal(this, stash, 1);
};

// ── 同 shard 本地 salvage（用户 2026-12-04）─────────────────────────────
// E30S30 这类无主房出现 system 补给车队（cargo 到期掉 5,000 XGH2O 墓碑）时，就近
// 主房（E34S29）直接派 HAULER 贴身等 deathTick、抢完运回，不走跨 shard 的
// intel/portal 链路；观察房没 observer，由 moveto scouter 维持视野。
/** 一个房间最多同时派几台搬运车。 */
const LOCAL_MAX_HAULERS = 4;
/** 出动提前量（tick）：死亡 tick 前这么久就把车派出去。 */
const LOCAL_LEAD = 350;
/** 本地车队 intel：与 convoyIntel 同口径，但允许场上有「无武装外来者」（抢货的搬运工打不了我们）。 */
function localConvoyIntel(room: any): any {
    const groups: any = Object.create(null);
    for (const creep of hostileCreeps(room)) {
        const id = convoyGroup(creep);
        if (!id || !creep.store || !creep.body.some((b: any) => b.type === CARRY && b.hits > 0)) continue;
        if (!Number.isFinite(creep.ticksToLive) || creep.ticksToLive <= 0) continue;
        if (!creep.store.getUsedCapacity || !creep.store.getUsedCapacity()) continue;
        const g = groups[id] || (groups[id] = { id, cargo: [], totals: Object.create(null), ttl: Infinity });
        g.cargo.push(creep);
        g.ttl = Math.min(g.ttl, creep.ticksToLive);
        for (const r of Object.keys(creep.store)) if (creep.store[r] > 0) g.totals[r] = (g.totals[r] || 0) + creep.store[r];
    }
    const armed = hostileCreeps(room).some((h: any) => !convoyGroup(h)
        && (h.getActiveBodyparts(ATTACK) > 0 || h.getActiveBodyparts(RANGED_ATTACK) > 0));
    if (armed || room.controller?.owner) return undefined;
    let best: any;
    for (const g of Object.values(groups) as any[]) {
        if (!g.cargo.length || !Number.isFinite(g.ttl)) continue;
        // 本地 salvage 只收系统补给车队的 XGH2O；其他资源（尤其 energy）
        // 不是该任务的目标，避免普通墓碑/掉落误触发。
        const resource = (g.totals[NPC_CONVOY_RESOURCE] || 0) > 0 ? NPC_CONVOY_RESOURCE : null;
        if (!resource) continue;
        // 容量要按**整个车队**的 XGH2O 总量算，不能被 4 只搬运上限截断；
        // 4 只是同时派发数，墓碑过滤/loot 需要保留全部 cargo 名字。
        const groupCargo = g.cargo.filter((c: any) => (c.store[resource] || 0) > 0)
            .sort((a: any, b: any) => (b.store[resource] || 0) - (a.store[resource] || 0));
        if (!groupCargo.length) continue;
        const amount = groupCargo.reduce((n: number, c: any) => n + (c.store[NPC_CONVOY_RESOURCE] || 0), 0);
        const first = groupCargo[0];
        const intel = {
            id: g.id, resource, amount,
            roomName: room.name, x: first.pos.x, y: first.pos.y,
            deathTick: Game.time + g.ttl,
            deathTicks: fromEntries(groupCargo.map((c: any) => [c.name, Game.time + c.ticksToLive])),
            cargo: groupCargo.map((c: any) => c.name),
        };
        if (!best || intel.deathTick < best.deathTick) best = intel;
    }
    return best;
}

/** 房里的系统车队墓碑（带 XGH2O 且死者是系统 cargo）。 */
function localSystemTombstones(room: any): any[] {
    return room.find(FIND_TOMBSTONES).filter((t: any) =>
        t.store && (t.store[NPC_CONVOY_RESOURCE] || 0) > 0
        && isSystemCargoName(t.creep && t.creep.name));
}

/** 房里是否还有本任务能抢的货（墓碑或掉落）。 */
function localLootLeft(room: any, task: any): boolean {
    if (room.find(FIND_TOMBSTONES).some((t: any) => t.store && (t.store[task.resource] || 0) > 0
        && (!task.cargo || !task.cargo.length || task.cargo.includes(t.creep?.name)))) return true;
    if (room.find(FIND_DROPPED_RESOURCES).some((d: any) => d.resourceType === task.resource && d.amount > 0)) return true;
    return false;
}

/** 本地搬运车回家：卸货到 terminal/storage；还有货且寿命够就跑下一趟，否则回收。 */
function localSalvageReturn(creep: any, task: any): void {
    const home = Game.rooms[task.home];
    const room = Game.rooms[task.room];
    if (!home) return;
    if (creep.room.name !== task.home) {
        creep.moveTo(new RoomPosition(25, 25, task.home), { reusePath: 30, maxRooms: 16 });
        return;
    }
    const resource = task.resource;
    const amount = creep.store[resource] || 0;
    const target = [home.terminal, home.storage].find((o: any) => o && o.my && o.store.getFreeCapacity(resource) > 0);
    if (amount > 0 && target) {
        const r = creep.transfer(target, resource);
        if (r === ERR_NOT_IN_RANGE) creep.moveTo(target, { reusePath: 10 });
        return;
    }
    // 卸空且窗口还在、房里还有货、寿命够跑完下一趟（往返约 700~900 tick）→ 再跑一趟；
    // 剩不足 800 tick 的空车直接回收，半路老死等于白死。
    if (Game.time < (task.expires || 0) && room && localLootLeft(room, task)
        && creep.ticksToLive > 800) {
        creep.moveTo(new RoomPosition(25, 25, task.room), { reusePath: 30, maxRooms: 16 });
        return;
    }
    creep.popTask().addTask(UtilsTask.taskData("recycleCreep"));
}

/** 本地搬运车单 tick 决策：贴身等车队 → 到期抢墓碑/掉落 → 满仓或超时回家。 */
function localSalvageTick(creep: any, task: any): void {
    // 旧版本可能留下了 resource=energy / cargo=[] 的误任务；只认系统 cargo
    // 的 XGH2O 战利品，其余一律回主房回收。
    if (!task) return;
    if (task.flagName && !Game.flags[task.flagName]
        && Game.time > (task.createdTick || 0) + 5)
        return localSalvageReturn(creep, task);
    if (task.resource !== NPC_CONVOY_RESOURCE || !Array.isArray(task.cargo)
        || !task.cargo.length || !task.cargo.every(isSystemCargoName))
        return localSalvageReturn(creep, task);
    const room = Game.rooms[task.room];
    const full = creep.store.getFreeCapacity() < 50;
    if (full || Game.time > (task.expires || 0) || creep.ticksToLive <= 500) return localSalvageReturn(creep, task);
    // 必须人在目标房才能贴身占位：否则 salvagePark 会把主房坐标当作目标房路径，停在主房挂机。
    if (creep.room.name !== task.room) {
        creep.moveTo(new RoomPosition(25, 25, task.room), { reusePath: 30, maxRooms: 16 });
        return;
    }
    if (!room) {
        creep.moveTo(new RoomPosition(25, 25, task.room), { reusePath: 30, maxRooms: 16 });
        return;
    }
    const field = salvageField(room, task);
    if (field.blocked) return localSalvageReturn(creep, task);
    if (salvageAvoidDanger(creep, field)) return;
    if (Game.time < task.deathTick) {
        // 贴身等：跟着自己 slot 的 cargo（没有 slot 就跟着任意一只有货的）
        const cargo = field.cargo.find((c: any) => c.name === task.slot) || field.cargo[0];
        if (!cargo) return;
        if (!salvagePark(creep, task, field, cargo)) return localSalvageReturn(creep, task);
        return;
    }
    // 到期：抢墓碑（自己 slot 优先，其次任意）与掉落
    const tombs = room.find(FIND_TOMBSTONES).filter((t: any) => t.store && (t.store[task.resource] || 0) > 0
        && (!task.cargo || !task.cargo.length || task.cargo.includes(t.creep?.name)));
    const stash = tombs.find((t: any) => t.creep?.name === task.slot)
        || tombs.sort((a: any, b: any) => a.store[task.resource] - b.store[task.resource])[0];
    const drop = !stash && room.find(FIND_DROPPED_RESOURCES, { filter: (d: any) => d.resourceType === task.resource && d.amount > 0 })[0];
    const loot = stash || drop;
    if (!loot) {
        if (Game.time <= task.deathTick + SALVAGE_LOOT_GRACE + 50) return;
        return localSalvageReturn(creep, task);
    }
    const r = drop && !stash ? creep.pickup(drop) : creep.withdraw(stash, task.resource);
    if (r === ERR_NOT_IN_RANGE) moveLocal(creep, loot, 1);
}

/** 本地 salvage 爬主循环（任务 npcConvoySalvageLocal）。 */
(Creep.prototype as any).npcConvoySalvageLocal = function (this: any): void {
    return localSalvageTick(this, this.lastTask());
};

function localFlagName(home: any, room: any): string {
    return "npcConvoy_" + home + "_" + room;
}

function ensureLocalFlag(w: any, intel: any): any {
    const name = localFlagName(w.home, w.room);
    let flag = Game.flags[name];
    if (!flag && intel && Number.isFinite(intel.x) && Number.isFinite(intel.y)) {
        try { new RoomPosition(intel.x, intel.y, intel.roomName || w.room).createFlag(name); } catch (e) { /* 下一轮扫描重试 */ }
        flag = Game.flags[name];
    }
    if (flag) Object.assign(flag.memory = flag.memory || {},
        { auto: true, home: w.home, room: w.room, intel });
    return flag || null;
}

function removeAutoFlag(w: any): void {
    const flag = Game.flags[localFlagName(w.home, w.room)] || w.flag;
    if (flag && flag.memory && flag.memory.auto) flag.remove();
}

const LOCAL_HAULER_PAIRS = 25;
const LOCAL_HAULER_CAPACITY = LOCAL_HAULER_PAIRS * (typeof CARRY_CAPACITY !== "undefined" ? CARRY_CAPACITY : 50);
const LOCAL_FALLBACK_CARRY = 33;
const LOCAL_FALLBACK_MOVE = 17;
const LOCAL_FALLBACK_MAX = 8;

/** 33C/17M（50 部件）：17 组交替 C/M + 16 CARRY，不依赖实验室强化。 */
function localFallbackBody(): any[] {
    const body: any[] = [];
    for (let i = 0; i < LOCAL_FALLBACK_MOVE; i++) body.push(CARRY, MOVE);
    for (let i = LOCAL_FALLBACK_MOVE; i < LOCAL_FALLBACK_CARRY; i++) body.push(CARRY);
    return body;
}

/**
 * 不杀车队、只搬战利品的本地派车方案：
 * 1) 实验室能配出 XKH2O 就用 25C/25M 强化车（25×50×4=5,000 容量），一趟搬完全部货；
 * 2) 配不出强化则退回 33C/17M 无强化大车（如 5,000 货 3 只大车装 4,950）+ 1 只按尾差定制的 1C1M 小车补齐。
 */
function localHaulerPlan(home: any, amount: any, index: number): { body: any[]; boostRes: any; count: number } {
    const amt = Math.max(1, Number(amount) || LOCAL_HAULER_CAPACITY);
    const carryCap = typeof CARRY_CAPACITY !== "undefined" ? CARRY_CAPACITY : 50;
    const mult = (typeof BOOSTS !== "undefined" && (BOOSTS as any).capacity?.[CARGO_BOOST]?.capacity) || 4;
    const boostedCap = LOCAL_HAULER_PAIRS * carryCap * mult;
    const need: { [res: string]: number } = { [CARGO_BOOST]: LOCAL_HAULER_PAIRS * LAB_BOOST_MINERAL };
    if (global.StationLab && typeof StationLab.boostAble === "function" && StationLab.boostAble(home, need)) {
        const count = Math.min(LOCAL_MAX_HAULERS, Math.max(1, Math.ceil(amt / boostedCap)));
        return { body: haulerBody(LOCAL_HAULER_PAIRS), boostRes: need, count };
    }
    const fallbackCap = LOCAL_FALLBACK_CARRY * carryCap;
    const fullCount = Math.min(LOCAL_FALLBACK_MAX - 1, Math.floor(amt / fallbackCap));
    const rem = amt - fullCount * fallbackCap;
    const count = fullCount + (rem > 0 ? 1 : 0);
    if (index < fullCount || rem <= 0) return { body: localFallbackBody(), boostRes: null, count };
    const smallPairs = Math.max(1, Math.ceil(rem / carryCap));
    const body: any[] = [];
    for (let i = 0; i < smallPairs; i++) body.push(CARRY, MOVE);
    return { body, boostRes: null, count };
}

/**
 * 本地 salvage 调度：自动看护旗（npcConvoy_<home>_<room>）优先，
 * 兼容 Memory.npcConvoyLocalWatch = [{room, home}, ...]；
 * shard2 自动把 SCOUT_WATCH_ROOMS 中有本地满配 home 的点纳入看护（扫到即插旗派车）。
 * 不主动击杀车队：搬运爬提前到位贴身跟车，等自然到期后抢墓碑/掉落运回主房。
 * 死亡前 LOCAL_LEAD + 行军时间派第一波，之后随死随补。
 */
function execLocal(): void {
    if (MIN_CPU) return;
    const flags = ManagerFlags.getFlagsByPrefix("npcConvoy") || [];
    const watches: any[] = [];
    const covered = new Set<any>();
    for (const flag of flags) {
        const split = flag.getNameSplit();
        const home = (flag.memory && flag.memory.home) || split[1];
        const room = flag.pos && flag.pos.roomName;
        if (!home || !room || covered.has(room)) continue;
        covered.add(room);
        watches.push({ room, home, flag });
    }
    for (const w of Array.isArray(Memory.npcConvoyLocalWatch) ? Memory.npcConvoyLocalWatch : []) {
        if (!w || !w.room || !w.home || covered.has(w.room)) continue;
        covered.add(w.room);
        watches.push({ room: w.room, home: w.home, flag: null });
    }
    if (Game.shard?.name === TARGET_SHARD) {
        for (const w of SCOUT_WATCH_ROOMS) {
            if (covered.has(w.room)) continue;
            const home = Game.rooms[w.home];
            if (!home || !home.my || !home.storage) continue;
            covered.add(w.room);
            watches.push({ room: w.room, home: w.home, flag: Game.flags[localFlagName(w.home, w.room)] || null });
        }
    }
    if (!watches.length) return;
    const state = Memory.npcConvoyLocal = Memory.npcConvoyLocal || {};
    const scans = Memory.npcConvoyLocalScan = Memory.npcConvoyLocalScan || {};
    for (const w of watches) {
        const home = Game.rooms[w.home];
        if (!home || !home.my || !home.storage) continue;
        const room = Game.rooms[w.room];
        const prev = state[w.room]
            || (w.flag && w.flag.memory && w.flag.memory.intel) || null;
        let intel: any;
        if (room) {
            const live = localConvoyIntel(room);
            const tombs = localSystemTombstones(room);
            if (live) {
                intel = {
                    id: live.id, resource: live.resource, cargo: live.cargo,
                    amount: live.amount, roomName: live.roomName, x: live.x, y: live.y,
                    deathTick: live.deathTick, seenTick: Game.time,
                    expires: live.deathTick + 5100,
                };
            } else if (tombs.length) {
                const cargo = [...new Set<any>(tombs.map((t: any) => t.creep && t.creep.name).filter(Boolean))];
                const amount = tombs.reduce((n: number, t: any) => n + (t.store[NPC_CONVOY_RESOURCE] || 0), 0);
                const first = tombs[0];
                intel = {
                    resource: NPC_CONVOY_RESOURCE, cargo, amount,
                    roomName: room.name, x: first.pos.x, y: first.pos.y,
                    deathTick: Game.time, seenTick: Game.time, expires: Game.time + 5100,
                };
            }
            if (intel) {
                state[w.room] = intel;
                ensureLocalFlag(w, intel);
            } else {
                delete state[w.room];
                removeAutoFlag(w);
                if (w.flag && w.flag.memory) delete w.flag.memory.intel;
            }
        } else {
            // 没视野：没有一次性情报时才请求 observer 扫描；已有情报直接派发，
            // 不再从旧 op 盲派，也不需要持续视野。
            intel = prev;
            const valid = intel && intel.resource === NPC_CONVOY_RESOURCE
                && Array.isArray(intel.cargo) && intel.cargo.length
                && intel.cargo.every(isSystemCargoName);
            if (!valid && Game.time - (scans[w.room] || 0) >= RECHECK_INTERVAL
                && typeof StationObserver !== "undefined" && StationObserver.requestRoom
                && StationObserver.requestRoom(w.room, w.home, true)) {
                scans[w.room] = Game.time;
            }
        }
        if (w.flag && intel) w.flag.memory.intel = intel;
        const validInt = intel && intel.resource === NPC_CONVOY_RESOURCE
            && Array.isArray(intel.cargo) && intel.cargo.length
            && intel.cargo.every(isSystemCargoName);
        if (!validInt) {
            if (prev) { delete state[w.room]; removeAutoFlag(w); }
            continue;
        }
        if (Game.time > (intel.expires || (intel.deathTick + 5100))) {
            delete state[w.room];
            removeAutoFlag(w);
            continue;
        }
        const deathTick = intel.deathTick;
        const travel = Game.map.getRoomLinearDistance(home.name, w.room) * 55 + 80;
        if (Game.time < deathTick - travel - LOCAL_LEAD) continue;
        const amount = Number(intel.amount) || LOCAL_HAULER_CAPACITY;
        const active = Object.values(Game.creeps).filter((c: any) => {
            const t = c.memory && c.memory.tasks && c.memory.tasks[0];
            return t && t.taskName === "npcConvoySalvageLocal" && t.room === w.room;
        });
        const plan = localHaulerPlan(home, amount, active.length);
        if (active.length >= plan.count) continue;
        const body = plan.body;
        if ((home.currentEnergyAvailable ?? home.energyAvailable) < Utils.getBodyEnergyNeed(body)) continue;
        const boostRes = plan.boostRes;
        const slot = intel.cargo[active.length % intel.cargo.length] || intel.cargo[0];
        const liveFlag = Game.flags[localFlagName(w.home, w.room)];
        const task = UtilsTask.taskData("npcConvoySalvageLocal", undefined, {
            id: intel.id, flagName: liveFlag ? liveFlag.name : undefined,
            room: w.room, home: w.home, slot, cargo: intel.cargo,
            resource: NPC_CONVOY_RESOURCE, deathTick, expires: intel.expires,
            amount, createdTick: Game.time,
        });
        const tasks = [task];
        if (boostRes) tasks.push(StationLab.generatorBoostResTask(boostRes, home).head());
        home.spawnFailure = false;
        StationHive.trySpawn(home, home.name, body, "npcSalvage", tasks);
    }
}

// 跨片 mission 入口：另一片发来的 intel / stage / ready 通报都落到同一组接收器上。
global.missionFunc = global.missionFunc || {};
global.missionFunc.npcConvoySalvageReady = salvageReady;
global.missionFunc.npcConvoySalvageStage = salvageStageReceived;
global.missionFunc.npcConvoySalvageAuto = salvageAuto;
global.missionCallBack = global.missionCallBack || {};
global.missionCallBack.npcConvoySalvageReadyAcknowledged = salvageReadyAcknowledged;

const pro: any = { enabled, watches, recordObservation, exec, execSalvage, execSalvageIntel, execScoutWatch, execLocal };

global.StrategyNpcConvoy = pro;

export { pro as strategyNpcConvoy };
