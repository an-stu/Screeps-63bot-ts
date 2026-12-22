/**
 * 孵化/能量调度站（原 modules/station_hive.js，global.StationHive）。
 *
 * 职责：把能量分发到 spawn/extension（fillHive 链）、按等级找最近的出兵房、
 * 后台孵化队列（跨房任务不抢本房 spawn）、以及能量丰沛度判定。
 */

const processName = function (): string {
    return randomId();
};

/** 登记本 tick 往 hive 送能量的预约量（含“前置任务数 > 2 时按满载算”的语义）。 */
Creep.prototype.registerStationHiveCarryInRoom = function (this: any): void {
    const room = Game.rooms[this.memory.roomName];
    room.hiveEnergySending = room.hiveEnergySending || 0;
    room.hiveEnergySending += this.memory.tasks.length > 2 ? this.store.getCapacity(RESOURCE_ENERGY) : this.store[RESOURCE_ENERGY];

    if (this.memory.tasks.length >= 2) {
        const id = this.memory.tasks[1].id;
        room.hiveEnergySendingUsed = room.hiveEnergySendingUsed || {};
        room.hiveEnergySendingUsed[id] = true;
    }
};

/**
 * 给 spawn/extension 分发能量。
 *
 * 空载时不能直接弹任务：fillHive 是补给链的**分发环节**，装货环节（carryRes）
 * 一旦先弹掉，整条链就断头 —— carrier 空转在 storage 边上，extension 全空，
 * storage 里几十万能量出不了门。有 storage 就先装货再回来继续分发。
 */
Creep.prototype.fillHive = function (this: any): void {
    if (this.store[RESOURCE_ENERGY] === 0) {
        // 有 storage 就先装货再回来继续分发；storage 真没能量才放弃。
        if (!this.room.storage || this.room.storage.store[RESOURCE_ENERGY] === 0) {
            return this.popTask();
        }
        // 零 CARRY 容量的爬（纯 MOVE 侦察爬 / 纯 WORK 爬）搬不了能量：给它加
        // carryRes 会在那边被 storeFull()（0 容量恒真）立刻弹回来，两边互相
        // execLastTask 直到 RangeError: Maximum call stack size exceeded
        // （实测线上 37 次、CPU 均 32.96、桶从 3280 掉到 73）。直接放弃这条链。
        if (this.store.getCapacity(RESOURCE_ENERGY) === 0) return this.popTask();
        this.addTask(UtilsTask.task(this.room.storage, "carryRes", undefined, { resType: RESOURCE_ENERGY }));
        return this.execLastTask();
    }
    const room = Game.rooms[this.memory.roomName];
    if (!room || this.pos.roomName !== room.name) return this.popTask();
    room.hiveEnergySendingUsed = room.hiveEnergySendingUsed || {};
    // 房间缓存只放缺能建筑；一次循环过滤预约并比较同房 Chebyshev 距离，
    // 保持原有的距离和同距顺序，实际移动仍交给 fillRes。
    if (!room._hiveTargetsCache) {
        room._hiveTargetsCache = (room.spawn as any[]).concat(room.extension as any[]).filter((e: any) => e.store.getFreeCapacity(RESOURCE_ENERGY) > 0);
    }
    const { x, y } = this.pos;
    let target: any;
    let closestRange = Infinity;
    for (const candidate of room._hiveTargetsCache) {
        if (room.hiveEnergySendingUsed[candidate.id]) continue;
        const pos = candidate.pos;
        const range = Math.max(Math.abs(pos.x - x), Math.abs(pos.y - y));
        if (range < closestRange) {
            target = candidate;
            closestRange = range;
        }
    }
    if (target) {
        room.hiveEnergySendingUsed[target.id] = true;
        this.addTask(UtilsTask.task(target, "fillRes", undefined, { resType: RESOURCE_ENERGY }));
        this.execLastTask();
    } else {
        this.popTask();
    }
};

