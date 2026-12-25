/**
 * deposit（存款矿）采集策略（原 modules/strategy_deposits.js，global.StrategyDeposits）。
 *
 * 每个 deposit 一条 `deposit_<出兵房>_<目标房>_<x>_<y>` 旗：
 *  · 开采爬 `harDeposits`（22W/6C/22M）挖矿，搬运爬 `carrierDeposits`（25C/25M）接货回家；
 *  · 「挖到多少刻度收手」由 `Memory.marketSettings.depositMaxCooldown` 控制，
 *    派新队与补员**同源**（不再给续派加 offset）；
 *  · 挨打后只暂停**还没派人**的任务（已开工的任务要么不做要么做完）；
 *  · boost 默认关闭（用户 2026-10-20），`Memory.marketSettings.depositBoost = true` 可开。
 */

/** shard3 缺省开采上限（用户 10-20 定为 70）：`lastCooldown` 是已挖刻度，越大越接近耗尽。 */
const MAX_COOL_DOWM_DEFAULT = (function (): number {
    if (Game.shard.name === "shard3") return 70;
    if (Game.shard.name === "shard2") return 100;
    if (Game.shard.name === "shard1") return 120;
    if (Game.shard.name === "shard0") return 120;
    return 50;
}());

/**
 * 当前开采上限。**每次读取都判 Memory**，改完立刻生效，不必重传代码
 * （原写法在模块加载时把常量算死，调参要等下一次 reload）。
 */
const maxCoolDown = (): number => {
    const knob = Number(Memory.marketSettings && Memory.marketSettings.depositMaxCooldown);
    return knob > 0 ? knob : MAX_COOL_DOWM_DEFAULT;
};

/** 是否还值得给该 deposit 派队（同时受静态上限与当前市场动态盈利上限约束）。 */
function canHarvestDeposit(data: any, homeRoom?: any): boolean {
    if (!data || Game.time >= data.disappearTime) return false;
    const hardLimit = maxCoolDown();
    if (data.lastCooldown >= hardLimit) return false;
    const depType = data.depositType;
    const flagObj = data.flagName && Game.flags ? Game.flags[data.flagName] : undefined;
    const flagHomeName = flagObj && typeof flagObj.getRoomName === "function" ? flagObj.getRoomName() : undefined;
    const room = homeRoom || (flagHomeName ? Game.rooms?.[flagHomeName] : undefined);
    if (depType && room?.name && global.StrategyMarket?.depositProfitableCooldown) {
        const profitCap = StrategyMarket.depositProfitableCooldown(
            room, depType, data.pathTime || 150, data.walkableAroundCnt || 1, hardLimit
        );
        if (profitCap !== undefined && data.lastCooldown >= profitCap) return false;
    }
    return true;
}

/** 挨打后「暂不派人」的冷却（tick）。 */
const ATTACKED_SLEEP = 1200;
/** 不值得去采的房间（过道/他人控制房）。 */
const AVOID_ROOMS = ["W30N51", "W30N50", "W34N50", "E44S40"];

/**
 * 可打的抢矿爬：非 NPC、带 WORK（采集）或 CARRY（运输）；
 * 大的攻击爬（ATTACK+RANGED_ATTACK >= 10）不选，避免小守卫去送。
 */
