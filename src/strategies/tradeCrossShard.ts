/**
 * 跨分片资源倒卖（原 modules/strategy_tradeCrossShard.js，global.StrategyTradeCrossShard；
 * 同时保留历史别名 global.StrategytradeCrossShard）。
 *
 * 每 1000 tick 把自己的库存与价格广播到其他分片（`Memory.trade.<shard>`），
 * 再按各分片的资源差价派 `crossTrade` 爬走 portal 链搬运 —— 只在 shard1/shard2 之间
 * 比较 machine 库存决定方向，其余分片按 prey 名单搬运。
 */

/** portal 缓存（portal 不会移动，全局缓存坐标避免每 tick 全房扫描）。 */
const PORTAL_CACHE: { [key: string]: { found: boolean; x: number; y: number } } = (function (): any {
    const cache: any = (global as any)._portalCache = (global as any)._portalCache || {};
    return cache;
}());

/** 跨分片贸易路线：key 为路径名，path 为经过的 portal 列表（源→目标）。 */
const tradePathData: { [name: string]: any } = {
    "s2-s1-p1": { path: [{ shard: "shard2", roomName: "E20N10", toShard: "shard1", toRoomName: "E20N10" }] },
    "s1-s2-p1": { path: [{ shard: "shard1", roomName: "E20N10", toShard: "shard2", toRoomName: "E20N10" }] },
    "s2-s3-p1": { path: [{ shard: "shard2", roomName: "E20N10", toShard: "shard3", toRoomName: "E20N10" }] },
    "s3-s2-p1": { path: [{ shard: "shard3", roomName: "E20N10", toShard: "shard2", toRoomName: "E20N10" }] },
    "s2-s0-p1": {
        path: [
            { shard: "shard2", roomName: "E20N10", toShard: "shard1", toRoomName: "E20N10" },
            { shard: "shard1", roomName: "E20N10", toShard: "shard0", toRoomName: "E40N10" },
        ],
    },
    "s0-s2-p1": {
        path: [
            { shard: "shard0", roomName: "E40N10", toShard: "shard1", toRoomName: "E20N10" },
            { shard: "shard1", roomName: "E20N10", toShard: "shard2", toRoomName: "E20N10" },
        ],
    },
};
global.tradePathData = tradePathData;

/** 本分片「稀缺 → 需要别人送来」的资源名单（先取这批）。 */
let resList: string[] | null = null;
if (Game.shard.name === "shard0") resList = ["power", "H", "alloy"];
if (Game.shard.name === "shard1") resList = ["H", "reductant"];
if (Game.shard.name === "shard2") resList = ["machine"];
if (Game.shard.name === "shard3") resList = ["power", "H", "condensate"];
/** 本分片「富余 → 可以送出去」的资源名单（后取，避免把稀缺品塞给别人）。 */
let resList2: string[] | null = null;
if (Game.shard.name === "shard0") resList2 = ["L", "Z", "U", "K", "O"];
if (Game.shard.name === "shard1") resList2 = ["O", "H", "L"];
if (Game.shard.name === "shard2") resList2 = ["machine"];
if (Game.shard.name === "shard3") resList2 = ["K", "U"];

