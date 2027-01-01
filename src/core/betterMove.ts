/**
 * 超级移动优化 hotfix 0.9.4（Scorpior 的 BetterMove 0.9.x）——TypeScript 移植版。
 *
 * 原文件：modules/超级移动优化hotfix 0.9.4.js（1783 行）。作者 Scorpior，date 2020/3/30。
 *
 * 职责：creep 对穿（swap）+ 跨房寻路（findRoute 定 route 再 PathFinder 定 path）+
 *      全局路径缓存 + 房间代价矩阵（CostMatrix）缓存，并把 Creep.prototype.moveTo 整体重写。
 *
 * 会影响哪些 moveTo 参数：reusePath、serializeMemory、noPathFinding、ignore、avoid、
 *      serialize 这 6 项失效（本模块自己管缓存）；其余参数（visualizePathStyle、range、
 *      ignoreDestructibleStructures、ignoreCreeps、ignoreRoads、plainCost、swampCost、
 *      maxRooms、maxOps、maxCost、heuristicWeight、costCallback）继续生效。
 *      新增 ignoreSwamps、bypassHostileCreeps、bypassRange；新增 ERR_INVALID_ARGS。
 *
 * 行为与 JS 版（modules/超级移动优化hotfix 0.9.4.js）保持同步，含仓库内的对穿保护、
 *      终点防死锁等修复（见各函数注释）；类型以宽松 any 为主，保持 es2018 兼容。
 *
 * changelog 要点（0.1.0 → 0.9.4）：0.1.x 完成正向移动与工地/建筑判定；0.9.0 起启用自动
 * 清理缓存、保留 ignoreCreeps、增加 storage 附近对穿检查与敌对 rampart 识别；0.9.1~0.9.2
 * 修绕路/跨房 bug 并把统计改为 cache miss 开销；0.9.3 取消路径反向复用、识别新手墙封闭房间、
 * 增加 avoidRooms；0.9.4 优化路径复用、按挡路建筑自动设中立房 CostMatrix 过期时间、增加 ob
 * 寻路与 deletePathInRoom 接口。未启用项（move / findClosestByPath / flee / autoVisual）
 * 只保留开关与统计字段，没有实际实现。
 */


/** *************************************
 *  模块参数
 */
// 初始化参数（【未启用】的开关保留，改 true 才生效）
const config: { [key: string]: any } = {
    地图房号最大数字超过100: false,
    changeMove: true,   // 【未启用】为 creep.move 增加对穿能力
    changeMoveTo: true, // 全面优化 creep.moveTo，跨房移动也可以一个 moveTo 解决问题
    changeFindClostestByPath: true,     // 【未启用】轻度修改 findClosestByPath，默认按 ignoreCreeps 找最短
    autoVisual: false,  // 【未启用】
    enableFlee: false   // 【未启用】是否添加 flee()，注意会往 Creep.prototype 加官方未有的键
};
// 运行时参数
let pathClearDelay: any = 3000;  // 清理相应时间内都未被再次使用的路径，同时清理死亡 creep 的缓存，undefined 表示不清理
let hostileCostMatrixClearDelay: any = 500; // 自动清理相应时间前创建的其他玩家房间的 costMatrix
const coreLayoutRange = 3; // 核心布局半径，离 storage 这个范围内频繁检查对穿（减少堵路等待）
/**
 * 默认回避房间种子：仅在 Memory.betterMoveAvoidRooms 从未初始化（非数组）时写入一次。
 * 运行时完全以 Memory.betterMoveAvoidRooms 为唯一来源，不再在代码里写死覆盖。
 */
const DEFAULT_AVOID_ROOMS: string[] = [
    "W33N51", "W31N53", "E55S33", "E56S33", "E56S38", "W21N54", "E59S29", "W36N52", "W31N59",
];
/** 回避房间自动复检默认周期（tick，5 万 tick；可在 Memory.betterMoveAvoidRecheckTicks 调整）。 */
const DEFAULT_AVOID_RECHECK_TICKS = 50000;
/** shard3 派发回避房游荡 scout 的最低 bucket 门槛。 */
const SHARD3_AVOID_SCOUT_MIN_BUCKET = 6000;
/** 单只游荡 scout 最多串联检查的回避房数量。 */
const AVOID_SCOUT_MAX_ROOMS = 8;
/** 派出 scout 后等待视野回报的超时（超时未达则视为不可达/被塔击杀，等下个周期再检）。 */
const AVOID_SCOUT_TIMEOUT = 1500;
let avoidRooms: { [roomName: string]: number } = {}; // 运行时由 Memory.betterMoveAvoidRooms 同步
let activeBypassAvoidRoom = ""; // avoidCheckScout 专用的单房放行标记
const avoidExits: any = {
    'fromRoom': 'toRoom'
};   // 【未启用】单向屏蔽房间的一些出口，永不从 fromRoom 踏入 toRoom
let observers: any[] = ['668b88aa9b17d39e3c7df2e4'];  // 想用 ob 寻路就把 ob 的 id 放这里（初始化时换成对象）

/** *************************************
 *  局部缓存
 */
/** 用于登记 ob 调用，在相应的 tick 查看房间对象。【未启用】 */
const obTimer: { [time: string]: any[] } = {};
let obTick = Game.time;
/** 缓存 path（双层 map：start.x+start.y -> end.x+end.y -> path[]） */
const globalPathCache: any = {};
/** 用于记录 path 被使用的时间，清理长期未被使用的 path */
const pathCacheTimer: { [time: string]: any[] } = {};
/** 缓存每个 creep 使用 path 的情况 */
const creepPathCache: any = {};
/** 缓存每个 creep 最后一次移动的 tick */
const creepMoveCache: any = {};
// 本 tick 被别的爬经 trySwap 推过一步的爬：自己的后续 moveTo/move 不得再覆盖这次让位意图。
const pushedMoveCache: any = {};
const emptyCostMatrix: any = new PathFinder.CostMatrix();
/** true 存 ignoreDestructibleStructures == true 的，false 同理 */
const costMatrixCache: any = {};
/** 用于记录 costMatrix 的创建时间，清理过期 costMatrix */
const costMatrixCacheTimer: { [time: string]: any[] } = {};
let autoClearTick = Game.time;  // 用于避免重复清理缓存

const obstacles = new Set<string>(OBSTACLE_OBJECT_TYPES as any);
const creepProto: any = Creep.prototype;
const originMove = creepProto.move;
const originMoveTo = creepProto.moveTo;

// 统计变量：CPU 统计会在每次 moveTo 前后调用 Game.cpu.getUsed()。
// 20 CPU 额度下默认关闭，仅在诊断时通过 BetterMove.setCpuStats(true) 临时启用。
let enableCpuStats = false;
let bootSearchCount = -1;
let startTime: any;
let endTime: any;
let startCacheSearch: any;
const analyzeCPU: any = { // 统计相关函数总耗时
    move: { sum: 0, calls: 0 },
    moveTo: { sum: 0, calls: 0 },
    findClosestByPath: { sum: 0, calls: 0 }
};
let pathCounter = 0;
let testCacheHits = 0;
let testCacheMiss = 0;
let testNormal = 0;
let testNearStorageCheck = 0;
let testNearStorageSwap = 0;
let testTrySwap = 0;
let testBypass = 0;
let normalLogicalCost = 0;
let cacheHitCost = 0;
let cacheMissCost = 0;
const unWalkableCCost = 255;

/** *************************************
 *  util functions
 */
const reg1 = /^([WE])([0-9]+)([NS])([0-9]+)$/;    // parse 得到 ['E28N7','E','28','N','7']

/**
 * 把 RoomPosition 统一到大地图坐标（跨房比较距离用），平均单次开销约 0.00005。
 * @param {RoomPosition} pos
 */
function formalize(pos: any): any {
    const splited: any = reg1.exec(pos.roomName);
    if (splited && splited.length === 5) {
        return { // 如果这里出现类型错误，说明房间名不是正确格式但通过了 parse，小概率事件
            x: (splited[1] === 'W' ? -splited[2] : +splited[2] + 1) * 50 + pos.x,
            y: (splited[3] === 'N' ? -splited[4] : +splited[4] + 1) * 50 + pos.y
        };
    } // else 房间名字不是正确格式
    return {};
}

/**
 * 阉割版 isEqualTo，省掉 RoomPosition 的构造和 objectId 比较，提速。
 * @param {RoomPosition} pos1
 * @param {RoomPosition} pos2
 */
function isEqual(pos1: any, pos2: any): boolean {
    return pos1.x === pos2.x && pos1.y === pos2.y && pos1.roomName === pos2.roomName;
}

/**
 * 兼容房间边界的「相邻」判断：参数有 x / y 属性即可（可传形式化后的坐标）。
 * 同房直接比差值；跨房时先用大地图坐标换算，边界点才会相邻。
 * @param {RoomPosition} pos1
 * @param {RoomPosition} pos2
 */
function isNear(pos1: any, pos2: any): boolean {
    if (pos1.roomName === pos2.roomName) {    // undefined == undefined 也成立
        return -1 <= pos1.x - pos2.x && pos1.x - pos2.x <= 1 && -1 <= pos1.y - pos2.y && pos1.y - pos2.y <= 1;
    } else if (pos1.roomName && pos2.roomName) {    // 是完整的 RoomPosition
        if (pos1.x + pos2.x !== 49 && pos1.y + pos2.y !== 49) return false;    // 肯定不是两个边界点，约 0.00003 cpu
        // start
        const splited1: any = reg1.exec(pos1.roomName);
        const splited2: any = reg1.exec(pos2.roomName);
        if (splited1 && splited1.length === 5 && splited2 && splited2.length === 5) {
            // 统一到大地图坐标
            const formalizedEW = (splited1[1] === 'W' ? -splited1[2] : +splited1[2] + 1) * 50 + pos1.x - (splited2[1] === 'W' ? -splited2[2] : +splited2[2] + 1) * 50 - pos2.x;
            const formalizedNS = (splited1[3] === 'N' ? -splited1[4] : +splited1[4] + 1) * 50 + pos1.y - (splited2[3] === 'N' ? -splited2[4] : +splited2[4] + 1) * 50 - pos2.y;
            return -1 <= formalizedEW && formalizedEW <= 1 && -1 <= formalizedNS && formalizedNS <= 1;
        }
        // end - start = 0.00077 cpu
    }
    return false;
}

/**
 * 判断两点是否在 range 内，跨房时用形式化坐标补足房间差。
 * @param {RoomPosition} pos1
 * @param {RoomPosition} pos2
 */
function inRange(pos1: any, pos2: any, range?: number): any {
    // 单参递归（formalize 后）沿用默认 range 0
    if (range === undefined) range = 0;
    if (pos1.roomName === pos2.roomName) {
        return -range <= pos1.x - pos2.x && pos1.x - pos2.x <= range && -range <= pos1.y - pos2.y && pos1.y - pos2.y <= range;
    } else {
        pos1 = formalize(pos1);
        pos2 = formalize(pos2);
        return pos1.x && pos2.x && inRange(pos1, pos2);
    }
}

/** 本 tick 边界落点占用登记：防止多个边界 creep 同时选到同一块内侧落点。 */
let borderClaimTick = -1;
let moveIntentTick = -1;
const borderTileClaims: { [key: string]: string } = {};
const moveIntentTargets: { [key: string]: string } = {};
function resetBorderTileClaims(): void {
    if (borderClaimTick === Game.time) return;
    borderClaimTick = Game.time;
    for (const k in borderTileClaims) delete borderTileClaims[k];
}
/** 记录本 tick 已经发出的移动意图（用于边界落点避开其他爬即将踏上的格）。 */
function recordMoveIntent(creep: any, dir: any): void {
    if (!creep || !creep.pos || !creep.name || typeof dir !== 'number' || dir < 1 || dir > 8) return;
    if (moveIntentTick !== Game.time) {
        moveIntentTick = Game.time;
        for (const k in moveIntentTargets) delete moveIntentTargets[k];
    }
    const dx = [0, 0, 1, 1, 1, 0, -1, -1, -1][dir];
    const dy = [0, -1, -1, 0, 1, 1, 1, 0, -1][dir];
    const x = creep.pos.x + dx;
    const y = creep.pos.y + dy;
    if (x < 0 || x > 49 || y < 0 || y > 49) return;
    moveIntentTargets[creep.name] = creep.pos.roomName + ':' + x + ':' + y;
}
function issueOriginMove(creep: any, dir: any): any {
    const code = originMove.call(creep, dir);
    if (code === OK) recordMoveIntent(creep, dir);
    return code;
}

/** 每只 creep 最近一 tick 的 moveTo 目标（仅短期保留）：判断挡路者是否也在前进，
 *  避免同向跟车被 trySwap 反向推着原地反复互换。 */
