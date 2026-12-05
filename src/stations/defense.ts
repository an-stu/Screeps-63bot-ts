/**
 * 防守站（原 modules/station_defense.js，global.StationDefense）——第 1 部分。
 *
 * 内容：修墙、核弹撤离/防护、特殊防守房（W31N51）的 safeZone 与警戒孵化白名单。
 * 塔的集火/维修在 station_tower；战斗队伍在 war_* / team*。
 *
 * 本文件先落配置与判定函数，exec/update 等主流程分轮追加，全部完成前不挂载。
 */
import { specialDefenseConfig, SpecialDefenseConfig } from "../config/rooms";

/** 核弹落地前多少 tick 必须全员撤离（无视 rampart）。 */
const NUKE_EVAC_LEAD = 120;
/** 核弹中心格的 rampart 抢修目标（引擎判定 damage -= rampartHits）。 */
const NUKE_PROTECT_CENTER_HITS = 12000000;
/** 核弹 5×5 环的 rampart 抢修目标。 */
const NUKE_PROTECT_RING_HITS = 6000000;

const SAFE_ZONE_ALERT_TICKS = 50;
const SAFE_ZONE_ALERT_MEMORY = "_w31SafeZoneUntil";
const SAFE_ZONE_PULL_MEMORY = "_w31SafeZonePullState";

/** 警戒期必须回撤到 safeZone 的平民角色。 */
const SAFE_ZONE_CIVILIAN_ROLES = new Set([
    "worker", "carrier", "upgrader", "harvester", "minRoomWorker",
    "outerHarvestEnergyCarrier", "harvestEnergyKeeper", "harvestEnergyOuterKeeper",
    "harvestMineralKeeper", "harvestMineralOuterKeeper", "reserver", "crossShardBuilder",
]);

/** 警戒期允许孵化的角色（内部运营 + 防守/战斗队）。 */
const SAFE_ZONE_ALERT_SPAWN_ROLES = new Set([
    "carrier", "worker",
    "team", "raL1", "raL2", "raL3", "raL4", "raL5",
    "outerHarvestDefenser", "atk2", "heal2",
]);

const pro: any = {
    stationName: "stationDefense",
    SPECIAL_DEFENSE: undefined as any,
    specialConfig: specialDefenseConfig,

    /** 房间是否有带武装的敌对 creep（缓存到房间对象，按 tick 失效）。 */
    armedHostiles(room: any): any[] {
        if (!room) return [];
        const cache = room._stationArmedHostiles;
        if (cache && cache.tick === Game.time) return cache.list;
        const hostiles = room.getHostileCreeps ? room.getHostileCreeps() : room.find(FIND_HOSTILE_CREEPS);
        const armed = (hostiles || []).filter((h: any) => h
            && typeof h.getActiveBodyparts == "function"
            && (h.getActiveBodyparts(ATTACK) > 0 || h.getActiveBodyparts(RANGED_ATTACK) > 0));
        room._stationArmedHostiles = { tick: Game.time, list: armed };
        return armed;
    },
};




/** 核弹防护：中心 12M / 5×5 环 6M；不在圈内返回 0。 */
function nukeProtectHits(wall: any, nukes: any[]): number {
    if (!wall || !wall.pos || !nukes || !nukes.length) return 0;
    let need = 0;
    for (const n of nukes) {
        const dist = Math.max(Math.abs(wall.pos.x - n.pos.x), Math.abs(wall.pos.y - n.pos.y));
        if (dist === 0) need = Math.max(need, NUKE_PROTECT_CENTER_HITS);
        else if (dist <= 2) need = Math.max(need, NUKE_PROTECT_RING_HITS);
    }
    return need;
}

/** 房间里的核弹（无 FIND_NUKES 的旧环境返回空数组）。 */
function roomNukes(room: any): any[] {
    return room && typeof room.find == "function" && typeof FIND_NUKES !== "undefined"
        ? (room.find(FIND_NUKES) || []) : [];
}

/** 即将落地的核弹（<= NUKE_EVAC_LEAD tick），否则 null。 */
function imminentNuke(room: any): any {
    if (!room || typeof room.find != "function") return null;
    let nukes = room._nukeScan;
    if (nukes === undefined) nukes = room._nukeScan = room.find(FIND_NUKES);
    return (nukes || []).find((n: any) => Number.isFinite(n.timeToLand) && n.timeToLand <= NUKE_EVAC_LEAD) || null;
}