/** 沿 portal 链逐段走：到 portal 就提交 cross-shard 记忆再穿过去。 */
Creep.prototype.moveCrossShardByRoomName = function (this: any): void {
    const task = this.lastTask();
    const path = task.path;
    task.index = task.index || 0;
    // 走到哪一段就同步 index（支持从链中间恢复）
    for (let i = 0; i < path.length; i++) {
        const e = path[i];
        if (e.roomName === this.pos.roomName && e.shard === Game.shard.name) task.index = i;
    }
    const current = path[task.index];
    if (task.index === path.length) return this.popTask().execLastTask();

    let pos = new RoomPosition(25, 25, current.roomName);
    if (this.pos.roomName === current.roomName) {
        const cacheKey = current.roomName + ":" + current.toShard + ":" + (current.toRoomName || "");
        let cached = PORTAL_CACHE[cacheKey];
        if (!cached || !cached.found) {
            const tmp: any = this.room.find(FIND_STRUCTURES).find((e: any) => e.structureType === STRUCTURE_PORTAL
                && e.destination.shard === current.toShard
                && (!current.toRoomName || e.destination.room === current.toRoomName));
            PORTAL_CACHE[cacheKey] = { found: !!tmp, x: tmp ? tmp.pos.x : 25, y: tmp ? tmp.pos.y : 25 };
            if (!tmp) Logger.log("TradeXShard", this.name + " moveCrossShardByRoomName path error : " + JSON.stringify(current));
            cached = PORTAL_CACHE[cacheKey];
        }
        if (cached.found) pos = new RoomPosition(cached.x, cached.y, current.roomName);
    }
    if (pos.isNearTo(this)) {
        const portal: any = pos.lookFor(LOOK_STRUCTURES).filter((e: any) => e.structureType === STRUCTURE_PORTAL).head();
        if (portal) task.index += 1;
        // 跨 shard 传送门前先把记忆投递过去（先交换记忆再走路，防止 CPU 用完）
        if (portal && portal.destination && portal.destination.shard) {
            this.submitCrossShardCreepMemory(portal.destination.shard, this.memory);
        }
    }
    this.goTo(pos);
};

/** 装满本片稀缺/富余资源（顺序随机化，避免每趟都先抢同一种）。 */
Creep.prototype.tradeCarryFull = function (this: any): void {
    const task = this.lastTask();
    const targetRoom = Game.rooms[task.roomName];
    if (task.vis) return this.popTask();
    _.shuffle(resList2 as any[]).forEach((e: string) => this.addTask(StationCarry.generatorMassStoreCarry(targetRoom, e, 10000)));
    _.shuffle(resList as any[]).forEach((e: string) => this.addTask(StationCarry.generatorMassStoreCarry(targetRoom, e, 10000)));
    task.vis = true;
};

/** 跨片搬运主逻辑：走到对应分片、按库存差决定装载方向、寿命不足则回收。 */
Creep.prototype.tradeResourceCrossShard = function (this: any): void {
    const task = this.lastTask();
    const data = task.dataList.find((e: any) => e.shard === Game.shard.name);
    if (!data) throw Error("trade shard error : " + Game.shard.name + " " + JSON.stringify(task.dataList));
    const targetRoom = Game.rooms[data.roomName];
    if (!targetRoom || !targetRoom.my) throw Error("trade shard error : " + data.roomName + "not yours");
    if (this.ticksToLive < 500) { // 回收
        this.memory.roomName = targetRoom.name;
        return this.addTask(UtilsTask.taskData("recycleCreep")).execLastTask();
    }
    this.addTask(UtilsTask.taskData("moveCrossShardByRoomName", undefined, global.tradePathData[data.pathName]));
    if (!data.back) {
        this.addTask(UtilsTask.taskData("tradeCarryFull", undefined, data));
    } else {
        // 回程：只往 machine 更少的那一侧搬
        if (this.headTask().id.indexOf("s1") >= 0 || this.headTask().id.indexOf("s0") >= 0) {
            if ((Memory.trade.shard1.store.machine || 0) >= (Memory.trade.shard0.store.machine || 0)
                && this.headTask().id.indexOf("s0") >= 0) {
                this.addTask(UtilsTask.taskData("tradeCarryFull", undefined, data));
            } else if ((Memory.trade.shard1.store.machine || 0) <= (Memory.trade.shard0.store.machine || 0)
                && this.headTask().id.indexOf("s1") >= 0) {
                this.addTask(UtilsTask.taskData("tradeCarryFull", undefined, data));
            }
        }
    }
    this.addTask(UtilsTask.task(Game.rooms[data.roomName].storage, "fillAllTask"));
};

