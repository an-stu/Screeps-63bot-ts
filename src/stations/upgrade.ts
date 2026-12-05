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


/**
 * 常驻 upgrader 主循环：升级、补能、卸强化/回收、交通避让。
 * 无 station 记忆时只做升级本体（记忆被清/房间易主瞬间不炸）。
 */
Creep.prototype.upgradeKeeper = function (this: any): void {
    const obj: any = this.lastTaskObj();
    const mainRoom = this.mainRoom();
    const ms = mainRoom.memory[pro.stationName];
    // 记忆被清/房间易主瞬间 ms 为 undefined：裸取 ms["link"] 抛 TypeError
    // 让整只 upgrader 每 tick 中断。无记忆时只做升级本体。
    if (!ms) {
        const code0 = this.upgradeController(obj);
        if (code0 == ERR_NOT_IN_RANGE) this.moveTo(obj, { range: 3 });
        return;
    }
    // 用户 2026-12-02：卸强化提前量 = pathTime×1.5 + 30；卸完后剩余寿命
    // 超过 pathTime 就回控制器继续升级，否则在 lab 旁自杀（见 station_lab）。
    // 中间的「按容器距离×1.5」提前量（v0.78.428~.478）已撤销。
    if (!this.memory.unboostCheck && this.ticksToLive < (ms.pathTime || 0) * 1.5 + 30) {
        // 用户 2026-11-30：回 lab 前先把身上能量**升级用完**（很快），不要 drop
        // 浪费。能量未空时不置 unboostCheck，继续在本 tick 升级；下一 tick 再判。
        if (this.memory.needUnboost && this.store && this.store[RESOURCE_ENERGY] > 0 && obj) {
            if (this.pos.inRangeTo(obj, 3)) this.upgradeController(obj);
            else this.moveTo(obj, { range: 3 });
            return;
        }
        // An unboost attempt is once per creep. Mark it before handing off:
        // the handler can synchronously resume upgrading if its lab is missing.
        this.memory.unboostCheck = true;
        if (this.memory.needUnboost) {
            this.memory.needUnboost = this.body.filter((part: any) => part.boost).length;
            const tasks = this.memory.needUnboost ? StationLab.generatorUnboostTask(mainRoom) : [];
            if (tasks.length) {
                // 正常情况下上面已把能量升级到 0；升级被控制器阻止等异常时兜底清空。
                if (this.store && this.store[RESOURCE_ENERGY] > 0) this.drop(RESOURCE_ENERGY);
                this.unregisterStationUpgrade();
                this.popTask().addTask(tasks).execLastTask();
                return;
            }
        }
    }

    const link: any = Game.getObjectById(ms["link"]);
    const container: any = Game.getObjectById(ms["container"]);
    const upgradePosition = pro.getUpgradePosition(this, obj, [link, container].filter(Boolean));
    if (obj && this.room.name === mainRoom.name && (ms.transitTiles || ms.deliveryPosition)) {
        const traffic = pro.getTransitTiles(mainRoom);
        const delivery = ms.deliveryPosition && pro.getDeliveryPosition(mainRoom, container);
        if (traffic?.size || delivery) {
            const approach = delivery && pro.getDeliveryApproach(mainRoom, delivery);
            return pro.upgradeWithTraffic(this, obj, upgradePosition, link, container, traffic, delivery, approach);
        }
    }

    // 补给里一格能量都没有、自己又是空手、而且**已经卡住**（引擎判连续 6 tick
    // 调了 moveTo 零位移）⇒ 先让开送货口与走廊待命，别在容器旁边当墙。
    // 只在「已卡住」时生效，正常流动的房间一次都不会触发。
    const supplyEnergy = (link ? link.store[RESOURCE_ENERGY] : 0) + (container ? container.store[RESOURCE_ENERGY] : 0);
    const pinned = this.memory.lastPos && this.memory.lastPos.time >= 6;
    if (!supplyEnergy && pinned && !this.store[RESOURCE_ENERGY]
        && pro.waitOffUpgradeSupply(this, obj, upgradePosition, container, link)) return;

    if (this.store[RESOURCE_ENERGY] > 0) {
        // 存储 <1w 不再阻止升级：总能量闸门已由 main 的 shouldRunCreep(30k/60k) 控制
        const code = this.upgradeController(obj);
        if (code == ERR_NOT_IN_RANGE && (global.taskDispatchThrottle === false || this.ticksToLive % 3 == 0)) {
            if (upgradePosition) this.moveTo(upgradePosition, { range: 0, reusePath: 20 });
            else this.moveTo(obj, { range: 3 });
        }
        if (this.pos.inRangeTo(obj, 3)) {
            if (this.memory.needUnboost === undefined) this.memory.needUnboost = this.body.filter((e: any) => e.boost).length;
            if (!this.memory.concated) {
                this.concatStationUpgrade();
                this.memory.concated = true;
            }
        }
    }

    const carryParts = this.getPartCnt(CARRY);
    const workParts = this.getPartCnt(WORK);
    const containerNotFull = container && container.store.getFreeCapacity(RESOURCE_ENERGY) > carryParts * 100;
    let moved = false;
    if (this.store.getUsedCapacity(RESOURCE_ENERGY) <= workParts * (containerNotFull ? 2000 : 1)) {
        // 如果没满的情况下拿全部的，这样才能快速填满 container
        let isWithdrawLink = false;
        if (link && (link._upgrade_used || 0) <= link.store[RESOURCE_ENERGY] && link.store[RESOURCE_ENERGY] > 0) {
            const result = this.withdraw(link, RESOURCE_ENERGY);
            if (result == ERR_NOT_IN_RANGE) {
                this.moveTo(link, { visualizePathStyle: { stroke: "#ffffff" } });
                moved = true;
            } else {
                link._upgrade_used = (link._upgrade_used || 0) + this.store.getFreeCapacity(RESOURCE_ENERGY);
                isWithdrawLink = true;
            }
        }
        if (isWithdrawLink) {
            if (containerNotFull) this.transfer(container, RESOURCE_ENERGY, carryParts * 50 - workParts * 2);
        } else if (!link || this.store.getUsedCapacity(RESOURCE_ENERGY) <= workParts) {
            const result = container && this.withdraw(container, RESOURCE_ENERGY);
            if (result == ERR_NOT_IN_RANGE) {
                this.moveTo(container, { visualizePathStyle: { stroke: "#ffffff" } });
                moved = true;
            }
        }
    }
    if (!moved && upgradePosition && !this.pos.isEqualTo(upgradePosition)) {
        this.moveTo(upgradePosition, { range: 0, reusePath: 20 });
    } else if (!moved && container && !this.pos.isEqualTo(container) && ms["creeps"].length <= 1) {
        this.moveTo(container);
    }
    if (upgradePosition && this.pos.isEqualTo(upgradePosition)) this.memory.dontPullMe = true;
    if (this.ticksToLive % 7 == 0) {
        // 修理 container
        const wear = this.pos.findInRange(FIND_STRUCTURES, 3, {
            filter: (e: any) => e.structureType == STRUCTURE_CONTAINER && e.hits / e.hitsMax < 0.9,
        }).head();
        if (wear) this.repair(wear);
    }
    if (this.ticksToLive % 2 > 0) this.memory.dontPullMe = !!(upgradePosition && this.pos.isEqualTo(upgradePosition));
};

