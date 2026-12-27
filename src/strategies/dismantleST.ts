/**
 * 掠夺向定点拆 spawn/tower + 开 rampart 仓 + 强化搬运专用旗帜（global.StrategyDismantleST）。
 *
 * 旗名 `dismantleST_<目标房>`，物理插在目标房内。核心目的：掠夺资源，同时保留
 * lab/storage/terminal 建筑本体（绝不向 lab/storage/terminal 对象发攻击意图）。
 * 官方文档明确：`withdraw` 敌对建筑要求顶上没有敌方 rampart，因此压在 loot 建筑上的
 * rampart 也必须先打掉；只向 `rampart` 对象发射单体 `rangedAttack`，伤害全由 rampart
 * 承担，压在下方的 lab/storage/terminal 本体不受伤害。
 *
 * 流程：
 *  1. 攻坚/开仓阶段：按 maxUnits（默认 **1** —— 一面旗一次只在目标附近最近出兵房派 1 只）
 *     补 `6 TOUGH + 22 RANGED_ATTACK + 10 MOVE + 12 HEAL` 一体机（TeamRaL1.raBody1 同体型；
 *     强化按出兵房实际库存逐部位取买得起的最高档 XGHO2/XKHO2/XZHO2/XLHO2 → T2 → T1，
 *     全 T3 时单体点射 880 伤/tick、自奶 576/tick、10 个 XZHO2 MOVE 平原满速）。
 *     当前这只死了/寿命到了且任务未完才补下一只，绝不往远处房逃散（maxSpawnDist 默认 8）。
 *     目标顺序（只用单体 rangedAttack，绝不 rangedMassAttack、绝不 dismantle）：
 *      ① 敌方 tower（罩 ram 先打 ram）→ ② 敌方 spawn（罩 ram 先打 ram）；
 *      ③ 压在非己方 storage/terminal/lab/factory 上的敌方 rampart（只打 rampart 本体，不打下方建筑）；
 *      ④ 进不去/卡死时拆挡路的 wall/rampart（不拆墙打不开路时主动开路）。
 *     当 ①② 清零且 ③ 清零（loot 建筑顶面无 rampart 可 withdraw）时旗置 cleared，一体机回家回收。
 *  2. haul 阶段：按 maxHaulers（默认 3）补强化搬运爬 `40 CARRY + 10 MOVE`
 *     （XKH2O 4 倍容量 = 8000；XZHO2 10 MOVE 每 tick 消 80 疲劳抵消 40 CARRY 平原疲劳，满载平原满速）。
 *     只 withdraw/pickup 搬资源，回主房存 storage/terminal，循环到搬空后回家回收。
 *  3. 跨房逐相邻房跳格，routeCallback 只放行 controller 无人认领（含 0 级留结构）或己方房
 *     或终点目标房；他人认领房一律 Infinity 不穿行。未知归属沿途房由自家 observer 优先核实。
 *  4. 旗在场期间把目标房从 BetterMove avoidRooms 与 Memory.betterMoveAvoidRooms 中移除；
 *     搬空且所有己方出勤爬回收完毕后写 Memory.dismantleSTReports[目标房] 并自动删旗
 *     （flag.memory.autoRemove === false 可保留空旗）。
 *
 * 串行与安全路线规则：全局同一时间只激活一面旗（Memory.dismantleSTActive），做完一个房间
 * 自动删旗再切下一个；未经安全路线核实的旗给 100 tick observer 观测窗口后标 noSafeRoute 跳过
 * （写入 Memory.dismantleSTSkipped，若之后路线恢复可达会自动解除跳过）。
 *
 * flag.memory 可选配置：
 *  spawnRoom（严格单房出兵）/ spawnRooms（严格白名单出兵房）；maxSpawnDist（默认 8 直线房距）；
 *  maxUnits（默认 1，0 = 暂停补一体机）；maxHaulers（默认 3，0 = 暂停搬运）；
 *  onlyDismantle（只清场不搬）；autoRemove（默认 true）。
 */

const FLAG_PREFIX = "dismantleST";
const ROLE_DISMANTLE = "dismantleST";
const ROLE_HAUL = "dismantleSTHaul";
const LOOT_STORE_TYPES = new Set([STRUCTURE_STORAGE, STRUCTURE_TERMINAL, STRUCTURE_LAB, STRUCTURE_FACTORY]);
const PROTECTED_TYPES = new Set([STRUCTURE_STORAGE, STRUCTURE_TERMINAL, STRUCTURE_LAB]);
const TARGET_STRUCT_TYPES = new Set([STRUCTURE_TOWER, STRUCTURE_SPAWN]);
const BLOCKER_STRUCT_TYPES = new Set([STRUCTURE_RAMPART, STRUCTURE_WALL]);
const SHOOTABLE_TYPES = new Set([STRUCTURE_TOWER, STRUCTURE_SPAWN, STRUCTURE_RAMPART, STRUCTURE_WALL]);
const OWNERS_KEY = "dismantleSTOwners";
const terrainOnlyMatrices: { [roomName: string]: { tick: number; matrix: any } } = {};

function terrainOnlyCostMatrix(roomName: string): any {
    const cached = terrainOnlyMatrices[roomName];
    if (cached && cached.tick === Game.time) return cached.matrix;
    const m = new PathFinder.CostMatrix();
    const terrain = Game.map.getRoomTerrain(roomName);
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            if (terrain.get(x, y) & TERRAIN_MASK_WALL) m.set(x, y, 255);
        }
    }
    terrainOnlyMatrices[roomName] = { tick: Game.time, matrix: m };
    return m;
}

function resTypesOf(store: any): string[] {
    if (!store) return [];
    if (typeof store.getResTypeList === "function") return store.getResTypeList();
    return Object.keys(store);
}

function storeHasAny(store: any): boolean {
    for (const r of resTypesOf(store)) if ((store[r] || 0) > 0) return true;
    return false;
}

function priorityOf(res: string): number {
    const map: any = (global as any).RES_PRIORITY_MAP || {};
    return map[res] || 0;
}

function rangeTo(a: any, b: any): number {
    const pa = a.pos || a;
    const pb = b.pos || b;
    if (typeof pa.getRangeTo === "function") return pa.getRangeTo(pb);
    return Math.max(Math.abs(pa.x - pb.x), Math.abs(pa.y - pb.y));
}

