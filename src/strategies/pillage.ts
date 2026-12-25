/**
 * 掠夺策略（原 modules/strategy_pillage.js，global.StrategyPillage）。
 *
 * 旗名 `pillage_<目标房>_<序号>`（可带 `boost`）：派纯 CARRY/MOVE 的 pillager 进目标房，
 * 按**单位价值**搬走 storage/terminal/废墟里的高价值资源，回主房 storage 卸货，
 * 搬空后删旗；旗名含 `keeper` 时不删（保留测绘用途）。派发房间由旗记忆认领，
 * 只有认领房负责 spawn，避免多房重复派发。
 */

/** 只搬这些建筑的废墟（storage/terminal/lab/factory），忽略 extension/spawn 等能量小废墟。 */
const LOOT_RUIN_TYPES = new Set<string>([STRUCTURE_STORAGE, STRUCTURE_TERMINAL, STRUCTURE_LAB, STRUCTURE_FACTORY]);

/** spawning 时记录旗标的 spawnTime（按旗控制重派）。 */
Creep.prototype.registerPillage = function (this: any): void {
    if (this.spawning) {
        const flag = this.headTaskFlag();
        if (flag) flag.memory.spawnTime = Game.time;
    }
};

/** pillager 主循环：去目标房 → 装满回家 → 按价值搬货 → 搬空删旗。 */
Creep.prototype.pillage = function (this: any): void {
    const flag = this.headTaskFlag();
    if ((this.ticksToLive < this.memory.concatTime && this.pos.roomName === this.memory.roomName) || !flag) {
        // 寿命不够回程（且已在目标房）或旗没了 → 回收
        if (this.mainRoom()) {
            this.popTask().addTask([UtilsTask.taskData("recycleCreep")]);
        }
        return;
    }
    if (flag.pos.roomName !== this.pos.roomName || this.pos.isBorder()) {
        this.goTo(flag);
        return;
    }
    if (this.store.getFreeCapacity() <= 0) {
        if (!this.memory.concatTime) this.memory.concatTime = (1500 - this.ticksToLive) * 2;
        return this.fillAll(this.mainRoom().storage);
    }
    // shard3 省 CPU：若刚扫完为空，退避 10 tick，避免对上百废墟房间每 tick 全扫。
    if (Game.shard?.name === "shard3" && this.memory._nextPillageScan > Game.time) return;
    // 按价值选目标：比较 storage/terminal/废墟里所有资源的单价（如 XGHO2 远贵于 energy），
    // 而不是固定先搬 storage。
    const best = pro.getBestPillageTarget(this);
    if (best) {
        delete this.memory._nextPillageScan;
        this.addTask(UtilsTask.task(best.target, "carryRes", undefined, { resType: best.resType }));
        return;
    }
    const drop = this.pos.findClosestByRange(FIND_DROPPED_RESOURCES, {
        filter: (e: any) => e.amount > 100,
    });
    if (drop) {
        delete this.memory._nextPillageScan;
        return this.addTask(UtilsTask.task(drop, "pickupRes"));
    } else if (flag.name.indexOf("keeper") === -1) {
        flag.remove();
        this.popTask();
        this.fillAll(this.mainRoom().storage);
        this.execLastTask();
    } else {
        if (Game.shard?.name === "shard3") this.memory._nextPillageScan = Game.time + 10;
        flag.remove();
    }
};

