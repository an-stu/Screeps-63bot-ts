/**
 * 升级站（原 modules/station_upgrade.js，global.StationUpgrade）——第 1 部分。
 *
 * 职责：upgrader 的补员与站位、控制器签名、link/container 取能、降级保护。
 * 本文件先落常量与签名/站位/升级本体，upgradeKeeper 与 exec/update 分轮追加，
 * 全部完成前不挂载。
 */

/** GCL 升级目标上限。 */
const MAX_GCL = 150;
/**
 * upgrader 换代提前量（tick）：剩余寿命必须还够「孵完替补 + 走到 controller 就位」，
 * 否则不再算作有效在岗。房内升级爬不需要跨房路径时间，50 够覆盖孵出来的爬
 * 从 spawn 走到控制器 + 落位选格。
 */
const UPGRADER_REPLACE_PRESPAWN = 50;
const CONTROLLER_SIGN_VERSION = 2;
/** 低库存时只有控制器进入该降级余量内才允许继续孵 upgrader。 */
const UPGRADER_LOW_STOCK_DOWNGRADE_TICKS = 5000;
/**
 * 控制器签名「签不住」时的冷却窗口（tick）。
 *
 * 新生区/保护区里服务器每 tick 把控制器签回系统口吻，客户端 signController()
 * 依然返回 OK。签名是纯装饰，绝不能因此冻结负责签名的爬。窗口到期自动重试
 * 一次：新生区结束后无需人工清 Memory。
 */
const CONTROLLER_SIGN_BLOCK_TICKS = 10000;
/** 控制器签名候选（中文古诗 + 英文诗句，按房间名哈希分配、避免重复）。 */
const CONTROLLER_SIGNS = [
    "明月松间照，清泉石上流。",
    "海上生明月，天涯共此时。",
    "落霞与孤鹜齐飞，秋水共长天一色。",
    "行到水穷处，坐看云起时。",
    "大鹏一日同风起，扶摇直上九万里。",
    "山重水复疑无路，柳暗花明又一村。",
    "长风破浪会有时，直挂云帆济沧海。",
    "星垂平野阔，月涌大江流。",
    "Hope is the thing with feathers.",
    "A thing of beauty is a joy for ever.",
    "To see a World in a Grain of Sand.",
    "The woods are lovely, dark and deep.",
    "I wandered lonely as a cloud.",
    "The Child is father of the Man.",
    "Beauty is truth, truth beauty.",
    "The moon was a ghostly galleon.",
];

/** 升级站对外接口（第 2 部分补全 getUpgradePosition/exec/update）。 */
const pro: any = {
    stationName: "stationUpgrade",
    /** 交通格（避开升级站位），第 2 部分补全。 */
    getTransitTiles(room: any): any {
        return room.memory && room.memory[pro.stationName] ? room.memory[pro.stationName].transitTiles : undefined;
    },
    /** 选升级站位（第 2 部分补全）。 */
    getUpgradePosition(creep: any, obj: any): RoomPosition | undefined {
        void creep; void obj;
        return undefined;
    },
};

/** 字符串哈希（与 Utils.hashCode 不同的 31 进制版本，用于选签名）。 */
function textHash(text: string): number {
    let hash = 0;
    for (let index = 0; index < text.length; index++) hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
    return hash;
}

/** 给房间分配一句签名（同账号内尽量不重复；重复时追加房间名区分）。 */
function controllerSignFor(roomName: string): string {
    const assignments = Memory.controllerSignAssignments = Memory.controllerSignAssignments || {};
    const ownedRooms: string[] = Object.values(Game.rooms).filter(room => room.my).map(room => room.name);
    const current = assignments[roomName];
    const duplicated = current && ownedRooms.some(name => name != roomName && assignments[name] == current);
    if (current && !duplicated && (CONTROLLER_SIGNS.includes(current) || current.endsWith(" · " + roomName))) return current;

    const used = new Set<string>(ownedRooms.filter(name => name != roomName).map(name => assignments[name]).filter(Boolean));
    const start = textHash(roomName) % CONTROLLER_SIGNS.length;
    for (let offset = 0; offset < CONTROLLER_SIGNS.length; offset++) {
        const sign = CONTROLLER_SIGNS[(start + offset) % CONTROLLER_SIGNS.length];
        if (!used.has(sign)) return (assignments[roomName] = sign);
    }
    return (assignments[roomName] = CONTROLLER_SIGNS[start] + " · " + roomName);
}