/**
 * 核弹 5×5 内需要补 rampart 的重要建筑格。
 *
 * 只返回「有重要建筑、无 rampart、无工地」的格子 —— 引擎不允许同格再放工地，
 * 主体工地建完后下一 tick 自动补上。
 * 核弹抗伤不包含塔（用户 2026-12-04 确认：不划算）——塔重建仅 5,000 能量，
 * 而抗一发核弹的 rampart 要 5M hits（5 万能量）且撑完自己归零。
 * 注意：常规镀金（rampartCover）仍保留塔 —— 那是防御价值，不是核弹保险。
 */
function nukeBlastRampartPositions(room: any, nukes: any[]): { x: number; y: number }[] {
    const out: { x: number; y: number }[] = [];
    if (!room || typeof room.lookForAt != "function" || !nukes || !nukes.length) return out;
    const important: { [type: string]: boolean } = {};
    for (const t of [STRUCTURE_SPAWN, STRUCTURE_TERMINAL, STRUCTURE_STORAGE,
        STRUCTURE_POWER_SPAWN, STRUCTURE_FACTORY, STRUCTURE_NUKER, STRUCTURE_LAB]) {
        important[t] = true;
    }
    const seen = new Set<number>();
    for (const n of nukes) {
        for (let dx = -2; dx <= 2; dx++) {
            for (let dy = -2; dy <= 2; dy++) {
                const x = n.pos.x + dx;
                const y = n.pos.y + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                const key = x * 50 + y;
                if (seen.has(key)) continue;
                seen.add(key);
                const structures: any[] = room.lookForAt(LOOK_STRUCTURES, x, y) || [];
                if (!structures.some(e => e.my && important[e.structureType])) continue;
                if (structures.some(e => e.structureType === STRUCTURE_RAMPART)) continue;
                if ((room.lookForAt(LOOK_CONSTRUCTION_SITES, x, y) || []).length) continue;
                out.push({ x, y });
            }
        }
    }
    return out;
}

/** 核弹预警：记录上一次扫描结果，供撤离判定使用。 */
function nukeScan(room: any): any[] {
    if (!room) return [];
    if (room._nukeScan === undefined) room._nukeScan = roomNukes(room);
    return room._nukeScan || [];
}

/**
 * 修墙：按任务目标 repair，站位优先选“朝主房一侧”，避免修墙工跑到墙外。
 * 同 tick 多只修墙工由 repairWallClaim 分配不同目标（避免互相堵路）。
 */
Creep.prototype.repairWall = function (this: any): void {
    if (this.store[RESOURCE_ENERGY] == 0) {
        return this.popTask();
    }
    const task = this.lastTask && this.lastTask();
    if (task && task.taskName === "repairWall"
        && pro.repairWallClaim && !pro.repairWallClaim(this, task)) {
        // 同一面墙已有别人在修，且没有第二面可去：在 storage 附近等，
        // 不要继续往同一格挤（用户 2026-11-30：worker 互相堵路）。
        const home = this.room && (this.room.storage || this.room.controller);
        if (home) this.moveTo(home, { range: 1, reusePath: 10 });
        return;
    }
    const obj: any = this.lastTaskObj();
    const code = this.repair(obj);
    if (!obj || obj.hits >= obj.hitsMax) {
        return this.popTask();
    }
    // repair 的作用距离是 3；如果从矿房外绕过来，moveTo(obj,{range:3}) 会停在
    // 墙外侧。这里优先选一个「朝主房一侧」的站位，避免修墙工跑到墙外。
    const stand = pro.repairWallApproachPos ? pro.repairWallApproachPos(this, obj) : null;
    if (stand && (code == ERR_NOT_IN_RANGE || !this.pos.isEqualTo(stand))) {
        const ret = this.moveTo(stand, { range: 0, reusePath: 20, visualizePathStyle: { stroke: "#fffa00" } });
        if (typeof ERR_NO_PATH == "undefined" || ret !== ERR_NO_PATH) {
            if (this.ticksToLive % 3) this.memory.dontPullMe = false;
            return;
        }
        delete this.memory.repairWallStand;
    }
    if (code == ERR_NOT_IN_RANGE) {
        // repair 的作用距离是 3：走到 3 格内即可，不需要贴到目标格上。
        this.moveTo(obj, { range: 3, reusePath: 20, visualizePathStyle: { stroke: "#fffa00" } });
    }
    if (this.ticksToLive % 3) {
        this.memory.dontPullMe = false;
    }
};

