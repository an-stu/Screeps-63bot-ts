/**
 * 塔站（原 modules/station_tower.js，global.StationTower）。
 *
 * 负责：和平期维修、战斗期集火（含“打不穿就停火/消耗”的策略）、安全模式检查、
 * 以及给塔补能的搬运任务生成。
 *
 * 塔的扫描是 ~10 tick 一次的节流；敌袭出现时会自动连续运行。
 */
import { isHardenedDefenseRoom } from "../config/rooms";

/** 塔扫描间隔。 */
const TOWER_SCAN_INTERVAL = 10;
/** 安全模式检查间隔（房间哈希错峰）。 */
const SAFE_MODE_CHECK_INTERVAL = 3;
/** 敌情消失后仍保留“受伤扫描”的时长。 */
const PEACEFUL_HEAL_WINDOW = 400;
/** 全目标打不穿时，玩家部队每 N tick 轮换一个目标试探。 */
const TOWER_PROBE_INTERVAL = 10;
/** 低于该电量不再做试探，优先留给真正能破防的目标。 */
const TOWER_PROBE_ENERGY_FLOOR = 300;
/** 特殊防守房的持续消耗窗口。 */
const W31_PROBE_INTERVAL = 25;
const W31_PROBE_RESERVE = 400;
const W31_FOLLOW_RESERVE = 100;

/** 登记“本 tick 该塔的补能被占用”，避免多只爬同时送同一塔。 */
Creep.prototype.registerTowerCarryInRoom = function (this: any): void {
    const room = Game.rooms[this.memory["roomName"]];
    room.used = room.used || {};
    const id = this.headTask().id;
    room.used[id] = (room.used[id] || 0) + this.getPartCnt(CARRY) * 50;
};

/** 单塔对目标的伤害（超出 20 格按 0，避免高估）。 */
(StructureTower.prototype as any).getDamageTo = function (this: any, target: any): number {
    const range = this.pos.getRangeTo(target);
    // 塔的攻击距离是 20；calTowerDamage 对 >20 仍返回 150 会高估，
    // 让 towerDmgOn 误判“打得穿”。超出射程按 0 计。
    if (range > 20) return 0;
    return global.WarDamageCal ? WarDamageCal.calTowerDamage(range) : 0;
};

/** 每房上一 tick 的集火目标。 */
const lastAttackCreepMap: { [roomName: string]: any } = {};
/** 特殊防守房的持续消耗状态（上一发实际掉血的目标等）。 */
const w31Volley: { [roomName: string]: any } = {};

/** 把原始伤害按目标 TOUGH 强化的减伤折算成“有效伤害”。 */
function w31DamageAfterTough(creep: any, raw: number): number {
    let effective = 0;
    for (const p of creep.body || []) {
        if (raw <= 0 || !(p.hits > 0)) continue;
        const ratio = p.type === "tough" ? (global.BOOSTS?.tough?.[p.boost]?.damage || 1) : 1;
        const used = Math.min(raw, p.hits / ratio);
        raw -= used;
        effective += used * ratio;
    }
    return effective + raw;
}