/** 该格是否是合法的升级站位（在 controller 3 格内、可走、无阻挡建筑）。 */
function isWalkableUpgradePosition(position: any, controller: any): boolean {
    if (!position || position.roomName != controller.pos.roomName || !position.inRangeTo(controller, 3)) return false;
    if (Game.map.getRoomTerrain(position.roomName).get(position.x, position.y) == TERRAIN_MASK_WALL) return false;
    return !position.lookFor(LOOK_STRUCTURES).some((structure: any) =>
        structure.structureType == STRUCTURE_CONTROLLER
        || ((OBSTACLE_OBJECT_TYPES as unknown as string[]).includes(structure.structureType) && structure.structureType != STRUCTURE_RAMPART));
}

/** 本升级站的跨站引用占位（第 2 部分挂到 global）。 */
export type UpgradeApi = typeof pro;

/** 该 creep 当前任务是不是“升级这个 controller”。 */
function isControllerUpgradeTask(creep: any, controller: any): boolean {
    const task = creep.memory.tasks && creep.memory.tasks.last();
    return task && task.id == controller.id && (task.taskName == "upgrade" || task.taskName == "upgradeKeeper");
}

/** 本 tick 的升级站位预约（含交付格/接近格/交通格；按 creep 名稳定分配）。 */
function getUpgradeReservations(room: any, controller: any, delivery: any, approach: any): any {
    if (room._upgradePositionReservations) return room._upgradePositionReservations;
    const reservations: any = {};
    if (delivery) reservations[delivery.x + ":" + delivery.y] = true;
    if (approach) reservations[approach.x + ":" + approach.y] = true;
    const traffic = room.memory?.[pro.stationName]?.transitTiles ? pro.getTransitTiles(room) : undefined;
    if (traffic) for (const key of traffic) reservations[key] = true;
    room.find(FIND_MY_CREEPS).filter((creep: any) => isControllerUpgradeTask(creep, controller))
        .sort((left: any, right: any) => left.name.localeCompare(right.name)).forEach((creep: any) => {
            const data = creep.memory.upgradePosition;
            if (!data || data.controllerId != controller.id) return;
            const position = new RoomPosition(data.x, data.y, room.name);
            const key = position.x + ":" + position.y;
            const structurallyValid = Game.time % 100 != 0 || isWalkableUpgradePosition(position, controller);
            if (position.inRangeTo(controller, 3) && structurallyValid && !reservations[key]) reservations[key] = creep.name;
            else delete creep.memory.upgradePosition;
        });
    room._upgradePositionReservations = reservations;
    return reservations;
}

/** 登记 upgrader（记录出生时间供换代错峰）。 */
Creep.prototype.registerStationUpgrade = function (this: any): void {
    const rm = Memory.rooms[this.memory["roomName"]];
    if (rm && rm[pro.stationName]) {
        const source = rm[pro.stationName];
        if (this.spawning) source["spawnTime"] = Game.time;
        const rmHarList = source["creeps"];
        if (!rmHarList.contains(this.id)) rmHarList.push(this.id);
    }
};

/** 注销 upgrader（回家/退役时）。 */
Creep.prototype.unregisterStationUpgrade = function (this: any): void {
    const rm = Memory.rooms[this.memory["roomName"]];
    if (rm && rm[pro.stationName]) {
        const source = rm[pro.stationName];
        const rmHarList = source["creeps"];
        if (rmHarList.contains(this.id)) source["creeps"] = rmHarList.without(this.id);
    }
};

/**
 * 首次到岗：记录实测 pathTime，并把 spawnTime 重锚到“出壳时刻”。
 *
 * 用户 2026-12-02：pathTime = boost 完成 → 首次到岗，首程去 lab 的路程/等待
 * 不参与；没打过强化的爬直接写出壳 → 首次到岗的时间。
 * 这里坚持**实测**而不是 PathFinder：50×50 寻路一次 0.2~2 CPU，且 15 MOVE/50
 * 部件在沼泽只有 ~0.17 格/tick，路径格数换不成真实用时。
 */
