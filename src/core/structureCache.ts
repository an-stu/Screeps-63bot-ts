/**
 * 极致建筑缓存 v1.4.3（原作者 Scorpior_gh，原 modules/极致建筑缓存 v1.4.3.js）。
 *
 * 一键呼出房间建筑：`room.spawn` 得数组、`room.nuker` 得对象、`room[RESOURCE_ENERGY]`
 * 得全房 mass_stores 中该资源总量。缓存存在模块内的 `local[roomName]`：
 * 单数建筑存 id，复数建筑存 Set<id>。
 *
 * 【重要】拆建筑会自动从缓存移除，新建建筑必须调用 `room.update()` 才会识别。
 *
 * 另提供：`room.my` / `room.level` 同 tick 缓存、按 tick 复用 `room.getStructures()`
 * 的解析结果、`room[RESOURCE_XXX]` 按房间隔离的资源总量缓存。
 */

/** 可能有多个的类型（缓存为 Set<id>）。 */
const multipleList = new Set<string>([
    STRUCTURE_SPAWN, STRUCTURE_EXTENSION, STRUCTURE_ROAD, STRUCTURE_WALL,
    STRUCTURE_RAMPART, STRUCTURE_KEEPER_LAIR, STRUCTURE_PORTAL, STRUCTURE_LINK,
    STRUCTURE_TOWER, STRUCTURE_LAB, STRUCTURE_CONTAINER, STRUCTURE_POWER_BANK,
]);

/** 房间唯一的类型（缓存为单个 id）。 */
const singleList = new Set<string>([
    STRUCTURE_OBSERVER, STRUCTURE_POWER_SPAWN, STRUCTURE_EXTRACTOR, STRUCTURE_NUKER,
    STRUCTURE_FACTORY, STRUCTURE_INVADER_CORE, LOOK_MINERALS,
]);

/** 通过 lookForAtArea 获取、结果为数组的 LOOK_* 类型。 */
const additionalList = new Set<string>([
    LOOK_SOURCES, LOOK_DEPOSITS, LOOK_CONSTRUCTION_SITES,
]);

/** 每个房间的建筑缓存。 */
const local: { [roomName: string]: any } = {};

/**
 * 每房间每 tick 复用一次 `room.getStructures()` 建立 id→对象映射，
 * 替代多个 getter 对缓存里每个 id 逐个 Game.getObjectById。
 */
function getRoomResolvedStructures(room: any): { [id: string]: any } {
    if (room._structureResolvedTick === Game.time) return room._structureResolved;
    room._structureResolvedTick = Game.time;
    const map: { [id: string]: any } = room._structureResolved = {};
    room.getStructures().forEach((s: any) => { map[s.id] = s; });
    return map;
}

/** 重建某房间的建筑缓存。 */
class Hub {
    [key: string]: any;
    public name: string;
    public mass_stores: Set<string>;

    public constructor(room: any) {
        this.name = room.name;

        const data = _.groupBy(room.getStructures(), (s: any) => s.structureType);
        for (const type in data) {
            if (singleList.has(type)) {
                this[type] = data[type][0].id;
            } else {
                this[type] = new Set(data[type].map((s: any) => s.id));
            }
        }
        for (const type of additionalList) {
            const objects = room.lookForAtArea(type, 1, 1, 49, 49, true);
            if (objects.length) {
                this[type] = new Set(objects.map((o: any) => o[type].id));
            }
        }
        const minerals = room.find(FIND_MINERALS);
        if (minerals.length) {
            this[LOOK_MINERALS] = minerals[0].id;
        }

        this.mass_stores = new Set();
        if (room.storage) this.mass_stores.add(room.storage.id);
        if (room.terminal) this.mass_stores.add(room.terminal.id);
        if (this[STRUCTURE_FACTORY]) this.mass_stores.add(this[STRUCTURE_FACTORY]);
        if (this[STRUCTURE_CONTAINER]) this[STRUCTURE_CONTAINER].forEach((id: string) => this.mass_stores.add(id));

        local[room.name] = this;
    }
}

// room[id]：只有标准 24 位对象 id 才查一次引擎，避免业务代码的 _xxx 临时字段
// 每个都白白调用 getObjectById。
(Room.prototype as any).__proto__ = new Proxy({}, {
    get(cache, id) {
        if (typeof id == "string" && id.length === 24) return Game.getObjectById(id);
        return undefined;
    },
});

// 单数建筑：首次访问解析成对象并挂到 _<type> 上缓存（Room 对象每 tick 重建）。
singleList.forEach(type => {
    const bindstring = "_" + type;
    Object.defineProperty(Room.prototype, type, {
        get(this: any) {
            if (bindstring in this) return this[bindstring];
            const cache = local[this.name] ? local[this.name][type] : new Hub(this)[type];
            return (this[bindstring] = cache ? Game.getObjectById(cache) : undefined);
        },
        set() { /* 只读 */ },
        enumerable: false,
        configurable: true,
    });
});

