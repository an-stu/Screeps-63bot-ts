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
    const room = this.room || Game.rooms[this.memory.roomName];
    if (!room || this.pos.roomName !== room.name) return this.popTask();
    room.hiveEnergySendingUsed = room.hiveEnergySendingUsed || {};
    if (this.store.getCapacity(RESOURCE_ENERGY) === 0) return this.popTask();

    // 单帧迭代状态机：本帧内直接完成 storage 取能与邻近 spawn/extension 分发，
    // 不再 push fillRes/carryRes 后递归 execLastTask（每填 1 个 ext 深度 +2，填约 4 个
    // 就会撞 TASK_EXEC_MAX_DEPTH=10 被守卫连弹任务甚至清空 memory.tasks，导致 hive 永远填不满）。
    for (let step = 0; step < 80; step++) {
        if (this.store[RESOURCE_ENERGY] > 0) {
            const { x, y } = this.pos;
            let target: any;
            let closestRange = Infinity;
            for (const candidate of (room.spawn || []).concat(room.extension || [])) {
                if (!candidate || !candidate.store || room.hiveEnergySendingUsed[candidate.id]) continue;
                if ((candidate.store.getFreeCapacity(RESOURCE_ENERGY) || 0) <= 0) continue;
                const range = Math.max(Math.abs(candidate.pos.x - x), Math.abs(candidate.pos.y - y));
                if (range < closestRange) { target = candidate; closestRange = range; }
            }
            if (!target) return this.popTask();
            if (!this.pos.isNearTo(target)) {
                room.hiveEnergySendingUsed[target.id] = true;
                this.moveTo(target, { reusePath: 20 });
                return; // fillHive 留在栈顶，下 tick 继续分发
            }
            const free = target.store.getFreeCapacity(RESOURCE_ENERGY) || 0;
            if (free <= 0) { room.hiveEnergySendingUsed[target.id] = true; continue; }
            const amt = Math.min(this.store[RESOURCE_ENERGY], free);
            const code = this.transfer(target, RESOURCE_ENERGY, amt);
            if (code === OK) {
                this.store[RESOURCE_ENERGY] -= amt;
                target.store[RESOURCE_ENERGY] = (target.store[RESOURCE_ENERGY] || 0) + amt;
                continue;
            }
            if (code === ERR_NOT_IN_RANGE) { this.moveTo(target, { reusePath: 20 }); return; }
            return this.popTask();
        }

        // 空手：直接从 storage 取能（storage 无货时退 terminal），不叠 carryRes 任务层
        let storage = this.room.storage || room.storage;
        if (!storage || (storage.store[RESOURCE_ENERGY] || 0) <= 0) {
            const term = this.room.terminal || room.terminal;
            storage = term && (term.store[RESOURCE_ENERGY] || 0) > 0 ? term : undefined;
        }
        if (!storage) return this.popTask();
        if (!this.pos.isNearTo(storage)) {
            this.moveTo(storage, { reusePath: 20 });
            return; // fillHive 留在栈顶，下 tick 取货
        }
        const amt = Math.min(this.store.getFreeCapacity(RESOURCE_ENERGY), storage.store[RESOURCE_ENERGY]);
        if (amt <= 0) return this.popTask();
        const code = this.withdraw(storage, RESOURCE_ENERGY, amt);
        if (code !== OK) return;
        this.store[RESOURCE_ENERGY] = (this.store[RESOURCE_ENERGY] || 0) + amt;
        storage.store[RESOURCE_ENERGY] -= amt;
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
        const DIR_FROM_DELTA: { [k: string]: number } = {
            "0,-1": TOP, "1,-1": TOP_RIGHT, "1,0": RIGHT, "1,1": BOTTOM_RIGHT,
            "0,1": BOTTOM, "-1,1": BOTTOM_LEFT, "-1,0": LEFT, "-1,-1": TOP_LEFT,
        };
        const betterMove: any = (global as any).BetterMove;
        const nativeMove = (c: any, dir: number) => {
            if (betterMove && typeof betterMove.moveNative === "function") betterMove.moveNative(c, dir);
            else c.move(dir);
        };

        for (const room of rooms || []) {
            if (!room || !room.my || !room.spawn) continue;
            // 提前到 remainingTime <= 3 检查：出爬格全满时提前腾位，不再等到 remainingTime 0 卡死才救。
            const targets = (room.spawn as any[]).filter((s: any) =>
                s.spawning && typeof s.spawning.remainingTime === "number" && s.spawning.remainingTime <= 3);
            if (!targets.length || room._spawnHatchRescueTick === Game.time) continue;
            room._spawnHatchRescueTick = Game.time;

            const terrain = room.getTerrain();
            const walkable = (x: number, y: number): boolean => {
                if (x < 1 || x > 48 || y < 1 || y > 48) return false;
                if (terrain.get(x, y) & TERRAIN_MASK_WALL) return false;
                const structures = room.lookForAt(LOOK_STRUCTURES, x, y) || [];
                return !structures.some((s: any) => s.structureType !== STRUCTURE_ROAD
                    && OBSTACLE_OBJECT_TYPES.includes(s.structureType));
            };
            // 全房 spawn 的 hatch 邻格集合（尽量不把救援链终点停到别的 spawn 出口格上）。
            const hatchSet = new Set<number>();
            for (const sp of room.spawn as any[]) {
                for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
                    if (!dx && !dy) continue;
                    const hx = sp.pos.x + dx, hy = sp.pos.y + dy;
                    if (walkable(hx, hy)) hatchSet.add(hx * 50 + hy);
                }
            }

            const chainToFreeTile = (sx: number, sy: number, avoidHatch: boolean, claimed: Set<number>) => {
                const startKey = sx * 50 + sy;
                const visited = new Map<number, { x: number, y: number, prev: number, d: number }>();
                visited.set(startKey, { x: sx, y: sy, prev: -1, d: 0 });
                const queue = [{ x: sx, y: sy }];
                let qi = 0, expanded = 0;
                while (qi < queue.length && expanded < 90) {
                    const cur = queue[qi++];
                    const curInfo = visited.get(cur.x * 50 + cur.y)!;
                    if (curInfo.d >= 5) continue;
                    expanded++;
                    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
                        if (!dx && !dy) continue;
                        const nx = cur.x + dx, ny = cur.y + dy;
                        const key = nx * 50 + ny;
                        if (visited.has(key) || !walkable(nx, ny)) continue;
                        const crs = room.lookForAt(LOOK_CREEPS, nx, ny) || [];
                        // 链中间格只能有自家可动爬（不能穿过非己爬/孵化中爬），终点要求无爬。
                        if (crs.some((c: any) => !c.my || c.spawning)) continue;
                        visited.set(key, { x: nx, y: ny, prev: cur.x * 50 + cur.y, d: curInfo.d + 1 });
                        if (!crs.length) {
                            if (claimed.has(key)) continue;
                            if (avoidHatch && hatchSet.has(key)) continue;
                            // 重建路径 [start, ..., target]
                            const path: any[] = [];
                            let pk = key;
                            while (pk !== -1) {
                                const nd = visited.get(pk)!;
                                path.push({ x: nd.x, y: nd.y });
                                pk = nd.prev;
                            }
                            path.reverse();
                            return { path, targetKey: key };
                        }
                        queue.push({ x: nx, y: ny });
                    }
                }
                return null;
            };

            const claimed = new Set<number>();
            let freedTotal = 0;
            for (const waiting of targets) {
                if (freedTotal >= 3) break;
                const blocked: number[] = [];
                let free = 0;
                for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
                    if (!dx && !dy) continue;
                    const x = waiting.pos.x + dx, y = waiting.pos.y + dy;
                    if (!walkable(x, y)) continue;
                    if ((room.lookForAt(LOOK_CREEPS, x, y) || []).length) blocked.push(x * 50 + y);
                    else free++;
                }
                if (free > 0 || !blocked.length) continue;
                for (const bKey of blocked) {
                    const bx = Math.floor(bKey / 50), by = bKey % 50;
                    const found = chainToFreeTile(bx, by, true, claimed)
                        || chainToFreeTile(bx, by, false, claimed);
                    if (!found) continue;
                    claimed.add(found.targetKey);
                    const path = found.path;
                    // 从队尾往队首依次下发原语移动意图：链上每只爬前进一格落入前一格腾出的位置，
                    // 队尾落进空格 → 被占 hatch 格（path[0]）在本 tick 移动结算后空出。
                    for (let j = path.length - 2; j >= 0; j--) {
                        const pCur = path[j], pNext = path[j + 1];
                        const crs = room.lookForAt(LOOK_CREEPS, pCur.x, pCur.y) || [];
                        for (const c of crs) {
                            if (!c.my || c.spawning) continue;
                            const dir = DIR_FROM_DELTA[`${Math.sign(pNext.x - pCur.x)},${Math.sign(pNext.y - pCur.y)}`];
                            if (dir) nativeMove(c, dir);
                        }
                    }
                    freedTotal++;
                    break; // 每个等待 spawn 先腾出 1 个出口格即可孵化；多 spawn 各自独立处理
                }
            }
        }
    },

    update(room: Room): void {
        void room;
    },
};

global.StationHive = pro;

export { pro as stationHive };
