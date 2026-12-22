/**
 * 观测站（原 modules/station_observer.js，global.StationObserver）。
 *
 * 用 observer 轮流看过道房间，把“观测结果”就地写进 Memory（威胁、Invader Core、
 * deposit/powerBank 任务），避免“观测只 1 tick、决策 6 tick”的节拍错位。
 * 观测调度记账收敛到 Memory.observerWatch 扁平 map（短键）省内存。
 */
import { getObserverAvoidRooms } from "../config/rooms";

/** 本 shard 需要回避的观测房间（旧实现写死在模块里，已抽到 config/rooms）。 */
const AVOID_ROOMS = getObserverAvoidRooms();

const pro = {
    stationName: "stationObserver",
    /** observerId -> 普通观测队列。 */
    ObserveRoomQueue: {} as { [observerId: string]: string[] },
    /** observerId -> 优先观测队列。 */
    PriorityObserveRoomQueue: {} as { [observerId: string]: string[] },

    /**
     * 取某房间的观测记账（首次访问时创建）。
     *
     * 只在创建时写 Memory：原来每次调用都无条件赋值（值没变也写），
     * 每 tick 把整份 Memory 标脏加重序列化（P2-10，2026-11-13 batch-2）。
     */
    watchRoom(roomName: string): any {
        let watch = Memory.observerWatch;
        if (!watch) watch = Memory.observerWatch = {};
        return watch[roomName] || (watch[roomName] = {});
    },

    /** 把旧的 Memory.rooms[x].stationObserver 迁到扁平 map，并清理纯 TTL 条目。 */
    migrateWatchMemory(): void {
        if (Memory.observerWatchMigratedV2) return;
        for (const rn in Memory.rooms) {
            const om = Memory.rooms[rn].stationObserver;
            if (om) {
                const w = pro.watchRoom(rn);
                if (om.lastUpdateTime) w.u = om.lastUpdateTime;
                if (om.closedMyRoom) w.c = om.closedMyRoom;
                if (om.closedMyRoomLastUpdate) w.cl = om.closedMyRoomLastUpdate;
                if (om.priorityVisibleTick) w.p = om.priorityVisibleTick;
                if (om.lastPowerBank) w.pb = om.lastPowerBank;
                delete Memory.rooms[rn].stationObserver;
            }
            // 观测遗留条目：非拥有房间若只剩 ttl（和已迁移的 stationObserver），
            // 没有任何业务数据，TTL 巡检却会不断给它续命——整个条目直接清除。
            // 有其它键（structMap、station 数据等）的条目一律保留。
            const roomObj = Game.rooms[rn];
            if (!(roomObj && roomObj.my)
                && !Object.keys(Memory.rooms[rn]).some(k => k !== "ttl" && k !== "stationObserver")) {
                delete Memory.rooms[rn];
            }
        }
        Memory.observerWatchMigratedV2 = true;
    },

    /** 清理过期观测记账。 */
    pruneWatch(checkTimeDelay: number): void {
        const watch = Memory.observerWatch || {};
        for (const rn in watch) {
            const w = watch[rn];
            if (!w || !(w.u || w.cl || w.p || w.pb)) {
                delete watch[rn];
                continue;
            }
            // 观测环内的房间每 ~checkTimeDelay 刷新一次 u；u 长期不刷新说明
            // 已退出观测范围。closedMyRoom 缓存新鲜时保留，避免重复 BFS。
            if ((Game.time - (w.u || 0)) > checkTimeDelay * 3
                && !(w.c && Game.time - (w.cl || 0) < 10000)) delete watch[rn];
        }
    },

    /** 请求观测某房（优先队列优先），返回实际出动的观测者房间名。 */
    requestRoom(roomName: string, preferredObserverRoom?: string, force = false): string | undefined {
        if (Game.rooms[roomName] && !force) return preferredObserverRoom;
        const preferred = preferredObserverRoom && Game.rooms[preferredObserverRoom];
        const observerRoom: any = preferred && preferred.my && preferred.observer
            && Game.map.getRoomLinearDistance(preferred.name, roomName) <= 10
            ? preferred
            : Object.values(Game.rooms)
                .filter((room: any) => room.my && room.observer && Game.map.getRoomLinearDistance(room.name, roomName) <= 10)
                .sort((left: any, right: any) => Game.map.getRoomLinearDistance(left.name, roomName)
                    - Game.map.getRoomLinearDistance(right.name, roomName))[0];
        if (!observerRoom) return;
        const queue = pro.PriorityObserveRoomQueue[observerRoom.observer.id]
            = pro.PriorityObserveRoomQueue[observerRoom.observer.id] || [];
        if (!queue.includes(roomName)) queue.push(roomName);
        return observerRoom.name;
    },

    /** 找 5 格联通范围里最近的、有 observer 的 8 级自家房（缓存 10000 tick）。 */
    getClosedMyRoomName(roomName: string): string | undefined {
        if (AVOID_ROOMS.has(roomName)) return undefined;
        const w = pro.watchRoom(roomName);
        if (Game.time - (w.cl || 0) > 10000) w.c = undefined;
        const closedMyRoom = w.c;
        if (closedMyRoom) {
            if (Game.rooms[closedMyRoom] && Game.rooms[closedMyRoom].my && Game.rooms[closedMyRoom].observer) {
                return closedMyRoom;
            }
        }
        const visited: { [name: string]: any } = { [roomName]: 1 };
        let currentList = [roomName];
        for (let i = 0; i < 5; i++) { // 计算 5 个联通房间内的房子
            const tmpList: string[] = [];
            for (const rn of currentList) {
                const nextNames: string[] = _.values(Game.map.describeExits(rn)).filter((e: any) => !visited[e]);
                for (const nn of nextNames) {
                    tmpList.push(nn);
                    visited[nn] = true;
                    if (Game.rooms[nn] && Game.rooms[nn].my
                        && (Game.rooms[nn].level as number) === 8 && Game.rooms[nn].observer) {
                        w.c = nn;
                        w.cl = Game.time;
                        return nn;
                    }
                }
            }
            currentList = tmpList;
        }
        return undefined;
    },

    /** 5 格联通范围内的全部房间名。 */
    getNearRoom(room: Room): string[] {
        const allRoom: string[] = [];
        const visited: { [name: string]: any } = { [room.name]: 1 };
        let currentList = [room.name];
        for (let i = 0; i < 5; i++) {
            const tmpList: string[] = [];
            for (const rn of currentList) {
                const nextNames: string[] = _.values(Game.map.describeExits(rn)).filter((e: any) => !visited[e]);
                for (const nn of nextNames) {
                    tmpList.push(nn);
                    allRoom.push(nn);
                    visited[nn] = true;
                }
            }
            currentList = tmpList;
        }
        return allRoom;
    },

    /** 目标是否被新手墙围住（附近 25 格内有 constructedWall）。 */
    inNovice(room: Room, Obj: any): boolean {
        if (room.find(FIND_STRUCTURES).find((e: any) => e.structureType === STRUCTURE_WALL)) {
            if ((room.lookForAtArea(LOOK_STRUCTURES, Math.min(Obj.pos.y, 25), Math.min(Obj.pos.x, 25),
                Math.max(Obj.pos.y, 25), Math.max(Obj.pos.x, 25), true) as any[])
                .find((e: any) => e.structure.structureType === STRUCTURE_WALL)) {
                return true;
            }
        }
        return false;
    },

    /** 观测到上一 tick 的目标房：就地刷新威胁/核心/deposit/powerBank 记忆。 */
    observeLastRoom(room: Room): void {
        if (AVOID_ROOMS.has(room.name)) return;
        pro.watchRoom(room.name).u = Game.time;
        // 优先观测只给 **1 tick** 视觉，而 StrategyOuterHarvest 的决策周期是
        // 每 6 tick —— 两个节拍几乎必然错开，观测看到的威胁永远进不了决策。
        // 趁有视野在这里就地刷新威胁记忆（与 roomNeedsDefense 的盲区分支
        // 同一个键），观测到敌人 = 盲区房间也能自动触发"先防守后采运"。
        const hostiles = room.find(FIND_HOSTILE_CREEPS);
        const threats = hostiles.filter((h: any) => !global.StationSources
            || typeof StationSources.outerHostileIsThreat != "function"
            || StationSources.outerHostileIsThreat(h));
        if (threats.length) {
            Memory.rooms[room.name] = Memory.rooms[room.name] || {};
            Memory.rooms[room.name].lastHostileSeen = Game.time;
        }
        // Observer vision may last only one tick, between economy passes.
        if (Memory.rooms[room.name]?.outerRetreat) global.StationSources?.outerRetreatCheck?.(room);
        // Invader Core 记忆：观测只给 1 tick 视野，而外矿策略每 6 tick 才决策，
        // 所以必须**趁有视野时就地刷新**。记两个数：lastSeen（最近看到）与
        // deployAt（下一次成熟时刻）。
        if (global.StrategyOuterHarvest) {
            Memory.rooms[room.name] = Memory.rooms[room.name] || {};
            const core: any = room.find(FIND_STRUCTURES).find((e: any) => e.structureType === STRUCTURE_INVADER_CORE);
            if (core) {
                Memory.rooms[room.name].invaderCore = {
                    lastSeen: Game.time,
                    deployAt: Game.time + (core.ticksToDeploy || 0),
                };
            }
        }
        const deposits: any[] = global.StrategyDeposits && isCpuFeatureEnabled("deposits") ? room.find(FIND_DEPOSITS) : [];
        const powerBanks: any[] = global.StrategyPowerBank && isCpuFeatureEnabled("powerBank")
            ? room.find(FIND_STRUCTURES, { filter: (e: any) => e.structureType === STRUCTURE_POWER_BANK }) : [];
        deposits.filter((e: any) => !pro.inNovice(room, e)).map((e: any) => ({
            id: e.id, x: e.pos.x, y: e.pos.y, disappearTime: Game.time + e.ticksToDecay,
            depositType: e.depositType, lastCooldown: e.lastCooldown,
        })).forEach((data: any) => StrategyDeposits.createOrUpdateDepositMission(room.name, data));
        powerBanks.filter((e: any) => !pro.inNovice(room, e)).map((e: any) => ({
            id: e.id, x: e.pos.x, y: e.pos.y, disappearTime: Game.time + e.ticksToDecay, power: e.power,
            observedHits: e.hits,
        })).forEach((data: any) => StrategyPowerBank.createOrUpdatePowerBankMission(room.name, data));
    },

    /** 每个有 observer 的房间每 tick 调一次：处理上轮观测结果并排下一轮。 */
    obOverRooms(room: Room): void {
        if (!room.observer) return; // 如果没有 ob 就不动
        const stationMemory = room.memory[pro.stationName] = room.memory[pro.stationName] || {};
        const lastRoomName = stationMemory.lastRoomName;
        if (lastRoomName && Game.rooms[lastRoomName]) {
            pro.observeLastRoom(Game.rooms[lastRoomName]);
            delete stationMemory.lastRoomName;
        }
        const watch = room.memory.nodeWatch;
        if (Array.isArray(watch) && watch.length) {
            const intel = room.memory.nodeIntel ||= {};
            for (const name of watch) {
                const seen = Game.rooms[name];
                if (!seen) continue;
                const node = seen.find(FIND_STRUCTURES).find((s: any) => s.structureType === "terminalNode");
                const ruin = !node && seen.find(FIND_RUINS).find((o: any) => o.structure?.structureType === "terminalNode");
                const foes = seen.find(FIND_HOSTILE_CREEPS).filter(c => c.owner?.username !== "lp136"
                    && (c.getActiveBodyparts(ATTACK) || c.getActiveBodyparts(RANGED_ATTACK) || c.getActiveBodyparts(WORK)))
                    .map(c => ({ x: c.pos.x, y: c.pos.y, d: node ? c.pos.getRangeTo(node) : 25 }));
                const prior = intel[name];
                const respawn = ruin ? Game.time + ruin.ticksToDecay
                    : !node && prior?.respawn >= Game.time - 10 ? prior.respawn : undefined;
                intel[name] = {
                    tick: Game.time, owned: !!seen.controller?.owner, node: node?.pos, hits: node?.hits,
                    loss: !!node && prior?.hits > node.hits, respawn,
                    priority: watch.length - watch.indexOf(name), foes,
                };
            }
            // Skip rooms already visible via a post. Leave one turn in
            // four for the existing scout/resource queues.
            if (Game.time % 4) {
                const next = watch.filter(n => !Game.rooms[n]).sort((a, b) => (intel[a]?.tick || 0) - (intel[b]?.tick || 0))[0];
                if (next && room.observer.observeRoom(next) === OK) {
                    stationMemory.lastRoomName = next;
                    return;
                }
            }
        }
        const priorityQueue = pro.PriorityObserveRoomQueue[room.observer.id];
        const regularQueue = pro.ObserveRoomQueue[room.observer.id];
        const isPriorityObservation = priorityQueue && priorityQueue.length;
        const roomName = isPriorityObservation
            ? priorityQueue.shift()
            : regularQueue && regularQueue.length ? regularQueue.shift() : undefined;
        if (roomName) {
            const observeResult = room.observer.observeRoom(roomName);
            if (observeResult === OK && global.StrategyNpcConvoy
                && StrategyNpcConvoy.watches(roomName)) {
                StrategyNpcConvoy.recordObservation(room, roomName, Game.time + 1);
            }
            if (observeResult === OK && isPriorityObservation) {
                pro.watchRoom(roomName).p = Game.time + 1;
            }
            if (observeResult === OK) stationMemory.lastRoomName = roomName;
            else if (isPriorityObservation && !priorityQueue.includes(roomName)) priorityQueue.unshift(roomName);
        }
    },

    /** refreshRoom 里按房间哈希错峰调度：重建观测队列 + 失联矿房情报常亮。 */
    update(room: Room): void {
        if (!room.observer) return; // 如果没有 ob 就不动
        pro.migrateWatchMemory();
        const checkTimeDelay = 31 * 7; // checkTimeDelay tick 更新一次
        if ((Game.time + room.hashCode()) % checkTimeDelay !== 0) return;
        // 邻居清单只在本次调度内使用，不再持久化到观测者房间的 Memory。
        const roomNames = pro.getNearRoom(room);
        const overRoomNames = roomNames.filter(e => e.indexOf("0") > 0); // 过道
        pro.ObserveRoomQueue[room.observer.id] = [];
        for (const rn of overRoomNames) {
            const lastUpdate = Memory.observerWatch?.[rn]?.u || 0;
            if (Game.time - lastUpdate > checkTimeDelay / 2) {
                pro.ObserveRoomQueue[room.observer.id].push(rn);
            }
        }
        // 情报常亮：有 stationSources 记忆但**失联**的外矿房周期性重新排队优先观测。
        // 没有这一步，"袭击→keeper 全灭→失明→威胁记忆过期→房间被遗忘"会进入
        // 死循环，keeper 一只只派进去喂怪。观测刷新 lastHostileSeen / 矿点状态，
        // 让 roomNeedsDefense 的盲区分支持续拿到真实威胁情报。
        for (const rn in Memory.rooms) {
            const rm = Memory.rooms[rn];
            if (!rm.stationSources || Game.rooms[rn]) continue; // 只看失联的矿房
            if (Game.map.getRoomLinearDistance(room.name, rn) > 10) continue;
            const w = pro.watchRoom(rn);
            if (Game.time - (w.sw || 0) < 600) continue; // 每房 600 tick 一次
            w.sw = Game.time;
            if (StationObserver.requestRoom(rn, room.name)) break; // 每个观测者每轮排一个
        }
        pro.pruneWatch(checkTimeDelay);
    },
};

global.StationObserver = pro;

export { pro as stationObserver };