function roomControllerOwner(room: any): string | null {
    const owner = room && room.controller && room.controller.owner;
    if (!owner) return null;
    return owner.username || String(owner);
}

function structsAt(pos: any, room?: any): any[] {
    if (pos && typeof pos.lookFor === "function") return pos.lookFor(LOOK_STRUCTURES) || [];
    if (room && typeof room.lookForAt === "function") return room.lookForAt(LOOK_STRUCTURES, pos.x, pos.y) || [];
    return [];
}

function hasRampartOnTile(pos: any, room?: any): boolean {
    return structsAt(pos, room).some((s: any) => s && s.structureType === STRUCTURE_RAMPART);
}

const pro: any = {
    ROLE_DISMANTLE,
    ROLE_HAUL,

    /** 一体机 = RA + HEAL（沿用 TeamRaL1.raBody1：TOUGH 在前先抗伤，共 50 部件全 X 强化）。 */
    getDismantlerBody(): any[] {
        return ManagerCreeps.calcBodyPart([[TOUGH, 6], [RANGED_ATTACK, 22], [MOVE, 9], [HEAL, 12], [MOVE, 1]]);
    },

    getDismantlerBoost(): { [res: string]: number } {
        const br: any = (global as any).BOOST_RES || {};
        return {
            [(br.damage && br.damage[2]) || "XGHO2"]: 6 * 30,
            [(br.rangedAttack && br.rangedAttack[2]) || "XKHO2"]: 22 * 30,
            [(br.fatigue && br.fatigue[2]) || "XZHO2"]: 10 * 30,
            [(br.heal && br.heal[2]) || "XLHO2"]: 12 * 30,
        };
    },

    /** 40C + 10M：XKH2O 4 倍容量 8000，10 个 XZHO2 MOVE 抵消 40 CARRY 平原疲劳。 */
    getHaulerBody(): any[] {
        return ManagerCreeps.calcBodyPart([[CARRY, 40], [MOVE, 10]]);
    },

    getHaulerBoost(): { [res: string]: number } {
        const br: any = (global as any).BOOST_RES || {};
        return {
            [(br.capacity && br.capacity[2]) || "XKH2O"]: 40 * 30,
            [(br.fatigue && br.fatigue[2]) || "XZHO2"]: 10 * 30,
        };
    },

    isProtectedStructure(s: any): boolean {
        return !!s && (PROTECTED_TYPES.has(s.structureType) || s.structureType === STRUCTURE_CONTROLLER);
    },

    /** 主目标本体点射门：非己方 spawn/tower 且同格无 rampart（有 rampart 时先打 rampart 对象）。 */
    canShootTarget(s: any, structsOnTile: any[]): boolean {
        if (!s || s.my || !(s.hits > 0) || !TARGET_STRUCT_TYPES.has(s.structureType)) return false;
        return !(structsOnTile || []).some((r: any) => r && r.structureType === STRUCTURE_RAMPART);
    },

    /**
     * rampart/wall 对象点射门：只限 rampart/constructedWall 本身，非己方且有血量。
     * 射击 rampart 对象不伤下方建筑，所以允许拆压在 loot 建筑上的 rampart。
     */
    canShootBlocker(s: any): boolean {
        return !!s && !s.my && s.hits > 0 && BLOCKER_STRUCT_TYPES.has(s.structureType);
    },

    /** 开火最终硬闸：仅允许 tower/spawn（无 rampart 罩）或 rampart/wall 对象，lab/storage/terminal 永不过闸。 */
    canFireAt(s: any, structsOnTile: any[]): boolean {
        if (!s || pro.isProtectedStructure(s) || !SHOOTABLE_TYPES.has(s.structureType)) return false;
        if (s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL) return pro.canShootBlocker(s);
        return pro.canShootTarget(s, structsOnTile);
    },

    /**
     * 选攻坚/开仓目标，返回 { structure: 点射对象, kind: ... }：
     *  ① 敌方 tower（罩 ram 则 structure 为 ram）→ ② 敌方 spawn（同理）→
     *  ③ 压在非己方 storage/terminal/lab/factory 上的敌方 rampart（structure 只取 rampart 对象）。
     * 全部清空返回 undefined。绝不返回 lab/storage/terminal 建筑对象本身。
     */
    selectDismantleGoal(fromPos: any, structures: any[], tileStructs: (pos: any) => any[]): any {
        const mainCands: any[] = [];
        const coverRamps: any[] = [];
        for (const s of structures || []) {
            if (!s || s.my || !(s.hits > 0)) continue;
            if (TARGET_STRUCT_TYPES.has(s.structureType)) {
                const onTile = tileStructs(s.pos) || [];
                const ramp = onTile.find((r: any) => r && pro.canShootBlocker(r) && r.structureType === STRUCTURE_RAMPART);
                mainCands.push({ structure: ramp || s, kind: ramp ? "targetRampart" : "main", underlying: s });
            } else if (LOOT_STORE_TYPES.has(s.structureType)) {
                const onTile = tileStructs(s.pos) || [];
                const ramp = onTile.find((r: any) => r && r.structureType === STRUCTURE_RAMPART && pro.canShootBlocker(r));
                if (ramp) coverRamps.push({ structure: ramp, kind: "lootCoverRampart", underlying: s });
            }
        }
        const weight = (c: any): number => {
            if (c.underlying && c.underlying.structureType === STRUCTURE_TOWER) return 0;
            if (c.underlying && c.underlying.structureType === STRUCTURE_SPAWN) return 1;
            const st = c.underlying && c.underlying.structureType;
            if (st === STRUCTURE_STORAGE) return 2;
            if (st === STRUCTURE_TERMINAL) return 3;
            return 4;
        };
        const pool = mainCands.length ? mainCands : coverRamps;
        if (!pool.length) return undefined;
        pool.sort((a: any, b: any) => weight(a) - weight(b)
            || rangeTo(fromPos, a.structure.pos) - rangeTo(fromPos, b.structure.pos)
            || a.structure.hits - b.structure.hits);
        return pool[0];
    },

    /** 从「只看地形」的寻路结果里找第一格挡路的 rampart/wall 对象（均不伤旁边/下方建筑）。 */
    selectPathBlocker(path: any[], tileStructs: (pos: any) => any[], maxLookahead = 40): any {
        const limit = Math.min(path ? path.length : 0, maxLookahead);
        for (let i = 0; i < limit; i++) {
            const p = path[i];
            if (!p || p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49) continue;
            const onTile = tileStructs(p) || [];
            const blocker = onTile.find((s: any) => s && pro.canShootBlocker(s));
            if (blocker) return { structure: blocker, pos: p };
        }
        return undefined;
    },

    /** 搬货候选：只从非己方 storage/terminal/lab/factory、ruin 里 withdraw（跳过顶面有 rampart 的）和捡掉落。 */
    selectLootTarget(fromPos: any, stores: any[], ruins: any[], drops: any[]): any {
        const candidates: any[] = [];
        const pushStore = (obj: any, isRuin: boolean): void => {
            if (!obj || (!isRuin && obj.my) || !obj.store || !storeHasAny(obj.store)) return;
            if (hasRampartOnTile(obj.pos)) return;
            let bestRes: string | undefined;
            for (const r of resTypesOf(obj.store)) {
                if ((obj.store[r] || 0) <= 0) continue;
                if (!bestRes || priorityOf(r) > priorityOf(bestRes)
                    || (priorityOf(r) === priorityOf(bestRes) && obj.store[r] > obj.store[bestRes])) bestRes = r;
            }
            if (!bestRes) return;
            candidates.push({
                kind: "store", obj, resType: bestRes, prio: priorityOf(bestRes),
                amount: obj.store[bestRes], dist: rangeTo(fromPos, obj.pos),
            });
        };
        for (const s of stores || []) pushStore(s, false);
        for (const r of ruins || []) pushStore(r, true);
        for (const d of drops || []) {
            if (!d || !(d.amount > 20)) continue;
            const res = d.resourceType || RESOURCE_ENERGY;
            candidates.push({
                kind: "drop", obj: d, resType: res, prio: priorityOf(res),
                amount: d.amount, dist: rangeTo(fromPos, d.pos),
            });
        }
        if (!candidates.length) return undefined;
        candidates.sort((a: any, b: any) => b.prio - a.prio || a.dist - b.dist || b.amount - a.amount);
        return candidates[0];
    },

    // ── 跨房安全路线（不穿行他人认领房） ──

    transitAllowed(roomName: string, fromRoom: string, toRoom: string, owners: any): boolean {
        if (roomName === fromRoom || roomName === toRoom) return true;
        const st = Game.map.getRoomStatus ? Game.map.getRoomStatus(roomName) : undefined;
        if (st && st.status && st.status !== "normal") return false;
        const vis = Game.rooms && Game.rooms[roomName];
        if (vis) {
            if (vis.my || !vis.controller) return true;
            return !roomControllerOwner(vis);
        }
        const entry = owners && owners[roomName];
        if (!entry) return false;
        return !entry.o || entry.o === WHO_AM_I;
    },

    clearRouteCache(): void {
        pro._routeCache = {};
    },

    findSafeRoute(fromRoom: string, toRoom: string): any[] | undefined {
        if (typeof Game.map.findRoute !== "function") return undefined;
        const key = fromRoom + ">" + toRoom;
        const cache = pro._routeCache || (pro._routeCache = {});
        const hit = cache[key];
        if (hit && Game.time - hit.t < 5) return hit.route;
        const owners = (Memory as any)[OWNERS_KEY] || {};
        const ret = Game.map.findRoute(fromRoom, toRoom, {
            routeCallback: (r: string) => pro.transitAllowed(r, fromRoom, toRoom, owners) ? 1 : Infinity,
        });
        const route = Array.isArray(ret) ? ret : undefined;
        cache[key] = { t: Game.time, route };
        return route;
    },

    safeMove(creep: any, destPos: any, opts?: any): any {
        const moveOpts = Object.assign({ range: 1, reusePath: 10 }, opts || {});
        const curRoom = creep.pos.roomName;
        const dstRoom = destPos.roomName || (destPos.pos && destPos.pos.roomName);
        if (curRoom === dstRoom || typeof Game.map.findRoute !== "function") {
            return creep.moveTo(destPos, moveOpts);
        }
        const route = pro.findSafeRoute(curRoom, dstRoom);
        if (!route) return ERR_NO_PATH;
        if (!route.length) return creep.moveTo(destPos, moveOpts);
        const nextRoom = route[0].room || route[0].roomName;
        if (!nextRoom) return creep.moveTo(destPos, moveOpts);
        const owners = (Memory as any)[OWNERS_KEY] || {};
        if (!pro.transitAllowed(nextRoom, curRoom, dstRoom, owners)) return ERR_NO_PATH;
        if (nextRoom === curRoom) return creep.moveTo(destPos, moveOpts);
        if (nextRoom === dstRoom) {
            return creep.moveTo(destPos, Object.assign({}, moveOpts, { maxRooms: 2 }));
        }
        const wp = new RoomPosition(25, 25, nextRoom);
        return creep.moveTo(wp, Object.assign({}, moveOpts, { range: 23, maxRooms: 2 }));
    },

    unbanTargetRoom(targetRoom: string): void {
        const avoid = global.BetterMove && BetterMove.getAvoidRoomsMap ? BetterMove.getAvoidRoomsMap() : undefined;
        if (avoid && avoid[targetRoom] && global.BetterMove && BetterMove.deleteAvoidRooms) {
            BetterMove.deleteAvoidRooms(targetRoom);
        }
        if (Array.isArray((Memory as any).betterMoveAvoidRooms) && (Memory as any).betterMoveAvoidRooms.includes(targetRoom)) {
            (Memory as any).betterMoveAvoidRooms = (Memory as any).betterMoveAvoidRooms.filter((r: string) => r !== targetRoom);
        }
    },

    // ── 情报采集与归属缓存 ──

    collectRoomSnapshot(room: any): any {
        const structs = typeof room.getStructures === "function" ? room.getStructures() : room.find(FIND_STRUCTURES);
        let targetCount = 0;
        let lootCoverCount = 0;
        let lootLeft = false;
        for (const s of structs || []) {
            if (!s || s.my || !(s.hits > 0)) continue;
            if (TARGET_STRUCT_TYPES.has(s.structureType)) targetCount++;
            if (LOOT_STORE_TYPES.has(s.structureType) && storeHasAny(s.store)) {
                if (hasRampartOnTile(s.pos, room)) lootCoverCount++;
                else lootLeft = true;
            }
        }
        if (!lootLeft) {
            const ruins = room.find(FIND_RUINS) || [];
            for (const r of ruins) if (r.store && storeHasAny(r.store) && !hasRampartOnTile(r.pos, room)) { lootLeft = true; break; }
        }
        if (!lootLeft) {
            const drops = room.find(FIND_DROPPED_RESOURCES) || [];
            lootLeft = drops.some((d: any) => d.amount > 20);
        }
        const sm = room.controller && room.controller.safeMode ? room.controller.safeMode : 0;
        return { targetCount, lootCoverCount, lootLeft, safeMode: sm };
    },

    updateFlagIntel(flag: any, room: any): void {
        const mem = flag.memory;
        if (mem.intelTick === Game.time) return;
        const snap = pro.collectRoomSnapshot(room);
        const isClear = snap.targetCount === 0 && snap.lootCoverCount === 0;
        mem.intelTick = Game.time;
        mem.targetCount = snap.targetCount;
        mem.lootCoverCount = snap.lootCoverCount;
        mem.safeModeUntil = snap.safeMode > 0 ? Game.time + snap.safeMode : 0;
        mem.cleared = isClear;
        if (isClear) {
            if (!mem.clearedAt) mem.clearedAt = Game.time;
        } else {
            mem.clearedAt = 0;
        }
        mem.lootLeft = snap.lootLeft;
        if (isClear && !snap.lootLeft) {
            if (!mem.emptyLootSince) mem.emptyLootSince = Game.time;
        } else {
            mem.emptyLootSince = 0;
        }
    },

    reportCreepRoomIntel(creep: any, flag: any): void {
        if (!flag || !flag.memory || flag.memory.intelTick === Game.time) return;
        pro.updateFlagIntel(flag, creep.room);
    },

    recordVisibleOwners(): void {
        const owners: any = (Memory as any)[OWNERS_KEY] || ((Memory as any)[OWNERS_KEY] = {});
        for (const rn in Game.rooms) {
            const r = Game.rooms[rn];
            if (!r) continue;
            if (!r.controller) owners[rn] = { o: null, l: 0, t: Game.time };
            else owners[rn] = { o: r.my ? (roomControllerOwner(r) || WHO_AM_I) : roomControllerOwner(r), l: r.controller.level || 0, t: Game.time };
        }
        if (Game.time % 1000 === 0) {
            for (const rn in owners) if (Game.time - (owners[rn].t || 0) > 50000) delete owners[rn];
        }
    },

    /** 房名偏移（官方坐标换算：W<n> x=-n-1，N<n> y=-n-1），供局部区域批量枚举。 */
    offsetRoomName(roomName: string, dx: number, dy: number): string | undefined {
        const m = roomName.match(/^([EW])(\d+)([NS])(\d+)$/);
        if (!m) return undefined;
        const x = (m[1] === "E" ? Number(m[2]) : -Number(m[2]) - 1) + dx;
        const y = (m[3] === "N" ? -Number(m[4]) - 1 : Number(m[4])) + dy;
        const xs = x >= 0 ? "E" + x : "W" + (-x - 1);
        const ys = y >= 0 ? "S" + y : "N" + (-y - 1);
        return xs + ys;
    },

    /**
     * 把目标周围 Chebyshev maxSpawnDist 内归属未知/过期的正常房间，按队列负载分摊到全部自家 observer 的
     * PriorityObserveRoomQueue（obOverRooms 每 tick 优先消费），避免只查单条路线漏掉绕行侧路房间。
     */
    queueAreaOwnershipChecks(flag: any): number {
        const targetRoom = flag.pos.roomName;
        const maxDist = Math.min(12, Math.max(2, flag.memory.maxSpawnDist !== undefined ? Number(flag.memory.maxSpawnDist) : 8));
        const owners: any = (Memory as any)[OWNERS_KEY] || {};
        const minCpu = !!(global as any).MIN_CPU;
        const pq: any = (global as any).StationObserver ? StationObserver.PriorityObserveRoomQueue : undefined;
        if (!minCpu && !pq) return 0;
        const obsRooms: any[] = Object.values(Game.rooms).filter((r: any) => r && r.my && r.observer && r.observer.observeRoom);
        if (!obsRooms.length) return 0;
        const already = new Set<string>();
        // MIN_CPU 直调模式不参考优先队列（里面堆的可能是不被消费的积压，参考它会漏掉真实待观测房）。
        if (!minCpu && pq) {
            for (const k of Object.keys(pq)) {
                const arr = pq[k];
                if (Array.isArray(arr)) for (const r of arr) already.add(r);
            }
        }
        // MIN_CPU 下 obOverRooms 停跑，直接下发 observeRoom 意图；3 tick 内已下发过的房不重复发。
        const obsDone: { [id: string]: number } = pro._obsDone || (pro._obsDone = {});
        const pendingRooms: { [rn: string]: number } = pro._obsPending || (pro._obsPending = {});
        let pushed = 0;
        for (let dx = -maxDist; dx <= maxDist && pushed < 150; dx++) {
            for (let dy = -maxDist; dy <= maxDist && pushed < 150; dy++) {
                if (dx === 0 && dy === 0) continue;
                const rn = pro.offsetRoomName(targetRoom, dx, dy);
                if (!rn || Game.rooms[rn] || already.has(rn)) continue;
                const st = Game.map.getRoomStatus ? Game.map.getRoomStatus(rn) : undefined;
                if (st && st.status && st.status !== "normal") continue;
                const e = owners[rn];
                if (e && Game.time - (e.t || 0) < 2000) continue;
                if (minCpu) {
                    if (pendingRooms[rn] && Game.time - pendingRooms[rn] < 3) continue;
                    let directObs: any;
                    for (const r of obsRooms) {
                        if (obsDone[r.observer.id] === Game.time) continue;
                        if (Game.map.getRoomLinearDistance(r.name, rn) > 10) continue;
                        directObs = r;
                        break;
                    }
                    if (!directObs) continue;
                    if (directObs.observer.observeRoom(rn) === OK) {
                        obsDone[directObs.observer.id] = Game.time;
                        pendingRooms[rn] = Game.time;
                        already.add(rn);
                        pushed++;
                    }
                    continue;
                }
                let bestObs: any;
                let bestLen = Infinity;
                for (const r of obsRooms) {
                    if (Game.map.getRoomLinearDistance(r.name, rn) > 10) continue;
                    const q = pq[r.observer.id] || [];
                    if (q.length < bestLen) { bestLen = q.length; bestObs = r; }
                }
                if (!bestObs) continue;
                const q = pq[bestObs.observer.id] || (pq[bestObs.observer.id] = []);
                if (q.length >= 60) continue;
                q.push(rn);
                already.add(rn);
                pushed++;
            }
        }
        return pushed;
    },

    /** 按房间内实际买得起的最高档位逐部位选强化（X → T2 → T1），不跨房凑单一化合物，不卡满 T3。 */
    selectBoostMapForRoom(room: any, kind: "dismantle" | "haul"): { [res: string]: number } {
        const br: any = (global as any).BOOST_RES || {};
        const specs = kind === "dismantle"
            ? [["damage", 6], ["rangedAttack", 22], ["fatigue", 10], ["heal", 12]]
            : [["capacity", 40], ["fatigue", 10]];
        const fallbacks: any = {
            damage: ["GO", "GHO2", "XGHO2"], rangedAttack: ["KO", "KHO2", "XKHO2"],
            fatigue: ["ZO", "ZHO2", "XZHO2"], heal: ["LO", "LHO2", "XLHO2"],
            capacity: ["KH", "KH2O", "XKH2O"],
        };
        const out: { [res: string]: number } = {};
        for (const spec of specs as any[]) {
            const action: string = spec[0];
            const cnt: number = spec[1];
            const list: string[] = (br[action] && br[action].length ? br[action] : fallbacks[action]) as string[];
            for (let i = Math.min(2, list.length - 1); i >= 0; i--) {
                const res = list[i];
                const need: any = { [res]: cnt * 30 };
                if (StationLab.boostAble(room, need)) {
                    out[res] = (out[res] || 0) + cnt * 30;
                    break;
                }
            }
        }
        return out;
    },

    /**
     * 最近出兵房：严格 spawnRoom / spawnRooms 白名单，否则只取距目标 <= maxSpawnDist（默认 8）的自家 RCL8 房，
     * 按「有安全路线的 route 长度 → 直线距离」升序排，取第一个有能量/空 spawn 的房，绝不往远处逃散。
     */
    nearDonorRooms(flag: any): any[] {
        const targetRoom = flag.pos.roomName;
        const mem = flag.memory;
        const maxDist = mem.maxSpawnDist !== undefined ? Math.max(1, Number(mem.maxSpawnDist)) : 8;
        const strictNames: string[] | undefined = mem.spawnRoom
            ? [mem.spawnRoom]
            : (Array.isArray(mem.spawnRooms) && mem.spawnRooms.length ? mem.spawnRooms : undefined);
        const strictSet = strictNames ? new Set(strictNames) : undefined;
        const out: any[] = [];
        for (const rn of Object.keys(Game.rooms)) {
            const r: any = Game.rooms[rn];
            if (!r || !r.my || (r.level as number) < 8 || !r.spawn || !r.spawn.length || !r.storage || !r.lab || !r.lab.length) continue;
            if (r._siege || (r.memory && r.memory.pausePowerBank)) continue;
            if (strictSet ? !strictSet.has(r.name) : Game.map.getRoomLinearDistance(targetRoom, r.name) > maxDist) continue;
            out.push(r);
        }
        return out;
    },

    hasSafeRouteToTarget(flag: any): boolean {
        for (const r of pro.nearDonorRooms(flag)) {
            if (pro.findSafeRoute(r.name, flag.pos.roomName)) return true;
        }
        return false;
    },

    pickSpawnRoom(flag: any, body: any[], role: string): any {
        const targetRoom = flag.pos.roomName;
        const cost = Utils.getBodyEnergyNeed(body);
        const pool: any[] = [];
        for (const r of pro.nearDonorRooms(flag)) {
            if ((r._dismantleSTTick || 0) === Game.time || r.spawnFailure) continue;
            const avail = r.currentEnergyAvailable !== undefined ? r.currentEnergyAvailable : r.energyAvailable;
            if (avail < cost) continue;
            if (global.StationDefense && StationDefense.spawnAllowedDuringAlert
                && !StationDefense.spawnAllowedDuringAlert(r, role)) continue;
            const sr = pro.findSafeRoute(r.name, targetRoom);
            if (!sr) continue; // 无已核实安全路线不出兵
            pool.push({ r, routeLen: sr.length, lin: Game.map.getRoomLinearDistance(targetRoom, r.name) });
        }
        pool.sort((a: any, b: any) => a.routeLen - b.routeLen || a.lin - b.lin || a.r.name.localeCompare(b.r.name));
        return pool.length ? pool[0].r : undefined;
    },

    spawnUnit(flag: any, kind: "dismantle" | "haul"): boolean {
        const isD = kind === "dismantle";
        const body = isD ? pro.getDismantlerBody() : pro.getHaulerBody();
        const role = isD ? ROLE_DISMANTLE : ROLE_HAUL;
        const donor = pro.pickSpawnRoom(flag, body, role);
        if (!donor) return false;
        const boostMap = pro.selectBoostMapForRoom(donor, kind);
        const rootTask = UtilsTask.taskData(isD ? "dismantleST" : "dismantleSTLoot", "registerDismantleST", {
            flagName: flag.name,
            targetRoom: flag.pos.roomName,
        });
        const tasks = [rootTask];
        if (Object.keys(boostMap).length) {
            tasks.push(...StationLab.generatorBoostResTask(Object.assign({}, boostMap), undefined, { requireFullT3: false }));
        }
        const name = StationHive.trySpawn(donor, donor.name, body, role, tasks);
        if (name) {
            donor._dismantleSTTick = Game.time;
            const mem = flag.memory;
            if (isD) mem.unitsSpawned = (mem.unitsSpawned || 0) + 1;
            else mem.haulersSpawned = (mem.haulersSpawned || 0) + 1;
            return true;
        }
        return false;
    },

    /** 清理终止名单（dsAbort）和跨全图跑偏的单位：先清空任务停止强化占 lab，出生后即自杀回收。 */
    sweepAborted(forceAll: boolean): boolean {
        let anyAbort = false;
        for (const name in Game.creeps) {
            const c: any = Game.creeps[name];
            if (!c || !c.memory) continue;
            const role = c.memory.role;
            if (role === "dsAbort") {
                c.memory.tasks = [];
                if (!c.spawning) c.suicide();
                anyAbort = true;
                continue;
            }
            if (role !== ROLE_DISMANTLE && role !== ROLE_HAUL) continue;
            const tasks = c.memory.tasks || [];
            const t0 = tasks[0] || {};
            const targetRoom = t0.targetRoom || (Game.flags[t0.flagName] && Game.flags[t0.flagName].pos.roomName);
            const donor = c.memory.roomName;
            let misplaced = forceAll;
            if (!misplaced && targetRoom && donor && c.room && c.room.name !== targetRoom) {
                misplaced = Game.map.getRoomLinearDistance(targetRoom, donor) > 8;
            }
            if (misplaced) {
                c.memory.role = "dsAbort";
                c.memory.flagName = undefined;
                c.memory.tasks = [];
                if (!c.spawning) c.suicide();
                anyAbort = true;
            }
        }
        return anyAbort;
    },

    exec(): void {
        const hasFlags = ManagerFlags.hasPrefix(FLAG_PREFIX);
        const firstClean = !(Memory as any).dismantleSTLegacyCleaned;
        if (firstClean || pro._sawAborts || Game.time % 10 === 0) {
            pro._sawAborts = pro.sweepAborted(firstClean);
            if (firstClean) (Memory as any).dismantleSTLegacyCleaned = Game.time;
        }
        if (!hasFlags) return;
        pro.recordVisibleOwners();
        const flags: any[] = ManagerFlags.getFlagsByPrefix(FLAG_PREFIX);
        const activeD: { [flagName: string]: number } = {};
        const activeH: { [flagName: string]: number } = {};
        const attached: { [flagName: string]: number } = {};
        for (const name in Game.creeps) {
            const c = Game.creeps[name];
            if (!c || !c.memory) continue;
            const fn = c.memory.flagName || (c.memory.tasks && c.memory.tasks[0] && c.memory.tasks[0].flagName);
            if (!fn) continue;
            if (c.memory.role === ROLE_DISMANTLE || c.memory.role === ROLE_HAUL) {
                attached[fn] = (attached[fn] || 0) + 1;
                const ht = c.memory.tasks && c.memory.tasks[0];
                if (ht && ht.taskName === "dismantleST") activeD[fn] = (activeD[fn] || 0) + 1;
                else if (ht && ht.taskName === "dismantleSTLoot") activeH[fn] = (activeH[fn] || 0) + 1;
            }
        }

        for (const flag of flags) {
            const mem = flag.memory || (flag.memory = {});
            if (firstClean) {
                mem.unitsSpawned = 0;
                mem.haulersSpawned = 0;
                mem.cleared = false;
                mem.clearedAt = 0;
                mem.emptyLootSince = 0;
                mem.deliveries = 0;
                mem.routeCheckSince = 0;
                delete mem.noSafeRoute;
            }
            const targetRoom = flag.pos.roomName;
            pro.unbanTargetRoom(targetRoom);

            const seen = Game.rooms[targetRoom];
            if (seen) pro.updateFlagIntel(flag, seen);

            const routeOk = pro.hasSafeRouteToTarget(flag);
            if (routeOk) {
                if (mem.noSafeRoute) delete mem.noSafeRoute;
                mem.routeCheckSince = 0;
                if ((Memory as any).dismantleSTSkipped) delete (Memory as any).dismantleSTSkipped[targetRoom];
                if (Game.time % 25 === 0) pro.queueAreaOwnershipChecks(flag);
            } else {
                const minCpu = !!(global as any).MIN_CPU;
                let issued = 0;
                if (minCpu || Game.time % 5 === 0) issued = pro.queueAreaOwnershipChecks(flag);
                if (issued > 0 || !mem.routeCheckSince) mem.routeCheckSince = Game.time;
                if (Game.time - mem.routeCheckSince >= 100) {
                    mem.noSafeRoute = true;
                    (Memory as any).dismantleSTSkipped = (Memory as any).dismantleSTSkipped || {};
                    (Memory as any).dismantleSTSkipped[targetRoom] = { tick: Game.time, reason: "noSafeRoute", flag: flag.name };
                }
            }
        }

        // 全局一次只做一个房间：延续当前激活旗直到完成删旗/不再可达且无在队单位，再挑下一面可达旗。
        const activeName = (Memory as any).dismantleSTActive;
        let activeFlag = flags.find((f: any) => f.name === activeName);
        if (activeFlag) {
            const am = activeFlag.memory;
            const hasUnits = (activeD[activeFlag.name] || 0) > 0 || (activeH[activeFlag.name] || 0) > 0;
            if (am.status === "done" || ((am.noSafeRoute || !pro.hasSafeRouteToTarget(activeFlag)) && !hasUnits)) activeFlag = undefined;
        }
        if (!activeFlag) {
            for (const f of flags) {
                if (f.memory.noSafeRoute || f.memory.status === "done") continue;
                if (!pro.hasSafeRouteToTarget(f)) continue;
                activeFlag = f;
                break;
            }
        }
        if (activeFlag) {
            if ((Memory as any).dismantleSTActive !== activeFlag.name) (Memory as any).dismantleSTActive = activeFlag.name;
        } else if ((Memory as any).dismantleSTActive) {
            (Memory as any).dismantleSTActive = undefined;
        }

        for (const flag of flags) {
            const mem = flag.memory;
            const targetRoom = flag.pos.roomName;
            if (!activeFlag || flag.name !== activeFlag.name) {
                const st = mem.noSafeRoute ? "noSafeRoute" : (mem.routeCheckSince ? "checkingRoute" : "queued");
                if (mem.status !== st) mem.status = st;
                continue;
            }

            const inSafeMode = (mem.safeModeUntil || 0) > Game.time;
            const cleared = !!mem.cleared;
            const maxUnits = mem.maxUnits === undefined ? 1 : Math.max(0, Math.min(10, Number(mem.maxUnits) || 0));
            const maxHaulers = mem.maxHaulers === undefined ? 3 : Math.max(0, Math.min(20, Number(mem.maxHaulers) || 0));
            const nd = activeD[flag.name] || 0;
            const nh = activeH[flag.name] || 0;
            const routeOkNow = pro.hasSafeRouteToTarget(flag);
            mem.status = !cleared ? (inSafeMode ? "safeMode" : "dismantle")
                : (mem.onlyDismantle ? "cleared" : "hauling");

            if (!cleared && !inSafeMode && routeOkNow && nd < maxUnits) {
                pro.spawnUnit(flag, "dismantle");
            }
            if (cleared && !mem.onlyDismantle && routeOkNow && nh < maxHaulers) {
                const emptyStale = mem.emptyLootSince && Game.time - mem.emptyLootSince > 200;
                if (!emptyStale) pro.spawnUnit(flag, "haul");
            }

            const lootDone = cleared && !mem.lootLeft && mem.emptyLootSince
                && Game.time - mem.emptyLootSince > 300 && nh === 0 && nd === 0;
            if (lootDone) {
                mem.status = "done";
                if (mem.autoRemove !== false && !(attached[flag.name] > 0)) {
                    (Memory as any).dismantleSTReports = (Memory as any).dismantleSTReports || {};
                    (Memory as any).dismantleSTReports[targetRoom] = {
                        finishedAt: Game.time,
                        deliveries: mem.deliveries || 0,
                        unitsSpawned: mem.unitsSpawned || 0,
                        haulersSpawned: mem.haulersSpawned || 0,
                        flag: flag.name,
                    };
                    flag.remove();
                    if ((Memory as any).flags) delete (Memory as any).flags[flag.name];
                    if ((Memory as any).dismantleSTActive === flag.name) (Memory as any).dismantleSTActive = undefined;
                }
            }
        }
    },
};