Object.assign(pro, {
    controllerSignVersion: CONTROLLER_SIGN_VERSION,
    controllerSigns: CONTROLLER_SIGNS,

    getControllerSign(roomName: string): string {
        return controllerSignFor(roomName);
    },

    /**
     * 控制器签名：签不住（新生区/保护区）时进入冷却，绝不冻结负责签名的爬。
     *
     * 判据：**上一 tick 我们签过且拿到 OK、这一 tick 又不是我们的口吻** ⇒ 盖不住，
     * 记一个冷却窗口（默认 10,000 tick）彻底停手。窗口到期会自动重试一次。
     */
    trySignController(creep: any): boolean {
        const room = creep.room;
        const controller = room.controller;
        if (!controller || !room.memory) return false;
        const memory = room.memory;
        if (memory.signBlockedUntil > Game.time) return false;
        const desired = room._controllerSignText || (room._controllerSignText = controllerSignFor(room.name));
        if (controller.sign && controller.sign.username == WHO_AM_I && controller.sign.text == desired) {
            delete memory.signPendingTick;
            delete memory.signBlockedUntil;
            return false;
        }
        if (memory.signPendingTick && Game.time > memory.signPendingTick) {
            delete memory.signPendingTick;
            memory.signBlockedUntil = Game.time + CONTROLLER_SIGN_BLOCK_TICKS;
            if (global.Logger) Logger.warning("Upgrade", "Controller sign does not stick, giving up", room.name, memory.signBlockedUntil);
            return false;
        }
        if (!room._controllerSignerId) {
            const candidates = room.find(FIND_MY_CREEPS).filter((unit: any) => !unit.spawning && unit.getActiveBodyparts(MOVE) > 0);
            candidates.sort((left: any, right: any) => {
                const leftRole = left.memory.role == "upgrader" ? 0 : left.memory.role == "worker" ? 1 : 2;
                const rightRole = right.memory.role == "upgrader" ? 0 : right.memory.role == "worker" ? 1 : 2;
                return leftRole - rightRole || left.pos.getRangeTo(controller) - right.pos.getRangeTo(controller)
                    || left.name.localeCompare(right.name);
            });
            room._controllerSignerId = candidates.length ? candidates[0].id : "none";
        }
        if (room._controllerSignerId != creep.id) return false;
        if (!creep.pos.isNearTo(controller)) {
            creep.moveTo(controller, { range: 1, reusePath: 20, visualizePathStyle: { stroke: "#a78bfa" } });
            return true;
        }
        const result = creep.signController(controller, desired);
        if (result == OK) {
            memory.controllerSignVersion = CONTROLLER_SIGN_VERSION;
            memory.controllerSignText = desired;
            // 记录「签过」的时刻：下一 tick 如果签名又不是我们的口吻，就是盖不住。
            memory.signPendingTick = Game.time;
            Logger.info("Upgrade", "Controller signed", room.name, desired);
        } else if (result != ERR_NOT_IN_RANGE) {
            // 引擎直接拒绝（不在范围内已由上面的 isNearTo 挡掉）⇒ 同样别再反复试。
            memory.signBlockedUntil = Game.time + CONTROLLER_SIGN_BLOCK_TICKS;
        }
        return true;
    },

    /** 校验并返回交付格（贴着 container、可走、无阻挡建筑）。 */
    getDeliveryTile(room: any, cfg: any, adjacent: any): RoomPosition | undefined {
        if (!cfg || !Number.isInteger(cfg.x) || !Number.isInteger(cfg.y) || cfg.x < 1 || cfg.x > 48 || cfg.y < 1 || cfg.y > 48
            || Math.max(Math.abs(cfg.x - adjacent.x), Math.abs(cfg.y - adjacent.y)) !== 1
            || (Game.map.getRoomTerrain(room.name).get(cfg.x, cfg.y) & TERRAIN_MASK_WALL)) return undefined;
        const p = new RoomPosition(cfg.x, cfg.y, room.name);
        if (p.lookFor(LOOK_STRUCTURES).some((s: any) => s.structureType === STRUCTURE_CONTROLLER
            || (s.structureType === STRUCTURE_RAMPART ? !s.my && !s.isPublic
                : (OBSTACLE_OBJECT_TYPES as unknown as string[]).includes(s.structureType)))) return undefined;
        return p;
    },

    /** 可选的送货格：钉在当前 controller container 旁边。 */
    getDeliveryPosition(room: any, target?: any): RoomPosition | undefined {
        const station = room?.memory?.[pro.stationName];
        const cfg = station?.deliveryPosition;
        if (!cfg?.container || cfg.container !== station.container || (target && target.id !== cfg.container)) return undefined;
        // Live Room wrappers may return null for an unset custom property.
        if (room._upgradeDeliveryPosition) return room._upgradeDeliveryPosition;
        const buffer = target || Game.getObjectById(cfg.container);
        if (!buffer?.pos || buffer.structureType !== STRUCTURE_CONTAINER || buffer.pos.roomName !== room.name) return undefined;
        const result = pro.getDeliveryTile(room, cfg, buffer.pos);
        if (result) room._upgradeDeliveryPosition = result;
        return result;
    },

    getDeliveryApproach(room: any, delivery: any): RoomPosition | undefined {
        const cfg = room.memory[pro.stationName]?.deliveryPosition?.approach;
        if (!cfg) return undefined;
        if (room._upgradeDeliveryApproach) return room._upgradeDeliveryApproach;
        const result = pro.getDeliveryTile(room, cfg, delivery);
        if (result) room._upgradeDeliveryApproach = result;
        return result;
    },

    /** 受保护的穿行通道（每个 Room 实例解码一次）。 */
    getTransitTiles(room: any): Set<string> | undefined {
        const packed = room?.memory?.[pro.stationName]?.transitTiles;
        if (typeof packed !== "string" || !packed) return undefined;
        if (!room._upgradeTransitTiles) {
            room._upgradeTransitTiles = new Set(Utils.decodePosArray(packed)
                .filter((p: any) => Number.isInteger(p.x) && Number.isInteger(p.y) && p.x > 0 && p.x < 49 && p.y > 0 && p.y < 49)
                .map((p: any) => p.x + ":" + p.y));
        }
        return room._upgradeTransitTiles;
    },
});

