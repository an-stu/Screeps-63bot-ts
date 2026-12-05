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
export { pro as stationDefense };