function isDepositThief(creep: any): boolean {
    if (!creep || creep.my || !creep.owner) return false;
    const username = creep.owner.username;
    if (!username || username === "Invader" || username === "Screeps") return false;
    if (typeof creep.getActiveBodyparts !== "function") return false;
    const work = creep.getActiveBodyparts(WORK);
    const carry = creep.getActiveBodyparts(CARRY);
    if (!work && !carry) return false;
    const combat = creep.getActiveBodyparts(ATTACK) + creep.getActiveBodyparts(RANGED_ATTACK);
    return combat < 10;
}
/** 采集爬优先于运输爬。 */
function depositThiefRank(creep: any): number {
    return creep.getActiveBodyparts(WORK) > 0 ? 0 : 1;
}
function isPlayerHostile(creep: any): boolean {
    if (!creep || creep.my || !creep.owner) return false;
    const username = creep.owner.username;
    return !!username && username !== "Invader" && username !== "Screeps";
}
function depositCombatParts(creep: any): number {
    if (!creep || typeof creep.getActiveBodyparts !== "function") return 0;
    return creep.getActiveBodyparts(ATTACK) + creep.getActiveBodyparts(RANGED_ATTACK);
}
/** 远程守卫目标优先级：敌方 ATTACK 先，其次 RANGED/WORK/CARRY/HEAL。 */
function depositGuardRank(creep: any): number {
    if (creep.getActiveBodyparts(ATTACK) > 0) return 0;
    if (creep.getActiveBodyparts(RANGED_ATTACK) > 0) return 1;
    if (creep.getActiveBodyparts(WORK) > 0) return 2;
    if (creep.getActiveBodyparts(CARRY) > 0) return 3;
    return 4;
}
function depositGuardGarrison(creep: any, flag: any): void {
    if (!flag || !flag.pos) return;
    if (creep.hits < creep.hitsMax && creep.getActiveBodyparts(HEAL)) creep.heal(creep);
    const range = creep.pos.getRangeTo(flag.pos);
    if (range < 3 || range > 4) {
        creep.moveTo(flag.pos, {range: 3, reusePath: 10, maxRooms: 1});
    }
}
/** 远程守卫贴身威胁时向远处退一格。 */
function depositGuardKite(creep: any, threats: any[]): boolean {
    if (!threats || !threats.length) return false;
    const room: any = creep.room;
    const terrain = Game.map && Game.map.getRoomTerrain && Game.map.getRoomTerrain(room.name);
    const currentDist = Math.min(...threats.map((e: any) =>
        Math.max(Math.abs(creep.pos.x - e.pos.x), Math.abs(creep.pos.y - e.pos.y))));
    let best: any = null;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        if (!dx && !dy) continue;
        const x = creep.pos.x + dx; const y = creep.pos.y + dy;
        if (x < 1 || x > 48 || y < 1 || y > 48) continue;
        if (terrain && terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
        // 不往别人/敌人站着的格子退（引擎会拒绝移动，原地挨打）。
        if (room.lookForAt && typeof LOOK_CREEPS !== "undefined"
            && (room.lookForAt(LOOK_CREEPS, x, y) || []).length) continue;
        // 城墙/塔/extension 等障碍建筑同样不能落脚。
        if (room.lookForAt && typeof LOOK_STRUCTURES !== "undefined"
            && typeof OBSTACLE_OBJECT_TYPES !== "undefined"
            && (room.lookForAt(LOOK_STRUCTURES, x, y) || [])
                .some((st: any) => (OBSTACLE_OBJECT_TYPES as unknown as string[]).includes(st.structureType))) continue;
        const dist = Math.min(...threats.map((e: any) =>
            Math.max(Math.abs(x - e.pos.x), Math.abs(y - e.pos.y))));
        if (!best || dist > best.dist) best = {x, y, dist};
    }
    // 没有比当前更远的落脚点：原地输出/自愈，别做无意义移动。
    if (!best || best.dist <= currentDist) return false;
    const dir = best.x > creep.pos.x ? (best.y > creep.pos.y ? 4 : best.y < creep.pos.y ? 2 : 3)
        : best.x < creep.pos.x ? (best.y > creep.pos.y ? 6 : best.y < creep.pos.y ? 8 : 7)
        : (best.y > creep.pos.y ? 5 : 1);
    creep.move(dir);
    return true;
}

/**
 * 用户 2026-12-09：E29S31 是 Zortea 的 RCL8 核心房（其另有 E29S27/E31S34，均 RCL8）。
 * 五格（房间线性距离）范围内的 deposit 房遇到 Zortea 时用远程 22R25M3H 风筝驻守。
 * **坦克小队只属于 PB 的 Zortea 特殊房采集队**（strategy_powerBank）：
 * deposit 和 PowerBank 相互独立 —— deposit 守卫一律 10A11M1H（普通房）/ 远程守卫
 * （Zortea 特殊房），不会因为房里恰好有 PB 就派坦克。
 *
 * 实况记录（shard2，2026-12-09 查证）：
 *   - E31S30（deposit_E34S29_E31S30_44_33，距 E29S31 两格）：
 *     2× attacker-E29S31（24A25M1H）+ depositHarvester（24W1C25M）
 *     + 2× hwCollector（25C25M），正在抢采；是当前唯一在五格内的 deposit 房。
 *   - E40S33 是 Dakryolith 的 25A（不是 Zortea），E54S30 是 mikumiku 的采集爬，
 *     都按普通房处理（只有采集/运输爬才派 10A 小守卫）。
 *   - E37S30 距 E29S31 八格，暂未发现 Zortea，保持普通。
 */
const ZORTEA_CORE_ROOM = "E29S31";
const ZORTEA_SPECIAL_RADIUS = 5;
const ZORTEA_USER_ID = "578aa3883fd9069e6b56c901";
function isZorteaSpecialRoom(roomName: string): boolean {
    if (!roomName || !Game.map || !Game.map.getRoomLinearDistance) return false;
    try {
        return Game.map.getRoomLinearDistance(ZORTEA_CORE_ROOM, roomName) <= ZORTEA_SPECIAL_RADIUS;
    } catch (e) {
        return false;
    }
}
function isZorteaCreep(creep: any): boolean {
    if (!creep || !creep.owner) return false;
    return creep.owner.id === ZORTEA_USER_ID || creep.owner.username === "Zortea";
}
/**
 * 用户 2026-12-09（E50S30 的 a#B3D0C785）：小型「一体机」= 玩家 hybrid
 * （远程 + 奶、带强化、≤30 部件）还活着时，这个 deposit 直接放弃：
 * 不采集、不防守，撤任务。实测配置 3T(XGHO2)+8RA(XKHO2)+4M(XZHO2)+5H(XLHO2)，
 * 满速风筝，10A 近战守卫追不上、远程守卫不强化也打不动。
 */