let moveGoalTick = -1;
let currentMoveGoals: { [key: string]: any } = {};
let previousMoveGoals: { [key: string]: any } = {};
function noteMoveGoal(creep: any, toPos: any): void {
    if (!creep || !creep.name || !creep.pos || !toPos || typeof toPos.x !== "number" || typeof toPos.y !== "number") return;
    if (moveGoalTick !== Game.time) {
        moveGoalTick = Game.time;
        previousMoveGoals = currentMoveGoals;
        currentMoveGoals = {};
    }
    const existing = currentMoveGoals[creep.name];
    if (existing) {
        existing.x = toPos.x; existing.y = toPos.y; existing.roomName = toPos.roomName;
        return;
    }
    const prev = previousMoveGoals[creep.name];
    currentMoveGoals[creep.name] = {
        x: toPos.x, y: toPos.y, roomName: toPos.roomName,
        px: creep.pos.x, py: creep.pos.y, t: Game.time,
        moved: !!(prev && (prev.px !== creep.pos.x || prev.py !== creep.pos.y)),
    };
}
function recentMoveGoal(creep: any): any {
    if (!creep || !creep.name) return undefined;
    if (moveGoalTick === Game.time) return currentMoveGoals[creep.name] || previousMoveGoals[creep.name];
    return currentMoveGoals[creep.name];
}
/** 前车上 tick 是否真的移动过：只对仍在前进的同向车队让行，卡住的车不能无限等。 */
function blockerMovedLastTick(creep: any): boolean {
    if (!creep || !creep.name || !creep.pos) return false;
    if (moveGoalTick === Game.time) {
        const cur = currentMoveGoals[creep.name];
        if (cur) return !!cur.moved;
        const prev = previousMoveGoals[creep.name];
        if (!prev || prev.t < Game.time - 1) return false;
        return prev.px !== creep.pos.x || prev.py !== creep.pos.y;
    }
    const last = currentMoveGoals[creep.name];
    if (!last || last.t < Game.time - 1) return false;
    return last.px !== creep.pos.x || last.py !== creep.pos.y;
}
/**
 * 挡路者是否正朝推者所在方向前进。
 * true=相向（应交换位置让双方继续）；false=同向/侧向（不要反向推它，让双方各自
 * 前进一步形成车队）；undefined=无目标情报（保持旧的推开清障逻辑）。
 */
function blockerMovingToward(blocker: any, pusher: any): boolean | undefined {
    const goal = recentMoveGoal(blocker);
    if (!goal) return undefined;
    const from = formalize(blocker.pos);
    const to = formalize(goal);
    const target = formalize(pusher.pos);
    if (from.x === undefined || to.x === undefined || target.x === undefined) return undefined;
    const gdx = to.x - from.x; const gdy = to.y - from.y;
    const adx = target.x - from.x; const ady = target.y - from.y;
    if ((!gdx && !gdy) || (!adx && !ady)) return undefined;
    return Math.sign(gdx) === Math.sign(adx) && Math.sign(gdy) === Math.sign(ady);
}

/** 边界点对应方向的相邻房间名；不是边界或地图边缘返回 undefined。 */
function borderNeighborRoom(pos: any): string | undefined {
    if (!pos || !pos.roomName) return undefined;
    const room = Game.rooms[pos.roomName];
    if (!room) return undefined;
    let dir: any;
    if (pos.y === 0) dir = TOP;
    else if (pos.y === 49) dir = BOTTOM;
    else if (pos.x === 0) dir = LEFT;
    else if (pos.x === 49) dir = RIGHT;
    else return undefined;
    const exits: any = Game.map.describeExits(pos.roomName);
    return exits && exits[dir];
}

function borderNextRoomName(fromRoom: string, toRoom: string): string | undefined {
    if (fromRoom === toRoom) return undefined;
    try {
        const route: any = Game.map.findRoute(fromRoom, toRoom, { routeCallback });
        if (Array.isArray(route) && route.length) return route[0].room;
    } catch (e) { /* ignore */ }
    return undefined;
}

/**
 * creep 站在房间边界时，若要往本房内侧走（或绕到非当前边界方向的出口），
 * 直接按目标方位找一块不会与同 tick 其他 creep 抢位的内侧落点并迈出边界。
 * 返回落点坐标；若应让原逻辑处理（例如正常跨房）则返回 undefined。
 */
function borderSafeInteriorStep(creep: any, toPos: any): any {
    const pos = creep.pos;
    if (!pos || !pos.isBorder || !pos.isBorder()) return undefined;
    // 跨到当前边界方向的相邻房：交给原跨房寻路逻辑（引擎会按出口方向弹出）。
    if (toPos.roomName !== pos.roomName) {
        const neighbor = borderNeighborRoom(pos);
        const nextRoom = borderNextRoomName(pos.roomName, toPos.roomName);
        if (neighbor && (!nextRoom || nextRoom === neighbor)) return undefined;
    }
    const room = creep.room || Game.rooms[pos.roomName];
    if (!room) return undefined;
    const candidates: any[] = [];
    if (pos.y === 0 || pos.y === 49) {
        const ny = pos.y === 0 ? 1 : 48;
        for (const nx of [pos.x - 1, pos.x, pos.x + 1]) {
            if (nx < 1 || nx > 48) continue;
            candidates.push({ x: nx, y: ny, roomName: pos.roomName });
        }
    } else if (pos.x === 0 || pos.x === 49) {
        const nx = pos.x === 0 ? 1 : 48;
        for (const ny of [pos.y - 1, pos.y, pos.y + 1]) {
            if (ny < 1 || ny > 48) continue;
            candidates.push({ x: nx, y: ny, roomName: pos.roomName });
        }
    } else return undefined;
    if (!candidates.length) return undefined;
    resetBorderTileClaims();
    const desired = formalize(toPos);
    let best: any;
    let bestScore = Infinity;
    for (const c of candidates) {
        const terrain = room.getTerrain().get(c.x, c.y);
        if (terrain === TERRAIN_MASK_WALL) continue;
        // 目标格上的其他 creep / 阻挡建筑 / 资源点都不落。
        if (!room.lookForAt) continue;
        if ((room.lookForAt(LOOK_SOURCES, c.x, c.y) || []).length
            || (room.lookForAt(LOOK_MINERALS, c.x, c.y) || []).length
            || (typeof LOOK_DEPOSITS !== 'undefined' && (room.lookForAt(LOOK_DEPOSITS, c.x, c.y) || []).length)
            || (typeof LOOK_POWER_CREEPS !== 'undefined' && (room.lookForAt(LOOK_POWER_CREEPS, c.x, c.y) || []).length)) continue;
        const sites: any = room.lookForAt(LOOK_CONSTRUCTION_SITES, c.x, c.y) || [];
        let blocked = false;
        for (const site of sites) {
            if (site.my && obstacles.has(site.structureType)) { blocked = true; break; }
        }
        if (blocked) continue;
        for (const st of room.lookForAt(LOOK_STRUCTURES, c.x, c.y) || []) {
            if ((!st.hits || st.ticksToDeploy) || obstacles.has(st.structureType) || isClosedRampart(st)) {
                blocked = true;
                break;
            }
        }
        if (blocked) continue;
        const tileCreeps: any = room.lookForAt(LOOK_CREEPS, c.x, c.y) || [];
        let occupied = false;
        for (const oc of tileCreeps) {
            if (oc.id !== creep.id) { occupied = true; break; }
        }
        if (occupied) continue;
        if (borderTileClaims[c.roomName + ':' + c.x + ':' + c.y]) continue;
        // 同 tick 可能一步走进该格的 creep 都必须与它相邻；避开有邻居 creep 的落点，
        // 从源头消除落点碰撞（例如相邻两路同时汇入同一格）。
        let adjacent = 0;
        const ckey = c.roomName + ':' + c.x + ':' + c.y;
        const nearCreeps: any[] = [];
        if (typeof room.lookForAtArea === 'function') {
            for (const item of (room.lookForAtArea(LOOK_CREEPS, c.y - 1, c.x - 1, c.y + 1, c.x + 1, true) || [])) {
                if (item && item.creep) nearCreeps.push(item.creep);
            }
        } else if (typeof room.lookForAt === 'function') {
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    for (const oc of (room.lookForAt(LOOK_CREEPS, c.x + dx, c.y + dy) || [])) nearCreeps.push(oc);
                }
            }
        }
        for (const oc of nearCreeps) {
            if (!oc || oc.id === creep.id) continue;
            // 本 tick 已下发移动且明确不是走向该格的其他爬不会撞上落点，不必为它绕开。
            const dest = moveIntentTick === Game.time ? moveIntentTargets[oc.name] : undefined;
            if (dest === ckey) adjacent += 100;
            else if (!dest) adjacent++;
        }
        const cf = formalize(c);
        const dist = desired.x ? Math.abs(cf.x - desired.x) + Math.abs(cf.y - desired.y) : 0;
        const score = adjacent * 1000 + dist * 10 + (c.x === toPos.x && c.y === toPos.y ? 0 : 1);
        if (score < bestScore) {
            bestScore = score;
            best = c;
        }
    }
    if (!best) return undefined;
    borderTileClaims[best.roomName + ':' + best.x + ':' + best.y] = creep.name;
    return best;
}

/**
 * fromPos 与 toPos 是 PathFinder 路径上的两步：要么同房相邻，要么跨房边界点。
 * 跨房只按出口方向返回上/下/左/右（引擎会自动把人弹到隔壁房间）。
 * @param {RoomPosition} fromPos
 * @param {RoomPosition} toPos
 */
function getDirection(fromPos: any, toPos: any): any {
    if (fromPos.roomName === toPos.roomName) {
        if (toPos.x > fromPos.x) {    // 下一步在右边
            if (toPos.y > fromPos.y) {    // 下一步在下面
                return BOTTOM_RIGHT;
            } else if (toPos.y === fromPos.y) { // 下一步在正右
                return RIGHT;
            }
            return TOP_RIGHT;   // 下一步在上面
        } else if (toPos.x === fromPos.x) { // 横向相等
            if (toPos.y > fromPos.y) {    // 下一步在下面
                return BOTTOM;
            } else if (toPos.y < fromPos.y) {
                return TOP;
            }
        } else {  // 下一步在左边
            if (toPos.y > fromPos.y) {    // 下一步在下面
                return BOTTOM_LEFT;
            } else if (toPos.y === fromPos.y) {
                return LEFT;
            }
            return TOP_LEFT;
        }
    } else {  // 房间边界点
        if (fromPos.x === 0 || fromPos.x === 49) {  // 左右相邻的房间，只需上下移动（左右边界会自动弹过去）
            if (toPos.y > fromPos.y) {   // 下一步在下面
                return BOTTOM;
            } else if (toPos.y < fromPos.y) { // 下一步在上
                return TOP;
            } // else 正左正右
            return fromPos.x ? RIGHT : LEFT;
        } else if (fromPos.y === 0 || fromPos.y === 49) {    // 上下相邻的房间，只需左右移动（上下边界会自动弹过去）
            if (toPos.x > fromPos.x) {    // 下一步在右边
                return RIGHT;
            } else if (toPos.x < fromPos.x) {
                return LEFT;
            } // else 正上正下
            return fromPos.y ? BOTTOM : TOP;
        }
        return undefined;
    }
    return undefined;
}

const reg2 = /^[WE]([0-9]+)[NS]([0-9]+)$/;    // parse 得到 ['E28N7','28','7']
/** 高速路房判断：房号能被 10 整除；大厅/远距离房号方案由 config 开关切换。 */
const isHighWay: (roomName: string) => boolean = config.地图房号最大数字超过100 ?
    (roomName: string): boolean => {
        const splited: any = reg2.exec(roomName);
        return splited[1] % 10 === 0 || splited[2] % 10 === 0;
    } :
    (roomName: string): boolean => {
        // E0 || E10 || E1S0 || [E10S0|E1S10] || [E10S10]，比正则再除快
        return roomName[1] === "0" || roomName[2] === "0" || roomName[3] === "0" || roomName[4] === "0" || roomName[5] === "0";
    };

/**
 * 缓存的路径和当前 moveTo 参数是否等价（缓存只按这三个开关分桶）。
 * @param {MyPath} path
 * @param {*} ops
 */
function isSameOps(path: any, ops: any): boolean {
    return path.ignoreRoads === !!ops.ignoreRoads &&
        path.ignoreSwamps === !!ops.ignoreSwamps &&
        path.ignoreStructures === !!ops.ignoreDestructibleStructures &&
        (path.avoidSig || "") === avoidCacheSig();
}

/**
 * 从 body 尾部往前找有没有存活的目标部件（0.9.x 约定：前面的部件先死）。
 * @param {BodyPartDefinition[]} body
 * @param {BodyPartConstant} type
 */
function hasActiveBodypart(body: any, type: any): boolean {
    if (!body) {
        return true;
    }

    for (let i = body.length - 1; i >= 0; i--) {
        if (body[i].hits <= 0)
            break;
        if (body[i].type === type)
            return true;
    }

    return false;
}

/** 是否敌对且非 public 的 rampart（看不见里面的私有 rampart 当墙处理）。 */
function isClosedRampart(structure: any): boolean {
    return structure.structureType === STRUCTURE_RAMPART && !structure.my && !structure.isPublic;
}

/**
 * 查看 pos 上是否有挡路建筑：自己的工地、新手墙/部署中的 invaderCore、不可走建筑、私有 rampart。
 * 用 room.lookForAt 比 pos.lookFor 快（最多 3 个建筑重叠）。
 * @param {Room} room
 * @param {RoomPosition} pos
 * @param {boolean} ignoreStructures
 */
function isObstacleStructure(room: any, pos: any, ignoreStructures: any): boolean {
    const consSite = room.lookForAt(LOOK_CONSTRUCTION_SITES, pos);
    if (0 in consSite && consSite[0].my && obstacles.has(consSite[0].structureType)) {  // 工地会挡路
        return true;
    }
    for (const s of room.lookForAt(LOOK_STRUCTURES, pos)) {
        if (!s.hits || s.ticksToDeploy) {     // 是新手墙或者无敌中的 invaderCore
            return true;
        } else if (!ignoreStructures && (obstacles.has(s.structureType) || isClosedRampart(s))) {
            return true;
        }
    }
    return false;
}

/**
 * 登记 ob 需求：离目标房 10 房以内的 ob 排一个「下 tick 看这个房」的任务。
 * @param {MyPath} path
 * @param {number} idx
 */
function addObTask(path: any, idx: any): void {
    const roomName = path.posArray[idx].roomName;
    for (const obData of observers) {
        if (Game.map.getRoomLinearDistance(obData.roomName, roomName) <= 10) {
            obData.taskQueue.push({ path, idx, roomName });
            break;
        }
    }
}

