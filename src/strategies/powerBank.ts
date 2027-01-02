/**
 * powerBank（能量银行 / PB）攻坚策略（原 modules/strategy_powerBank.js，global.StrategyPowerBank）。
 *
 * 一个窝一条 `powerBank_<出兵房>_<目标房>_<x>_<y>` 旗：Observer 扫到后建任务，
 * 出兵房按波次派「攻击手 + 奶妈」，窝血低于 CARRY_WAIT_HITS 后单独补搬运爬拉 power。
 *  · 波次闸：L1/L2 强化波要等上一波攻防阵亡，普通波受 index 4 波上限约束；
 *  · 让位闸：出兵房自己的矿点无人挖时，PB 队列原地等，不删旗也不动波次上限；
 *  · 用户 10-10 方针：任务要么不做、要么做完 —— 挨打又出不了强化波时，只有确定
 *    攻防成员全没了才删旗，队伍还在就只停补员，不把在途的爬扔下。
 */

/** 不去打的房间（过道/他人控制房）。 */
const AVOID_ROOMS: string[] = ["W35N50", "W34N50", "W33N50", "W33N60", "W32N60", "W31N60", "E44S40"];

// 少于这个量的不去挖（用户 2026-10-08 从 5000 提到 6000；
// 用户 2026-12-08：shard2 降到 4000）。
const MIN_POWER = (typeof Game !== "undefined" && Game.shard && Game.shard.name === "shard2") ? 4000 : 6000;
/** 第一次看到的剩余消失时间少于此值不采集（不够跑一趟）。 */
const MIN_DECAY = 4200;
/** 出兵房 storage 存着的 power 超过这么多就不再开新任务。 */
const ROOM_MAX_POWER_CNT = 300000;

/**
 * 窝血量低于这么多就派搬运爬：600 伤害/tick 打掉窝大约要 450 tick，
 * 加上最高 300 的行军时间，750 tick × 600 = 450000。
 */
const CARRY_WAIT_HITS = 450000;

// 用户 2026-12-09：Zortea 特殊房（E29S31 五格内）的 PB 采集小队才用 T3 TOUGH 坦克；
// deposit 与 PB 独立，deposit 守卫不用这套（deposit 一律 10A11M1H / 远程守卫）。
const ZORTEA_CORE_ROOM = "E29S31";
const ZORTEA_SPECIAL_RADIUS = 5;

/** 房名是否在 Zortea 特殊房（E29S31 直线距离 ≤5）范围内；线性距离算不了时按否处理。 */
function isZorteaSpecialRoom(roomName: string): boolean {
    if (!roomName || !Game.map || !Game.map.getRoomLinearDistance) return false;
    try {
        return Game.map.getRoomLinearDistance(ZORTEA_CORE_ROOM, roomName) <= ZORTEA_SPECIAL_RADIUS;
    } catch (e) {
        return false;
    }
}

/** 强化档位：0 不强化、1 只强化 TOUGH（已不作为自动选档结果）、2 L1、3 L2。 */
const NO_BOOST = 0;
const BOOST_DAMAGE = 1;
const BOOST_L1 = 2;
const BOOST_L2 = 3;
/** 无抢窝记录时的普通波 index 上限（第 0~3 波）。 */
const MAX_WAVE_INDEX = 3;
/** 有玩家抢窝记忆时放宽到第 0~7 波，靠多派兵针对对方的 TOUGH 强化抢窝队。 */
const CONTESTED_MAX_WAVE_INDEX = 7;
/** 遇袭记忆有效期（tick）：避免旧战斗房间永久按 contested 加速补员/放宽波次。 */
const CONTEST_MEMORY_TTL = 5000;

/** 攻击手登记：进 10 格就算到位，顺手把最短 pathTime 记进旗，供后续补员算提前量。 */
(Creep.prototype as any).registerAttackerPB = function (this: any): void {
    const headTask = this.headTask();
    const flag: any = Game.flags[headTask.flagName];
    if (flag) {
        if (this.pos.inRangeTo(flag, 10)) {
            this.memory.concated = true;
            const pathTime = Math.min(300, 1500 - this.ticksToLive);
            if (!flag.memory.pathTime || flag.memory.pathTime > pathTime) {
                flag.memory.pathTime = pathTime;
            }
        }
        // 按 headTask.index 落位：同一波次的攻手与奶妈靠 index 配对
        flag.memory.attacker = flag.memory.attacker || {};
        flag.memory.attacker[this.headTask().index] = this.id;
    }
};

/** 奶妈登记：同样按 headTask.index 落位，攻手/搬运靠这张表找到自己这波的奶。 */
(Creep.prototype as any).registerHealerPB = function (this: any): void {
    const headTask = this.headTask();
    const flag: any = Game.flags[headTask.flagName];
    if (flag) {
        flag.memory.healer = flag.memory.healer || {};
        flag.memory.healer[this.headTask().index] = this.id;
    }
};

/** 搬运爬登记：只进数组不落位（搬运是独立补的廉价单位）。 */
(Creep.prototype as any).registerCarrierPB = function (this: any): void {
    const headTask = this.headTask();
    const flag: any = Game.flags[headTask.flagName];
    if (flag) {
        flag.memory.carrier = flag.memory.carrier || [];
        if (!flag.memory.carrier.contains(this.id)) {
            flag.memory.carrier.push(this.id);
        }
    }
};

/**
 * 攻击手主循环：先跟奶妈走位，再打身边 5 格内的敌爬，最后站到窝边上开打（满血才打）。
 * 旗被撤后不自杀、不回收：走到 PB 坐标并退到离中心 3 格驻守直到自然死亡，
 * 把 1 格圈让给 PBCarrier 收只存在 10 tick 的 ruin / 地面 power。
 */
(Creep.prototype as any).AttackerPB = function (this: any): any {
    const task = this.headTask();
    const flag: any = Game.flags[task.flagName];
    const atTarget = task.roomName === this.room.name;
    const pbAtTarget: any = atTarget ? Game.getObjectById(task.id) : null;
    // 任务旗被撤（PB 已击破或任务结束）时不再自杀：去 PB 坐标，到场后 3 格驻守。
    if (!flag && !atTarget) {
        this.goTo(task);
        return;
    }
    let healerId = flag && flag.memory.healer && flag.memory.healer[this.headTask().index];
    if (healerId) this.memory.pbHealerId = healerId;
    else healerId = this.memory.pbHealerId;
    const healer: any = Game.getObjectById(healerId);
    // 奶妈没跟上就先原地等（自己房里才等，出房不等）
    if (flag && !healer && this.room.my) {
        if (Game.shard?.name === "shard3" && !flag.memory.directSpawnQueue && !this.memory.pbPartnerSince)
            this.memory.pbPartnerSince = Game.time;
        if (Game.shard?.name === "shard3" && !flag.memory.directSpawnQueue && Game.time - this.memory.pbPartnerSince > 180)
            return this.popTask().addTask(UtilsTask.taskData("recycleCreep")).execLastTask();
        return;
    }
    if (this.memory.pbPartnerSince) delete this.memory.pbPartnerSince;
    // PB 已击破时不再死等奶妈靠身（缺口被推开可能隔 2 格）；优先各自退到 3 格驻守线。
    if (healer && !this.pos.isCrossRoomNearTo(healer) && !(atTarget && !pbAtTarget)) {
        this.memory.dontPullMe = true;
        if (!this.pos.inRangeTo(healer, 2)) this.moveTo(healer);
        this.attack(this.pos.findClosestByRange(FIND_HOSTILE_CREEPS));
        return;
    }
    if (task.roomName !== this.room.name) this.goTo(task);
    const hostileCreeps: any[] = this.pos.findInRange(FIND_HOSTILE_CREEPS, 5);
    if (hostileCreeps.length) {
        // 目标优先级：攻击体 > 治疗体 > 搬运体
        let target = hostileCreeps.filter((e: any) => e.body.filter((p: any) => p.type === ATTACK).length).head();
        if (!target) target = hostileCreeps.filter((e: any) => e.body.filter((p: any) => p.type === HEAL).length).head();
        if (!target) target = hostileCreeps.filter((e: any) => e.body.filter((p: any) => p.type === CARRY).length).head();
        if (target) {
            // 站在房界上的目标先交给 PBAttackBorder 桥接一 tick，免得被边界推来推去
            if (target.pos.isBorder()) {
                this.memory.lastTargetPos = target.pos;
                return this.addTaskAndExec(UtilsTask.taskData("PBAttackBorder"));
            }
            // 对手是强化过的攻击体就站着对拼，不贴上去白吃伤害
            if (!target.body.find((p: any) => p.type === 'attack' && p.boost)) this.moveTo(target);
            if (this.hits >= 1000) {
                if (this.attack(target) !== OK) this.attack(this.pos.findClosestByRange(FIND_HOSTILE_CREEPS));
            }
            return;
        }
    }
    const powerBank: any = atTarget ? pbAtTarget : Game.getObjectById(task.id);
    if (powerBank && !this.pos.isNearTo(powerBank)) {
        if (this.room.name === task.roomName && this.pos.inRangeTo(powerBank, 4)
            && flag && pro.waitForBankSeat(flag, powerBank, this)) {
            this.memory.dontPullMe = false;
            return;
        }
        this.moveTo(powerBank);
        if (Game.shard?.name === "shard3") return;
    } else if (!powerBank && task.roomName === this.room.name) {
        // 击破 PB 后原地 3 格驻守直到自然死亡：不自杀、不回收，离 3 格也把
        // 1 格圈让给 PBCarrier 抢 10 tick 的 ruin 与地面 power。
        return pro.pbGarrisonAttacker(this, task);
    }
    if (this.hits === this.hitsMax) {
        this.attack(powerBank);
        // isBoostAttack 只算一次：1 = 强化攻击手（钉住不走位，给没强化的让路），-1 = 没强化
        if (!this.memory.isBoostAttack) this.memory.isBoostAttack = this.body.find((p: any) => p.type === ATTACK && p.boost) ? 1 : -1;
        if (this.memory.isBoostAttack === 1 && powerBank) this.memory.dontPullMe = true;
        else this.memory.dontPullMe = this.ticksToLive % 3 !== 0;
    }
};

