/**
 * 跨分片单向补给（原 modules/strategy_crossShardSupply.js，global.StrategyCrossShardSupply）。
 *
 * shard3 为货源片、shard2 为目标片：目标片每 100 tick 用 ManagerCrossShard.publishSupplyIntel
 * 发布 gateways/缺口快照（Memory.crossShardSupply.incoming 里的在途货也在同一片记账），
 * 源片按快照选定 portal 两端的最近 hub，把货从「离 portal 近且有货」的 terminal 送到对岸
 * hub，再由 distribute 分给目标片各房。跨分片搬运爬在 crossShardHaul 里，本文件只做
 * 选路/派单/装货上限与分货。
 *
 * 用户 2026-12-29（shard2/E58S26 远程小队经常缺 T3 强化）：T3 战斗化合物目标量抬到每房
 * 3000（辅助 T3 2000），缺口改按「各房缺口求和」而不是全片总量相减（避免别的房富余
 * 掩盖 E58S26 的缺口）；同时把全部 T3 加入片内 10t 级联平衡，能从 E51S29 等富余房
 * 直接 terminal.send 补到缺货房，并把跨片在途搬运上限提到 6。
 */

/** 货源片（成熟基地，负责供给）。 */
const ORIGIN = "shard3";
/** 目标片（发育方向，负责收货与分货）。 */
const DESTINATION = "shard2";
/** 目标片库存/缺口快照的发布间隔（tick）。 */
const SNAPSHOT_INTERVAL = 100;
/** 最近 hub 路线缓存的有效期（tick）。 */
const ROUTE_TTL = 500;
/** 快照最长寿命：超过 30 分钟即视为过期，不再据此派单。 */
const SNAPSHOT_MAX_AGE = 30 * 60 * 1000;
/** 单趟跨片批量；低于 MIN_BATCH 的量不发。 */
const BATCH = 1250;
const MIN_BATCH = 250;
/** 同时在途的补给搬运爬上限（提高 T3 补货吞吐）。 */
const MAX_COURIERS = 6;
/** 给目标 terminal 后续批次预留的空间。 */
const TERMINAL_HEADROOM = BATCH * MAX_COURIERS;
/** 每房「最近到货」回执的保留条数（只用于扣减快照之后的收货）。 */
const MAX_RECENT_RECEIPTS = 24;
/** 跨片能量开关：目标片每房储能低于 targetPerRoom 时按缺口折算电池进口
 *  （工厂解压 50 battery -> 500 energy，即 1 battery = 10 energy）；
 *  需 Memory.crossShardEnergy.enabled === true（两片都要开）。 */
const ENERGY_TARGET_PER_ROOM = 400000;
const ENERGY_MIN_DEFICIT = 50000;
/** 补给搬运爬的 role 名（与 crossShardHaul 共用）。 */
const COURIER_ROLE = "crossShardHauler";
/** 补给任务在 Memory.crossShardHauls 里的 key 前缀。 */
const SUPPLY_JOB_PREFIX = "supply:";

/** 工厂 bars：在目标片直接进口，避免占用稀缺的工厂压缩次数（bars 还是 0 级产物原料）。 */
const FACTORY_BARS = ["utrium_bar", "lemergium_bar", "keanium_bar", "zynthium_bar"];
/** 已压缩输入（不需要目标片再压一次）。 */
const COMPRESSED_INPUTS = new Set<any>([...FACTORY_BARS, "ghodium_melt"]);
/** 战斗/外围小队常用 T3 化合物（XGHO2/XKHO2/XLHO2/XUH2O/XZHO2/XZH2O）。 */
const COMBAT_T3: string[] = ["XGHO2", "XKHO2", "XLHO2", "XUH2O", "XZHO2", "XZH2O"];
/** 建造/升级/工厂常用 T3 化合物。 */
const UTILITY_T3: string[] = ["XLH2O", "XGH2O", "XUHO2", "XKH2O"];
/** 片内平衡名单：全部 T3 化合物（优先战斗 T3）+ 常用 boost 化合物 + 压缩输入。 */
const LOCAL_BALANCE: string[] = [...COMBAT_T3, ...UTILITY_T3, "LH", "LH2O", "GH2O", "GH", ...COMPRESSED_INPUTS];