(Creep.prototype as any).registerDismantleST = function (this: any): void {
    const tasks = this.memory.tasks || [];
    for (const t of tasks) {
        if (t && t.flagName) {
            this.memory.flagName = t.flagName;
            return;
        }
    }
};

function sendRecycle(creep: any): any {
    creep.memory.tasks = [UtilsTask.taskData("recycleCreep")];
    return creep.execLastTask();
}

/** 在主房卸货：每 tick 只发一个 transfer 意图（引擎同方法意图单槽覆盖），真实 store 清空后才返回 true。 */
function unloadAtHome(creep: any): boolean {
    const home = Game.rooms[creep.memory.roomName];
    if (!home) return false;
    const storage = home.storage;
    const terminal = home.terminal;
    const primary = storage || terminal;
    if (!primary) return false;
    if (creep.room.name !== home.name || !creep.pos.isNearTo(primary.pos)) {
        pro.safeMove(creep, primary.pos, { range: 1, reusePath: 10 });
        return false;
    }
    if (creep.store.getUsedCapacity() === 0) {
        if (creep.memory.haulHadCargo) {
            creep.memory.haulHadCargo = false;
            const flag: any = Game.flags[creep.headTask().flagName];
            if (flag) flag.memory.deliveries = (flag.memory.deliveries || 0) + 1;
        }
        return true;
    }
    const ordered = resTypesOf(creep.store).filter((r: string) => (creep.store[r] || 0) > 0)
        .sort((a: string, b: string) => priorityOf(b) - priorityOf(a));
    for (const r of ordered) {
        const amt = creep.store[r];
        const targets: any[] = [storage, terminal].filter(Boolean);
        for (const t of targets) {
            if (t.store.getFreeCapacity(r) <= 0) continue;
            if (creep.transfer(t, r, amt) === OK) return false;
            break;
        }
    }
    return creep.store.getUsedCapacity() === 0;
}