/** 尝试用 ob 检查路径：每个 ob 每 tick 只发起一次 observeRoom，结果下 tick 收。 */
function doObTask(): void {
    for (const obData of observers) { // 遍历所有 ob
        const queue = obData.taskQueue;
        while (queue.length) {  // 没有 task 就 pass
            const task = queue[queue.length - 1];
            const roomName = task.roomName;
            if (roomName in costMatrixCache) {  // 有过视野不用再 ob
                if (!task.path.directionArray[task.idx]) {
                    checkRoom({ name: roomName }, task.path, task.idx - 1);
                }
                queue.pop();
                continue;
            }
            const ob: any = Game.getObjectById(obData.id);
            if (ob) {
                ob.observeRoom(roomName);
                if (!(Game.time + 1 in obTimer)) {
                    obTimer[Game.time + 1] = [];
                }
                obTimer[Game.time + 1].push({ path: task.path, idx: task.idx, roomName });    // idx 位置无 direction
            } else {
                observers.splice(observers.indexOf(obData), 1);
            }
            break;
        }
    }
}

/** 查看 ob 得到的房间：到点就把房间视野交给 checkRoom 补 direction（只处理当前与过期 tick）。 */
function checkObResult(): void {
    for (const tick in obTimer) {
        const tickNum = +tick;
        if (tickNum < Game.time) {
            delete obTimer[tick];
            continue;   // 后面可能还有要检查的
        } else if (tickNum === Game.time) {
            for (const result of obTimer[tick]) {
                if (result.roomName in Game.rooms) {
                    checkRoom(Game.rooms[result.roomName], result.path, result.idx - 1);    // checkRoom 要传有 direction 的 idx
                }
            }
            delete obTimer[tick];
        } // else 没有要检查的
        break;  // 检查完了或者没有要检查的
    }
}

/**
 * 为房间生成并缓存 costMatrix：ignoreDestructibleStructures 的两种情况各一份。
 * 路上资源点（source/mineral/deposit）永远不可走；road 记 1 以便能寻到墙上的路；
 * 遇到会消失的挡路建筑（新手墙、部署中的 core、中央 portal）时登记过期时间，
 * 敌对房则按 hostileCostMatrixClearDelay 定期重算（拆了建筑才能更新）。
 * @param {Room} room
 * @param {RoomPosition} pos
 */
function generateCostMatrix(room: any, pos: any): void {
    const noStructureCostMat: any = new PathFinder.CostMatrix(); // 不考虑可破坏的建筑，但要考虑墙上资源点和无敌的 3 种建筑
    const structureCostMat: any = new PathFinder.CostMatrix();   // 在 noStructure 的基础上加上所有不可行走的建筑
    const totalStructures: any[] = room.find(FIND_STRUCTURES);
    const sources: any[] = room.find(FIND_SOURCES);
    const blockedWallPoints: any[] = ([] as any[]).concat(sources, room.find(FIND_MINERALS), room.find(FIND_DEPOSITS));
    let x: any; let y: any; let noviceWall: any; let deployingCore: any; let centralPortal: any;
    let clearDelay: any = Infinity;
    for (const object of blockedWallPoints) {
        x = object.pos.x; y = object.pos.y;
        // Resource tiles can sit on plain terrain in custom worlds. Both
        // movement modes must route around them, including normal march.
        structureCostMat.set(x, y, unWalkableCCost);
        noStructureCostMat.set(x, y, unWalkableCCost);
    }
    const sites: any[] = room.controller && (room.controller.my || room.controller.safeMode)
        ? room.find(FIND_CONSTRUCTION_SITES) : room.constructionSite || [];
    if (room.controller && (room.controller.my || room.controller.safeMode)) {  // 自己的工地不能踩
        for (const consSite of sites) {
            if (obstacles.has(consSite.structureType)) {
                x = consSite.pos.x; y = consSite.pos.y;
                noStructureCostMat.set(x, y, unWalkableCCost);
                structureCostMat.set(x, y, unWalkableCCost);
            }
        }
    }
    for (const s of totalStructures) {
        if (s.structureType === STRUCTURE_INVADER_CORE) {  // 第 1 种可能无敌的建筑
            if (s.ticksToDeploy) {
                deployingCore = true;
                clearDelay = clearDelay > s.ticksToDeploy ? s.ticksToDeploy : clearDelay;
                noStructureCostMat.set(s.pos.x, s.pos.y, unWalkableCCost);
            }
            structureCostMat.set(s.pos.x, s.pos.y, unWalkableCCost);
        } else if (s.structureType === STRUCTURE_PORTAL) {  // 第 2 种无敌建筑
            if (!isHighWay(room.name)) {
                centralPortal = true;
                clearDelay = clearDelay > s.ticksToDecay ? s.ticksToDecay : clearDelay;
            }
            x = s.pos.x; y = s.pos.y;
            structureCostMat.set(x, y, unWalkableCCost);
            noStructureCostMat.set(x, y, unWalkableCCost);
        } else if (s.structureType === STRUCTURE_WALL) {    // 第 3 种可能无敌的建筑
            if (!s.hits) {
                noviceWall = true;
                noStructureCostMat.set(s.pos.x, s.pos.y, unWalkableCCost);
            }
            structureCostMat.set(s.pos.x, s.pos.y, unWalkableCCost);
        } else if (s.structureType === STRUCTURE_ROAD) {    // 路的移动力损耗是 1，此处设置能寻到墙上的路
            x = s.pos.x; y = s.pos.y;
            if (noStructureCostMat.get(x, y) === 0) {  // 不是在 3 种无敌建筑或墙中资源上
                noStructureCostMat.set(x, y, 1);
                if (structureCostMat.get(x, y) === 0) {     // 不是在不可行走的建筑上
                    structureCostMat.set(x, y, 1);
                }
            }
        } else if (obstacles.has(s.structureType) || isClosedRampart(s)) {
            structureCostMat.set(s.pos.x, s.pos.y, unWalkableCCost);
        }
    }

    // container 工作位（含规划位）按「优先不站矿上」修正两份矩阵，与原实现一致。
    const containers: any[] = totalStructures.filter((s: any) => s.structureType === STRUCTURE_CONTAINER);
    const planned: any[] = room.controller?.my
        ? Utils.decodeLayoutPositions(room.memory?.structMap?.[STRUCTURE_CONTAINER]) : [];
    const workTiles: any = Utils.roomContainerWorkTiles(room, { containers, sites, sources, planned });
    Utils.preferOffSourceContainers(noStructureCostMat, workTiles);
    Utils.preferOffSourceContainers(structureCostMat, workTiles);

    // Spawn 孵化出口邻格加过路费（可通行，不挡出爬）：让普通寻路优先绕开狭窄 hatch 出口路格，
    // 减少过路/补能给养爬停在仅有的 1~2 个出爬格上把 spawn 堵死（如 shard2 E58S26 两个 2 出口 spawn）。
    const hatchSpawns: any[] = totalStructures.filter((s: any) => s.structureType === STRUCTURE_SPAWN);
    if (hatchSpawns.length) {
        const terr = room.getTerrain ? room.getTerrain() : null;
        const hatchKeys = new Set<number>();
        for (const sp of hatchSpawns) {
            for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const hx = sp.pos.x + dx; const hy = sp.pos.y + dy;
                if (hx < 1 || hx > 48 || hy < 1 || hy > 48) continue;
                if (terr && terr.get(hx, hy) & TERRAIN_MASK_WALL) continue;
                hatchKeys.add(hx * 50 + hy);
            }
        }
        for (const key of hatchKeys) {
            const hx = Math.floor(key / 50); const hy = key % 50;
            const c1 = structureCostMat.get(hx, hy);
            if (c1 !== unWalkableCCost && c1 < 15) structureCostMat.set(hx, hy, 15);
            const c2 = noStructureCostMat.get(hx, hy);
            if (c2 !== unWalkableCCost && c2 < 15) noStructureCostMat.set(hx, hy, 15);
        }
    }

    costMatrixCache[room.name] = {
        roomName: room.name,
        true: noStructureCostMat,   // 对应 ignoreDestructibleStructures = true
        false: structureCostMat     // 对应 ignoreDestructibleStructures = false
    };

    const avoids: string[] = [];
    if (room.controller && room.controller.owner && !room.controller.my && hostileCostMatrixClearDelay) {  // 他人房间，删除 costMat 才能更新被拆的建筑位置
        if (!(Game.time + hostileCostMatrixClearDelay in costMatrixCacheTimer)) {
            costMatrixCacheTimer[Game.time + hostileCostMatrixClearDelay] = [];
        }
        costMatrixCacheTimer[Game.time + hostileCostMatrixClearDelay].push({
            roomName: room.name,
            avoids
        });   // 记录清理时间
    } else if (noviceWall || deployingCore || centralPortal) { // 这 3 种情况下 clearDelay 才可能被赋值为非 Infinity
        if (noviceWall) {    // 如果看见新手墙
            const neighbors: any = Game.map.describeExits(room.name);
            for (const direction in neighbors) {
                const status: any = Game.map.getRoomStatus(neighbors[direction]);
                if (status.status === 'closed') {
                    avoidRooms[neighbors[direction]] = 1;
                } else if (status.status !== 'normal' && status.timestamp != null) {
                    const estimateTickToChange = (status.timestamp - new Date().getTime()) / 10000; // 10s per tick
                    clearDelay = clearDelay > estimateTickToChange ? Math.ceil(estimateTickToChange) : clearDelay;
                }
            }
            if (pos) {  // 如果知道自己的 pos
                for (const direction in neighbors) {
                    if (!isAvoidedRoom(neighbors[direction])) {
                        const exits = room.find(+direction);
                        if (bootSearchCount >= 0) bootSearchCount++;
                        if (PathFinder.search(pos, exits, { maxRooms: 1, roomCallback: () => noStructureCostMat }).incomplete) {    // 此路不通
                            avoidRooms[neighbors[direction]] = 1;
                            avoids.push(neighbors[direction]);
                        }
                    }
                }
            }
        }
        if (!(Game.time + clearDelay in costMatrixCacheTimer)) {
            costMatrixCacheTimer[Game.time + clearDelay] = [];
        }
        costMatrixCacheTimer[Game.time + clearDelay].push({
            roomName: room.name,
            avoids  // 因新手墙导致的 avoidRooms 需要更新
        });   // 记录清理时间
    }
}

/**
 * 把路径上有视野的位置的正向 direction 补出来；只在找新路时调用（此时会把有视野房间都缓存进 costMatrixCache）。
 * 没视野的位置记下第一个缺口，交给 ob 补。
 * @param {MyPath} path
 */
function generateDirectionArray(path: any): void {
    const posArray = path.posArray;
    const directionArray = new Array(posArray.length);
    let incomplete: any = false;
    for (let idx = 1; idx in posArray; idx++) {
        if (posArray[idx - 1].roomName in costMatrixCache) {    // 有 costMat，是准确路径
            directionArray[idx] = getDirection(posArray[idx - 1], posArray[idx]);
        } else if (!incomplete) {   // 记录第一个缺失准确路径的位置
            incomplete = idx;
        }
    }
    if (observers.length && incomplete) {
        addObTask(path, incomplete); // 这格没有 direction
    }
    path.directionArray = directionArray;
}

/**
 * 第一次拿到该 room 视野：startIdx 是新房方向唯一已知的位置（idx-1），
 * 从它往后补 direction；若 costMat 显示路上有东西挡路则返回 false 让上层重寻路。
 * @param {Room} room
 * @param {MyPath} path
 * @param {number} startIdx
 */
function checkRoom(room: any, path: any, startIdx: any): boolean {
    if (!(room.name in costMatrixCache)) {
        generateCostMatrix(room, path.posArray[startIdx]);
    }
    const thisRoomName = room.name;
    const costMat: any = costMatrixCache[thisRoomName][path.ignoreStructures];
    const posArray = path.posArray;
    const directionArray = path.directionArray;
    let i: any;
    for (i = startIdx; i + 1 in posArray && posArray[i].roomName === thisRoomName; i++) {
        if (costMat.get(posArray[i].x, posArray[i].y) === unWalkableCCost) {   // 路上有东西挡路
            return false;
        }
        directionArray[i + 1] = getDirection(posArray[i], posArray[i + 1]);
    }
    if (observers.length && i + 1 in posArray) {
        while (i + 1 in posArray) {
            if (!directionArray[i + 1]) {
                addObTask(path, i + 1);     // 这格没有 direction
                break;
            }
            i += 1;
        }
    }
    return true;
}

/** 被禁止推拉的平民（safeZone 逻辑在 StationDefense 里，不再限定单房）。 */
function lockedCivilian(creep: any): any {
    return global.StationDefense?.isCivilianMoveRestricted?.(creep);
}

/**
 * 尝试对穿：自己人且没设 dontPullMe 就互推一步（originMove 绕过 creep 占位检查），
 * 遇到不可穿者（dontPullMe / 特殊房平民 / 敌对且 bypassHostileCreeps）返回 ERR_INVALID_TARGET 让上层绕路。
 * @param {Creep} creep
 * @param {RoomPosition} pos
 * @param {boolean} bypassHostileCreeps
 * @param {boolean} ignoreCreeps
 */
/** 本 tick 无法通过 trySwap 推让路的己方爬（疲劳 / 无 MOVE / 孵化中 / 不可推标记 / 安全区限制）。 */
function isPowerCreepLike(c: any): boolean {
    return !!c && typeof c.usePower === "function";
}

