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
let MAX_COOL_DOWM_DEFAULT = (function (): number {
    if (Game.shard.name == "shard3") return 70;
    if (Game.shard.name == "shard2") return 120;
    if (Game.shard.name == "shard1") return 120;
    if (Game.shard.name == "shard0") return 120;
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

/** 是否还值得给该 deposit 派队（MIST 的刻度上限减半）。 */
function canHarvestDeposit(data: any): boolean {
    const limit = data.depositType === RESOURCE_MIST ? maxCoolDown() / 2 : maxCoolDown();
    return Game.time < data.disappearTime && data.lastCooldown < limit;
}

/**
 * 采到多少刻度之后才值得上 boost（按开采上限的一半折算，两者永远同源）。
 * 可用 `Memory.marketSettings.depositBoostCooldown` 覆盖。
 */
const boostCoolDown = (): number => {
    const knob = Number(Memory.marketSettings && Memory.marketSettings.depositBoostCooldown);
    if (knob > 0) return knob;
    return Math.max(1, Math.floor(maxCoolDown() / 2));
};

/** 挨打后「暂不派人」的冷却（tick）。 */
const ATTACKED_SLEEP = 1200;
/** 不值得去采的房间（过道/他人控制房）。 */
const AVOID_ROOMS = ["W30N51", "W30N50", "W34N50", "E44S40"];
/** 有威胁、需要额外小心的房间。 */
const ATTACK_ROOMS = ["E50S31", "E50S30", "E50S29", "E50S28", "E50S27"];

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
    if (this.ticksToLive < 50 && this.ticksToLive % 3 == 0) {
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
    // bucket < 3500 时 deposit 采集暂停：比 MIN_CPU(2000) 高一档，先保住核心房间
    if (global.isSaveCpu !== false && (Game.cpu ? Game.cpu.bucket : 10000) < 3500) return;
    const task = this.headTask();
    if (this.hits < this.hitsMax - 1000 && this.lastTask().flagName) {
        const flag: any = Game.flags[this.lastTask().flagName];
        if (flag && !this.memory.attacked) {
            flag.memory.beAttackTime = Game.time;
            this.memory.attacked = true;
        }
    }
    if (task.roomName != this.room.name) {
        this.goTo(task);
    } else {
        const deposit: any = Game.getObjectById(task["id"]);
        if (this.freeCapacity() < this.getPartCnt(WORK)) {
            // 身上卸不掉货：什么都不做，等搬运爬来接
        } else if (deposit && this.harvest(deposit) == ERR_NOT_IN_RANGE) {
            // walkableAroundCnt ≈ 16-24 次 lookFor，按 tick 缓存，避免每 tick 重算
            if (!this._walkableCache || this._walkableCache.tick != Game.time || this._walkableCache.id != deposit.id) {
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
    if (global.isSaveCpu !== false && (Game.cpu ? Game.cpu.bucket : 10000) < 3500) return;
    const task = this.headTask();
    // ⚠️ 旗子没了就**无论在哪都直接回家**：原来只在「已到目标房」那支里查旗，
    // 在途的爬会一直朝已经没有任务的目标房赶，到了才发现没活干、站着老死。
    if (task && task.flagName && !Game.flags[task.flagName]) {
        pro.sendDepositCreepHome(this);
        return;
    }
    if (task.roomName != this.room.name) {
        this.goTo(task);
    } else {
        const flag: any = Game.flags[task.flagName];
        if (!flag) {
            pro.sendDepositCreepHome(this);
            return;
        }
        flag.memory.harvesters = flag.memory.harvesters || [];
        const deposit: any = Game.getObjectById(task["id"]);
        if (deposit) flag.memory.lastCooldown = deposit.lastCooldown;
        // 开采爬全走了之后给最后一只搬运爬一个有界收货窗口
        if (flag.memory.harvesters.length) flag.memory.waitTime = 0;
        else if (!deposit || !canHarvestDeposit(flag.memory)) flag.memory.waitTime = (flag.memory.waitTime || 0) + 1;
        if (this.ticksToLive < (flag.memory.pathTime || 600) * 1.2 || this.storeFull() || flag.memory.waitTime > 100) {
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

        if (this.ticksToLive % 20 == 0) {
            const tombstone: any = this.pos.findClosestByPath(FIND_TOMBSTONES, {
                filter: (e: any) => e.store.getResTypeList().length
                    && e.store.getUsedCapacity("energy") < e.store.getUsedCapacity(), range: 3,
            });
            this.carryAll(tombstone);
        }

        if (this.ticksToLive % 20 == 10) {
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
    createOrUpdateDepositMission(targetRoomName: string, depositData: any): void {
        if (AVOID_ROOMS.indexOf(targetRoomName) !== -1) return;
        const spawnRoomName = StationObserver.getClosedMyRoomName(targetRoomName);
        if (!spawnRoomName) return;
        const flagName = "deposit_" + spawnRoomName + "_" + targetRoomName + "_" + depositData.x + "_" + depositData.y;
        const existing = Game.flags[flagName];
        // observer 可以退役一个已有任务，但绝不重建已经关掉的任务（含恰好等于上限）
        if (!existing && !canHarvestDeposit(depositData)) return;
        if (!Memory.flags[flagName]) Memory.flags[flagName] = {};
        const flagMemory = Memory.flags[flagName];
        Object.assign(flagMemory, depositData, { flagName, roomName: targetRoomName });
        if (!existing) {
            new RoomPosition(depositData.x, depositData.y, targetRoomName).createFlag(flagName);
        }
    },

    /** 派开采爬（22W/6C/22M，可选 1 级采集+容量强化）。 */
    trySpawnHarDeposits(room: any, memory: any, needBoost: boolean): void {
        const body = ManagerCreeps.calcBodyPart({ [WORK]: 22, [CARRY]: 6, [MOVE]: 22 });
        const boostRes = { [BOOST_RES["harvest"][1]]: 30 * 22, [BOOST_RES["capacity"][1]]: 30 * 6 };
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
        const boostRes = { [BOOST_RES["capacity"][1]]: 30 * 25 };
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
            const home = Game.rooms[flag.getRoomName()];
            if (!home || !home.my) return flag.remove();
            if (canHarvestDeposit(flag.memory)) return;
            // 孵化中/在途的爬可能还没进名单，旗要留到真正的任务消失
            const assigned = (creep: any, taskName: string): boolean => {
                const task = creep && creep.headTask && creep.headTask();
                return task && task.flagName === flag.name && task.taskName === taskName;
            };
            const active = (ids: any[], role: string, taskName: string): boolean =>
                (ids || []).some((id: string) => assigned(Game.getObjectById(id as any), taskName))
                || (home.creeps ? home.creeps(role, false) : []).some((creep: any) => assigned(creep, taskName));
            if (!active(flag.memory.harvesters, "harDeposits", "harvestDeposit")
                && !active(flag.memory.carriers, "carrierDeposits", "carryDeposit")) flag.remove();
        });
    },

    /** 每房每 3 tick 的 deposit 派兵 pass。 */
    exec(room: any): void {
        pro.cleanFlag();
        // 低桶只推迟派兵（已在岗的爬照常干）；结束/空闲的旗上面已处理
        if (global.isSaveCpu !== false && (Game.cpu ? Game.cpu.bucket : 10000) < 5000) return;
        if (global.taskDispatchThrottle !== false && (Game.time + room.hashCode()) % 3 != 0) return;
        ManagerFlags.getFlagsByPrefixAndRoom("deposit", room.name).forEach((flag: any) => {
            flag.memory.flagName = flag.name;
            if (!flag.memory.harvesters) flag.memory.harvesters = [];
            else flag.memory.harvesters = flag.memory.harvesters.filter((id: string) => Game.getObjectById(id as any));
            if (!flag.memory.carriers) flag.memory.carriers = [];
            else {
                flag.memory.carriers = flag.memory.carriers.filter((id: string) => {
                    const creep: any = Game.getObjectById(id as any);
                    if (creep) return creep.headTask() && creep.headTask().taskName == "carryDeposit";
                    return false;
                });
            }
            if (!flag.memory.walkableAroundCnt) {
                flag.memory.walkableAroundCnt = Math.min(flag.pos.walkableAroundCnt(), 3);
            }
            if (canHarvestDeposit(flag.memory)) {
                // ⚠️ 挨打后的「停 1200 tick」**只挡还没派人的任务**，不能停已开工的
                // （用户 10-10：任务要么不做，要么做完，中途暂停就永远完不成）。
                if ((flag.memory.harvesters.length == 0 && flag.memory.carriers.length == 0)
                    && flag.memory.beAttackTime + ATTACKED_SLEEP > Game.time) return;
                let harTtlCreepCnt = flag.memory.harvesters.map((id: string) => Game.getObjectById(id as any))
                    .filter((e: any) => e.spawning || e.ticksToLive > (flag.memory.pathTime || 0) + 150).length;
                let carrierTtlCreepCnt = flag.memory.carriers.map((id: string) => Game.getObjectById(id as any))
                    .filter((e: any) => e.spawning || e.ticksToLive > (flag.memory.pathTime || 0) + 300).length;
                // 孵化中的爬不在名单里，按 headTask.id 补算，避免 3 tick 一只导致超编
                const harActiveCnt = room.creeps("harDeposits", false).filter((c: any) => {
                    const t = c.headTask && c.headTask();
                    return t && t.id == flag.memory.id;
                }).length;
                const carrierActiveCnt = room.creeps("carrierDeposits", false).filter((c: any) => {
                    const t = c.headTask && c.headTask();
                    return t && t.id == flag.memory.id;
                }).length;
                harTtlCreepCnt = Math.max(harTtlCreepCnt, harActiveCnt);
                carrierTtlCreepCnt = Math.max(carrierTtlCreepCnt, carrierActiveCnt);
                // 超编的开采爬直接淘汰，保留 TTL 最长的
                if (harActiveCnt > flag.memory.walkableAroundCnt) {
                    const extraHars = room.creeps("harDeposits", false).filter((c: any) => {
                        const t = c.headTask && c.headTask();
                        return t && t.id == flag.memory.id && !c.spawning;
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
            } else if (flag.memory.harvesters.length != 0 && flag.memory.carriers.length == 0) {
                // 还有人在挖：继续补搬运
                pro.trySpawnCarryDeposits(room, flag.memory);
            }
        });
    },
};

global.StrategyDeposits = pro;

export { pro as strategyDeposits };