export { pro as stationUpgrade };

Object.assign(pro, {
    /**
     * 带交通通道的升级动作：通道格只能路过补能、不能当固定站位；
     * 取能与移动同 tick 并行；补给不足时把通道让出来。
     */
    upgradeWithTraffic(creep: any, controller: any, stand: any, link: any, container: any,
        traffic: Set<string> | undefined, delivery: any, approach: any): void {
        const pos = creep.pos;
        const memory = creep.memory;
        const onLane = (traffic ? traffic.has(pos.x + ":" + pos.y) : false)
            || (delivery && pos.isEqualTo(delivery)) || (approach && pos.isEqualTo(approach));
        const atStand = stand && pos.isEqualTo(stand);
        const energy = creep.store[RESOURCE_ENERGY];
        const work = creep.getPartCnt(WORK);
        const needEnergy = energy <= work;
        const free = creep.store.getFreeCapacity(RESOURCE_ENERGY);
        const bufferFree = container ? container.store.getFreeCapacity(RESOURCE_ENERGY) : 0;
        const feedBuffer = link && bufferFree > creep.getPartCnt(CARRY) * 100;
        let refillTarget: any;
        let fallbackSupply: any;
        let refillRange = Infinity;
        let withdrew = false;
        if (free > 0 && (needEnergy || feedBuffer)) {
            for (const supply of [link, container]) {
                if (!supply || (supply === container && !needEnergy)) continue;
                const amount = Math.min(free, supply.store[RESOURCE_ENERGY] - (supply._upgrade_used || 0));
                if (!(amount > 0)) continue;
                const range = pos.getRangeTo(supply);
                if (range <= 1) {
                    if (creep.withdraw(supply, RESOURCE_ENERGY, amount) !== OK) continue;
                    supply._upgrade_used = (supply._upgrade_used || 0) + amount;
                    withdrew = true;
                    // A creep already adjacent to both can pass surplus link
                    // energy into the buffer without making a separate trip.
                    if (supply === link && feedBuffer && !onLane && pos.isNearTo(container) && energy > work * 2) {
                        creep.transfer(container, RESOURCE_ENERGY, Math.min(bufferFree, energy - work * 2));
                    }
                    break;
                }
                // If we already have some energy on the lane, return to work
                // instead of crossing it again for a second refill target.
                if (needEnergy && (!onLane || energy === 0)) {
                    if (range < refillRange) {
                        fallbackSupply = refillTarget;
                        refillTarget = supply;
                        refillRange = range;
                    } else {
                        fallbackSupply = supply;
                    }
                }
            }
        }

        const canWorkHere = !onLane && pos.inRangeTo(controller, 3);
        if (canWorkHere && energy > 0) {
            creep.upgradeController(controller);
            if (memory.needUnboost === undefined) memory.needUnboost = creep.body.filter((part: any) => part.boost).length;
            if (!memory.concated) {
                creep.concatStationUpgrade();
                memory.concated = true;
            }
            if (creep.ticksToLive % 7 === 0 && container && container.hits < container.hitsMax * 0.9
                && pos.inRangeTo(container, 3)) creep.repair(container);
        }

        let headingForSupply = false;
        if (!withdrew && refillTarget) {
            const options = { range: 1, reusePath: 12 };
            let move = creep.moveTo(refillTarget, options);
            if (move === ERR_NO_PATH && fallbackSupply) move = creep.moveTo(fallbackSupply, options);
            headingForSupply = move === OK || move === ERR_TIRED;
        }
        if (!headingForSupply && stand && !atStand) {
            // Movement and withdrawal can execute together. Leave the lane
            // immediately on pickup, without waiting for Store to update.
            if (creep.moveTo(stand, { range: 0, reusePath: 20 }) === ERR_NO_PATH && onLane && !creep.fatigue) {
                pro.parkOffControllerLane(creep, traffic, delivery, approach);
            }
        } else if (!headingForSupply && onLane && !creep.fatigue) {
            pro.parkOffControllerLane(creep, traffic, delivery, approach);
        } else if (!headingForSupply && !stand && !canWorkHere && !onLane && energy > 0) {
            creep.moveTo(controller, { range: 3, reusePath: 20 });
        }
        // upgradeController/repair (and movement) can set a swap pin. Only
        // a productive fixed stand is allowed to retain it.
        const stay = !!(!onLane && atStand && !headingForSupply && (energy > 0 || withdrew));
        if (memory.dontPullMe !== stay) memory.dontPullMe = stay;
    },

    /** 让通道上的 carrier 保持可被对穿，空闲时停到通道外。 */
    clearCarrierTraffic(creep: any): boolean {
        const room = creep.room;
        const station = room?.memory?.[pro.stationName];
        if (!room?.my || !room.controller || (!station?.transitTiles && !station?.deliveryPosition)
            || creep.spawning || (creep.memory.role !== "carrier" && creep.memory.role !== "outerHarvestEnergyCarrier")) return false;
        const traffic = pro.getTransitTiles(room);
        const delivery = station.deliveryPosition && pro.getDeliveryPosition(room);
        const approach = delivery && pro.getDeliveryApproach(room, delivery);
        const pos = creep.pos;
        if (!((traffic ? traffic.has(pos.x + ":" + pos.y) : false)
            || (delivery && pos.isEqualTo(delivery)) || (approach && pos.isEqualTo(approach)))) return false;
        if (creep.memory.dontPullMe) creep.memory.dontPullMe = false;
        if (creep.memory.tasks?.length !== 0 || creep.fatigue > 0
            || (creep.memory.role === "outerHarvestEnergyCarrier" && !creep.storeEmpty())) return false;
        return pro.parkOffControllerLane(creep, traffic, delivery, approach);
    },

    /** 把挡在控制器通道上的爬停到旁边空格（优先道路/升级范围内低代价格）。 */
    parkOffControllerLane(creep: any, traffic: Set<string> | undefined, delivery: any, approach: any): boolean {
        const room = creep.room;
        const tileKey = (p: any): string => p.x + ":" + p.y;
        const deliveryKey = delivery && tileKey(delivery);
        const approachKey = approach && tileKey(approach);
        const isLane = (key: string): boolean => (traffic ? traffic.has(key) : false) || key === deliveryKey || key === approachKey;
        const reserved = getUpgradeReservations(room, room.controller, delivery, approach);
        const claimed: Set<string> = room._upgradeTrafficParking || (room._upgradeTrafficParking = new Set());
        const sources = room.source;
        const mineral = room.mineral?.pos;
        const adjacent = (origin: any, onLane: boolean): any => {
            let best: any;
            let score = Infinity;
            const laneSteps: any[] = [];
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    const x = origin.x + dx;
                    const y = origin.y + dy;
                    const key = x + ":" + y;
                    if ((!dx && !dy) || x < 1 || x > 48 || y < 1 || y > 48 || claimed.has(key)) continue;
                    if (onLane) {
                        if (!(traffic ? traffic.has(key) : false) || key === deliveryKey || key === approachKey
                            || (x === creep.pos.x && y === creep.pos.y)) continue;
                    } else if (isLane(key) || reserved[key]) continue;
                    const p = new RoomPosition(x, y, room.name);
                    if (!p.walkable(true) || p.lookFor(LOOK_POWER_CREEPS).length || p.lookFor(LOOK_CONSTRUCTION_SITES).length
                        || sources?.some((s: any) => p.isEqualTo(s.pos)) || (mineral && p.isEqualTo(mineral))) continue;
                    const structures = p.lookFor(LOOK_STRUCTURES);
                    if (structures.some((o: any) => o.structureType === STRUCTURE_CONTAINER)) continue;
                    if (onLane) {
                        laneSteps.push(p);
                    } else {
                        const cost = (structures.some((o: any) => o.structureType === STRUCTURE_ROAD) ? 4 : 0)
                            + (p.inRangeTo(room.controller, 3) ? 1 : 0);
                        if (cost < score) {
                            best = p;
                            score = cost;
                        }
                    }
                }
            }
            return onLane ? laneSteps : best;
        };
        let step = adjacent(creep.pos, false);
        let turnout = step;
        if (!step) {
            // At a one-wide loading point, advance one free lane square only
            // if a free turnout is available beside it. Never start a search.
            for (const next of adjacent(creep.pos, true)) {
                turnout = adjacent(next, false);
                if (turnout) {
                    step = next;
                    break;
                }
            }
        }
        // BetterMove's adjacent range:0 fast path records this step (so a
        // later swap won't overwrite it) without calling PathFinder.
        if (!step || creep.moveTo(step, { range: 0, ignoreCreeps: false }) !== OK) return false;
        claimed.add(tileKey(step));
        claimed.add(tileKey(turnout));
        return true;
    },
});