function smallHybridThreat(room: any): any {
    if (!room || typeof room.find !== "function") return null;
    return (room.find(FIND_HOSTILE_CREEPS) || []).find((c: any) =>
        c && isPlayerHostile(c)
        && c.body && c.body.filter((p: any) => p.hits > 0).length <= 30
        && c.getActiveBodyparts(RANGED_ATTACK) > 0
        && c.getActiveBodyparts(HEAL) > 0
        && c.body.some((p: any) => p.hits > 0 && p.boost)) || null;
}

/** 登记搬运爬到旗记忆。 */
Creep.prototype.registerHarvestDepositCarrier = function (this: any): void {
    const headTask = this.headTask();
    const flag: any = Game.flags[headTask.flagName];
    if (flag) {
        flag.memory.carriers = flag.memory.carriers || [];
        if (!flag.memory.carriers.contains(this.id)) flag.memory.carriers.push(this.id);
    }
};

/** 登记开采爬到旗记忆（并将死前 50 tick 解除钉住）。 */
Creep.prototype.registerHarvestDeposit = function (this: any): void {
    const headTask = this.headTask();
    const flag: any = Game.flags[headTask.flagName];
    if (flag) {
        flag.memory.harvesters = flag.memory.harvesters || [];
        if (!flag.memory.harvesters.contains(this.id)) flag.memory.harvesters.push(this.id);
    }
    if (this.ticksToLive < 50 && this.ticksToLive % 3 === 0) {
        this.memory.dontPullMe = false;
    }
};

/** 首次抵达：记录实测行军时间（旗上取最小值，供后续补员算提前量）。 */
Creep.prototype.concatDeposit = function (this: any): void {
    const headTask = this.headTask();
    this.memory.concated = true;
    const flag: any = Game.flags[headTask.flagName];
    const pathTime = Math.min(300, 1470 - this.ticksToLive); // 预留 30 tick
    if (flag && (!flag.memory.pathTime || flag.memory.pathTime > pathTime)) {
        flag.memory.pathTime = pathTime;
    }
};

/** 开采爬主循环：走到 deposit 挖矿，首次抵达记 pathTime；掉血则给旗打「挨打」标记。 */
Creep.prototype.harvestDeposit = function (this: any): void {
    const task = this.headTask();
    if (Game.shard?.name === "shard3" && task?.flagName) {
        const flag: any = Game.flags[task.flagName];
        if (!flag) return pro.sendDepositCreepHome(this);
        const target: any = Game.getObjectById(task.id);
        if (target) flag.memory.lastCooldown = target.lastCooldown;
        const noHauler = !flag.memory.carriers?.some((id: string) => Game.getObjectById(id as any))
            && !Object.values(Game.creeps || {}).some((c: any) => c?.memory?.role === "carrierDeposits"
                && c.headTask?.()?.flagName === task.flagName);
        const trip = flag.memory.pathTime || 50 * Game.map.getRoomLinearDistance(this.memory.roomName, task.roomName);
        if (this.room.name !== task.roomName && this.ticksToLive < trip + 30 && !this.memory.concated)
            return pro.sendDepositCreepHome(this);
        if ((this.room.name === task.roomName && !target) || (noHauler && this.storeUsed() > 0
            && (this.freeCapacity() < this.getPartCnt(WORK) || this.ticksToLive <= trip + 50)))
            return pro.sendDepositCreepHome(this);
        // 节点冷却期间原地待命，方便搬运爬接货；登记流程另行运行，仍会追踪这只爬。
        if (target?.cooldown > 0 && this.pos.isNearTo(target) && this.memory.concated
            && this.hits === this.hitsMax) return;
    }
    if (this.hits < this.hitsMax - 1000 && this.lastTask().flagName) {
        const flag: any = Game.flags[this.lastTask().flagName];
        if (flag && !this.memory.attacked) {
            flag.memory.beAttackTime = Game.time;
            this.memory.attacked = true;
        }
    }
    if (task.roomName !== this.room.name) {
        this.goTo(task);
    } else {
        const deposit: any = Game.getObjectById(task.id);
        if (this.freeCapacity() < this.getPartCnt(WORK)) {
            // 身上卸不掉货：什么都不做，等搬运爬来接
        } else if (deposit && this.harvest(deposit) === ERR_NOT_IN_RANGE) {
            // walkableAroundCnt ≈ 16-24 次 lookFor，按 tick 缓存，避免每 tick 重算
            if (!this._walkableCache || this._walkableCache.tick !== Game.time || this._walkableCache.id !== deposit.id) {
                this._walkableCache = { tick: Game.time, id: deposit.id, value: deposit.pos.walkableAroundCnt(true) };
            }
            // 没得走的时候放弃，免得消耗太多 CPU
            if (!this.pos.inRangeTo(deposit, 2) || this._walkableCache.value > 0) this.goTo(deposit);
        }
        if (deposit && this.pos.isNearTo(deposit) && !this.memory.concated) this.concatDeposit();
    }
};