function unpushableForSwap(c: any): boolean {
    if (!c || !c.my || c._nukeEvacHandled === Game.time || c.spawning) return true;
    // PowerCreep 没有 body 部件但原生可移动：不能被 body 的 MOVE 检查判成推不动；
    // 同时忽略 goToNearPop 历史写下的 dontPullMe（见 prototypes/creep.ts）。
    if (isPowerCreepLike(c)) return false;
    if (c.memory.dontPullMe || lockedCivilian(c)) return true;
    return !Array.isArray(c.body) || !hasActiveBodypart(c.body, MOVE) || c.fatigue > 0;
}

/** 同房同一交货点的载货车按到目标的距离排队。前车短暂停顿时也不把它推回去。 */
function aheadInDeliveryQueue(rear: any, front: any): boolean {
    if (rear.memory?.role !== "carrier" || front.memory?.role !== "carrier") return false;
    const a = rear.memory.tasks?.[rear.memory.tasks.length - 1];
    const b = front.memory.tasks?.[front.memory.tasks.length - 1];
    if (a?.taskName !== "fillRes" || b?.taskName !== "fillRes" || !a.id || a.id !== b.id
        || a.roomName !== rear.pos.roomName || b.roomName !== a.roomName
        || !rear.store.getUsedCapacity() || !front.store.getUsedCapacity()) return false;
    return Math.max(Math.abs(front.pos.x - a.x), Math.abs(front.pos.y - a.y))
        < Math.max(Math.abs(rear.pos.x - a.x), Math.abs(rear.pos.y - a.y));
}

function trySwap(creep: any, pos: any, bypassHostileCreeps: any, ignoreCreeps: any): number {     // ERR_NOT_FOUND 开销 0.00063，否则 0.0066
    if (!pos || typeof pos.x !== "number" || typeof pos.y !== "number") return ERR_INVALID_ARGS;
    const obstacleCreeps = creep.room.lookForAt(LOOK_CREEPS, pos).concat(creep.room.lookForAt(LOOK_POWER_CREEPS, pos));
    if (obstacleCreeps.length) {
        if (!ignoreCreeps) {
            return ERR_INVALID_TARGET;
        }
        let deferToBlockers = false;
        for (const c of obstacleCreeps) {
            if (c.my) {
                // originMove 绕过了 Creep 的公共占位检查；不能把有任务的平民先推走。
                // 本 tick 已被核弹撤离接管的单位也不许被推（v0.78.580）。
                if (c._nukeEvacHandled === Game.time || (!isPowerCreepLike(c) && (c.memory.dontPullMe || lockedCivilian(c)))) {
                    return ERR_INVALID_TARGET;
                }
                if (pushedMoveCache[c.name] === Game.time) {
                    // 本 tick 已经被推过一次：保持原让位方向，不再二次改写；本爬仍可跟进对方腾出的格子。
                    continue;
                }
                // A swap from an exit onto an interior tile would send the
                // blocker through the exit before its own task can run.
                if ((creep.pos.x === 0 || creep.pos.x === 49 || creep.pos.y === 0 || creep.pos.y === 49)
                    && pos.x > 0 && pos.x < 49 && pos.y > 0 && pos.y < 49
                    && creepMoveCache[c.name] !== Game.time) return ERR_INVALID_TARGET;
                if (creepMoveCache[c.name] !== Game.time) {
                    // PowerCreep（无 body 数组）、正在孵化、无活性 MOVE 或疲劳的爬推不动：
                    // 返回 ERR_INVALID_TARGET 让上层走 findTemporalPath 绕开，绝不空推后报 OK 把推者一起钉死。
                    if (unpushableForSwap(c)) {
                        return ERR_INVALID_TARGET;
                    }
                    // 同向/侧向队列里的前车不能往推者旧格反向推——那会让两爬原地反复
                    // 对穿（E58S26 实测）。只有相向（前车目标朝向推者）或无目标情报的
                    // 闲爬才交换/推开；否则交给前车自己的 moveTo 前进，推者跟进形成车队。
                    if (aheadInDeliveryQueue(creep, c)
                        || (blockerMovingToward(c, creep) === false && blockerMovedLastTick(c))) {
                        deferToBlockers = true;
                        continue;
                    }
                    const pc = isPowerCreepLike(c) && typeof c.move === "function"
                        ? c.move(getDirection(pos, creep.pos))
                        : issueOriginMove(c, getDirection(pos, creep.pos));
                    if (pc === ERR_NO_BODYPART && creep.pull) {
                        creep.pull(c);
                        issueOriginMove(c, creep);
                    } else if (pc !== OK) {
                        return ERR_INVALID_TARGET;
                    }
                    pushedMoveCache[c.name] = Game.time;
                    creepMoveCache[c.name] = Game.time;
                }
            } else if (bypassHostileCreeps && (!c.room.controller || !c.room.controller.my || !c.room.controller.safeMode)) {  // 第二种不可穿情况：希望绕过敌对 creep
                return ERR_INVALID_TARGET;
            }
        }
        testTrySwap++;
        if (deferToBlockers) testTrySwap--;
        return OK;    // 或者全部操作成功
    }
    return ERR_NOT_FOUND; // 没有 creep
}

let temporalAvoidFrom = "";
const temporalAvoidToSet = new Set<string>();

// 高等级 invader core（level>2 活跃核）动态回避表：每 tick 从 StrategyOuterHarvest.outerRouteAvoidRooms 同步一次，
// 不写进 Memory.betterMoveAvoidRooms（那张表会被 5 万 tick 复检按「敌方占领+有塔」规则自动清掉非玩家占领房）。
let dynAvoidTick = -1;
let dynAvoidMap: { [roomName: string]: boolean } = {};
let dynAvoidSig = "";

function refreshDynAvoid(): void {
    const tick = Game.time;
    if (dynAvoidTick === tick) return;
    dynAvoidTick = tick;
    const map: { [roomName: string]: boolean } = {};
    let rooms: string[] = [];
    try {
        const S: any = (global as any).StrategyOuterHarvest;
        if (S && typeof S.outerRouteAvoidRooms === "function") rooms = S.outerRouteAvoidRooms() || [];
    } catch { rooms = []; }
    const names: string[] = [];
    for (const rn of rooms) {
        if (typeof rn === "string" && rn && !(map[rn])) {
            map[rn] = true;
            names.push(rn);
        }
    }
    names.sort();
    dynAvoidMap = map;
    dynAvoidSig = names.join(",");
}

function avoidCacheSig(): string {
    refreshDynAvoid();
    return dynAvoidSig;
}

/** 是否在 avoidRooms（或动态高核回避表）里且不是自己的房（自己的房或 scout 目标房放行）。 */
function isAvoidedRoom(roomName: any): boolean {
    if (activeBypassAvoidRoom && roomName === activeBypassAvoidRoom) return false;
    refreshDynAvoid();
    if (dynAvoidMap[roomName] && !(toPos && toPos.roomName === roomName)
        && !(Game.rooms[roomName] && Game.rooms[roomName].my)) return true;
    return roomName in avoidRooms && !(Game.rooms[roomName] && Game.rooms[roomName].my);
}

/** findRoute 回调：碰到 avoidRooms 给 Infinity，高速路便宜、普通房 1.15。 */
function routeCallback(nextRoomName: any): number {    // 避开 avoidRooms 设置了的
    if (isAvoidedRoom(nextRoomName)) {
        return Infinity;
    }
    return isHighWay(nextRoomName) ? 1 : 1.15;
}

/** 带临时出口封闭的 route 回调（记在 temporalAvoidFrom -> temporalAvoidToSet 的边走不通）。 */
function bypassRouteCallback(nextRoomName: any, fromRoomName: any): number {
    if (fromRoomName === temporalAvoidFrom && temporalAvoidToSet.has(nextRoomName)) {
        return Infinity;
    }
    return routeCallback(nextRoomName);
}

/**
 * 跨房路由：避开 avoidRooms；bypass 时额外绕开因 creep 堵路被临时封闭的出口。
 * @param {string} fromRoomName
 * @param {string} toRoomName
 * @param {boolean} bypass
 */
function findRoute(fromRoomName: any, toRoomName: any, bypass?: any): any {
    return Game.map.findRoute(fromRoomName, toRoomName, { routeCallback: bypass ? bypassRouteCallback : routeCallback });
}

/**
 * 记录因 creep 堵路导致的房间出口临时封闭：对本房每个出口做一次 maxRooms=1 的探测，
 * 走不通就记下 from/to，供绕过寻路时把这条边设为 Infinity。
 * @param {RoomPosition} pos
 * @param {Room} room
 * @param {CostMatrix} costMat
 */
function checkTemporalAvoidExit(pos: any, room: any, costMat: any): void {
    const neighbors: any = Game.map.describeExits(room.name);
    temporalAvoidFrom = room.name;
    temporalAvoidToSet.clear();
    for (const direction in neighbors) {
        const neighbor = neighbors[direction];
        if (!neighbor || isAvoidedRoom(neighbor)) continue;
        const exits = room.find(+direction);
        if (!exits || !exits.length) continue;
        if (bootSearchCount >= 0) bootSearchCount++;
        if (PathFinder.search(pos, exits, {
            maxRooms: 1,
            roomCallback: () => costMat
        }).incomplete) {    // 此路不通
            temporalAvoidToSet.add(neighbor);
        }
    }
}

/** route 数组 reduce 成 { roomName: 1 } 的 map（key in Object 比 Array.includes 快）。 */
function routeReduce(temp: any, item: any): any {
    temp[item.room] = 1;
    return temp;
}

/** 不可对穿的过路人判定（敌对、设了 dontPullMe、特殊房平民）。 */
function bypassHostile(creep: any): boolean {
    return !creep.my || creep.memory.dontPullMe || lockedCivilian(creep);
}

/** 不可对穿的自己人判定（自己人但设了 dontPullMe 或特殊房平民）。 */
function bypassMy(creep: any): boolean {
    return creep.my && (creep.memory.dontPullMe || lockedCivilian(creep));
}

let bypassRoomName: any; let bypassCostMat: any; let bypassIgnoreCondition: any; let userCostCallback: any; let costMat: any; let route: any;

/** 取房间建筑/道路 CostMatrix：有视野但还没进缓存时现场生成，绝不拿全零 emptyCostMatrix 覆盖障碍建筑。 */
function getRoomCostMat(roomName: any): any {
    if (!(roomName in costMatrixCache)) {
        if (Game.rooms[roomName]) generateCostMatrix(Game.rooms[roomName], null);
        else return emptyCostMatrix;
    }
    return costMatrixCache[roomName][findPathIgnoreCondition];
}

/** findTemporalPath 用的 roomCallback：本房用刚克隆并标了挡路 creep 的矩阵，其余房用缓存矩阵。 */
function bypassRoomCallback(roomName: any): any {
    if (isAvoidedRoom(roomName)) {
        return false;
    }
    if (roomName === bypassRoomName) {     // 在 findTemporalPath 函数里刚刚建立了 costMatrix
        costMat = bypassCostMat;
    } else {
        costMat = getRoomCostMat(roomName);
    }

    if (userCostCallback) {
        const resultCostMat = userCostCallback(roomName, roomName in costMatrixCache ? costMat.clone() : new PathFinder.CostMatrix());
        if (resultCostMat instanceof PathFinder.CostMatrix) {
            costMat = resultCostMat;
        }
    }
    return costMat;
}

/** 同上，但只搜索 route 上的房间（跨房绕路用）。 */
function bypassRoomCallbackWithRoute(roomName: any): any {
    if (roomName in route) {
        if (roomName !== bypassRoomName && isAvoidedRoom(roomName)) return false;
        if (roomName === bypassRoomName) {     // 在 findTemporalPath 函数里刚刚建立了 costMatrix
            costMat = bypassCostMat;
        } else {
            costMat = getRoomCostMat(roomName);
        }

        if (userCostCallback) {
            const resultCostMat = userCostCallback(roomName, roomName in costMatrixCache ? costMat.clone() : new PathFinder.CostMatrix());
            if (resultCostMat instanceof PathFinder.CostMatrix) {
                costMat = resultCostMat;
            }
        }
        return costMat;
    }
    return false;
}

/**
 * 被不可穿 creep 挡路时的临时绕路：把附近挡路 creep 标进克隆的 costMat，重新寻一条新路写进 creepCache。
 * 影响参数：bypassHostileCreeps, ignoreRoads, ignoreDestructibleStructures, ignoreSwamps, costCallback,
 * range, bypassRange，以及所有 PathFinder 参数（plainCost, swampCost, maxOps, maxRooms, maxCost, heuristicWeight）。
 * @param {Creep} creep
 * @param {RoomPosition} toPos
 * @param {MoveToOpts} ops
 */
