/**
 * 建造/杂务站（原 modules/station_work.js，global.StationWork）。
 *
 * 提供 worker 体型配置、工地优先级与建造任务生成。worker 的实际调度在
 * strategy_lowLevel/strategy_highLevel 里。
 */

const pro = {
    /** 房间还没有 800 能量时：按当前可用能量堆 [WORK,CARRY,MOVE,MOVE]。 */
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

    /** 房间超过 800 能量时的高配 worker（30W/10C/10M，不够则退回中配）。 */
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

    /**
     * 工地建造优先级（用户 2026-11-30 / 2026-12-04）：
     *   spawn(0) — 产线命脉，最优先；
     *   其它（terminal/tower/container/rampart/...）(1)；
     *   road(2)；
     *   extension(3)；
     *   lab(4)。
     * 原来 extension 与 terminal 并列最前，导致大批 ex 工地时 spawn 工地干等。
     */
    buildSitePriority(site: any): number {
        if (!site) return 9;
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

    // A mature colony can lose all its buildings without losing RCL. Share one
    // order across local workers, the alerted core and cross-shard builders.
    recoverySite(room: any, inside?: any): any {
        if (!room?.my || !(room.level >= 6) || (room.spawn?.length && room.storage && room.terminal)) return undefined;
        const sites = room.constructionSite || [];
        if (!sites.length) return undefined;
        const key = inside ? "_recoveryInside" : "_recoveryAny";
        if ((Object as any).hasOwn(room, key)) return room[key];
        const hasSpawn = room.spawn?.length > 0;
        // Restore production capacity before the terminal. After the
        // first spawn, finish cheap extensions before a second spawn.
        const priority = !hasSpawn ? ["spawn"] : ["extension", "spawn", "terminal", "storage", "tower"];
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

    /** 生成建造任务：目标房 = 编制房（memory.roomName），没工地时退回当前房。 */
    generatorBuildTask(creep: any): any {
        // **目标房 = 编制房（memory.roomName），不是当前所在房**（2026-11-26 E58S26）。
        // 调用方判的是 creep.mainRoom() 有没有工地，旧实现却在 creep.room 里找：
        // 走位途中的 worker 本房没有工地 ⇒ 返回 [] ⇒ addTask([]) 是空操作 ⇒
        // 它顶着满载能量原地站到死（实测站了 800+ tick、0 任务、350 能量）。
        const home = creep.mainRoom ? creep.mainRoom() : null;
        const room = (home && home.constructionSite && home.constructionSite.length) ? home : creep.room;
        if (!room) return [];
        const recovery = pro.recoverySite(room);
        if (recovery) return UtilsTask.task(recovery, "buildConst", "registerStationBuild");
        if ((room.level as number) >= 4) {
            // 先按结构类型优先级，再按距离；跨房走位时距离无意义，同优先级按清单顺序。
            const sites = room.find(FIND_CONSTRUCTION_SITES).filter((s: any) => !pro.inNukeBlast(room, s.pos));
            if (!sites.length) return [];
            const inRoom = creep.pos.roomName === room.name;
            const target = sites
                .map((s: any) => [s, pro.buildSitePriority(s), inRoom ? creep.pos.getRangeTo(s) : 0])
                .sort((a: any[], b: any[]) => a[1] - b[1] || a[2] - b[2])[0][0];
            return UtilsTask.task(target, "buildConst", "registerStationBuild");
        }
        // 低 RCL：容器/spawn 是收入与产能基础设施，必须排在道路/其它工地前面。
        // 10 个工地/房的预算常被道路占满，源容器排在后面永远轮不到。
        const sites = room.find(FIND_CONSTRUCTION_SITES).filter((s: any) => !pro.inNukeBlast(room, s.pos));
        if (!sites.length) return [];
        const priority = (s: any): number => (s.structureType === STRUCTURE_CONTAINER || s.structureType === STRUCTURE_SPAWN) ? 0
            : s.structureType === STRUCTURE_TOWER ? 1
                : s.structureType === STRUCTURE_EXTENSION ? 2
                    : 3;
        const target = sites
            .map((s: any) => [s, priority(s), creep.pos.getRangeTo(s)])
            .sort((a: any[], b: any[]) => a[1] - b[1] || a[2] - b[2])[0][0];
        return UtilsTask.task(target, "buildConst", "registerStationBuild");
    },

    /** 房间是否有工地。 */
    constructionNeedBuild(room: Room): boolean {
        return !!(room.constructionSite && room.constructionSite.length !== 0);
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
