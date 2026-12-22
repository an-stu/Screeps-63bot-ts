/**
 * 跨 shard 任务队列（原 modules/manager_missions.js，global.ManagerMissions）。
 *
 * 任务结构：{ ttl, func: 处理函数名, data, callBack?: 回调名 }
 * 每 tick 递减 ttl，处理函数返回 true 即视为完成、执行回调并删除任务。
 * 跨 shard 的“使者”用它把动作（生爬/建旗/发货/写内存）投递到目标 shard。
 */

/** 任务默认存活 5000 tick（约 4 小时）。 */
const TTL = 5000;

/** 任务处理函数表（被 crossShard 引用，相当于交叉依赖）。返回值 true=完成。 */
global.missionFunc = {
    test(data: any): boolean {
        log("test        ", data);
        return true;
    },

    setCreepMemory(data: any): boolean {
        const creep = Game.creeps[data.name];
        if (creep) {
            creep.memory = data.memory;
            return true;
        }
        return false;
    },

    /**
     * data: { spawnRoom, targetRoomName, body, role, tasks }
     * raL1 keeper 订单改用 keeperRooms / flagName / nodeSlot / keeperBoosts，从多个 8 级房择优出兵。
     */
    spawnCreepCressShard(data: any): boolean | string | null | undefined {
        // Only opt-in keeper flags share a pool. Never probe trySpawn on a
        // busy room: its spawnFailure would block local roles for this tick.
        if (data.role === "raL1" && Array.isArray(data.keeperRooms)) {
            // A previous order can still be boosting or walking to the
            // portal when the destination shard requests relief again.
            // Acknowledge that order, keeping different flags independent.
            if (data.flagName && Object.values(Game.creeps).some((c: Creep) => {
                const tasks = c.memory?.tasks;
                return c.memory?.role === "raL1" && tasks?.[0]?.id === data.flagName
                    && (tasks[0].nodeSlot || 0) === (data.nodeSlot || 0)
                    && (c.spawning || (c.ticksToLive as number) > 300)
                    && tasks.some((t: any) => t.taskName === "moveCrossShardByPath");
            })) return true;
            const cost = Utils.getBodyEnergyNeed(data.body);
            const choices: any[] = [];
            for (const name of new Set<string>(data.keeperRooms)) {
                const r: any = Game.rooms[name];
                if (!r?.my || r.spawnFailure || r._siege || r._keeperSent || r.controller?.level !== 8) continue;
                const idle = r.spawn.filter((s: any) => !s.spawning && !r.spawnedMap?.[s.id] && s.isActive()).length;
                const energy = r.currentEnergyAvailable ?? r.getEnergyAvailable();
                if (idle < 2 || energy < cost + 2000 || (r.storage?.store.energy || 0) < 30000) continue;
                if (data.keeperBoosts && !StationLab.boostAble(r, data.keeperBoosts)) continue;
                choices.push({ r, idle, energy });
            }
            choices.sort((a, b) => b.idle - a.idle || b.energy - a.energy);
            for (const { r } of choices) {
                const name = StationHive.trySpawn(r, data.targetRoomName, data.body, data.role, data.tasks);
                if (name) {
                    r._keeperSent = true;
                    return name;
                }
            }
            return false;
        }
        const room = Game.rooms[data.spawnRoom];
        if (!room || !room.my) {
            Logger.log("Missions", Game.shard.name + " " + data.spawnRoom + " is not yours");
            return true;
        }
        return StationHive.trySpawn(room, data.targetRoomName, data.body, data.role, data.tasks);
    },

    createSpawnFlagCressShard(data: any): boolean {
        WarTeamFlag.createSpawnFlag(data);
        return true;
    },

    /**
     * 跨 shard claim 成功后，由 target shard 通知出发 shard 摘旗。
     * 旗子已不存在也算完成，避免 mission 在 TTL 内反复重试。
     */
    removeFlag(data: any): boolean {
        const flag = Game.flags[data.name];
        if (flag) flag.remove();
        return true;
    },

    /**
     * 按路径写 Memory：`creeps.xxxx.pos` 或 `creeps.["xxxx"].pos`。
     * 安全写入：不再使用 eval 执行远端可控字符串，并拦截原型链键。
     */
    setMemoryWithPath(data: any): boolean {
        const segments: string[] = [];
        (data.path || "").split(".").forEach((part: string) => {
            const m = part.match(/^\["([^"]+)"\]$/);
            if (m) segments.push(m[1]);
            else if (part) segments.push(part);
        });
        if (!segments.length) return false;
        let node: any = Memory;
        for (let i = 0; i < segments.length - 1; i++) {
            const key = segments[i];
            if (key === "__proto__" || key === "constructor" || key === "prototype") return false;
            if (node[key] === undefined || node[key] === null) node[key] = {};
            node = node[key];
        }
        const last = segments[segments.length - 1];
        if (last === "__proto__" || last === "constructor" || last === "prototype") return false;
        node[last] = data.data;
        return true;
    },

    /** data: { fromRoomName, toRoomName, resType, amount }（二分求可发量后发货）。 */
    sendRes(data: any): boolean {
        const from = Game.rooms[data.fromRoomName];
        if (from && from.my) {
            const terminal = from.terminal;
            if (terminal && terminal.cooldown === 0) {
                const want = Math.min((terminal.store as any)[data.resType], data.amount);
                if (want && (want === data.amount || want >= 3000)) {
                    // Terminal 始终用 energy 支付交易成本。发送 energy 时本体
                    // 和成本共享库存；发送其他资源时只检查独立的 energy 库存。
                    const energy = (terminal.store as any)[RESOURCE_ENERGY] || 0;
                    const affordable = (amount: number): boolean => {
                        const cost = Game.market.calcTransactionCost(amount, data.fromRoomName, data.toRoomName);
                        return data.resType === RESOURCE_ENERGY ? amount + cost <= energy : cost <= energy;
                    };
                    let low = 0;
                    let high = want;
                    while (low < high) {
                        const mid = Math.ceil((low + high) / 2);
                        if (affordable(mid)) low = mid;
                        else high = mid - 1;
                    }
                    const cnt = low;
                    if (cnt && (cnt === data.amount || cnt >= 3000)) {
                        const code = terminal.send(data.resType, cnt, data.toRoomName);
                        if (code === OK) {
                            data.amount -= cnt;
                            if (!data.amount) return true;
                        }
                    }
                }
            }
        }
        return false;
    },
};