function findTemporalPath(creep: any, toPos: any, ops: any): boolean {
    let nearbyCreeps: any[];
    if (ops.ignoreCreeps) { // 有 ignoreCreeps，绕过敌方及当前推不动/不让位的己方爬
        nearbyCreeps = creep.pos.findInRange(FIND_CREEPS, ops.bypassRange, {
            filter: ops.bypassHostileCreeps
                ? (c: any) => bypassHostile(c) || unpushableForSwap(c)
                : (c: any) => bypassMy(c) || unpushableForSwap(c)
        }).concat(creep.pos.findInRange(FIND_POWER_CREEPS, ops.bypassRange, {
            filter: ops.bypassHostileCreeps ? bypassHostile : bypassMy
        }));
    } else {    // 绕过所有 creep
        nearbyCreeps = creep.pos.findInRange(FIND_CREEPS, ops.bypassRange).concat(
            creep.pos.findInRange(FIND_POWER_CREEPS, ops.bypassRange)
        );
    }
    if (!(creep.room.name in costMatrixCache)) { // 这个房间的 costMatrix 已经被删了
        generateCostMatrix(creep.room, creep.pos);
    }
    bypassIgnoreCondition = !!ops.ignoreDestructibleStructures;
    bypassCostMat = costMatrixCache[creep.room.name][bypassIgnoreCondition].clone();
    for (const c of nearbyCreeps) {
        bypassCostMat.set(c.pos.x, c.pos.y, unWalkableCCost);
    }
    bypassRoomName = creep.room.name;
    userCostCallback = typeof ops.costCallback == 'function' ? ops.costCallback : undefined;

    const PathFinderOpts: any = {
        maxRooms: ops.maxRooms,
        maxCost: ops.maxCost,
        heuristicWeight: ops.heuristicWeight || 1.2
    };
    if (ops.ignoreSwamps) {
        PathFinderOpts.plainCost = ops.plainCost;
        PathFinderOpts.swampCost = ops.swampCost || 1;
    } else if (ops.ignoreRoads) {
        PathFinderOpts.plainCost = ops.plainCost;
        PathFinderOpts.swampCost = ops.swampCost || 5;
    } else {
        PathFinderOpts.plainCost = ops.plainCost || 2;
        PathFinderOpts.swampCost = ops.swampCost || 10;
    }

    if (creep.pos.roomName !== toPos.roomName) { // findRoute 会导致非最优 path 的问题
        checkTemporalAvoidExit(creep.pos, creep.room, bypassCostMat);   // 因为 creep 挡路导致的无法通行的出口
        route = findRoute(creep.pos.roomName, toPos.roomName, true);
        if (route === ERR_NO_PATH) {
            return false;
        }
        PathFinderOpts.maxRooms = PathFinderOpts.maxRooms || route.length + 1;
        PathFinderOpts.maxOps = ops.maxOps || 4000 + route.length ** 2 * 100;  // 跨 10 room 则有 4000+10*10*100=14000
        route = route.reduce(routeReduce, { [creep.pos.roomName]: 1 });     // key in Object 比 Array.includes 快
        PathFinderOpts.roomCallback = bypassRoomCallbackWithRoute;
    } else {
        // 同房目标的搜索范围固定在本房间：PathFinder 缺省 maxRooms=16，
        // 而 roomCallback 对任何房间都有效 ⇒ 会解出「出房绕行再回来」的路线。
        // 调用方显式传 maxRooms 时仍然尊重。
        PathFinderOpts.maxRooms = PathFinderOpts.maxRooms || 1;
        PathFinderOpts.maxOps = ops.maxOps;
        PathFinderOpts.roomCallback = bypassRoomCallback;
    }

    if (bootSearchCount >= 0) bootSearchCount++;
    const result = PathFinder.search(creep.pos, { pos: toPos, range: ops.range }, PathFinderOpts).path;
    if (result.length) {
        const creepCache = creepPathCache[creep.name];
        creepCache.path = {     // 新建一份自己走，不改公用缓存路；只正向走，所以不需要 start，idx 由 startRoute 设置
            end: formalize(result[result.length - 1]),
            posArray: result,
            ignoreStructures: !!ops.ignoreDestructibleStructures,
            avoidSig: avoidCacheSig()
        };
        generateDirectionArray(creepCache.path);
        return true;
    }
    return false;
}

let findPathIgnoreCondition: any;
let searchOrigin: string;

/** findPath 的 roomCallback：本房无矩阵时返回空矩阵（等价于只按地形），有视野障碍则叠加缓存矩阵。 */
function roomCallback(roomName: any): any {
    if (isAvoidedRoom(roomName)) {
        return false;
    }

    costMat = getRoomCostMat(roomName);
    if (userCostCallback) {
        const resultCostMat = userCostCallback(roomName, roomName in costMatrixCache ? costMat.clone() : new PathFinder.CostMatrix());
        if (resultCostMat instanceof PathFinder.CostMatrix) {
            costMat = resultCostMat;
        }
    }
    return costMat;
}

/** 同上，但只搜 route 上的房间，避免 PathFinder 跑到 route 外的房里。 */
function roomCallbackWithRoute(roomName: any): any {
    if (roomName in route) {
        // The avoid list forbids entering a room, never leaving it.
        if (roomName !== searchOrigin && isAvoidedRoom(roomName)) return false;
        costMat = getRoomCostMat(roomName);
        if (userCostCallback) {
            const resultCostMat = userCostCallback(roomName, roomName in costMatrixCache ? costMat.clone() : new PathFinder.CostMatrix());
            if (resultCostMat instanceof PathFinder.CostMatrix) {
                costMat = resultCostMat;
            }
        }
        return costMat;
    }
    return false;   // 不在 route 上的不搜索
}

/**
 * 正常寻路（首次或缓存失效时）：同房用 roomCallback，跨房先 findRoute 再用 roomCallbackWithRoute 限制搜索范围。
 * 影响参数：ignoreRoads, ignoreDestructibleStructures, ignoreSwamps, costCallback, range，
 * 以及所有 PathFinder 参数（plainCost, swampCost, maxOps, maxRooms, maxCost, heuristicWeight）。
 * @param {RoomPosition} fromPos
 * @param {RoomPosition} toPos
 * @param {MoveToOpts} ops
 */
function findPath(fromPos: any, toPos: any, ops: any): any {

    if (!(fromPos.roomName in costMatrixCache) && fromPos.roomName in Game.rooms) {   // 有视野没 costMatrix
        generateCostMatrix(Game.rooms[fromPos.roomName], fromPos);
    }

    findPathIgnoreCondition = !!ops.ignoreDestructibleStructures;
    userCostCallback = typeof ops.costCallback == 'function' ? ops.costCallback : undefined;

    const PathFinderOpts: any = {
        maxRooms: ops.maxRooms,
        maxCost: ops.maxCost,
        heuristicWeight: ops.heuristicWeight || 1.2
    };
    if (ops.ignoreSwamps) {
        PathFinderOpts.plainCost = ops.plainCost;
        PathFinderOpts.swampCost = ops.swampCost || 1;
    } else if (ops.ignoreRoads) {
        PathFinderOpts.plainCost = ops.plainCost;
        PathFinderOpts.swampCost = ops.swampCost || 5;
    } else {
        PathFinderOpts.plainCost = ops.plainCost || 2;
        PathFinderOpts.swampCost = ops.swampCost || 10;
    }

    if (fromPos.roomName !== toPos.roomName) {   // findRoute 会导致非最优 path 的问题
        route = findRoute(fromPos.roomName, toPos.roomName);
        if (route === ERR_NO_PATH) {
            return { path: [] };
        }
        PathFinderOpts.maxOps = ops.maxOps || 4000 + route.length ** 2 * 100;  // 跨 10 room 则有 4000+10*10*100=14000
        PathFinderOpts.maxRooms = PathFinderOpts.maxRooms || route.length + 1;
        route = route.reduce(routeReduce, { [fromPos.roomName]: 1 });   // key in Object 比 Array.includes 快
        searchOrigin = fromPos.roomName;
        PathFinderOpts.roomCallback = roomCallbackWithRoute;
    } else {
        // 同上：同房目标的搜索范围固定在本房间。PathFinder 缺省 maxRooms=16，
        // 而 roomCallback 对任何房间都有效 ⇒ 会解出「出房绕行再回来」的路线。
        PathFinderOpts.maxRooms = PathFinderOpts.maxRooms || 1;
        PathFinderOpts.maxOps = ops.maxOps;
        PathFinderOpts.roomCallback = roomCallback;
    }

    if (bootSearchCount >= 0) bootSearchCount++;
    return PathFinder.search(fromPos, { pos: toPos, range: ops.range }, PathFinderOpts);
}

let combinedX: any; let combinedY: any;

/**
 * 把新寻得的路塞进全局缓存：键是 start/end 的 (x+y) 组合，数组里放 start、end 对称但 ops 不同的路。
 * @param {MyPath} newPath
 */
function addPathIntoCache(newPath: any): void {
    combinedX = newPath.start.x + newPath.start.y;
    combinedY = newPath.end.x + newPath.end.y;
    if (!(combinedX in globalPathCache)) {
        globalPathCache[combinedX] = {
            [combinedY]: []  // 数组里放不同 ops 的及其他 start、end 与此对称的
        };
    } else if (!(combinedY in globalPathCache[combinedX])) {
        globalPathCache[combinedX][combinedY] = [];     // 数组里放不同 ops 的及其他 start、end 与此对称的
    }
    globalPathCache[combinedX][combinedY].push(newPath);
}

/** 把路径点全部置 0，使仍持有该 path 的 creep 立即失效（不删除数组元素）。 */
function invalidate(): number {
    return 0;
}

/**
 * 从全局缓存里删除一条路径（只处理有 start 的正式路，临时绕路不缓存）。
 * @param {MyPath} path
 */
function deletePath(path: any): void {
    if (path.start) {     // 有 start 属性的不是临时路
        const pathArray = globalPathCache[path.start.x + path.start.y][path.end.x + path.end.y];
        pathArray.splice(pathArray.indexOf(path), 1);
        path.posArray = path.posArray.map(invalidate);
    }
}

let minX: any; let maxX: any; let minY: any; let maxY: any;

/**
 * 找同房缓存路径：start 允许 ±2 的 (x+y) 漂移、第二步要相邻，避免复用「起点差不多但不是最优」的路。
 * @param {RoomPosition} formalFromPos
 * @param {RoomPosition} formalToPos
 * @param {RoomPosition} fromPos
 * @param {CreepPaths} creepCache
 * @param {MoveToOpts} ops
 */
function findShortPathInCache(formalFromPos: any, formalToPos: any, fromPos: any, creepCache: any, ops: any): boolean {     // ops.range 设置越大找的越慢
    if (enableCpuStats) startCacheSearch = Game.cpu.getUsed();
    minX = formalFromPos.x + formalFromPos.y - 2;
    maxX = formalFromPos.x + formalFromPos.y + 2;
    minY = formalToPos.x + formalToPos.y - 1 - ops.range;
    maxY = formalToPos.x + formalToPos.y + 1 + ops.range;
    for (combinedX = minX; combinedX <= maxX; combinedX++) {
        if (combinedX in globalPathCache) {
            for (combinedY = minY; combinedY <= maxY; combinedY++) {
                if (combinedY in globalPathCache[combinedX]) {
                    for (const cachedPath of globalPathCache[combinedX][combinedY]) {     // 这个数组应该会很短
                        if (enableCpuStats) pathCounter++;
                        // 找到路了
                        if (isNear(cachedPath.start, formalFromPos) && isNear(fromPos, cachedPath.posArray[1]) && inRange(cachedPath.end, formalToPos, ops.range) && isSameOps(cachedPath, ops)) {
                            creepCache.path = cachedPath;
                            return true;
                        }
                    }
                }
            }
        }
    }
    return false;
}

/**
 * 找跨房缓存路径：只比较起点邻域、终点 range 和 ops，起点允许少量误差（跨房路更长，不会因为一步之差失去最优性）。
 * @param {RoomPosition} formalFromPos
 * @param {RoomPosition} formalToPos
 * @param {CreepPaths} creepCache
 * @param {MoveToOpts} ops
 */
function findLongPathInCache(formalFromPos: any, formalToPos: any, creepCache: any, ops: any): boolean {     // ops.range 设置越大找的越慢
    if (enableCpuStats) startCacheSearch = Game.cpu.getUsed();
    minX = formalFromPos.x + formalFromPos.y - 2;
    maxX = formalFromPos.x + formalFromPos.y + 2;
    minY = formalToPos.x + formalToPos.y - 1 - ops.range;
    maxY = formalToPos.x + formalToPos.y + 1 + ops.range;
    for (combinedX = minX; combinedX <= maxX; combinedX++) {
        if (combinedX in globalPathCache) {
            for (combinedY = minY; combinedY <= maxY; combinedY++) {
                if (combinedY in globalPathCache[combinedX]) {
                    for (const cachedPath of globalPathCache[combinedX][combinedY]) {     // 这个数组应该会很短
                        if (enableCpuStats) pathCounter++;
                        // 找到路了
                        if (isNear(cachedPath.start, formalFromPos) && inRange(cachedPath.end, formalToPos, ops.range) && isSameOps(cachedPath, ops)) {
                            creepCache.path = cachedPath;
                            return true;
                        }
                    }
                }
            }
        }
    }
    return false;
}

let startRoomName: any; let endRoomName: any;

/**
 * 给跨房路或敌方房间路登记清理时间（起止点都在自己房间的路永不清，省掉重复找路）。
 * @param {CreepPaths} creepCache
 */
function setPathTimer(creepCache: any): void {
    if (pathClearDelay) {
        const posArray = creepCache.path.posArray;
        startRoomName = posArray[0].roomName;
        endRoomName = posArray[posArray.length - 1].roomName;
        const startRoom: any = Game.rooms[startRoomName];
        if (startRoomName !== endRoomName || (startRoomName in Game.rooms && startRoom.controller && !startRoom.controller.my)) {    // 跨房路或者敌方房间路
            if (!(Game.time + pathClearDelay in pathCacheTimer)) {
                pathCacheTimer[Game.time + pathClearDelay] = [];
            }
            (pathCacheTimer[Game.time + pathClearDelay] as any).push(creepCache.path);
            creepCache.path.lastTime = Game.time;
        }
    }
}

/** moveTo 的默认 path 画线样式（visualizePathStyle 缺省时由 _.defaults 补）。 */
const defaultVisualizePathStyle: any = { fill: 'transparent', stroke: '#fff', lineStyle: 'dashed', strokeWidth: .15, opacity: .1 };

/** 复用的画线临时数组（避免每 tick 每个 creep 都新建数组）。 */
const tempArray: any[] = [];

/**
 * 画出本房内的路径段：从 creep 当前位置画到当前房边界或终点，只画本房部分。
 * @param {Creep} creep
 * @param {RoomPosition} toPos
 * @param {RoomPosition[]} posArray
 * @param {number} startIdx
 * @param {number} idxStep
 * @param {PolyStyle} visualStyle
 */