function retreatOutOfTargetRoom(creep: any, targetRoom: string): void {
    const exits: any = Game.map.describeExits ? Game.map.describeExits(targetRoom) : {};
    for (const k of Object.keys(exits || {})) {
        const rn = exits[k];
        if (rn && pro.transitAllowed(rn, targetRoom, rn, (Memory as any)[OWNERS_KEY])) {
            pro.safeMove(creep, new RoomPosition(25, 25, rn), { range: 10, reusePath: 10 });
            return;
        }
    }
    creep.moveTo(new RoomPosition(25, 25, targetRoom), { range: 1, reusePath: 5 });
}

(Creep.prototype as any).dismantleST = function (this: any): void {
    if (this.hits < this.hitsMax && this.getActiveBodyparts(HEAL) > 0) this.heal(this);
    const task = this.headTask();
    const flag: any = Game.flags[task.flagName] || Game.flags[this.memory.flagName];
    if (!flag) return sendRecycle(this);
    const targetRoom = flag.pos.roomName;
    const curRoom = this.room.name;
    const linearDist = Game.map.getRoomLinearDistance(curRoom, targetRoom);

    if (curRoom === targetRoom && !this.pos.isBorder()) {
        pro.reportCreepRoomIntel(this, flag);
    }

    const smActive = curRoom === targetRoom && this.room.controller && this.room.controller.safeMode > 0;
    if (smActive) {
        flag.memory.safeModeUntil = Math.max(flag.memory.safeModeUntil || 0, Game.time + this.room.controller.safeMode);
        if (this.ticksToLive !== undefined && this.ticksToLive < 300) return sendRecycle(this);
        return retreatOutOfTargetRoom(this, targetRoom);
    }

    if (this.ticksToLive !== undefined && this.ticksToLive < Math.max(120, linearDist * 60 + 120)) {
        return sendRecycle(this);
    }

    if (curRoom !== targetRoom || this.pos.isBorder()) {
        pro.safeMove(this, flag.pos, { range: 4, reusePath: 10 });
        return;
    }

    const structs = typeof this.room.getStructures === "function"
        ? this.room.getStructures() : this.room.find(FIND_STRUCTURES);
    const getter = (pos: any) => structsAt(pos, this.room);
    const goal = pro.selectDismantleGoal(this.pos, structs, getter);
    if (!goal) {
        flag.memory.cleared = true;
        flag.memory.targetCount = 0;
        flag.memory.lootCoverCount = 0;
        flag.memory.clearedAt = flag.memory.clearedAt || Game.time;
        return sendRecycle(this);
    }

    let target = goal.structure;
    let wallOverride = false;
    if (this.memory.wallTargetId) {
        const wt: any = Game.getObjectById(this.memory.wallTargetId);
        if (wt && pro.canShootBlocker(wt)) {
            target = wt;
            wallOverride = true;
        } else {
            delete this.memory.wallTargetId;
        }
    }

    if (!SHOOTABLE_TYPES.has(target.structureType) || pro.isProtectedStructure(target)) return;
    if (rangeTo(this.pos, target.pos) <= 3) {
        if (pro.canFireAt(target, getter(target.pos))) {
            this.rangedAttack(target);
            this.memory.stuckTicks = 0;
        }
        return;
    }

    const code = this.moveTo(target.pos, { range: 3, reusePath: 5, maxRooms: 1 });
    const key = this.pos.x + ":" + this.pos.y;
    if (this.memory.lastMovePos === key && !this.fatigue) {
        this.memory.stuckTicks = (this.memory.stuckTicks || 0) + 1;
    } else {
        this.memory.stuckTicks = 0;
    }
    this.memory.lastMovePos = key;

    // 进不去/被 wall/rampart 挡住（含墙目标自身被墙挡住）：按只看地形的路径换下一个更近的挡路墙段。
    const checkDue = (this.memory.lastWallPathCheck || 0) + 8 <= Game.time;
    if ((code === ERR_NO_PATH || this.memory.stuckTicks >= 6 || wallOverride || goal.kind !== "main")
        && checkDue && typeof PathFinder !== "undefined" && PathFinder.search) {
        this.memory.lastWallPathCheck = Game.time;
        const res = PathFinder.search(this.pos, { pos: goal.structure.pos, range: 3 }, {
            maxRooms: 1,
            maxOps: 1500,
            roomCallback: terrainOnlyCostMatrix,
        });
        const hit = pro.selectPathBlocker(res.path || [], getter);
        if (hit && pro.canShootBlocker(hit.structure) && (!wallOverride || hit.structure.id !== target.id)) {
            this.memory.wallTargetId = hit.structure.id;
            this.memory.stuckTicks = 0;
            if (rangeTo(this.pos, hit.structure.pos) <= 3) this.rangedAttack(hit.structure);
            else this.moveTo(hit.structure.pos, { range: 3, reusePath: 5, maxRooms: 1 });
        } else if (wallOverride && this.memory.stuckTicks >= 12) {
            delete this.memory.wallTargetId;
        }
    }
};

