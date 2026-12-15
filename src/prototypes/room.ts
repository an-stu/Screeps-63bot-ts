/**
 * Room 扩展方法（原 modules/prototype_room.js）。
 *
 * 分包缓存（room.creeps / room.flags）与逐 tick 的战术查询缓存
 * （hostile creeps/structures）都在这里；Room 对象每 tick 重建，
 * 所以这些缓存天然不会跨 tick 失效。
 */

/** 由管理器每 tick 注入本房 creep 列表（省掉全量过滤）。 */
Room.prototype.setCreepsList = function (this: any, list?: Creep[]): void {
    this._creepsList = list || [];
};

/**
 * 取本房 creep，可按 role 过滤、按是否已孵化过滤。
 * 结果缓存在 room 对象上（同 tick 复用）。
 */
Room.prototype.creeps = function (this: any, role?: string, spawned = true): Creep[] {
    if (this._creepsList == null) this._creepsList = [];
    if (role) {
        let creeps = this[role + "_creepsList"];
        if (creeps == null) {
            creeps = this._creepsList.filter((e: Creep) => e.memory.role === role);
            this[role + "_creepsList"] = creeps;
        }
        if (spawned) {
            if (!this[role + "_creepsListSpawned"]) this[role + "_creepsListSpawned"] = creeps.filter((e: Creep) => e.spawning !== true);
            return this[role + "_creepsListSpawned"];
        } else {
            return creeps;
        }
    } else {
        if (spawned) {
            if (!this._creepsListSpawned) this._creepsListSpawned = this._creepsList.filter((e: Creep) => e.spawning !== true);
            return this._creepsListSpawned;
        } else {
            return this._creepsList;
        }
    }
};

/** 由管理器每 tick 注入本房 flag 列表。 */
Room.prototype.setFlagList = function (this: any, list?: Flag[]): void {
    this._flagList = list || [];
};

/** 取本房 flag，可按前缀过滤。 */
Room.prototype.flags = function (this: any, prefix?: string): Flag[] {
    this._flagList = this._flagList || [];
    if (prefix) {
        let flags = this[prefix + "_flagList"];
        if (flags == null) {
            flags = this._flagList.filter((e: Flag) => e.getPrefix() === prefix);
            this[prefix + "_flagList"] = flags;
        }
        return flags;
    }
    return this._flagList;
};

// 逐 tick 的战术查询缓存：tower / safe mode / 队伍代码共享同一次扫描。
// 注意 structure-cache 模块在 Room.prototype 之上放了一个 Proxy，
// 未知字段返回 null，所以必须用 Array.isArray 判断而不是 undefined。
Room.prototype.getHostileCreeps = function (this: any): Creep[] {
    if (!Array.isArray(this._cpuHostileCreepCache)) this._cpuHostileCreepCache = this.find(FIND_HOSTILE_CREEPS);
    return this._cpuHostileCreepCache;
};

Room.prototype.getHostileStructures = function (this: any): Structure[] {
    if (!Array.isArray(this._cpuHostileStructureCache)) this._cpuHostileStructureCache = this.find(FIND_HOSTILE_STRUCTURES);
    return this._cpuHostileStructureCache;
};

/** 由 structure-cache 模块先定义；这里保证 Room 上一定存在导出（防 Proxy 干扰）。 */
Room.prototype.getStructures = function (this: any): Structure[] {
    if (!Array.isArray(this._cpuStructureCache)) this._cpuStructureCache = this.find(FIND_STRUCTURES);
    return this._cpuStructureCache;
};

/** roomName 的伪随机哈希（存到 Memory，避免重复计算）。 */
Room.prototype.hashCode = function (this: Room): number {
    if (this.memory.hashCode) return this.memory.hashCode;
    const hash = Utils.rnd(Utils.hashCode(this.name));
    this.memory.hashCode = hash;
    return hash;
};

/**
 * 降级判定：controller 掉级时 progressTotal 会小于 progress，
 * 或者 extension 数量超过等级上限。
 */
Room.prototype.isDownGrade = function (this: Room): boolean | undefined {
    const controller = this.controller as StructureController;
    if (controller.progressTotal < controller.progress) return true;
    if ((this.extension as any).length > (CONTROLLER_STRUCTURES as any)[this.level as number]) return true;
    return undefined;
};

/** 降级时用现存建筑的实际容量（官方字段在降级期间会滞后）。 */
Room.prototype.getEnergyCapacityAvailable = function (this: any): number {
    if (this.isDownGrade()) {
        return this.extension.filter((e: StructureExtension) => e.isActive()).map((e: StructureExtension) => e.store.getCapacity(RESOURCE_ENERGY)).sum()
            + this.find(FIND_STRUCTURES, { filter: (e: Structure) => e.structureType === STRUCTURE_SPAWN })
                .filter((e: Structure) => e.isActive()).map((e: any) => e.store.getCapacity(RESOURCE_ENERGY)).sum();
    }
    return this.energyCapacityAvailable;
};

/** 降级时用现存建筑的实际能量（官方字段在降级期间会滞后）。 */
Room.prototype.getEnergyAvailable = function (this: any): number {
    if (this.isDownGrade()) {
        return this.extension.filter((e: StructureExtension) => e.isActive()).map((e: StructureExtension) => e.store[RESOURCE_ENERGY]).sum()
            + this.find(FIND_STRUCTURES, { filter: (e: Structure) => e.structureType === STRUCTURE_SPAWN })
                .filter((e: Structure) => e.isActive()).map((e: any) => e.store[RESOURCE_ENERGY]).sum();
    }
    return this.energyAvailable;
};

/** 房间内随机坐标（避开边界）。 */
Room.prototype.randomPosition = function (this: Room): RoomPosition {
    return new RoomPosition(Utils.randomInt(1, 49), Utils.randomInt(1, 49), this.name);
};

/** 所有不可通行的建筑（路/容器/自己的 rampart 除外）。 */
Room.prototype.findUnWalkAbleStructures = function (this: Room): Structure[] {
    return this.find(FIND_STRUCTURES).filter((e: Structure) =>
        e.structureType !== "road" && e.structureType !== "container" && !(e.structureType === "rampart" && this.my));
};