function showVisual(creep: any, toPos: any, posArray: any, startIdx: any, idxStep: any, visualStyle: any): void {
    tempArray.length = 0;
    tempArray.push(creep.pos);
    const thisRoomName = creep.room.name;
    _.defaults(visualStyle, defaultVisualizePathStyle);
    for (let i = startIdx; i in posArray && posArray[i].roomName === thisRoomName; i += idxStep) {
        tempArray.push(posArray[i]);
    }
    if (toPos.roomName === thisRoomName) {
        tempArray.push(toPos);
    }
    creep.room.visual.poly(tempArray, visualStyle);
}

/**
 * 按缓存路径走一步：idx 指向「刚走过的点」，先判疲劳再 idx++ 再 move。
 * 已站在路径终点时直接返回 OK，绝不再自增 idx。
 * （原实现无条件 idx++，终点处 directionArray[len] 为 undefined，会对自身取方向得到
 * undefined，每 tick 一条无效意图把 creep 永久钉住；现场 W26N58 一只外矿搬运堵死 3 只。）
 * @param {Creep} creep
 * @param {PolyStyle} visualStyle
 * @param {RoomPosition} toPos
 */
function moveOneStep(creep: any, visualStyle: any, toPos: any): any {
    const creepCache = creepPathCache[creep.name];
    if (visualStyle) {
        showVisual(creep, toPos, creepCache.path.posArray, creepCache.idx, 1, visualStyle);
    }
    if (creep.fatigue) {
        return ERR_TIRED;
    }
    if (creepCache.idx >= creepCache.path.posArray.length - 1) {
        return OK;
    }
    creepCache.idx++;
    creepMoveCache[creep.name] = Game.time;
    if (enableCpuStats) {
        testNormal++;
        const t = Game.cpu.getUsed() - startTime;
        if (t > 0.2) {  // 对穿导致的另一个 creep 的 0.2 不计在内
            normalLogicalCost += t - 0.2;
        } else {
            normalLogicalCost += t;
        }
    }
    return issueOriginMove(creep, creepCache.path.directionArray[creepCache.idx]);
}

/**
 * 开始走一条路（缓存命中或刚寻到都走这里）：从 creep 当前所在点附近找到路径上的 idx，
 * 先尝试对穿下一格，再朝下一格 move 一步。
 * @param {Creep} creep
 * @param {{ path: MyPath, dst: RoomPosition, idx: number }} pathCache
 * @param {PolyStyle} visualStyle
 * @param {RoomPosition} toPos
 * @param {boolean} ignoreCreeps
 */
function startRoute(creep: any, pathCache: any, visualStyle: any, toPos: any, ignoreCreeps: any): any {
    const posArray = pathCache.path.posArray;

    let idx = 0;
    while (idx in posArray && isNear(creep.pos, posArray[idx])) {
        idx += 1;
    }
    idx -= 1;
    pathCache.idx = idx;

    if (visualStyle) {
        showVisual(creep, toPos, posArray, idx, 1, visualStyle);
    }
    creepMoveCache[creep.name] = Game.time;

    if (ignoreCreeps) {
        trySwap(creep, posArray[idx], false, true);
    }
    return issueOriginMove(creep, getDirection(creep.pos, posArray[idx]));
}

/**
 * 统一包装：每 tick 第一次调用时补做 ob 结果检查与 ob 任务下发；开启 CPU 统计时记录耗时。
 * @param {Function} fn
 * @param {string} name
 */
function wrapFn(fn: any, name: any): any {
    return function (this: any, ...args: any[]) {
        if (obTick < Game.time) {
            obTick = Game.time;
            checkObResult();
            doObTask();
        }
        if (!enableCpuStats) return fn.apply(this, args);
        startTime = Game.cpu.getUsed();
        const code = fn.apply(this, args);
        endTime = Game.cpu.getUsed();
        if (endTime - startTime >= 0.2) {
            analyzeCPU[name].sum += endTime - startTime;
            analyzeCPU[name].calls++;
        }
        return code;
    };
}

/** 清理过期缓存：死亡 creep 的 path 缓存、长期未复用的 path、过期的 costMatrix（含新手墙带来的 avoidRooms）。 */
function clearUnused(): void {
    if (Game.time % pathClearDelay === 0) { // 随机清一次已死亡 creep
        for (const name in creepPathCache) {
            if (!(name in Game.creeps)) {
                delete creepPathCache[name];
                delete creepMoveCache[name];
                delete pushedMoveCache[name];
            }
        }
    }
    for (const time in pathCacheTimer) {
        const timeNum = +time;
        if (timeNum > Game.time) {
            break;
        }
        for (const cachedPath of pathCacheTimer[time]) {
            if (cachedPath.lastTime === timeNum - pathClearDelay) {
                deletePath(cachedPath);
            }
        }
        delete pathCacheTimer[time];
    }
    for (const time in costMatrixCacheTimer) {
        const timeNum = +time;
        if (timeNum > Game.time) {
            break;
        }
        for (const data of costMatrixCacheTimer[time]) {
            delete costMatrixCache[data.roomName];
            for (const avoidRoomName of data.avoids) {
                delete avoidRooms[avoidRoomName];
            }
        }
        delete costMatrixCacheTimer[time];
    }
}

/** *************************************
 *  功能实现
 */
/** 共享给 betterMoveTo 的中间变量，避免每次调用都新建对象/数组。 */
let ops: any; let toPos: any; let creepCache: any; let path: any; let idx: any; let posArray: any; let found: any;

/**
 * 把 moveTo 重写一遍：先判到达/可达性，再走缓存路；缓存条件不符就查缓存、找不到再寻路。
 * 缓存键判断顺序（目的地是否变、是否正常在路径点、跨房、被堵、反向跨房）与源实现一致。
 * @param {Creep} this
 * @param {number | RoomObject} firstArg
 * @param {number | MoveToOpts} secondArg
 * @param {MoveToOpts} opts
 */
function betterMoveTo(this: any, firstArg: any, secondArg?: any, opts?: any): any {
    if (!this.my) {
        return ERR_NOT_OWNER;
    }

    if (this.spawning) {
        return ERR_BUSY;
    }

    if (typeof firstArg == 'object') {
        toPos = firstArg.pos || firstArg;
        ops = secondArg || {};
    } else {
        toPos = { x: firstArg, y: secondArg, roomName: this.room.name };
        ops = opts || {};
    }
    noteMoveGoal(this, toPos);
    // 旧调用方几乎都传 visualizePathStyle；画路只是调试输出，必须服从全局 visual 开关。
    // 原实现用 Object.assign 克隆 ops 再置 undefined，等于每 tick 上百次多余分配；
    // 这里只算一个本地变量、不克隆 ops，下面所有画路读取一律走 visualStyle。
    let visualStyle = ops.visualizePathStyle;
    if (visualStyle && global.isCpuFeatureEnabled && !isCpuFeatureEnabled("visual")) {
        visualStyle = undefined;
    }
    ops.bypassHostileCreeps = ops.bypassHostileCreeps === undefined || ops.bypassHostileCreeps;    // 默认值 true
    ops.ignoreCreeps = ops.ignoreCreeps === undefined || ops.ignoreCreeps;
    if (this.pos && this.pos.isBorder && this.pos.isBorder()) {
        const safeStep = borderSafeInteriorStep(this, toPos);
        if (safeStep) {
            // 边界落点可能与缓存路径的下一格不同，作废本 creep 的路径缓存避免下 tick 走回边界。
            delete creepPathCache[this.name];
            creepMoveCache[this.name] = Game.time;
            if (enableCpuStats) {
                testNormal++;
                const t = Game.cpu.getUsed() - startTime;
                normalLogicalCost += t > 0.2 ? t - 0.2 : t;
            }
            return issueOriginMove(this, getDirection(this.pos, { x: safeStep.x, y: safeStep.y, roomName: safeStep.roomName }));
        }
    }

    if (typeof toPos.x != "number" || typeof toPos.y != "number") {   // 房名无效或目的坐标不是数字，不合法
        return ERR_INVALID_TARGET;
    } else if (inRange(this.pos, toPos, ops.range || 1)) {   // 已到达
        if (isEqual(toPos, this.pos) || ops.range) {  // 已到达
            return OK;
        } // else 走一步
        if (this.pos.roomName === toPos.roomName && ops.ignoreCreeps) {    // 同房间考虑一下对穿
            trySwap(this, toPos, false, true);
        }
        creepMoveCache[this.name] = Game.time;      // 用于防止自己移动后被误对穿
        if (enableCpuStats) {
            testNormal++;
            const t = Game.cpu.getUsed() - startTime;
            normalLogicalCost += t > 0.2 ? t - 0.2 : t;
        }
        return issueOriginMove(this, getDirection(this.pos, toPos));
    }
    ops.range = ops.range || 1;

    // body 在一 tick 内不会变，结果缓存在 creep 实例上（实例每 tick 由引擎重建，天然失效）。
    if (this._hasMovePart === undefined) this._hasMovePart = hasActiveBodypart(this.body, MOVE);
    if (!this._hasMovePart) {
        return ERR_NO_BODYPART;
    }

    if (this.fatigue) {
        if (!visualStyle) {    // 不用画路又走不动，直接 return
            return ERR_TIRED;
        } // else 要画路，画完再 return
    }

    // 本 tick 已经被其它爬对穿/推挤让位指令接管：不再下发自己的移动意图覆盖它（同 tick move 后者覆盖前者）。
    if (pushedMoveCache[this.name] === Game.time) {
        return OK;
    }

    creepCache = creepPathCache[this.name];
    if (creepCache) {  // 有缓存
        path = creepCache.path;
        idx = creepCache.idx;
        if (path && (path.avoidSig || "") === avoidCacheSig() && idx in path.posArray && path.ignoreStructures === !!ops.ignoreDestructibleStructures) {  // 缓存路条件相同
            posArray = path.posArray;
            if (isEqual(toPos, creepCache.dst) || inRange(posArray[posArray.length - 1], toPos, ops.range)) {   // 正向走，目的地没变
                if (isEqual(this.pos, posArray[idx])) {    // 正常
                    if (ops.ignoreCreeps && this.room.storage?.pos && inRange(this.room.storage.pos, this.pos, coreLayoutRange)) {
                        testNearStorageCheck++;
                        if (trySwap(this, posArray[idx + 1], false, true) === OK) {
                            testNearStorageSwap++;
                        }
                    }
                    return moveOneStep(this, visualStyle, toPos);
                } else if (idx + 1 in posArray && idx + 2 in posArray && isEqual(this.pos, posArray[idx + 1])) {  // 跨房了
                    creepCache.idx++;
                    if (!path.directionArray[idx + 2]) {  // 第一次见到该房则检查房间
                        if (checkRoom(this.room, path, creepCache.idx)) {   // 传 creep 所在位置的 idx
                            return moveOneStep(this, visualStyle, toPos);  // 路径正确，继续走
                        }   // else 检查中发现房间里有建筑挡路，重新寻路
                        deletePath(path);
                    } else {
                        return moveOneStep(this, visualStyle, toPos);  // 路径正确，继续走
                    }
                } else if (isNear(this.pos, posArray[idx])) {  // 堵路了
                    const code = trySwap(this, posArray[idx], ops.bypassHostileCreeps, ops.ignoreCreeps);  // 检查挡路 creep
                    if (code === OK) {   // 让这个逻辑掉下去
                    } else if (code === ERR_INVALID_TARGET) {   // 被不可对穿的 creep 或敌对 creep 挡路，临时绕路
                        testBypass++;
                        ops.bypassRange = ops.bypassRange || 5; // 默认值
                        if (typeof ops.bypassRange != "number" || typeof ops.range != 'number') {
                            return ERR_INVALID_ARGS;
                        }
                        if (findTemporalPath(this, toPos, ops)) { // 有路，creepCache 的内容会被这个函数更新
                            return startRoute(this, creepCache, visualStyle, toPos, ops.ignoreCreeps);
                        } else {  // 没路
                            return ERR_NO_PATH;
                        }
                    } else if (code === ERR_NOT_FOUND && isObstacleStructure(this.room, posArray[idx], ops.ignoreDestructibleStructures)) {   // 出现新建筑物挡路，删 costMatrix 和 path 缓存后重寻路
                        delete costMatrixCache[this.pos.roomName];
                        deletePath(path);
                    } // else 上 tick 移动失败但也不是建筑/creep 挡路：1. 穿墙路消失；2. 出口被另一个 creep 抢了。
                    if (visualStyle) {
                        showVisual(this, toPos, posArray, idx, 1, visualStyle);
                    }
                    creepMoveCache[this.name] = Game.time;
                    return issueOriginMove(this, getDirection(this.pos, posArray[idx]));  // 有可能第一步就没走上路，直接 call 兼容
                } else if (idx - 1 >= 0 && isNear(this.pos, posArray[idx - 1])) {  // 因为堵路而被自动传送反向跨房了
                    if (isEqual(this.pos, posArray[idx - 1])) {
                        // 自己就站在「上一格」且 posArray[idx] 已不相邻：对自身取方向恒 undefined，
                        // 会每 tick 重复同一判断永久死锁；作废这条缓存路让下次 moveTo 重寻。
                        deletePath(path);
                    } else {
                        if (this.pos.roomName === posArray[idx - 1].roomName && ops.ignoreCreeps) {    // 不是跨房而是偏离，检查对穿
                            trySwap(this, posArray[idx - 1], false, true);
                        }
                        if (visualStyle) {
                            showVisual(this, toPos, posArray, idx, 1, visualStyle);
                        }
                        creepMoveCache[this.name] = Game.time;
                        return issueOriginMove(this, getDirection(this.pos, posArray[idx - 1]));    // 同理兼容略过 moveTo 的 move
                    }
                } // else 彻底偏离，重新寻路
            } // else 目的地变了
        } // else 缓存中没路或者条件变了
    } // else 需要重新寻路，先找缓存路，找不到就寻路

    if (!creepCache) {    // 初始化 cache
        creepCache = {
            dst: { x: NaN, y: NaN },
            path: undefined,
            idx: 0
        };
        creepPathCache[this.name] = creepCache;
    } else {
        creepCache.path = undefined;
    }

    if (typeof ops.range != 'number') {
        return ERR_INVALID_ARGS;
    }

    found = this.pos.roomName === toPos.roomName ? findShortPathInCache(formalize(this.pos), formalize(toPos), this.pos, creepCache, ops) : findLongPathInCache(formalize(this.pos), formalize(toPos), creepCache, ops);
    if (found) {
        testCacheHits++;
    } else {  // 没找到缓存路
        testCacheMiss++;

        if (autoClearTick < Game.time) {  // 自动清理
            autoClearTick = Game.time;
            clearUnused();
        }

        let result = findPath(this.pos, toPos, ops);
        if (!result.path.length || (result.incomplete && result.path.length === 1)) {     // 一步也动不了了
            return ERR_NO_PATH;
        }
        result = result.path;
        result.unshift(this.pos);

        const newPath = {
            start: formalize(result[0]),
            end: formalize(result[result.length - 1]),
            posArray: result,
            ignoreRoads: !!ops.ignoreRoads,
            ignoreStructures: !!ops.ignoreDestructibleStructures,
            ignoreSwamps: !!ops.ignoreSwamps,
            avoidSig: avoidCacheSig()
        };
        generateDirectionArray(newPath);
        addPathIntoCache(newPath);
        creepCache.path = newPath;
    }

    creepCache.dst = toPos;
    setPathTimer(creepCache);

    if (enableCpuStats) {
        if (found) cacheHitCost += Game.cpu.getUsed() - startCacheSearch;
        else cacheMissCost += Game.cpu.getUsed() - startCacheSearch;
    }

    return startRoute(this, creepCache, visualStyle, toPos, ops.ignoreCreeps);
}