// 复数建筑：解析为对象数组；已消失的 id 顺手从缓存删除。
multipleList.forEach(type => {
    const bindstring = "_" + type;
    Object.defineProperty(Room.prototype, type, {
        get(this: any) {
            if (bindstring in this) return this[bindstring];
            const cache: Set<string> | undefined = local[this.name] ? local[this.name][type] : new Hub(this)[type];
            this[bindstring] = [];
            if (cache) {
                const resolved = getRoomResolvedStructures(this);
                for (const id of cache) {
                    const o = resolved[id];
                    if (o) this[bindstring].push(o);
                    else cache.delete(id);
                }
            }
            return this[bindstring];
        },
        set() { /* 只读 */ },
        enumerable: false,
        configurable: true,
    });
});

// LOOK_* 类型：每次都走 getObjectById（数量少，且不在引擎的 structure 缓存里）。
additionalList.forEach(type => {
    const bindstring = "_" + type;
    Object.defineProperty(Room.prototype, type, {
        get(this: any) {
            if (bindstring in this) return this[bindstring];
            const cache: Set<string> | undefined = local[this.name] ? local[this.name][type] : new Hub(this)[type];
            this[bindstring] = [];
            if (cache) {
                for (const id of cache) {
                    const o = Game.getObjectById(id);
                    if (o) this[bindstring].push(o);
                    else cache.delete(id);
                }
            }
            return this[bindstring];
        },
        set() { /* 只读 */ },
        enumerable: false,
        configurable: true,
    });
});

/** 手动刷新缓存：不传 type 刷新全部，传 type 只刷新一种（mass_stores 会自动联动）。 */
Room.prototype.update = function (this: any, type?: string): void {
    if (!type || !local[this.name]) {
        new Hub(this);
    } else {
        const cache = local[this.name];
        if (additionalList.has(type)) {
            const objects = this.lookForAtArea(type, 1, 1, 49, 49, true);
            cache[type] = objects.length ? new Set(objects.map((o: any) => o[type].id)) : undefined;
        } else if (type === "mass_stores") {
            this.update(STRUCTURE_CONTAINER);
            this.update(STRUCTURE_FACTORY);
            cache.mass_stores = new Set();
            if (this.storage) cache.mass_stores.add(this.storage.id);
            if (this.terminal) cache.mass_stores.add(this.terminal.id);
            if (this[STRUCTURE_FACTORY]) cache.mass_stores.add(this[STRUCTURE_FACTORY].id);
            if (this[STRUCTURE_CONTAINER].length) {
                this[STRUCTURE_CONTAINER].forEach((cont: any) => cache.mass_stores.add(cont.id));
            }
        } else {
            const objects = this.find(FIND_STRUCTURES, { filter: (s: any) => s.structureType === type });
            if (objects.length) {
                cache[type] = singleList.has(type) ? objects[0].id : new Set(objects.map((s: any) => s.id));
            } else {
                cache[type] = undefined;
            }
        }
    }
};

Object.defineProperty(Room.prototype, "mass_stores", {
    get(this: any) {
        if ("_mass_stores" in this) return this._mass_stores;
        const cache: Set<string> = local[this.name] ? local[this.name].mass_stores : new Hub(this).mass_stores;
        this._mass_stores = [];
        const resolved = getRoomResolvedStructures(this);
        for (const id of cache) {
            const o = resolved[id];
            if (o) this._mass_stores.push(o);
            else cache.delete(id);
        }
        return this._mass_stores;
    },
    set() { /* 只读 */ },
    enumerable: false,
    configurable: true,
});

Object.defineProperty(Room.prototype, "my", {
    get(this: any) {
        // Room 对象每 tick 重建，同 tick 缓存可安全复用；execLastTask 等热路径
        // 每只 creep 每 tick 都会读 room.my，省掉重复的 controller 查询。
        if ("_my" in this) return this._my;
        return (this._my = !!(this.controller && this.controller.my));
    },
    set() { /* 只读 */ },
    enumerable: false,
    configurable: true,
});

Object.defineProperty(Room.prototype, "level", {
    get(this: any) {
        if ("_level" in this) return this._level;
        return (this._level = this.controller ? this.controller.level : undefined);
    },
    set() { /* 只读 */ },
    enumerable: false,
    configurable: true,
});

// 资源总量：room[RESOURCE_XXX] 直接得到 mass_stores 中该资源之和。
for (const type of RESOURCES_ALL) {
    // 缓存必须按房间存放：只存一份 last_fetch_time/sum 时，同一 tick
    // 先读 A 房再读 B 房，B 会直接拿到 A 的数值。
    const reduceSum = (sum: number, s: any): number => sum + s.store[type];
    const roomSumCache: { [roomName: string]: { time: number; sum: number } } = {};
    Object.defineProperty(Room.prototype, type, {
        get(this: any) {
            let entry = roomSumCache[this.name];
            if (!entry || entry.time !== Game.time) {
                entry = roomSumCache[this.name] = { time: Game.time, sum: this.mass_stores.reduce(reduceSum, 0) };
            }
            return entry.sum;
        },
        set(this: any, amount: number) {
            roomSumCache[this.name] = { time: Game.time, sum: amount };
        },
        enumerable: false,
        configurable: true,
    });
}

export {};