const pro = {
    stationName: "stationHive",

    /** 生成 fillHive 任务并登记预约量。 */
    generatorFillHiveTask(room: any, creep: any): any {
        room.hiveEnergySending = (room.hiveEnergySending || 0) + (creep.store[RESOURCE_ENERGY] > 0
            ? creep.store[RESOURCE_ENERGY] : creep.store.getFreeCapacity(RESOURCE_ENERGY));
        return UtilsTask.task(creep, "fillHive", "registerStationHiveCarryInRoom", { resType: RESOURCE_ENERGY });
    },

    /** hive 是否还缺能量（考虑本 tick 的送能预约与孵化扣减）。 */
    HiveNeedToFill(room: any): boolean {
        // room.hiveEnergySending 是当 tick 房间对象上的预约量，可能尚未初始化。
        // 缺省按 0 处理，否则能量空了但还没有 fillHive 任务时 NaN 比较恒为 false，
        // hive 会永远缺能（E53S21 根因）。
        // 同 tick 孵化会递减 currentEnergyAvailable；Game 的 energyAvailable 快照可能仍是旧值。
        let available = room.energyAvailable;
        if (Number.isFinite(room.currentEnergyAvailable)) available = Math.min(available, room.currentEnergyAvailable);
        return available + (room.hiveEnergySending || 0) < room.energyCapacityAvailable;
    },

    /**
     * 动态能量余量：全局平均能量 + 最低房能量双重滞回。
     * 只有为 true 时才允许 lab 合成、商品买入和工厂高阶生产。
     * 当前门槛：平均 >= 120k 且最低房 >= 40k 开启；平均 < 80k 或最低房 < 20k 关闭。
     */
    isEnergyAbundant(): boolean {
        const gameAny = Game as any;
        if (gameAny._ecoAbundance && gameAny._ecoAbundance.t === Game.time) return gameAny._ecoAbundance.on;
        const rooms: Room[] = (gameAny._coreObjects ? gameAny._coreObjects.rooms : Object.values(Game.rooms))
            // 2026-12-17：重建中的房（safeRecovery，能量必然被工程抽到 0）和还没起
            // Terminal 的低级房（RCL<6，规模本来就小）不该拉低全片的「能量充裕」判定。
            // 现场：shard2 W31N51 重建（0 能量）+ E51S9 RCL4（33k、无 terminal）
            // 让 min < 40k、abundant 长期恒 false ⇒ autoBuy 每 100 tick 停掉全部
            // 非能量买单，商品/矿物采购与高级合成链路一起停摆。
            .filter((r: any) => r.controller && r.controller.my
                && r.terminal && r.terminal.my && !(r.memory && r.memory.safeRecovery));
        let total = 0;
        let min = Infinity;
        let n = 0;
        let low = 0;
        for (const room of rooms) {
            const e = (room.storage ? ((room.storage.store as any)[RESOURCE_ENERGY] || 0) : 0)
                + (room.terminal ? ((room.terminal.store as any)[RESOURCE_ENERGY] || 0) : 0);
            total += e;
            n++;
            if (e < min) min = e;
            if (e < 40000) low++;
        }
        const avg = n ? total / n : 0;
        if (min === Infinity) min = 0;
        const state = Memory.ecoBalance || (Memory.ecoBalance = { abundant: false });
        if (!state.abundant) {
            if (avg >= 120000 && min >= 40000) state.abundant = true;
        } else if (avg < 80000 || min < 20000) {
            state.abundant = false;
        }
        state.t = Game.time;
        state.avg = Math.round(avg);
        state.min = Math.round(min);
        state.low = low;
        gameAny._ecoAbundance = { t: Game.time, on: state.abundant, avg: state.avg, min: state.min, low };
        return state.abundant;
    },

    /**
     * 找最近的、等级足够的出兵房。
     *
     * @param level 目标出兵房的等级（随循环递减到 minLevel）
     * @param minRoomDistinct 同房间数下限（不够则退回路线长度）
     * @param opts.requireSelfSustaining 外派房必须自己养得活（worker+carrier ≥ 1）；
     *        opts.excludeSelf 救援时不允许本房出兵。
     */
    getClosestSpawnRoom(roomName: any, level = 7, minLevel = 4, minRoomDistinct = 10, opts?: any): any {
        roomName = roomName.name || roomName;
        // `requireSelfSustaining`：**外派**的出兵房得先养得活自己（worker + carrier 至少一只）。
        //
        // 2026-11-26 E51S29 实测：RCL6、自己 0 只爬、hive 244/1850、storage 9,456。
        // 它仍被低等级房选作援建出兵房（L6 离得最近），把最后的 244 能量孵成一只
        // 外派 worker ⇒ hive 14/1850、spawnFailure 粘滞、再也生不出 keeper，
        // storage 里的能量又没人搬 ⇒ 整房彻底停摆。
        //
        // **只约束「别的房」**：本房给自己出兵永远合法——低等级房 0 爬时的唯一
        // 出路就是用自己的 spawn 孵。`excludeSelf` 给「救援」用。
        const selfName = roomName;
        const canDonate = (e: any): boolean => {
            if (!opts || !opts.requireSelfSustaining) return true;
            if (e.name === selfName) return !opts.excludeSelf;
            return (e.creeps("worker", false).length + e.creeps("carrier", false).length) > 0;
        };
        if (Game.rooms[roomName] && Game.rooms[roomName].spawn.length > 0
            && (Game.rooms[roomName].level as number) >= level && canDonate(Game.rooms[roomName])) {
            return Game.rooms[roomName];
        }
        const avoidRooms = BetterMove.getAvoidRoomsMap();
        const ops = {
            routeCallback(roomName: string): number {
                if (avoidRooms[roomName]) return Infinity; // 回避这个房间
                return 1;
            },
        };
        let room: any;
        const getDistinct = function (roomName1: string, roomName2: string): any {
            let dist: any = Game.map.getRoomLinearDistance(roomName1, roomName2);
            if (dist < minRoomDistinct) dist = Game.map.findRoute(roomName1, roomName2, ops);
            return dist;
        };
        while (!room && level >= minLevel) {
            // e.spawn 是极致建筑缓存的类型 getter（命中缓存）；
            // e.find(FIND_MY_SPAWNS) 是原生全量扫描，15 房每档 level 扫一遍
            room = _.values(Game.rooms).filter((e: any) => e.my && e.spawn.length && (e.level as number) >= level && canDonate(e))
                .map((e: any) => [e, getDistinct(roomName, e.name)]).filter((e: any) => e[1].length < minRoomDistinct)
                .sort((a: any, b: any) => a[1].length - b[1].length).map((e: any) => e[0]).head();
            level -= 1;
        }
        if (room) return room;
        if (Game.rooms[roomName] && Game.rooms[roomName].spawn.length > 0
            && canDonate(Game.rooms[roomName])) return Game.rooms[roomName];
        return undefined;
    },

    /** 本 tick 可用的空 spawn（受 spawnFailure / spawnedMap 限制）。 */
    spawnAble(room: any): any {
        if (room.spawnFailure) return false;
        if (!room.spawnedMap) room.spawnedMap = {};
        return room.spawn.filter((e: any) => !e.spawning && !room.spawnedMap[e.id]).head();
    },

    /** 后台孵化队列：跨房任务不能抢本房 economy pass 之前的 spawn。 */
    deferSpawn(kind: "rescue" | "aid" | "mineral", run: () => void): void {
        const gameAny = Game as any;
        const queue = gameAny._backgroundSpawnQueue || (gameAny._backgroundSpawnQueue = { rescue: [], aid: [], mineral: [] });
        queue[kind].push(run);
    },

    /** 经济 pass 结束后统一跑后台孵化。 */
    runDeferredSpawns(): void {
        const gameAny = Game as any;
        const queue = gameAny._backgroundSpawnQueue;
        if (!queue) return;
        delete gameAny._backgroundSpawnQueue;
        for (const kind of ["rescue", "aid", "mineral"] as const) {
            for (const run of queue[kind]) HelperError.catchError(run, "spawn:" + kind);
        }
    },

    /** 在某房间孵化一只 creep 并写入 memory；失败返回 null/undefined（区分支付失败）。 */
    trySpawn(room: any, targetRoomName: string, body: any[], role: string, tasks: any[], ops?: any): any {
        if (!room || !room.my) {
            Logger.log("Hive", "room not yours cannot spawn in " + targetRoomName);
            return;
        }
        // Check the actual spawning room even for queued and legacy team orders.
        if (room.memory?.pausePowerBank && (role === "PBer" || role === "PBCarrier"
            || tasks?.some((t: any) => t.taskName === "AttackerPB" || t.taskName === "HealerPB"))) return null;
        if (room.memory?.pauseDeposit && ["harDeposits", "carrierDeposits", "depositDefender", "depositRangedGuard"].includes(role)) return null;
        // 特殊防守房警戒期只允许 carrier/worker/防守爬（用户 2026-12-03）。
        if (global.StationDefense && StationDefense.spawnAllowedDuringAlert
            && !StationDefense.spawnAllowedDuringAlert(room, role)) return null;
        if (!room.spawnedMap) room.spawnedMap = {};
        if (room.spawnFailure) return null;
        // 空体型 = 付不起任何一组（getMiddleLevelWorkerBodyConfig 在余额 < 200 时
        // 返回 []）。spawnCreep([]) 只会回 ERR_INVALID_ARGS，还会把 spawnFailure
        // 置真挡掉本 tick 后面所有正常孵化。按「这一轮不生」处理，不写粘滞标记。
        if (!body || !body.length) return null;
        if (room.currentEnergyAvailable === undefined) room.currentEnergyAvailable = room.getEnergyAvailable(); // 缓存当前的能量
        const gameAny = Game as any;
        gameAny._name_hash = (gameAny._name_hash || 0) + 1; // 防止同一帧冲突名字
        let name: string;
        if (room.controller.owner.username === "6g3y") name = processName();
        else name = LOCAL_SHARD_NAME + "_" + Game.time + "_" + gameAny._name_hash; // shard+Game.time+第几个生的
        const spawnOpts: any = { memory: { role, roomName: targetRoomName, tasks } };
        if (ops) for (const t in ops) spawnOpts[t] = ops[t];
        const spend = Utils.getBodyEnergyNeed(body);
        if (room.currentEnergyAvailable < spend) {
            room.spawnFailure = true;
            return undefined;
        }
        const idle = (e: any): boolean => !e.spawning && !room.spawnedMap[e.id] && ((room.level as number) === 8 || e.isActive());
        let spawn = room.spawn.find(idle);
        if (spawn && room.name === "W31N55" && Game.shard?.name === "shard3") {
            let best = 0;
            for (const s of room.spawn as any[]) {
                if (!idle(s)) continue;
                const buff = s.effects?.find((e: any) => (e.effect ?? e.power) === PWR_OPERATE_SPAWN
                    && e.ticksRemaining > 0);
                if (buff?.level > best) { spawn = s; best = buff.level; }
            }
        }
        if (!spawn) {
            room.spawnFailure = true;
            return undefined;
        }
        const code = spawn.spawnCreep(body, name, spawnOpts);
        if (code === OK) {
            room.spawnedMap[spawn.id] = 1;
            room.currentEnergyAvailable -= spend;
            return name;
        }
        room.spawnFailure = true;
        return null;
    },

    /**
     * 孵化格腾位（用户 2026-12-06，shard2 E51S29）：
     * 引擎 `_born-creep` 要求 spawn 8 邻格至少一个能放 creep —— 非墙、
     * 非 OBSTACLE 建筑、且没有 creep 站着。蓝图把 extension 贴着 spawn、上方
     * 还是墙时只剩 1~2 条路格可用；原地修墙的 worker、排队补能的 carrier 会把
     * 这仅有的格子占死，spawn 每 tick 重试却永远放不出 creep。
     * 在 creep 任务执行之后运行：把挡住孵化格的己方爬挪到相邻空位。
     */
    rescueWaitingSpawns(rooms: any[]): void {
        for (const room of rooms || []) {
            if (!room || !room.my || !room.spawn) continue;
            let waiting: any = null;
            for (const spawn of room.spawn as any[]) {
                if (spawn.spawning && spawn.spawning.remainingTime <= 0) { waiting = spawn; break; }
            }
            if (!waiting) continue;
            if (room._spawnHatchRescueTick === Game.time) continue;
            room._spawnHatchRescueTick = Game.time;
            const terrain = room.getTerrain();
            const blocked: any[] = [];
            let free = 0;
            const openTile = (x: number, y: number): boolean => {
                if (x < 1 || x > 48 || y < 1 || y > 48) return false;
                if (terrain.get(x, y) & TERRAIN_MASK_WALL) return false;
                const structures = room.lookForAt(LOOK_STRUCTURES, x, y) || [];
                if (structures.some((s: any) => s.structureType !== STRUCTURE_ROAD
                    && OBSTACLE_OBJECT_TYPES.includes(s.structureType))) return false;
                return !(room.lookForAt(LOOK_CREEPS, x, y) || []).length;
            };
            for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = waiting.pos.x + dx; const y = waiting.pos.y + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                if (terrain.get(x, y) & TERRAIN_MASK_WALL) continue;
                const structures = room.lookForAt(LOOK_STRUCTURES, x, y) || [];
                if (structures.some((s: any) => s.structureType !== STRUCTURE_ROAD
                    && OBSTACLE_OBJECT_TYPES.includes(s.structureType))) continue;
                const creeps = room.lookForAt(LOOK_CREEPS, x, y) || [];
                if (!creeps.length) { free++; continue; }
                blocked.push({ x, y, creep: creeps[0] });
            }
            if (free || !blocked.length) continue;
            const DIRS = [[8, 1, 2], [7, 0, 3], [6, 5, 4]];
            for (const tile of blocked) {
                const creep: any = tile.creep;
                if (!creep || !creep.my || creep.spawning) continue;
                let moved = false;
                for (let dx = -1; dx <= 1 && !moved; dx++) for (let dy = -1; dy <= 1 && !moved; dy++) {
                    if (!dx && !dy) continue;
                    if (!openTile(tile.x + dx, tile.y + dy)) continue;
                    creep.move(DIRS[dy + 1][dx + 1]);
                    moved = true;
                }
                if (moved) break;
            }
        }
    },

    update(room: Room): void {
        void room;
    },
};

global.StationHive = pro;

export { pro as stationHive };