/** 是否是平民角色（警戒时需要回撤到 safeZone）。 */
function isCivilian(creep: any): boolean {
    return !!(creep && creep.memory && SAFE_ZONE_CIVILIAN_ROLES.has(creep.memory.role));
}

/** 取房间记忆（房间对象不可见时退回 Memory.rooms）。 */
function roomMemory(roomName: string, room: any): any {
    return (room && room.memory) || (Memory.rooms && Memory.rooms[roomName]) || (room && (room.memory = {}));
}

/** safeZone 警戒是否生效（特殊防守房 + 50 tick 内见过武装敌人）。 */
function safeZoneAlertActive(room: any, roomName?: string): boolean {
    roomName = roomName || (room && room.name);
    if (!specialDefenseConfig(roomName as any)) return false;
    const memory = roomMemory(roomName as string, room);
    if (room && pro.armedHostiles(room).length) {
        memory[SAFE_ZONE_ALERT_MEMORY] = Game.time + SAFE_ZONE_ALERT_TICKS;
    }
    return !!(memory && memory[SAFE_ZONE_ALERT_MEMORY] >= Game.time);
}

/** 设置/恢复 dontPullMe（保留进入警戒前的原值）。 */
function setPullProtection(creep: any, protect: boolean): void {
    if (!creep || !creep.memory) return;
    const memory = creep.memory;
    if (protect) {
        if (!memory[SAFE_ZONE_PULL_MEMORY]) {
            memory[SAFE_ZONE_PULL_MEMORY] = {
                hadValue: Object.prototype.hasOwnProperty.call(memory, "dontPullMe"),
                value: memory.dontPullMe,
            };
        }
        if (memory.dontPullMe !== true) memory.dontPullMe = true;
        return;
    }
    const previous = memory[SAFE_ZONE_PULL_MEMORY];
    if (!previous) return;
    if (previous.hadValue) memory.dontPullMe = previous.value;
    else delete memory.dontPullMe;
    delete memory[SAFE_ZONE_PULL_MEMORY];
}

/** 平民在警戒期的行为钩子（execLastTask 每 tick 末尾调用）。 */
function safeZoneForCreep(creep: any): any {
    if (!isCivilian(creep)) {
        setPullProtection(creep, false);
        return null;
    }
    const currentName = (creep.room && creep.room.name) || (creep.pos && creep.pos.roomName);
    const homeName = creep.memory.roomName;
    const currentRoom = currentName && (Game.rooms && Game.rooms[currentName]
        || (creep.room && creep.room.name === currentName ? creep.room : undefined));
    const homeRoom = homeName && Game.rooms && Game.rooms[homeName];
    const roomName = specialDefenseConfig(currentName) ? currentName
        : (specialDefenseConfig(homeName) ? homeName : undefined);
    if (!roomName || !safeZoneAlertActive(roomName === currentName ? currentRoom : homeRoom, roomName)) {
        setPullProtection(creep, false);
        return null;
    }
    setPullProtection(creep, true);
    return { roomName, cfg: specialDefenseConfig(roomName), room: roomName === currentName ? currentRoom : homeRoom };
}

/** 平民是否被限制移动（警戒期且房间有武装敌人）。 */
function civilianMoveRestricted(creep: any): boolean {
    if (!isCivilian(creep)) return false;
    const currentName = (creep.room && creep.room.name) || (creep.pos && creep.pos.roomName);
    const homeName = creep.memory.roomName;
    const roomName = specialDefenseConfig(currentName) ? currentName
        : (specialDefenseConfig(homeName) ? homeName : undefined);
    if (!roomName) return false;
    const room = roomName === currentName
        ? (creep.room || (Game.rooms && Game.rooms[roomName]))
        : (Game.rooms && Game.rooms[roomName]);
    const memory = (room && room.memory) || (Memory.rooms && Memory.rooms[roomName]);
    if (memory && memory[SAFE_ZONE_ALERT_MEMORY] >= Game.time) return true;
    if (!room) return false;
    const hostiles = room._stationArmedHostiles && room._stationArmedHostiles.tick === Game.time
        ? room._stationArmedHostiles.list
        : (room.getHostileCreeps ? room.getHostileCreeps() : room.find(FIND_HOSTILE_CREEPS));
    return !!(hostiles || []).some((hostile: any) => hostile
        && typeof hostile.getActiveBodyparts == "function"
        && (hostile.getActiveBodyparts(ATTACK) > 0 || hostile.getActiveBodyparts(RANGED_ATTACK) > 0));
}

