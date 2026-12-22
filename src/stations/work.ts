/**
 * 建造/杂务站（原 modules/station_work.js，global.StationWork）。
 *
 * 提供 worker 体型配置、工地优先级与建造任务生成。worker 的实际调度在
 * strategy_lowLevel/strategy_highLevel 里。
 */

/** 与 JS station_work 一致保留的历史空任务桩：buildConst 任务以 regFun 名调用。 */
(Creep.prototype as any).registerStationBuild = function (this: any): void {
    // 原版函数体也已注释为空实现，保留原型方法避免任务 regFun 找不到入口。
};

const pro = {
    /** 低配 worker 体型：按 [WORK,CARRY,MOVE,MOVE] 堆叠；双缺且 caseEnergyLess 时按当前可用能量算。 */
    getLowLevelWorkerBodyConfig(room: Room, caseEnergyLess = true): BodyPartConstant[] {
        let totalEnergy = room.getEnergyCapacityAvailable();
        const depleted = !room.creeps("worker", false).length && !room.creeps("carrier", false).length;
        if (depleted && caseEnergyLess) totalEnergy = room.getEnergyAvailable();
        const body: BodyPartConstant[] = [WORK, CARRY, MOVE, MOVE];
        const bodyEnergy = Utils.getBodyEnergyNeed(body);
        let out: BodyPartConstant[] = [];
        let cnt = 0;
        for (let i = 1; i * bodyEnergy <= totalEnergy; i++) {
            out = out.concat(body);
            cnt += 1;
            if (cnt >= 12) break;
        }
        return out;
    },

    /**
     * 正常补员固定按房间容量取满配；bodyBudget 只在 worker+carrier 双缺的
     * 救急分支生效。调用方用本 tick 预算判断「付不起就等」，不再缩小体型。
     */
    getMiddleLevelWorkerBodyConfig(room: Room, bodyBudget?: number): any[] {
        const depleted = room.creeps("worker", false).length + room.creeps("carrier", false).length === 0;
        let totalEnergy = depleted ? room.getEnergyAvailable() : room.getEnergyCapacityAvailable();
        // 只有 worker+carrier 全没了才允许按预算缩成救急体型；正常运行一律满配。
        if (depleted && bodyBudget !== undefined) totalEnergy = Math.max(200, Math.min(totalEnergy, bodyBudget));
        const body: BodyPartConstant[] = [WORK, CARRY, MOVE];
        const bodyEnergy = Utils.getBodyEnergyNeed(body);
        let num = 0;
        for (let i = 1; i * bodyEnergy <= totalEnergy; i++) {
            if (num >= 17) break;
            num += 1;
        }
        return ManagerCreeps.calcBodyPart({ [WORK]: num < 17 ? num : num - 1, [CARRY]: num, [MOVE]: num });
    },

    /** 高配 worker（30W/10C/10M）；能量不足或双缺救急时退回中配。 */
    getHighLevelWorkerBodyConfig(room: Room, bodyBudget?: number): any[] {
        const depleted = room.creeps("worker", false).length + room.creeps("carrier", false).length === 0;
        const totalEnergy = depleted ? room.getEnergyAvailable() : room.getEnergyCapacityAvailable();
        const body = ManagerCreeps.calcBodyPart({ [WORK]: 30, [CARRY]: 10, [MOVE]: 10 });
        if (depleted || Utils.getBodyEnergyNeed(body) > totalEnergy) {
            return pro.getMiddleLevelWorkerBodyConfig(room, depleted ? bodyBudget : undefined);
        }
        return body;
    },

    stationName: "stationWork",

    // Build towers before the hive; preserve ordinary non-recovery ordering.
    deferredSite(room: any, site: any): boolean {
        return ["powerSpawn", "nuker", "lab"].includes(site?.structureType)
            && global.StationDefense?.conserving?.(room);
    },

    /**
     * 工地建造优先级（用户 2026-11-30 / 2026-12-04）：
     *   tower(-1) — 先塔；
     *   spawn(0) — 产线命脉，最优先；
     *   其它（terminal/container/rampart/...）(1)；
     *   road(2)；
     *   extension(3)；
     *   lab(4)。
     * 原来 extension 与 terminal 并列最前，导致大批 ex 工地时 spawn 工地干等。
     */
    buildSitePriority(site: any): number {
        if (!site) return 9;
        if (site.structureType === "tower") return -1;
        if (site.structureType === "spawn") return 0;
        if (site.structureType === "lab") return 4;
        if (site.structureType === "extension") return 3;
        if (site.structureType === "road") return 2;
        return 1;
    },

    /** 在途核弹 5x5 爆炸区（Chebyshev<=2）：未完工建筑会被摧毁。 */
    nukesInRoom(room: any): any[] {
        if (!room || typeof room.find != "function" || typeof FIND_NUKES == "undefined") return [];
        if (room._stationWorkNukeTick !== Game.time) {
            room._stationWorkNukeTick = Game.time;
            const nukes = room.find(FIND_NUKES);
            room._stationWorkNukes = Array.isArray(nukes) ? nukes : [];
        }
        return room._stationWorkNukes || [];
    },
    inNukeBlast(room: any, pos: any): boolean {
        if (!pos) return false;
        return pro.nukesInRoom(room).some((nuke: any) => nuke && nuke.pos
            && Math.max(Math.abs(nuke.pos.x - pos.x), Math.abs(nuke.pos.y - pos.y)) <= 2);
    },
    // Defense creates these sites to absorb the blast. Only cover over
    // an existing strategic building is useful before impact.
    nukeCoverSite(room: any, site: any): boolean {
        if (site?.structureType !== "rampart" || site.my === false || room.memory?.deferNukeRebuild
            || !pro.inNukeBlast(room, site.pos)) return false;
        return !!site.pos.lookFor?.(LOOK_STRUCTURES).some((s: any) => s.my
            && ["storage", "terminal", "spawn", "factory", "powerSpawn", "lab", "nuker", "tower"].includes(s.structureType));
    },
    // A mature colony can lose all its buildings without losing RCL. Share one
    // order across local workers, the alerted core and cross-shard builders.
    recoverySite(room: any, inside?: any): any {
        if (room?.my && room.memory?.observerFirst && room.spawn?.length && room.tower?.length) {
            const sites = room.constructionSite || [];
            for (const type of ["observer", "extension"]) {
                const site = sites.find((s: any) => s.my !== false && s.structureType === type
                    && (!inside || inside(s.pos)) && !pro.inNukeBlast(room, s.pos));
                if (site) return site;
            }
        }
        if (!room?.my || !(room.level >= 6) || (room.spawn?.length && room.storage && room.terminal)) return undefined;
        const sites = room.constructionSite || [];
        if (!sites.length) return undefined;
        const key = inside ? "_recoveryInside" : "_recoveryAny";
        if ((Object as any).hasOwn(room, key)) return room[key];
        const hasSpawn = room.spawn?.length > 0;
        const safeRecovery = room.memory?.safeRecovery === true && hasSpawn;
        // Restore production capacity before the terminal. After the
        // first spawn, finish cheap extensions before a second spawn.
        let priority = !hasSpawn ? ["tower", "spawn", "extension", "terminal", "storage"] : ["tower", "extension", "spawn", "terminal", "storage"];
        if (safeRecovery) {
            // 用户 2026-12-17：核弹落地前不修爆区里的核心（deferNukeRebuild 已经
            // 拦住新工地），先修好 road/container/link/extractor 等外围与基础设施；
            // 核弹落地后立刻 terminal → storage，再补其余。
            priority = pro.nukesInRoom(room).length > 0
                ? ["tower", "rampart", "container", "link", "extractor", "road", "lab", "extension", "spawn", "terminal", "storage"]
                : ["terminal", "storage", "tower", "rampart", "extension", "spawn", "container", "link", "extractor", "road", "lab", "factory", "observer", "powerSpawn", "nuker"];
        }
        let best: any;
        let rank = Infinity;
        let fraction = -1;
        for (const site of sites) {
            if (site.my === false || (inside && !inside(site.pos)) || pro.inNukeBlast(room, site.pos)) continue;
            const i = priority.indexOf(site.structureType);
            if (i < 0) continue;
            const built = (site.progress || 0) / (site.progressTotal || 1);
            if (i < rank || (i === rank && built > fraction)) {
                best = site;
                rank = i;
                fraction = built;
            }
        }
        // Room is recreated every tick. Do not pin a destroyed site in Memory.
        return room[key] = best || null;
    },
    recoveryRepair(creep: any): boolean {
        const room = creep.room;
        const activeObj = creep.lastTaskObj?.();
        if (pro.nukeCoverSite(room, activeObj)) return false;
        if (room.memory?.observerFirst && pro.recoverySite(room)
            && !room._siege && !room.rampart?.some((w: any) => w.hits < 5000)
            && pro.nukesInRoom(room).every((n: any) => n.timeToLand > 1500)) return false;
        // 正在修建关键建筑（link/spawn/tower/storage/terminal）时，不打断切换去修墙
        if (activeObj && activeObj.progressTotal !== undefined
            && ["link", "spawn", "tower", "storage", "terminal"].includes(activeObj.structureType)) return false;
        const multiRepair = (global.StationDefense?.workerTarget?.(room) || 0) >= 3;
        if (!room.my || !room.memory?.safeRecovery || (!multiRepair && room._recoveryRepairer)
            || !creep.store.energy || (!room.controller.safeMode && room.getHostileCreeps().length)) return false;
        const core = [...(room.spawn || []), ...(room.tower || [])];
        let target = core.find((s: any) => s.hits < s.hitsMax && !pro.inNukeBlast(room, s.pos));
        // A loaded worker can still be running yesterday's buildConst.
        // Use the same blast and decay ranking as repairWall before spending
        // this load on optional infrastructure. Keep the build task underneath.
        if (!target && room.storage && room.terminal && !room.memory.deferNukeRebuild
            && pro.nukesInRoom(room).length && global.StationDefense?.specialConfig?.(room)?.perimeterTiles
            && StationDefense.nukeRepairActive?.(room)) {
            const cover = StationDefense.firstWallNeedingRepair?.(room);
            if (cover && (cover.hits < 5000 || pro.inNukeBlast(room, cover.pos))) {
                // Keep one loaded builder on an outside rampart site while
                // the other workers repair blast covers. Never interrupt a
                // decay rescue or the last 1500 ticks before impact.
                if (multiRepair && cover.hits >= 5000 && !room._outsideShieldBuilder
                    && activeObj?.structureType === "rampart" && activeObj.progressTotal > 0
                    && !pro.inNukeBlast(room, activeObj.pos)
                    && pro.nukesInRoom(room).every((n: any) => n.timeToLand > 1500)
                    && room.creeps("worker").some((c: any) => c !== creep && !c.spawning && c.store.energy > 0)) {
                    room._outsideShieldBuilder = creep.name;
                    return false;
                }
                room._recoveryRepairer = creep.name;
                if (creep.repair(cover) === ERR_NOT_IN_RANGE) creep.moveTo(cover, { range: 3 });
                return true;
            }
        }
        let keptThin = false;
        if (!target) {
            // 用户 2026-12-17 / 2026-12-21：重建期修墙保持目标粘性、一人一面不反复换目标。
            const defense = global.StationDefense;
            const need = (s: any): number => defense && typeof defense.repairTargetForWall === "function"
                ? defense.repairTargetForWall(room, s) : 20000;
            const special = defense?.specialConfig?.(room);
            const outer = (s: any): boolean => !!special?.perimeterTiles?.has(s.pos.x + "," + s.pos.y);
            const rank = (s: any): number => (s.hits < 20000 ? 0 : outer(s) ? 1 : 2);
            const candidates = (room.rampart || [])
                .filter((s: any) => s.hits < need(s) && !pro.inNukeBlast(room, s.pos))
                .sort((a: any, b: any) => rank(a) - rank(b) || a.hits - b.hits);
            const claims = room._recoveryWallClaims ||= new Set();
            const kept = creep.memory?.recoveryWallTarget
                && candidates.find((s: any) => s.id === creep.memory.recoveryWallTarget);
            // 粘性阈值放宽到 50k：刚修过 20k 就切走会导致 worker 在修墙与建工地间反复横跳
            let chosen: any;
            if (kept && kept.hits < Math.min(need(kept), 50000)) {
                chosen = kept;
                keptThin = true;
            } else {
                const unclaimed = candidates.filter((s: any) => !claims.has(s.id));
                const pool = unclaimed.length ? unclaimed : candidates;
                chosen = pool[0];
                if (kept && chosen && rank(kept) === rank(chosen) && kept.hits <= chosen.hits + 250000) chosen = kept;
            }
            if (chosen) {
                claims.add(chosen.id);
                if (creep.memory) creep.memory.recoveryWallTarget = chosen.id;
            } else if (creep.memory) {
                delete creep.memory.recoveryWallTarget;
            }
            target = chosen;
        }
        let building = false;
        if (!target || (!core.includes(target) && !keptThin && target.hits >= 20000)) {
            // Repair damaged buildings/core first; while safe construction sites
            // remain, keep loaded workers building them before outer ramparts.
            // Before storage exists, keep one builder on the core and let a
            // spare worker fix damaged haul roads; afterwards all loaded workers
            // finish sites first, then walls.
            if (room.creeps) {
                const builders = room.creeps("worker").filter((c: any) => c.store.energy > 0
                    && c.lastTask?.()?.taskName === "buildConst" && c.pos.roomName === room.name);
                const hasSites = !!pro.recoverySite(room)
                    || (room.constructionSite || []).some((s: any) => s.my !== false && !pro.inNukeBlast(room, s.pos));
                if (hasSites) {
                    const preStorageRepair = room.level >= 6 && room.spawn?.length && !(room.storage && room.terminal);
                    if (!preStorageRepair || !builders.length || builders[0] === creep) return false;
                }
            }
            if (room.level >= 6 && room.spawn?.length && !(room.storage && room.terminal)) {
                let road: any;
                let ratio = 0.75;
                for (const s of room.find(FIND_STRUCTURES)) {
                    if (s.structureType !== "road" || s.hits >= ratio * s.hitsMax || pro.inNukeBlast(room, s.pos)) continue;
                    road = s;
                    ratio = s.hits / s.hitsMax;
                }
                const site = ratio > 0.5 && (room.constructionSite || []).find((s: any) => s.my !== false
                    && s.structureType === "road" && !pro.inNukeBlast(room, s.pos));
                target = site || road || target;
                building = !!site;
            }
        }
        if (!target) return false;
        room._recoveryRepairer = creep.name;
        const result = building ? creep.build(target) : creep.repair(target);
        if (result === ERR_NOT_IN_RANGE) creep.moveTo(target, { range: 3 });
        return true;
    },

    /** 生成建造任务：目标房 = 编制房（memory.roomName），没工地时退回当前房。 */
    generatorBuildTask(creep: any): any {
        // **目标房 = 编制房（memory.roomName），不是当前所在房**（2026-11-26 E58S26）。
        // 调用方判的是 creep.mainRoom() 有没有工地，旧实现却在 creep.room 里找：
        // 走位途中的 worker 本房没有工地 ⇒ 返回 [] ⇒ addTask([]) 是空操作 ⇒
        // 它顶着满载能量原地站到死（实测站了 800+ tick、0 任务、350 能量）。
        const home = creep.mainRoom ? creep.mainRoom() : null;
        const room = (home && home.constructionSite && home.constructionSite.length) ? home : creep.room;
        if (!room) return [];
        if (room.my && pro.nukesInRoom(room).length) {
            const cover = room.find(FIND_CONSTRUCTION_SITES).find((s: any) => pro.nukeCoverSite(room, s));
            if (cover) return UtilsTask.task(cover, "buildConst", "registerStationBuild");
        }
        const recovery = pro.recoverySite(room);
        if (recovery) return UtilsTask.task(recovery, "buildConst", "registerStationBuild");
        if ((room.level as number) >= 4) {
            // 先按结构类型优先级，再按距离；跨房走位时距离无意义，同优先级按清单顺序。
            const sites = room.find(FIND_CONSTRUCTION_SITES).filter((s: any) => !pro.deferredSite(room, s) && !pro.inNukeBlast(room, s.pos));
            if (!sites.length) return [];
            const inRoom = creep.pos.roomName === room.name;
            const target = sites
                .map((s: any) => [s, pro.buildSitePriority(s), inRoom ? creep.pos.getRangeTo(s) : 0])
                .sort((a: any[], b: any[]) => a[1] - b[1] || a[2] - b[2])[0][0];
            return UtilsTask.task(target, "buildConst", "registerStationBuild");
        }
        // 低 RCL：先塔，再容器与 Spawn。
        // 10 个工地/房的预算常被道路占满，源容器排在后面永远轮不到。
        const sites = room.find(FIND_CONSTRUCTION_SITES).filter((s: any) => !pro.inNukeBlast(room, s.pos));
        if (!sites.length) return [];
        const priority = (s: any): number => s.structureType === STRUCTURE_TOWER ? -1
            : (s.structureType === STRUCTURE_CONTAINER || s.structureType === STRUCTURE_SPAWN) ? 0
                : s.structureType === STRUCTURE_EXTENSION ? 2
                    : 3;
        const target = sites
            .map((s: any) => [s, priority(s), creep.pos.getRangeTo(s)])
            .sort((a: any[], b: any[]) => a[1] - b[1] || a[2] - b[2])[0][0];
        return UtilsTask.task(target, "buildConst", "registerStationBuild");
    },

    /** 房间是否有工地。 */
    constructionNeedBuild(room: Room): boolean {
        return room.constructionSite?.some(s => !pro.deferredSite(room, s)
            && (!pro.inNukeBlast(room, s.pos) || pro.nukeCoverSite(room, s)));
    },

    exec(room: Room): void {
        void room.memory[pro.stationName];
    },

    update(room: Room): void {
        room.memory[pro.stationName] = {};
    },
};

global.StationWork = pro;

export { pro as stationWork };