/** 已实测的 shard3 <-> shard2 传送门坐标（房名 -> 分片 -> [x, y]）。 */
const PORTALS: { [name: string]: { [shard: string]: number[] } } = {
    E50S30: { shard3: [15, 5], shard2: [42, 27] },
    E40S30: { shard3: [14, 8], shard2: [30, 37] },
    E50S20: { shard3: [22, 5], shard2: [4, 15] },
    W30N50: { shard3: [30, 8], shard2: [4, 21] },
};

/** [资源, 每成熟房的持有目标, 源片每房保留量, 权重, 可选结构门禁, 允许的结构等级]。
 *  能量故意不在这里：单趟 1250 对大宗能量没意义，走 ENERGY_* 的电池折算。 */
const POLICIES: any[] = [
    // 常规 builder/upgrader 用 T1/T2；战斗 T3 要撑远程小队/拆核/防守，每房存 3000
    // （一队 5 人 T3RA 要 150 XGHO2 + 480 XKHO2，2 级拆核要 60 XGHO2+120 XLHO2+870 XKHO2）。
    ["LH2O", 1200, 3000, 6], ["GH2O", 1500, 3000, 6],
    ["LH", 1200, 3000, 5], ["GH", 2500, 3000, 5],
    ...COMBAT_T3.map((r: string) => [r, 3000, 3000, 12]),
    ...UTILITY_T3.map((r: string) => [r, 2000, 3000, 8]),
    ["L", 3000, 3000, 4], ["G", 1800, 3000, 4],
    ...["H", "O", "U", "K", "Z", "X"].map((r: string) => [r, 3000, 3000, 3]),
    ["OH", 1200, 1200, 3],
    // 成品工厂输入走进口，不消耗目标片工厂周期；bars 同时喂 0 级产物。
    ...FACTORY_BARS.map((r: string) => [r, 1500, 1500, 4, "factory"]),
    ["ghodium_melt", 1000, 1500, 4, "factory", [3, 5]],
    ["ops", 1200, 2000, 2], ["power", 1800, 3000, 2, "powerSpawn"],
    ...["battery", "alloy", "wire", "cell", "condensate", "composite", "crystal", "liquid",
        "oxidant", "reductant", "purifier"].map((r: string) => [r, 1000, 1000, 1, "factory"]),
];
/** 资源 -> 政策行（后出现的行覆盖同名资源，与源码建表结果一致）。 */
const POLICY: any = {};
for (const row of POLICIES) POLICY[row[0]] = row;
/** 每 tick 复用的 hub 路线缓存：房名 -> {tick, signature, hub}。 */
const routeCache: { [name: string]: any } = {};

/** 补给状态（Memory.crossShardSupply），首次访问时建对象。 */
function state(): any {
    return Memory.crossShardSupply || (Memory.crossShardSupply = {});
}

/** 全部「我的、terminal 可用」的常规房。 */
function rooms(): any[] {
    return ManagerRooms.getNormalRoom().filter((room: any) => room.my && room.terminal?.my && room.terminal.isActive());
}

/** 该房某资源的存量（terminal + storage）。 */
function stock(room: any, resource: string): number {
    return (room.terminal?.store[resource] || 0) + (room.storage?.store[resource] || 0);
}

/** terminal 剩余空间。 */
function free(terminal: any): number {
    return terminal.store.getFreeCapacity();
}

/** 该房是否消费这条政策：有门禁结构且（可选）等级匹配。 */
function eligible(room: any, rule: any): boolean {
    if (!rule[4]) return true;
    const structure: any = room[rule[4]];
    return !!structure?.my && structure.isActive() && (!rule[5] || rule[5].includes(structure.level));
}

/** 找 portal 坐标：房间可见时扫结构（只认通往对岸同名房、快消失的），不可见时用实测坐标。 */
function findPortal(name: string, shard: string, peer: string): any {
    const visible: any = Game.rooms[name];
    if (!visible) {
        const [x, y] = PORTALS[name][shard];
        return { x, y };
    }
    const structures: any = visible.find(FIND_STRUCTURES);
    const portal: any = structures.find((s: any) => s.structureType === STRUCTURE_PORTAL
        && s.destination?.shard === peer && s.destination.room === name
        && (s.ticksToDecay == null || s.ticksToDecay > 500));
    return portal ? { x: portal.pos.x, y: portal.pos.y } : null;
}