const pro = {
    stationName: "stationTower",
    needRepairsRoomMap: {} as { [roomName: string]: string[] },
    towerRepairMap: {} as { [towerId: string]: string | undefined },
    lastUpdateMap: {} as { [roomName: string]: number },
    lastActiveMap: {} as { [roomName: string]: number },
    /** 每房最后一次见到敌人的 tick。 */
    lastHostileTimeMap: {} as { [roomName: string]: number },

    /** refreshRoom 时重建维修清单（按血量比例升序）。 */
    update(room: Room): void {
        pro.lastUpdateMap[room.name] = (pro.lastUpdateMap[room.name] || 0) - 1;

        let roadNeedRepair: { [tile: number]: number } | undefined;
        if (room.memory.structMap && room.memory.structMap[STRUCTURE_ROAD]) { // 有缓存路只修缓存的路
            const roadPos = Utils.decodePosArray(room.memory.structMap[STRUCTURE_ROAD]);
            roadNeedRepair = {};
            roadPos.forEach((e: any) => roadNeedRepair![e.x * 50 + e.y] = 1);
        }

        // 特殊防守房（用户 2026-12-03）：这段时间禁止修路 —— 塔电优先用于
        // 消耗敌人/守墙，道路不进维护列表（SPECIAL_DEFENSE.noRoadRepair）。
        const specialDefense = global.StationDefense && StationDefense.specialConfig
            ? StationDefense.specialConfig(room) : null;
        const noRoadRepair = !!(specialDefense && specialDefense.noRoadRepair);
        // getStructures() 复用 prototype_room 的每 tick 扫描缓存：同一个
        // refreshRoom tick 里 Defense.update 也要全房结构，省一次重复扫描。
        pro.needRepairsRoomMap[room.name] = room.getStructures()
            .filter((e: any) => e.structureType != STRUCTURE_WALL && e.structureType != STRUCTURE_RAMPART)
            .filter((e: any) => !(noRoadRepair && e.structureType == STRUCTURE_ROAD))
            .filter((e: any) => e.hits / e.hitsMax < 0.8 && e.hits < 10000000)
            .filter((e: any) => (!roadNeedRepair || roadNeedRepair[e.pos.x * 50 + e.pos.y]) || e.structureType != STRUCTURE_ROAD)
            .sort((a: any, b: any) => a.hits / a.hitsMax - b.hits / b.hitsMax)
            .map((e: any) => e.id);
    },

    /** 每 tick 入口：战斗/维修。 */
    exec(room: Room): void {
        // Keep peaceful repair pacing (tower energy), separate from combat detection.
        const maintenanceTick = !pro.lastUpdateMap[room.name] || pro.lastUpdateMap[room.name] <= 0;
        const scanTick = global.taskDispatchThrottle === false || maintenanceTick;
        const hostileSnapshot = scanTick ? room.getHostileCreeps() : undefined;
        if (global.taskDispatchThrottle === false || (Game.time + room.hashCode()) % SAFE_MODE_CHECK_INTERVAL == 0) {
            StationDefense.checkSafeMode(room, hostileSnapshot);
        }
        if (scanTick) {
            let hostiles: any[] = hostileSnapshot || [];
            if (maintenanceTick) pro.lastUpdateMap[room.name] = TOWER_SCAN_INTERVAL;
            if (global.WarDefenseCore && isCpuFeatureEnabled("combat")) WarDefenseCore.checkNeedDefense(room, hostiles);
            if (hostiles.length) {
                pro.lastUpdateMap[room.name] = 0;
                hostiles = hostiles.slice().sort((a: any, b: any) =>
                    a.hits / a.hitsMax != b.hits / b.hitsMax ? (a.hits / a.hitsMax - b.hits / b.hitsMax) : a.hits - b.hits);
            }

            let injured: any = undefined;
            if (hostiles.length) {
                pro.lastHostileTimeMap[room.name] = Game.time;
            }
            // 只在「本房有受伤的己方 creep」时才扫描。
            //
            // 依据：房间内的结构/塔都无法跨房攻击，塔也只能奶**本房**的爬 ——
            // 所以「本房有没有受伤的爬」才是真正的判据。
            // 0.78.38 用的是「本房最近 400 tick 内见过敌人」，那个判据是错的：
            // 外矿战斗全部发生在**外矿房**，主房的 lastHostileTimeMap 永远不会
            // 被打上，于是带伤从外矿回城的 keeper / 防守爬 / 搬运爬一只都奶不到。
            // 现在改用 ManagerCreeps.init 每 tick 在遍历 Game.creeps 时顺手打好的
            // Game._injuredRoomTick[房名]：只有房里真的站着受伤的爬时才扫，
            // 和平房依旧一次都不扫，而且对伤害来源完全免疫。
            const gameAny = Game as any;
            const injuredMark = gameAny._injuredRoomTick && gameAny._injuredRoomTick[room.name];
            if (!hostiles.length
                && (injuredMark == Game.time
                    || (pro.lastHostileTimeMap[room.name] || 0) + PEACEFUL_HEAL_WINDOW > Game.time)) {
                const damaged = room.find(FIND_MY_CREEPS, { filter: (e: any) => e.hits < e.hitsMax })
                    .concat(room.find(FIND_MY_POWER_CREEPS, { filter: (e: any) => e.hits < e.hitsMax }) as any) as any[];
                injured = (damaged as any[]).minBy((e: any) => e.hits / e.hitsMax);
            }

            if (!lastAttackCreepMap[room.name]) lastAttackCreepMap[room.name] = {};
            // 优先打奶妈：奶妈不死，坦克被奶住永远打不掉。对整个房间只找一次。
            // ⚠️ 但必须加一道**打不打得穿**的闸（2026-11-25 shard2 E56S29）：
            // 那只 Invader 带 25 个 HEAL（自愈 300 血/tick），而该房只有 1 座塔、
            // 交战距离 21~30 格 ⇒ 每 tick 150 伤 ⇒ 永远打不死。原实现无条件把
            // 每一发都喂给它，旁边小队一滴血不掉，把本房 4 只爬打到带伤。
            // 只统计**本 tick 真的能开火**的塔：塔里至少 10 能量且没被占用。
            const towerReady = (tower: any): boolean => !tower._used && (!tower.store
                || (tower.store[RESOURCE_ENERGY] || 0) >= 10);
            const strictW31TowerWindow = isHardenedDefenseRoom(room);
            const towerDmgOn = (creep: any): number => {
                const raw = room.tower.reduce((sum: number, tower: any) =>
                    sum + (towerReady(tower) && tower.getDamageTo ? tower.getDamageTo(creep) : 0), 0);
                return strictW31TowerWindow ? w31DamageAfterTough(creep, raw) : raw;
            };
            const selfHealOf = (creep: any): number => creep.getActiveBodyparts(HEAL) > 0
                ? (creep.possibleHealDamage ? creep.possibleHealDamage(1, false) : creep.getActiveBodyparts(HEAL) * 12)
                : 0;
            const healRange = (a: any, b: any): number => Math.max(Math.abs(a.pos.x - b.pos.x), Math.abs(a.pos.y - b.pos.y));
            // 有效自愈 = 自己的 HEAL + 敌对奶妈能提供的上限治疗：
            //   贴身 = direct heal（12/part），2~3 格 = ranged heal（4/part）。
            // 之前只算贴身奶妈，3 格外的 ranged heal 被漏掉。
            const effectiveHeal = (creep: any): number => {
                let heal = selfHealOf(creep);
                for (const h of hostiles as any[]) {
                    if (h === creep || h.getActiveBodyparts(HEAL) <= 0) continue;
                    const range = healRange(h, creep);
                    if (range <= 1) heal += selfHealOf(h);
                    else if (range <= 3) heal += h.possibleHealDamage ? h.possibleHealDamage(3, true) : h.getActiveBodyparts(HEAL) * 4;
                }
                return heal;
            };
            const canBreak = (creep: any): boolean => towerDmgOn(creep) > effectiveHeal(creep);
            const threatOf = (creep: any): number => creep.possibleDamage
                ? creep.possibleDamage(false, 3, true)
                : creep.getActiveBodyparts(ATTACK) + creep.getActiveBodyparts(RANGED_ATTACK);
            const isNpc = (creep: any): boolean => {
                const owner = creep.owner && creep.owner.username;
                return owner == "Invader" || owner == "Source Keeper";
            };
            const totalTowerEnergy = room.tower.reduce((sum: number, tower: any) =>
                sum + (tower.store ? (tower.store[RESOURCE_ENERGY] || 0) : Infinity), 0);
            const safeMode = !!(room.controller && (room.controller.safeMode as number) > 0);
            let healer = hostiles.length ? hostiles.find((e: any) => e.getActiveBodyparts(HEAL) > 0) : undefined;
            // 用户 2026-12-07（E53S21）：先打**落单的** —— 3 格内没有敌对奶妈支援、
            // 且塔能破防的那只。两只大 healer 互相奶能拖很久，先点掉单独行动的 DPS，
            // 粘性集火/优先奶妈只用于没有落单目标时。
            const supported = (creep: any): boolean => hostiles.some((h: any) => h !== creep
                && h.getActiveBodyparts(HEAL) > 0 && healRange(h, creep) <= 3);
            const isolated = !safeMode && !strictW31TowerWindow
                ? hostiles.filter((c: any) => !supported(c) && canBreak(c))
                    .sort((a: any, b: any) => (threatOf(b) - threatOf(a)) || (a.hits - b.hits)
                        || String(a.id).localeCompare(String(b.id)))
                : [];
            const lastSticky = lastAttackCreepMap[room.name]
                && hostiles.find((h: any) => h.id === lastAttackCreepMap[room.name].id);
            let focus: any = undefined;
            let holdFire = false;
            if (safeMode) {
                // Safe Mode 期间敌人打不动我们，塔也不必烧电。
                holdFire = true;
            } else if (healer && !canBreak(healer)) {
                healer = undefined; // 打不穿的奶妈不是目标
            }
            if (!holdFire && isolated.length) {
                // 粘性目标本身就在落单名单里时保持集火（不逐 tick 重排）；
                // 只有它不再是落单目标（例如两只 healer 互相奶）才换。
                focus = lastSticky && isolated.includes(lastSticky) ? lastSticky : isolated[0];
            } else if (!holdFire && healer) {
                focus = healer;
            } else if (!holdFire && hostiles.length) {
                // 用户 2026-12-04：打 Invader 不许每 tick 换目标 —— 上一 tick 的
                // 目标还活着、仍打得到、且能破防（或全是 Invader）就集火到死。
                const sticky = !strictW31TowerWindow && lastAttackCreepMap[room.name]
                    && hostiles.find((h: any) => h.id === lastAttackCreepMap[room.name].id);
                if (sticky && towerDmgOn(sticky) > 0
                    && (canBreak(sticky) || hostiles.every((c: any) => c.owner && c.owner.username == "Invader"))) {
                    focus = sticky;
                } else {
                    // 没有可击穿的奶妈：先打「正在伤害我们」的那只，威胁相同先补刀残血。
                    focus = hostiles.filter(canBreak)
                        .sort((a: any, b: any) => (threatOf(b) - threatOf(a)) || (a.hits - b.hits)).head();
                }
                if (!focus) {
                    // 全目标打不穿：
                    // · NPC 治疗免费可预测 ⇒ 停火省电；
                    // · 玩家部队治疗切换不完美 ⇒ 每 10 tick 换目标试探。
                    const last = lastAttackCreepMap[room.name];
                    const lastTarget = last && hostiles.find((h: any) => h.id === last.id);
                    if (lastTarget && last.hits > lastTarget.hits) {
                        focus = lastTarget;
                    } else if (hostiles.every((c: any) => c.owner && c.owner.username == "Invader")) {
                        // 用户 2026-12-03：打 Invader 不要停火休息 —— 打不穿也持续集火。
                        focus = hostiles.filter((c: any) => towerDmgOn(c) > 0)
                            .sort((a: any, b: any) => effectiveHeal(a) - effectiveHeal(b)
                                || a.hits - b.hits || String(a.id).localeCompare(String(b.id))).head();
                    } else if (!hostiles.every(isNpc) && hostiles.length > 1
                        && !strictW31TowerWindow
                        && totalTowerEnergy >= TOWER_PROBE_ENERGY_FLOOR
                        && Game.time % TOWER_PROBE_INTERVAL === 0) {
                        const ordered = hostiles.slice().sort((a: any, b: any) =>
                            effectiveHeal(a) - effectiveHeal(b) || a.hits - b.hits);
                        focus = ordered[Math.floor(Game.time / TOWER_PROBE_INTERVAL) % ordered.length];
                    }
                    holdFire = !focus;
                }
            }

            // 特殊防守房用下面的实测窗口，不走通用的每 10 tick 轮换。
            const squadFocus = hostiles.length && global.CrossShardGarrison?.towerFocus?.(room);
            if (squadFocus && hostiles.includes(squadFocus)) {
                // A W31 garrison focus is a preference, not permission to
                // override Safe Mode or a target the towers cannot break.
                if (!strictW31TowerWindow || (!safeMode && (canBreak(squadFocus)
                    || (totalTowerEnergy >= 10 && global.CrossShardGarrison?.towerFocusIsBreakable?.(room, squadFocus))))) {
                    focus = squadFocus;
                    holdFire = false;
                }
            }

            let probeMode: string | undefined;
            let measuredShots = 0;
            if (strictW31TowerWindow) {
                if (safeMode || !hostiles.length) delete w31Volley[room.name];
                else if (!injured && !focus) {
                    const state = (w31Volley[room.name] ||= {});
                    const readyWith = (reserve: number): boolean => room.tower.filter((t: any) => towerReady(t)
                        && (t.store?.[RESOURCE_ENERGY] || 0) >= reserve).length >= 2;
                    const last = state.lastShot;
                    const observed = last?.tick === Game.time - 1
                        && hostiles.find((c: any) => c.id === last.id && c.hits < last.hits);
                    if (observed && readyWith(W31_FOLLOW_RESERVE)
                        && (!squadFocus || observed === squadFocus) && towerDmgOn(observed) > selfHealOf(observed)) {
                        focus = observed;
                        probeMode = "follow";
                    } else if (readyWith(W31_PROBE_RESERVE)
                        && (Game.time + room.hashCode()) % W31_PROBE_INTERVAL === 0) {
                        // Probe only if a TOUGH-adjusted volley beats the target's self-heal.
                        const possible = hostiles.filter((c: any) => !isNpc(c) && towerDmgOn(c) > selfHealOf(c)
                            && (!squadFocus || c === squadFocus))
                            .sort((a: any, b: any) => (towerDmgOn(b) - selfHealOf(b)) - (towerDmgOn(a) - selfHealOf(a))
                                || a.hits - b.hits || String(a.id).localeCompare(String(b.id)));
                        const cursor = possible.findIndex((c: any) => c.id === state.previousProbe);
                        if (possible.length) {
                            focus = possible[(cursor + 1) % possible.length];
                            probeMode = "probe";
                        }
                    }
                    // 用户 2026-12-03：被打时不要停火 —— 打不穿也持续消耗，
                    // 优先追上一 tick 确实掉血的目标，否则打治疗最弱/残血的。
                    if (!focus) {
                        const last = state.lastShot;
                        const observed = last && last.tick === Game.time - 1
                            && hostiles.find((c: any) => c.id === last.id && c.hits < last.hits);
                        if (observed) {
                            focus = observed;
                            probeMode = "follow";
                        } else {
                            const attritable = hostiles.filter((c: any) => !isNpc(c))
                                .sort((a: any, b: any) => effectiveHeal(a) - effectiveHeal(b)
                                    || a.hits - b.hits || String(a.id).localeCompare(String(b.id)));
                            if (attritable.length) {
                                focus = attritable[0];
                                probeMode = "attrite";
                            }
                        }
                    }
                }
            }

            room.tower.filter((e: any) => !e._used).forEach((tower: any) => {
                if (injured) {
                    tower.heal(injured);
                    pro.lastUpdateMap[room.name] = 1;
                    return;
                }

                if (hostiles.length) {
                    if (focus && towerReady(tower)) {
                        const ret = tower.attack(focus);
                        if (probeMode && ret === 0) measuredShots++;
                        lastAttackCreepMap[room.name] = focus;
                    } else if (holdFire) {
                        // 打不穿：留着电，等目标走进 ≤5 格、奶妈离开，或 garrison 合火。
                    }
                    return;
                }

                if (!maintenanceTick) return;
                if (!pro.needRepairsRoomMap[room.name]) pro.needRepairsRoomMap[room.name] = [];
                let id = pro.towerRepairMap[tower.id] = pro.towerRepairMap[tower.id] || pro.needRepairsRoomMap[room.name].shift();
                let target: any = Game.getObjectById(id as any);
                if (!target || target.hits / target.hitsMax > 0.9) {
                    id = pro.towerRepairMap[tower.id] = pro.needRepairsRoomMap[room.name].shift();
                    target = Game.getObjectById(id as any);
                }
                if (target) {
                    tower.repair(target);
                    // Peaceful repairs do not need to run every tick. Hostile
                    // rooms set the interval back to zero above.
                    pro.lastUpdateMap[room.name] = 3;
                }
            });
            if (probeMode && measuredShots > 0) {
                const state = (w31Volley[room.name] ||= {});
                state.lastShot = { tick: Game.time, id: focus!.id, hits: focus!.hits };
                if (probeMode === "probe") state.previousProbe = focus.id;
            }
        }
        pro.lastUpdateMap[room.name] -= 1;
    },

    /** 房间当前是否有 Invader 活体（有敌时塔优先补能）。 */
    invaderThreat(room: Room): boolean {
        if (!room) return false;
        if (global.CrossShardGarrison?.towerSupplyUrgent?.(room)) return true;
        const hostiles = room.getHostileCreeps ? room.getHostileCreeps() : room.find(FIND_HOSTILE_CREEPS);
        return (hostiles || []).some((c: any) => c && c.owner && c.owner.username == "Invader");
    },

    /** 给电量不足的塔生成补能任务（每塔一条 fillRes）。 */
    generatorFillEnergyTasks(roomName: any): any[] {
        const room = Game.rooms[roomName.name || roomName];
        return room.tower.filter((e: any) => e.store[RESOURCE_ENERGY] + ((room.used && room.used[e.id]) || 0) <= 600).map((e: any) => [
            UtilsTask.task(e, "fillRes", "registerTowerCarryInRoom", { resType: RESOURCE_ENERGY }),
        ]);
    },
};

global.StationTower = pro;

export { pro as stationTower };