const pro: any = {
    /** 跨片贸易爬体型：16 CARRY + 17×(CARRY+MOVE)，满载 3300。 */
    crossTradeBody: ManagerCreeps.calcBodyPart([[CARRY, 16], [[[CARRY, 1], [MOVE, 1]], 17]] as any),

    /** 按旗派 crossTrade 爬（每 3 tick 一次，本房没有搬运爬时不派）。 */
    execSpawn(flag: any, dataList: any[]): void {
        if ((Game.time + flag.room.hashCode()) % 3 !== 0) return;
        if (flag.room.creeps("carrier").length === 0) return; // 没有搬运的时候不生爬了
        if ((flag.memory.spawnTime || 0) < Game.time) {
            const task = [
                UtilsTask.taskFlag(flag, "tradeResourceCrossShard", undefined, { dataList }),
            ];
            if (StationHive.trySpawn(flag.room, "global", pro.crossTradeBody, "crossTrade", task)) {
                flag.memory.spawnTime = Game.time + 300;
            }
        }
    },

    exec(): void {
        if (!Memory.trade) Memory.trade = {};
        (Object.values(Memory.trade) as any[]).map((e: any) => { if (!e.lastTime) e.lastTime = Game.time; });
        // 每 1000 tick 广播一次本片库存与价格，供其它分片算差价
        if (Game.time % 1000 === 17 && typeof InterShardMemory != "undefined" && Game.shard.name.startsWith("shard")) {
            const all: any = {};
            const addStore = (store: any, b: any): any => {
                for (const v in b) if (b[v] > 0) store[v] = (store[v] || 0) + b[v];
                return store;
            };
            ManagerRooms.getNormalRoom().map((room: any) => {
                if (room.storage) addStore(all, room.storage.store);
                if (room.terminal) addStore(all, room.terminal.store);
            });
            const price: any = {};
            Object.keys(all).forEach((e: string) => {
                const p = StrategyMarketPrice.getResTypeHistory(e);
                if (p > 0) price[e] = p;
            });
            ["shard0", "shard1", "shard2", "shard3"].forEach((shard: string) => {
                ManagerCrossShard.addCrossShardRequest(shard, {
                    func: "setMemoryWithPath",
                    data: {
                        path: "trade." + Game.shard.name,
                        data: {
                            roomCnt: ManagerRooms.getNormalRoom().length,
                            store: all,
                            price,
                        },
                    },
                }, "trade_" + shard);
            });
            pro.lastSendMarket = Game.time;
        }
        // 三条既有贸易线：旗名 + 双向路径
        ManagerFlags.getFlagsByPrefix("trade").forEach((flag: any) => {
            if (flag.name.startsWith("trade_E21N9_s1-s2")) {
                pro.execSpawn(flag, [
                    { pathName: "s1-s2-p1", shard: "shard1", roomName: "E21N9", back: false },
                    { pathName: "s2-s1-p1", shard: "shard2", roomName: "E21N9", back: true },
                ]);
            }
            if (flag.name.startsWith("trade_E19N11_s3-s2")) {
                pro.execSpawn(flag, [
                    { pathName: "s3-s2-p1", shard: "shard3", roomName: "E19N11", back: false },
                    { pathName: "s2-s3-p1", shard: "shard2", roomName: "E21N9", back: true },
                ]);
            }
            if (flag.name.startsWith("trade_E39N9_s0-s2")) {
                pro.execSpawn(flag, [
                    { pathName: "s0-s2-p1", shard: "shard0", roomName: "E39N9", back: false },
                    { pathName: "s2-s0-p1", shard: "shard2", roomName: "E21N9", back: true },
                ]);
            }
        });
    },
};

global.StrategyTradeCrossShard = pro;
// 历史别名：控制台片段/缓存代码可能还在用旧名字
global.StrategytradeCrossShard = pro;

export { pro as strategyTradeCrossShard };