/** 在 terminals 里选离 name 最近的 hub（按寻路步数；绕开他人控制房与 betterMove 避让房）。 */
function nearestHub(name: string, terminals: any[]): any {
    const avoided: any[] = Array.isArray(Memory.betterMoveAvoidRooms) ? Memory.betterMoveAvoidRooms : [];
    const signature = terminals.map((r: any) => r.name).sort().join(",") + "|" + avoided.join(",");
    const cached = routeCache[name];
    if (cached && cached.signature === signature && Game.time - cached.tick < ROUTE_TTL) return cached.hub;
    const candidates = terminals.map((room: any) => ({
        room: room.name, lower: Game.map.getRoomLinearDistance(name, room.name),
    })).sort((a: any, b: any) => a.lower - b.lower || a.room.localeCompare(b.room));
    let hub: any;
    for (const { room, lower } of candidates) {
        if (hub && lower > hub.distance) break;
        const route = Game.map.findRoute(room, name, { routeCallback: (candidate: string): number => {
            const seen: any = Game.rooms[candidate];
            return (seen?.controller?.owner && !seen.controller.my)
                || (avoided.includes(candidate) && !seen?.my) ? Infinity : 1;
        } });
        if (!Array.isArray(route)) continue;
        if (!hub || route.length < hub.distance || route.length === hub.distance && room < hub.room) {
            hub = { room, distance: route.length };
        }
    }
    routeCache[name] = { tick: Game.time, signature, hub };
    return hub;
}

/** 本片每个 portal 的 {hub, x, y}：hub 是离 portal 最近且有 terminal 的房。 */
function gateways(terminals: any[], shard: string, peer: string): any {
    const result: any = {};
    for (const name of Object.keys(PORTALS)) {
        const pos = findPortal(name, shard, peer);
        if (!pos) continue;
        const hub = nearestHub(name, terminals);
        if (hub) result[name] = { ...hub, ...pos };
    }
    return result;
}

/** 在两岸 gateways 里挑总距离最短的一对（portal 名升序保证确定性）。 */
function selectPair(local: any, remote: any): any {
    let best: any;
    for (const portal of Object.keys(local).sort()) {
        const from = local[portal]; const to = remote?.[portal];
        if (!to || !Number.isFinite(to.distance) || typeof to.room !== "string") continue;
        const distance = from.distance + to.distance;
        if (!best || distance < best.distance) best = { portal, from, to, distance };
    }
    return best;
}

/** 每房能量目标（Memory.crossShardEnergy.targetPerRoom 可覆盖）。 */
function energyTargetPerRoom(): number {
    const value = Number(Memory.crossShardEnergy && Memory.crossShardEnergy.targetPerRoom);
    return Number.isFinite(value) && value > 0 ? value : ENERGY_TARGET_PER_ROOM;
}

/** 目标片能量缺口折算成电池数；开关关闭或缺口低于下限时返回 0。 */
function energyBatteryDemand(terminals: any[]): number {
    if (!Memory.crossShardEnergy || Memory.crossShardEnergy.enabled !== true) return 0;
    if (!terminals || !terminals.length) return 0;
    const energy = terminals.reduce((sum: number, room: any) => sum
        + (room.storage && room.storage.store ? room.storage.store[RESOURCE_ENERGY] || 0 : 0)
        + (room.terminal && room.terminal.store ? room.terminal.store[RESOURCE_ENERGY] || 0 : 0), 0);
    const configured = Number(Memory.crossShardEnergy.minDeficit);
    const minDeficit = Number.isFinite(configured) && configured > 0 ? configured : ENERGY_MIN_DEFICIT;
    const deficit = terminals.length * energyTargetPerRoom() - energy;
    return deficit >= minDeficit ? Math.floor(deficit / 10) : 0;
}