/** 打房界目标：原地等最多 3 tick（每 tick 挨打回补 1），等满就弹任务回上一层，全程朝目标 1 格走。 */
(Creep.prototype as any).PBAttackBorder = function (this: any): void {
    if (!this.memory.borderAwait) this.memory.borderAwait = 3;
    else this.memory.borderAwait -= 1;
    if (this.memory.borderAwait) {
        const host: any = this.pos.findInRange(FIND_HOSTILE_CREEPS, 1).head();
        if (host) {
            this.attack(host);
            this.memory.borderAwait += 1;
        }
    } else {
        this.popTask().execLastTask();
    }
    this.moveTo(new RoomPosition(this.memory.lastTargetPos.x, this.memory.lastTargetPos.y, this.memory.lastTargetPos.roomName), { range: 1 });
};

/**
 * 奶妈主循环：先顺手 ranged 打最近的敌爬，再贴住自己这波的攻击手奶血，
 * 攻手满血时把奶量分给在场搬运。
 * PB 击破/旗撤后不回收、不自杀：和攻手一起退到离中心 3 格继续治疗并驻守到死亡。
 */
(Creep.prototype as any).HealerPB = function (this: any): any {
    const task = this.headTask();
    const missionFlag: any = Game.flags[task.flagName];
    const atTarget = task.roomName === this.room.name;
    const powerBank: any = atTarget ? Game.getObjectById(task.id) : null;
    let attackerId = missionFlag && missionFlag.memory && missionFlag.memory.attacker
        && missionFlag.memory.attacker[this.headTask().index];
    if (!attackerId) attackerId = this.memory.attacker;
    if (attackerId) this.memory.attacker = attackerId;
    // PB 已消失：不回收、不自杀，和攻手一起退到离 PB 3 格驻守直到死亡。
    if (atTarget && !powerBank) {
        return pro.pbGarrisonHealer(this, task, Game.getObjectById(attackerId));
    }
    if (!missionFlag) {
        if (!atTarget) {
            this.goTo(task);
            return;
        }
        // 旗被撤但 PB 仍在（极少数中途撤旗）：继续按记忆中的攻手支援/治疗，不回收。
    }

    // 带 RANGED_ATTACK 的奶妈（L1 体型）顺手输出：贴身就 mass，否则单点
    const hc = this.getActiveBodyparts(RANGED_ATTACK) && this.pos.findClosestByRange(FIND_HOSTILE_CREEPS);
    if (hc && this.pos.isNearTo(hc)) this.rangedMassAttack();
    else if (hc) this.rangedAttack(hc);

    const flag: any = Game.flags[task.flagName];
    let attacker = flag && flag.memory.attacker && flag.memory.attacker[this.headTask().index];
    if (attacker) this.memory.attacker = attacker;
    else attacker = this.memory.attacker;
    attacker = Game.getObjectById(attacker);
    // 攻手没跟上来：自己房里就原地等，出房不等
    if (flag && !attacker && this.room.my) {
        if (Game.shard?.name === "shard3" && Game.time - (this.memory.pbPartnerSince ??= Game.time) > 180)
            return this.popTask().addTask(UtilsTask.taskData("recycleCreep")).execLastTask();
        return;
    }
    if (this.memory.pbPartnerSince) delete this.memory.pbPartnerSince;
    if (Game.shard?.name === "shard3" && attacker && this.room.name === task.roomName
        && this.pos.isNearTo(attacker) && !attacker.pos.isCrossRoomNearTo(flag)
        && this.pos.inRangeTo(flag, 5) && !this.room.getHostileCreeps?.().length && !this.pos.isNearTo(flag)) {
        // 待命替补不应把现役的攻防组合挤离唯一站位。
        if (this.hits < this.hitsMax) this.heal(this);
        else if (attacker.hits < attacker.hitsMax) this.heal(attacker);
        return;
    }
    if (attacker && flag && !attacker.pos.isCrossRoomNearTo(flag)) {
        this.moveTo(attacker);
        if (this.hitsMax !== this.hits || this.heal(attacker) !== OK) this.heal(this);
        return;
    }
    if (task.roomName !== this.room.name) this.goTo(task);

    // 攻手满血时优先奶搬运：跑到窝门口的搬运常被 Invader 蹭血
    const healCarrier = (): void => {
        if (flag && flag.memory.carrier) {
            const needHeal = flag.memory.carrier.map((e: string) => Game.getObjectById(e)).find((e: any) => e && e.hits !== e.hitsMax && this.pos.isNearTo(e));
            if (needHeal) this.heal(needHeal);
        }
    };

    const hostileCreeps: any[] = this.pos.findInRange(FIND_HOSTILE_CREEPS, 4);
    if (hostileCreeps.length && attacker) {
        // 身边有敌爬时优先保攻手：先奶一口再贴身站
        let target = hostileCreeps.filter((e: any) => e.body.filter((p: any) => p.type === HEAL).length).head();
        if (!target) target = hostileCreeps.filter((e: any) => e.body.filter((p: any) => p.type === ATTACK).length).head();
        this.heal(attacker);
        if (target) {
            this.moveTo(attacker);
            if (this.hitsMax !== this.hits) this.heal(this);
            return;
        }
    } else if (attacker) {
        if (!this.pos.isNearTo(attacker)) {
            this.moveTo(attacker);
            this.rangedHeal(attacker);
        } else if ((flag && attacker.pos.isNearTo(flag)) || attacker.hits !== attacker.hitsMax) this.heal(attacker);
        if (attacker.hits === attacker.hitsMax) healCarrier();
    } else {
        // 攻手已经没了：只剩奶妈，只能奶搬运
        healCarrier();
    }
    if (this.hitsMax !== this.hits) this.heal(this);
};

/**
 * 搬运爬主循环：身上有货就先回家卸，否则在窝房里捡 power（ruin 优先于地面），
 * 空车时去 PB 周围 2 格预约的独立占位等待开窝（不占攻击手 1 格圈，开窝一步进圈收
 * 只存在 10 tick 的 ruin / 地面 power，尽量不浪费）。旗没了按用户 10-10 方针回主房回收。
 */
(Creep.prototype as any).carrierPB = function (this: any): any {
    const task = this.headTask();
    if (task.roomName !== this.room.name) {
        this.goTo(task);
    } else {
        if (this.storeUsed() > 0) {
            this.popTask()
                .addTask(UtilsTask.taskData("recycleCreep"))
                .addTask(UtilsTask.task(this.mainRoom().storage, "fillAllTask", "registerCarrierPB"))
                .execLastTask();
            return;
        }
        // ruin 里的 power 不会自然消失，优先于地面掉落
        const ruin: any = this.room.find(FIND_RUINS).filter((e: any) => e.store[RESOURCE_POWER] > 0).head();
        const power: any = this.room.find(FIND_DROPPED_RESOURCES)
            .filter((e: any) => e.resourceType === RESOURCE_POWER)
            .sort((a: any, b: any) => b.amount - a.amount).head();
        if (ruin) {
            if (!this.pos.isNearTo(ruin)) this.moveTo(ruin, { range: 1, reusePath: 5 });
            this.withdraw(ruin, RESOURCE_POWER);
        } else if (power) {
            if (!this.pos.isNearTo(power)) this.moveTo(power, { range: 1, reusePath: 5 });
            this.pickup(power);
        } else {
            const flag: any = Game.flags[task.flagName];
            if (!flag) {
                if (!this.mainRoom()) return this.suicide();
                return this.popTask().addTask(UtilsTask.taskData("recycleCreep")).execLastTask();
            }
            if (this.hits === this.hitsMax) {
                // 满血的直接去预约的 2 格环等待位，不再挤在 4 格外或堵住攻击手邻格。
                const powerBank: any = Game.getObjectById(flag.memory.id);
                const waitSlot: any = powerBank ? pro.pbCarrierWaitSlot(flag, this) : undefined;
                if (waitSlot) {
                    // 等待中不锁 dontPullMe：攻防小队/其他爬可对穿让位，不会被占位堵死。
                    if (this.memory.dontPullMe) this.memory.dontPullMe = false;
                    if (this.pos.x !== waitSlot.x || this.pos.y !== waitSlot.y
                        || this.pos.roomName !== waitSlot.roomName) {
                        this.moveTo(waitSlot, { range: 0, reusePath: 5 });
                    }
                } else if (powerBank && !this.pos.inRangeTo(powerBank, 4)) {
                    if (this.memory.dontPullMe) this.memory.dontPullMe = false;
                    this.moveTo(powerBank);
                } else if (this.memory.dontPullMe) {
                    this.memory.dontPullMe = false;
                }
            } else {
                // 掉血了找这只旗的奶妈蹭治疗
                const healer: any = _.values(flag.memory.healer || {}).map((id: any) => Game.getObjectById(id)).find((e: any) => e);
                if (healer && !this.pos.isNearTo(healer)) this.moveTo(healer);
                else this.memory.dontPullMe = this.ticksToLive % 4 !== 0;
            }
        }
    }
};

