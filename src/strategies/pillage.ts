/**
 * 掠夺策略（原 modules/strategy_pillage.js，global.StrategyPillage）。
 *
 * 旗名 `pillage_<目标房>_<序号>`（可带 `boost`）：派纯 CARRY/MOVE 的 pillager 进目标房，
 * 按**单位价值**搬走 storage/terminal/废墟里的高价值资源，回主房 storage 卸货，
 * 搬空后删旗；旗名含 `keeper` 时不删（保留测绘用途）。派发房间由旗记忆认领，
 * 只有认领房负责 spawn，避免多房重复派发。
 */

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
    // 按价值选目标：比较 storage/terminal/废墟里所有资源的单价（如 XGHO2 远贵于 energy），
    // 而不是固定先搬 storage。
    const best = pro.getBestPillageTarget(this);
    if (best) {
        this.addTask(UtilsTask.task(best.target, "carryRes", undefined, { resType: best.resType }));
        return;
    }
    const drop = this.pos.findClosestByPath(FIND_DROPPED_RESOURCES, {
        filter: (e: any) => e.amount > 100, ignoreCreeps: true,
    });
    if (drop) {
        return this.addTask(UtilsTask.task(drop, "pickupRes"));
    } else if (flag.name.indexOf("keeper") === -1) {
        flag.remove();
        this.popTask();
        this.fillAll(this.mainRoom().storage);
        this.execLastTask();
    } else {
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
        const candidates: any[] = [];
        const pushStore = (target: any): void => {
            if (!target || !target.store) return;
            for (const resType in target.store) {
                const amount = target.store[resType];
                if (!amount || amount <= 0) continue;
                candidates.push({ target, resType, amount });
            }
        };
        // 废墟
        const ruin: any = creep.pos.findClosestByPath(FIND_RUINS, {
            filter: (e: any) => e.store && e.store.getAllResTypeCount(),
            ignoreCreeps: true,
        });
        if (ruin) pushStore(ruin);
        // storage（废弃房间的 storage 也能搬）
        if (creep.room.storage && creep.room.storage.store.getUsedCapacity()) pushStore(creep.room.storage);
        // terminal：只搬非己方建筑内的（己方 terminal 由市场/平衡逻辑处理）
        const terminal: any = creep.pos.findClosestByPath(FIND_STRUCTURES, {
            filter: (e: any) => e.store
                && e.structureType === STRUCTURE_TERMINAL
                && e.store.getAllResTypeCount()
                && !e.pos.coverRampart()
                && (!creep.room.my || !e.my),
            ignoreCreeps: true,
        });
        if (terminal) pushStore(terminal);
        if (!candidates.length) return undefined;
        // 按单位价值降序：市场单价优先，无价资源用优先级兜底
        candidates.sort((a: any, b: any) => pro.resUnitValue(b) - pro.resUnitValue(a));
        return candidates[0];
    },

    /** 资源单位价值（缓存到候选对象上）。 */
    resUnitValue(c: any): number {
        if (c.unitValue !== undefined) return c.unitValue;
        // 固定价值排序：RES_PRIORITY_LIST 按价值从高到低排列，
        // XGHO2 等化合物权重远高于 energy，保证优先搬高价值资源。
        c.unitValue = RES_PRIORITY_MAP[c.resType] || 0;
        return c.unitValue;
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

    /** 强化版 pillager 体型：原模块未实现（保留空方法维持调用点）。 */
    getBoostPillagerBodyConfig(energy: number): void {
        void energy;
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
            } else if (spawnRoom.level >= 7 && StationLab.boostAble(spawnRoom, { KH2O: 30 * 25 })) {
                tasks = tasks.concat(StationLab.generatorBoostLevelTask(spawnRoom, "capacity", 25, 1));
                StationHive.trySpawn(spawnRoom, spawnRoom.name,
                    pro.getPillagerBodyConfig(spawnRoom.getEnergyCapacityAvailable()), "pillager", tasks);
            }
        });
    },
};

global.StrategyPillage = pro;

export { pro as strategyPillage };