/** 目标片缺口清单：按（非压缩成品排后、权重*缺口降序、资源名）排序，电池需求强制置顶。 */
function demands(terminals: any[]): any[] {
    const result: any[] = [];
    for (const row of POLICIES) {
        const [resource, target, , weight] = row;
        const eligibleRooms = terminals.filter((room: any) => eligible(room, row));
        if (!eligibleRooms.length) continue;
        const wanted = eligibleRooms.length * target;
        // 按各房缺口求和：别的房堆了几万库存不能把 E58S26 这类单房缺口抵消掉。
        const shortage = eligibleRooms.reduce((n: number, room: any) =>
            n + Math.max(0, target - stock(room, resource)), 0);
        if (shortage >= MIN_BATCH) result.push({ resource, shortage, score: weight * shortage / wanted });
    }
    // 能量缺口折算成电池需求，并且排在所有普通补给之前（缺能优先级最高）。
    const batteryNeed = energyBatteryDemand(terminals);
    if (batteryNeed >= MIN_BATCH) {
        const row = result.find((entry: any) => entry.resource === RESOURCE_BATTERY);
        if (row) {
            row.shortage = Math.max(row.shortage, batteryNeed);
            row.score = row.shortage;
        } else {
            result.push({ resource: RESOURCE_BATTERY, shortage: batteryNeed, score: batteryNeed });
        }
    }
    // 成品商品是机会性的；压缩输入按真实缺口与原料同台竞争，因为省掉了压缩。
    const optional = (row: any): number =>
        POLICY[row.resource][4] === "factory" && !COMPRESSED_INPUTS.has(row.resource) ? 1 : 0;
    const sorted = result.sort((a: any, b: any) => optional(a) - optional(b)
        || b.score - a.score || a.resource.localeCompare(b.resource));
    // 缺能电池需求必须排最前：排序对它不适用（它带 factory 门禁却是最高优先）。
    if (batteryNeed >= MIN_BATCH) {
        const index = sorted.findIndex((entry: any) => entry.resource === RESOURCE_BATTERY);
        if (index > 0) sorted.unshift(sorted.splice(index, 1)[0]);
    }
    return sorted;
}

/** 读目标片快照：结构合法且未过期（30 分钟）才返回，否则 null。 */
function readIntel(): any {
    const intel = ManagerCrossShard.shardData[DESTINATION]?.[ManagerCrossShard.SUPPLY_INTEL_KEY];
    return intel && Array.isArray(intel.demand) && Number.isFinite(intel.at)
        && Date.now() - intel.at < SNAPSHOT_MAX_AGE ? intel : null;
}

/** 从 from 发一笔货到 to（夹 freightBudget、目标空间与预留），成功返回发货量。 */
function send(from: any, to: any, resource: string, limit: number, headroom: number,
    description = "cross-shard supply"): number {
    const terminal: any = from.terminal;
    if (terminal.cooldown || terminal._send) return 0;
    const space = Math.max(0, free(to.terminal) - headroom - (to._crossShardSupplyIncoming || 0));
    const amount = Math.floor(StrategyResourceBalance.freightBudget(from, to.name, resource, Math.min(
        limit, terminal.store[resource] || 0, space
    )));
    if (amount < MIN_BATCH || terminal.send(resource, amount, to.name, description) !== OK) return 0;
    terminal._send = true;
    to._crossShardSupplyIncoming = (to._crossShardSupplyIncoming || 0) + amount;
    return amount;
}

/** 给 hub 备货：按需要量从片内其它 terminal 就近调货，一次只发一家。 */
function stage(gateway: any, terminals: any[], rule: any, wanted: number): number {
    const [resource, , reserve] = rule;
    const need = wanted - Math.max(0, stock(gateway, resource) - reserve);
    if (need < MIN_BATCH) return 0;
    const donors = terminals.filter((room: any) => room !== gateway && stock(room, resource) > reserve
            && (room.terminal.store[resource] || 0) >= MIN_BATCH)
        .sort((a: any, b: any) => Game.map.getRoomLinearDistance(a.name, gateway.name)
            - Game.map.getRoomLinearDistance(b.name, gateway.name) || a.name.localeCompare(b.name));
    for (const donor of donors) {
        const sent = send(donor, gateway, resource, Math.min(need, stock(donor, resource) - reserve), TERMINAL_HEADROOM);
        if (sent) return sent;
    }
    return 0;
}

/** 任务是否还走当前这对 portal（出发房 + 目标房 + portal + 首个路径点）。 */
function samePair(job: any, pair: any): boolean {
    return job.sourceRoom === pair.from.room && job.targetRoom === pair.to.room
        && job.returnRoom === pair.portal && job.path?.[0]?.x === pair.from.x
        && job.path[0].y === pair.from.y;
}

