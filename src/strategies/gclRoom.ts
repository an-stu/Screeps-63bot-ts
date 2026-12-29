/**
 * GCL 房（专门养 GCL 的「双房结构」）策略，原 modules/strategy_GCLRoom.js，global.StrategyGCLRoom。
 *
 * 旗名：`GCLRoom_<主房间>_<PC名或带 storage 的供能房>_<方向>`，方向为 top/right/bottom/left
 * （决定 lab/spawn/tower/storage/terminal 相对旗位的摆放）。一个 GCL 房通常包含：
 *  · 1 只 centerCarrier：站在旗上，在 storage/terminal/lab/spawn/tower 之间倒货；
 *  · N 只 upgrader：贴着 storage/terminal 升级，按 lab 数量做 renew / boost；
 *  · 若干 GCLCarrier：无 storage 阶段把能量从出兵房搬过来；
 *  · 1 只 claimer：房间掉级时补 claim（重置前先核对本房储备）。
 * 空转约 1 CPU，属特色房间，不做优化。
 */

/** 化合物升级表：低阶化合物满了就攒高阶。 */
const BOOST_HIGH_LEVEL: { [res: string]: string } = { GH2O: "XGH2O", GH: "GH2O" };
// Controller progress still required at the start of this level.
function upgradeToSix(start: number): number {
    let progress = 0;
    for (let level = start; level < 6; level++) progress += CONTROLLER_LEVELS[level];
    return progress;
}
const GCL_RESERVE_WAIT = 300;
/** 每次 terminalProcess 最多发起多少次 send（防 CPU 爆掉）。 */
const TERMINAL_SEND_BUDGET = 7;
/** GCL 房优先屯的三种升级化合物。 */
const GCL_BOOST_RES = ["XGH2O", "GH2O", "GH"];
/** terminalProcess 不该外送的资源（ops 外推回供能房会与 autoBuyRoomOps 形成「买→推回→再买」死循环）。 */
const TERMINAL_AVOID_RES = new Set<string>(["XGH2O", "GH2O", "GH", "energy", RESOURCE_OPS]);

function isGclRoom(room: any): boolean {
    return !!(room && typeof room.flags === "function" && room.flags("GCLRoom")?.length);
}
/** RCL<6（或 terminal 未激活）时 GCLCarrier 从供能房背能的上限与供能房保护线。 */
const GCL_MAX_CARRIERS = 4;
const GCL_HOME_STORAGE_MIN = 30000;
const GCL_HOME_TERMINAL_KEEP = 20000;
const GCL_MIN_UPGRADERS_LOW_RCL = 2;

// Reserve receiving space for boosts/OPS even if the API reports null capacity.
const GCL_TERMINAL_HEADROOM = 20000;
const GCL_TERMINAL_TARGET = 250000;
function terminalBudget(room: any): number {
    const store = room.terminal?.store;
    if (!store) return 0;
    const energy = store.energy || 0;
    const cap = store.getCapacity?.() || TERMINAL_CAPACITY;
    const used = store.getUsedCapacity?.() ?? Object.values(store).reduce<number>((n, v) =>
        n + (typeof v === "number" ? v : 0), 0);
    return Math.max(0, Math.min(GCL_TERMINAL_TARGET, cap - (used - energy) - GCL_TERMINAL_HEADROOM));
}

// Use actual storage capacity, including OPERATE_STORAGE and non-energy stock.
function storageSpace(storage: any): number {
    const store = storage?.store;
    if (!store) return 0;
    const free = store.getFreeCapacity?.(RESOURCE_ENERGY);
    if (Number.isFinite(free)) return Math.max(0, free);
    // On servers without a capacity reading use the actual effect on this
    // storage, never the level of a PC that might be busy or in another room.
    const effect = storage.effects?.find((e: any) =>
        (e.effect ?? e.power) === PWR_OPERATE_STORAGE && e.ticksRemaining > 0);
    const bonus = effect ? (POWER_INFO[PWR_OPERATE_STORAGE].effect as number[])[effect.level - 1] || 0 : 0;
    const used = store.getUsedCapacity?.() ?? Object.values(store).reduce<number>((sum, v) =>
        sum + (typeof v === "number" ? v : 0), 0);
    return Math.max(0, (store.getCapacity?.() || STORAGE_CAPACITY + bonus) - used);
}

// Try to fill the available capacity first. After the grace period,
// stop delaying GCL cycles for surplus that RCL1–6 will not consume.
function resetReserveReady(room: any, memory: any): boolean {
    if (!room?.my || !room.storage) {
        delete memory.reserveWaitSince;
        return true;
    }
    const stored = room.storage.store.energy || 0;
    const terminal = room.terminal?.store.energy || 0;
    const free = storageSpace(room.storage);
    const usable = stored + free;
    const minimum = Math.min(usable, Math.max(900000,
        Math.min(Math.ceil(usable * 0.9), upgradeToSix(1) + 50000 - terminal)));
    const full = free <= 10000 && (!room.terminal?.isActive?.()
        || terminal >= terminalBudget(room) - 20000);
    if (full && stored >= minimum) {
        delete memory.reserveWaitSince;
        return true;
    }
    memory.reserveWaitSince ??= Game.time;
    return Game.time - memory.reserveWaitSince >= GCL_RESERVE_WAIT && stored >= minimum;
}

function localEnergy(room: any): number {
    return (room.storage?.store.energy || 0) + (room.terminal?.store.energy || 0);
}