Object.assign(pro, {
    /**
     * 选升级站位。
     *
     * **只剩一只 upgrader 时优先站到升级容器那一格上**（用户 2026-11-21）：
     * 单人没有站位争抢，站在容器上 withdraw 距离 0（必成），也不用为同时够到
     * link/container 反复挪位。多人才摊开到不同格。
     *
     * 其余情况按「道路惩罚 → 补给不在 1 格内的数量 → 补给距离和 → 容器格惩罚
     * → 路程 → 稳定哈希序」排序；全片只有道路时保留原站位，避免每 tick 重扫。
     */
    getUpgradePosition(creep: any, controller: any, supplyTargets: any[] = []): RoomPosition | undefined {
        if (!controller) return undefined;
        const delivery = creep.room.memory?.[pro.stationName]?.deliveryPosition && pro.getDeliveryPosition(creep.room);
        const approach = delivery && pro.getDeliveryApproach(creep.room, delivery);
        const deliveryKey = delivery && delivery.x + ":" + delivery.y;
        const approachKey = approach && approach.x + ":" + approach.y;
        const traffic = creep.room.memory?.[pro.stationName]?.transitTiles ? pro.getTransitTiles(creep.room) : undefined;
        const reservations = getUpgradeReservations(creep.room, controller, delivery, approach);
        if (typeof creep.room.creeps == "function") {
            const upgraders = creep.room.creeps("upgrader", false).filter((e: any) => e && !e.spawning);
            const container = supplyTargets.find((t: any) => t && t.structureType == STRUCTURE_CONTAINER);
            // 注意取 controller.pos：游戏对象本身没有 x/y，直接传对象会得到 NaN
            const ctrlPos = controller.pos || controller;
            if (upgraders.length <= 1 && container && container.pos && container.pos.getRangeTo(ctrlPos) <= 3) {
                const key = container.pos.x + ":" + container.pos.y;
                if (!(traffic ? traffic.has(key) : false) && (!reservations[key] || reservations[key] == creep.name)) {
                    reservations[key] = creep.name;
                    creep.memory.upgradePosition = { x: container.pos.x, y: container.pos.y, controllerId: controller.id };
                    return container.pos;
                }
            }
        }
        const stored = creep.memory.upgradePosition;
        // 道路格不作为默认站位（用户 2026-11-29）：upgrader 一站就是几百 tick，
        // 站主干道会长期堵路。先记下 storedPosition，候选格算完后再决定：
        // 存在非道路格就换过去；整片候选都只有道路才保留原站位。
        let storedPosition: RoomPosition | undefined;
        if (stored && stored.controllerId == controller.id) {
            const position = new RoomPosition(stored.x, stored.y, creep.room.name);
            const key = position.x + ":" + position.y;
            if (key !== deliveryKey && key !== approachKey && !(traffic ? traffic.has(key) : false) && reservations[key] == creep.name) {
                storedPosition = position;
                if (!position.lookFor(LOOK_STRUCTURES).some((s: any) => s.structureType == STRUCTURE_ROAD)) return position;
            }
        }

        const candidates: any[] = [];
        for (let x = Math.max(1, controller.pos.x - 3); x <= Math.min(48, controller.pos.x + 3); x++) {
            for (let y = Math.max(1, controller.pos.y - 3); y <= Math.min(48, controller.pos.y + 3); y++) {
                const position = new RoomPosition(x, y, creep.room.name);
                const key = x + ":" + y;
                if (key === deliveryKey || key === approachKey || (traffic ? traffic.has(key) : false) || reservations[key]
                    || !isWalkableUpgradePosition(position, controller)) continue;
                const supplyRanges = supplyTargets.map((target: any) => position.getRangeTo(target));
                const supplyPenalty = supplyRanges.filter((range: number) => range > 1).length;
                const supplyRange = supplyRanges.reduce((sum: number, range: number) => sum + range, 0);
                const structures = position.lookFor(LOOK_STRUCTURES);
                // 升级爬默认站非道路格：道路只用于去 link/container 取能量时路过。
                // 容器格是工作格（货车要交付），同等条件下也尽量让开。
                const onRoad = structures.some((structure: any) => structure.structureType == STRUCTURE_ROAD);
                const onContainer = structures.some((structure: any) => structure.structureType == STRUCTURE_CONTAINER);
                candidates.push({
                    position, supplyPenalty, supplyRange,
                    roadPenalty: onRoad ? 1 : 0, containerPenalty: onContainer ? 1 : 0,
                    travel: creep.pos.getRangeTo(position), order: (x * 53 + y * 97 + textHash(creep.name)) % 997,
                });
            }
        }
        candidates.sort((left: any, right: any) => left.roadPenalty - right.roadPenalty
            || left.supplyPenalty - right.supplyPenalty || left.supplyRange - right.supplyRange
            || left.containerPenalty - right.containerPenalty
            || left.travel - right.travel || left.order - right.order);
        if (!candidates.length) {
            if (storedPosition) return storedPosition;
            delete creep.memory.upgradePosition;
            return undefined;
        }
        // 所有候选都是道路时保留原站位，避免每 tick 重扫/改写 memory。
        if (storedPosition && candidates[0].roadPenalty > 0) return storedPosition;
        const selected = candidates[0].position;
        reservations[selected.x + ":" + selected.y] = creep.name;
        creep.memory.upgradePosition = { x: selected.x, y: selected.y, controllerId: controller.id };
        return selected;
    },

    /**
     * 补给空时的「让位待命」（2026-11-29 shard2/E58S26 实测死锁）。
     *
     * 现场：RCL4 房 5 只**空手** upgrader + 1 只载着 585 能量的 carrier 全挤在
     * 控制器西侧那个凹进去的小袋口里；升级容器恒为 0，控制器进度连续 60+ tick
     * 一动不动。
     *
     * 死锁链：容器 0 ⇒ 5 只 upgrader 各自 withdraw 拿 ERR_NOT_IN_RANGE ⇒ 一起
     * 往容器挤；moveTo 默认 ignoreCreeps:true，撞上就靠 trySwap 互相对穿 ——
     * 而引擎不允许两只爬同 tick 互换格子 ⇒ 双方都下指令、双方都不动。堵在
     * (27,37) 的空 upgrader 正好成了 carrier 的墙，能量进不了容器 —— 自锁。
     *
     * 判据只在「已经卡住」时生效（补给里没有任何能量、自己 0 能量、
     * lastPos.time >= 6 连续零位移）；动作是退到控制器 3 格内、不贴补给、
     * 不站道路、没人站的格子待命，并解除 dontPullMe。
     */
    waitOffUpgradeSupply(creep: any, controller: any, stand: any, container: any, link: any): boolean {
        const ctrlPos = controller && (controller.pos || controller);
        if (!creep || !ctrlPos || !creep.pos) return false;
        const supplies = [container, link].filter(Boolean) as any[];
        if (!supplies.length) return false;
        let supplyEnergy = 0;
        for (const target of supplies) supplyEnergy += (target.store && target.store[RESOURCE_ENERGY]) || 0;
        if (supplyEnergy > 0) return false; // 有东西可拿 ⇒ 走正常路径，别干预
        const room = creep.room;
        const keyOf = (x: number, y: number): string => x + ":" + y;
        const usable = (x: number, y: number): boolean => {
            if (x < 1 || x > 48 || y < 1 || y > 48) return false;
            const position = new RoomPosition(x, y, room.name);
            if (!position.inRangeTo(ctrlPos, 3)) return false;
            if (!isWalkableUpgradePosition(position, controller)) return false;
            // 贴着补给 = 占着送货口那圈，还是会把 carrier 挡在外面
            if (supplies.some((target: any) => position.isNearTo(target))) return false;
            // 道路是主子道：待命站上去等于换个地方堵
            if (position.lookFor(LOOK_STRUCTURES).some((structure: any) => structure.structureType == STRUCTURE_ROAD)) return false;
            const occupants = position.lookFor(LOOK_CREEPS);
            return !occupants.some((other: any) => other && other.name != creep.name);
        };
        let target: RoomPosition | undefined;
        const cached = creep.memory.upgradeWaitTile;
        if (cached && cached.controllerId == controller.id && usable(cached.x, cached.y)) {
            target = new RoomPosition(cached.x, cached.y, room.name);
        } else {
            const reserved = getUpgradeReservations(room, controller, undefined, undefined);
            let best: { x: number; y: number } | null = null;
            let bestScore = Infinity;
            for (let dx = -3; dx <= 3; dx++) {
                for (let dy = -3; dy <= 3; dy++) {
                    const x = ctrlPos.x + dx;
                    const y = ctrlPos.y + dy;
                    if (reserved[keyOf(x, y)]) continue; // 别人的升级站位，不去挤
                    if (!usable(x, y)) continue;
                    const score = creep.pos.getRangeTo(new RoomPosition(x, y, room.name)) * 1000
                        + (x * 53 + y * 97 + textHash(creep.name)) % 997;
                    if (score < bestScore) {
                        bestScore = score;
                        best = { x, y };
                    }
                }
            }
            if (!best) {
                // 连一个待命格都排不出来（极端紧凑布局）⇒ 原地不动，别再往补给上挤
                if (creep.memory.dontPullMe) creep.memory.dontPullMe = false;
                return true;
            }
            creep.memory.upgradeWaitTile = { x: best.x, y: best.y, controllerId: controller.id };
            target = new RoomPosition(best.x, best.y, room.name);
        }
        // 待命时不钉住格子：送能量的 carrier 必须能对穿过去
        if (creep.memory.dontPullMe) creep.memory.dontPullMe = false;
        if (!creep.pos.isEqualTo(target)) creep.moveTo(target, { range: 0, reusePath: 10 });
        return true;
    },
});