/** 扣掉快照之后已到货的部分，得到真实净缺口。 */
function netShortage(local: any, intel: any, resource: string): number {
    const shortage = intel?.demand.find((row: any) => row.resource === resource)?.shortage || 0;
    // 库存快照已经包含更早的到货，只扣快照之后收到的量，避免同一批算两次。
    const pending = (local?.recentReceipts || []).reduce((n: number, r: any) =>
        n + (r.resource === resource && r.at >= intel?.at ? r.amount : 0), 0);
    return Math.max(0, shortage - pending);
}

/** 记一条到货回执（环形截断到 MAX_RECENT_RECEIPTS 条）。 */
function noteReceipt(local: any, resource: string, amount: number, at: number): void {
    const receipts = local.recentReceipts || (local.recentReceipts = []);
    receipts.push({ resource, amount, at });
    if (receipts.length > MAX_RECENT_RECEIPTS) receipts.splice(0, receipts.length - MAX_RECENT_RECEIPTS);
}

/** 造一条 supply 任务的 Memory 结构（带 lifetime 标记，由 crossShardHaul 执行）。 */
function supplyJob(pair: any, rule: any): any {
    return { supply: true, lifetime: true, originShard: ORIGIN, sourceRoom: pair.from.room, targetShard: DESTINATION,
        targetRoom: pair.to.room, returnRoom: pair.portal, resource: rule[0], reserve: rule[2],
        batch: BATCH, maxInFlight: 1, delivered: 0, enabled: true, inFlight: {},
        path: [{ shard: ORIGIN, roomName: pair.portal, x: pair.from.x, y: pair.from.y }] };
}

/** 源片派单：选当前最该搬的资源并返回 {key, job}，需要等待时 {wait:true}，无事可做返回 null。
 *  只由源片调用；在别的搬运爬选中同一资源之前，调用方要先转移已有租约。 */
function nextAssignment(current: any): any {
    const local = Memory.crossShardSupply;
    if (Game.shard.name !== ORIGIN || local?.enabled === false) return null;
    const intel = readIntel();
    if (!intel) return { wait: true };
    const route = local?.route; const end = intel.gateways?.[current.returnRoom];
    if (!route || route.portal !== current.returnRoom || route.from !== current.sourceRoom
        || route.to !== current.targetRoom || end?.room !== current.targetRoom) return null;
    if (end.free < TERMINAL_HEADROOM) return { wait: true };
    const source: any = Game.rooms[current.sourceRoom]; const point = (current.path?.path || current.path)?.[0];
    if (!source?.my || !source.terminal?.my || !source.terminal.isActive() || !point) return null;
    const pair = { portal: route.portal, from: { room: route.from, x: point.x, y: point.y }, to: end };
    const shipments = Memory.crossShardHauls || {};
    const busy = new Set<any>((Object.values(shipments) as any[]).filter((job: any) => job?.originShard === ORIGIN
        && (Object.keys(job.inFlight || {}).length || (!job.supply && job.enabled !== false
            && !job.done && job.amount > (job.delivered || 0)))).map((job: any) => job.resource));
    const staged: any[] = [];
    for (const { resource } of intel.demand) {
        const rule = POLICY[resource];
        if (!rule || current.resource === resource || busy.has(resource)
            || intel.at <= (local.recheckAfter?.[resource] || 0)) continue;
        const want = Math.min(BATCH, netShortage(local, intel, resource));
        if (want < MIN_BATCH) continue;
        const key = SUPPLY_JOB_PREFIX + resource; const queued = shipments[key];
        if (queued && (!queued.supply || queued.enabled === false || !samePair(queued, pair))) continue;
        const job = queued && !queued.done ? queued : supplyJob(pair, rule);
        const oneStore = Math.max(source.terminal.store[resource] || 0, source.storage?.store[resource] || 0);
        if (Math.min(want, stock(source, resource) - rule[2], oneStore) >= MIN_BATCH) return { key, job };
        staged.push({ rule, want, key, job });
    }
    // 能立刻装货就优先装货，而不是先去调运同一片的其它库存。
    if (staged.length) {
        const terminals = rooms();
        for (const { rule, want, key, job } of staged) {
            if (stage(source, terminals, rule, want) >= MIN_BATCH) return { key, job };
        }
        if (staged.some(({ rule: [resource, , reserve] }: any) => terminals.some((room: any) => room !== source
            && Math.min(stock(room, resource) - reserve, room.terminal.store[resource] || 0) >= MIN_BATCH)))
            return { wait: true };
    }
    return null;
}