/** PB 任务的中心坐标（task.x/y/roomName）。 */
function pbTaskCenter(task: any): { x: number; y: number; roomName: string } | undefined {
    const x = Number(task && task.x); const y = Number(task && task.y);
    const roomName = task && task.roomName;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !roomName) return undefined;
    return { x, y, roomName };
}

/** 驻守/占位格是否可走：地形、不可走建筑、工地、资源点都不行。 */
function pbTileWalkable(room: any, x: number, y: number): boolean {
    if (!room || x < 1 || x > 48 || y < 1 || y > 48) return false;
    const terrain = room.getTerrain && room.getTerrain();
    if (terrain && (terrain.get(x, y) & TERRAIN_MASK_WALL)) return false;
    if (room.lookForAt) {
        for (const st of room.lookForAt(LOOK_STRUCTURES, x, y) || []) {
            if (!st) continue;
            if (st.structureType === STRUCTURE_ROAD || st.structureType === STRUCTURE_CONTAINER) continue;
            if (st.structureType === STRUCTURE_RAMPART && (st.my || st.isPublic)) continue;
            return false;
        }
        const sites = room.lookForAt(LOOK_CONSTRUCTION_SITES, x, y) || [];
        if (sites.some((cs: any) => cs && cs.my && cs.structureType !== STRUCTURE_ROAD
            && cs.structureType !== STRUCTURE_CONTAINER)) return false;
        if ((room.lookForAt(LOOK_SOURCES, x, y) || []).length
            || (room.lookForAt(LOOK_MINERALS, x, y) || []).length) return false;
    }
    return true;
}

/** 等待位的地形代价：路 0 < 平地 1 < 沼泽 3，提前占位优先不减速的格子。 */
function pbWaitTileCost(room: any, x: number, y: number): number {
    if (room && room.lookForAt) {
        const structs = room.lookForAt(LOOK_STRUCTURES, x, y) || [];
        if (structs.some((st: any) => st && st.structureType === STRUCTURE_ROAD)) return 0;
    }
    const terrain = room && room.getTerrain && room.getTerrain();
    const swampMask = typeof TERRAIN_MASK_SWAMP !== "undefined" ? TERRAIN_MASK_SWAMP : 2;
    return terrain && (terrain.get(x, y) & swampMask) ? 3 : 1;
}

function pbTileOccupiedByOther(room: any, x: number, y: number, self: any): boolean {
    if (!room || !room.lookForAt) return false;
    const list = room.lookForAt(LOOK_CREEPS, x, y) || [];
    return list.some((c: any) => c && c.id !== self.id && c.name !== self.name);
}

/** 以 PB 为中心做小范围八向 BFS，检查可走连通性；可指定阻挡格或避开 1 格攻击圈。 */
function pbLocalReachable(room: any, center: any, starts: any[], isGoal: (x: number, y: number) => boolean,
    blockedKey?: string, avoidCenterRing = false, maxR = 4): boolean {
    const seen: any = {};
    const queue: any[] = [];
    const tryPush = (x: number, y: number): void => {
        if (x < 1 || x > 48 || y < 1 || y > 48) return;
        const d = Math.max(Math.abs(x - center.x), Math.abs(y - center.y));
        if (d > maxR || (avoidCenterRing && d <= 1)) return;
        const k = x + "," + y;
        if (seen[k] || (blockedKey && k === blockedKey)) return;
        if (!pbTileWalkable(room, x, y)) return;
        seen[k] = true;
        queue.push({ x, y });
    };
    for (const p of starts) tryPush(p.x, p.y);
    for (const cur of queue) {
        if (isGoal(cur.x, cur.y)) return true;
        tryPush(cur.x + 1, cur.y); tryPush(cur.x - 1, cur.y);
        tryPush(cur.x, cur.y + 1); tryPush(cur.x, cur.y - 1);
        tryPush(cur.x + 1, cur.y + 1); tryPush(cur.x + 1, cur.y - 1);
        tryPush(cur.x - 1, cur.y + 1); tryPush(cur.x - 1, cur.y - 1);
    }
    return false;
}

function pbOuterTiles(room: any, center: any, radius = 4): any[] {
    const out: any[] = [];
    for (let dx = -radius; dx <= radius; dx++) {
        for (let dy = -radius; dy <= radius; dy++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) continue;
            const x = center.x + dx; const y = center.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (pbTileWalkable(room, x, y)) out.push({ x, y });
        }
    }
    return out;
}

/**
 * 等待位必须同时满足：
 *  · 从外圈不经 PB 1 格攻击圈可达（不穿攻击位进场），且能走到 PB 1 格圈收 power；
 *  · 占住该格后，外圈仍能绕它走到 1 格圈（不占窄口/唯一通路，不把攻防小队堵在外面）。
 */
function pbWaitSlotSafe(room: any, center: any, x: number, y: number): boolean {
    const outer = pbOuterTiles(room, center, 4)
        .filter((p: any) => p.x !== x || p.y !== y);
    if (!outer.length) return false;
    const ring1Goal = (gx: number, gy: number): boolean =>
        Math.max(Math.abs(gx - center.x), Math.abs(gy - center.y)) === 1;
    if (!pbLocalReachable(room, center, [{ x, y }], ring1Goal)) return false;
    if (!pbLocalReachable(room, center, outer, (gx, gy) => gx === x && gy === y, undefined, true)) return false;
    if (!pbLocalReachable(room, center, outer, ring1Goal, x + "," + y)) return false;
    return true;
}

/** 单步移动耗时估计（平地/路 1 tick，沼泽约 2 tick），用于评估占位到废墟的 ETA。 */
function pbMoveTickCost(room: any, x: number, y: number): number {
    if (room && room.lookForAt) {
        const structs = room.lookForAt(LOOK_STRUCTURES, x, y) || [];
        if (structs.some((st: any) => st && st.structureType === STRUCTURE_ROAD)) return 1;
    }
    const terrain = room && room.getTerrain && room.getTerrain();
    const swampMask = typeof TERRAIN_MASK_SWAMP !== "undefined" ? TERRAIN_MASK_SWAMP : 2;
    return terrain && (terrain.get(x, y) & swampMask) ? 2 : 1;
}

/**
 * 从 PB 1 格圈向外做小范围 Dijkstra，估算每格到 1 格圈（并进入那里）的移动耗时：
 * 用于过滤占位在墙环/沼泽远侧、等 PB 碎了才绕远路错过 10 tick 废墟窗口的格子。
 */
function pbCollectEtaMap(room: any, center: any, maxR = 5): any {
    const dist: any = {};
    const queue: any[] = [];
    const relax = (x: number, y: number, cost: number): void => {
        if (x < 1 || x > 48 || y < 1 || y > 48) return;
        if (Math.max(Math.abs(x - center.x), Math.abs(y - center.y)) > maxR) return;
        if (!pbTileWalkable(room, x, y)) return;
        const k = x + "," + y;
        if (dist[k] !== undefined && cost >= dist[k]) return;
        dist[k] = cost;
        queue.push({ x, y, cost });
    };
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== 1) continue;
            const x = center.x + dx; const y = center.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (!pbTileWalkable(room, x, y)) continue;
            const k = x + "," + y;
            const c = pbMoveTickCost(room, x, y);
            if (dist[k] === undefined || c < dist[k]) {
                dist[k] = c;
                queue.push({ x, y, cost: c });
            }
        }
    }
    const done: any = {};
    while (queue.length) {
        let bi = 0;
        for (let i = 1; i < queue.length; i++) if (queue[i].cost < queue[bi].cost) bi = i;
        const cur = queue.splice(bi, 1)[0];
        const ck = cur.x + "," + cur.y;
        if (done[ck]) continue;
        done[ck] = true;
        if (cur.cost > dist[ck]) continue;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const nx = cur.x + dx; const ny = cur.y + dy;
                relax(nx, ny, cur.cost + pbMoveTickCost(room, nx, ny));
            }
        }
    }
    return dist;
}

function pbBuildWaitRing(room: any, center: any, radius: number, creep: any, used: any, etaMap: any): any[] {
    const ring: any[] = [];
    for (let dx = -radius; dx <= radius; dx++) {
        for (let dy = -radius; dy <= radius; dy++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) continue;
            const x = center.x + dx; const y = center.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            const key = x + "," + y;
            if (used[key]) continue;
            if (!pbTileWalkable(room, x, y) || pbTileOccupiedByOther(room, x, y, creep)) continue;
            if (!pbWaitSlotSafe(room, center, x, y)) continue;
            const eta = etaMap[key];
            if (!Number.isFinite(eta)) continue;
            ring.push({ x, y, angle: Math.atan2(dy, dx), cost: pbWaitTileCost(room, x, y), eta });
        }
    }
    ring.sort((a: any, b: any) => a.angle - b.angle || a.x - b.x || a.y - b.y);
    return ring;
}