/** 搬运爬主循环：从开采爬/墓碑接货，攒够或该回家时回收卸货。 */
Creep.prototype.carryDeposit = function (this: any): void {
    const task = this.headTask();
    // ⚠️ 旗子没了就**无论在哪都直接回家**：原来只在「已到目标房」那支里查旗，
    // 在途的爬会一直朝已经没有任务的目标房赶，到了才发现没活干、站着老死。
    if (task && task.flagName && !Game.flags[task.flagName]) {
        pro.sendDepositCreepHome(this);
        return;
    }
    if (task.roomName !== this.room.name) {
        this.goTo(task);
    } else {
        const flag: any = Game.flags[task.flagName];
        if (!flag) {
            pro.sendDepositCreepHome(this);
            return;
        }
        flag.memory.harvesters = flag.memory.harvesters || [];
        const deposit: any = Game.getObjectById(task.id);
        if (deposit) flag.memory.lastCooldown = deposit.lastCooldown;
        // 开采爬全走了之后给最后一只搬运爬一个有界收货窗口（含到达采集上限或 deposit 衰减后）
        if (flag.memory.harvesters.length) flag.memory.waitTime = 0;
        else if (!deposit || !canHarvestDeposit(flag.memory)) flag.memory.waitTime = (flag.memory.waitTime || 0) + 1;
        // concatDeposit 减掉了 30 tick 并记录最快采集爬的用时；
        // 这里补回该偏移，并留出赶回仓库卸货的时间。
        const trip = flag.memory.pathTime;
        const returnAt = trip ? Math.max(Math.ceil(trip * 1.2), trip + 50) : 720;
        if (this.ticksToLive <= returnAt || this.storeFull() || flag.memory.waitTime > 100) {
            flag.memory.carriers = flag.memory.carriers || [];
            // 「把自己摘掉」：原写法 `if (!contains) without` 恒为空操作
            flag.memory.carriers = flag.memory.carriers.without(this.id);
            this.popTask();
            this.addTask([UtilsTask.taskData("recycleCreep")]);
            this.fillAllMainRoomStorage();
            this.execLastTask();
            // 回家决定必须立即生效：继续执行会压栈捡货、moveTo 覆盖 recycle 的移动意图
            return;
        }

        if (this.ticksToLive % 20 === 0) {
            const tombstone: any = this.pos.findClosestByPath(FIND_TOMBSTONES, {
                filter: (e: any) => e.store.getResTypeList().length
                    && e.store.getUsedCapacity("energy") < e.store.getUsedCapacity(), range: 3,
            });
            this.carryAll(tombstone);
        }

        if (this.ticksToLive % 20 === 10) {
            const dropRes: any = this.pos.findClosestByPath(FIND_DROPPED_RESOURCES);
            if (dropRes) {
                this.addTask(UtilsTask.task(dropRes, "pickupRes", undefined, { resType: dropRes.resourceType }));
                return;
            }
        }

        const needTransferCreep: any = flag.memory.harvesters.map((id: string) => Game.getObjectById(id as any))
            .filter((e: any) => e && e.storeUsed() >= 20).head();
        if (needTransferCreep && this.pos.isNearTo(needTransferCreep)) {
            needTransferCreep.transfer(this, needTransferCreep.store.getResTypeList()[0]);
        } else if (needTransferCreep) {
            this.moveTo(needTransferCreep);
        }

        if (!needTransferCreep && flag && this.pos.getRangeTo(flag) > 3) {
            this.moveTo(flag);
        }
    }
};

/**
 * deposit 守卫：优先杀采集爬，其次运输爬；杀完在 deposit 附近驻守，
 * 不追大的攻击爬；旗被撤或 TTL 不足才回家回收。
 */
(Creep.prototype as any).depositDefender = function (this: any): void {
    const task = this.headTask();
    if (!task) return;
    const flag: any = Game.flags[task.flagName];
    if (!flag) return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    if (this.pos.roomName !== task.room) {
        this.goTo(new RoomPosition(25, 25, task.room));
        return;
    }
    const room: any = Game.rooms[task.room];
    if (!room) {
        this.goTo(new RoomPosition(25, 25, task.room));
        return;
    }
    const thieves = room.find(FIND_HOSTILE_CREEPS).filter(isDepositThief)
        .sort((a: any, b: any) => depositThiefRank(a) - depositThiefRank(b)
            || this.pos.getRangeTo(a.pos) - this.pos.getRangeTo(b.pos));
    if (!thieves.length) {
        // 杀完/暂时没有目标：驻守。大攻击爬不在目标列表里，守卫不主动送。
        if (this.ticksToLive <= 200) {
            if (flag.memory.defender === this.name) delete flag.memory.defender;
            return pro.sendDepositCreepHome(this);
        }
        if (this.hits < this.hitsMax && this.getActiveBodyparts(HEAL)) this.heal(this);
        // 用户 2026-12-08：驻守不要落在 deposit 两格内，避免堵住采集路线。
        // 保持在 range 3~4 的环上；太近/太远都回到 range 3。
        if (flag.pos) {
            const range = this.pos.getRangeTo(flag.pos);
            if (range < 3 || range > 4) {
                this.moveTo(flag.pos, {range: 3, reusePath: 10, maxRooms: 1});
            }
        }
        return;
    }
    const target = thieves[0];
    if (!target) return;
    if (this.pos.isNearTo(target)) {
        this.attack(target);
        return;
    }
    if (this.hits < this.hitsMax && this.getActiveBodyparts(HEAL)) this.heal(this);
    this.moveTo(target, {range: 1, reusePath: 4, maxRooms: 1});
};

