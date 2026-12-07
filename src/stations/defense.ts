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
/**
 * 引擎真实核弹伤害：中心格 10M、5×5 环 5M（保护目标 = 伤害 × 1.2，由
 * repairTargetForWall 叠加到 RCL 目标上；多弹叠在同一格时自动升到 24M/12M）。
 */
const NUKE_DAMAGE_CENTER = 10000000;
const NUKE_DAMAGE_RING = 5000000;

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




/** 该墙吃到的核弹总伤害（中心格 10M、5×5 环 5M，多弹叠加；不在圈内返回 0）。 */
function nukeDamageOn(wall: any, nukes: any[]): number {
    if (!wall || !wall.pos || !nukes || !nukes.length) return 0;
    let dmg = 0;
    for (const n of nukes) {
        const dist = Math.max(Math.abs(wall.pos.x - n.pos.x), Math.abs(wall.pos.y - n.pos.y));
        if (dist === 0) dmg += NUKE_DAMAGE_CENTER;
        else if (dist <= 2) dmg += NUKE_DAMAGE_RING;
    }
    return dmg;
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

/** 移动被安全区拦截时返回的错误码（兼容旧环境无 ERR_NO_PATH）。 */
function blockedMoveCode(): number {
    return typeof ERR_NO_PATH === "undefined" ? -2 : ERR_NO_PATH;
}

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
    (api as any).nukeDamageOn = nukeDamageOn;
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
        // 用户 2026-12-04：W31N51 在 nuke 存在期间 worker 默认三只
        // （直到不存在 nuke 才回普通规则）。
        if (cfg && roomNukes(room).length) return 3;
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
        // 用户 2026-12-04：不设保护阈值 —— 任一核弹覆盖墙
        // `hits - nuke.damage < 0`（还吃不下一发总伤害）就算抢修中。
        for (const id of map) {
            const w: any = Game.getObjectById(id);
            if (!w || !w.pos) continue;
            const dmg = nukeDamageOn(w, nukes);
            if (dmg && w.hits < dmg) return true;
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

Object.assign(pro, {
    /**
     * 修墙工编制上限。
     *
     * 能量不足 → **一只都不派**（见 repairWallEnergyFloor 的推导）；Rampart work
     * is intentionally sparse near the target. Once a wall reaches the 99.9%
     * maintenance threshold, no replacement is made; the remaining worker
     * expires naturally and a later small deficit starts one new maintenance
     * worker. This avoids permanent repair traffic just to keep RCL8 ramparts
     * near 300M hits.
     */
    getRepairWorkerLimit(room: any): number {
        if (!pro.repairWallAffordable(room)) return 0;
        const energy = room.storage ? (room.storage.store[RESOURCE_ENERGY] || 0) : 0;
        const head = pro.needRepairWallMap[room.name];
        const wall: any = head && Game.getObjectById(head.head());
        const target = pro.wallHitsTarget(room);
        const special = specialDefenseConfig(room);
        if (special) {
            if (!wall || !target) return 1;
            // 核弹抢修期间（核弹墙未达标）：修墙工多两只；upgrader 完全不受影响。
            const nukeExtra = pro.nukeRepairActive(room) ? 2 : 0;
            // 警戒期间 spawn 要同时补 carrier 和修墙工：修墙编制降到 2 只，
            // 其余 spawn 窗口留给 carrier（用户 2026-12-03）。
            if (safeZoneAlertActive(room, room.name)) return 2 + nukeExtra;
            // 用户 2026-12-03：数量走普通公式（缺口大 2 / 平时 1），不再特批 4 只。
            return (wall.hits < target * 0.6 ? 2 : 1) + nukeExtra;
        }
        if (!wall || !target || energy < 1000000) return 1;
        // Two workers are reserved for a material defensive deficit, never
        // merely because the storage is large. Three are construction-only.
        return wall.hits < target * 0.6 ? 2 : 1;
    },

    /**
     * 「本房有墙要修」（生产侧，带能量闸）。
     *
     * ⚠️ 修墙阈值只控制生产、不控制动作（用户 2026-11-07：「要么别 spawn
     * 要么正常工作」）：穷房不许开启修墙战役；已经出生的 worker 只看墙是否
     * 低于目标，storage 中途跌穿也不再打断它。
     */
    needBuildWall(room: any): boolean {
        if (!pro.repairWallAffordable(room)) return false;
        const head = pro.needRepairWallMap[room.name];
        if (!head) return false;
        const wall: any = Game.getObjectById(head.head());
        const target = pro.wallHitsTarget(room);
        return !!(wall && (wall.hits < target * 0.999
            || (isSaveCpu && Game.cpu.bucket > 8000 && (room.level as number) == 8 && wall.hits < pro.HitsCPUSave)));
    },

    /** 动作侧：**没有能量闸**（见 needBuildWall 说明）。 */
    needBuildWallWorkerFree(room: any): boolean {
        const head = pro.needRepairWallMap[room.name];
        if (!head) return false;
        const wall: any = Game.getObjectById(head.head());
        return !!(wall && wall.hits < pro.wallHitsTarget(room));
    },

    /**
     * 修墙站位：优先选 rampart **朝主房一侧**、且在 repair 范围 3 内的格子。
     *
     * 用户 2026-11-30：W31N51 的修墙工从北侧外围绕到 (45,28) 的 rampart，
     * 停在墙外修。moveTo(obj,{range:3}) 只保证距离，不保证方向；这里用
     * storage/controller 作为「主房侧」参照，已经在主房侧的爬不再折腾。
     */
    repairWallApproachPos(creep: any, obj: any): RoomPosition | null {
        if (!creep || !creep.pos || !obj || !obj.pos) return null;
        if (obj.structureType !== STRUCTURE_RAMPART) return null;
        const room = obj.room;
        const base = room && (room.storage && room.storage.pos ? room.storage : room.controller);
        if (!base || !base.pos) return null;
        const safeInfo = safeZoneForCreep(creep);
        const useSafeZone = !!(safeInfo && safeInfo.roomName === obj.pos.roomName
            && safeInfo.cfg && safeInfo.cfg.safeZone && pro.inSafeZone(room, obj.pos));
        const objDist = obj.pos.getRangeTo(base.pos);
        // 已经比墙更靠近主房：就在这一侧修，不再为「换边」乱走。
        if (creep.pos.getRangeTo(base.pos) < objDist
            && (!useSafeZone || creep.pos.getRangeTo(obj.pos) <= 3)) return null;
        const key = obj.id || (obj.pos.roomName + ":" + obj.pos.x + ":" + obj.pos.y);
        const cached = creep.memory && creep.memory.repairWallStand;
        if (cached && cached.key === key) {
            const cachedPos = new RoomPosition(cached.x, cached.y, obj.pos.roomName);
            if (!useSafeZone || (pro.inSafeZone(room, cachedPos) && cachedPos.getRangeTo(base.pos) < objDist)) return cachedPos;
        }
        // 同一面 rampart 允许多只 worker，但站位要错开：避开队友已记住的工作格；
        // 实在没有空位时才允许共用（用户 2026-12-03：尽量不同位置）。
        let taken: Set<string> | null = null;
        try {
            const mateRoom = creep.room && typeof creep.room.creeps === "function" ? creep.room : room;
            if (mateRoom && typeof mateRoom.creeps === "function") {
                taken = new Set<string>();
                for (const mate of mateRoom.creeps("worker", false)) {
                    if (!mate || mate === creep || !mate.memory) continue;
                    const stand = mate.memory.repairWallStand;
                    if (stand && stand.key === key) taken.add(stand.x + ":" + stand.y);
                }
            }
        } catch (e) {
            taken = null;
        }
        let best: RoomPosition | undefined;
        let bestScore = Infinity;
        let fallback: RoomPosition | undefined;
        let fallbackScore = Infinity;
        for (let dx = -3; dx <= 3; dx++) {
            for (let dy = -3; dy <= 3; dy++) {
                if ((!dx && !dy) || Math.max(Math.abs(dx), Math.abs(dy)) > 3) continue;
                const x = obj.pos.x + dx;
                const y = obj.pos.y + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                const pos = new RoomPosition(x, y, obj.pos.roomName);
                if (pos.getRangeTo(base.pos) >= objDist) continue;
                if (useSafeZone && !pro.inSafeZone(room, pos)) continue;
                if (typeof (pos as any).walkable == "function" && !(pos as any).walkable()) continue;
                const score = pos.getRangeTo(base.pos) * 10 + creep.pos.getRangeTo(pos);
                if (taken && taken.has(x + ":" + y)) {
                    if (score < fallbackScore) {
                        fallbackScore = score;
                        fallback = pos;
                    }
                    continue;
                }
                if (score < bestScore) {
                    bestScore = score;
                    best = pos;
                }
            }
        }
        if (!best) best = fallback;
        if (!best) return null;
        if (creep.memory) creep.memory.repairWallStand = { key, x: best.x, y: best.y };
        return best;
    },

    /**
     * 目标不再去重（用户 2026-12-03）：允许几只 worker 同修一面 rampart，
     * 各自保留自己的修墙任务与站位；此前的「同墙只留名字序第一只、其余改派/
     * 等待」会在 W31N51 造成目标每 tick 互换 → 反复横跳。
     */
    repairWallClaim(creep: any, task: any): boolean {
        if (creep && creep.memory && task && task.id) creep.memory.repairWallTarget = task.id;
        return true;
    },

    /**
     * 该墙的修复目标：`对应 RCL 的墙目标 + 本墙吃到的核弹总伤害`（用户 2026-12-04
     * 「减去 nuke.damage 之后仍 > 对应 RCL 需要的 ram，都要修」）。
     * 例：W31 RCL7 目标 29M；中心吃 2 发（20M）⇒ 49M，环 1 发（10M）⇒ 39M。
     */
    repairTargetForWall(room: any, wall: any): number {
        const base = pro.wallHitsTarget(room);
        const nukes = roomNukes(room);
        if (!nukes.length) return base;
        return base + nukeDamageOn(wall, nukes);
    },

    /** needRepairWallMap 里第一面「低于自身修复目标」的墙（map 头可能已达标）。 */
    firstWallNeedingRepair(room: any, margin?: number): any {
        const map = pro.needRepairWallMap[room.name];
        if (!map || !map.length) return undefined;
        const ratio = margin || 1;
        for (let i = 0; i < map.length; i++) {
            const w: any = Game.getObjectById(map[i]);
            if (w && w.hits < pro.repairTargetForWall(room, w) * ratio) return w;
        }
        return undefined;
    },

    /** 生成修墙任务（核弹期按「hits - nuke.damage」优先最危险的墙）。 */
    generatorRepairTask(room: any, creep: any): any[] {
        const map = pro.needRepairWallMap[room.name];
        if (!map || !map.length) return [];
        // 用户 2026-12-04：候选 = `hits < 对应 RCL 目标 + nuke.damage`（每墙各自算），
        // 排序由 `hits - nuke.damage`（全部在途核弹伤害求和）升序决定 —— 核弹墙
        // 扣完伤害仍不足 RCL 需求的，负有效值自然排最前。
        const nukes = roomNukes(room);
        const candidates = (map.map((id: string) => Game.getObjectById(id)) as any[])
            .filter((w: any) => w && w.hits < pro.repairTargetForWall(room, w));
        if (!candidates.length) return [];
        // 修墙目标 = `ram.hits - nuke.damage` 最小的那面；记住的墙若明显不是最小
        // 就切过去，留 25 万滞回，免得两面几乎相等的墙让 worker 每 tick 横跳。
        const eff = (w: any): number => w.hits - nukeDamageOn(w, nukes);
        candidates.sort((a: any, b: any) => eff(a) - eff(b)
            || a.hits - b.hits || String(a.id).localeCompare(String(b.id)));
        const head = candidates[0];
        const current = creep && creep.memory && creep.memory.repairWallTarget;
        let wall = current && candidates.find((w: any) => w.id === current);
        if (wall && eff(wall) > eff(head) + 250000) wall = null;
        if (!wall) wall = head;
        if (creep && creep.memory) creep.memory.repairWallTarget = wall.id;
        return [UtilsTask.task(wall, "repairWall", "registerUsed")];
    },

    /**
     * 建墙/镀金规划：按蓝图补 rampart/wall 工地，8 级后给重要建筑镀金。
     * 每房每 tick 最多放一个工地（created 标记），避免一次把 10 个工地用光。
     */
    update(room: any): void {
        if (!room.memory.structMap) return;
        if (!room.storage) return;
        if (!room.storage.my) return; // 4 级前什么都不做，防不住的
        // 5 级不生成 rampart/wall（也不维护旧 rampart），6 级开始再建墙。
        if ((room.level as number) < 6) {
            delete pro.needRepairWallMap[room.name];
            return;
        }
        let created = false;
        const hasConSite = room.find(FIND_CONSTRUCTION_SITES).length > 0;
        const needRepairs: any[] = [];

        function createWallOrRampart(pos: RoomPosition, structType: string, force = false): any {
            const existing = pos.lookFor(LOOK_STRUCTURES).filter((e: any) => e.structureType == structType).head();
            if (!existing && (force || !hasConSite) && !created) {
                if (OK == pos.createConstructionSite(structType as BuildableStructureConstant)) created = true;
            }
            if (existing) return existing;
            return undefined;
        }

        for (const structs of [STRUCTURE_WALL, STRUCTURE_RAMPART]) {
            if (room.memory.structMap[structs]) {
                needRepairs.push(...Utils.decodePosArray(room.memory.structMap[structs]).map((e: any) =>
                    createWallOrRampart(new RoomPosition(e.x, e.y, room.name), structs)));
            }
        }
        if (created) return;
        needRepairs.push(
            ...room.controller.pos.nearPos(1)
                .filter((e: RoomPosition) => !e.isTerrainWall())
                .map((pos: RoomPosition) => createWallOrRampart(pos, STRUCTURE_RAMPART)));
        if (created) return;

        // 核弹在途：落点 5×5 内的重要建筑（含 lab/factory）立即补 rampart 工地
        // —— 即便本房已有别的工地（常规镀金被 hasConSite 挡住）。同格主体工地
        // （如工厂）建完后，这里下一 tick 自动补上。
        const nukes = room.find(FIND_NUKES);
        if (nukes.length) {
            for (const p of nukeBlastRampartPositions(room, nukes)) {
                if (created) break;
                createWallOrRampart(new RoomPosition(p.x, p.y, room.name), STRUCTURE_RAMPART, true);
            }
            if (created) return;
        }

        // 8 级后开始给东西上镀金。塔保留在镀金清单里（用户 2026-12-04：塔在
        // rampart 下能持续输出，战时防拆价值高，不需要为省维护费牺牲）。
        // 只有「核弹补墙清单」去掉塔。
        const rampartCover = [STRUCTURE_SPAWN, STRUCTURE_TERMINAL, STRUCTURE_STORAGE, STRUCTURE_TOWER,
            STRUCTURE_POWER_SPAWN, STRUCTURE_FACTORY, STRUCTURE_NUKER, STRUCTURE_LAB];
        const coverMap: any = {};
        for (let i = 0; i < rampartCover.length; i++) coverMap[rampartCover[i]] = i + 1;
        if ((room.level as number) >= 7) {
            // 与 Tower.update 共享同一份每 tick 结构扫描缓存（getStructures）。
            needRepairs.push(...room.getStructures().filter((e: any) => coverMap[e.structureType])
                .sort((a: any, b: any) => coverMap[a.structureType] - coverMap[b.structureType])
                .map((e: any) => createWallOrRampart(e.pos, STRUCTURE_RAMPART, true)));
        }

        const flat = needRepairs.flat().filter((e: any) => e);
        const nukeHitsMap: any = {};
        if (nukes.length) {
            flat.forEach((e: any) => nukes.forEach((n: any) => {
                if (e.hits != e.hitsMax) {
                    if (e.pos.isEqualTo(n)) nukeHitsMap[e.id] = (nukeHitsMap[e.id] || 0) + 10000000;
                    else if (e.pos.inRangeTo(n, 3)) nukeHitsMap[e.id] = (nukeHitsMap[e.id] || 0) + 5000000;
                }
            }));
        }
        pro.needRepairWallMap[room.name] = flat
            .sort((a: any, b: any) => a.hits - (nukeHitsMap[a.id] || 0) - b.hits + (nukeHitsMap[b.id] || 0))
            .map((e: any) => e.id);
    },

    /**
     * 安全模式：只有“带 5 个以上 boosted HEAL 的玩家部队 + 本房已有损失”才开。
     * NPC（Invader / Source Keeper）不拆建筑，永不触发；援建中的低级跨片房不自动开。
     */
    checkSafeMode(room: any, hostiles?: any[]): void {
        // 援建中的低级跨 shard 房不自动开 safe mode：invader 不拆建筑，远程援建房
        // 被 NPC 打也不值得消耗 safe mode（用户政策：低 RCL 只援建、少反应）。
        if (Memory.crossShardBuilds && Memory.crossShardBuilds[room.name]) return;
        const hostileList: any[] = hostiles || room.getHostileCreeps();
        let dangerous = false;
        for (const hostile of hostileList) {
            const owner = hostile.owner && hostile.owner.username;
            // NPC（Invader / Source Keeper）不拆建筑，永不触发 safe mode。
            if (owner == "Invader" || owner == "Source Keeper") continue;
            let boostedHeal = 0;
            for (const part of hostile.body) {
                if (part.type == HEAL && part.boost && ++boostedHeal >= 5) {
                    dangerous = true;
                    break;
                }
            }
            if (dangerous) break;
        }
        if (!dangerous) return;
        const MyRuinCnt = room.find(FIND_RUINS, {
            filter: (e: any) => e.structure.owner && e.structure.owner.username == (room.controller.owner && room.controller.owner.username)
                && e.structure.structureType != STRUCTURE_ROAD
                && e.structure.structureType != STRUCTURE_CONTAINER
                && e.structure.structureType != STRUCTURE_RAMPART
                && e.structure.structureType != STRUCTURE_EXTRACTOR
                && e.structure.structureType != STRUCTURE_LINK,
        }).length;
        if (!MyRuinCnt) return;
        room.controller.activateSafeMode();
    },
});

global.StationDefense = pro;

// BetterMove (loaded before prototype_creep) normally serves its cached path and
// calls the engine's captured move() internally. Install the narrow W31 guard
// after it so in-zone civilians use native moveTo with a fresh fenced route, and
// every public move intent is checked once more before it reaches the engine.
if (!(Creep.prototype as any)._w31SafeZoneMoveWrapped) {
    const optimizedMoveTo: any = Creep.prototype.moveTo;
    const cachedMoveTo: any = (Creep.prototype as any).$moveTo;
    const nativeMoveTo: any = (Creep.prototype as any).originMoveTo || optimizedMoveTo;
    const nativeMove: any = Creep.prototype.move;
    const nativePull: any = (Creep.prototype as any).pull;

    function targetPosition(first: any, second: any, third: any, creep: any): any {
        if (typeof first == "number") return { x: first, y: second, roomName: creep.room && creep.room.name };
        return first && (first.pos || first);
    }

    // Memory task objects are plain {x,y,roomName} data, not live RoomObjects.
    // The native moveTo rejects them with "serialized game object" — convert
    // them (and id-only task objects) before crossing the runtime boundary.
    function nativeTarget(first: any, second: any, third: any, creep: any): any {
        const roomName = creep.room && creep.room.name;
        if (typeof first == "number") return new RoomPosition(first, second, roomName);
        if (!first) return first;
        if (first.pos) return first;
        if (Number.isInteger(first.x) && Number.isInteger(first.y)) {
            return new RoomPosition(first.x, first.y, first.roomName || roomName);
        }
        if (first.id && Game.getObjectById) {
            const live = Game.getObjectById(first.id);
            if (live) return live;
        }
        return first;
    }

    function protectedOptions(options: any, info: any, currentRoomName: any, currentPos: any): any {
        const opts = Object.assign({}, options || {});
        const userCostCallback = opts.costCallback;
        opts.costCallback = function (roomName: string, matrix: any): any {
            const result = typeof userCostCallback == "function" ? userCostCallback(roomName, matrix) : matrix;
            if (roomName !== info.roomName || result === false || currentRoomName !== info.roomName) return result;
            const zone = info.cfg.safeZone;
            const fenced = result && result.clone ? result.clone() : new PathFinder.CostMatrix();
            const currentInside = isInZone(info, currentPos);
            for (let y = 0; y < 50; y++) {
                for (let x = 0; x < 50; x++) {
                    const outside = x < zone.minX || x > zone.maxX || y < zone.minY || y > zone.maxY;
                    if (!outside) continue;
                    // Once inside, the whole exterior is forbidden. While
                    // outside in W31, allow the freshly computed anchor route to
                    // detour around obstacles, but price exterior tiles so the
                    // pathfinder prefers inward progress. maxRooms=1 prevents
                    // this trusted route from leaving the room.
                    if (currentInside) fenced.set(x, y, 255);
                    else if (x !== currentPos.x || y !== currentPos.y) {
                        const existing = fenced.get(x, y);
                        if (existing < 255) fenced.set(x, y, Math.max(existing, 20));
                    }
                }
            }
            return fenced;
        };
        opts.reusePath = 0;
        return opts;
    }

    if (typeof nativeMoveTo === "function") {
        (Creep.prototype as any).moveTo = function (this: any, first: any, second: any, third: any): any {
            const info = safeZoneForCreep(this);
            if (!info) return optimizedMoveTo.call(this, first, second, third);

            const currentRoomName = (this.pos && this.pos.roomName) || (this.room && this.room.name);
            const currentInside = currentRoomName === info.roomName && isInZone(info, this.pos);
            const requestedPos = targetPosition(first, second, third, this);
            const requestedInside = requestedPos
                && (requestedPos.roomName || currentRoomName) === info.roomName
                && requestedPos.x >= info.cfg.safeZone.minX && requestedPos.x <= info.cfg.safeZone.maxX
                && requestedPos.y >= info.cfg.safeZone.minY && requestedPos.y <= info.cfg.safeZone.maxY;
            const target = currentInside && requestedInside
                ? nativeTarget(first, second, third, this)
                : safeZoneAnchor(info);
            const inputOptions = typeof first == "number" ? third : second;
            const options = protectedOptions(inputOptions, info, currentRoomName, this.pos);
            if (currentRoomName === info.roomName) options.maxRooms = 1;

            // The prototype optimizer can reuse a cached path whose route was
            // found before the alert. Use its original native entry point and
            // also fence the emitted move() below as defense in depth.
            if (!(Creep.prototype as any).originMoveTo && global.BetterMove
                && global.BetterMove.creepPathCache) {
                const cache = global.BetterMove.creepPathCache[this.name];
                if (cache) {
                    cache.path = undefined;
                    cache.idx = 0;
                }
            }
            const previousAuthorization = this._w31SafeMoveAuthorized;
            this._w31SafeMoveAuthorized = true;
            try {
                return nativeMoveTo.call(this, target, options);
            } finally {
                this._w31SafeMoveAuthorized = previousAuthorization;
            }
        };
    }

    if (typeof cachedMoveTo === "function") {
        // Combat modules intentionally call $moveTo to bypass the ordinary
        // hotfix wrapper. Keep that behavior for them, but not for a civilian
        // whose old cached route could leave W31's protected rectangle.
        (Creep.prototype as any).$moveTo = function (this: any, first: any, second: any, third: any): any {
            if (safeZoneForCreep(this)) return (Creep.prototype as any).moveTo.call(this, first, second, third);
            return cachedMoveTo.call(this, first, second, third);
        };
    }

    if (typeof nativeMove === "function") {
        (Creep.prototype as any).move = function (this: any, direction: number): any {
            const info = safeZoneForCreep(this);
            if (!info) return nativeMove.apply(this, arguments as any);
            const currentRoomName = (this.pos && this.pos.roomName) || (this.room && this.room.name);
            if (currentRoomName !== info.roomName) {
                return this._w31SafeMoveAuthorized ? nativeMove.apply(this, arguments as any) : blockedMoveCode();
            }
            const next = nextRoomPosition(this.pos, direction);
            if (!next) return blockedMoveCode();
            if (isInZone(info, this.pos)) {
                if (!isInZone(info, next)) return blockedMoveCode();
            } else {
                // Outside the box only the moveTo wrapper may authorize a
                // route: it rewrites the goal to the core anchor and limits a
                // same-room retreat to maxRooms=1. Bare direct move() intents
                // must make strict inward progress instead of wandering.
                if (!isInZone(info, next) && !this._w31SafeMoveAuthorized) {
                    const zone = info.cfg.safeZone;
                    const distance = distanceToZone(zone, this.pos);
                    const nextDistance = distanceToZone(zone, next);
                    if (nextDistance >= distance) return blockedMoveCode();
                }
            }
            return nativeMove.apply(this, arguments as any);
        };
    }

    if (typeof nativePull === "function") {
        (Creep.prototype as any).pull = function (this: any, target: any): any {
            const actorInfo = safeZoneForCreep(this);
            const targetInfo = target && safeZoneForCreep(target);
            if (actorInfo || targetInfo) return typeof ERR_BUSY === "undefined" ? -4 : ERR_BUSY;
            return nativePull.call(this, target);
        };
    }
    (Creep.prototype as any)._w31SafeZoneMoveWrapped = true;
}
