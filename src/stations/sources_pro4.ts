/**
 * 原 modules/station_sources.js 的 pro 对象方法分片 4/7（共享 sourcesPro/srcConst）。
 * 含外矿撤退移动、transit/沿路移动与路径失效处理、外矿路完成度与修路辅助、
 * 外矿搬运取放与任务生成方法。
 */
import { sourcesPro as pro, srcConst } from "./sources_shared";

// 同一出兵主房各矿站路线共用走廊上的路格索引（50t 刷新一次，避免每爬每 tick 全量扫 Memory.rooms）。
let sharedRoadTileCache: { tick: number, map: Map<string, Record<string, boolean>> } = { tick: -1, map: new Map() };

export const sourceMethods4: any = {
    /**
     * 外矿爬撤退移动：越界（已在途经房）就停在离矿区边界 2~4 格的待命格，
     * 仍在矿区房内则沿缓存路回主房。
     * 2026-11-30 E48S29 修正：旧逻辑按「离 hunter 最远的边界」出口，从东侧矿区
     * 往北/西横穿反而扎进 (34,31) 的怪群；改为先走缓存路，只有 hunter 已贴近
     * （≤OUTER_KEEPER_FLEE_RANGE）或路线前方有敌对爬时才退回最远边界应急出口。
     */
    outerRetreatMove(creep: any, dropEnergy: any, targetRoom: any) {
        let task = creep.headTask?.();
        if (targetRoom && !task) task = {roomName: targetRoom};
        if (!task) return;
        const mineRoom = targetRoom || task.mineRoom || task.roomName;
        const stations = Memory.rooms[mineRoom]?.[pro.stationName];
        const data = stations?.[task.stationId || task.id] || Object.values(stations || {}).find((s: any) => s?.roadPathStr);
        const raid = pro.outerRetreatState(mineRoom);
        if (raid?.npc && creep.memory) creep.memory.outerRaidWaitRoom = mineRoom;
        if (dropEnergy && creep.pos.roomName === mineRoom && creep.store?.[RESOURCE_ENERGY] > 0) creep.drop(RESOURCE_ENERGY);

        // 先看当前房里的追兵：路线安全检查要用全部敌人，不能只看离自己最近的那只
        // （另一只可能正站在回主房的路线格上）。
        const hostiles = creep.room && creep.room.find
            ? (creep.room.getHostileCreeps?.() ?? creep.room.find(FIND_HOSTILE_CREEPS)).filter(pro.outerHostileIsThreat) : null;
        const hunter = hostiles
            ? creep.pos.findClosestByRange(hostiles)
            : creep.pos.findClosestByRange(FIND_HOSTILE_CREEPS);
        const threats = hostiles || (hunter ? [hunter] : []);
        const {x, y, roomName} = creep.pos;
        const outside = roomName !== mineRoom;

        if (hunter && outside && creep.pos.getRangeTo(hunter) <= 3) {
            const step = PathFinder.search(creep.pos, {pos: hunter.pos, range: 8}, {flee: true, maxRooms: 1}).path[0];
            if (step && (!outside || (step.x > 0 && step.x < 49 && step.y > 0 && step.y < 49))) {
                return pro.defenseStep(creep, new RoomPosition(step.x, step.y, creep.room.name), 0);
            }
        }
        if (outside) {
            // E41S29→E42S29 实测：撤退爬待命在 (48,20)/(47,20) 一带会反复挡住按道路
            // 进场的防守爬，待命格必须离边界至少两格、同时避开交通格。
            const side = pro.outerRetreatMineSide(roomName, mineRoom);
            const edge = side ? pro.outerRetreatEdgeDistance(creep.pos, mineRoom) : -2;
            if (!side || edge < 0) {
                // 已在主房：不能原地冻结在核心道路上（2026-12-28 shard2 E58S26：
                // E55S25/E56S25 被袭时 14 只外矿搬运车停在主房核心路网上堵死全房），
                // 按矿路在主房出口内侧分散待命，不跨越边界。
                const home = creep.mainRoom ? creep.mainRoom() : null;
                const homeName = home?.name || creep.memory?.roomName;
                if (homeName && roomName === homeName) {
                    pro.outerRetreatParkInHome(creep, homeName, mineRoom, data, threats);
                    return;
                }
                // 与撤退矿房不相邻（如对角邻房）：direction 必须 +1 朝主房/回程方向撤，不能 -1 往被侵矿房挤；
                // 缓存路走不通时再朝主房 storage 直接寻路兜底，杜绝停在 x/y 边境角落不动。
                if (!targetRoom && raid?.npc && data && !creep.fatigue) {
                    if (pro.moveOuterCarrierOnRoad(creep, task, data, 1, true)) return;
                    if (home?.storage) { creep.moveTo(home.storage, { reusePath: 15 }); }
                }
                return;
            }
            if (creep.fatigue) return;
            // 用户 2026-12-27（shard2 E34S29 途经 E33S29 堵爬）：等待清理时统一在主房靠出口侧
            // 深度 1..3（西向即 X=1,2,3）的非道路空位停车等待，不要乱动，也不站上 x=0 边界格。
            const holdX = Math.max(1, Math.min(48, x));
            const holdY = Math.max(1, Math.min(48, y));
            const horizontal = side === 1 || side === 5;
            const terrain = Game.map?.getRoomTerrain?.(roomName);
            const local = creep.room;
            const byMine = local && (local._outerRetreatLanes ||= Object.create(null));
            let lanes = byMine?.[mineRoom];
            if (!lanes) {
                lanes = new Set();
                for (const source of Object.values(Memory.rooms[mineRoom]?.[pro.stationName] || {}) as any[]) {
                    if (!source?.id) continue;
                    const path = pro.getOuterRoadPath(source);
                    const segment = path && pro.outerRoadRoomIndex(path, roomName);
                    if (segment) for (const key of segment.first.keys()) lanes.add(key);
                }
                if (byMine) byMine[mineRoom] = lanes;
            }
            const parking = local && (local._outerRetreatParking ||= new Set());
            const structuresAt = (tx: any, ty: any) => local?.lookForAt?.(LOOK_STRUCTURES, tx, ty) || [];
            const onLane = (tx: any, ty: any, structures: any) => lanes.has(tx * 50 + ty)
                || structures.some((s: any) => s.structureType === STRUCTURE_ROAD);
            const safeStructures = (structures: any) => structures.every((s: any) =>
                s.structureType !== STRUCTURE_CONTAINER && pro.outerRoadStructureWalkable(s));
            if (edge >= 2 && edge <= 3 && x >= 1 && x <= 48 && y >= 1 && y <= 48
                && !local?.lookForAt?.(LOOK_CONSTRUCTION_SITES, x, y)?.length
                && !threats.some((h: any) => creep.pos.getRangeTo(h.pos) <= 4)) {
                const structures = structuresAt(x, y);
                if (!onLane(x, y, structures) && safeStructures(structures)) return OK;
            }
            const findAtDepth = (dVal: number, allowLane: boolean) => {
                for (let off = 0; off <= 48; off++) {
                    const deltas = off === 0 ? [0] : [-off, off];
                    for (const d of deltas) {
                        let tx: number;
                        let ty: number;
                        if (horizontal) {
                            tx = Math.max(1, Math.min(48, holdX + d));
                            ty = side === 1 ? dVal : 49 - dVal;
                        } else {
                            tx = side === 7 ? dVal : 49 - dVal;
                            ty = Math.max(1, Math.min(48, holdY + d));
                        }
                        if (tx < 1 || tx > 48 || ty < 1 || ty > 48) continue;
                        const key = tx * 50 + ty;
                        if (parking?.has(key) || terrain?.get(tx, ty) === TERRAIN_MASK_WALL
                            || local?.lookForAt?.(LOOK_CREEPS, tx, ty)?.length) continue;
                        const structures = structuresAt(tx, ty);
                        if (!safeStructures(structures)) continue;
                        if (local?.lookForAt?.(LOOK_CONSTRUCTION_SITES, tx, ty)?.length) continue;
                        if (threats.some((h: any) => Math.max(Math.abs(h.pos.x - tx), Math.abs(h.pos.y - ty)) <= 4)) continue;
                        if (!allowLane && onLane(tx, ty, structures)) continue;
                        return {tx, ty, key};
                    }
                }
                return null;
            };
            const near: any[] = [];
            for (const dVal of [2, 3]) {
                const c = findAtDepth(dVal, false);
                if (c) near.push(c);
            }
            near.sort((a: any, b: any) => (Math.abs(a.tx - x) + Math.abs(a.ty - y)) - (Math.abs(b.tx - x) + Math.abs(b.ty - y))
                || a.tx - b.tx || a.ty - b.ty);
            let pick: any = near[0] || null;
            if (!pick) {
                for (const dVal of [2, 3]) {
                    pick = findAtDepth(dVal, true);
                    if (pick) break;
                }
            }
            if (!pick) pick = findAtDepth(1, false) || findAtDepth(1, true);
            if (!pick) return; // 本 tick 无空位就原地不动，绝不往 x=0 边界格挤
            if (pick.tx === x && pick.ty === y) return OK;
            // An exit tile automatically crosses even while idle. Avoid stepping
            // along the rail toward a distant parking slot when the lane is busy.
            if (edge === 0 && creep.move && creep.pos.getDirectionTo) {
                for (const delta of [0, -1, 1]) {
                    const tx = horizontal ? x + delta : side === 7 ? 1 : 48;
                    const ty = horizontal ? side === 1 ? 1 : 48 : y + delta;
                    if (tx < 1 || tx > 48 || ty < 1 || ty > 48 || parking?.has(tx*50+ty)
                        || terrain?.get(tx, ty) === TERRAIN_MASK_WALL || local?.lookForAt?.(LOOK_CREEPS, tx, ty)?.length
                        || !safeStructures(structuresAt(tx, ty))) continue;
                    parking?.add(tx*50+ty);
                    return creep.move(creep.pos.getDirectionTo(new RoomPosition(tx, ty, roomName)));
                }
            }
            const result = creep.moveTo(new RoomPosition(pick.tx, pick.ty, roomName),
                {range: 0, maxRooms: 1, maxOps: 250, reusePath: 4, ignoreCreeps: false});
            if (result === OK) parking?.add(pick.key);
            return result;
        }

        // 还在矿区房内：先走缓存路回主房，路线前方有怪才换出口
        // （2026-11-30 E48S29：缓存路向南进 E48S30，横穿会扎进怪群）。
        if (!outside && hunter) {
            if (creep.pos.getRangeTo(hunter.pos) > srcConst.OUTER_KEEPER_FLEE_RANGE
                && data && !pro.outerRetreatRoadBlocked(creep, data, threats)) {
                if (pro.moveOuterCarrierOnRoad(creep, task, data, 1, true)) return;
            }
            const exits = pro.outerRetreatExitTargets(creep, hunter, creep.memory?.roomName || pro.outerHomeRoom(mineRoom));
            if (exits) {
                for (const target of exits) {
                    if (target.roomName === creep.pos.roomName && target.x === creep.pos.x && target.y === creep.pos.y) continue;
                    const code = creep.moveTo(target, {range: 0, maxRooms: 2, reusePath: 4});
                    if (typeof ERR_NO_PATH == "undefined" || code !== ERR_NO_PATH) return code;
                }
            }
        }

        // 仍在矿区房内（或看不到 hunter）：沿缓存路 +1 往主房方向撤离。
        if (pro.moveOuterCarrierOnRoad(creep, task, data, 1, true)) return;
        // 兜底：缓存路不可用时仍先离开矿区房（跨房 moveTo）。
        const home = creep.memory?.roomName || pro.outerHomeRoom(mineRoom);
        if (home && home !== creep.pos.roomName) {
            return creep.moveTo(new RoomPosition(25, 25, home));
        }
        if (hunter) {
            const step = PathFinder.search(creep.pos, {pos: hunter.pos, range: 8}, {flee: true, maxRooms: 1}).path[0];
            if (step) return pro.defenseStep(creep, new RoomPosition(step.x, step.y, creep.room.name), 0);
        }
    },
    /**
     * 外矿被 NPC Invader 袭击时，仍留在主房里的非战斗爬离开道路/核心通道待命。
     * 2026-12-28 shard2 E58S26：E55S25/E56S25 被袭期间 14 只外矿搬运车被原地
     * 冻结在核心路网上，把 storage、孵化出口与窄廊全堵死。选位规则：1..48 非墙、
     * 非建筑（只允许己方/公开 rampart，避开 road/container/工地）、避开 storage
     * 4 格核心区与 spawn 2 格孵化区、矿/控/来源格及该矿缓存路线；避开其它爬的
     * 当前位置与待命点。待命格缓存 60 tick，到位后原地待命。
     */
    outerRetreatParkInHome(creep: any, homeName: any, mineRoom: any, data?: any, threats: any[] = []) {
        const room = creep && creep.room;
        const pos = creep && creep.pos;
        if (!room || !pos || !homeName || room.name !== homeName) return false;
        const terrain = room.getTerrain ? room.getTerrain()
            : (Game.map && Game.map.getRoomTerrain ? Game.map.getRoomTerrain(homeName) : null);
        if (!terrain) return false;
        const mem = creep.memory || (creep.memory = {});
        const tick = Game.time;
        let stat: any = room._outerRetreatParkStatic;
        if (!stat || stat.tick !== tick) {
            const around: Set<number> = new Set();
            const addBox = (cx: any, cy: any, radius: any) => {
                for (let dx = -radius; dx <= radius; dx++) {
                    for (let dy = -radius; dy <= radius; dy++) {
                        const tx = cx + dx;
                        const ty = cy + dy;
                        if (tx >= 1 && tx <= 48 && ty >= 1 && ty <= 48) around.add(tx * 50 + ty);
                    }
                }
            };
            if (typeof FIND_MY_SPAWNS !== "undefined" && typeof room.find === "function") {
                for (const sp of room.find(FIND_MY_SPAWNS) || []) {
                    const p = sp && (sp.pos || sp);
                    if (p) addBox(p.x, p.y, 2);
                }
            }
            if (room.storage && room.storage.pos) addBox(room.storage.pos.x, room.storage.pos.y, 4);
            const specials: any[] = [];
            if (typeof FIND_SOURCES !== "undefined" && typeof room.find === "function") {
                specials.push(...(room.find(FIND_SOURCES) || []));
            }
            if (typeof FIND_MINERALS !== "undefined" && typeof room.find === "function") {
                specials.push(...(room.find(FIND_MINERALS) || []));
            }
            for (const o of specials) {
                const p = o && (o.pos || o);
                if (p) around.add(p.x * 50 + p.y);
            }
            if (room.controller && room.controller.pos) around.add(room.controller.pos.x * 50 + room.controller.pos.y);
            stat = room._outerRetreatParkStatic = { tick, around };
        }
        const around: Set<number> = stat.around;
        // 矿路按矿站→主房保存。各矿站可能走不同出口，同 tick 只扫描一次。
        const routes = stat.routes ||= Object.create(null);
        if (!routes[mineRoom]) {
            const lanes = new Set<number>();
            const gates = new Map<string, any>();
            for (const source of Object.values(Memory.rooms?.[mineRoom]?.[pro.stationName] || {}) as any[]) {
                if (!source?.id) continue;
                for (const p of pro.getOuterRoadPath(source) || []) {
                    if (p.roomName !== homeName) continue;
                    lanes.add(p.x * 50 + p.y);
                    if (p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49) gates.set(source.id, p);
                }
            }
            let fallback = gates.values().next().value;
            if (!fallback) {
                const dir = Game.map?.findExit?.(homeName, mineRoom);
                if ([1, 3, 5, 7].includes(dir)) fallback = pos.findClosestByRange?.(dir);
                // 暂无可用路线时，选择最近一侧，仍然禁止在核心区域待命。
                if (!fallback) fallback = [{x:0,y:pos.y}, {x:49,y:pos.y}, {x:pos.x,y:0}, {x:pos.x,y:49}]
                    .sort((a,b) => pos.getRangeTo(a.x,a.y) - pos.getRangeTo(b.x,b.y))[0];
            }
            routes[mineRoom] = { lanes, gates, fallback };
        }
        const { lanes, gates, fallback } = routes[mineRoom];
        const gate = gates.get(data?.id) || fallback;
        const westEast = gate.x === 0 || gate.x === 49;
        const line = westEast ? gate.y : gate.x;
        const edge = westEast ? gate.x : gate.y;
        const tileOk = (x: any, y: any, skip?: Set<number>) => {
            if (x < 1 || x > 48 || y < 1 || y > 48) return false;
            const key = x * 50 + y;
            const depth = Math.abs((westEast ? x : y) - edge);
            if (depth < 2 || depth > 5 || Math.abs((westEast ? y : x) - line) > 12) return false;
            if (around.has(key) || lanes.has(key)) return false;
            if (threats.some(h => Math.max(Math.abs(h.pos.x - x), Math.abs(h.pos.y - y)) <= 4)) return false;
            if (room.lookForAt?.(LOOK_POWER_CREEPS, x, y)?.length) return false;
            if (skip && skip.has(key)) return false;
            if (terrain.get(x, y) & TERRAIN_MASK_WALL) return false;
            const structures = typeof room.lookForAt === "function" ? room.lookForAt(LOOK_STRUCTURES, x, y) || [] : [];
            for (const s of structures) {
                if (!(s.structureType === STRUCTURE_RAMPART && (s.my || s.isPublic))) return false;
            }
            if (typeof LOOK_CONSTRUCTION_SITES !== "undefined" && typeof room.lookForAt === "function"
                && (room.lookForAt(LOOK_CONSTRUCTION_SITES, x, y) || []).length) return false;
            return true;
        };
        if (room._outerRetreatParkClaimsTick !== tick) {
            room._outerRetreatParkClaimsTick = tick;
            room._outerRetreatParkClaims = new Set();
        }
        const claimed: Set<number> = room._outerRetreatParkClaims;
        const parked = mem.outerRetreatPark;
        const assigned = parked?.room === homeName && parked.x === pos.x && parked.y === pos.y;
        const overflow = Math.abs((westEast ? pos.x : pos.y) - edge) > 3;
        if ((!overflow || assigned) && tileOk(pos.x, pos.y)) {
            if (overflow) parked.t = tick;
            else if (mem.outerRetreatPark) delete mem.outerRetreatPark;
            if (mem.dontPullMe) mem.dontPullMe = false; // 待命时不钉住格子，过路爬可对穿
            // 首辆车停在窄口时，后车会反复对穿。只给仍堵在非停车格上的邻车让位，
            // 直接进入相邻空位，不调用寻路，也不让两辆已停稳的车互相触发。
            if (!creep.fatigue && typeof creep.move === "function" && typeof pos.findInRange === "function") {
                const queue = pos.findInRange(FIND_MY_CREEPS, 1).filter((c: any) => {
                    const p = c.memory?.outerRetreatPark;
                    return c.name !== creep.name && c.memory?.outerRaidWaitRoom === mineRoom
                        && p?.room === homeName && tick - p.t < 60 && !tileOk(c.pos.x, c.pos.y);
                });
                if (queue.length) {
                    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
                        const x = pos.x + dx; const y = pos.y + dy; const key = x * 50 + y;
                        if ((!dx && !dy) || Math.abs((westEast ? x : y) - edge) > 3
                            || claimed.has(key) || !tileOk(x, y)
                            || queue.some((c: any) => c.memory.outerRetreatPark.x === x && c.memory.outerRetreatPark.y === y)
                            || room.lookForAt(LOOK_CREEPS, x, y).length
                            || room.lookForAt(LOOK_POWER_CREEPS, x, y).length) continue;
                        if (creep.move(pos.getDirectionTo(x, y)) === OK) claimed.add(key);
                        return true;
                    }
                }
            }
            return true;
        }
        let park = mem.outerRetreatPark;
        if (park && (park.room !== homeName || typeof park.t !== "number" || tick - park.t >= 60
            || typeof park.x !== "number" || typeof park.y !== "number"
            || claimed.has(park.x * 50 + park.y) || !tileOk(park.x, park.y))) {
            park = undefined;
        }
        if (park && typeof room.lookForAt === "function") {
            const occupied = room.lookForAt(LOOK_CREEPS, park.x, park.y) || [];
            if (occupied.some((c: any) => c && c.name !== creep.name)) park = undefined;
        }
        if (park) {
            claimed.add(park.x * 50 + park.y);
            if (!creep.fatigue && (pos.x !== park.x || pos.y !== park.y)) {
                const code = creep.moveTo(new RoomPosition(park.x, park.y, homeName), { range: 0, maxRooms: 1, reusePath: 4 });
                if (code === ERR_NO_PATH || code === ERR_INVALID_ARGS) delete mem.outerRetreatPark;
            }
            return true;
        }
        const taken = new Set<number>();
        if (typeof room.find === "function") {
            for (const other of room.find(FIND_CREEPS) || []) {
                if (!other || other.name === creep.name) continue;
                const op = other.pos;
                if (op && op.roomName === homeName) taken.add(op.x * 50 + op.y);
                const om = other.memory && other.memory.outerRetreatPark;
                if (om && om.room === homeName && typeof om.t === "number" && tick - om.t < 60
                    && typeof om.x === "number" && typeof om.y === "number") taken.add(om.x * 50 + om.y);
            }
        }
        const skip = new Set<number>();
        for (let attempt = 0; attempt < 3; attempt++) {
            let pick: any = null;
            // 出口狭窄或常规车位已满时才退到 4~5 格，仍不回主房核心。
            for (const depths of [[2, 3], [4, 5]]) {
                for (let off = 0; off <= 12 && !pick; off++) {
                    for (const delta of off ? [-off, off] : [0]) {
                        for (const depth of depths) {
                            const inward = edge === 0 ? depth : 49 - depth;
                            const x = westEast ? inward : line + delta;
                            const y = westEast ? line + delta : inward;
                            const key = x * 50 + y;
                            if (taken.has(key) || claimed.has(key) || !tileOk(x, y, skip)) continue;
                            pick = { x, y };
                            break;
                        }
                        if (pick) break;
                    }
                }
                if (pick) break;
            }
            if (!pick) break;
            const key = pick.x * 50 + pick.y;
            if (creep.fatigue) {
                park = { x: pick.x, y: pick.y, room: homeName, t: tick };
                mem.outerRetreatPark = park;
                claimed.add(key);
                return true;
            }
            const code = creep.moveTo(new RoomPosition(pick.x, pick.y, homeName),
                { range: 0, maxRooms: 1, reusePath: 4 });
            if (code === ERR_NO_PATH || code === ERR_INVALID_ARGS) {
                skip.add(key);
                continue;
            }
            park = { x: pick.x, y: pick.y, room: homeName, t: tick };
            mem.outerRetreatPark = park;
            claimed.add(key);
            return true;
        }
        if (mem.outerRetreatPark) delete mem.outerRetreatPark;
        return false;
    },
    /** 外矿房对应的主房：读放在该矿区、名字为 har_<home> 的旗。 */
    outerHomeRoom(mineRoom: any) {
        for (const name in Game.flags) {
            const flag = Game.flags[name];
            if (flag.pos.roomName === mineRoom && name.indexOf("har_") === 0) {
                const home = flag.memory?.spawnRoom || name.slice(4).split("_")[0];
                if (home) return home;
            }
        }
        return null;
    },
    /**
     * 这个路点格是不是被**别的爬**占着（典型：keeper 站在容器格上挖矿）。
     * 缓存路从矿区容器格起算，`path[0]` 常常就是容器本身；此时
     * `creep.moveTo(point, {range:0})` 返回 OK，但引擎会把「走进被占格」这一步
     * 静默取消 —— 车看起来每 tick 都在走，实际一格没动（0.78.224 的裸 move 同病）。
     */
    outerRoadPointOccupied(creep: any, point: any) {
        if (!point || point.roomName !== creep.pos.roomName) return false;
        const room = creep.room;
        if (!room || !room.lookForAt) return false;
        const there = room.lookForAt(LOOK_CREEPS, point.x, point.y) || [];
        return there.some((c: any) => c && c.name !== creep.name);
    },
    /** 沿路线跳过被别的爬占住的连续路点，返回新 index；越界或连跳 maxSteps 仍占着返回 -1。 */
    skipOccupiedRoadPoint(path: any, index: any, direction: any, creep: any, maxSteps: any) {
        for (let step = 1; step <= (maxSteps || 1); step++) {
            const skip = index + step * direction;
            if (skip < 0 || skip >= path.length) return -1;
            if (pro.outerRoadPointOccupied(creep, path[skip])) continue;
            return skip;
        }
        return -1;
    },
    /**
     * 外矿路上的「下一房」缓存：只缓存静态地图拓扑，Invader 与撤退指令每次实时检查。
     * Game 类型没有索引签名，故按 any 访问。
     */
    outerNextRoomToward(fromRoom: any, toRoom: any) {
        if (!fromRoom || !toRoom || fromRoom === toRoom) return null;
        const cache = pro._outerHops || (pro._outerHops = new Map());
        const key = fromRoom + ">" + toRoom;
        const hit = cache.get(key);
        if (hit && Game.time < hit.until) return hit.next;
        let route: any = null;
        if (Game.map && Game.map.findRoute) {
            // 裸 findRoute 在等距时选了穿高核房的路（E57S26 去 E56S25 走了 E56S26），outerTransitHold 便把
            // 整队搬运/矿爬压死在 E57S26 西侧边界。先按 routeCallback 找避开高核房与活跃 NPC 威胁房的绕行路线，
            // 例如改走 E57S25；确实无安全绕路时才回退裸路线沿用原等待策略。
            try {
                const S: any = (global as any).StrategyOuterHarvest;
                const coreAvoid = new Set<string>(S && typeof S.outerRouteAvoidRooms === "function" ? S.outerRouteAvoidRooms() : []);
                const rc = (rn: string): number => {
                    if (rn === fromRoom || rn === toRoom) return 1;
                    if (coreAvoid.has(rn)) return Infinity;
                    return pro.outerTransitThreat(rn) ? Infinity : 1;
                };
                const alt = Game.map.findRoute(fromRoom, toRoom, { routeCallback: rc });
                if (alt && alt !== ERR_NO_PATH && Array.isArray(alt) && alt.length) route = alt;
            } catch { route = null; }
            if (!route) route = Game.map.findRoute(fromRoom, toRoom);
        }
        const r0 = route && route !== ERR_NO_PATH && route.length ? route[0] : null;
        const next = r0 ? (r0.room || (typeof r0 === "string" ? r0 : null)) : null;
        if (cache.size >= 256 && !hit) cache.delete(cache.keys().next().value);
        cache.set(key, { next, until: Game.time + (next ? 50 : 1) });
        return next;
    },
    /** 战斗爬（防守/清怪）不拦：它们就是去处理敌人的。 */
    outerTransitExempt(creep: any) {
        return !!(creep && creep.getActiveBodyparts
            && (creep.getActiveBodyparts(ATTACK) > 0 || creep.getActiveBodyparts(RANGED_ATTACK) > 0));
    },
    /**
     * 途经房当前是否有 Invader 威胁（用户 2026-12-03：「外矿房间必经之路上存在
     * invader 时也不要进入该房间」）。有视野按活体武装 Invader 判，并顺手把情报
     * 落盘（outerInvaderSeen 含 expireAt，失视野后可继续拦截）；无视野按同源
     * 情报的 TTL 到期推算。
     */
    outerTransitThreat(roomName: any) {
        if (!roomName) return false;
        const room = Game.rooms && Game.rooms[roomName];
        if (room?.controller?.my) return false;
        if (room) {
            // 只观测 raid，不改变玩家/SK 的通行政策。
            const visible: any = room;
            if (visible._outerTransitTick !== Game.time) {
                visible._outerTransitUnsafe = !!pro.outerRetreatCheck(room)?.npc;
                visible._outerTransitTick = Game.time;
            }
            return visible._outerTransitUnsafe;
        }
        const state = pro.outerRetreatState(roomName);
        if (state) return state.npc || (state.threatCount || state.count || 0) > 0;
        const mem = Memory.rooms && Memory.rooms[roomName];
        const seen = mem && mem.outerInvaderSeen;
        if (seen && (seen.profile?.n || seen.n) > 0
            && (mem.outerInvaderClearedAt ?? -Infinity) < (seen.t ?? 0)) {
            if (Number.isFinite(seen.expireAt)) return Game.time < seen.expireAt;
            return Game.time - (Number.isFinite(seen.t) ? seen.t : 0)
                < srcConst.OUTER_INVADER_LIFE_FALLBACK + srcConst.OUTER_INVADER_EXPIRE_MARGIN;
        }
        return false;
    },
    /** 停在当前房内、朝危险房出口的边界外等待（不进入该房间）。 */
    outerTransitWait(creep: any, dangerRoom: any) {
        if (!pro.outerRetreatMineSide(creep.room?.name, dangerRoom)) return false;
        pro.outerRetreatMove(creep, false, dangerRoom);
        return true;
    },
    /** 已身处危险房（途经房）内：朝主房一侧的边界退出，不许继续深入（用户 2026-12-04）。 */
    outerTransitExit(creep: any, homeRoom: any) {
        if (!creep || !creep.room || !homeRoom || creep.room.name === homeRoom) return false;
        const dir = creep.room && creep.room.findExitTo ? creep.room.findExitTo(homeRoom) : ERR_NO_PATH;
        if (typeof dir !== "number" || dir < 0) return false;
        const exit = creep.pos.findClosestByRange(dir);
        if (!exit) return false;
        // 目标放主房内部深度 2（range 1 落在深度 1..3），不再停在 x=0/49 边界格上反复跨房横跳。
        const cx = Math.max(1, Math.min(48, exit.x));
        const cy = Math.max(1, Math.min(48, exit.y));
        let tx = cx;
        let ty = cy;
        if (exit.x <= 0) tx = 47;
        else if (exit.x >= 49) tx = 2;
        else if (exit.y <= 0) ty = 47;
        else if (exit.y >= 49) ty = 2;
        // findExitTo returns only the first hop. The final home can be several rooms away.
        const adjacent = Game.map?.describeExits?.(creep.room.name)?.[dir as ExitConstant] || homeRoom;
        const ret = creep.moveTo(new RoomPosition(tx, ty, adjacent),
            {range: 1, maxRooms: 2, reusePath: 2, ignoreCreeps: false});
        return typeof ERR_NO_PATH == "undefined" || ret !== ERR_NO_PATH;
    },
    /** 民用外矿爬在「不是自己矿房」的 Invader 房里：true（应立刻退出）。 */
    outerTransitInsideDanger(creep: any, targetRoomName: any) {
        if (!creep || !creep.room || !creep.pos) return false;
        const here = creep.pos.roomName;
        if (!here || here === targetRoomName) return false;   // 自己矿房由撤退政策处理
        const home = creep.memory && creep.memory.roomName;
        if (!home || home === here) return false;             // 在自己出兵房里不算途经
        return pro.outerTransitThreat(here);
    },
    /**
     * 目标路上（下一房）有 Invader 时接管移动：停在边界外等待；若已经身处途经
     * 危险房内，则朝主房边界退出（不许继续深入）。返回 true 表示已接管，
     * 调用方不要再发起跨房移动。
     */
    outerTransitHold(creep: any, toRoomName: any, path?: any[], direction = -1, cursor?: number) {
        if (!creep || !creep.room || !toRoomName || creep.room.name === toRoomName) return false;
        if (pro.outerTransitExempt(creep)) return false;
        if (pro.outerTransitInsideDanger(creep, toRoomName)) {
            pro.outerTransitExit(creep, creep.memory.roomName);
            return true;
        }
        // Check the exit the road will actually take, before the automatic
        // border crossing. Do not ask findRoute for a different, hypothetical exit.
        const part = path?.length && pro.outerRoadRoomIndex(path, creep.room.name);
        let next = part && (direction === 1 ? part.outboundHome : part.outboundMine);
        if (part?.repeated && path) {
            let i = cursor ?? -1;
            if (path[i]?.roomName !== creep.room.name || creep.pos.getRangeTo(path[i]) > 1)
                i = pro.nextRoadPathIndex(path, creep.pos).index;
            while (path[i]?.roomName === creep.room.name) i += direction;
            next = path[i]?.roomName;
        }
        if (!next) next = pro.outerNextRoomToward(creep.room.name, toRoomName);
        if (!next || (!pro.outerTransitThreat(next)
            && !pro.outerRoadAvoidsRoom(next, creep.memory?.roomName, toRoomName))) return false;
        pro.outerTransitWait(creep, next);
        return true;
    },
    /**
     * 沿缓存外矿路点一次推进一格：direction=+1 回主房、-1 去矿房。
     * 只有本 tick 用不上缓存（端点已到 / 路点被占 / 途经房危险）才返回 false，
     * 让调用方走一次原生寻路兜底，并在连续失败后触发路线重建。
     */
    moveOuterCarrierOnRoad(creep: any, task: any, data: any, direction: any, skipTransitHold = false) {
        const path = data && pro.getOuterRoadPath(data);
        if (!skipTransitHold && task?.roomName) {
            const goal = direction === -1 ? task.roomName : (creep.memory?.roomName || task.roomName);
            if (pro.outerTransitHold(creep, goal, path, direction, task.returnPathIndex)) return true;
        }
        if (!path || !path.length) return false;
        let index = task.returnPathIndex;
        let relocated = false;
        // 出发（direction=-1）永远不需要走到主房 storage 卸货端点；近处刷出的空车
        // 若把最近路点选成 storage 邻格，会先逆着回程车流挤到卸货口再折返，额外制造
        // 对向/同向堵点（E58S26 实测）。BFS 最近路点时排除终点格。
        const excludeIdx = direction === -1 ? path.length - 1 : undefined;
        if (!Number.isInteger(index) || index < 0 || index >= path.length) {
            relocated = true;
            const nearest = pro.nextRoadPathIndex(path, creep.pos, excludeIdx);
            if (nearest.dist >= 999) return false;
            index = nearest.index;
        }
        let point = path[index];
        let range = point.roomName === creep.pos.roomName
            ? Math.max(Math.abs(point.x - creep.pos.x), Math.abs(point.y - creep.pos.y)) : 999;
        if (range > 1 && !relocated) {
            const nearest = pro.nextRoadPathIndex(path, creep.pos, excludeIdx);
            if (nearest.dist >= 999) return false;
            index = nearest.index;
            // 重新定位后必须重算 range：正好落在路点上（如跨房后到达对面边界格）
            // 时要继续推进 index，否则会永远在边界两侧来回横跳。
            point = path[index];
            range = point.roomName === creep.pos.roomName
                ? Math.max(Math.abs(point.x - creep.pos.x), Math.abs(point.y - creep.pos.y)) : 999;
        }
        if (direction === -1 && path.length > 1 && index === path.length - 1 && range > 0) {
            index = path.length - 2;
            point = path[index];
            range = point.roomName === creep.pos.roomName
                ? Math.max(Math.abs(point.x - creep.pos.x), Math.abs(point.y - creep.pos.y)) : 999;
        }
        // 站在边界内侧落点（例如被 outerRoadLanding / BetterMove 让到旁边一格）时，
        // 身后入口的边界路点不能再走回去，否则一踩上边界就被引擎自动弹回上一房。
        // 仅当下一路点仍在本房时才跳过；下一路点在相邻房时当前边界点正是出口格。
        const isBorderPoint = (p: any) => !!(p && (p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49));
        let borderSkipGuard = 0;
        while (range > 0 && point.roomName === creep.pos.roomName && isBorderPoint(point)
            && borderSkipGuard++ < 4) {
            const nextIdx = index + (direction === 1 ? 1 : -1);
            if (nextIdx < 0 || nextIdx >= path.length) break;
            const nextPoint = path[nextIdx];
            // 下一路点就在相邻房：当前边界点正是该方向的出口格，必须瞄准它
            // 才能按路书列跨房；跳过它会让寻路从旁边列过界，落到无内侧出口的边界格。
            if (nextPoint.roomName !== point.roomName) break;
            index = nextIdx;
            point = path[index];
            range = point.roomName === creep.pos.roomName
                ? Math.max(Math.abs(point.x - creep.pos.x), Math.abs(point.y - creep.pos.y)) : 999;
        }
        if (range === 0) {
            // 走到路线尽头：必须交回调用方的 goTo 兜底（0.78.319）。
            // 缓存路两端工作格是故意裁掉的（留给 keeper 站桩），端点没有下一格
            // 路点就是这段路到头；2026-11-24 shard2 E33S29 实测：4 只空车 + 1 只
            // keeper 全钉在 path[0]，两只车每十几 tick 互换位置，整房静默停产。
            // return false 只表示本 tick 不走缓存路，不作废共享路线。
            const next = index + (direction === 1 ? 1 : -1);
            if (next < 0 || next >= path.length) return false;
            index = next;
        }
        task.returnPathIndex = index;
        // 路点被别的爬占住：沿路线跳过这一格（0.78.325）。
        // 车停在容器旁边（range 1）而路点就是容器格时，旧代码每 tick 往那格 moveTo：
        // 引擎静默取消 ⇒ 报 OK 但一格没走。2026-11-25 shard2 E57S29 实测 4 只满载车
        // 轮流卡在容器格，outerRoadStuck 涨到 25 才整条作废重算（每趟白烧 ~25 tick）。
        const here = path[index];
        const near = here && here.roomName === creep.pos.roomName
            ? Math.max(Math.abs(here.x - creep.pos.x), Math.abs(here.y - creep.pos.y)) : 999;
        const landing = near === 1 && pro.outerRoadLanding(creep, here);
        if (landing) {
            task.returnPathIndex = index;
            return creep.moveTo(landing, {range:0, maxRooms:1}) === OK;
        }
        if (here && near <= 1 && pro.outerRoadPointOccupied(creep, here)) {
            // 这一侧已无下一格可跳 = 路点就是端点：交回调用方的 goTo 兜底。
            const skip = pro.skipOccupiedRoadPoint(path, index, direction, creep, 1);
            if (skip < 0) return false;
            index = skip;
            task.returnPathIndex = index;
        }
        index = Math.max(0, Math.min(index, path.length - 1));
        task.returnPathIndex = index;
        point = path[index];
        // 途经房有 Invader：不进入该房间，停在边界外等待（用户 2026-12-03）；
        // 战斗爬例外 —— 它们必须进去处理敌人。
        if (point.roomName !== creep.pos.roomName && !pro.outerTransitExempt(creep)
            && pro.outerTransitThreat(point.roomName)) {
            pro.outerTransitWait(creep, point.roomName);
            return true;
        }
        const code = pro.moveToOuterRoadPoint(creep, task, point);
        if (code !== ERR_NO_PATH && code !== ERR_NO_BODYPART) {
            pro.clearOuterRoadPathFail(data);
            return true;
        }
        // 单次失败只作废本次移动，连续失败超过 OUTER_ROAD_FAIL_TOLERANCE 才丢路线。
        pro.invalidateOuterRoadPath(data);
        delete task.returnPathIndex;
        return false;
    },
    /**
     * 沿缓存路线走不通时的作废判定：缓存是同矿点所有爬共用的一份，
     * 一次瞬时挡路不该把它整份抹掉（见 OUTER_ROAD_FAIL_TOLERANCE）。
     */
    invalidateOuterRoadPath(data: any) {
        if (!data || !data.roadPathStr) return;
        if (!data.roadPathFailTick) data.roadPathFailTick = Game.time;
        if (Game.time - data.roadPathFailTick < srcConst.OUTER_ROAD_FAIL_TOLERANCE) return;
        delete data.roadPathStr;
        delete data.roadPathTick;
        delete data.roadPathFailTick;
        delete data.roadPathError;
    },
    /** 成功沿路线走了一步：清掉失败计时。 */
    clearOuterRoadPathFail(data: any) {
        if (data && data.roadPathFailTick) delete data.roadPathFailTick;
    },
    /**
     * 沿外矿缓存路走一格：同房与跨房都走 `moveTo`（绝不用裸 `creep.move(dir)` ——
     * 落点被占时引擎会静默取消移动，见 0.78.224）。偏离路线的爬用 `moveTo` 强行
     * 回到最近缓存路点（单步 move 会被墙/建筑挡住并误报成无效路径）。
     */
    moveToOuterRoadPoint(creep: any, task: any, point: any) {
        const positionKey = creep.pos.roomName + ":" + creep.pos.x + ":" + creep.pos.y;
        const targetKey = point.roomName + ":" + point.x + ":" + point.y;
        // 卡住计数只统计**连续 tick**：上一次调用不在上一 tick（车中途真挪过，或被
        // 经济 pass 跳过几 tick）就必须重置。原来隔拍调用照样累加 —— 2026-11-08
        // 实测 shard3_84131356_1 在 W26N58(13,0)/W26N59(13,49) 边境弹跳约 450 tick，
        // outerRoadStuck 涨到 197 越过 25 之后每次调用都直接 return ERR_NO_PATH，
        // 车永久退化成原生 goTo（闸门自锁）。
        if (task.outerRoadMovePos === positionKey && task.outerRoadMoveTarget === targetKey
            && task.outerRoadStuckTick === Game.time - 1) {
            task.outerRoadStuck = (task.outerRoadStuck || 0) + 1;
        } else {
            task.outerRoadStuck = 0;
        }
        task.outerRoadMovePos = positionKey;
        task.outerRoadMoveTarget = targetKey;
        task.outerRoadStuckTick = Game.time;
        // 同一路点反复无法到达（如被建筑永久占据）：返回 ERR_NO_PATH，让调用方
        // 失效缓存并重算。连续卡住时先交给移动优化器（BetterMove 能做对穿/让路/
        // 绕障），不要死磕裸 creep.move —— 一拥堵就更堵。
        // 卡 OUTER_ROAD_STUCK_FALLBACK tick 改用 moveTo，卡到 INVALIDATE 才认不可达。
        if (task.outerRoadStuck >= srcConst.OUTER_ROAD_STUCK_INVALIDATE) {
            // 判一次就够：计数器必须在这里归零，否则这只爬永远不再尝试走缓存路线，
            // 而调用方每 tick 都会 invalidate 共享路线 —— 双向下不来。
            task.outerRoadStuck = 0;
            return ERR_NO_PATH;
        }
        if (task.outerRoadStuck >= srcConst.OUTER_ROAD_STUCK_FALLBACK) {
            return creep.moveTo(point, {range: 0, reusePath: 3});
        }
        if (creep.pos.roomName === point.roomName) {
            const range = creep.pos.getRangeTo(point);
            if (range === 0) return OK;
            if (range === 1) {
                // 这里原来是「creep.move(dir) 试 8 个方向，最后一个 return OK」：裸
                // move 在目标格被别的爬占住时返回 OK 但引擎静默取消，实测 6 只外矿
                // carrier 全部「返回 true 但 pos 不变」，且做不了对穿/拉人 —— 单格宽
                // 单行道一堵就是死锁，统一交给 BetterMove 的 moveTo。
                return creep.moveTo(point, {range: 0, reusePath: 3, visualizePathStyle: {stroke: '#fffa00'}});
            }
            // 偏离路径：强行 moveTo 回到最近缓存路点，绕开墙体/建筑
            return creep.moveTo(point, {range: 0, reusePath: 5, visualizePathStyle: {stroke: '#fffa00'}});
        }
        // 跨房：边界格持续向目标房间位移。**不要用裸 move(exit)**（0.78.224：实测
        // W26N59 重启时 shard3_84131356_1 在 (13,0) 趴了 500+ tick，堵死
        // reserver/keeper 走廊）——落点格被占时裸 move 报 OK 但移动被静默取消。
        // 改 moveTo(对面路点)：BetterMove 处理落点占用；路点固定朝矿房方向，
        // 不会出现「退回造成边界来回弹跳」的旧问题。
        if (creep.pos.isBorder()) {
            return creep.moveTo(point, {reusePath: 3, visualizePathStyle: {stroke: '#fffa00'}});
        }
        return creep.moveTo(point, {range: 0, reusePath: 5, visualizePathStyle: {stroke: '#fffa00'}});
    },
    // Moving to a point two tiles ahead can leave the unit on the
    // border when the first tile is occupied. Step sideways into the room.
    outerRoadLanding(creep: any, point: any) {
        const pos = creep.pos;
        if (!point || pos.roomName !== point.roomName || !pos.isBorder?.()
            || pos.getRangeTo(point) !== 1 || !pro.outerRoadPointOccupied(creep, point)) return;
        const vertical = pos.x === 0 || pos.x === 49;
        const terrain = Game.map.getRoomTerrain(pos.roomName);
        const room = creep.room;
        const landingCache = room._outerLandingTiles && room._outerLandingTiles.tick === Game.time
            ? room._outerLandingTiles : (room._outerLandingTiles = { tick: Game.time, used: new Set() });
        const used = landingCache.used;
        for (const offset of [0,-1,1]) {
            const x = vertical ? (pos.x === 0 ? 1 : 48) : pos.x + offset;
            const y = vertical ? pos.y + offset : (pos.y === 0 ? 1 : 48);
            if (x < 1 || x > 48 || y < 1 || y > 48 || used.has(x*50+y)
                || terrain.get(x,y) & TERRAIN_MASK_WALL) continue;
            const tile = new RoomPosition(x,y,pos.roomName);
            if (pro.outerRoadPointOccupied(creep, tile) || !pro.outerRoadTileWalkable(room.lookForAt(LOOK_STRUCTURES,x,y))) continue;
            if (room.lookForAt(LOOK_POWER_CREEPS,x,y)?.length
                || room.lookForAt(LOOK_SOURCES,x,y)?.length || room.lookForAt(LOOK_MINERALS,x,y)?.length) continue;
            used.add(x*50+y);
            return tile;
        }
        return undefined;
    },
    /** 从缓存路线的第 index 格走到下一格（跨房时同理由 BetterMove 处理落点占用）。 */
    stepFromOuterRoadPoint(creep: any, roadPath: any, index: any, direction: any) {
        const next = roadPath[index + direction];
        if (!next) return ERR_NO_PATH;
        if (next.roomName === creep.pos.roomName) {
            // 同 moveToOuterRoadPoint：不用裸 move（目标格被占时它返回 OK 但移动被
            // 静默取消，且无法对穿/拉人），交给 BetterMove。
            return creep.moveTo(pro.outerRoadLanding(creep, next) || next, {range: 0, reusePath: 3});
        }
        // 跨房同理（0.78.224）：裸 move(exit) 落点格被占时被引擎静默取消，
        // moveTo(下一路点) 让 BetterMove 处理落点占用。
        return creep.moveTo(next, {reusePath: 3});
    },
    /**
     * 当前房里离 creep 最近的「落在缓存路线上」的修路工地。
     * 扫房里的小工地列表远比 PathFinder 便宜，也避免选中看不见的房间边界后的工地。
     */
    nearestOuterRoadSite(roadPath: any, pos: any) {
        const room = Game.rooms[pos.roomName];
        if (!room) return undefined;
        const routeIndex = pro.outerRoadRoomIndex(roadPath, pos.roomName)?.last;
        if (!routeIndex) return;
        let best: any;
        room.find(FIND_MY_CONSTRUCTION_SITES).forEach((site: any) => {
            if (site.structureType !== STRUCTURE_ROAD) return;
            // 容器格不需要路（用户 2026-11-29）：残留的修路工地也不接活，让旧路自然衰减。
            const index = routeIndex.get(site.pos.x * 50 + site.pos.y);
            if (index === undefined || pro.outerRoadContainerTile(room, site.pos.x, site.pos.y)) return;
            const range = pos.getRangeTo(site);
            if (!best || range < best.range || (range === best.range && index < best.index)) {
                best = {site, index, range};
            }
        });
        return best;
    },
    /**
     * 当前房里离 creep 最近的一格「在缓存路线上、血量低于 OUTER_ROAD_KEEP_HITS」的烂路。
     * outerRoadComplete 按 50% 判未完成，但普通沿路 repair 只在 25% 以下或正踩格时修，
     * 25%~50% 这一档既没有工地（sc=0）又不被 repair ⇒ roadComplete 永久 false。用这个方法定向补修。
     */
    nearestOuterRoadRepair(roadPath: any, pos: any) {
        const room = Game.rooms[pos.roomName];
        if (!room || !roadPath || !roadPath.length || !room.lookForAt) return undefined;
        // Never cache live road objects across ticks. Loaded builders share
        // the damaged subset for their route in this room for just one tick.
        const local = room as any;
        if (local._outerDamagedTick !== Game.time) {
            local._outerDamagedTick = Game.time;
            local._outerDamagedRoads = new WeakMap();
        }
        const cache = local._outerDamagedRoads;
        let targets = cache.get(roadPath);
        if (!targets) {
            targets = [];
            for (const i of pro.outerRoadRoomIndex(roadPath, pos.roomName)?.indices || []) {
                const p = roadPath[i];
                if (!p.x || p.x === 49 || !p.y || p.y === 49) continue;
                const road = room.lookForAt(LOOK_STRUCTURES, p.x, p.y)
                    .find((s: any) => s.structureType === STRUCTURE_ROAD);
                if (road && road.hits < road.hitsMax * srcConst.OUTER_ROAD_KEEP_HITS
                    && !pro.outerRoadContainerTile(room, p.x, p.y)) targets.push(road);
            }
            cache.set(roadPath, targets);
        }
        let best: any;
        for (const road of targets) {
            const range = pos.getRangeTo(road);
            if (!best || range < best.range) best = { road, range };
        }
        return best;
    },
    /**
     * 当前房里离 creep 最近的「同一出兵主房其它矿站路线上的路工地」。
     * 相邻矿站经常共用走廊（如 E55S25 的路线工地落在 E56S25/E57S25 境内），而各站 WORK 车原先只搜
     * 自己 roadPath 上的工地 ⇒ 共用段工地一直没人修。限定只接 range ≤ maxRange 的本房工地，不绕远路。
     */
    nearestOuterSharedRoadSite(homeName: any, pos: any, maxRange?: number) {
        if (!homeName || !pos || !Game.rooms || !Memory.rooms) return undefined;
        const room = Game.rooms[pos.roomName];
        if (!room || !room.find) return undefined;
        if (sharedRoadTileCache.tick < 0 || Game.time < sharedRoadTileCache.tick
            || Game.time - sharedRoadTileCache.tick >= 50) {
            const map = new Map<string, Record<string, boolean>>();
            const stKey = pro.stationName || "stationSources";
            for (const name of Object.keys(Memory.rooms)) {
                const ss = Memory.rooms[name] && Memory.rooms[name][stKey];
                if (!ss) continue;
                for (const id of Object.keys(ss)) {
                    const d = ss[id];
                    if (!d) continue;
                    const path = pro.getOuterRoadPath(d);
                    if (!path || !path.length) continue;
                    const home = d.pathOriginRoom || (path[path.length - 1] && path[path.length - 1].roomName);
                    if (!home) continue;
                    for (const p of path) {
                        if (!p || p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49) continue;
                        const key = p.roomName + "|" + home;
                        const cur = map.get(key) || (Object.create(null) as Record<string, boolean>);
                        map.set(key, cur);
                        cur[p.x + ":" + p.y] = true;
                    }
                }
            }
            sharedRoadTileCache = { tick: Game.time, map };
        }
        const tiles = sharedRoadTileCache.map.get(pos.roomName + "|" + homeName);
        if (!tiles) return undefined;
        const limit = maxRange || 25;
        let best: any;
        room.find(FIND_MY_CONSTRUCTION_SITES).forEach((site: any) => {
            if (site.structureType !== STRUCTURE_ROAD) return;
            if (!tiles[site.pos.x + ":" + site.pos.y]) return;
            if (pro.outerRoadContainerTile(room, site.pos.x, site.pos.y)) return;
            const range = pos.getRangeTo(site);
            if (range > limit) return;
            if (!best || range < best.range) best = { site, range };
        });
        return best;
    },
    /** 矿区目标（修路端点）：容器优先，否则源点。 */
    getOuterMineTarget(data: any) {
        const container: any = Game.getObjectById(data.container);
        return container ? container : new RoomPosition(data.x, data.y, data.roomName);
    },
    /**
     * 外矿道路是否完整：路径上每个可修路的位置都有一格**血量够**的 road
     * （低于 OUTER_ROAD_KEEP_HITS 视为未完成，提前派修路爬补，而不是等它烂到 0）。
     * 每 10 tick 检查一次并缓存；force 强制刷新；无视野时沿用上次判定（盲飞 ≠ 路没了）。
     */
    outerRoadComplete(data: any, force: any) {
        if (!force && data.roadCompleteTick && Game.time - data.roadCompleteTick < 10) return data.roadComplete;
        data.roadCompleteTick = Game.time;
        const path = pro.getOuterRoadPath(data);
        if (!path || !path.length) { data.roadComplete = false; return false; }
        const homeName = data.pathOriginRoom || path[path.length - 1].roomName;
        let routeTiles: any;
        for (const p of path) {
            // 房间边界格（x/y=0/49）不能放任何建筑，永远不可能有路：不跳过它们
            // complete 永远为假 —— 实测 W34N55/W35N55 六条路线每条都卡在 2~4 个
            // 边界格上（W34N55:49,19 / W33N55:0,19 这类配对），系统一直空补修路爬。
            if (p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49) continue;
            const room = Game.rooms[p.roomName];
            if (!room) {
                // 没视野 ≠ 路没了：盲飞期间沿用上一次判定，否则一失视野就持续补
                // WORK 型修路爬，掉头目标（RoomPosition）还会抛
                // `UtilsTask.task: invalid target`（实测 shard3_83436569_2 每 tick 一次）。
                return data.roadComplete === undefined ? true : data.roadComplete;
            }
            const structures = room.lookForAt(LOOK_STRUCTURES, p.x, p.y);
            // 容器格不要求路（用户 2026-11-29）：容器/工地占着的格子不按血量判定、
            // 不修，让旧路自然衰减，否则旧路掉到 50% 以下会把整条路线永远判成未完成。
            if (pro.outerRoadContainerTile(room, p.x, p.y)) continue;
            const road = structures.find(s => s.structureType === STRUCTURE_ROAD);
            // 有路也要看血量：崩到 OUTER_ROAD_KEEP_HITS 以下就算未完成，让修路爬提前补。
            if (road && road.hits >= road.hitsMax * srcConst.OUTER_ROAD_KEEP_HITS) continue;
            if (road) { data.roadComplete = false; return false; }
            // 单独的己方 rampart 可以叠路，不能算完工。
            if (pro.outerRoadSourceContainerTileSet(room).has(p.x + ":" + p.y)) continue;
            // 蓝图占位格（规划了非路建筑）按设计永远铺不了路：placeOuterRoadSites 明确
            // 跳过它，这里再算成缺口整条路线就永久未完成（实测 shard2 E51S26 (12,19)
            // 是蓝图里的第 3 个 spawn，两条 E51S27 路线因此一直 roadComplete=false）。
            if (pro.roadBlockedByBlueprint(p)) continue;
            // 主房既有路旁那条没规划的快捷格按政策永远不会有工地，别让车长期停在修路
            // 模式；路线上真有工地或上面那格烂路仍按未完成算。
            if (p.roomName === homeName && pro.outerRoadCanShareTile(structures)
                && !room.lookForAt(LOOK_CONSTRUCTION_SITES, p.x, p.y).some(s => s.structureType === STRUCTURE_ROAD)) {
                routeTiles ||= new Set(path.map((q: any) => q.roomName + ":" + q.x + ":" + q.y));
                if (pro.outerRoadSkipsHomeShortcut(room, p, routeTiles)) continue;
            }
            data.roadComplete = false;
            return false;
        }
        data.roadComplete = true;
        return true;
    },
    /**
     * 缓存路线上的修路工地数量（修路编制动态平衡的判据）。只数落在路点格上的 road
     * 工地（与 nearestOuterRoadSite 同口径）。默认任一路线房无视野时返回 -1；
     * visibleOnly 只确认眼前有活，不能用它断定盲区已完工。
     */
    outerRoadSiteCount(data: any, visibleOnly: any = false) {
        const path = pro.getOuterRoadPath(data);
        if (!path || !path.length) return -1;
        let cnt = 0;
        for (const [roomName, segment] of pro.outerRoadIndex(path)) {
            const room = Game.rooms[roomName];
            if (!room) {
                if (!visibleOnly) return -1;
                continue;
            }
            room.find(FIND_MY_CONSTRUCTION_SITES).forEach(site => {
                if (site.structureType !== STRUCTURE_ROAD) return;
                if (segment.first.has(site.pos.x * 50 + site.pos.y)) cnt++;
            });
        }
        return cnt;
    },
    /** 蓝图保护：排除冲突建筑。保护用 rampart 可叠加在道路上。 */
    roadBlockedByBlueprint(pos: any) {
        const room: any = Game.rooms[pos.roomName];
        if (!room) return false;
        if (pro.outerRoadSourceContainerTileSet(room).has(pos.x + ":" + pos.y)) return true;
        if (!room.memory || !room.memory.structMap) return false;
        if (!room._plannedBlockedSet) {
            room._plannedBlockedSet = new Set();
            for (const type in room.memory.structMap) {
                if (type === 'road' || type === 'container' || type === 'rampart') continue;
                pro.structMapPositions(room.memory.structMap[type]).forEach((p: any) => {
                    room._plannedBlockedSet.add((p.x !== undefined ? p.x : p[0]) + ":" + (p.y !== undefined ? p.y : p[1]));
                });
            }
        }
        return room._plannedBlockedSet.has(pos.x + ":" + pos.y);
    },
    /** 外矿搬运固定送到主房 Storage。 */
    outerCarryDropOff(home: any) {
        return home && home.storage;
    },
    /**
     * 外矿车回主房需要多少 tick（装货 TTL 闸用，用户 2026-11-29）。优先用实测
     * `pathTime`（keeper 走完整条路的时间，写入端已按路线长度×1.2 封顶）；缺失时
     * 退回缓存路线长度（每格约 1 tick），再退回 300。
     */
    outerCarryReturnTicks(data: any) {
        const pathTime = Number(data && data.pathTime);
        if (pathTime > 0) return pathTime;
        const path = data && pro.getOuterRoadPath(data);
        return (path && path.length) || 300;
    },
    /**
     * 搬运爬**身边**值得捡的地面掉落能量堆（只挑能量）。
     * keeper 站容器上、容器满时溢出的能量全掉在容器那一格，而 keeper 占着那格 ——
     * 引擎 pickup 判定是切比雪夫 ≤1（`Math.abs(target.x - object.x) > 1`），站旁边
     * 就能捡。范围 1 内不设数量门槛（就在身边、不用绕路，捡多少都是净赚；带 500
     * 门槛会让容器边上一点点溢出的小堆永远没人收），取最大的一堆。
     */
    outerCarryNearbyDrop(creep: any) {
        if (!creep || !creep.pos) return undefined;
        return creep.pos.findInRange(FIND_DROPPED_RESOURCES, 1, {
            filter: (e: any) => e.resourceType === RESOURCE_ENERGY && e.amount > 0
        }).maxBy((e: any) => e.amount);
    },
    // Assign by lair -> nearest energy source, never by container position.
    // Room objects expire each tick. Recompute only once, so a dead, loaded
    // or returning hauler cannot leave a persistent reservation behind.
    keeperLootAssignments(room: any) {
        if (room._keeperLoot) return room._keeperLoot;
        const jobs = room._keeperLoot = new Map();
        const lairs = pro.defenseLairs(room);
        if (!lairs.length) return jobs;
        const tombs = room.find(FIND_TOMBSTONES).filter((t: any) => t.store[RESOURCE_ENERGY] > 0);
        const drops = room.find(FIND_DROPPED_RESOURCES).filter((d: any) => d.resourceType === RESOURCE_ENERGY && d.amount > 0);
        if (!tombs.length && !drops.length) return jobs;
        const sources = room.find(FIND_SOURCES);
        const stations = Memory.rooms[room.name]?.[pro.stationName];
        if (!stations) return jobs;
        const threats = pro.defenseHostiles(room).filter(pro.outerHostileIsThreat);
        const carriers = pro.defenseAllies(room).filter((c: any) => !c.spawning
            && c.memory?.tasks?.at(-1)?.taskName === "harvestEnergyOuterCarry"
            && c.store.getFreeCapacity(RESOURCE_ENERGY) > 0 && !c.memory.keeperFleeing
            && !threats.some((h: any) => c.pos.getRangeTo(h.pos) <= srcConst.OUTER_KEEPER_FLEE_RANGE));
        const nearest = (pos: any, list: any) => {
            let best: any; let distance = Infinity;
            for (const obj of list) {
                const range = pos.getRangeTo(obj.pos);
                if (range < distance || (range === distance && obj.id < best.id)) {
                    best = obj;
                    distance = range;
                }
            }
            return best;
        };
        const assignedTiles = new Set();
        const imminent = lairs.filter((l: any) => Number.isFinite(l.ticksToSpawn));
        const unsafePickup = (pos: any, walk: number) => imminent.some((l: any) =>
            l.ticksToSpawn <= walk + 5 && pos.getRangeTo(l.pos) <= srcConst.OUTER_KEEPER_FLEE_RANGE + 1);
        const byLair = new Map<any, any>(lairs.map((l: any) => [l, nearest(l.pos, sources)]));
        // The Keeper name includes the lair id. A ground pile has no owner,
        // so use the closest lair and ignore unrelated distant road spills.
        for (const loot of [...tombs.sort((a: any, b: any) => a.ticksToDecay - b.ticksToDecay),
                             ...drops.sort((a: any, b: any) => b.amount - a.amount)]) {
            const pos = loot.pos; const tile = pos.x * 50 + pos.y;
            if (assignedTiles.has(tile)) continue;
            const origin = loot.creep?.owner?.username === "Source Keeper"
                && lairs.find((l: any) => loot.creep.name === "Keeper" + l.id);
            const lair = origin || nearest(pos, lairs);
            const source: any = byLair.get(lair);
            const station = source && stations[source.id];
            if (!station || lair.pos.getRangeTo(source.pos) > 6) continue; // mineral-only lair
            const container = station.container && Game.getObjectById(station.container);
            const atDock = container && pos.isNearTo(container.pos);
            if (!origin && !atDock && pos.getRangeTo(lair.pos) > 6) continue;
            if (threats.some((h: any) => pos.getRangeTo(h.pos) <= srcConst.OUTER_KEEPER_FLEE_RANGE)) continue;
            let best: any; let distance = Infinity;
            for (const c of carriers) {
                const task = c.memory.tasks.at(-1);
                if (jobs.has(c.name) || task.id !== source.id || task.roomName !== room.name) continue;
                const range = c.pos.getRangeTo(pos);
                const walk = Math.max(0, range - 1) + (range > 1 ? Math.ceil((c.fatigue || 0)
                    / Math.max(1, 2 * (c.getActiveBodyparts?.(MOVE) || 0))) : 0);
                if (walk && ((!atDock && (container?.store[RESOURCE_ENERGY] || 0) >= 1500)
                    || (loot.store ? loot.store[RESOURCE_ENERGY] : loot.amount) < 100)) continue;
                if (loot.ticksToDecay <= walk || unsafePickup(pos, walk) || (Number.isFinite(lair.ticksToSpawn) && lair.ticksToSpawn <= walk + 5)
                    || c.ticksToLive < pro.outerCarryReturnTicks(station) + srcConst.OUTER_CARRIER_LOAD_RETURN_MARGIN + walk) continue;
                if (walk < distance || (walk === distance && c.name < best.name)) {
                    best = c;
                    distance = walk;
                }
            }
            if (best) {
                jobs.set(best.name, loot);
                assignedTiles.add(tile);
            }
        }
        return jobs;
    },
    outerCarryKeeperLoot(creep: any) {
        const loot = pro.keeperLootAssignments(creep.room).get(creep.name);
        if (!loot) return false;
        if (creep.pos.isNearTo(loot.pos)) {
            return (loot.store ? creep.withdraw(loot, RESOURCE_ENERGY) : creep.pickup(loot)) === OK;
        }
        return creep.moveTo(loot.pos, {range:1, maxRooms:1, reusePath:4}) === OK;
    },
    /**
     * 干涸矿点上「空手等货」的待命格：离容器 2~4 格、**不在矿区路线上**、没人占。
     *
     * 卸货口只有容器相邻格，而 keeper 必须站**容器那一格**才能把溢出的能量吃进容器；
     * 空车堵在卸货口和进门那条单格路上 keeper 就上不了容器 —— 2026-10-31 W26N59
     * (29,4) 实测：两只空车在 (28,6)/(27,7) 每 tick 互相对穿，keeper 被钉在
     * (27,8) 561 tick，矿点整条链停摆。所以等货必须退到路线外 2~4 格去。
     *
     * `roadSet` / `isFree` 由调用方给，本函数只做几何挑选 —— 便于单测，也避免
     * 每格调一次 walkable（这笔开销只该在重算待命格时付一次）。
     */
    outerCarryHoldTile(creepPos: any, containerPos: any, roadSet: any, isFree: any) {
        if (!creepPos || !containerPos) return undefined;
        let best: any; let bestScore = Infinity;
        for (let dx = -4; dx <= 4; dx++) {
            for (let dy = -4; dy <= 4; dy++) {
                const d = Math.max(Math.abs(dx), Math.abs(dy));
                // 1 格内是卸货口，5 格外太远（回来装货要多走一段）
                if (d < 2 || d > 4) continue;
                const x = containerPos.x + dx; const y = containerPos.y + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                if (roadSet && roadSet[x + "," + y]) continue;
                if (isFree && !isFree(x, y)) continue;
                // 优先离自己近（少走路），其次偏向 3 格（既不挡门也不至于太远）
                const score = creepPos.getRangeTo(x, y) + Math.abs(d - 3) * 2;
                if (score < bestScore) {
                    bestScore = score;
                    best = {x, y, roomName: containerPos.roomName};
                }
            }
        }
        return best;
    },
    /**
     * 干涸卸货口上的空车要不要退到路线外待命 —— **纯判据**（只读库存，不移动）。
     * 0.78.163 就栽在闸门上加了永远到不了/回不来的时长条件，所以判据必须能单测，
     * 且只依赖库存：容器有货就去装，身上有货就不许退开。也不要加「keeper 是否
     * 还活着」这类派生条件 —— keeper 刚死正是卸货口干涸的原因。
     */
    outerCarryShouldHold(creep: any, container: any) {
        if (!creep || !creep.store || !container || !container.store) return false;
        if (container.store[RESOURCE_ENERGY] > 0) return false;   // 卸货口有货：去装
        if (creep.store[RESOURCE_ENERGY] > 0) return false;       // 带半车货的不许退开
        return true;
    },
    /**
     * 两只及以上外矿搬运爬同时盯住同一个 container、且容器能量不够喂饱前面的车时，
     * 返回 true 表示当前爬应当退到路线外待命格让路，杜绝来回换位与堵路。
     *
     * 排序严格单调（防抖、不可能互换）：
     *   1. 已贴身（range <= 1）的优先（正在装货的不赶走）；
     *   2. 身上已有能量多的优先（半车先装满走人，尽快腾位置）；
     *   3. 名字字典序小的优先（稳定全序，绝不来回翻）。
     *
     * 容器能量 > 前序所有车辆剩余容量总和时返回 false，两边正常并行装货、不损失吞吐。
     */
    outerCarryYieldToLoader(creep: any, container: any, task: any) {
        if (!creep || !creep.pos || !creep.room || !creep.store || !container || !container.pos || !container.store) return false;
        if (!task || !task.id || !task.roomName) return false;
        if (typeof FIND_MY_CREEPS === "undefined" || typeof creep.room.find !== "function") return false;
        const containerEnergy = container.store[RESOURCE_ENERGY] || 0;
        const allies = pro.defenseAllies(creep.room) || [];
        const peers: any[] = [];
        for (const c of allies) {
            if (!c || c.spawning || !c.pos || !c.store || !c.memory) continue;
            const t = typeof c.lastTask === "function" ? c.lastTask()
                : (Array.isArray(c.memory.tasks) ? c.memory.tasks[c.memory.tasks.length - 1] : null);
            if (!t || t.taskName !== "harvestEnergyOuterCarry") continue;
            if (t.id !== task.id || t.roomName !== task.roomName) continue;
            if (c.pos.getRangeTo(container.pos) > 6) continue;
            const free = typeof c.store.getFreeCapacity === "function"
                ? (c.store.getFreeCapacity(RESOURCE_ENERGY) || 0) : 0;
            if (free <= 0) continue;
            peers.push({
                creep: c,
                near: c.pos.getRangeTo(container.pos) <= 1 ? 0 : 1,
                used: c.store[RESOURCE_ENERGY] || 0,
                free,
                name: c.name || "",
            });
        }
        if (peers.length < 2) return false;
        peers.sort((a: any, b: any) => {
            if (a.near !== b.near) return a.near - b.near;
            if (a.used !== b.used) return b.used - a.used;
            return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
        });
        let reserved = 0;
        for (let i = 0; i < peers.length; i++) {
            if (peers[i].creep === creep) {
                return i > 0 && containerEnergy <= reserved;
            }
            reserved += peers[i].free;
        }
        return false;
    },
    /**
     * 把「等货的空车」挪到 `outerCarryHoldTile` 选出的待命格；已经在待命格就不动。
     * 待命格缓存在 `creep.memory.holdPos`（60 tick 有效）：选格要扫一片区域，
     * 不该每 tick 重算，60 tick 刷新又能跟上「别人先占了这格」的变化。
     * 返回 false 表示连一格都挑不出来（整片被堵），调用方按原逻辑处理。
     */
    outerCarryHoldOffRoad(creep: any, data: any, container: any) {
        if (!creep || !creep.pos || !creep.room || !container) return false;
        const here = creep.pos;
        const mem = creep.memory.holdPos;
        // A tile reserved by an approaching carrier is still physically empty.
        // Claim cached and new destinations alike, including during handoffs.
        const holdCache = creep.room._outerHoldClaims && creep.room._outerHoldClaims.tick === Game.time
            ? creep.room._outerHoldClaims : (creep.room._outerHoldClaims = { tick: Game.time, claims: new Map() });
        const holds = holdCache.claims;
        const key = mem && mem.x * 50 + mem.y;
        if (mem && mem.room === here.roomName && Game.time - mem.t < 60
            && Math.max(Math.abs(container.pos.x - mem.x), Math.abs(container.pos.y - mem.y)) <= 4
            && (!holds.has(key) || holds.get(key) === creep.name)) {
            holds.set(key, creep.name);
            if (mem.x === here.x && mem.y === here.y) return true;   // 已经站好了：不再寻路
            creep.moveTo(new RoomPosition(mem.x, mem.y, mem.room), {reusePath: 20});
            return true;
        }
        // 路线格：keeper 与进出的车都走这一条，待命位必须让开
        const roadSet: any = {};
        const path = data && pro.getOuterRoadPath(data);
        if (path) {
            for (const q of path) {
                if (q.roomName === container.pos.roomName) roadSet[q.x + "," + q.y] = true;
            }
        }
        // 占用格：一次区域扫描建集合（别对每个候选格各调一次 lookFor）
        const taken: any = {};
        const top = Math.max(0, container.pos.y - 4); const left = Math.max(0, container.pos.x - 4);
        const bottom = Math.min(49, container.pos.y + 4); const right = Math.min(49, container.pos.x + 4);
        creep.room.lookForAtArea(LOOK_CREEPS, top, left, bottom, right, true).forEach((o: any) => {
            if (o.creep && o.creep.name === creep.name) return;      // 自己脚下算空的
            taken[o.x + "," + o.y] = true;
        });
        creep.room.lookForAtArea(LOOK_STRUCTURES, top, left, bottom, right, true).forEach((o: any) => {
            const st = o.structure && o.structure.structureType;
            if (st && OBSTACLE_OBJECT_TYPES.indexOf(st) >= 0) taken[o.x + "," + o.y + "#wall"] = true;
        });
        const terrain = creep.room.getTerrain();
        for (const other of pro.defenseAllies(creep.room)) {
            const p = other.memory?.holdPos;
            if (other !== creep && p?.room === here.roomName && Game.time - p.t < 60)
                taken[p.x + "," + p.y] = true;
        }
        const tile = pro.outerCarryHoldTile(here, container.pos, roadSet, (x: any, y: any) =>
            !holds.has(x * 50 + y) && terrain.get(x, y) !== TERRAIN_MASK_WALL && !taken[x + "," + y] && !taken[x + "," + y + "#wall"]);
        if (!tile) return false;
        holds.set(tile.x * 50 + tile.y, creep.name);
        creep.memory.holdPos = {x: tile.x, y: tile.y, room: tile.roomName, t: Game.time};
        if (here.x === tile.x && here.y === tile.y) return true;
        creep.moveTo(new RoomPosition(tile.x, tile.y, tile.roomName), {reusePath: 20});
        return true;
    },
    /**
     * 防守爬的出生任务。`ops` 会把**岗位**一起写进任务（`defenseGroup` /
     * `defenseLairIds`），即「这只爬负责哪几个窝」出生时就下达，而不是等运行时
     * `outerDefensePosts` 现场猜；任务里的矿点也换成离它那组窝最近的那个
     * （见 defenseGroupStation）。
     */
    generatorOuterHarDefenseTask(data: any, ops: any) {
        return [
            UtilsTask.taskOutView(data.id, data.roomName, data.x, data.y, "outerDefense", "registerStationSourcesDefenseOutRoom", ops)
        ]
    },
    /**
     * 返回 1~2 个「从本房容器往主房搬能量」的任务。
     * level 8 房默认门槛 1600，但调用方显式传了更低门槛（如 hive 满时抽容器传
     * 300）时以显式参数为准 —— 否则容器 900~1000 能量在 level 8 房永远不搬、
     * 积压溢出。
     */
    generatorCarryEnergyTask(roomName: any, minEnergy: any = 1200) {
        const rm = Memory.rooms[roomName.name || roomName];
        const room: any = Game.rooms[roomName.name || roomName]
        room.used = room.used || {}
        const tasks: any[] = [];
        if (rm) {
            if (room.level === 8 && arguments.length < 2) minEnergy = 1600;
            let maxContainerEnergyCnt = 0;
            for (const resm of _.values(rm[pro.stationName])) {
                const container: any = Game.getObjectById(resm.container);
                if (container && container.store[RESOURCE_ENERGY] > maxContainerEnergyCnt)
                    maxContainerEnergyCnt = container.store[RESOURCE_ENERGY]
                if (container && container.store[RESOURCE_ENERGY] > minEnergy && !room.used[container.id]) {
                    tasks.push([UtilsTask.task(container, "carryRes", "registerStationSourcesCarryInRoom", {
                        resType: RESOURCE_ENERGY,
                        // 高级房保留「满装才发车」：容器里刚好一车能量时留给 keeper 当缓冲。
                        // 低级房没有 storage，满装要求会让 carrier 永远等不到（2000 上限的
                        // 容器被 keeper 缓慢填充），hive 因此长期缺能 —— 允许部分装载。
                        requireFullLoad: !!room.storage,
                    })])
                }
            }
        }
        return tasks;
    },
    /** 容器有能量进账且中心 link 有存量时，把 link 能量搬进 storage（无 storage 则直接搬走）。 */
    generatorCarryEnergyFromLinkTask(roomName: any, _minEnergy: any = 1200) {
        const rm = Memory.rooms[roomName.name || roomName];
        const room: any = Game.rooms[roomName.name || roomName]
        const tasks: any[] = [];
        if (rm) {
            let needCarry: any = 0;
            for (const resm of _.values(rm[pro.stationName])) {
                const container: any = Game.getObjectById(resm.container);
                const link: any = Game.getObjectById(resm.link);
                const link2: any = Game.getObjectById(resm.link2);

                if (!needCarry) {
                    needCarry = (container ? (container.store[RESOURCE_ENERGY] || 0) : 0) > ((link && link2 && (link.store.isFull() && link2.store.isFull())) ? 0 : 800)
                }
            }
            const centerLink: any = rm[StationCarry.stationName] && Game.getObjectById(rm[StationCarry.stationName][STRUCTURE_LINK]);
            if (needCarry && centerLink && !centerLink.store.isEmpty() && !room.used[centerLink.id]) {
                if (room.storage) tasks.push([
                    UtilsTask.task(room.storage, "fillRes", "registerStationSourcesCarryInRoom", {resType: RESOURCE_ENERGY}),
                    UtilsTask.task(centerLink, "carryRes", "registerStationSourcesCarryInRoom", {resType: RESOURCE_ENERGY}),
                ])
                else tasks.push([
                    UtilsTask.task(centerLink, "carryRes", "registerStationSourcesCarryInRoom", {resType: RESOURCE_ENERGY})
                ])
            }
        }
        return tasks;
    },
    /** 可释放的矿点采集任务（退役 keeper 前把矿点交回任务队列）。 */
    generatorReleaseAbleHarTask(data: any) {
        return [
            UtilsTask.taskOutView(data.id, data.roomName, data.x, data.y, "harvestEnergy")
        ]
    },
};