/** 源片对账：重选最近 portal 对、清掉失效 supply 任务、按缺口补建任务并在有货时先备货。 */
function reconcile(local: any, terminals: any[], intel: any): void {
    if (!intel) { delete local.route; return; }
    const pair = selectPair(gateways(terminals, ORIGIN, DESTINATION), intel?.gateways);
    if (!pair) { delete local.route; return; }
    local.route = { portal: pair.portal, from: pair.from.room, to: pair.to.room, distance: pair.distance };
    const [source, shipments] = [Game.rooms[pair.from.room], Memory.crossShardHauls || (Memory.crossShardHauls = {})];
    for (const [key, job] of Object.entries(shipments as any) as [string, any][]) {
        if (!job?.supply || Object.keys(job.inFlight || {}).length) continue;
        if (job.done || job.enabled === false || !samePair(job, pair) || netShortage(local, intel, job.resource) < MIN_BATCH)
            delete shipments[key];
    }
    const active = (Object.values(shipments) as any[]).filter((job: any) => job && job.originShard === ORIGIN
        && (Object.keys(job.inFlight || {}).length || (job.enabled !== false && !job.done
            && (job.supply || job.amount > (job.delivered || 0)))));
    const underway = active.filter((job: any) => job.supply);
    // 最近端点变了就只让已装货的那趟走完：旧路线不再派新活，两条路线不并存。
    for (const job of underway) {
        if (!samePair(job, pair)) job.enabled = false;
    }
    if (underway.some((job: any) => !samePair(job, pair))) return;
    let staged = false;
    for (const job of underway) {
        if (!job.supply || job.enabled === false) continue;
        const rule = POLICY[job.resource];
        if (rule && !staged) {
            staged = stage(source, terminals, rule, Math.min(BATCH, netShortage(local, intel, job.resource))) > 0;
        }
    }
    if (pair.to.free < TERMINAL_HEADROOM || !source.spawn?.length) return;
    const cap = courierCap();
    const busyResources = new Set<any>(active.map((job: any) => job.resource));
    let spare = cap - active.length;
    for (const { resource } of intel.demand) {
        if (spare <= 0) break;
        const rule = POLICY[resource];
        const shortage = netShortage(local, intel, resource);
        if (!rule || busyResources.has(resource) || intel.at <= (local.recheckAfter?.[resource] || 0)
            || !(shortage >= MIN_BATCH)) continue;
        const batch = Math.floor(Math.min(BATCH, shortage) / 50) * 50;
        if (stock(source, resource) - rule[2] < batch) {
            if (!staged) staged = stage(source, terminals, rule, batch) > 0;
            continue; // 只有 terminal 真的把货发出去了，才在下一轮派爬。
        }
        const key = SUPPLY_JOB_PREFIX + resource;
        shipments[key] = supplyJob(pair, rule);
        busyResources.add(resource);
        spare--;
    }
}

/** 目标片分货：把各 hub 刚到的货发给缺货房，返回本轮是否发出过。 */
function distribute(terminals: any[], incoming: any): boolean {
    let transferred = false;
    for (const [gatewayName, cargo] of Object.entries(incoming) as [string, any][]) {
        const gateway = terminals.find((room: any) => room.name === gatewayName);
        if (!gateway) { delete incoming[gatewayName]; continue; }
        for (const [resource, entry] of Object.entries(cargo as { [key: string]: any })) {
            const rule = POLICY[resource];
            if (!rule || entry.amount < MIN_BATCH || Game.time - entry.tick > 1500) { delete cargo[resource]; continue; }
            const total = terminals.reduce((n: number, room: any) => n + stock(room, resource), 0);
            const keep = eligible(gateway, rule) ? Math.min(rule[1], Math.ceil(total / terminals.length)) : 0;
            const have = Math.min(entry.amount, stock(gateway, resource) - keep, gateway.terminal.store[resource] || 0);
            if (have < MIN_BATCH) continue;
            const targets = terminals.filter((room: any) => room !== gateway && eligible(room, rule))
                .map((room: any) => ({ room, need: rule[1] - stock(room, resource) }))
                .filter((x: any) => x.need >= MIN_BATCH)
                .sort((a: any, b: any) => b.need - a.need || Game.map.getRoomLinearDistance(gatewayName, a.room.name)
                    - Game.map.getRoomLinearDistance(gatewayName, b.room.name) || a.room.name.localeCompare(b.room.name));
            if (!targets.length) { delete cargo[resource]; continue; }
            for (const { room, need } of targets) {
                const sent = send(gateway, room, resource, Math.min(have, need), TERMINAL_HEADROOM);
                if (sent) { entry.amount -= sent; transferred = true; break; }
            }
        }
        if (!Object.keys(cargo).length) delete incoming[gatewayName];
    }
    return transferred;
}