// At low RCL the old buildings still allow withdrawal, but the terminal
// cannot receive sends. Use observed WORK boosts, never assume future T3.
function needsGclHaul(room: any, flag: any): boolean {
    if (!room?.my) return true;
    if (room.level >= 6 && room.terminal?.isActive?.()) return false;
    const energy = localEnergy(room);
    if (energy < 50000) return true;
    if (room.level >= 6) return energy < 300000;
    if (room._needsGclHaul !== undefined) return room._needsGclHaul;
    const remaining = upgradeToSix(room.level) - (room.controller.progress || 0);
    let work = 0;
    let progress = 0;
    for (const id of flag.memory.upgrader || []) {
        const c: any = Game.getObjectById(id);
        if (!c || c.spawning || c.room?.name !== room.name) continue;
        for (const part of c.body || []) {
            if (part.type !== WORK || !part.hits) continue;
            work++;
            progress += (part.boost && (BOOSTS as any)[WORK][part.boost]?.upgradeController) || 1;
        }
    }
    const multiplier = work ? progress / work : 1;
    // 300k is the threshold for starting long-distance deliveries, not
    // a claim that 300k covers a complete upgrade cycle.
    const need = Math.min(300000, Math.ceil(Math.max(0, remaining) / multiplier) + 50000);
    return room._needsGclHaul = energy < need;
}

/** 供能房可供外送的能量来源：优先 storage（>3 万），其次 terminal 富余（>2 万）；都不足返回 undefined。 */
function gclSupplyDonor(spawnRoom: any): any {
    if (!spawnRoom) return undefined;
    const st = spawnRoom.storage;
    if (st && st.store && (st.store[RESOURCE_ENERGY] || 0) > GCL_HOME_STORAGE_MIN) return st;
    const tm = spawnRoom.terminal;
    if (tm && tm.store && (tm.store[RESOURCE_ENERGY] || 0) > GCL_HOME_TERMINAL_KEEP
        && (typeof tm.isActive !== "function" || tm.isActive())) return tm;
    return undefined;
}

/** 记录本中心搬运爬（站在旗上的那只）。 */
Creep.prototype.RegisterGCLCenterCarrier = function (this: any): void {
    const flag: any = Game.flags[this.headTask().id];
    if (!flag) return;
    flag.centerCarrier = this;
};

/**
 * 中心搬运爬主循环：站旗上，按「塔 > lab 反应物 > storage/terminal 互换 > spawn」
 * 的优先级在两个建筑间倒货；寿命不足且 RCL≥6 时排队 renew。
 */
Creep.prototype.GCLCenterCarrier = function (this: any): void {
    const flag: any = Game.flags[this.headTask().id];
    if (!flag) return;
    if (!this.pos.isEqualTo(flag.pos)) {
        this.moveTo(flag);
        return;
    }
    this.memory.dontPullMe = true;
    if (this.ticksToLive < 1200 && this.room.level >= 6) {
        const sps = this.pos.findInRange(FIND_MY_SPAWNS, 1, { filter: (e: any) => !e._renew });
        sps.forEach((sp: any) => { if (sp.renewCreep(this) === OK) sp._renew = 1; });
    }
    const storage = this.room.storage;
    const terminal = this.room.terminal;
    if (!storage || !terminal) return;

    // 1) 塔没能量：从 storage 取
    const tower: any = flag.room.tower.head();
    if (tower && tower.store[RESOURCE_ENERGY] < 500 && flag.room.level >= 3) {
        const ops = { resType: RESOURCE_ENERGY };
        return this.addTaskAndExec([UtilsTask.task(tower, "fillRes", "registerUsed", ops),
            UtilsTask.task(storage, "carryRes", "registerUsed", ops)]);
    }

    // 2) 身上有货先倒进 terminal
    if (!this.store.isEmpty()) this.fillAll(this.room.terminal);

    // 3) lab 反应物：缺就补，多了就抽走；缺能量也补
    const lab: any = flag.room.lab.head();
    if (lab && flag.room.level >= 6 && Game.time % 3 === 0) {
        const room = flag.room;
        const resType = lab.store.getLabReactionResType();
        if (resType) {
            if (lab.store[resType] + (terminal.store[resType] || 0) < 3000
                || (BOOST_HIGH_LEVEL[resType] && terminal.store[BOOST_HIGH_LEVEL[resType]] > 3000)) {
                const ops = { resType, resCount: lab.store.getUsedCapacity(resType) };
                return this.addTaskAndExec([UtilsTask.task(terminal, "fillRes", "registerUsed", ops),
                    UtilsTask.task(lab, "carryRes", "registerUsed", ops)]);
            } else if (lab.store.getFreeCapacity(resType) > 0) {
                const ops = { resType, resCount: lab.store.getFreeCapacity(resType) };
                return this.addTaskAndExec([UtilsTask.task(lab, "fillRes", "registerUsed", ops),
                    UtilsTask.task(terminal, "carryRes", "registerUsed", ops)]);
            }
        } else {
            const boostRes = GCL_BOOST_RES.find((e: string) => StationCarry.roomMassStoreCnt(room, e) >= 3000);
            if (boostRes) {
                const ops = { resType: boostRes, resCount: lab.store.getFreeCapacity(boostRes) };
                return this.addTaskAndExec([UtilsTask.task(lab, "fillRes", "registerUsed", ops),
                    UtilsTask.task(terminal, "carryRes", "registerUsed", ops)]);
            }
        }
        if (lab.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            const ops = { resType: RESOURCE_ENERGY, resCount: lab.store.getFreeCapacity(RESOURCE_ENERGY) };
            return this.addTaskAndExec([UtilsTask.task(lab, "fillRes", "registerUsed", ops),
                UtilsTask.task(terminal, "carryRes", "registerUsed", ops)]);
        }
    }

    // Fill storage first. Keep terminal-side upgraders supplied and let
    // external imports build up the rest of the terminal reserve.
    if (this.room.level < 6 || terminal.isActive?.() === false) return;
    const energy = terminal.store.energy || 0;
    const storageEnergy = storage.store.energy || 0;
    const free = storageSpace(storage);
    const floor = Math.min(terminalBudget(this.room), storageEnergy < 100000 ? 50000 : 100000);
    const amount = Math.min(free, energy - floor, 2000);
    if (amount >= 500) {
        const ops = { resType: RESOURCE_ENERGY, resCount: amount };
        return this.addTaskAndExec([UtilsTask.task(storage, "fillRes", "registerUsed", ops),
            UtilsTask.task(terminal, "carryRes", "registerUsed", ops)]);
    }
    // Only reverse the flow in a shortage. Never drain a full storage
    // simply because the terminal has spare capacity.
    const emergency = Math.min(storageEnergy - 300000, floor - energy, 2000);
    if (energy < 50000 && emergency >= 500 && !this.room._gclInbound) {
        const ops = { resType: RESOURCE_ENERGY, resCount: emergency };
        return this.addTaskAndExec([UtilsTask.task(terminal, "fillRes", "registerUsed", ops),
            UtilsTask.task(storage, "carryRes", "registerUsed", ops)]);
    }
    // 6) 贴身的 spawn 缺能量：terminal → spawn
    const sp = this.pos.findInRange(FIND_MY_SPAWNS, 1, { filter: (e: any) => !e._renew }).head();
    if (sp && flag.room.level >= 1 && sp.store.getFreeCapacity(RESOURCE_ENERGY) > 200) {
        const ops = { resType: RESOURCE_ENERGY };
        return this.addTaskAndExec([UtilsTask.task(sp, "fillRes", "registerUsed", ops),
            UtilsTask.task(terminal, "carryRes", "registerUsed", ops)]);
    }
};