/**
 * PB 击破后搬运优先：废墟/地面还有 power 未收时，攻防小队原地让路（可被推开），
 * 等搬运收完再回 3 格线驻守；避免窄口处搬运进场与小队退位迎面对堵。
 */
function pbHaulHold(room: any, task: any): boolean {
    if (!room || !room.find) return false;
    let ruinPower = false;
    const ruins = room.find(FIND_RUINS) || [];
    for (const r of ruins) {
        if (r && r.store && (r.store[RESOURCE_POWER] || 0) > 0) { ruinPower = true; break; }
    }
    if (ruinPower) return true;
    const drops = room.find(FIND_DROPPED_RESOURCES) || [];
    if (!drops.some((d: any) => d && d.resourceType === RESOURCE_POWER && d.amount > 0)) return false;
    const flagName = task && task.flagName;
    const creeps = room.find(FIND_MY_CREEPS) || [];
    return creeps.some((c: any) => c && c.memory && Array.isArray(c.memory.tasks)
        && c.memory.tasks.some((t: any) => t && (t.taskName === "carrierPB" || t.taskName === "registerCarrierPB")
            && (!flagName || t.flagName === flagName)));
}

/**
 * 选一个离 PB 中心恰好 3 格的驻守格（Chebyshev 距离3）。
 * 若 partner 存在（healer 跟 attacker），优先选与 partner 相邻的 3 格驻守位，
 * 这样战斗组两人都留在 3 格线上，既不占 PB 邻圈卸货位、又能互相治疗。
 */
function pbGarrisonTileFor(creep: any, task: any, partner?: any): any {
    const center = pbTaskCenter(task);
    if (!center || !creep || !creep.room || creep.room.name !== center.roomName) return undefined;
    const room = creep.room;
    const partnerHere = !!(partner && partner.pos && partner.room && partner.room.name === center.roomName);
    const curRange = Math.max(Math.abs(creep.pos.x - center.x), Math.abs(creep.pos.y - center.y));
    const currentOk = curRange === 3 && pbTileWalkable(room, creep.pos.x, creep.pos.y)
        && !pbTileOccupiedByOther(room, creep.pos.x, creep.pos.y, creep);
    if (currentOk) {
        if (!partnerHere) return creep.pos;
        const pd = Math.max(Math.abs(creep.pos.x - partner.pos.x), Math.abs(creep.pos.y - partner.pos.y));
        if (pd === 1) return creep.pos;
    }
    let best: any; let bestScore = Infinity;
    for (let dx = -3; dx <= 3; dx++) {
        for (let dy = -3; dy <= 3; dy++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== 3) continue;
            const x = center.x + dx; const y = center.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (!pbTileWalkable(room, x, y) || pbTileOccupiedByOther(room, x, y, creep)) continue;
            let score = Math.max(Math.abs(x - creep.pos.x), Math.abs(y - creep.pos.y)) * 10
                + pbWaitTileCost(room, x, y) * 4;
            if (partnerHere) {
                const pd = Math.max(Math.abs(x - partner.pos.x), Math.abs(y - partner.pos.y));
                score += pd * 100;
            }
            if (score < bestScore || (score === bestScore && best && (x < best.x || (x === best.x && y < best.y)))) {
                bestScore = score;
                best = new RoomPosition(x, y, center.roomName);
            }
        }
    }
    return best;
}

/**
 * 给 PBCarrier 分配 PB 中心外 2 格（地形受限时退到 4 格）的独立等待位：
 *  · 离废墟相邻 1 格圈留空，攻击手仍有邻格开打，后续波次也不会被搬运堵门；
 *  · 跳过墙/建筑/资源/不可达孤岛/唯一通路窄口；优先道路和平地，沼泽垫底；
 *  · 开窝后走到废墟 1 格内 withdraw / pickup 地面 power，ruin 只存在 10 tick，
 *    分散圆周避免多车同侧堵在一起错过窗口。
 */
function pbCarrierWaitSlotFor(flag: any, creep: any): any {
    const center = pbTaskCenter(flag && flag.memory);
    if (!center || !creep || !creep.room || creep.room.name !== center.roomName) return undefined;
    const room = creep.room;
    const slots = (flag.memory.pbCarrierWaitSlots ||= {});
    const okSlot = (p: any): boolean => {
        if (!(p && Number.isFinite(p.x) && Number.isFinite(p.y) && p.room === center.roomName)) return false;
        const r = Math.max(Math.abs(p.x - center.x), Math.abs(p.y - center.y));
        return (r === 2 || r === 4) && pbTileWalkable(room, p.x, p.y);
    };
    const own = slots[creep.id];
    if (okSlot(own)) return new RoomPosition(own.x, own.y, center.roomName);
    const used: any = {};
    for (const id in slots) {
        if (id === creep.id) { delete slots[id]; continue; }
        const other = Game.getObjectById(id);
        if (!other) { delete slots[id]; continue; }
        const p = slots[id];
        if (okSlot(p)) used[p.x + "," + p.y] = true;
    }
    const etaMap = pbCollectEtaMap(room, center, 5);
    let ring: any[] = [];
    let chosenRadius = 2;
    // 先只保留击破后能在废墟窗口内赶到的格子（ETA <= 6 tick）；全都没有时才放宽。
    for (const maxEta of [6, Infinity]) {
        for (const radius of [2, 4]) {
            const cand = pbBuildWaitRing(room, center, radius, creep, used, etaMap)
                .filter((e: any) => !Number.isFinite(maxEta) || e.eta <= maxEta);
            if (cand.length) { ring = cand; chosenRadius = radius; break; }
        }
        if (ring.length) break;
    }
    if (!ring.length) return undefined;
    // 按当前活着的 PBCarrier 顺序均匀散到圆周，避免全挤在同一侧；
    // 在理想角附近 ±2 格内按地形/ETA 挑更快的一格（路/平地优先于沼泽）。
    const liveIds: any[] = ((flag.memory.carrier || []) as any[])
        .filter((id: any) => id && Game.getObjectById(id)).sort();
    const idx = Math.max(0, liveIds.indexOf(creep.id));
    const ideal = liveIds.length ? Math.floor(idx * ring.length / liveIds.length) % ring.length : 0;
    let pick: any; let bestScore = Infinity; let bestAbs = Infinity;
    for (let off = -2; off <= 2; off++) {
        const cand = ring[(ideal + off + ring.length) % ring.length];
        const abs = Math.abs(off);
        const score = cand.eta * 20 + cand.cost * 6 + abs * 4;
        if (!pick || score < bestScore || (score === bestScore && (abs < bestAbs
            || (abs === bestAbs && (cand.x < pick.x || (cand.x === pick.x && cand.y < pick.y)))))) {
            pick = cand; bestScore = score; bestAbs = abs;
        }
    }
    slots[creep.id] = { x: pick.x, y: pick.y, room: center.roomName, radius: chosenRadius };
    return new RoomPosition(pick.x, pick.y, center.roomName);
}