/** safeZone 锚点：storage 在区内就用 storage，否则用区域中心。 */
function safeZoneAnchor(info: any): RoomPosition | null {
    const zone = info && info.cfg && info.cfg.safeZone;
    if (!zone) return null;
    const room = info.room;
    if (room && room.storage && room.storage.pos
        && info.cfg.safeZone.minX <= room.storage.pos.x && room.storage.pos.x <= info.cfg.safeZone.maxX
        && info.cfg.safeZone.minY <= room.storage.pos.y && room.storage.pos.y <= info.cfg.safeZone.maxY) {
        return room.storage.pos;
    }
    return new RoomPosition(Math.round((zone.minX + zone.maxX) / 2),
        Math.round((zone.minY + zone.maxY) / 2), info.roomName);
}

function isInZone(info: any, pos: any): boolean {
    const zone = info && info.cfg && info.cfg.safeZone;
    return !!(zone && pos && pos.roomName === info.roomName
        && pos.x >= zone.minX && pos.x <= zone.maxX
        && pos.y >= zone.minY && pos.y <= zone.maxY);
}

/** 到 safeZone 的切比雪夫距离（区内为 0）。 */
function distanceToZone(zone: any, pos: any): number {
    return Math.max(zone.minX - pos.x, 0, pos.x - zone.maxX, zone.minY - pos.y, pos.y - zone.maxY);
}

assignDefenseHelpers(pro);
function assignDefenseHelpers(api: any): void {
    (api as any).safeZoneForCreep = safeZoneForCreep;
    (api as any).civilianMoveRestricted = civilianMoveRestricted;
    (api as any).safeZoneAnchor = safeZoneAnchor;
    (api as any).isInZone = isInZone;
    (api as any).distanceToZone = distanceToZone;
    (api as any).nukeProtectHits = nukeProtectHits;
    (api as any).nukeBlastRampartPositions = nukeBlastRampartPositions;
    (api as any).imminentNuke = imminentNuke;
    (api as any).nukeScan = nukeScan;
    (api as any).isCivilian = isCivilian;
}

// TODO(part2)：exec/update、塔防联动、safeZoneTick、核弹撤离与孵化白名单主流程。


/**
 * 警戒期民用爬的区内后勤：带能量先补 hive（其次塔），空手回核心取能。
 * 只接管本来要出区的动作；没有搬运能力的爬直接返回 false。
 */
function safeZoneLogistics(creep: any, info: any, room: any): boolean {
    const store = creep.store || {};
    const energy = store[RESOURCE_ENERGY] || 0;
    const capacity = store.getCapacity
        ? store.getCapacity(RESOURCE_ENERGY)
        : (typeof creep.carryCapacity == "number" ? creep.carryCapacity : 0);
    if (!capacity || capacity <= 0) return false;
    const energyOf = (s: any): number => s && s.store ? (s.store[RESOURCE_ENERGY] || 0) : (s && s.energy || 0);
    const freeOf = (s: any): number => s && s.store && s.store.getFreeCapacity
        ? s.store.getFreeCapacity(RESOURCE_ENERGY)
        : Math.max(0, (s && s.energyCapacity || 0) - energyOf(s));
    const usable = (s: any): boolean => !!(s && s.pos && !s._used && pro.inSafeZone(room, s.pos));
    // 用户 2026-12-03：「不要一直补塔，先补 hive」；hive 满了才补塔。
    const fillTowers = (room.tower || []).filter((t: any) => usable(t) && freeOf(t) > 0)
        .sort((a: any, b: any) => energyOf(a) - energyOf(b));
    const hive: any[] = [];
    for (const list of [room.spawn || [], room.extension || []]) {
        for (const s of list) {
            if (usable(s) && freeOf(s) > 0) hive.push(s);
        }
    }
    hive.sort((a: any, b: any) => creep.pos.getRangeTo(a.pos) - creep.pos.getRangeTo(b.pos));
    // 先保证 spawn 有人可孵，hive 满了才轮到塔（塔本来就靠持续消耗慢慢磨）。
    let target = hive[0] || fillTowers[0];
    if (energy > 0) {
        if (!target && usable(room.storage) && room.storage.store
            && room.storage.store.getFreeCapacity
            && room.storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0) target = room.storage;
        if (!target) return false;
        if (creep.pos.getRangeTo(target.pos) <= 1) creep.transfer(target, RESOURCE_ENERGY);
        else creep.moveTo(target, { range: 1, reusePath: 10 });
        return true;
    }
    if (!target) return false;
    const source = [room.storage, room.terminal].find((s: any) => usable(s) && energyOf(s) > 0);
    if (!source) return false;
    if (creep.pos.getRangeTo(source.pos) <= 1) creep.withdraw(source, RESOURCE_ENERGY);
    else creep.moveTo(source, { range: 1, reusePath: 10 });
    return true;
}