/** deposit 远程守卫：优先攻击敌方 ATTACK，其次 RANGED/WORK/CARRY/HEAL；无目标驻守 range 3~4。 */
(Creep.prototype as any).depositRangedGuard = function (this: any): void {
    const task = this.headTask();
    if (!task) return;
    const flag: any = Game.flags[task.flagName];
    if (!flag) return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    if (this.pos.roomName !== task.room) {
        this.goTo(new RoomPosition(25, 25, task.room));
        return;
    }
    const room: any = Game.rooms[task.room];
    if (!room) {
        this.goTo(new RoomPosition(25, 25, task.room));
        return;
    }
    const enemies = room.find(FIND_HOSTILE_CREEPS).filter(isPlayerHostile)
        .filter((c: any) => depositCombatParts(c) > 0 || c.getActiveBodyparts(WORK) > 0
            || c.getActiveBodyparts(CARRY) > 0 || c.getActiveBodyparts(HEAL) > 0)
        .sort((a: any, b: any) => depositGuardRank(a) - depositGuardRank(b)
            || this.pos.getRangeTo(a.pos) - this.pos.getRangeTo(b.pos));
    if (!enemies.length) {
        if (this.ticksToLive <= 300) {
            if (flag.memory.rangedGuard === this.name) delete flag.memory.rangedGuard;
            return pro.sendDepositCreepHome(this);
        }
        // deposit 与 PB 独立：远程守卫只处理 deposit 房里的玩家爬，不管 PB（PB 由 PB 模块负责）。
        return depositGuardGarrison(this, flag);
    }
    const target = enemies[0];
    const range = this.pos.getRangeTo(target.pos);
    if (this.hits < this.hitsMax && this.getActiveBodyparts(HEAL)) this.heal(this);
    if (range <= 3 && this.getActiveBodyparts(RANGED_ATTACK)) this.rangedAttack(target);
    const melee = enemies.filter((e: any) => e.getActiveBodyparts(ATTACK) > 0
        && this.pos.getRangeTo(e.pos) <= 2);
    if (melee.length) {
        depositGuardKite(this, melee);
        return;
    }
    if (range > 3) this.moveTo(target, {range: 3, reusePath: 4, maxRooms: 1});
};