/** *************************************
 *  初始化
 *  v0.9.x 只启用 moveTo 重写；move / findClosestByPath / flee / autoVisual 保持未启用（与源实现一致）。
 */
/** 从 Memory.betterMoveAvoidRooms 同步运行时 avoidRooms map（仅在未初始化时用默认种子）。 */
function syncAvoidRoomsFromMemory(): void {
    if (!Array.isArray(Memory.betterMoveAvoidRooms)) {
        Memory.betterMoveAvoidRooms = DEFAULT_AVOID_ROOMS.slice();
    }
    const fresh: { [roomName: string]: number } = {};
    for (const roomName of Memory.betterMoveAvoidRooms) {
        if (typeof roomName === "string" && roomName) fresh[roomName] = 1;
    }
    for (const k in avoidRooms) {
        if (costMatrixCache[k]?.avoidRoomNames) fresh[k] = 1;
    }
    avoidRooms = fresh;
}

/** 获取当前 avoidRooms 复检周期（tick）。 */
function avoidRecheckInterval(): number {
    const v = Number((Memory as any).betterMoveAvoidRecheckTicks);
    return Number.isFinite(v) && v >= 1000 ? v : DEFAULT_AVOID_RECHECK_TICKS;
}

syncAvoidRoomsFromMemory();

observers = observers.reduce((temp: any[], id: any) => {
    const ob: any = Game.getObjectById(id);
    if (ob && ob.observeRoom && ob.my) {
        temp.push({ id, roomName: ob.room.name, taskQueue: [] });
    }
    return temp;
}, [] as any[]);

const moveToImpl = config.changeMoveTo
    ? function (this: any, ...args: any[]): any {
        const prev = activeBypassAvoidRoom;
        activeBypassAvoidRoom = this?.memory?.avoidCheckTarget || "";
        try {
            return betterMoveTo.apply(this, args as any);
        } finally {
            activeBypassAvoidRoom = prev;
        }
    }
    : originMoveTo;
creepProto.moveTo = wrapFn(moveToImpl, 'moveTo');

/** 定期侦察回避房间的 1 MOVE 游荡 scout：串联访问多间回避房，获视野即检，全扫完自杀。 */
(creepProto as any).avoidCheckScout = function (this: any): void {
    const task = this.lastTask?.() || {};
    const targets: string[] = Array.isArray(this.memory?.avoidCheckTargets)
        ? this.memory.avoidCheckTargets.slice()
        : ((this.memory?.avoidCheckTarget || task.roomName) ? [this.memory?.avoidCheckTarget || task.roomName] : []);
    if (this.room?.name && targets.includes(this.room.name)) {
        betterMoveApi.inspectAvoidRoom(this.room);
        const idx = targets.indexOf(this.room.name);
        if (idx >= 0) targets.splice(idx, 1);
        delete this.memory.avoidCheckNoPath;
    }
    if (!targets.length) {
        if (this.memory) {
            delete this.memory.avoidCheckTargets;
            delete this.memory.avoidCheckTarget;
            delete this.memory.avoidCheckNoPath;
        }
        this.suicide();
        return;
    }
    const nextRoom = targets[0];
    if (this.memory) {
        this.memory.avoidCheckTargets = targets;
        this.memory.avoidCheckTarget = nextRoom;
    }
    const code = this.moveTo(new RoomPosition(25, 25, nextRoom), { range: 20, reusePath: 25, ignoreCreeps: true });
    if (code === ERR_NO_PATH && this.memory) {
        const strikes = (this.memory.avoidCheckNoPath?.room === nextRoom ? this.memory.avoidCheckNoPath.n : 0) + 1;
        if (strikes >= 2) {
            const metaAll: any = ((Memory as any).betterMoveAvoidMeta = (Memory as any).betterMoveAvoidMeta || {});
            metaAll[nextRoom] = { lastCheck: Game.time, status: "unreachable_or_killed" };
            targets.shift();
            this.memory.avoidCheckTargets = targets;
            if (targets.length) this.memory.avoidCheckTarget = targets[0];
            else delete this.memory.avoidCheckTarget;
            delete this.memory.avoidCheckNoPath;
            if (!targets.length) this.suicide();
        } else {
            this.memory.avoidCheckNoPath = { room: nextRoom, n: strikes };
        }
    } else if (this.memory?.avoidCheckNoPath?.room === nextRoom) {
        delete this.memory.avoidCheckNoPath;
    }
};