const pro: any = {
    /**
     * 在 storage / terminal / 废墟 中找出当前**单位价值**最高的可搬资源。
     * 每趟容量固定（约 2500），按单价排序才能让一趟收益最大；无价资源用
     * RES_PRIORITY_MAP 兜底（XGHO2 等化合物权重远高于 energy）。
     */
    getBestPillageTarget(creep: any): any {
        let best: any;
        const rangeTo = (target: any): number => creep.pos.getRangeTo(target.pos || target);
        const consider = (target: any, resType: string, amount: number, range: number): void => {
            const unitValue = pro.resUnitValue({ resType });
            if (!best || unitValue > best.unitValue
                || (unitValue === best.unitValue && (range < best.range
                    || (range === best.range && amount > best.amount)))) {
                best = { target, resType, amount, range, unitValue };
            }
        };
        const scanStore = (target: any, range: number): void => {
            if (!target || !target.store) return;
            for (const resType of Object.keys(target.store)) {
                const amount = target.store[resType];
                if (typeof amount !== "number" || amount <= 0) continue;
                consider(target, resType, amount, range);
            }
        };
        // 扫描全房间所有废墟，而不是只取最近一座：否则会先搬门口 200 energy 的小废墟，
        // 把中心大废墟里的高价强化资源排在后面。同价位按距离、堆量择优。
        for (const ruin of creep.room.find(FIND_RUINS) || []) {
            if (!LOOT_RUIN_TYPES.has(ruin.structure && ruin.structure.structureType)) continue;
            scanStore(ruin, rangeTo(ruin));
        }
        // storage（废弃房间的 storage 也能搬）
        if (creep.room.storage && creep.room.storage.store.getUsedCapacity()) {
            scanStore(creep.room.storage, rangeTo(creep.room.storage));
        }
        // terminal：只搬非己方建筑内的（己方 terminal 由市场/平衡逻辑处理）
        const terminal: any = creep.room.terminal;
        if (terminal && !terminal.pos.coverRampart() && (!creep.room.my || !terminal.my)) {
            scanStore(terminal, rangeTo(terminal));
        }
        if (!best) return undefined;
        return { target: best.target, resType: best.resType, amount: best.amount };
    },

    /** 资源单位价值。 */
    resUnitValue(c: any): number {
        // 固定价值排序：RES_PRIORITY_LIST 按价值从高到低排列，
        // XGHO2 等化合物权重远高于 energy；未列入的中间化合物（ZK/UL 等）至少高于 energy。
        return RES_PRIORITY_MAP[c.resType] || 2;
    },

    /** pillager 体型：CARRY:MOVE = 1:1，按可用能量叠到 25 组。 */
    getPillagerBodyConfig(energy: number): any[] {
        let current = 0;
        const cost = BODYPART_COST[CARRY] + BODYPART_COST[MOVE];
        let num = 0;
        while (current + cost <= energy) {
            num += 1;
            current += cost;
            if (num >= 25) break;
        }
        return ManagerCreeps.calcBodyPart({ [CARRY]: num, [MOVE]: num });
    },

    /** 强化版 pillager 体型：4C1M4C1M... 满体型 50 部件（40 CARRY + 10 MOVE，共 2500 能量）。 */
    getBoostPillagerBodyConfig(energy: number): BodyPartConstant[] {
        const groupCost = BODYPART_COST[CARRY] * 4 + BODYPART_COST[MOVE];
        const groups = Math.min(10, Math.floor(energy / groupCost));
        const body: BodyPartConstant[] = [];
        for (let i = 0; i < groups; i++) {
            body.push(CARRY, CARRY, CARRY, CARRY, MOVE);
        }
        return body;
    },

    exec(room: any): void {
        if (global.taskDispatchThrottle !== false && (Game.time + room.hashCode()) % 30 !== 0) return;
        if (!room.storage) return;
        // 全局扫描 pillage 旗子（旗子物理插在目标掠夺房间，可能非己方房间）
        const flags = ManagerFlags.getFlagsByPrefix("pillage");
        if (!flags.length) return;
        flags.forEach((flag: any) => {
            // 确定派发房间：旗名第二段优先（如 pillage_E41S32_1），否则最近的己方房间
            let spawnRoom: any = flag.memory.spawnRoom && Game.rooms[flag.memory.spawnRoom];
            if (!spawnRoom || !spawnRoom.my) {
                const namedRoom = Game.rooms[flag.getRoomName()];
                if (namedRoom && namedRoom.my && namedRoom.storage) spawnRoom = namedRoom;
                else spawnRoom = StationHive.getClosestSpawnRoom(flag.pos.roomName, 7, 3, 15);
                if (spawnRoom) flag.memory.spawnRoom = spawnRoom.name;
            }
            // 只有被认领的派发房间负责 spawn，避免多房间重复派发
            if (!spawnRoom || !spawnRoom.storage || spawnRoom.name !== room.name) return;
            // 全局检查该旗子的 pillager（出生后即离开派发房间，不能只看房间内）
            const pillager = Object.values(Game.creeps).filter((e: any) => e.memory.role === "pillager"
                && e.headTaskFlag() && e.headTaskFlag().name === flag.name).head();
            if (pillager) return;
            let tasks = [UtilsTask.taskFlag(flag, "pillage", "registerPillage")];
            if (flag.name.indexOf("boost") === -1) {
                StationHive.trySpawn(spawnRoom, spawnRoom.name,
                    pro.getPillagerBodyConfig(spawnRoom.getEnergyCapacityAvailable()), "pillager", tasks);
            } else if (spawnRoom.level >= 7 && spawnRoom.getEnergyCapacityAvailable() >= 2500) {
                const boostRes = { XKH2O: 40 * 30, XZHO2: 10 * 30 };
                if (StationLab.boostAble(spawnRoom, boostRes)) {
                    const boostTasks = StationLab.generatorBoostResTask
                        ? StationLab.generatorBoostResTask(boostRes, spawnRoom, { requireFullT3: true })
                        : StationLab.generatorBoostLevelTask(spawnRoom, "capacity", 40, 2)
                            .concat(StationLab.generatorBoostLevelTask(spawnRoom, "fatigue", 10, 2));
                    tasks = tasks.concat(boostTasks);
                    StationHive.trySpawn(spawnRoom, spawnRoom.name,
                        pro.getBoostPillagerBodyConfig(spawnRoom.getEnergyCapacityAvailable()), "pillager", tasks);
                }
            }
        });
    },
};

global.StrategyPillage = pro;

export { pro as strategyPillage };