const pro: any = {
    /**
     * 任务没了（旗被撤/完成/目标消失）时把 deposit 爬送回家：
     * 弹任务 → 回收 → 卸货到主房。判据只看「任务还在不在」，与爬在哪无关。
     */
    sendDepositCreepHome(creep: any): void {
        if (!creep) return;
        creep.popTask();
        creep.addTask([UtilsTask.taskData("recycleCreep")]);
        creep.fillAllMainRoomStorage();
        creep.execLastTask();
    },

    /** 观察到的 deposit 建立/更新对应旗（避免去 AVOID_ROOMS）。 */
    createOrUpdateDepositMission(targetRoomName: string, depositData: any): any {
        if (AVOID_ROOMS.indexOf(targetRoomName) !== -1) return;
        // 用户 2026-12-09：小一体机还活着 → 不建任务；且放弃过的房间在本次 deposit
        // 消失前不再重建（否则它回家补能/短暂离开时又派一批采集爬去送）。
        if (smallHybridThreat(Game.rooms[targetRoomName])) return;
        const abandon = Memory.depositAbandon && Memory.depositAbandon[targetRoomName];
        if (abandon > Game.time) return;
        const spawnRoomName = StationObserver.getClosedMyRoomName(targetRoomName);
        if (!spawnRoomName || Memory.rooms?.[spawnRoomName]?.pauseDeposit) return;
        const flagName = "deposit_" + spawnRoomName + "_" + targetRoomName + "_" + depositData.x + "_" + depositData.y;
        const existing = Game.flags[flagName];
        // observer 可以退役一个已有任务，但绝不重建已经关掉的任务（含恰好等于上限或无利可图）
        if (!existing && !canHarvestDeposit(depositData, Game.rooms[spawnRoomName])) return;
        const data = {...depositData, flagName, roomName: targetRoomName};
        const create = (): boolean => {
            if (!existing) {
                const result = new RoomPosition(data.x, data.y, targetRoomName).createFlag(flagName);
                if (typeof result === "number" && result < 0 && !Game.flags[flagName]) return false;
                if (!Game.flags[flagName]) data.depositCreatedAt = Game.time;
            }
            Object.assign(Memory.flags[flagName] ||= {}, data);
            return true;
        };
        if (!existing && global.ResourceDispatch)
            return ResourceDispatch.offer("deposit", flagName, spawnRoomName, data, create);
        return create();
    },

    /** 派开采爬（22W/6C/22M，可选 1 级采集+容量强化）。 */
    trySpawnHarDeposits(room: any, memory: any, needBoost: boolean): void {
        const body = ManagerCreeps.calcBodyPart({ [WORK]: 22, [CARRY]: 6, [MOVE]: 22 });
        const boostRes = { [BOOST_RES.harvest[1]]: 30 * 22, [BOOST_RES.capacity[1]]: 30 * 6 };
        const tasks = [UtilsTask.taskData("harvestDeposit", "registerHarvestDeposit", memory)];
        if (needBoost && StationLab.boostAble(room, boostRes)) {
            tasks.push(StationLab.generatorBoostResTask(boostRes, room).head());
        }
        StationHive.trySpawn(room, room.name, body, "harDeposits", tasks);
    },

    /** 派搬运爬（25C/25M，可选容量强化）。 */
    trySpawnCarryDeposits(room: any, memory: any, needBoost?: boolean): void {
        const body: any[] = [];
        for (let i = 0; i < 25; i++) body.push(CARRY, MOVE);
        const tasks = [UtilsTask.taskData("carryDeposit", "registerHarvestDepositCarrier", memory)];
        const boostRes = { [BOOST_RES.capacity[1]]: 30 * 25 };
        if (needBoost && StationLab.boostAble(room, boostRes)) {
            tasks.push(StationLab.generatorBoostResTask(boostRes, room).head());
        }
        StationHive.trySpawn(room, room.name, body, "carrierDeposits", tasks);
    },

    /** 清理到期/已无在役爬的 deposit 旗（每 tick 一次即可）。 */
    cleanFlag(): void {
        const game: any = Game;
        if (game._depositCleanFlag) return;
        game._depositCleanFlag = true;
        ManagerFlags.getFlagsByPrefix("deposit").forEach((flag: any) => {
            const home: any = Game.rooms[flag.getRoomName()];
            if (!home || !home.my || home.memory?.pauseDeposit) return flag.remove();
            // 用户 2026-12-09：小一体机（远程+奶、带强化）还活着 → 放弃该 deposit：
            // 不采集、不防守，撤旗并把在岗/在途爬全部送回家。
            const target = Game.rooms[(flag.memory && flag.memory.roomName) || (flag.pos && flag.pos.roomName)];
            if (smallHybridThreat(target)) {
                // 用户 2026-12-09：看到小一体机还活着 → 放弃这个 deposit，并且
                // 在本次 deposit 消失前**不再重建任务**（不要一直送爬）。
                const roomName = (flag.memory && flag.memory.roomName) || (flag.pos && flag.pos.roomName);
                Memory.depositAbandon = Memory.depositAbandon || {};
                Memory.depositAbandon[roomName] = (flag.memory && flag.memory.disappearTime) || Game.time + 5000;
                (Object.values(Game.creeps) as any[]).forEach((creep: any) => {
                    const task = creep.headTask && creep.headTask();
                    if (task && task.flagName === flag.name) pro.sendDepositCreepHome(creep);
                });
                flag.remove();
                return;
            }
            if (canHarvestDeposit(flag.memory, home)) return;
            // 用户 2026-12-07：超出采集上限（shard2 lastCooldown ≥ 100）或 deposit
            // 已消失时，直接撤旗并把**所有关联任务**清掉 —— 在岗/在途的采掘与搬运
            // 都送回家回收，不再等它们自然收工（旧逻辑会为了在岗爬保留旗子）。
            (Object.values(Game.creeps) as any[]).forEach((creep: any) => {
                const task = creep.headTask && creep.headTask();
                if (task && task.flagName === flag.name) pro.sendDepositCreepHome(creep);
            });
            flag.remove();
        });
    },
    trySpawnDepositDefender(home: any, flag: any): void {
        if (!home || !flag || !home.my) return;
        const targetName = flag.memory.roomName || (flag.pos && flag.pos.roomName);
        if (!targetName) return;
        const room = Game.rooms[targetName];
        if (!room) {
            // 目标房没视野时用 home 的 observer 扫描；车/守卫本身到场后也会带视野。
            if (Game.time - (flag.memory.defenderScanAt || 0) >= 37
                && typeof StationObserver !== "undefined" && StationObserver.requestRoom
                && StationObserver.requestRoom(targetName, home.name, true)) {
                flag.memory.defenderScanAt = Game.time;
            }
            return;
        }
        const hostiles = room.find(FIND_HOSTILE_CREEPS).filter(isPlayerHostile);
        // 用户 2026-12-09：deposit 和 PowerBank 独立 —— 房里有没有 PB 与 deposit 防守无关，
        // 一律走 10A11M1H（普通房）/ 远程守卫（Zortea 特殊房），不再派 PB 坦克小队。
        const zorteaHostiles = hostiles.filter(isZorteaCreep);
        if (zorteaHostiles.length && isZorteaSpecialRoom(targetName)) {
            // 用户 2026-12-09：E29S31 五格内的 deposit 房遇到 Zortea 时，纯 deposit
            // 用远程 22R25M3H 驻守（能风筝这两只 24A 近战爬）；没遇到 Zortea 就走
            // 普通流程（10A 小守卫）。顺手记录每房遭遇，方便以后核对特殊房清单。
            if (Game.time - (flag.memory.zorteaSeenAt || 0) > 100) {
                flag.memory.zorteaSeenAt = Game.time;
                flag.memory.zorteaSample = zorteaHostiles.slice(0, 3).map((c: any) => c.name);
            }
            pro.trySpawnDepositRangedGuard(home, flag);
            return;
        }
        // 用户 2026-12-09：远程守卫在岗（含 spawning）就够了，不再派 10A 近战；
        // 已在岗的近战小守卫直接召回，避免两只驻守爬抢位/堵路。
        const rangedGuard = flag.memory.rangedGuard && Game.creeps[flag.memory.rangedGuard];
        if (rangedGuard) {
            const meleeDefender = flag.memory.defender && Game.creeps[flag.memory.defender];
            if (meleeDefender) pro.sendDepositCreepHome(meleeDefender);
            if (flag.memory.defender) delete flag.memory.defender;
            return;
        }
        const looters = hostiles.filter(isDepositThief);
        if (!looters.length) return;
        if (flag.memory.defender && Game.creeps[flag.memory.defender]) return;
        if (flag.memory.defender) delete flag.memory.defender;
        if (flag.memory.defenderAt && Game.time - flag.memory.defenderAt < 300) return;
        const body = [...Array(10).fill(ATTACK), ...Array(11).fill(MOVE), HEAL];
        const tasks = [UtilsTask.taskData("depositDefender", undefined, {
            room: targetName, home: home.name, flagName: flag.name,
        })];
        home.spawnFailure = false;
        const name = StationHive.trySpawn(home, home.name, body, "depositDefender", tasks);
        if (name) {
            flag.memory.defender = name;
            flag.memory.defenderAt = Game.time;
        }
    },
    /**
     * 用户 2026-12-09：Zortea 五格内的 deposit 房，只有**近期真出现过 Zortea 敌爬**
     * （或在视野中看到 Zortea）时才先派 5,300 E 远程守卫，避免无敌房白烧一倍孵化能量。
     */
    trySpawnDepositGuardFirst(home: any, flag: any): boolean {
        const targetName = flag.memory.roomName || (flag.pos && flag.pos.roomName);
        if (!isZorteaSpecialRoom(targetName)) return false;
        const room = Game.rooms[targetName];
        const seesZortea = !!(room && room.find(FIND_HOSTILE_CREEPS).some((c: any) => isPlayerHostile(c) && isZorteaCreep(c)));
        const seenRecently = !!(flag.memory.zorteaSeenAt && Game.time - flag.memory.zorteaSeenAt < 3000);
        if (!seesZortea && !seenRecently) return false;
        if (seesZortea) flag.memory.zorteaSeenAt = Game.time;
        if (flag.memory.rangedGuard && Game.creeps[flag.memory.rangedGuard]) return false;
        pro.trySpawnDepositRangedGuard(home, flag);
        return true;
    },
    trySpawnDepositRangedGuard(home: any, flag: any): void {
        const targetName = flag.memory.roomName || flag.pos.roomName;
        if (flag.memory.rangedGuard && Game.creeps[flag.memory.rangedGuard]) return;
        if (flag.memory.rangedGuard) delete flag.memory.rangedGuard;
        if (flag.memory.rangedGuardAt && Game.time - flag.memory.rangedGuardAt < 300) return;
        const body = [...Array(22).fill(RANGED_ATTACK), ...Array(25).fill(MOVE), ...Array(3).fill(HEAL)];
        const roomEnergy = home.currentEnergyAvailable ?? home.energyAvailable;
        if (roomEnergy < body.reduce((n: number, p: any) => n + (BODYPART_COST as any)[p], 0)) return;
        // 用户 2026-12-09：远程守卫**不强化**，省化合物；22R 不强化也能风筝
        // 24A 近战爬（模拟 55~72 tick 全灭、满血）。
        const tasks = [UtilsTask.taskData("depositRangedGuard", undefined, {
            room: targetName, home: home.name, flagName: flag.name,
        })];
        home.spawnFailure = false;
        const name = StationHive.trySpawn(home, home.name, body, "depositRangedGuard", tasks);
        if (name) {
            flag.memory.rangedGuard = name;
            flag.memory.rangedGuardAt = Game.time;
        }
    },
    /** 每房每 3 tick 的 deposit 派兵 pass。 */
    exec(room: any): void {
        pro.cleanFlag();
        if (room.memory?.pauseDeposit) return;
        if (global.taskDispatchThrottle !== false && (Game.time + room.hashCode()) % 3 !== 0) return;
        ManagerFlags.getFlagsByPrefixAndRoom("deposit", room.name).forEach((flag: any) => {
            flag.memory.flagName = flag.name;
            if (!flag.memory.harvesters) flag.memory.harvesters = [];
            else flag.memory.harvesters = flag.memory.harvesters.filter((id: string) => Game.getObjectById(id as any));
            if (!flag.memory.carriers) flag.memory.carriers = [];
            else {
                flag.memory.carriers = flag.memory.carriers.filter((id: string) => {
                    const creep: any = Game.getObjectById(id as any);
                    if (creep) return creep.headTask() && creep.headTask().taskName === "carryDeposit";
                    return false;
                });
            }
            if (!flag.memory.walkableAroundCnt) {
                flag.memory.walkableAroundCnt = Math.min(flag.pos.walkableAroundCnt(), 3);
            }
            if (canHarvestDeposit(flag.memory, room)) {
                // 用户 2026-12-09：Zortea 特殊房先派远程守卫；守卫没孵出前
                // 不派采集/运输，避免 spawn 被采集爬占满、守卫一直排不上。
                if (pro.trySpawnDepositGuardFirst(room, flag)) return;
                pro.trySpawnDepositDefender(room, flag);
                // ⚠️ 挨打后的「停 1200 tick」**只挡还没派人的任务**，不能停已开工的
                // （用户 10-10：任务要么不做，要么做完，中途暂停就永远完不成）。
                if ((flag.memory.harvesters.length === 0 && flag.memory.carriers.length === 0)
                    && flag.memory.beAttackTime + ATTACKED_SLEEP > Game.time) return;
                let harTtlCreepCnt = flag.memory.harvesters.map((id: string) => Game.getObjectById(id as any))
                    .filter((e: any) => e.spawning || e.ticksToLive > (flag.memory.pathTime || 0) + 150).length;
                let carrierTtlCreepCnt = flag.memory.carriers.map((id: string) => Game.getObjectById(id as any))
                    .filter((e: any) => e.spawning || e.ticksToLive > (flag.memory.pathTime || 0) + 300).length;
                // 孵化中的爬不在名单里，按 headTask.id 补算，避免 3 tick 一只导致超编
                const harActiveCnt = room.creeps("harDeposits", false).filter((c: any) => {
                    const t = c.headTask && c.headTask();
                    return t && t.id === flag.memory.id;
                }).length;
                const carrierActiveCnt = room.creeps("carrierDeposits", false).filter((c: any) => {
                    const t = c.headTask && c.headTask();
                    return t && t.id === flag.memory.id;
                }).length;
                harTtlCreepCnt = Math.max(harTtlCreepCnt, harActiveCnt);
                carrierTtlCreepCnt = Math.max(carrierTtlCreepCnt, carrierActiveCnt);
                // 超编的开采爬直接淘汰，保留 TTL 最长的
                if (harActiveCnt > flag.memory.walkableAroundCnt) {
                    const extraHars = room.creeps("harDeposits", false).filter((c: any) => {
                        const t = c.headTask && c.headTask();
                        return t && t.id === flag.memory.id && !c.spawning;
                    }).sort((a: any, b: any) => (a.ticksToLive || 0) - (b.ticksToLive || 0));
                    extraHars.slice(0, harActiveCnt - flag.memory.walkableAroundCnt).forEach((c: any) => c.suicide());
                }
                if (harTtlCreepCnt < flag.memory.walkableAroundCnt && (carrierTtlCreepCnt || harTtlCreepCnt < 2)) {
                    // boost 判据用「deposit 剩余寿命」而不是「已挖刻度」：团队在任务开局就派满，
                    // 那时 lastCooldown≈0，旧判据恒假 ⇒ boost 从没发生过。
                    // 用户 2026-10-20：默认关闭 deposit boost，`Memory.marketSettings.depositBoost = true` 可开。
                    const boostEnabled = !!(Memory.marketSettings && Memory.marketSettings.depositBoost === true);
                    const remainLife = (flag.memory.disappearTime || 0) - Game.time;
                    const needBoost = boostEnabled && remainLife > (flag.memory.pathTime || 0) * 2 + 600
                        && !flag.memory.harvesters.map((id: string) => Game.getObjectById(id as any))
                            .find((e: any) => e.memory.isBoost && (e.spawning || e.ticksToLive > (flag.memory.pathTime || 0) + 150));
                    pro.trySpawnHarDeposits(room, flag.memory, needBoost);
                    return;
                }
                if (carrierTtlCreepCnt < 1) {
                    pro.trySpawnCarryDeposits(room, flag.memory, false);
                    return;
                }
            }
        });
    },
};

global.StrategyDeposits = pro;

export { pro as strategyDeposits };