/** 登记 claimer。 */
Creep.prototype.RegisterGCLClaim = function (this: any): void {
    const flag: any = Game.flags[this.headTask().id];
    if (!flag) return;
    flag.memory.claimer = this.id;
};

/** 掉级补救：走到目标房 controller 上 claim；RCL1~6 claim 后留守到 carrier/升级爬进房接管常驻视野再自杀。 */
Creep.prototype.GCLClaim = function (this: any): void {
    const flag: any = Game.flags[this.headTask().id];
    if (!flag) return;
    if (this.room.name !== flag.pos.roomName) {
        this.moveTo(flag);
        return;
    }
    const room = flag.room;
    if (room.my && room.level >= 1 && room.level <= 6) {
        // 新占房时 claimer 立刻自杀会在 carrier 进房前制造无视野空窗（Game.rooms 无此房则 exec 停摆），由常驻爬接管视野后再退场。
        if (room.creeps(pro.carrierRole).length > 0 || room.creeps(pro.upgraderRole).length > 0) this.suicide();
        return;
    }
    if (room.my && room.level >= 7 && this.pos.isNearTo(room.controller)) room.controller.unclaim();
    this.moveTo(room.controller);
    this.claimController(room.controller);
};

/** 登记无 storage 阶段的升级爬。 */
Creep.prototype.RegisterGCLUpgraderNoStorage = function (this: any): void {
    const flag: any = Game.flags[this.headTask().id];
    if (!flag) return;
    flag.memory.upgrader = flag.memory.upgrader || [];
    if (!flag.memory.upgrader.contains(this.id)) flag.memory.upgrader.push(this.id);
};

