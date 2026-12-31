/**
 * 外矿策略（原 modules/strategy_outerHarvest.js，global.StrategyOuterHarvest）。
 *
 * 旗子规则：har_<出生/供给房间>（如 har_E53S21），旗子物理放在矿区（如 E54S21）；
 * flag.pos.roomName = 矿区，flag.getRoomName() = 供给房间（旗名第二段）。
 * 本模块只做外矿排产、闸门与拆核决策，实际派兵走 StationSources。
 */

/** 失去视野后，仍把该房按「有威胁」对待的时长（tick）。 */
const OUTER_HOSTILE_MEMORY_TICKS = 3000;
/** 最近威胁目击后「外矿民用补员让路」的窗口（用户 2026-12-04：E41S29）。 */
const OUTER_THREAT_STICKY_TICKS = 150;

/** 拥堵熔断：主房内原地不动多久算堵死（tick）。 */
const OUTER_CONGESTION_TICKS = 90;
/** 同时堵死多少只就触发暂停。 */
const OUTER_CONGESTION_PAUSE_CNT = 4;
/** 暂停派发的时长（tick），到期自动恢复。 */
const OUTER_CONGESTION_PAUSE_TICKS = 600;

/**
 * 拆 core 队伍的**提前部署量**：未部署的 core 无敌（attack 恒返回
 * ERR_INVALID_TARGET，几千 tick 伤害为 0），归零时才升级并变为可攻击；
 * 提前量要覆盖生成（30 部件 90 tick）+ 跨房行军（~300 tick）+ 余量。
 */
const CORE_BUSTER_DEPLOY_LEAD = 600;