// module.exports 等价物：接口键名与源文件 global.BetterMove 完全一致。
const betterMoveApi: any = {
    startBootSearchSample(): void {
        bootSearchCount = 0;
    },
    finishBootSearchSample(): number {
        const count = bootSearchCount;
        bootSearchCount = -1;
        return count;
    },
    /** 打开/关闭 CPU 统计（默认关闭）。 */
    setCpuStats(bool: any) {
        enableCpuStats = !!bool;
        return OK;
    },
    /** 【未启用】move 补丁开关，仅重置统计。 */
    setChangeMove(_bool: any) {
        analyzeCPU.move = { sum: 0, calls: 0 };
        return OK;
    },
    creepPathCache,
    /** 切换 moveTo 补丁并重置全部统计。 */
    setChangeMoveTo(bool: any) {
        creepProto.moveTo = wrapFn(bool ? betterMoveTo : originMoveTo, 'moveTo');
        analyzeCPU.moveTo = { sum: 0, calls: 0 };
        testCacheHits = 0;
        testCacheMiss = 0;
        testNormal = 0;
        testNearStorageCheck = 0;
        testNearStorageSwap = 0;
        testTrySwap = 0;
        testBypass = 0;
        normalLogicalCost = 0;
        cacheHitCost = 0;
        cacheMissCost = 0;
        return OK;
    },
    /** 【未启用】findClosestByPath 补丁开关，仅重置统计。 */
    setChangeFindClosestByPath(_bool: any) {
        analyzeCPU.findClosestByPath = { sum: 0, calls: 0 };
        return OK;
    },
    // 保留源文件里拼错的接口名，兼容既有 console 片段。
    setChangeFindClostestByPath(_bool: any) {
        return this.setChangeFindClosestByPath(_bool);
    },
    /** 设置路径清理延迟；传 undefined 表示不清理（此时仍返回 ERR_INVALID_ARGS，与源实现一致）。 */
    setPathClearDelay(delay: any) {
        if (typeof delay == "number" && delay > 0) {
            pathClearDelay = Math.ceil(delay);
            return OK;
        } else if (delay === undefined) {
            pathClearDelay = undefined;
        }
        return ERR_INVALID_ARGS;
    },
    /** 设置敌对房 costMatrix 的清理延迟；传 undefined 表示不清理。 */
    setHostileCostMatrixClearDelay(delay: any) {
        if (typeof delay == "number" && delay > 0) {
            hostileCostMatrixClearDelay = Math.ceil(delay);
            return OK;
        } else if (delay === undefined) {
            hostileCostMatrixClearDelay = undefined;
            return OK;
        }
        return ERR_INVALID_ARGS;
    },
    /** 对拍/单测诊断：push-guard 推让可行性判定与单次对穿尝试。 */
    unpushableForSwap(c: any): boolean {
        return unpushableForSwap(c);
    },
    trySwap(creep: any, pos: any, bypassHostileCreeps: any, ignoreCreeps: any): number {
        return trySwap(creep, pos, bypassHostileCreeps, ignoreCreeps);
    },
    /** 原生引擎 move（绕过 push-guard 包装），供 hatch 腾位救援在任务执行后强制覆盖移动意图。 */
    moveNative(creep: any, dir: any) {
        return issueOriginMove(creep, dir);
    },
    /** 删除某房的 costMatrix（修路/拆墙后手动调用）。 */
    deleteCostMatrix(roomName: any) {
        delete costMatrixCache[roomName];
        return OK;
    },
    /** 返回内部 avoidRooms map（房间名 → 1）。 */
    getAvoidRoomsMap() {
        return avoidRooms;
    },
    /** 按 Memory.betterMoveAvoidRooms 立即刷新运行时回避表。 */
    syncAvoidRooms() {
        syncAvoidRoomsFromMemory();
        return OK;
    },
    /**
     * 检查一个可见房间是否仍需留在 avoidRooms：
     * 仅当被其他玩家占领且存在至少 1 座活跃塔时保留；否则自动移出 Memory.betterMoveAvoidRooms。
     */
    inspectAvoidRoom(room: any) {
        if (!room?.name) return undefined;
        const rn = room.name;
        const metaAll: any = ((Memory as any).betterMoveAvoidMeta = (Memory as any).betterMoveAvoidMeta || {});
        const occupiedByOther = !!(room.controller?.owner && !room.controller.my);
        const owner = occupiedByOther ? String(room.controller.owner.username || "") : "";
        let activeTowers = 0;
        if (occupiedByOther) {
            const towers: any[] = room.find(FIND_HOSTILE_STRUCTURES, {
                filter: (s: any) => s.structureType === STRUCTURE_TOWER
                    && (typeof s.isActive !== "function" || s.isActive()),
            }) || [];
            activeTowers = towers.length;
        }
        const keepAvoid = occupiedByOther && activeTowers > 0;
        metaAll[rn] = {
            lastCheck: Game.time,
            status: keepAvoid ? "hostile_tower" : "cleared",
            owner,
            activeTowers,
        };
        if (!keepAvoid) {
            betterMoveApi.deleteAvoidRooms(rn);
            betterMoveApi.deleteCostMatrix(rn);
            global.Logger?.log?.("BetterMove",
                `avoidRooms 自动解除 ${rn}（owner=${owner || "none"}, activeTowers=${activeTowers}）`);
        }
        return metaAll[rn];
    },
    /**
     * 低频复检 Memory.betterMoveAvoidRooms（默认 50000 tick 一轮）：
     * - 有视野直接检查（零成本）；
     * - 无视野优先用空闲 Observer；
     * - 否则派**最多 1 只** 50 能量 [MOVE] 游荡 scout 串联访问多间超期回避房；
     * - shard3 必须 bucket >= 6000 才允许派发 scout。
     */
    recheckAvoidRooms() {
        syncAvoidRoomsFromMemory();
        const list: string[] = Array.isArray(Memory.betterMoveAvoidRooms) ? Memory.betterMoveAvoidRooms.slice() : [];
        if (!list.length) return;
        const metaAll: any = ((Memory as any).betterMoveAvoidMeta = (Memory as any).betterMoveAvoidMeta || {});
        const interval = avoidRecheckInterval();
        const activeScoutTargets = new Set<string>();
        let hasActiveScout = false;
        for (const c of Object.values(Game.creeps || {}) as any[]) {
            const multi: string[] | undefined = c?.memory?.avoidCheckTargets;
            const single: string | undefined = c?.memory?.avoidCheckTarget;
            if ((Array.isArray(multi) && multi.length) || single) {
                hasActiveScout = true;
                if (Array.isArray(multi)) multi.forEach((r: string) => activeScoutTargets.add(r));
                if (single) activeScoutTargets.add(single);
            }
        }
        const dueRooms: string[] = [];
        for (const rn of list) {
            const liveRoom = Game.rooms[rn];
            if (liveRoom) {
                betterMoveApi.inspectAvoidRoom(liveRoom);
                continue;
            }
            const meta = metaAll[rn] || (metaAll[rn] = {});
            // 若此前派出的 scout 超时未回报，记为 unreachable_or_killed，等下一个大周期再检
            if (meta.scoutedAt && meta.scoutedAt > (meta.lastCheck || -Infinity)) {
                if (activeScoutTargets.has(rn)) continue;
                if (Game.time - meta.scoutedAt >= AVOID_SCOUT_TIMEOUT) {
                    meta.lastCheck = Game.time;
                    meta.status = "unreachable_or_killed";
                    delete meta.scoutedAt;
                } else {
                    continue;
                }
            }
            if (meta.lastCheck && Game.time - meta.lastCheck < interval) continue;
            dueRooms.push(rn);
        }
        if (!dueRooms.length) return;
        // 优先使用空闲 Observer（零孵化成本）
        let observed = false;
        const remaining: string[] = [];
        for (const rn of dueRooms) {
            if (!observed) {
                const obs = Object.values(Game.structures || {}).find((s: any) =>
                    s.my && s.structureType === STRUCTURE_OBSERVER && !s.cooldown
                    && Game.map.getRoomLinearDistance(s.room.name, rn) <= 10) as any;
                if (obs && typeof obs.observeRoom === "function" && obs.observeRoom(rn) === OK) {
                    metaAll[rn].scoutedAt = Game.time;
                    metaAll[rn].status = "observing";
                    observed = true;
                    continue;
                }
            }
            remaining.push(rn);
        }
        if (!remaining.length || hasActiveScout) return;
        if (Game.shard?.name === "shard3" && Game.cpu.bucket < SHARD3_AVOID_SCOUT_MIN_BUCKET) return;
        if (!global.StationHive?.getClosestSpawnRoom || !global.StationHive?.trySpawn) return;
        const spawnRoom = StationHive.getClosestSpawnRoom(remaining[0], 4, 3, 10);
        if (!spawnRoom) return;
        // 从 spawnRoom 附近贪心串联多间超期回避房，让一只 scout 一趟巡检尽可能多房间
        const pool = remaining.filter((rn: string) =>
            Game.map.getRoomLinearDistance(spawnRoom.name, rn) <= 10);
        const routeList: string[] = [];
        let cursor = spawnRoom.name;
        while (pool.length && routeList.length < AVOID_SCOUT_MAX_ROOMS) {
            let bestIdx = 0;
            let bestDist = Infinity;
            for (let i = 0; i < pool.length; i++) {
                const d = Game.map.getRoomLinearDistance(cursor, pool[i]);
                if (d < bestDist) { bestDist = d; bestIdx = i; }
            }
            const next = pool.splice(bestIdx, 1)[0];
            routeList.push(next);
            cursor = next;
        }
        if (!routeList.length) return;
        const task = { taskName: "avoidCheckScout", roomName: routeList[0], x: 25, y: 25 };
        const spawned = StationHive.trySpawn(spawnRoom, spawnRoom.name, [MOVE], "scouter", [task], {
            avoidCheckTarget: routeList[0],
            avoidCheckTargets: routeList,
        });
        if (spawned) {
            for (const rn of routeList) {
                metaAll[rn].scoutedAt = Game.time;
                metaAll[rn].status = "scouting";
            }
        }
    },
    /** 永久回避某个房间，并写进 Memory.betterMoveAvoidRooms 以便重启后保留。 */
    addAvoidRooms(roomName: any) {
        const splited: any = reg1.exec(roomName);
        if (splited && splited.length === 5) {
            avoidRooms[roomName] = 1;
            Memory.betterMoveAvoidRooms = Memory.betterMoveAvoidRooms || [];
            if (!Memory.betterMoveAvoidRooms.includes(roomName)) Memory.betterMoveAvoidRooms.push(roomName);
            return OK;
        } else {
            return ERR_INVALID_ARGS;
        }
    },
    /** 解除房间回避（同时从 Memory 里删掉）。 */
    deleteAvoidRooms(roomName: any) {
        const splited: any = reg1.exec(roomName);
        if (splited && splited.length === 5 && avoidRooms[roomName]) {
            delete avoidRooms[roomName];
            if (Memory.betterMoveAvoidRooms) {
                Memory.betterMoveAvoidRooms = Memory.betterMoveAvoidRooms.filter((name: any) => name !== roomName);
            }
            return OK;
        } else {
            return ERR_INVALID_ARGS;
        }
    },
    /** 删除某房 costMatrix 以及起止点都在该房的所有路径缓存（修路后手动刷新）。 */
    deletePathInRoom(roomName: any) {
        const splited: any = reg1.exec(roomName);
        if (splited && splited.length === 5) {
            this.deleteCostMatrix(roomName);
            const fromalCentralPos = formalize({ x: 25, y: 25, roomName });
            minX = fromalCentralPos.x + fromalCentralPos.y - 48;
            maxX = fromalCentralPos.x + fromalCentralPos.y + 48;
            minY = minX;
            maxY = maxX;
            for (combinedX = minX; combinedX <= maxX; combinedX++) {
                if (combinedX in globalPathCache) {
                    for (combinedY = minY; combinedY <= maxY; combinedY++) {
                        if (combinedY in globalPathCache[combinedX]) {
                            for (const cachedPath of globalPathCache[combinedX][combinedY]) {     // 这个数组应该会很短
                                const cachedPosArray = cachedPath.posArray;
                                if (cachedPosArray[0].roomName === roomName && cachedPosArray[cachedPosArray.length - 1].roomName === roomName) {     // 是这个房间的路
                                    deletePath(cachedPath);
                                }
                            }
                        }
                    }
                }
            }
            return OK;
        } else {
            return ERR_INVALID_ARGS;
        }
    },
    /** 【未启用】单向阻断 fromRoomName → toRoomName 的出口。 */
    addAvoidExits(fromRoomName: any, toRoomName: any) {
        const splited1: any = reg1.exec(fromRoomName);
        const splited2: any = reg1.exec(toRoomName);
        if (splited1 && splited1.length === 5 && splited2 && splited2.length === 5) {
            if (avoidExits[fromRoomName]) avoidExits[fromRoomName][toRoomName] = 1;
            else avoidExits[fromRoomName] = { [toRoomName]: 1 };
            return OK;
        } else {
            return ERR_INVALID_ARGS;
        }
    },
    /** 【未启用】解除上面的单向阻断。 */
    deleteAvoidExits(fromRoomName: any, toRoomName: any) {
        const splited1: any = reg1.exec(fromRoomName);
        const splited2: any = reg1.exec(toRoomName);
        if (splited1 && splited1.length === 5 && splited2 && splited2.length === 5) {
            if (fromRoomName in avoidExits && toRoomName in avoidExits[fromRoomName]) {
                delete avoidExits[fromRoomName][toRoomName];
            }
            return OK;
        } else {
            return ERR_INVALID_ARGS;
        }
    },
    /** 控制台 print() 输出：各函数平均耗时、命中/未命中开销、对穿与绕路频率。 */
    print() {
        let text = '\navarageTime\tcalls\tFunctionName';
        for (const fn in analyzeCPU) {
            text += `\n${(analyzeCPU[fn].sum / analyzeCPU[fn].calls).toFixed(5)}\t\t${analyzeCPU[fn].calls}\t\t${fn}`;
        }
        const hitCost = cacheHitCost / testCacheHits;
        const missCost = cacheMissCost / testCacheMiss;
        const missRate = testCacheMiss / (testCacheMiss + testCacheHits);
        text += `\nnormal logical cost: ${(normalLogicalCost / testNormal).toFixed(5)}, total cross rate: ${(testTrySwap / analyzeCPU.moveTo.calls).toFixed(4)}, total bypass rate:  ${(testBypass / analyzeCPU.moveTo.calls).toFixed(4)}`;
        text += `\nnear storage check rate: ${(testNearStorageCheck / analyzeCPU.moveTo.calls).toFixed(4)}, near storage cross rate: ${(testNearStorageSwap / testNearStorageCheck).toFixed(4)}`;
        text += `\ncache search rate: ${((testCacheMiss + testCacheHits) / analyzeCPU.moveTo.calls).toFixed(4)}, total hit rate: ${(1 - missRate).toFixed(4)}, avg check paths: ${(pathCounter / (testCacheMiss + testCacheHits)).toFixed(3)}`;
        text += `\ncache hit avg cost: ${(hitCost).toFixed(5)}, cache miss avg cost: ${(missCost).toFixed(5)}, total avg cost: ${(hitCost * (1 - missRate) + missCost * missRate).toFixed(5)}`;
        return text;
    },
    clear: () => {
        // 统计由外部按需重置，这里没有内部状态需要清理。
    }
};

global.BetterMove = betterMoveApi;

// Creep.prototype.moveTo 的最外层包装：记录 lastPos 做卡位检测（连续 6 tick 原地不动就
// 作废本爬缓存路并设 dontPullMe），再交给 BetterMove 的实现。只在值变化时写 Memory，避免抖动。
if (!creepProto.$moveTo) {
    creepProto.originMoveTo = originMoveTo;
    creepProto.$moveTo = creepProto.moveTo;
    // 用固定形参而不是 rest：moveTo 最多三个参数 (x, y, opts) 或 (target, opts)，
    // 而 `...e` 每次调用都要新建数组、`$moveTo(...e)` 又要展开一次。
    creepProto.moveTo = function (this: any, arg0: any, arg1: any, arg2: any): any {
        const pos = this.pos;
        const memory = this.memory;
        const lastPos = memory.lastPos;
        if (lastPos && lastPos.x === pos.x && lastPos.y === pos.y && lastPos.roomName === pos.roomName) {
            // 原先 time<6 分支里写 time>6 恒假，lastPos.time 封顶在 6，dontPullMe 永远置不上。
            // 连续 ≥7 次调 moveTo 原地未动：标 dontPullMe（让别的爬绕开而不是无限推它）并定期作废缓存路重寻。
            lastPos.time += 1;
            if (lastPos.time >= 7) {
                // 主房窄路上的外矿出发队列不能同时锁位。保留重寻路，允许空车和
                // 外出矿工对穿；采矿现场、回程卸货及其他工作任务仍按原规则锁位。
                const task = memory.tasks?.[memory.tasks.length - 1];
                // 主房内所有外矿搬运车都处于进出/卸货 transit：满载回程车同样不能因为
                // 堵几 tick 就被标成 dontPullMe —— 一排满载车互相锁死会让主房彻底网格锁。
                // 主房外矿 keeper 仅在离开主房途中解锁；在矿房/主房干活的仍锁位。
                const homeOuterCarrier = memory.roomName === pos.roomName && task && (
                    task.taskName === "harvestEnergyOuterCarry"
                    || task.taskName === "harvestEnergyOuterCarryRoadBuilder"
                    || (memory.role === "outerHarvestEnergyCarrier" && task.taskName === "fillRes"));
                const homeDelivery = memory.role === "carrier" && memory.roomName === pos.roomName
                    && task?.taskName === "fillRes" && task.roomName === pos.roomName
                    && Math.max(Math.abs(pos.x - task.x), Math.abs(pos.y - task.y)) > 1;
                const transit = homeOuterCarrier || homeDelivery || (memory.roomName === pos.roomName && task?.roomName
                    && task.roomName !== pos.roomName && task.taskName === "harvestEnergyOuterKeeper");
                const lock = !transit;
                if (memory.dontPullMe !== lock) memory.dontPullMe = lock;
                if (!lastPos.t || Game.time - lastPos.t >= 6) {
                    lastPos.t = Game.time;
                    const stuckCache = creepPathCache[this.name];
                    if (stuckCache) stuckCache.path = undefined;
                }
            }
        } else {
            // 就地改写已有的 lastPos，省掉每次移动都新建对象。
            if (lastPos) {
                lastPos.x = pos.x;
                lastPos.y = pos.y;
                lastPos.roomName = pos.roomName;
                lastPos.time = 0;
            } else {
                memory.lastPos = { x: pos.x, y: pos.y, roomName: pos.roomName, time: 0 };
            }
            if (memory.dontPullMe) memory.dontPullMe = false;
        }
        return this.$moveTo(arg0, arg1, arg2);
    };
}

// 直接 this.move(dir) 的任务（防守走位 defenseStep 等）也不许覆盖本 tick 刚被推挤让位的意图。
if (!(creepProto as any).$pushGuardMove) {
    (creepProto as any).$pushGuardMove = true;
    creepProto.move = function (this: any, dir: any): any {
        if (pushedMoveCache[this.name] === Game.time) return OK;
        return issueOriginMove(this, dir);
    };
}

// 下面这组包装的作用是「正在干活的爬不让位」：只有值真的翻转时才写 Memory，
// 避免 keeper/upgrader/builder 每 tick 刷新同一个字段造成 Memory 脏写。
function markDontPullMe(creep: any): void {
    const memory = creep.memory;
    if (memory.dontPullMe !== true) memory.dontPullMe = true;
}

if (!creepProto.$build) {
    creepProto.$build = creepProto.build;
    creepProto.build = function (this: any, target: any): any {
        markDontPullMe(this);
        return this.$build(target);
    };
}

if (!creepProto.$repair) {
    creepProto.$repair = creepProto.repair;
    creepProto.repair = function (this: any, target: any): any {
        markDontPullMe(this);
        return this.$repair(target);
    };
}

if (!creepProto.$upgradeController) {
    creepProto.$upgradeController = creepProto.upgradeController;
    creepProto.upgradeController = function (this: any, target: any): any {
        markDontPullMe(this);
        return this.$upgradeController(target);
    };
}

if (!creepProto.$dismantle) {
    creepProto.$dismantle = creepProto.dismantle;
    creepProto.dismantle = function (this: any, target: any): any {
        markDontPullMe(this);
        return this.$dismantle(target);
    };
}

if (!creepProto.$harvest) {
    creepProto.$harvest = creepProto.harvest;
    creepProto.harvest = function (this: any, target: any): any {
        markDontPullMe(this);
        return this.$harvest(target);
    };
}

if (!creepProto.$attack) {
    creepProto.$attack = creepProto.attack;
    creepProto.attack = function (this: any, target: any): any {
        markDontPullMe(this);
        return this.$attack(target);
    };
}

export { betterMoveApi };