(Creep.prototype as any).dismantleSTLoot = function (this: any): void {
    const task = this.headTask();
    const flag: any = Game.flags[task.flagName] || Game.flags[this.memory.flagName];
    if (!flag) return sendRecycle(this);
    const targetRoom = flag.pos.roomName;
    const home = Game.rooms[this.memory.roomName];
    if (!home) return sendRecycle(this);
    const curRoom = this.room.name;
    const homeDist = Game.map.getRoomLinearDistance(curRoom, home.name);
    const reserveTtl = homeDist * 80 + 160;

    if (this.ticksToLive !== undefined && this.ticksToLive < reserveTtl) this.memory.haulRetire = true;
    if (this.store.getUsedCapacity() > 0) this.memory.haulHadCargo = true;

    // 在目标房看到 spawn/tower 仍存在（被重建）→ 撤回家，等重新 cleared。
    const inField = curRoom === targetRoom && !this.pos.isBorder();
    if (inField) {
        pro.reportCreepRoomIntel(this, flag);
        if (flag.memory.targetCount > 0) this.memory.haulReturn = true;
    }

    if (this.memory.waitingHome && flag.memory.cleared) {
        this.memory.waitingHome = false;
        this.memory.haulReturn = false;
    }

    const needDeliver = this.memory.haulRetire || this.memory.haulReturn
        || this.store.getFreeCapacity() <= 0
        || (curRoom !== targetRoom && this.store.getUsedCapacity() > 0);

    if (needDeliver) {
        const emptied = unloadAtHome(this);
        if (emptied && this.room.name === home.name) {
            if (this.memory.haulRetire) return sendRecycle(this);
            const lootGoneForAWhile = flag.memory.emptyLootSince && Game.time - flag.memory.emptyLootSince > 200;
            if (lootGoneForAWhile) return sendRecycle(this);
            this.memory.haulReturn = false;
            if (!flag.memory.cleared) this.memory.waitingHome = true;
        }
        return;
    }

    if (this.memory.waitingHome) {
        if (home.storage) this.moveTo(home.storage, { range: 2, reusePath: 20 });
        return;
    }

    if (!inField) {
        pro.safeMove(this, flag.pos, { range: 5, reusePath: 10 });
        return;
    }

    const structs = typeof this.room.getStructures === "function"
        ? this.room.getStructures() : this.room.find(FIND_STRUCTURES);
    const stores = structs.filter((s: any) => s && s.store && LOOT_STORE_TYPES.has(s.structureType) && !s.my);
    const ruins = this.room.find(FIND_RUINS) || [];
    const drops = this.room.find(FIND_DROPPED_RESOURCES) || [];
    const best = pro.selectLootTarget(this.pos, stores, ruins, drops);
    if (!best) {
        if (this.store.getUsedCapacity() > 0) this.memory.haulReturn = true;
        else if (flag.memory.emptyLootSince && Game.time - flag.memory.emptyLootSince > 120) {
            this.memory.haulRetire = true;
            sendRecycle(this);
        }
        return;
    }

    const obj = best.obj;
    if (!this.pos.isNearTo(obj.pos)) {
        this.moveTo(obj.pos, { range: 1, reusePath: 10, maxRooms: 1 });
        return;
    }
    if (best.kind === "drop") {
        this.pickup(obj);
    } else {
        const amount = Math.min(obj.store[best.resType] || 0, this.store.getFreeCapacity());
        if (amount > 0) this.withdraw(obj, best.resType, amount);
    }
};

global.StrategyDismantleST = pro;

export { pro as strategyDismantleST };