/** 无 storage 阶段的升级爬：站位靠 gclPos 分配，升级同时顺手捡能量/盖工地。 */
Creep.prototype.GCLUpgraderNoStorage = function (this: any): void {
    const flag: any = Game.flags[this.headTask().id];
    if (!flag) return;
    if (this.room.name !== flag.pos.roomName) {
        this.moveTo(flag);
        this.memory.dontPullMe = true;
        return;
    }
    if (this.room.storage && this.room.terminal && (!this.room.storage.store.energy || !this.room.terminal.store.energy)) {
        const source = this.room.storage.store.energy ? this.room.storage : this.room.terminal;
        if (source.store.energy && !this.pos.isNearTo(source)) {
            delete this.memory.gclPos;
            this.moveTo(source, {range:1, reusePath:5});
        }
    } else if (this.memory.gclPos) {
        const gclPos = new RoomPosition(this.memory.gclPos.x, this.memory.gclPos.y, this.memory.gclPos.roomName);
        if (this.pos.inRangeTo(gclPos, 1)) {
            if (!this.pos.isEqualTo(gclPos)) this.moveTo(gclPos);
        } else {
            delete this.memory.gclPos;
        }
    } else if (this.room.storage && !this.pos.isNearTo(this.room.storage)) {
        // GCL 房可能还没建 storage/terminal（本 handler 恰恰服务无 storage 的房）
        this.moveTo(this.room.storage);
    } else if (!this.room.storage && this.room.terminal && !this.pos.isNearTo(this.room.terminal)) {
        this.moveTo(this.room.terminal);
    } else if (!this.room.storage && !this.room.terminal) {
        this.moveTo(flag);
    }

    if (this.room.level >= 8) {
        this.memory.dontPullMe = false;
        return;
    }

    this.upgradeController(this.room.controller);

    const dropRes: any = this.pos.findInRange(FIND_DROPPED_RESOURCES, 1,
        { filter: (e: any) => e.resourceType === RESOURCE_ENERGY }).head();
    this.pickup(dropRes);

    const cs: any = this.pos.findInRange(FIND_CONSTRUCTION_SITES, 3, { filter: (e: any) => e.my }).head();
    this.build(cs);

    if (this.ticksToLive < 1495 && this.memory.renewAble) {
        const renewCnt = (flag.memory.upgrader || []).map((e: string) => Game.getObjectById(e as any))
            .filter((e: any) => e && e.memory.renewAble).length;
        const carrierBlock = flag.centerCarrier && flag.centerCarrier.ticksToLive < 200;
        if (!carrierBlock) {
            this.pos.findInRange(FIND_MY_SPAWNS, 1, { filter: (e: any) => !e._renew })
                .sort((a: any, b: any) => b.pos.getRangeTo(flag.pos) - a.pos.getRangeTo(flag.pos))
                .take(renewCnt >= 2 ? 1 : 3)
                .forEach((sp: any) => { if (sp.renewCreep(this) === OK) sp._renew = 1; });
        }
    } else if (this.memory.renewAble) {
        const lab: any = flag.room.lab.head();
        if (lab) lab.boostCreep(this);
        delete this.memory.renewAble;
    }

    const sp: any = this.pos.findInRange(FIND_MY_SPAWNS, 1,
        { filter: (e: any) => !e._filled && e.store.getFreeCapacity(RESOURCE_ENERGY) > 50 }).head();
    let isTransfer = false;
    if (sp) isTransfer = this.transfer(sp, RESOURCE_ENERGY) === OK;
    if (this.store[RESOURCE_ENERGY] <= 50 || isTransfer) {
        if (this.withdraw(this.room.storage, RESOURCE_ENERGY) !== OK) {
            this.withdraw(this.room.terminal, RESOURCE_ENERGY);
        }
    }

    if (Game.time % 3 === 0) this.memory.dontPullMe = false;
};

/** 登记常规搬运爬。 */
Creep.prototype.RegisterGCLCarrier = function (this: any): void {
    const flag: any = Game.flags[this.headTask().id];
    if (!flag) return;
    flag.memory.carrier = flag.memory.carrier || [];
    if (!flag.memory.carrier.contains(this.id)) flag.memory.carrier.push(this.id);
};

/** 无 storage / RCL<6 阶段的搬运爬：从供能房安全库存装能量，送到目标房的升级爬/建筑。 */
Creep.prototype.GCLCarrier = function (this: any): void {
    const flag: any = Game.flags[this.headTask().id];
    if (!flag) return;
    const spawnRoom = flag.getRoom();
    if (!spawnRoom) return;
    if (this.storeEmpty()) {
        if (flag.room && !needsGclHaul(flag.room, flag)) {
            this.popTask().addTask(UtilsTask.taskData("recycleCreep"));
            return;
        }
        const donor = gclSupplyDonor(spawnRoom);
        if (donor) {
            this.addTask(UtilsTask.task(donor, "carryRes", undefined, { resType: RESOURCE_ENERGY }));
        } else if (spawnRoom.storage && !this.pos.inRangeTo(spawnRoom.storage, 4)) {
            // 供能房低于保护线时停在供能房附近等回血，不空跑背房也不抽干供能房。
            this.moveTo(spawnRoom.storage, { range: 3, reusePath: 20 });
        }
    } else if (this.room.name !== flag.pos.roomName) {
        this.moveTo(flag);
    } else {
        let creep: any = (!this.room.storage || this.room.level < 4)
            && this.pos.findClosestByRange(FIND_MY_CREEPS, {
                filter: (e: any) => !e._vis && e.store && e.store.getFreeCapacity(RESOURCE_ENERGY) > 50
                    && e.memory.role === pro.upgraderRole,
            });
        if (!creep) {
            creep = this.pos.findInRange(FIND_MY_STRUCTURES, 50,
                { filter: (e: any) => !e._vis && e.store && e.store.getFreeCapacity(RESOURCE_ENERGY) > 50 })
                .sort((a: any, b: any) => a.store[RESOURCE_ENERGY] - b.store[RESOURCE_ENERGY]).head();
        }
        if (creep) {
            const result = this.transfer(creep, RESOURCE_ENERGY);
            if (result === ERR_NOT_IN_RANGE) this.moveTo(creep);
            else if (result === OK) creep._vis = 1;
        } else if (!this.pos.inRangeTo(flag, 4)) {
            this.moveTo(flag);
        }
    }
};