Creep.prototype.concatStationUpgrade = function (this: any): void {
    const rm = Memory.rooms[this.headTask().roomName];
    // 记忆被清/房间刚易主时 station 记忆不存在；data["spawnTime"] 缺失会让
    // pathTime 为 NaN 并写回污染后续判据。三重守卫后才动数据。
    if (rm && rm[pro.stationName] && rm[pro.stationName]["spawnTime"]) {
        const data = rm[pro.stationName];
        const hatchLead = Game.time - data["spawnTime"];
        const start = this.memory.boostDoneTime || data["spawnTime"];
        data["pathTime"] = Math.max(1, Game.time - start);
        data["spawnTime"] -= hatchLead + this.body.length * 3;
    }
};

/** 登记“本 tick 该升级补给点已被占用”。 */
Creep.prototype.registerStationUpgradeCarryInRoom = function (this: any): void {
    const room = Game.rooms[this.memory["roomName"]];
    room.used = room.used || {};
    const id = this.headTask().id;
    room.used[id] = (room.used[id] || 0) + this.getPartCnt(CARRY) * 50;
};

/**
 * 升级本体：到 controller 旁升级；能量不足 50 时从 link/container 取（10 tick 缓存）。
 * 弹栈后必须 return，否则 ttl 分支会再弹一次、误删刚压入的下一个任务。
 */
Creep.prototype.upgrade = function (this: any): void {
    if (this.store[RESOURCE_ENERGY] == 0) {
        this.popTask();
        return;
    }
    const obj: any = this.lastTaskObj();
    const upgradePosition = obj && pro.getUpgradePosition(this, obj);
    const code = this.upgradeController(obj);
    if (code == ERR_NOT_IN_RANGE) {
        if (upgradePosition) this.moveTo(upgradePosition, { range: 0, reusePath: 20, visualizePathStyle: { stroke: "#fffa00" } });
        else this.moveTo(obj, { range: 3, visualizePathStyle: { stroke: "#fffa00" } });
    } else if (upgradePosition && !this.pos.isEqualTo(upgradePosition)) {
        this.moveTo(upgradePosition, { range: 0, reusePath: 20, visualizePathStyle: { stroke: "#fffa00" } });
    }
    if (this.store.getFreeCapacity(RESOURCE_ENERGY) >= 50) {
        // 能量补给点（link/container）几乎不变：缓存 id，10 tick 重扫一次。
        let store: any;
        if (this.memory.upgradeStoreId && (this.memory.upgradeStoreRefresh || 0) > Game.time) {
            store = Game.getObjectById(this.memory.upgradeStoreId);
        }
        if (!store || store.store[RESOURCE_ENERGY] == 0 || (this.memory.upgradeStoreRefresh || 0) <= Game.time) {
            store = this.pos.findInRange(FIND_STRUCTURES, 4, { filter: (e: any) => e.structureType == STRUCTURE_LINK }).head();
            if (!store || store.store[RESOURCE_ENERGY] == 0) {
                store = this.pos.findInRange(FIND_STRUCTURES, 3, {
                    filter: (e: any) => e.structureType == STRUCTURE_CONTAINER && e.store[RESOURCE_ENERGY] > 0,
                }).head();
            }
            this.memory.upgradeStoreId = store ? store.id : undefined;
            this.memory.upgradeStoreRefresh = Game.time + 10;
        }
        if (store && store.store[RESOURCE_ENERGY] > 0) {
            const result = this.withdraw(store, RESOURCE_ENERGY);
            if (result == ERR_NOT_IN_RANGE) {
                this.moveTo(store, { visualizePathStyle: { stroke: "#ffffff" } });
            }
        }
    }
    if (this.store[RESOURCE_ENERGY] == 0 || this.mainRoom().controller.upgradeBlocked) {
        this.popTask();
        this.execLastTask();
        return; // 弹栈后必须返回：继续执行会让 ttl 分支再弹一次，误删刚压入的下一个任务
    }
    if (this.ticksToLive % 300 == 0 && this.room.find(FIND_CONSTRUCTION_SITES).length > 0) { // 有工地则不升级
        this.popTask();
        this.execLastTask();
        return;
    }
    if (this.ticksToLive % 3 == 0) this.memory.dontPullMe = false;
    if (upgradePosition && this.pos.isEqualTo(upgradePosition)) this.memory.dontPullMe = true;
};

// TODO(part2)：upgradeKeeper、exec/update、补员编制、签名与 traffic 将在下一轮追加后挂载。
export { pro as stationUpgrade, controllerSignFor, getUpgradeReservations };