/** 任务完成后的回调表（被 crossShard 引用）。 */
global.missionCallBack = {
    testCallBack(data: any): void {
        log("testCallBack", data);
    },

    setFlagMemory(data: any): boolean {
        const flag = Game.flags[data.flagName];
        if (flag) {
            for (const t in data.flagMemory) {
                flag.memory[t] = data.flagMemory[t];
            }
            return true;
        }
        return false;
    },
};

/** 一条跨 shard 任务。 */
interface Mission {
    ttl?: number;
    func: string;
    data: any;
    callBack?: string;
}

const managerMissions = {
    /** 是否是“援建”类任务（需要让 battle spawn 队列让路，延后派发）。 */
    isBuilderAid(mission: Mission | undefined): boolean {
        return mission?.func === "spawnCrossShardBuilder"
            || (mission?.func === "spawnCreepCressShard" && mission.data?.role === "worker");
    },

    /** 执行一条任务；成功则跑回调并删除。 */
    runMission(missions: { [id: string]: Mission }, id: string, mission: Mission): void {
        const handler = (missionFunc as any)[mission.func];
        if (missions[id] !== mission || !handler || !handler(mission.data)) return;
        if (mission.callBack) {
            const callback = (missionCallBack as any)[mission.callBack];
            if (callback) callback(mission.data);
            else Logger.log("Missions", "no callBack name : " + mission.callBack);
        }
        delete missions[id];
    },

    /** 生成任务 id（tick + 自增序号）。 */
    getTaskId(): string {
        const gameAny = Game as any;
        gameAny._mission_cnt = (gameAny._mission_cnt || 0) + 1;
        return Game.time + "_" + gameAny._mission_cnt;
    },

    /** 新增任务（不传 id 时用 tick + 自增序号生成）。 */
    addMission(data: Mission, id?: string): void {
        Memory.missions = Memory.missions || {};
        Memory.missions[id ? id : managerMissions.getTaskId()] = data;
    },

    /** 每 tick 入口：递减 TTL 并派发。 */
    init(): void {
        if (Memory.missions instanceof Array) Memory.missions = {};
        const missions: { [id: string]: Mission } = (Memory.missions = Memory.missions || {});
        if (!Object.keys(missions).length) return;

        Object.entries(missions).forEach(l => {
            const id = l[0];
            const e = l[1];
            HelperError.catchError(() => {
                e.ttl = e.ttl === undefined ? TTL : e.ttl - 1;
                if (!e.ttl) delete missions[id];
                else if (managerMissions.isBuilderAid(e)) StationHive.deferSpawn("aid", () => managerMissions.runMission(missions, id, e));
                else managerMissions.runMission(missions, id, e);
            }, "mission in : " + id);
        });
    },
};

/** 控制台快捷入口：跨 shard 发货。 */
global.sendRes = function (fromRoomName: string, toRoomName: string, resType: ResourceConstant, amount: number): number {
    const data: Mission = { data: { fromRoomName, toRoomName, resType, amount }, func: "sendRes" };
    managerMissions.addMission(data);
    return 0;
};

global.ManagerMissions = managerMissions;

export { managerMissions };