const pro: any = {
    /** 按旗名的方向算 lab/spawn/tower/storage/terminal 坐标；每 61 tick（exec 每 3 tick 跑一次，合 183 tick）检查并补工地。 */
    createStructs(flag: any): void {
        let rotate = flag.getNameSplit()[3];
        if (rotate === "top") rotate = 1;
        if (rotate === "right") rotate = 3;
        if (rotate === "bottom") rotate = 5;
        if (rotate === "left") rotate = 7;

        flag._labPos = flag.pos.getDirectPos(rotate);
        flag._spawnPos = flag.pos.getDirectPos(((rotate - 1) + 7) % 8 + 1);
        flag._spawnPos2 = flag._spawnPos.getDirectPos(((rotate - 1) + 6) % 8 + 1);
        flag._towerPos = flag.pos.getDirectPos(((rotate - 1) + 1) % 8 + 1);
        flag._storagePos = flag.pos.getDirectPos(((rotate - 1) + 5) % 8 + 1);
        flag._terminalPos = flag.pos.getDirectPos(((rotate - 1) + 3) % 8 + 1);
        flag._terminalPos2 = flag._terminalPos.getDirectPos(((rotate - 1) + 2) % 8 + 1);

        // 升级位：storage/terminal 周边去掉重叠，按「离 spawn 近、离旗近」排序，
        // 隔一格的再加「离 terminal 远」的惩罚，避免把升级位排到远处。
        const possA = flag._storagePos.nearPos();
        let possB = flag._terminalPos.nearPos();
        possA.forEach((a: any) => { possB = possB.filter((b: any) => !a.isEqualTo(b)); });
        flag._poss = possA.concat(possB)
            .filter((e: any) => !e.isEqualTo(flag.pos))
            .map((e: any) => [e, e.getRangeTo(flag._spawnPos) * 10 + e.getRangeTo(flag.pos) + (
                e.getRangeTo(flag._spawnPos) > 1 ? 1000 + e.getRangeTo(flag._terminalPos2) * -100 : 0
            )])
            .sort((a: any, b: any) => a[1] - b[1]).map((e: any) => e[0]);

        if (Game.time % 61 === 0) { // 61 是质数，和 3 一起变成 183 tick 检查一次
            ManagerAutoPlanner.tryCreateCons(flag._towerPos, STRUCTURE_TOWER);
            ManagerAutoPlanner.tryCreateCons(flag._storagePos, STRUCTURE_STORAGE);
            if (flag.room.storage) flag._poss.forEach((e: any) => ManagerAutoPlanner.tryCreateCons(e, STRUCTURE_ROAD));
            if (flag.room.level >= 6) {
                ManagerAutoPlanner.tryCreateCons(flag._terminalPos, STRUCTURE_TERMINAL);
                if (flag.room.terminal) ManagerAutoPlanner.tryCreateCons(flag._labPos, STRUCTURE_LAB);
                if (flag.room.lab.length) ManagerAutoPlanner.tryCreateCons(flag._spawnPos, STRUCTURE_SPAWN);
                if (flag.room.lab.length) ManagerAutoPlanner.tryCreateCons(flag._spawnPos2, STRUCTURE_SPAWN);
            }
        }
    },

    /**
     * 该房需要几只升级爬（按 storage 能量折算，RCL8 不需要）。
     * `room._upgraderCntNeed` 是 per-tick 缓存：room 对象每 tick 重建，首次调用必为
     * `undefined`，所以判据必须是 `=== undefined` 才计算。
     */
    getUpgraderCntNeed(flag: any, room: any): number {
        if (room._upgraderCntNeed === undefined) {
            let upgraderCntNeed = room.storage ? (localEnergy(room) / 70000) : 2;
            // RCL<6 保底 2 只升级爬：storage 为 0 时不归零，配合 GCLCarrier 送能形成正循环。
            if (room.level < 6) upgraderCntNeed = Math.max(GCL_MIN_UPGRADERS_LOW_RCL, upgraderCntNeed);
            if (room.level >= 8) upgraderCntNeed = 0;
            else if (room.level >= 6 && flag.centerCarrier) upgraderCntNeed = Math.min(upgraderCntNeed, 12);
            else upgraderCntNeed = Math.min(upgraderCntNeed, room.isPowerEnabled ? 7 : 6);
            room._upgraderCntNeed = Math.min(flag.memory.maxUpgraderCnt || 12, upgraderCntNeed);
        }
        return room._upgraderCntNeed;
    },

    /** 派兵主循环：claimer / centerCarrier / carrier / upgrader 四类。 */
    execSpawn(flag: any): void {
        const room = flag.room;
        const spawnRoom = flag.getRoom();
        if (!spawnRoom) throw Error(flag.getRoomName() + " error : " + flag.name);
        if (spawnRoom.creeps("carrier").length === 0) return;

        flag.memory.upgrader = (flag.memory.upgrader || []).filter((e: string) => Game.getObjectById(e as any));
        flag.memory.carrier = (flag.memory.carrier || []).filter((e: string) => Game.getObjectById(e as any));
        const upgraderCnt = flag.memory.upgrader.map((e: string) => Game.getObjectById(e as any))
            .filter((e: any) => room?.level >= 6 || (e.ticksToLive || 1500) > 150).length;
        const carrierCnt = flag.memory.carrier.map((e: string) => Game.getObjectById(e as any))
            .filter((e: any) => room?.level >= 6 || (e.ticksToLive || 1500) > 150).length;

        const pc: any = Game.powerCreeps[flag.getNameSplit()[2]];
        if (pc && pc.ticksToLive > 500 && pc.isFree()) {
            if (room && room.my && !room.controller.isPowerEnabled) {
                if (upgraderCnt <= 6 || room.level >= 5) pc.addTask(UtilsTask.task(room.controller, "roomPowerEnable"));
            } else if (room?.controller?.isPowerEnabled && room.level >= 6 && room.storage && room.terminal
                && pc.needOpStorage(room.storage)) {
                // 判据统一到 needOpStorage：原来这里是「能量 > 90 万 + ops ≥ 100」，
                // 对 T3 储备房（storage 4.7M 化合物、能量仅 14 万）恒假，效果断档后自锁。
                pc.addTask(UtilsTask.task(pc.mainRoom().storage, "goToNearPop"));
                pc.addTask(UtilsTask.task(room.storage, "OpStorage"));
            }
        }

        // 仅在重置前等储备，失去所有权后不阻塞重新占领。
        if (!room || !room.my || room.level === 8
            || (room.level === 7 && room.controller.progressTotal - room.controller.progress < 80000)) {
            const claimer = Game.getObjectById(flag.memory.claimer);
            if (!claimer && resetReserveReady(room, flag.memory)) {
                const tasks = [UtilsTask.taskFlag(flag, "GCLClaim", "RegisterGCLClaim")];
                StationHive.trySpawn(spawnRoom, spawnRoom.name, pro.claimer, pro.ClaimerRole, tasks);
            }
        }

        if (room) {
            if (room.level < 7 || (room.level === 7 && room.controller.progressTotal - room.controller.progress >= 80000))
                delete flag.memory.reserveWaitSince;
            if (!flag.centerCarrier && room.level >= 6 && room.terminal && room.storage) {
                const tasks = [UtilsTask.taskFlag(flag, "GCLCenterCarrier", "RegisterGCLCenterCarrier")];
                StationHive.trySpawn(spawnRoom, spawnRoom.name, pro.centerCarrier, pro.carrierRole, tasks);
            }

            const carrierCntNeed = !needsGclHaul(room, flag) ? 0
                : !room.storage ? Math.min(GCL_MAX_CARRIERS, Math.max(2, upgraderCnt * 2))
                    : Math.max(1, Math.min(GCL_MAX_CARRIERS, Math.ceil((300000 - localEnergy(room)) / 50000)));
            if (carrierCnt < carrierCntNeed && gclSupplyDonor(spawnRoom)) {
                const tasks = [UtilsTask.taskFlag(flag, "GCLCarrier", "RegisterGCLCarrier")];
                StationHive.trySpawn(spawnRoom, spawnRoom.name, pro.carrier, pro.carrierRole, tasks);
            }

            if ((flag.memory.lastSpawnUpgrade || 0) < Game.time && upgraderCnt < pro.getUpgraderCntNeed(flag, room)) {
                let tasks = [UtilsTask.taskFlag(flag, "GCLUpgraderNoStorage", "RegisterGCLUpgraderNoStorage")];
                let boostLevel = -1;
                const outRoomBoost = room.level >= 6 && room.lab.length >= 1;
                const body = outRoomBoost ? pro.highLevelUpgrade : pro.lowerLevelUpgrade;
                const partCnt = body.filter((e: any) => e === WORK).length;
                if (spawnRoom.storage && !outRoomBoost) boostLevel = StationLab.boostAbleLevel(spawnRoom, "upgradeController", partCnt, 2);
                if (boostLevel >= 0) tasks = tasks.concat(StationLab.generatorBoostLevelTask(spawnRoom, "upgradeController", partCnt, boostLevel));
                if (StationHive.trySpawn(spawnRoom, spawnRoom.name, body, pro.upgraderRole, tasks)) {
                    flag.memory.lastSpawnUpgrade = Game.time + 100;
                }
            }
        }
    },

    /**
     * 升级位分配：先按 renew 需求选人，再做二分图匹配；已全部就位时改用
     * 「相邻两两交换 / 空位挪人」的低成本调整，避免每 tick 重算匹配。
     */
    movePos(flag: any): void {
        if (!flag.room) return;
        const available = [flag.room.storage, flag.room.terminal].filter(o => o?.store.energy > 0);
        const poss = available.length === 1 ? flag._poss.filter((p: any) => p.isNearTo(available[0])) : flag._poss;
        let renewCnt = flag.room.level >= 6 ? (flag.room.level >= 7 ? 2 : 1) : 0;
        if (flag.room.lab.length === 0) renewCnt = 0; // 没有 lab 就不要 renew 了
        const getTTL = (a: any): number => (a.ticksToLive < 12 || !a.body.head().boost || a.memory.renewAble)
            ? (a.memory.renewAble ? -2000 : -a.ticksToLive) : a.ticksToLive;
        const upgrader = (flag.memory.upgrader || []).map((e: string) => Game.getObjectById(e as any))
            .filter((e: any) => (e && e.pos.inRangeTo(flag._storagePos, 2)) || (e && e.pos.inRangeTo(flag._terminalPos, 2)))
            .sort((a: any, b: any) => getTTL(a) - getTTL(b));

        for (let i = 0; i < Math.min(upgrader.length, renewCnt); i++) {
            if (upgrader[i].getPartCnt(WORK) > 35 && (upgrader[i].ticksToLive < 12 || !upgrader[i].body.head().boost)) {
                upgrader[i].memory.renewAble = i === 0 || (i <= 1 && upgrader[i].ticksToLive < 7);
            }
        }

        const set = new Set(poss.map((e: any) => e.hashCode()));
        if (upgrader.find((e: any) => !set.has(e.pos.hashCode()))) {
            bipartiteGraphMatching(upgrader.reverse(), poss, (a: any, b: any) => a.pos.isNearTo(b))
                .forEach((e: any) => e[0] && (e[0].memory.gclPos = e[1]));
        } else {
            for (let i = 0; i < upgrader.length; i++) upgrader[i].p = i;
            const nextPosHashMap: any = {};
            for (let i = 1; i < poss.length; i++) {
                for (let j = 0; j < i; j++) {
                    if (poss[i].isNearTo(poss[j])) nextPosHashMap[poss[i].hashCode()] = poss[j];
                }
            }
            const creepHashMap: any = {};
            upgrader.forEach((e: any) => { creepHashMap[e.pos.hashCode()] = e; });

            upgrader.find((e: any) => {
                const nextPos = nextPosHashMap[e.pos.hashCode()];
                const nextCreep = creepHashMap[nextPos && nextPos.hashCode()];
                if (nextCreep && e.p < nextCreep.p) {
                    e.memory.gclPos = nextCreep.pos;
                    nextCreep.memory.gclPos = e.pos;
                    return true;
                } else if (!nextCreep && nextPos) {
                    e.memory.gclPos = nextPos;
                    return true;
                }
                return false;
            });
        }
    },

    /** 与其它正常房做化合物/能量的双向调剂（每次最多 7 次 send）。 */
    terminalProcess(flag: any, fromRoom: any): void {
        const room = flag.room;
        if (!room?.terminal || room.level < 6 || room.terminal.isActive?.() === false) return;

        const boostRes = GCL_BOOST_RES.filter((e: string) => StationCarry.roomMassStoreCnt(room, e) < 32000);
        let sentTime = 0;

        const targetRooms = ManagerRooms.getNormalRoom().filter((e: any) => e.name !== room.name && e.terminal
            && (typeof Utils === "undefined" || !Utils.terminalLinked || Utils.terminalLinked(room.name, e.name)))
            .map((e: any) => [e, Game.map.getRoomLinearDistance(e.name, room.name)])
            .sort((a: any, b: any) => a[1] - b[1]).map((e: any) => e[0]);

        // 先把本房 terminal 里不该留的资源全推给供能房
        room.terminal.store.getResTypeList().filter((e: string) => !TERMINAL_AVOID_RES.has(e))
            .forEach((e: string) => room.terminal.send(e, room.terminal.store[e], fromRoom.name));

        // Account for incoming intents before the engine updates the stores.
        let free = room.terminal.store.getFreeCapacity?.() ?? Math.max(0, TERMINAL_CAPACITY
            - (room.terminal.store.getUsedCapacity?.() ?? room.terminal.store.energy ?? 0));
        const reserved = new Set<string>();
        const needs = new Map<string, number>(boostRes.map((k: string) =>
            [k, 32000 - StationCarry.roomMassStoreCnt(room, k)]));
        for (const donor of targetRooms) {
            if (sentTime >= TERMINAL_SEND_BUDGET || free <= 5000) break;
            if (donor.terminal._send || donor.terminal.cooldown) continue;
            for (const [res, need] of needs) {
                if (need <= 0) continue;
                const amount = Math.min(need, free - 5000, donor.terminal.store[res] || 0,
                    StationCarry.roomMassStoreCnt(donor, res) - 6000);
                if (amount < 100 || donor.terminal.send(res, amount, room.name) !== OK) continue;
                needs.set(res, need - amount);
                free -= amount;
                reserved.add(donor.name);
                sentTime++;
                break;
            }
        }
        const myRoomEnergyCnt = StationCarry.roomMassStoreCnt(room, RESOURCE_ENERGY);
        const target = terminalBudget(room);
        let deficit = Math.min(free - GCL_TERMINAL_HEADROOM, target - (room.terminal.store.energy || 0));
        if (deficit >= 10000) {
            targetRooms.filter((e: any) => Game.map.getRoomLinearDistance(e.name, room.name) <= 12 && !e.terminal._send)
                .map((fromRoom2: any) => {
                    if (sentTime >= TERMINAL_SEND_BUDGET || deficit < 1000 || reserved.has(fromRoom2.name)) return;
                    const energyCnt = StationCarry.roomMassStoreCnt(fromRoom2, RESOURCE_ENERGY);
                    if (energyCnt > 300000 || (myRoomEnergyCnt < 300000 && energyCnt > 150000)) {
                        const amount = Math.min(20000, deficit);
                        if (fromRoom2.terminal.send(RESOURCE_ENERGY, amount, room.name) === OK) {
                            deficit -= amount;
                            free -= amount;
                            sentTime++;
                        }
                    }
                });
        }
        room._gclImportSpace = Math.max(0, free - GCL_TERMINAL_HEADROOM);
        if (sentTime) room._gclInbound = true;
    },

    /**
     * GCL 房只买不卖能量（15 tick 一次，RCL<6 的 GCL 房同样买）：
     *  · 撤掉本房所有残留能量卖单（GCL 房永不卖能量）；
     *  · 同房只留一张 ORDER_BUY energy 买单，按 storage 缺口挂 10 万~30 万大批单，
     *    出价对齐外部最低卖价/最高买价与历史均价的有竞争力区间；
     *  · 顺带 deal 吃进价格合理的便宜外部卖单加速成交（不为自己的买单付款）。
     */
    autoBuyGCLEnergyBoost(flag: any): void {
        const room = flag.room;
        if (!room || !isGclRoom(room)) return;
        if ((flag.memory.lastVis || 0) > Game.time - 15) return;
        flag.memory.lastVis = Game.time;
        const allOrders: any[] = _.values(Game.market.orders || {});
        for (const o of allOrders) {
            if (o && o.type === ORDER_SELL && o.resourceType === RESOURCE_ENERGY && o.roomName === room.name) {
                Game.market.cancelOrder(o.id);
            }
        }
        if (!room.terminal || !room.storage || !room.terminal.my) return;

        const avg = StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY) || 1;
        const storage = room.storage;
        const storageFree = storageSpace(storage);
        const termFree = Math.max(0, Math.min(room._gclImportSpace ?? Infinity, terminalBudget(room) - (room.terminal.store.energy || 0)));
        const myBuys = allOrders.filter((e: any) => e && e.remainingAmount > 0 && e.resourceType === RESOURCE_ENERGY
            && e.type === ORDER_BUY && e.roomName === room.name);
        for (let i = 1; i < myBuys.length; i++) Game.market.cancelOrder(myBuys[i].id);
        const myOrder = myBuys[0];

        const cacheList = (global as any).StrategyMarket?.getAllOrdersCacheList;
        const rawSells = typeof cacheList === "function"
            ? cacheList(RESOURCE_ENERGY, ORDER_SELL)
            : Game.market.getAllOrders({ resourceType: RESOURCE_ENERGY, type: ORDER_SELL });
        const rawBuys = typeof cacheList === "function"
            ? cacheList(RESOURCE_ENERGY, ORDER_BUY)
            : Game.market.getAllOrders({ resourceType: RESOURCE_ENERGY, type: ORDER_BUY });
        const extSells = (rawSells || []).filter((o: any) => o && o.amount > 0 && o.price > 0
            && !(Game.market.orders && Game.market.orders[o.id]) && !(o.roomName && Game.rooms?.[o.roomName]?.my))
            .sort((a: any, b: any) => a.price - b.price);
        let maxBuyPrice = 0;
        for (const o of rawBuys || []) {
            if (o && o.amount > 0 && o.price > maxBuyPrice
                && !(Game.market.orders && Game.market.orders[o.id]) && !(o.roomName && Game.rooms?.[o.roomName]?.my)) maxBuyPrice = o.price;
        }
        const minSellPrice = extSells.length ? extSells[0].price : 0;
        const priceCap = Math.max(avg * 2.5, 1);
        const target = Math.max(avg * 1.15, maxBuyPrice > 0 ? maxBuyPrice * 1.03 : 0, minSellPrice > 0 ? minSellPrice * 1.01 : 0);
        const price = Math.round(Math.min(priceCap, Math.max(target, avg * 1.05)) * 1000) / 1000;

        const demand = storageFree + termFree;
        if (termFree > 10000 && demand >= 100000) {
            const totalAmount = Math.min(300000, demand);
            if (!myOrder) {
                Game.market.createOrder({ type: ORDER_BUY, resourceType: RESOURCE_ENERGY, price, totalAmount, roomName: room.name });
            } else if (Math.abs(myOrder.price - price) / Math.max(price, 0.001) > 0.02) {
                Game.market.changeOrderPrice(myOrder.id, price);
            }
        }

        if (room.terminal.cooldown || room._gclInbound || termFree < 1000) return;
        for (const o of extSells) {
            const curFree = Math.max(0, terminalBudget(room) - (room.terminal.store.energy || 0));
            if (curFree < 1000) break;
            if (!(o.price <= Math.max(avg * 1.5, minSellPrice))) continue;
            let amt = Math.min(o.amount, curFree, 50000);
            let fee = Game.market.calcTransactionCost(amt, room.name, o.roomName) || 0;
            const unitFeeRatio = fee / amt;
            const termEnergy = () => room.terminal.store[RESOURCE_ENERGY] || 0;
            while (amt >= 500 && fee > termEnergy() - 1000) {
                amt = Math.floor(amt / 2);
                if (amt < 500) break;
                fee = Game.market.calcTransactionCost(amt, room.name, o.roomName) || 0;
            }
            if (!Number.isFinite(amt) || amt < 500 || !Number.isFinite(fee) || fee > termEnergy()) continue;
            if (o.price + unitFeeRatio * avg > avg * 1.6) continue;
            const code = Game.market.deal(o.id, amt, room.name);
            if (code === OK) break;
        }
    },

    lowerLevelUpgrade: ManagerCreeps.calcBodyPart([[WORK, 32], [CARRY, 2], [MOVE, 16]]),
    highLevelUpgrade: ManagerCreeps.calcBodyPart([[WORK, 42], [CARRY, 2], [MOVE, 6]]),
    carrier: ManagerCreeps.calcBodyPart([[CARRY, 25], [MOVE, 25]]),
    centerCarrier: ManagerCreeps.calcBodyPart([[CARRY, 40], [MOVE, 1]]),
    claimer: ManagerCreeps.calcBodyPart([[CLAIM, 1], [MOVE, 1]]),
    carrierRole: "GCLCarrier",
    centerCarrierRole: "GCLCenterCarrier",
    upgraderRole: "GCLUpgrader",
    ClaimerRole: "GCLClaimer",

    exec(room: any): void {
        const flag = room.flags("GCLRoom").head();
        const fromRoom = Game.rooms[flag.getRoomName()];
        if (!fromRoom) {
            Logger.log("GCL", "命名错误,GCLRoom_{主房间,从哪里生爬的}_{PC/带有storage的(3M以上的)}");
            return;
        }
        if ((Game.time + fromRoom.hashCode()) % 3 !== 0) return;
        pro.createStructs(flag);
        pro.movePos(flag);
        pro.terminalProcess(flag, fromRoom);
        pro.execSpawn(flag);
        if (Game.shard.name.startsWith("shard")) pro.autoBuyGCLEnergyBoost(flag);
    },
};

global.StrategyGCLRoom = pro;

export { pro as strategyGCLRoom };