const pro: any = {
    /**
     * 最近 OUTER_THREAT_STICKY_TICKS 内目击过威胁（不要求当前视野里还有）。
     * 只用于「民用补员让路」，不触发额外防守爬（2026-12-04 E41S29）。
     */
    outerThreatRecent(roomName: any): boolean {
        const mem = Memory.rooms && Memory.rooms[roomName];
        const at = mem && mem.lastHostileSeen;
        return Number.isFinite(at) && at > (mem.outerInvaderClearedAt ?? -Infinity)
            && Game.time - at < OUTER_THREAT_STICKY_TICKS;
    },

    /**
     * 该外矿房是否真的需要防守：有活体威胁、lair 或 invaderCore（不看旗名，
     * W35N55 无 lair/core，按入侵房处理会白等防守爬）。无视野时保守返回 true，
     * 且 OUTER_HOSTILE_MEMORY_TICKS 内沿用目击记忆（2026-09-30 W35N55 实测）。
     */
    roomNeedsDefense(room: any, flag: any): boolean {
        if (!room) {
            const name = flag.pos.roomName;
            const mem = Memory.rooms[name];
            if (flag.name.includes("invader") || mem?.outerLairCount || pro.invaderCoreBlocks(name)) return true;
            const hostileAt = mem?.lastHostileSeen || 0;
            const lastInvaders = mem?.outerInvaderSeen;
            // 旧快照可能已有「NPC 计数 0」却没有清除标记：只在晚于敌对情报时才认可。
            const clean = hostileAt <= (mem?.outerInvaderClearedAt || 0)
                || (lastInvaders?.n === 0 && !lastInvaders.otherHostiles && lastInvaders.t > hostileAt);
            if (clean) return false;
            // 无视野且最后目击的只是 Invader：用那次目击的剩余 TTL 推算安全时刻
            // （用户 2026-11-29），不套固定窗口；见过其它敌对爬则退回固定记忆。
            const invaderExpire = lastInvaders && !lastInvaders.otherHostiles
                && lastInvaders.t >= hostileAt && Number.isFinite(lastInvaders.expireAt)
                ? lastInvaders.expireAt : null;
            if (invaderExpire !== null) return Game.time < invaderExpire;
            return Game.time - hostileAt < OUTER_HOSTILE_MEMORY_TICKS;
        }
        const hostiles = room.getHostileCreeps?.() ?? room.find(FIND_HOSTILE_CREEPS);
        // 无攻击部件的过路爬和单独的奶妈不触发外矿防守。
        const threats = hostiles.filter((h: any) => !global.StationSources
            || typeof StationSources.outerHostileIsThreat != "function"
            || StationSources.outerHostileIsThreat(h));
        if (threats.length) {
            const mem = Memory.rooms[room.name] || (Memory.rooms[room.name] = {});
            mem.lastHostileSeen = Game.time;
            return true;
        }
        // 让 outerInvaderSeen.n 落成 0，失视野后也能按「已清」处理。
        if (hostiles.length && global.StationSources?.outerInvaderCount) StationSources.outerInvaderCount(room);
        const hostileStructures = room.getHostileStructures?.() ?? room.find(FIND_HOSTILE_STRUCTURES);
        return hostileStructures.some((e: any) =>
            e.structureType === STRUCTURE_KEEPER_LAIR || e.structureType === STRUCTURE_INVADER_CORE);
    },

    /**
     * 拆 invaderCore 的**专队规模**，只看 core.level，与具体房间无关。
     * lv1：单只 15A+15M（450 dmg/tick，222 tick 拆 10 万血，寿命内一趟完工）。
     * lv2+：2T+4H+29RA+15M 且必须 T3 强化 —— 无强化奶量 48 打不过塔伤 180。
     */
    coreBusterPlan(coreLevel: any): any {
        const lv = Math.max(0, coreLevel || 0);
        if (lv <= 1) return { attackCnt: 15, healCnt: 0, moveCnt: 15, perCreep: 1 };
        // 生存判据：TOUGH 先结算减伤（塔伤 600 → 180），HEAL T3 4 部件 192/tick 打不穿；
        // RANGED T3（XKHO2 ×4）29 部件 1160 dps，10 万血 core 87 tick，range 3 即可输出；
        // MOVE 15 靠 XZHO2 把疲劳生成 ÷4（35/4≈9 就够，留余量）。
        return {
            toughCnt: 2, healCnt: 4, rangedCnt: 29, moveCnt: 15, perCreep: 1,
            needsT3: true,
        };
    },

    /**
     * 一级 core 的近战拆核体型：ATTACK:MOVE = 1:1，最高各 15 对，
     * 并按出兵房能量上限收缩（一对 130 能量，用户 2026-12-02）。
     */
    coreBusterMeleeBody(capacity: any): any {
        const pairCost = (BODYPART_COST as any)[ATTACK] + (BODYPART_COST as any)[MOVE];
        const pairs = Math.max(1, Math.min(15, Math.floor((capacity || 0) / pairCost)));
        return ManagerCreeps.calcBodyPart({ [ATTACK]: pairs, [MOVE]: pairs });
    },

    /**
     * 目标矿区有 invaderCore 就派拆核队（无视野不盲派）。
     * 未部署且满血（ticksToDeploy > CORE_BUSTER_DEPLOY_LEAD）时等临近破防再派，
     * 已掉血的 core 不受此闸限制，接替兵随时能补。
     */
    spawnCoreBuster(targetRoomName: any, spawnRoom: any): void {
        const harRoom = Game.rooms[targetRoomName];
        if (!harRoom) return;   // 没视野就无从判断，也不该盲派
        const hostileStructures = harRoom.getHostileStructures?.() ?? harRoom.find(FIND_HOSTILE_STRUCTURES);
        const core: any = hostileStructures.find((e: any) => e.structureType === STRUCTURE_INVADER_CORE);
        if (!core) return;
        // 未部署的 core 打不动（见 CORE_BUSTER_DEPLOY_LEAD 注释），等它临近破防再派。
        if (core.ticksToDeploy !== undefined && core.ticksToDeploy > CORE_BUSTER_DEPLOY_LEAD
            && core.hits >= core.hitsMax) return;

        const busting = spawnRoom.creeps("coreBuster", false).filter((e: any) => {
            const t = e.headTask && e.headTask();
            return t && t.roomName === targetRoomName;
        });
        const plan = pro.coreBusterPlan(core.level);
        if (busting.length >= plan.perCreep) return;
        let body: any;
        let boostRes: any;
        if (plan.rangedCnt) {
            body = ManagerCreeps.calcBodyPart({
                [TOUGH]: plan.toughCnt,
                [HEAL]: plan.healCnt,
                [RANGED_ATTACK]: plan.rangedCnt,
                [MOVE]: plan.moveCnt,
            });
            boostRes = {
                // 键是动作名（"damage" 而非 "tough"）；索引 0/1/2 = T1/T2/T3。
                [BOOST_RES.damage[2]]: plan.toughCnt * 30,
                [BOOST_RES.heal[2]]: plan.healCnt * 30,
                [BOOST_RES.rangedAttack[2]]: plan.rangedCnt * 30,
            };
        } else {
            const capacity = spawnRoom.getEnergyCapacityAvailable
                ? spawnRoom.getEnergyCapacityAvailable() : spawnRoom.energyCapacityAvailable;
            body = pro.coreBusterMeleeBody(capacity);
        }
        const tasks: any[] = [UtilsTask.task(core, "coreBuster")];
        if (boostRes) {
            // 塔 (L2+) 对无强化的奶量是碾压：没有 T3 化合物就不派，等 lab。
            if (!global.StationLab || !StationLab.boostAble(spawnRoom, boostRes)) return;
            tasks.unshift(StationLab.generatorBoostResTask(boostRes).head());
        }
        // 拆核优先级高：只解前面经济孵化留下的 spawnFailure 标记，不动能量缓存。
        spawnRoom.spawnFailure = false;
        StationHive.trySpawn(spawnRoom, spawnRoom.name, body, "coreBuster", tasks);
    },

    /**
     * 拆 lv2 core 留下的 invader 塔：[A15,H10,M15] 450 dps 约 7 tick 倒
     * （塔伤 600 - 自奶 120 能站 ~8 tick）。塔主必须还控制该房才算威胁
     * （弃坑废墟开不了火，用户 2026-11-08）；付不起体型就别占位（2026-11-05 W26N58 实测）。
     */
    spawnTowerBuster(targetRoomName: any, spawnRoom: any): void {
        if (spawnRoom.spawnFailure) return;
        const harRoom = Game.rooms[targetRoomName];
        if (!harRoom) return;
        const hostileStructures = harRoom.getHostileStructures?.() ?? harRoom.find(FIND_HOSTILE_STRUCTURES);
        const tower: any = hostileStructures.find((e: any) => e.structureType === STRUCTURE_TOWER);
        if (!tower) return;
        // 房间 controller 无主（弃坑废墟）⇒ 塔开不了火 ⇒ 不拆、不再派
        if (!harRoom.controller || !harRoom.controller.owner
            || harRoom.controller.owner.username !== tower.owner.username) return;
        const busting = spawnRoom.creeps("towerBuster", false).filter((e: any) => {
            const t = e.headTask && e.headTask();
            return t && t.roomName === targetRoomName;
        });
        if (busting.length) return;
        const body = ManagerCreeps.calcBodyPart({ [ATTACK]: 15, [HEAL]: 10, [MOVE]: 15 });
        // StationHive.trySpawn 付不起会置 spawnFailure 且整 tick 粘滞，把后面的
        // upgrader 一起吞掉；付不起就别占位，塔留给有大 spawn 的房去拆。
        if (global.Utils && Utils.getBodyEnergyNeed
            && Utils.getBodyEnergyNeed(body) > spawnRoom.getEnergyCapacityAvailable()) return;
        const tasks = [UtilsTask.task(tower, "coreBuster")];
        StationHive.trySpawn(spawnRoom, spawnRoom.name, body, "towerBuster", tasks);
    },

    /**
     * 防守满员闸（10-03 定稿优先级：主房 → 防守满员 → 外矿按距离）。
     * 编制与在役数都复用 StationSources 的 quota / assignments；它只是派发闸，
     * 防守爬在此之前已无条件补员（0d55a80 漏定义的 ReferenceError 曾锁死整条外矿）。
     */
    outerDefendersFull(spawnRoom: any, flags: any, cachedNeed?: any): boolean {
        for (const flag of flags) {
            const roomName = flag.pos.roomName;
            // 该旗子由别的房间负责派发时不计在本房头上
            if (flag.memory.spawnRoom && flag.memory.spawnRoom !== spawnRoom.name) continue;
            const room = Game.rooms[roomName];
            if (!(cachedNeed ?? pro.roomNeedsDefense(room, flag))) continue; // 无威胁：直接放行
            const need = StationSources.outerDefenseQuota(room, roomName);
            if (StationSources.outerDefenseAssignments(roomName).length < need) return false;
        }
        return true;
    },

    /** 允许保持外矿的最高 Invader Core 等级；已完全长大且 level > 2 的 core 房触发临时暂停。 */
    HIGH_LEVEL_CORE_MAX_ALLOWED: 2,

    /** 清除房间过期的 invaderCore 记忆（有视野确认房内已无 core 时调用）。 */
    clearInvaderCoreMemory(roomName: any): void {
        const rm = roomName && Memory.rooms && Memory.rooms[roomName];
        if (rm && rm.invaderCore) delete rm.invaderCore;
        delete (Game as any)._matureCorePauseCache;
        delete (Game as any)._outerRouteAvoidCache;
    },

    /** 趁视野刷新 invaderCore 记忆（含 level / grown / 自然坍塌时刻）；core === null 表示有视野确认已无 core。 */
    noteInvaderCore(room: any, core?: any): void {
        if (!room || !room.name) return;
        const c = core === undefined
            ? (typeof room.find === "function" ? (room.find(FIND_STRUCTURES) || []).find((s: any) => s && s.structureType === STRUCTURE_INVADER_CORE) : null)
            : core;
        if (!c) { pro.clearInvaderCoreMemory(room.name); return; }
        const rm = Memory.rooms[room.name] || (Memory.rooms[room.name] = {});
        const prev = rm.invaderCore || {};
        const level = Number.isFinite(c.level) ? c.level : (prev.level || 0);
        const grown = !c.ticksToDeploy || c.ticksToDeploy <= 0;
        const eff = (globalThis as any).EFFECT_COLLAPSE_TIMER ?? 1002;
        const effObj = Array.isArray(c.effects) ? c.effects.find((e: any) => e && e.effect === eff && Number.isFinite(e.endTime)) : null;
        const ttd = Number(c.ticksToDecay);
        const decayAt = effObj ? effObj.endTime
            : (Number.isFinite(ttd) && ttd > 0 ? Game.time + ttd
                : (Number.isFinite(prev.decayAt) && prev.decayAt > Game.time ? prev.decayAt : undefined));
        rm.invaderCore = {
            lastSeen: Game.time,
            deployAt: Game.time + (c.ticksToDeploy || 0),
            level,
            ...(grown ? { grown: true } : {}),
            ...(Number.isFinite(decayAt) ? { decayAt } : {}),
        };
        delete (Game as any)._matureCorePauseCache;
        delete (Game as any)._outerRouteAvoidCache;
    },

    /** 当前处于“已完全长大且 level>2”暂停期的 core 房间列表（每 tick 缓存一次）。 */
    matureCorePauseRooms(): string[] {
        const g: any = Game as any;
        if (g._matureCorePauseCache && g._matureCorePauseCache.tick === Game.time) return g._matureCorePauseCache.rooms;
        const out: string[] = [];
        const allRm = Memory.rooms || {};
        for (const rn of Object.keys(allRm)) {
            const c = allRm[rn]?.invaderCore;
            if (!c || c.grown !== true || !(c.level > pro.HIGH_LEVEL_CORE_MAX_ALLOWED)) continue;
            const active = Number.isFinite(c.decayAt)
                ? Game.time < c.decayAt
                : (Number.isFinite(c.lastSeen) && Game.time - c.lastSeen <= pro.INVADER_CORE_GONE_CLEAR);
            if (active) out.push(rn);
        }
        g._matureCorePauseCache = { tick: Game.time, rooms: out };
        return out;
    },

    /** 外矿寻路/修路需要绕开的高等级 core 房（level>2 的活跃 core 房，含未部署完的核；每 tick 缓存一次）。 */
    outerRouteAvoidRooms(): string[] {
        const g: any = Game as any;
        if (g._outerRouteAvoidCache && g._outerRouteAvoidCache.tick === Game.time) return g._outerRouteAvoidCache.rooms;
        const out: string[] = [];
        const allRm = Memory.rooms || {};
        for (const rn of Object.keys(allRm)) {
            const c = allRm[rn]?.invaderCore;
            if (!c || !(c.level > pro.HIGH_LEVEL_CORE_MAX_ALLOWED)) continue;
            const active = Number.isFinite(c.decayAt)
                ? Game.time < c.decayAt
                : (Number.isFinite(c.lastSeen) && Game.time - c.lastSeen <= pro.INVADER_CORE_GONE_CLEAR);
            if (active) out.push(rn);
        }
        g._outerRouteAvoidCache = { tick: Game.time, rooms: out };
        return out;
    },

    /**
     * 某外矿是否因「已长大且 level>2 的 core 自然消失前暂停」而停派：
     * 矿房本身是这种 core 房，或矿站缓存路线（roadPathStr 房间前缀 / roadPath 点）经过任一这类 core 房。
     * 只暂停，不删 har_ 旗；core 自然消失后自动恢复。
     */
    invaderCoreMatureBlocks(targetRoomName: any): boolean {
        if (!targetRoomName) return false;
        const active = pro.matureCorePauseRooms();
        if (!active.length) return false;
        if (active.indexOf(targetRoomName) >= 0) return true;
        const stations = Memory.rooms && Memory.rooms[targetRoomName]?.stationSources;
        if (!stations) return false;
        for (const k of Object.keys(stations)) {
            const d = stations[k];
            if (!d) continue;
            if (typeof d.roadPathStr === "string") {
                const sep = d.roadPathStr.indexOf(";");
                if (sep <= 0) continue;
                const rlist = d.roadPathStr.slice(0, sep).split(",");
                for (const cr of active) if (rlist.indexOf(cr) >= 0) return true;
            } else if (Array.isArray(d.roadPath)) {
                for (const p of d.roadPath) {
                    if (p && p.roomName && active.indexOf(p.roomName) >= 0) return true;
                }
            }
        }
        return false;
    },

    /** 周期扫描所有有视野房间的 core（20 tick 一次），core 消失或坍塌到期自动解除暂停；清理旧版永久黑名单键。 */
    scanHighLevelCores(): void {
        if (Game.time - ((Game as any)._outerCoreScanTick || 0) < 20) return;
        (Game as any)._outerCoreScanTick = Game.time;
        if ((Memory as any).highLevelCoreRooms) delete (Memory as any).highLevelCoreRooms;
        for (const roomName of Object.keys(Game.rooms || {})) {
            const r: any = Game.rooms[roomName];
            if (!r) continue;
            const core = typeof r.find === "function"
                ? (r.find(FIND_STRUCTURES) || []).find((s: any) => s && s.structureType === STRUCTURE_INVADER_CORE) || null
                : null;
            pro.noteInvaderCore(r, core);
        }
    },

    /**
     * 目标矿区是否有 stopRemote* 旗（名字前缀匹配、不依赖视野；10-08 用于砍远矿省 CPU）。
     * Memory.stopOuterMines[room] 亦可停派；完全长大且 level>2 的 core 会暂停本房与途经本房路线的矿直到其消失。
     */
    hasStopRemoteFlag(targetRoomName: any): boolean {
        if (!targetRoomName) return false;
        if (Memory.stopOuterMines && Memory.stopOuterMines[targetRoomName]) return true;
        if (pro.invaderCoreMatureBlocks(targetRoomName)) return true;
        for (const name in Game.flags) {
            if (name.indexOf("stopRemote") !== 0) continue;
            const flag: any = Game.flags[name];
            if (flag && flag.pos && flag.pos.roomName === targetRoomName) return true;
        }
        return false;
    },

    /** 成熟前多久就停派：留够让在役 keeper（1500 tick 寿命）自然退役的余量。 */
    INVADER_CORE_MATURE_WARN: 5000,
    /** 核心多久没再被看到就认为已消失（观测者一轮约 100 tick，给足冗余）。 */
    INVADER_CORE_GONE_CLEAR: 3000,

    /**
     * 外矿是否因 Invader Core 被暂停（用户 2026-10-19）：只读
     * Memory.rooms[room].invaderCore 的 lastSeen / deployAt —— 停派后爬撤离就没视野，
     * 绝不能依赖调用时刻的可见性。
     */
    invaderCoreBlocks(roomName: any): boolean {
        const m = Memory.rooms[roomName] && Memory.rooms[roomName].invaderCore;
        if (!m || !m.lastSeen) return false;
        if (Game.time - m.lastSeen > pro.INVADER_CORE_GONE_CLEAR) return false;
        return (m.deployAt || 0) - Game.time <= pro.INVADER_CORE_MATURE_WARN;
    },

    /**
     * 给本房的 har 旗排产：先按 rank（缺 keeper=2、容器满=1）再按房距排序。
     * rank 由在役 keeper / carrier 的任务栈反推，退役车不计入；停用与 core 闸在此剔除。
     */
    orderOuterMines(room: any, flags: any): any[] {
        const rows: any[] = [];
        const assignments = new Map<string, any>();
        let indexed = false;
        const canSpawn = !room.spawn || room.spawn.some((s: any) => !s.spawning
            && !room.spawnedMap?.[s.id] && (!s.isActive || s.isActive()));
        const index = (): void => {
            for (const role of ["harvestEnergyKeeper", "outerHarvestEnergyCarrier"]) {
                for (const creep of room.creeps(role, false) || []) {
                    const task = creep.headTask?.();
                    if (!task?.roomName || creep.lastTask?.()?.taskName === "recycleCreep"
                        || (role === "outerHarvestEnergyCarrier" && StationSources.outerCarrierRetiring?.(creep))) continue;
                    let a = assignments.get(task.roomName);
                    if (!a) assignments.set(task.roomName, a = { keepers: new Set<any>(), carriers: new Set<any>() });
                    if (task.id) (role === "harvestEnergyKeeper" ? a.keepers : a.carriers).add(task.id);
                }
            }
            indexed = true;
        };
        for (const flag of flags) {
            const target = flag.pos.roomName;
            // 每房一次 pass 会看到所有旗：已知归属别的主房（且该主房可见）时先跳过。
            const assignedHome = flag.memory && flag.memory.spawnRoom;
            if (assignedHome && assignedHome !== room.name && Game.rooms[assignedHome]?.my) continue;
            if (pro.hasStopRemoteFlag(target) || pro.invaderCoreBlocks(target)) continue;
            let home: any = flag.memory.spawnRoom && Game.rooms[flag.memory.spawnRoom];
            if (!home?.my) {
                const named = Game.rooms[flag.getRoomName()];
                home = named?.my ? named : StationHive.getClosestSpawnRoom(target, 7, 3, 15);
                if (home) flag.memory.spawnRoom = home.name;
            }
            if (!home?.storage || home.name !== room.name) continue;
            if (!Game.rooms[target]) global.OuterInvaderDefense?.settleAbsent(target);
            const retreat = StationSources.outerRetreatCheck?.(target);
            const needsDefense = pro.roomNeedsDefense(Game.rooms[target], flag);
            const needsScout = global.OuterInvaderDefense?.needsScout(target, Game.rooms[target]);
            const sources = Memory.rooms[target]?.[StationSources.stationName];
            let rank = 0;
            if (canSpawn && !retreat && !needsDefense && !needsScout && !(Memory.outerPaused?.[target] > Game.time) && sources) {
                const mines = (Object.values(sources) as any[]).filter((d: any) => d?.id);
                if (mines.length) {
                    if (!indexed) index();
                    const assigned = assignments.get(target);
                    if (mines.some((d: any) => !assigned?.keepers.has(d.id))) rank = 2;
                    else if (mines.some((d: any) => {
                        if (!d.container || assigned.carriers.has(d.id)) return false;
                        const store: any = (Game.getObjectById?.(d.container) as any)?.store;
                        const capacity = store?.getCapacity?.(RESOURCE_ENERGY) || 2000;
                        return (store?.[RESOURCE_ENERGY] || 0) >= capacity;
                    })) rank = 1;
                }
            }
            rows.push({ flag, rank, retreat, needsDefense, needsScout,
                distance: Game.map.getRoomLinearDistance(room.name, target) });
        }
        return rows.sort((a: any, b: any) => b.rank - a.rank || a.distance - b.distance);
    },

    /**
     * 外矿优先级闸：本房必须先有足量 WORK 部件的 home keeper，且本地 carrier 的
     * 总 CARRY 部件够满配（允许几只小的合并顶一只，E47S29 实测不再卡死入口）。
     */
    homeCoreReady(room: any): boolean {
        if (!room || !room.my) return false;
        // 精简 VM/分阶段加载时可能没有核心模块：保持旧行为，不能因缺桩而中断。
        if (typeof StationSources == "undefined" || !StationSources
            || typeof StationSources.getHarvesterBodyConfig != "function"
            || typeof StationCarry == "undefined" || !StationCarry
            || typeof StationCarry.getCarrierBodyConfig != "function") return true;
        const capacity = room.getEnergyCapacityAvailable
            ? room.getEnergyCapacityAvailable() : (room.energyCapacityAvailable || 0);
        const keeperBody = StationSources.getHarvesterBodyConfig
            ? StationSources.getHarvesterBodyConfig(capacity, false, room.level,
                { lastPowerTime: 0, lastPowerLevel: 0 })
            : [];
        let needWork = (keeperBody || []).filter((part: any) => part === WORK).length;
        if (needWork <= 0) needWork = 1;
        const keeperReady = room.creeps("harvestEnergyKeeper", false).some((creep: any) => {
            const body = creep && creep.body || [];
            if (body.filter((part: any) => (part && part.type || part) === WORK).length < needWork) return false;
            const task = creep.headTask && creep.headTask();
            return task ? task.roomName === room.name : creep.room && creep.room.name === room.name;
        });
        if (!keeperReady) return false;
        // 不要求「单只达到满配」：按总 CARRY 部件数判定，允许几只小的合并顶一只
        // （E47S29 实测：3 只 28C home carrier 运力已足，却把外矿卡死在入口）。
        const carrierNeed = (StationCarry.getCarrierBodyConfig(room) || [])
            .filter((part: any) => (part && part.type || part) === CARRY).length;
        const carrierCarry = room.creeps("carrier", false).reduce((sum: number, creep: any) =>
            sum + (creep.body || []).filter((part: any) =>
                (part && part.type || part) === CARRY && (part.hits === undefined || part.hits > 0)).length, 0);
        return carrierNeed > 0 && carrierCarry >= carrierNeed;
    },

    /**
     * 外矿主流程：拆核 → 防守 pre-pass → 占矿 → 逐矿补员（含拥堵熔断）。
     * 只留「同 tick 不跑两遍」守卫，节流交给调用方（2026-11-05 拆掉 %6：与
     * economyInterval 互质导致只剩 1/3 pass 要得到 spawn，优先级形同失效）。
     */
    exec(room: any): void {
        pro.scanHighLevelCores();
        // 外矿优先级低于本房核心：没有正常 keeper/carrier 时暂停一切外矿派发。
        if (!pro.homeCoreReady(room)) return;
        const harFlags = ManagerFlags.getFlagsByPrefix("har");
        if (!harFlags.length) return;
        if (room._outerPassTick === Game.time) return;
        room._outerPassTick = Game.time;
        const rows = pro.orderOuterMines(room, harFlags);
        // 拆核专队不受经济闸门影响（用户 2026-12-02）。invaderCoreBlocks 会把整行矿
        // 从 rows 剔掉，所以必须在 rows 判空之前派发：只剩 core 矿时 rows 为空。
        for (const flag of harFlags) {
            const targetRoomName = flag.pos.roomName;
            const assignedHome = flag.memory && flag.memory.spawnRoom;
            if (assignedHome && assignedHome !== room.name && Game.rooms[assignedHome]?.my) continue;
            if (pro.hasStopRemoteFlag(targetRoomName)) continue;
            if (!flag.memory.spawnRoom) {
                const home = StationHive.getClosestSpawnRoom(targetRoomName, 7, 3, 15);
                if (home) flag.memory.spawnRoom = home.name;
            }
            if (flag.memory.spawnRoom !== room.name) continue;
            pro.spawnCoreBuster(targetRoomName, room);
        }
        if (!rows.length) return;
        // 外矿 defenser 是本房外矿相关爬里的最高优先（用户 2026-11-29），
        // 先把受威胁 / 撤退中的矿的防守爬各要一遍，再轮到 reserver 与采运。
        for (const row of rows) {
            if (!row.needsDefense && !row.retreat && !row.needsScout) continue;
            const targetRoomName = row.flag.pos.roomName;
            if (!Memory.rooms[targetRoomName] && !row.needsScout) continue;
            if (Memory.outerPaused && Memory.outerPaused[targetRoomName] > Game.time) continue;
            // defense 必须有一次尝试机会：只解 spawnFailure 标记，不动能量缓存。
            room.spawnFailure = false;
            StationSources.trySpawnOuterDefenser(targetRoomName, room,
                row.needsDefense || !!row.retreat);
        }
        // 占矿（用户 2026-12-03）：Memory.contestRooms[room] 显式开启的矿房，
        // 不论对方是否武装都先派小 ATTACK 驻守（armed 时同时保留上面的常规防御）。
        for (const row of rows) {
            const targetRoomName = row.flag.pos.roomName;
            if (!Memory.contestRooms || !Memory.contestRooms[targetRoomName]) continue;
            if (Memory.outerPaused && Memory.outerPaused[targetRoomName] > Game.time) continue;
            StationSources.trySpawnOuterOccupier(targetRoomName, room);
        }
        const carrierRows: any[] = [];
        const atHome = room.find(FIND_MY_CREEPS);
        for (const { flag, rank, retreat: outerRetreat, needsDefense: isInvader, needsScout } of rows) {
            if (needsScout) continue; // 无战斗情报时先侦察，别把经济爬送进怪堆。
            const targetRoomName = flag.pos.roomName;
            const spawnRoom = room;
            if (outerRetreat) continue; // 主动 raid 驻守不算拥堵故障
            // 拥堵熔断（用户 10-02）：该矿的爬在主房里原地不动超 OUTER_CONGESTION_TICKS
            // 即处决并暂停该矿派发；实测 11~15 只挤在 storage 周边时，防守接替兵和
            // 矿物链全部生不出来。暂停到期自动恢复，已在矿区干活的爬不受影响。
            let stuckCnt = 0;
            atHome.forEach((c: any) => {
                if (c.spawning) return; // 孵化中的爬 pos 不动是正常的（50 部件要 150 tick）
                const t = c.headTask && c.headTask();
                if (!t || t.roomName !== targetRoomName) return;
                const raidWait = c.memory.outerRaidWaitRoom;
                if (raidWait) {
                    if (StationSources.outerRetreatState?.(raidWait)?.npc) { delete c.memory.outerStuck; return; }
                    delete c.memory.outerRaidWaitRoom;
                    delete c.memory.outerStuck;
                    delete c.memory.outerRetreatPark;
                }
                const m = c.memory.outerStuck;
                if (m && m.room === c.pos.roomName && m.x === c.pos.x && m.y === c.pos.y
                    && Game.time - m.t >= OUTER_CONGESTION_TICKS) {
                    // 主房内拥堵不处决外矿车：满载车处决会丢整趟能量并立刻触发补员，
                    // 补员再灌进同一个堵点，形成「越处决越堵」正反馈。只有矿房/途经房
                    // 的卡死才熔断；主房拥堵靠多卸货口 + 允许对穿疏解。
                    if (c.memory?.roomName === c.pos.roomName) {
                        delete c.memory.outerStuck;
                    } else {
                        stuckCnt++;
                        c.suicide();
                    }
                } else if (!m || m.room !== c.pos.roomName || m.x !== c.pos.x || m.y !== c.pos.y) {
                    // 记上房间名：只有 x/y 时跨房同坐标会被误判成「没动过」。
                    c.memory.outerStuck = { room: c.pos.roomName, x: c.pos.x, y: c.pos.y, t: Game.time };
                }
            });
            if (Memory.outerPaused && Memory.outerPaused[targetRoomName] > Game.time) continue;
            if (stuckCnt >= OUTER_CONGESTION_PAUSE_CNT) {
                // 必须先建好 map 再写：裸下标赋值在首次熔断时抛 TypeError，
                // 被 catchError 吞掉后 exec 已中断（2026-10-04 W33N55 实测整条链死几千 tick）。
                if (!Memory.outerPaused) Memory.outerPaused = {};
                Memory.outerPaused[targetRoomName] = Game.time + OUTER_CONGESTION_PAUSE_TICKS;
                continue;
            }
            // raid 锁存期间暂停所有民用补员；确认的防守胜果或观测时限会自动解锁。
            if (Memory.rooms[targetRoomName]) {
                // 防守与拆核都已在循环前统一派发，这里只处理 lv2 core 留下的 invader 塔。
                if (!outerRetreat) pro.spawnTowerBuster(targetRoomName, spawnRoom);
            }
            // scout 只负责首次建立 source Memory：已有坐标后 keeper 可以自己走进去，
            // 为重新拿视野多派 scout 会把外矿恢复再延后一个往返。
            if (!Memory.rooms[targetRoomName]
                || !Memory.rooms[targetRoomName][StationSources.stationName]) {
                const scouter = spawnRoom.creeps("scouter", false).filter((e: any) => {
                    const task = e.headTask();
                    return task && task.roomName === targetRoomName;
                }).head();
                if (!scouter) {
                    const tasks = [UtilsTask.taskOutView(flag.id, targetRoomName, undefined, undefined, "scouterToRoom")];
                    StationHive.trySpawn(spawnRoom, spawnRoom.name, [MOVE], "scouter", tasks);
                }
            }
            else {
                // 防守只约束当前矿，不阻塞同主房下独立的安全矿。
                if (!pro.outerDefendersFull(spawnRoom, [flag],
                    isInvader || pro.outerThreatRecent(targetRoomName))) continue;
                const harRoom = Game.rooms[targetRoomName];
                if ((Game.time + spawnRoom.hashCode()) % 30 === 0 && harRoom) {
                    StationSources.update(harRoom);
                }
                // 占矿期暂停该矿经济补员：清场且控制器归我方后 outerOccupied 过期，自动恢复。
                if (StationSources.outerContested && StationSources.outerContested(targetRoomName)) continue;
                // 普通外矿不依赖当前视野：任务中已有 source 坐标，keeper 会自行进入目标房。
                // reserve 仍只在看得见 controller 时决策。
                if (!isInvader) {
                    StationSources.trySpawnOuterHarKeeper(targetRoomName, spawnRoom, false);
                }
                else if (harRoom && !harRoom.controller) {
                    // 无 controller 的房间（Source Keeper 房 / 无主中立房，如 W35N55）：
                    // 只看「无 controller」而不是旗名，否则中立房永远走不进这个分支。
                    // 只有真有威胁时才要求「先有防守爬，再派矿工」。
                    if (isInvader) {
                        const defenser = spawnRoom.creeps("outerHarvestDefenser", false).filter((e: any) => {
                            const task = e.headTask();
                            return task && task.roomName === harRoom.name;
                        }).head();
                        if (!defenser) continue;
                    }
                    StationSources.trySpawnOuterHarKeeper(targetRoomName, spawnRoom, true);
                }
                // 盲区闸：没视野但记忆里刚见过敌人的房（防守爬正在路上）先停采运，
                // 免得新爬一只只走进怪堆。矿物只采市场价高的矿（H/X/L）。
                if (harRoom
                    || !isInvader
                    || spawnRoom.creeps("outerHarvestDefenser", false).some((e: any) => {
                        const t = e.headTask();
                        return t && t.roomName === targetRoomName;
                    })) {
                    // 外矿矿物链：停用（SK 房/一键暂停）时即使 spawn 忙也要清掉遗留容器工地，
                    // 不能只靠 trySpawnOuterMineralKeeper 的补员回调（spawn 长期满载会拖住清理）。
                    const mineralMem = harRoom && global.StationMineral
                        && Memory.rooms[targetRoomName]?.[StationMineral.stationName];
                    if (harRoom && mineralMem) {
                        StationHive.deferSpawn("mineral", () => {
                            if (StationSources.outerMineralOff?.(targetRoomName)) {
                                const minObj = mineralMem.id && Game.getObjectById(mineralMem.id);
                                if (minObj) StationSources.removeOuterMineralContainerSites?.(harRoom, minObj, mineralMem);
                                return;
                            }
                            if (StationHive.spawnAble(spawnRoom)) {
                                StationSources.trySpawnOuterMineralKeeper(targetRoomName, spawnRoom);
                            }
                        });
                    }
                    carrierRows.push({ rank, targetRoomName });
                }
            }
        }
        // 安全矿工的请求都跑完了：先复用现有车，再按 rank 保序补 carrier。
        StationSources.rebalanceOuterCarriers?.(room, carrierRows.map((row: any) => row.targetRoomName));
        let reserved = false;
        for (const { rank, targetRoomName } of carrierRows) {
            if (!rank && !reserved) {
                StationSources.trySpawnReservers?.(room);
                reserved = true;
            }
            StationSources.trySpawnOuterHarCarrier(targetRoomName, room);
        }
        if (!reserved) StationSources.trySpawnReservers?.(room);
    },

    /**
     * 这个外矿房的矿物值不值得采：取真实市场最低卖价（StrategyMarketPrice 的
     * getResTypeHistory 缓存失真，H 记 1.1 而实际 200+），门槛
     * Memory.marketSettings.minRemoteMineralPrice 默认 120，选中 X/H/L，排除 O/K/Z/U。
     */
    shouldHarvestRemoteMineral(roomName: any): boolean {
        // SK 巢穴房不采外矿矿物（外层 deferSpawn 与 outerMineralOff 共用本闸）。
        if (global.StationSources?.isKeeperRoom?.(Game.rooms?.[roomName], roomName)) return false;
        const roomMemory = Memory.rooms[roomName];
        const data = roomMemory && roomMemory[StationMineral.stationName];
        if (!data || !data.resType) return false;
        const resType = data.resType;
        const threshold = Number(Memory.marketSettings && Memory.marketSettings.minRemoteMineralPrice || 120);
        const sellList = StrategyMarket.getAllOrdersCacheList(resType, ORDER_SELL).filter((e: any) => e.amount > 0);
        let floor = sellList.length
            ? sellList.reduce((min: number, o: any) => Math.min(min, o.price), Infinity)
            : 0;
        if (!(floor > 0)) floor = StrategyMarketPrice.getResTypeHistory(resType);   // 没有挂单时退回历史价
        return floor >= threshold;
    },
};

global.StrategyOuterHarvest = pro;

export { pro as outerHarvest };