/** 朝某方向移动一格（越界返回 null，safeZone 内不会跨房）。 */
function nextRoomPosition(pos: any, direction: number): { x: number; y: number; roomName: string } | null {
    // Screeps 方向常量：1=TOP, 2=TOP_RIGHT, 3=RIGHT, 4=BOTTOM_RIGHT,
    // 5=BOTTOM, 6=BOTTOM_LEFT, 7=LEFT, 8=TOP_LEFT（此前映射写反，
    // 8 被当成右下，南边界向北一步被误判成区外 → worker 卡死，2026-12-03）。
    const offsets: { [dir: number]: number[] } = {
        1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1],
        5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1],
    };
    const delta = offsets[direction];
    if (!delta) return null;
    const x = pos.x + delta[0];
    const y = pos.y + delta[1];
    // W31 safe-zone bounds are well inside the room; any border crossing is
    // therefore always an unsafe step while a civilian is protected.
    if (x < 0 || x > 49 || y < 0 || y > 49) return null;
    return { x, y, roomName: pos.roomName };
}

Object.assign(pro, {
    specialConfig(room: any): SpecialDefenseConfig | undefined {
        return specialDefenseConfig(room);
    },

    repairWorkerBoost(room: any): boolean {
        const cfg = specialDefenseConfig(room);
        return !!(cfg && cfg.repairWorkerBoost);
    },

    repairWorkerCap(room: any): number {
        const cfg: any = specialDefenseConfig(room);
        return (cfg && cfg.workerCap) || 0;
    },

    minUpgraderCount(room: any): number {
        const cfg: any = specialDefenseConfig(room);
        return (cfg && cfg.minUpgraders) || 0;
    },

    safeZoneActive(room: any): boolean {
        return safeZoneAlertActive(room, room && room.name);
    },

    /** 移动引擎在推/拉前只读检查用。 */
    isCivilianMoveRestricted(creep: any): boolean {
        return civilianMoveRestricted(creep);
    },

    inSafeZone(room: any, pos: any): boolean {
        const cfg = specialDefenseConfig(room);
        const zone = cfg && cfg.safeZone;
        if (!zone || !pos) return false;
        return pos.x >= zone.minX && pos.x <= zone.maxX && pos.y >= zone.minY && pos.y <= zone.maxY;
    },

    /**
     * 特殊房遇武装入侵后，在 50 tick 短警戒窗口内保护民用爬：
     * 外出中的本房民用回到核心；在区内时 worker 可修区内 rampart，
     * 其余任务只要目标仍在区内就可继续。移动 API 另有逐步边界闸。
     */
    safeZoneTick(creep: any): boolean {
        if (!creep || !creep.room || creep.spawning) return false;
        const info = safeZoneForCreep(creep);
        if (!info || !info.cfg || !info.cfg.safeZone) return false;
        const room = info.room;
        const role = creep.memory && creep.memory.role;
        const inside = (pos: any): boolean => pro.inSafeZone(room, pos);
        const anchor = safeZoneAnchor(info);
        const currentRoomName = creep.room.name || creep.pos.roomName;
        if (currentRoomName !== info.roomName) {
            // Out-miners/haulers and builders already on the route return to
            // their protected room; movement wrapper fences the destination room.
            creep.moveTo(anchor, { range: 1, reusePath: 0 });
            return true;
        }
        if (!inside(creep.pos)) {
            creep.moveTo(anchor, { range: 1, reusePath: 0 });
            return true;
        }
        if (role === "worker") {
            // 修墙工空仓时先回核心 storage 取能，避免站在 rampart 边空转。
            if (creep.store && !(creep.store[RESOURCE_ENERGY] > 0)
                && room.storage && room.storage.store[RESOURCE_ENERGY] > 0) {
                if (creep.pos.isNearTo(room.storage.pos)) creep.withdraw(room.storage, RESOURCE_ENERGY);
                else creep.moveTo(room.storage, { range: 1, reusePath: 10 });
                return true;
            }
            // 警戒期 carrier 全灭/老死时，修墙工先帮 hive 补能：付不起替补
            // carrier 的体型就没人再填 hive，警戒拖得越久房越空。
            const noCarrier = typeof room.creeps == "function" && room.creeps("carrier", false).length === 0;
            const hiveStarved = creep.store && creep.store[RESOURCE_ENERGY] > 0
                && noCarrier && (room.energyCapacityAvailable || 0) > 0
                && room.energyAvailable < room.energyCapacityAvailable * 0.98;
            if (hiveStarved && safeZoneLogistics(creep, info, room)) return true;
            const ramparts = room.find(FIND_MY_STRUCTURES, {
                filter: (s: any) => s.structureType === STRUCTURE_RAMPART && s.hits < s.hitsMax && inside(s.pos),
            }).sort((a: any, b: any) => a.hits - b.hits);
            if (ramparts.length) {
                // 用户 2026-12-03：允许同修一面墙，但每只 worker 固定自己的目标
                // （按 hits 排序取名字槽会让目标随血量每 tick 互换 → 反复横跳），
                // 站位由 repairWallApproachPos 分配成不同格子。
                const pinned = creep.memory.repairWallTarget
                    && ramparts.find((r: any) => r.id === creep.memory.repairWallTarget);
                const rampart: any = pinned || ramparts[0];
                creep.memory.repairWallTarget = rampart.id;
                const base = room.storage || room.controller;
                const coreSide = !!(base && base.pos
                    && creep.pos.getRangeTo(base.pos) < rampart.pos.getRangeTo(base.pos));
                const inRepairRange = creep.pos.getRangeTo(rampart.pos) <= 3;
                if (coreSide && inRepairRange) creep.repair(rampart);
                else {
                    const stand = pro.repairWallApproachPos ? pro.repairWallApproachPos(creep, rampart) : null;
                    if (stand) creep.moveTo(stand, { range: 0, reusePath: 0 });
                    else creep.moveTo(anchor, { range: 1, reusePath: 0 });
                }
                return true;
            }
        }
        const task = creep.lastTask && creep.lastTask();
        const obj = creep.lastTaskObj && creep.lastTaskObj();
        // 警戒期运营**只考虑补墙、填 hive、填塔**：这里只放行「向区内塔/spawn/
        // extension 的 fillRes」，其余任务一律转区内后勤或回 anchor。
        const defensiveFill = !!(task && task.taskName === "fillRes" && obj && obj.pos
            && inside(obj.pos) && (obj.structureType === STRUCTURE_TOWER
                || obj.structureType === STRUCTURE_SPAWN
                || obj.structureType === STRUCTURE_EXTENSION));
        if (defensiveFill) return false;
        if (safeZoneLogistics(creep, info, room)) return true;
        creep.moveTo(anchor, { range: 1, reusePath: 0 });
        return true;
    },

    /** 特殊房被武装敌人入侵时暂停 energykeeper / upgrader 等民用补员。 */
    civilianSpawnPaused(room: any): boolean {
        return pro.safeZoneActive(room) || pro.nukeEvacActive(room);
    },

    /** 核弹即将落地（特殊房）：暂停补员。 */
    nukeEvacActive(room: any): boolean {
        return !!(specialDefenseConfig(room) && imminentNuke(room));
    },

    /**
     * 核弹抢修进行中：有在途核弹、且 5×5 内至少一面 rampart 未达保护阈值。
     * 用于修墙工编制 +2、核弹期 upgraderStarved 不拦修墙。
     */
    nukeRepairActive(room: any): boolean {
        if (!room) return false;
        const nukes = roomNukes(room);
        if (!nukes.length) return false;
        const map = (pro.needRepairWallMap || {})[room.name];
        if (!map || !map.length) return false;
        for (const id of map) {
            const w: any = Game.getObjectById(id);
            if (!w || !w.pos) continue;
            const need = nukeProtectHits(w, nukes);
            if (need && w.hits < need) return true;
        }
        return false;
    },

    /**
     * 核弹落地前撤离：特殊房里所有 creep（含守军）在最后 NUKE_EVAC_LEAD tick
     * 走到最近的相邻房间等待；落地后核弹对象消失、自动恢复任务。
     */
    nukeEvacTick(creep: any): boolean {
        const room = creep && creep.room;
        if (!room || !room.name || !specialDefenseConfig(room)) return false;
        if (!imminentNuke(room)) return false;
        const exits = Game.map && Game.map.describeExits ? Game.map.describeExits(room.name) : null;
        let bestRoom: any = null;
        let bestRange = Infinity;
        for (const dir in exits || {}) {
            const tiles: any[] = typeof room.find == "function" ? room.find(Number(dir)) : [];
            for (const tile of tiles || []) {
                const range = creep.pos.getRangeTo(tile);
                if (range < bestRange) {
                    bestRange = range;
                    bestRoom = (exits as any)[dir];
                }
            }
        }
        if (!bestRoom) bestRoom = Game.map.describeExits(room.name) ? Object.values(Game.map.describeExits(room.name) as any)[0] : undefined;
        if (!bestRoom) return true;
        creep.moveTo(new RoomPosition(25, 25, bestRoom), { range: 22, reusePath: 10 });
        return true;
    },

    /** 警戒期出兵白名单（StationHive.trySpawn 统一过这道闸）。 */
    spawnAllowedDuringAlert(room: any, role: string): boolean {
        if (!specialDefenseConfig(room)) return true;
        if (!safeZoneAlertActive(room, room && room.name)) return true;
        return SAFE_ZONE_ALERT_SPAWN_ROLES.has(role);
    },

    /** 本房能量够不够养一只修墙 worker（只看 storage，terminal 是市场储备）。 */
    repairWallAffordable(room: any): boolean {
        if (!room) return false;
        if (!room.storage) return false; // 还没起 storage 的房：先发展经济，别修墙
        let floor: number = pro.repairWallEnergyFloor;
        const special = specialDefenseConfig(room);
        if (special && (special as any).repairEnergyFloor !== undefined) {
            floor = Math.min(floor, (special as any).repairEnergyFloor);
        }
        // 核弹在途：修墙=保命，能量地板降到 5k，30k 地板会在半程把修墙工补员掐断。
        if (special && roomNukes(room).length) floor = Math.min(floor, 5000);
        return (room.storage.store[RESOURCE_ENERGY] || 0) >= floor;
    },

    levelWallHits: {
        // 8 级最少修 300m（shard3）/150m（其它）
        1: 5000, 2: 5000, 3: 5000, 4: 5000, 5: 5000, 6: 500000, 7: 5000000,
        8: (Game.shard.name == "shard3" ? 300 : 150) * 1000000,
    } as { [level: number]: number },

    /** 本房本级的 rampart 维护目标；特殊防守房从 RCL6 起至少 29M。 */
    wallHitsTarget(room: any): number {
        if (!room) return 0;
        let target = pro.levelWallHits[room.level] || 0;
        const special = specialDefenseConfig(room);
        if (special && (special as any).minWallHits && (room.level as number) >= 6) {
            target = Math.max(target, (special as any).minWallHits);
        }
        return target;
    },

    HitsCPUSave: 100 * 1000000,
});

Object.defineProperty(pro, "repairWallEnergyFloor", {
    get(): number {
        return Number(Memory.marketSettings && Memory.marketSettings.repairWallEnergyFloor) || 100000;
    },
    configurable: true,
});

// pro.needRepairWallMap / repairWallApproachPos 在后续分段补全。
pro.needRepairWallMap = pro.needRepairWallMap || {};

export { pro as stationDefense };