const pro: any = {
    /**
     * 本旗还有没有活着的队员（attacker / healer / carrier 都算）。
     * 撤旗专用判据：只要还有人没回来就不能删旗（用户 10-10：任务要么不做、要么做完）。
     */
    pbTeamAlive(flag: any): boolean {
        const mem = (flag && flag.memory) || {};
        let ids: any[] = [];
        for (const k of ["attacker", "healer", "carrier"]) {
            const m = mem[k];
            if (!m) continue;
            if (Array.isArray(m)) ids = ids.concat(m);
            else for (const j in m) ids.push(m[j]);
        }
        return ids.some((id: any) => id && Game.getObjectById(id));
    },
    /**
     * 仍然活着的那半边（attacker / healer）还有没有人 —— 补员闸门专用，不能算 carrier。
     * carrier 是独立补的廉价单位，它们活着会让「本波已派过」的闩锁恒真、攻击手老死后永不补位
     * （2026-11-06 实测 E55S39→E57S40：窝打剩 171,200 血，6 只 carrier 干等、攻防全老死）。
     */
    pbFightersAlive(flag: any): boolean {
        const mem = (flag && flag.memory) || {};
        for (const k of ["attacker", "healer"]) {
            const m = mem[k];
            if (!m) continue;
            const ids: any[] = Array.isArray(m) ? m : Object.keys(m).map((j: string) => m[j]);
            if (ids.some((id: any) => id && Game.getObjectById(id))) return true;
        }
        return false;
    },
    /** PB 周围 1 格可站人（能攻击 PB）的座位数：地形墙 + 视野内障碍都扣除。 */
    pbBankSeatCapacity(flag: any): number {
        const mem = (flag && flag.memory) || {};
        const roomName = mem.roomName || (flag && flag.pos && flag.pos.roomName);
        const x = Number(mem.x ?? (flag && flag.pos && flag.pos.x));
        const y = Number(mem.y ?? (flag && flag.pos && flag.pos.y));
        if (!roomName || !Number.isFinite(x) || !Number.isFinite(y)) return 8;
        const room: any = Game.rooms && Game.rooms[roomName];
        let terrain: any;
        try {
            if (Game.map && typeof (Game.map as any).getRoomTerrain === "function") {
                terrain = (Game.map as any).getRoomTerrain(roomName);
            }
        } catch (e) { terrain = undefined; }
        if ((!terrain || typeof terrain.get !== "function") && room && room.getTerrain) terrain = room.getTerrain();
        if (!terrain || typeof terrain.get !== "function") return 8;
        let seats = 0;
        const wallMask = typeof TERRAIN_MASK_WALL !== "undefined" ? TERRAIN_MASK_WALL : 1;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const tx = x + dx; const ty = y + dy;
                if (tx < 1 || tx > 48 || ty < 1 || ty > 48) continue;
                if (terrain.get(tx, ty) & wallMask) continue;
                if (room && !pbTileWalkable(room, tx, ty)) continue;
                seats++;
            }
        }
        return seats;
    },
    /** 当前仍有活口（攻手/奶妈任一）的波次数；同时在场队伍数上限锁到 PB 邻格座位数。 */
    pbActiveTeamCnt(flag: any): number {
        const mem = (flag && flag.memory) || {};
        const live: any = {};
        for (const key of ["attacker", "healer"]) {
            const m = mem[key];
            if (!m) continue;
            for (const idx in m) {
                const id = m[idx];
                if (!id) continue;
                if (Game.getObjectById(id)) live[idx] = true;
            }
        }
        return Object.keys(live).length;
    },
    /** 离 PB 中心 3 格的驻守格（供单测/诊断）。 */
    pbGarrisonTile(creep: any, task: any, partner?: any): any {
        return pbGarrisonTileFor(creep, task, partner);
    },
    /** 攻手完成 PB 后的 3 格驻守：不自杀、不回收，留在驻守位直到死亡。 */
    pbGarrisonAttacker(creep: any, task: any): void {
        if (!creep || !task) return;
        if (creep.room.name !== task.roomName) {
            creep.goTo(task);
            return;
        }
        if (creep.memory && creep.memory.dontPullMe) creep.memory.dontPullMe = false;
        if (pbHaulHold(creep.room, task)) return; // 搬运优先：原地可被对穿推开，收完再归位
        const tile = pbGarrisonTileFor(creep, task);
        if (!tile) return;
        if (creep.pos.x !== tile.x || creep.pos.y !== tile.y || creep.pos.roomName !== tile.roomName) {
            creep.moveTo(tile, { range: 0, reusePath: 5 });
        }
    },
    /** 奶妈完成 PB 后的 3 格驻守：继续治疗攻手/自己，不回收、不自杀。 */
    pbGarrisonHealer(creep: any, task: any, attacker?: any): void {
        if (!creep || !task) return;
        if (creep.room.name !== task.roomName) {
            creep.goTo(task);
            return;
        }
        if (creep.memory && creep.memory.dontPullMe) creep.memory.dontPullMe = false;
        const ranged = typeof creep.getActiveBodyparts === "function" && creep.getActiveBodyparts(RANGED_ATTACK) > 0;
        if (ranged) {
            const nearHostile = creep.pos.findClosestByRange(FIND_HOSTILE_CREEPS);
            if (nearHostile) {
                if (creep.pos.isNearTo(nearHostile)) creep.rangedMassAttack();
                else if (creep.pos.inRangeTo(nearHostile, 3)) creep.rangedAttack(nearHostile);
            }
        }
        const hostileCreeps = creep.pos.findInRange(FIND_HOSTILE_CREEPS, 4);
        if (attacker && hostileCreeps.length) {
            // 攻手接战时贴身跟住奶住，不强制拉回 3 格线。
            if (creep.hitsMax !== creep.hits) creep.heal(creep);
            if (!creep.pos.isNearTo(attacker)) creep.moveTo(attacker, { reusePath: 3 });
            else if (attacker.hits < attacker.hitsMax) creep.heal(attacker);
            return;
        }
        // 优先治疗受损攻手（贴脸 heal，否则 range3 rangedHeal），攻手满血再自奶。
        let healed = false;
        if (attacker && attacker.hits < attacker.hitsMax) {
            if (creep.pos.isNearTo(attacker)) {
                creep.heal(attacker);
                healed = true;
            } else if (creep.pos.inRangeTo(attacker, 3)) {
                creep.rangedHeal(attacker);
                healed = true;
            }
        }
        if (!healed && creep.hits < creep.hitsMax) creep.heal(creep);
        if (pbHaulHold(creep.room, task)) return; // 治疗照做，但先把通道让给搬运
        const tile = pbGarrisonTileFor(creep, task, attacker);
        if (!tile) return;
        if (creep.pos.x !== tile.x || creep.pos.y !== tile.y || creep.pos.roomName !== tile.roomName) {
            creep.moveTo(tile, { range: 0, reusePath: 5 });
        }
    },
    /** PB 搬运的 2 格环形等待位（每只独立占位，开窝一步进 1 格圈收 power）。 */
    pbCarrierWaitSlot(flag: any, creep: any): any {
        return pbCarrierWaitSlotFor(flag, creep);
    },
    // 窄入口且窝周围已站满时避免抢位（各 shard 通用，单格窝多队时后来者原地待命）。
    waitForBankSeat(flag: any, bank: any, creep: any): boolean {
        if (creep.pos.isNearTo(bank) || !bank?.pos || !flag?.memory?.attacker) return false;
        const others = Object.values(flag.memory.attacker).map((id: any) => Game.getObjectById(id))
            .filter((a: any) => a && a.id !== creep.id && a.pos.isNearTo(bank) && a.getActiveBodyparts?.(ATTACK) !== 0);
        if (!others.length) return false;
        if (flag.memory.bankSeats == null || Game.time % 100 === 0)
            flag.memory.bankSeats = pro.pbBankSeatCapacity(flag);
        const seats = flag.memory.bankSeats
            || (bank.pos.nearPos ? bank.pos.nearPos(1).filter((p: any) => p.walkable(false)).length : 0);
        if (!seats || others.length < seats) return false;
        // 强化替补可以顶掉更弱的占位者，反之不行。
        const strength = (c: any): number => c.body.reduce((n: number, p: any) => n + (p.hits && p.type === ATTACK
            ? ((BOOSTS as any)[ATTACK][p.boost]?.attack || 1) : 0), 0);
        return others.every((a: any) => strength(a) >= strength(creep) && (a.hits === undefined || a.hits >= a.hitsMax * 0.8));
    },
    /** 还活着的搬运数：flag.memory.carrier 只增不减，必须逐个查活。 */
    pbLiveCarrierCnt(flag: any): number {
        const ids = (flag && flag.memory && flag.memory.carrier) || [];
        let n = 0;
        for (const id of ids) if (id && Game.getObjectById(id)) n++;
        return n;
    },
    /**
     * 出兵房自己的矿点还缺采集者吗（PB 的让位闸）。
     *
     * 2026-11-10 实测 E53S21 死锁：PB 队列每 tick 跑、且在 exec 的 %3 闸门之前，spawn 一空就被
     * 填走，keeper 补员只在 economy pass 里试一次 ⇒ 某矿点约 740 tick 无人，能量倒地上。
     * 判据读登记表 Memory.rooms[name].stationSources 而不是 find(FIND_SOURCES)：它在派发路径上，不能扫全房。
     */
    spawnRoomMiningBroken(room: any): boolean {
        if (!room || !room.name) return false;
        const SS = typeof StationSources != "undefined" ? StationSources : (global as any).StationSources;
        const stationName = (SS && SS.stationName) || "stationSources";
        const mem = (room.memory && room.memory[stationName])
            || (Memory.rooms && Memory.rooms[room.name] && Memory.rooms[room.name][stationName]);
        if (!mem) return false;
        for (const key in mem) {
            const data = mem[key];
            if (!data || typeof data != "object" || !data.id) continue;
            const manned = Array.isArray(data.creeps) && data.creeps.some((id: string) => {
                const c: any = id && Game.getObjectById(id);
                return !!c && (c.spawning || c.ticksToLive > 0);
            });
            if (!manned) return true;
        }
        return false;
    },
    /**
     * 这一 tick 还该不该派新波次。
     * 当前可见的玩家威胁直接放行；无人抢的普通波受 4 波上限约束（有抢窝记忆放宽到 8 波多派兵）；
     * L1/L2 波要等上一波攻防阵亡。
     */
    pbWaveBlocked(flag: any, underAttack = false, contested = false): boolean {
        const mem = (flag && flag.memory) || {};
        const seats = pro.pbBankSeatCapacity(flag);
        if (seats <= 0) return true; // 周围没有可站人的邻格，派了也打不到
        if (pro.pbActiveTeamCnt(flag) >= Math.max(1, seats)) return true; // 单格窝同时最多 1 队，满座不叠队
        if (underAttack) return false;
        const maxIndex = contested ? CONTESTED_MAX_WAVE_INDEX : MAX_WAVE_INDEX;
        if (mem.boostModel !== BOOST_L1 && (mem.index || 0) > maxIndex) return true;
        return ((mem.boostModel === BOOST_L1 && mem.L1Boosted)
            || (mem.boostModel === BOOST_L2 && mem.L2Boosted)) ? pro.pbFightersAlive(flag) : false;
    },
    /**
     * 选强化档位：只有有人抢（当前 raider 或 Memory.powerBankAttackedRooms 有记录）才上 L2/L1；
     * 没人抢一律正常无强化派兵，也不再退回只强化 TOUGH 的 BOOST_DAMAGE 档（不够用数量多派波次补）。
     */
    getPBBoostLevel(room: any, targetRoomName: string, preferStrongBoost: boolean): number {
        if (preferStrongBoost && StationLab.boostAble(room,
            { [BOOST_RES.damage[2]]: 150, [BOOST_RES.attack[1]]: 600, [BOOST_RES.heal[1]]: 750 })) return BOOST_L2;
        if (preferStrongBoost && StationLab.boostAble(room,
            {
                [BOOST_RES.damage[1]]: 150, [BOOST_RES.attack[1]]: 600, [BOOST_RES.heal[0]]: 570,
                [BOOST_RES.rangedAttack[0]]: 180
            })) return BOOST_L1;
        return NO_BOOST;
    },
    /** 把一次 Observer 判定写进观测记忆（StationObserver.watchRoom(name).pb），原地覆盖、不累积历史。 */
    recordMissionDecision(targetRoomName: string, powerBankData: any, decision: string, spawnRoomName?: string): void {
        const observerMemory = StationObserver.watchRoom(targetRoomName);
        observerMemory.pb = {
            tick: Game.time,
            id: powerBankData.id,
            power: powerBankData.power,
            remaining: Math.max(0, powerBankData.disappearTime - Game.time),
            spawnRoom: spawnRoomName,
            decision,
        };
    },
    /** 旗上的任务数据是否还有效：旗刚建那一 tick 数据还在 Memory.pendingPowerBanks 里。 */
    hasValidMissionData(flag: any): boolean {
        let memory = flag && flag.memory;
        if (!memory || !memory.id) {
            memory = Memory.pendingPowerBanks && Memory.pendingPowerBanks[flag.name];
        }
        return !!(memory
            && typeof memory.id == "string"
            && Number.isFinite(memory.power)
            && memory.power >= MIN_POWER
            && Number.isFinite(memory.disappearTime)
            && memory.disappearTime > Game.time);
    },
    /** 该 spawnTeam 旗是否属于 PB：队列里带 AttackerPB / HealerPB 任务。 */
    isPBSpawnFlag(flag: any): boolean {
        const memory = (global as any).SpawnTeam && SpawnTeam.getQueueMemory(flag);
        return !!(memory && Array.isArray(memory.spawnList)
            && memory.spawnList.some((unit: any) => (unit.tasks || []).some((task: any) =>
                task && (task.taskName === "AttackerPB" || task.taskName === "HealerPB"))));
    },
    /** 每 tick 推进所有 PB 的 spawnTeam 旗（跑在 exec 的 %3 闸门之前）。 */
    execSpawnTeams(): void {
        if (!(global as any).SpawnTeam) return;
        ManagerFlags.getFlagsByPrefix("spawnTeam")
            .filter(pro.isPBSpawnFlag)
            .forEach((flag: any) => SpawnTeam.exec(flag));
    },
    /**
     * Observer 看到 power bank 后建/更新任务旗，每个不建的理由都记一条 decision 供 dash 复盘。
     * 阈值顺序：avoid 房 → 无出兵房 / 无 storage → power 储备到顶 → power < MIN_POWER → 剩余时间 <= MIN_DECAY。
     */
    createOrUpdatePowerBankMission(targetRoomName: string, powerBankData: any): any {
        if (Game.shard?.name === "shard3" && Game.rooms[targetRoomName]?.getHostileCreeps?.().some((c: any) =>
            c.owner?.username !== "Invader" && c.pos.getRangeTo(powerBankData.x, powerBankData.y) <= 1
            && c.getActiveBodyparts(ATTACK) > 0)) {
            powerBankData.competitorUntil = Game.time + 300;
        }
        if (AVOID_ROOMS.contains(targetRoomName)) {
            pro.recordMissionDecision(targetRoomName, powerBankData, "skip:avoid-room");
            return;
        }
        const spawnRoomName = StationObserver.getClosedMyRoomName(targetRoomName);
        const spawnRoom: any = Game.rooms[spawnRoomName];
        if (spawnRoom?.memory?.pausePowerBank) return;
        if (!spawnRoom) {
            pro.recordMissionDecision(targetRoomName, powerBankData, "skip:no-rcl8-observer", spawnRoomName);
            return;
        }
        if (!spawnRoom.storage) {
            pro.recordMissionDecision(targetRoomName, powerBankData, "skip:no-storage", spawnRoomName);
            return;
        }
        if (spawnRoom.storage.store[RESOURCE_POWER] > ROOM_MAX_POWER_CNT) {
            pro.recordMissionDecision(targetRoomName, powerBankData, "skip:power-stock-cap", spawnRoomName);
            return;
        }
        // 采集阈值：少于 MIN_POWER 的窝不去打（用户 2026-10-08 要求抬到 6000）。
        // 原来还压着一层「桶自适应」阈值，取值恒 <= 5000，已被 MIN_POWER 完全覆盖，整段删除。
        if (powerBankData.power < MIN_POWER) {
            pro.recordMissionDecision(targetRoomName, powerBankData, "skip:low-power", spawnRoomName);
            return;
        }
        const flagName = "powerBank_" + spawnRoomName + "_" + targetRoomName + "_" + powerBankData.x + "_" + powerBankData.y;
        if ((Game.shard?.name !== "shard3" || !Game.flags[flagName]) && powerBankData.disappearTime - Game.time <= MIN_DECAY) {
            pro.recordMissionDecision(targetRoomName, powerBankData, "skip:insufficient-decay", spawnRoomName);
            return;
        }
        powerBankData.flagName = flagName;
        powerBankData.roomName = targetRoomName;
        const create = (): boolean => {
            const flag: any = Game.flags[flagName];
            if (flag) Object.assign(flag.memory, powerBankData);
            else {
                const result = new RoomPosition(powerBankData.x, powerBankData.y, targetRoomName).createFlag(flagName);
                if (typeof result === "number" && result < 0 && !Game.flags[flagName]) {
                    pro.recordMissionDecision(targetRoomName, powerBankData, "skip:create-failed", spawnRoomName);
                    return false;
                }
                // 保留任务数据，直到 ManagerFlags 提升该旗。
                (Memory.pendingPowerBanks ||= {})[flagName] = { ...powerBankData, createdAt: Game.time };
            }
            pro.recordMissionDecision(targetRoomName, powerBankData, "mission-created", spawnRoomName);
            return true;
        };
        if (!Game.flags[flagName] && global.ResourceDispatch)
            return ResourceDispatch.offer("powerBank", flagName, spawnRoomName, powerBankData, create);
        return create();
    },

    /** 从旗记忆拼一份 creep 任务数据（不能直接塞旗记忆代理：建旗那一 tick 它的字段可能还不全）。 */
    taskData(flag: any, index: number): any {
        const memory = flag.memory;
        return {
            flagName: flag.name,
            id: memory.id,
            roomName: memory.roomName,
            x: memory.x,
            y: memory.y,
            index
        };
    },
    /** Zortea 坦克的 TOUGH 强化：T3 优先，配不出退回 T2/T1。 */
    zorteaTopBoostLevel(room: any, action: string, parts: number): number {
        if (!global.StationLab || !StationLab.boostAbleLevel) return -1;
        for (let level = 2; level >= 0; level--) {
            if (StationLab.boostAbleLevel(room, action, parts, level, level) >= 0) return level;
        }
        return -1;
    },

    /**
     * Zortea 特殊房 PB 采集小队 —— 坦克：
     * 2×XGHO2 TOUGH + 25M + 23A，不带 HEAL（专职奶跟队）；先清敌再打 PB。
     * 这套体型只给 PB 的 Zortea 小队，deposit 一律 10A11M1H。
     */
    PBZorteaTankSpawnData(room: any, memory: any): any {
        const tasks = [UtilsTask.taskData("AttackerPB", "registerAttackerPB", memory)];
        const body = ManagerCreeps.calcBodyPart([[TOUGH, 2], [MOVE, 25], [ATTACK, 23]]);
        const dmgLevel = pro.zorteaTopBoostLevel(room, "damage", 2);
        const toughRes: any = dmgLevel >= 0 ? BOOST_RES.damage[dmgLevel] : null;
        if (toughRes && StationLab.boostAble(room, { [toughRes]: 30 * 2 }))
            tasks.push(StationLab.generatorBoostResTask({ [toughRes]: 30 * 2 }, room).head());
        return { body, tasks };
    },

    /**
     * Zortea 特殊房 PB 采集小队 —— 奶：1R19H20M，只奶坦克，不主动打 PB。
     * 用户 2026-12-09：奶妈禁止任何强化（LO/LHO2/XLHO2 都不贴）—— 只针对
     * Zortea 这套坦克小队；普通 PB / 外矿的 T1/T2/T3 强化车队不受影响。
     */
    PBZorteaHealerSpawnData(room: any, memory: any): any {
        const tasks = [UtilsTask.taskData("HealerPB", "registerHealerPB", memory)];
        const body = ManagerCreeps.calcBodyPart([[RANGED_ATTACK, 1], [MOVE, 20], [HEAL, 19]]);
        return { body, tasks };
    },

    /** 攻击手体型 + 强化任务：不强化 20A+20M；只强化 damage 是 21A+22M+2T；L1/L2 是 20A+24M+5T。 */
    PBAttackSpawnData(room: any, memory: any, boostType: number): any {
        const tasks = [UtilsTask.taskData("AttackerPB", "registerAttackerPB", memory)];
        let body: any;
        if (boostType === NO_BOOST) {
            body = ManagerCreeps.calcBodyPart([[MOVE, 19], [ATTACK, 20], [MOVE, 1]]);
        } else if (boostType === BOOST_DAMAGE) {
            body = ManagerCreeps.calcBodyPart([[TOUGH, 2], [MOVE, 22], [ATTACK, 21], [MOVE, 1]]);
            tasks.push(StationLab.generatorBoostResTask({ [BOOST_RES.damage[1]]: 30 * 2 }, room).head());
        } else if (boostType === BOOST_L1) {
            body = ManagerCreeps.calcBodyPart([[TOUGH, 5], [MOVE, 24], [ATTACK, 20], [MOVE, 1]]);
            tasks.push(StationLab.generatorBoostResTask(
                {
                    [BOOST_RES.damage[1]]: 30 * 5,
                    [BOOST_RES.attack[1]]: 30 * 20
                }, room).head());
        } else if (boostType === BOOST_L2) {
            body = ManagerCreeps.calcBodyPart([[TOUGH, 5], [MOVE, 24], [ATTACK, 20], [MOVE, 1]]);
            tasks.push(StationLab.generatorBoostResTask(
                {
                    [BOOST_RES.damage[2]]: 30 * 5,
                    [BOOST_RES.attack[1]]: 30 * 20
                }, room).head());
        }
        return { body, tasks };
    },
    /** 奶妈体型 + 强化任务：不强化 25H+25M；只强化 damage 是 14H+14M；L1 是 19H+6R+24M；L2 是 25H+24M。 */
    PBHealSpawnData(room: any, memory: any, boostType: number): any {
        const tasks = [UtilsTask.taskData("HealerPB", "registerHealerPB", memory)];
        let body: any;
        if (boostType === NO_BOOST) {
            body = ManagerCreeps.calcBodyPart({ [MOVE]: 25, [HEAL]: 25 });
        } else if (boostType === BOOST_DAMAGE) {
            body = ManagerCreeps.calcBodyPart({ [MOVE]: 14, [HEAL]: 14 });
        } else if (boostType === BOOST_L1) {
            body = ManagerCreeps.calcBodyPart([[RANGED_ATTACK, 6], [MOVE, 24], [HEAL, 19], [MOVE, 1]]);
            tasks.push(StationLab.generatorBoostResTask({ [BOOST_RES.rangedAttack[0]]: 30 * 6, [BOOST_RES.heal[0]]: 30 * 19 }, room).head());
        } else if (boostType === BOOST_L2) {
            body = ManagerCreeps.calcBodyPart([[MOVE, 24], [HEAL, 25], [MOVE, 1]]);
            tasks.push(StationLab.generatorBoostResTask({ [BOOST_RES.heal[1]]: 30 * 25 }, room).head());
        }

        return { body, tasks };
    },
    /**
     * 派一只搬运爬：CARRY 按需要搬的量算，MOVE 取 CARRY 的一半。
     * 控制器掉到 8 万 tick 以下且没有 upgrader 时先让位 —— 窝还能等，控制器降级不可逆。
     */
    trySpawnPBCarrier(room: any, memory: any, needCarry: number): any {
        if (room.controller && room.controller.level === 8
            && room.controller.ticksToDowngrade < 80000
            && room.creeps("upgrader", false).length === 0) return false;
        const tasks = [UtilsTask.taskData("carrierPB", "registerCarrierPB", memory)];
        const carryCnt = Math.ceil(needCarry / 50);
        const moveCnt = Math.ceil(carryCnt / 2);
        const body = ManagerCreeps.calcBodyPart([[CARRY, carryCnt - moveCnt], [[[CARRY, 1], [MOVE, 1]], moveCnt]]);
        return StationHive.trySpawn(room, room.name, body, "PBCarrier", tasks);
    },
    /** 把一波（攻击手 + 奶妈）压进 directSpawnQueue；已有队列就不重复建。 */
    spawnPBTeam(room: any, flag: any, boostLevel: number): boolean {
        if (flag.memory.directSpawnQueue) return false;
        const memory = pro.taskData(flag, flag.memory.index || 0);
        // 用户 2026-12-09：Zortea 五格内的 PB 采集队改用 T3 TOUGH 坦克 + 专职奶；
        // 其余 PB 任务保持原有攻击手 + 奶妈组合。
        const spawnList = isZorteaSpecialRoom(flag.memory.roomName || flag.pos.roomName)
            ? [pro.PBZorteaTankSpawnData(room, memory), pro.PBZorteaHealerSpawnData(room, memory)]
            : [pro.PBAttackSpawnData(room, memory, boostLevel),
                pro.PBHealSpawnData(room, memory, boostLevel)];
        flag.memory.directSpawnQueue = {
            createdAt: Game.time,
            boostLevel, spawnList,
        };
        return true;
    },
    // 有实测行军时间就用它；150 tick 覆盖一次完整孵化。
    // 没有视野不等于窝已消失。
    canStartWave(flag: any, boostLevel?: number): boolean {
        if (Game.shard?.name !== "shard3") return true;
        const m = flag.memory;
        const room: any = Game.rooms[flag.pos.roomName];
        const bank: any = Game.getObjectById(m.id);
        if (room && !bank) return false;
        const travel: number = m.pathTime || 50 * Game.map.getRoomLinearDistance(flag.getRoomName(), flag.pos.roomName);
        const remaining: number = m.disappearTime - Game.time;
        if (m.competitorUntil > Game.time && !room) return false;
        if (remaining <= 150 + travel + 50) return false;
        if (!bank && !m.observedHits) return remaining > travel + 350;
        if (bank) m.observedHits = bank.hits;
        // 不要朝已被其他玩家开采的窝发车。
        if (bank && room?.getHostileCreeps?.().some((c: any) => c.owner?.username !== "Invader"
            && c.pos.isNearTo(bank) && c.getActiveBodyparts(ATTACK) > 0)) {
            m.competitorUntil = Game.time + 100;
            return false;
        }
        const output = isZorteaSpecialRoom(flag.pos.roomName) ? 690 :
            boostLevel === NO_BOOST ? 600 : boostLevel === BOOST_DAMAGE ? 630 : 1800;
        const available = remaining - 150 - travel - 50;
        const uptime = Math.max(1, 1500 - travel - 50);
        const waves = Math.max(1, Math.min(4 - (m.index || 0), Math.ceil(available / uptime)));
        const capacity = Math.min(available, uptime * waves) * output;
        return (bank?.hits ?? m.observedHits) <= pro.waveDamage(flag, bank) + capacity;
    },
    // 估算当前波次是否仍需增援：计入实际强化与两名成员剩余寿命，
    // 而非过期的名单 ID。
    waveDamage(flag: any, bank: any): number {
        if (!bank) return 0;
        const m = flag.memory;
        let damage = 0;
        for (const [index, id] of Object.entries(m.attacker || {})) {
            const a: any = Game.getObjectById(id as any);
            const h: any = Game.getObjectById(m.healer?.[index]);
            if (!a || !h || a.spawning || h.spawning) continue;
            const travel = a.pos.isNearTo(bank) ? 0 : (m.pathTime || 150);
            const ticks = Math.min(a.ticksToLive, h.ticksToLive, m.disappearTime - Game.time) - travel;
            if (ticks <= 0) continue;
            const power = a.body.reduce((sum: number, p: any) => sum + (p.hits && p.type === ATTACK
                ? ATTACK_POWER * ((BOOSTS as any)[ATTACK][p.boost]?.attack || 1) : 0), 0);
            damage += ticks * power;
        }
        return damage;
    },
    /**
     * 推进 directSpawnQueue：房里有 2 个空 spawn 就同 tick 出两半，只有 1 个就下一 tick 再试。
     * 队列超 2000 tick 或已空则删除；出兵房矿点无人时原地等（不删队列），把 spawn 让给 keeper。
     */
    dispatchPBSpawnQueue(room: any, flag: any): boolean {
        if (room.memory?.pausePowerBank) return false;
        const queue = flag.memory.directSpawnQueue;
        if (!queue) return false;
        if (Game.time - queue.createdAt > 2000 || !queue.spawnList.length) {
            delete flag.memory.directSpawnQueue;
            return false;
        }
        // 出兵房自己的矿点无人 ⇒ 队列**原地等**（不删队列），把 spawn 让给 keeper。
        // 这条路径每 tick 跑、且跑在 exec 的 `%3` 闸门之前，是抢 spawn 的主力：
        // 只闸住「新建波次」拦不住已经排好的队列（见 spawnRoomMiningBroken 的实测）。
        if (Game.shard?.name === "shard3") {
            // 已派出攻手的一半队列在降级后仍保有自己的奶妈。
            const partial = queue.spawnList.length === 1 && queue.spawnList[0].tasks?.some((t: any) => t.taskName === "HealerPB");
            if (Game.rooms[flag.pos.roomName] && !Game.getObjectById(flag.memory.id)) return false;
            if (!partial && !pro.canStartWave(flag, queue.boostLevel)) return false;
        }
        if (pro.spawnRoomMiningBroken(room)) return false;
        while (queue.spawnList.length) {
            const head = queue.spawnList[0];
            if (!StationHive.trySpawn(room, room.name, head.body, "PBer", head.tasks)) break;
            queue.spawnList.shift();
        }
        if (!queue.spawnList.length) delete flag.memory.directSpawnQueue;
        return true;
    },
    /** 清掉出兵房已丢失/易主的 powerBank 旗（每 tick 只做一次）。 */
    cleanFlag(): void {
        const game: any = Game;
        if (game._powerBankCleanFlag) return;
        game._powerBankCleanFlag = true;
        ManagerFlags.getFlagsByPrefix("powerBank").forEach((flag: any) => {
            const roomName = flag.getRoomName();
            if (!roomName || !Game.rooms[roomName] || !Game.rooms[roomName].my || Game.rooms[roomName].memory?.pausePowerBank) {
                flag.remove();
            }
        });
    },
    /**
     * 每房主循环：清旗 → 校验任务数据 → 推进队列（每 tick，跑在 %3 闸门之前）→
     * 闸门后判波次、遇袭应对、删旗、补搬运。
     */
    exec(room: any): void {
        pro.cleanFlag();
        if (room.memory?.pausePowerBank) return;
        // Observer 数据可能在任务旗还活着时失效：先校验再建队列，否则会派出一只没有目标的攻击手
        const powerBankFlags = ManagerFlags.getFlagsByPrefixAndRoom("powerBank", room.name)
            .filter((flag: any) => {
                if (pro.hasValidMissionData(flag)) return true;
                flag.remove();
                return false;
            });
        if (!powerBankFlags.length) return;
        const activeQueues: any = {};
        powerBankFlags.forEach((flag: any) => activeQueues[flag.name] = pro.dispatchPBSpawnQueue(room, flag));
        if (global.taskDispatchThrottle !== false && (Game.time + room.hashCode()) % 3 !== 0) return;
        powerBankFlags.forEach((flag: any) => {
            const queueActive = activeQueues[flag.name];
            const memory = flag.memory;
            // 旧版本可能仅因历史遇袭就持久化了 beingAttack，不能再当当前威胁
            if (memory.beingAttack !== undefined) delete memory.beingAttack;
            const pbFlagRoom: any = Game.rooms[flag.pos.roomName];
            let raider: any;
            if (pbFlagRoom) {
                raider = pbFlagRoom.getHostileCreeps().find((h: any) =>
                    h.owner && h.owner.username !== "Invader" && h.owner.username !== "Source Keeper"
                    && h.pos.inRangeTo(flag, 10)
                    && h.body.some((p: any) => p.hits > 0 && (p.type === ATTACK || p.type === RANGED_ATTACK)));
            }
            const underAttack = !!raider;
            let history = Memory.powerBankAttackedRooms;
            if (raider) {
                memory.hostileUser = raider.owner.username;
                memory.hostileTick = Game.time;
                if (!history) history = Memory.powerBankAttackedRooms = {};
                // 同一玩家只记第一次遇袭时间
                if (history[memory.roomName]?.user !== memory.hostileUser) {
                    history[memory.roomName] = { user: memory.hostileUser, tick: Game.time };
                }
            }

            memory.index = memory.index || 0;
            const attacked = history?.[memory.roomName];
            const contested = underAttack || !!(attacked && Number.isFinite(attacked.tick)
                && Game.time - attacked.tick <= CONTEST_MEMORY_TTL);
            const respawnTime = contested
                ? Math.max(250, 600 - (memory.pathTime || 0))
                : 1450 - (memory.pathTime || 0);
            let needSpawn = !queueActive && (underAttack || (memory.lastSpawnTime || 0) + respawnTime < Game.time);
            const bank: any = Game.getObjectById(memory.id);
            const limited = Game.shard?.name === "shard3";
            const finishing = limited && bank && pro.waveDamage(flag, bank) >= bank.hits;
            const reinforce = limited && bank && !finishing && memory.index < 4 && !queueActive
                && Game.time - (memory.lastSpawnTime || 0) > 500 && pro.pbFightersAlive(flag);
            if (limited) {
                needSpawn = !finishing && !memory.directSpawnQueue
                    && (reinforce || (needSpawn && !pro.pbFightersAlive(flag))) && pro.canStartWave(flag);
            }
            if (needSpawn && !reinforce && pro.pbWaveBlocked(flag, underAttack, contested)) needSpawn = false;
            if (needSpawn && !limited && flag.memory.disappearTime - Game.time <= (memory.pathTime || 150) + 200) needSpawn = false;
            // 出兵房自己的矿点无人 ⇒ 这一波让位（被打时也一样：先把矿挖回来）。
            // 不删旗、不动波次上限、不动任何优先级，keeper 到岗后下一 pass 自然恢复。
            if (needSpawn && pro.spawnRoomMiningBroken(room)) needSpawn = false;

            if (needSpawn && StationHive.spawnAble(room)) {
                const boostLevel = pro.getPBBoostLevel(room, memory.roomName, contested);
                if (underAttack && boostLevel !== BOOST_L1 && boostLevel !== BOOST_L2) {
                    // 被打了又出不了强化波：只有确定没人可派时才撤掉任务；
                    // 有人在外面就保留旗、只停补员（用户 10-10：任务要么不做、要么做完）
                    if (!pro.pbTeamAlive(flag)) {
                        flag.remove();
                        return;
                    }
                    return;
                }
                if (limited && !pro.canStartWave(flag, boostLevel)) return;
                if (!pro.spawnPBTeam(room, flag, boostLevel)) return;
                if (boostLevel === BOOST_L1) memory.L1Boosted = true;
                if (boostLevel === BOOST_L2) memory.L2Boosted = true;
                pro.dispatchPBSpawnQueue(room, flag);
                memory.boostModel = Math.max(boostLevel, memory.boostModel || NO_BOOST);
                memory.index++;
                memory.lastSpawnTime = Game.time;
            }
            const powerBank: any = bank;
            if (pbFlagRoom) {
                if (!powerBank) {
                    flag.remove();
                    return;
                }
            } else if (flag.memory.disappearTime < Game.time) {
                flag.remove();
                return;
            }

            if (limited && finishing && !memory.needCarry) {
                // 强化组合可能在整队离港前就打破窝；提前量要计入行军
                // 与有限 spawn 通道的分批时间。
                const lanes = Math.max(1, room.spawn?.length || 1);
                const lead = (memory.pathTime || 150) + 150 * Math.ceil(Math.ceil(memory.power / 1650) / lanes);
                const dps = Object.values(memory.attacker || {}).reduce((n: number, id: any) => {
                    const a: any = Game.getObjectById(id);
                    if (!a?.pos.isNearTo(bank)) return n;
                    return n + a.body.reduce((sum: number, p: any) => sum + (p.hits && p.type === ATTACK
                        ? ATTACK_POWER * ((BOOSTS as any)[ATTACK][p.boost]?.attack || 1) : 0), 0);
                }, 0);
                if (dps && bank.hits <= lead * dps) memory.needCarry = true;
            }
            if (!flag.memory.needCarry) {
                // L1/L2 强化波输出约 3 倍，窝提前掉到 1/3 血就该派搬运
                // （之前只对 BOOST_L1 乘3，L2 仍按450000阈值，搬运会晚到甚至错过 PB）。
                const earlyCarryFactor = (flag.memory.boostModel === BOOST_L1
                    || flag.memory.boostModel === BOOST_L2) ? 3 : 1;
                flag.memory.needCarry = powerBank && powerBank.hits < (CARRY_WAIT_HITS * earlyCarryFactor);
                flag.memory.carrierCnt = flag.memory.carrierCnt || 0;
            }

            if (limited && (!finishing || pro.spawnRoomMiningBroken(room))) return;
            if (flag.memory.needCarry && _.values(flag.memory.attacker || {}).map((id: any) => Game.getObjectById(id)).find((e: any) => e)) {
                const carrierCnt = Math.ceil(flag.memory.power / 1650);
                const needCarry = flag.memory.power / carrierCnt;
                // carrierCnt 记「累计派过几只」会在搬运老死后永久停派（2026-11-06 E57S40：ccc=6=目标数，
                // 6 只 ttl 只剩 335~482），改成数活的；carrier 列表只增不减，逐个查活。
                const liveCarrierCnt = pro.pbLiveCarrierCnt(flag);
                flag.memory.carrierCnt = liveCarrierCnt;
                if (liveCarrierCnt < carrierCnt) {
                    if (pro.trySpawnPBCarrier(room, flag.memory, needCarry)) flag.memory.carrierCnt = liveCarrierCnt + 1;
                }
            }
        });
    },
};

global.StrategyPowerBank = pro;

export { pro as strategyPowerBank };