/** 片内平衡：每 10 tick 做一次 T3/常用 boost/工厂的小额调拨（不动 distribute 已认领的货）。
 *  全局够用不等于每房都够：缺的地区从富余房就近补，T3 优先补 E58S26 这类战斗消耗房。 */
function balanceLocalSupply(terminals: any[], incoming: any): void {
    for (const resource of LOCAL_BALANCE) {
        const rule = POLICY[resource];
        if (!rule) continue;
        const target = rule[1];
        const balances = terminals.map((room: any) => {
            const held = stock(room, resource);
            const reserved = eligible(room, rule) ? target : 0;
            const committed = incoming?.[room.name]?.[resource]?.amount || 0;
            return { room, need: Math.max(0, reserved - held), spare: Math.min(room.terminal.store[resource] || 0,
                held - reserved - committed) };
        });
        const donors = balances.filter((b: any) => b.spare >= MIN_BATCH
            && !b.room.terminal.cooldown && !b.room.terminal._send);
        if (!donors.length) continue;
        const repair = (room: any): boolean => resource === "LH" && global.StationDefense?.repairWorkerBoost?.(room) === true;
        const targets = balances.filter((b: any) => b.need >= MIN_BATCH).sort((a: any, b: any) =>
            Number(repair(b.room)) - Number(repair(a.room)) || b.need - a.need
            || a.room.name.localeCompare(b.room.name));
        for (const to of targets) {
            const ranked = donors.filter((b: any) => !b.room.terminal._send)
                .map((b: any) => ({ ...b, distance: Game.map.getRoomLinearDistance(b.room.name, to.room.name) }))
                .sort((a: any, b: any) => a.distance - b.distance || b.spare - a.spare || a.room.name.localeCompare(b.room.name));
            const description = COMPRESSED_INPUTS.has(resource) ? "local bar balance" : "local T3/boost balance";
            let sent = 0;
            for (const from of ranked) {
                if (from.room.terminal._send) continue;
                sent = send(from.room, to.room, resource,
                    Math.min(BATCH, from.spare, to.need), TERMINAL_HEADROOM, description);
                if (sent) break;
            }
            if (sent) break;
        }
    }
}

/** 在途搬运爬上限（Memory.crossShardHaulMaxInFlight 可调低，最多 MAX_COURIERS）。 */
function courierCap(): number {
    const configured = Number(Memory.crossShardHaulMaxInFlight);
    return Number.isFinite(configured) && configured >= 1
        ? Math.min(MAX_COURIERS, Math.floor(configured)) : MAX_COURIERS;
}

const pro: any = {
    /** 目标片每 10t 分货/片内平衡（快照每 100t 发布）；源片每 20t 对账派单。 */
    exec(): void {
        const shard = Game.shard.name;
        if (shard !== ORIGIN && shard !== DESTINATION) return;
        const local = state();
        if (local.enabled === false) {
            if (shard === DESTINATION && Game.time % SNAPSHOT_INTERVAL === 0)
                ManagerCrossShard.publishSupplyIntel({ at: Date.now(), gateways: {}, demand: [] });
            return;
        }
        if (shard === DESTINATION) {
            if (Game.time % 10 !== 0) return;
            const scheduled = Game.time % SNAPSHOT_INTERVAL === 0;
            const publish = scheduled || !ManagerCrossShard.localShardData?.[ManagerCrossShard.SUPPLY_INTEL_KEY];
            const incoming = local.incoming && Object.keys(local.incoming).length ? local.incoming : null;
            const terminals: any = rooms();
            if (publish) {
                const ends = gateways(terminals, DESTINATION, ORIGIN);
                for (const hub of Object.values(ends) as any[]) hub.free = free(Game.rooms[hub.room].terminal);
                ManagerCrossShard.publishSupplyIntel({ at: Date.now(), gateways: ends, demand: demands(terminals),
                    couriers: (Object.values(Game.creeps) as any[]).filter((c: any) => c.memory.role === COURIER_ROLE
                        && c.memory.tasks?.some((t: any) => t.supply)).map((c: any) => c.name) });
            }
            if (incoming) distribute(terminals, incoming);
            balanceLocalSupply(terminals, local.incoming);
        } else {
            if (Game.time % 20 !== 0) return;
            const intel = readIntel();
            if (Game.time % SNAPSHOT_INTERVAL === 0 || (!local.route && intel && local.lastIntelAt !== intel.at)) {
                local.lastIntelAt = intel?.at;
                reconcile(local, rooms(), intel);
            }
        }
    },

    /** 每趟装货上限：只要目标还有缺口就按整批 BATCH 装（用户 2026-12-04 要求搬满）。 */
    loadLimit(job: any): number {
        const local = Memory.crossShardSupply;
        const intel = readIntel();
        const end = intel?.gateways?.[job.returnRoom];
        if (job.enabled === false || job.done || local?.enabled === false || local?.route?.portal !== job.returnRoom
            || local.route.from !== job.sourceRoom || local.route.to !== job.targetRoom
            || end?.room !== job.targetRoom || end.free < TERMINAL_HEADROOM) return 0;
        // 用户 2026-12-04：一定要搬满。只要目标还有缺口，每趟就按满编 1250 装载，不按缺口裁剪
        // （「只缺 500 就搬 500」会让管道永远贴着缺口跑、一直缺）；出发房存量不够时由下游
        // availableStock / withdraw 的 min() 自然减量。
        return netShortage(local, intel, job.resource) > 0 ? BATCH : 0;
    },

    /** 源片派单入口：返回 {key, job} / {wait:true} / null（实现见上面的 nextAssignment）。 */
    nextAssignment,

    /** 是否还想再装一趟：情报缺失，或净缺口仍 ≥ 最小批次。 */
    wantsAnotherLoad(resource: string): boolean {
        const intel = readIntel();
        return Memory.crossShardSupply?.enabled !== false
            && (!intel || netShortage(Memory.crossShardSupply, intel, resource) >= MIN_BATCH);
    },

    /** 记录到货回执（供 netShortage 扣减快照之后的收货）。 */
    recordReceipt(resource: string, amount: number, at: number): void {
        noteReceipt(state(), resource, amount, at);
    },

    /** 目标片能量缺口（折算电池数）：仅 shard2 且开关打开时非 0。 */
    energyDeficit(): number {
        if (Game.shard.name !== DESTINATION) return 0;
        return energyBatteryDemand(rooms());
    },

    /** 源片工厂/供给用：目标片当前还需要多少 battery（无 intel 时为 0）。 */
    batteryExportNeed(): number {
        if (Game.shard.name !== ORIGIN || !Memory.crossShardEnergy
            || Memory.crossShardEnergy.enabled !== true) return 0;
        const intel = readIntel();
        if (!intel) return 0;
        return netShortage(state(), intel, RESOURCE_BATTERY);
    },

    /** 目标片能量缺口折算电池数（对外暴露给工厂块）。 */
    energyBatteryDemand,

    /** 在途搬运爬上限（对外暴露给 crossShardHaul）。 */
    courierCap,

    /** 该搬运爬是否还活着或仍在本轮快照的名单里。 */
    courierSeen(name: string): boolean {
        return !!Game.creeps[name] || !!readIntel()?.couriers?.includes(name);
    },

    /** 目标片记账：hub 收到 amount 的 resource（跨分片记忆里累加，并记回执）。 */
    recordDelivery(room: string, resource: string, amount: number): void {
        const local = state();
        const incoming = local.incoming || (local.incoming = {});
        const cargo = incoming[room] || (incoming[room] = {});
        const entry = cargo[resource] || (cargo[resource] = { amount: 0 });
        entry.amount += amount;
        entry.tick = Game.time;
        noteReceipt(local, resource, amount, Date.now());
    },
};

global.StrategyCrossShardSupply = pro;

export { pro as crossShardSupply };
