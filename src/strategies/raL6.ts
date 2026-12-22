/**
 * raL6 跨片守点（原 modules/strategy_raL6.js，global.RaL6Keeper）。
 *
 * 场景：shard3 出强化满编爬 → 走 route 到 PORTAL → 跨片到 shard2 → 站到两个
 * POST 格守控制房（CONTROL）。每个旗位（slot 1/2）独立一队，两个岗可单独开火，
 * 也可配合齐射（交给 RaLCombat）。
 *
 * 跨片协作靠 ManagerCrossShard 的 shardData 传递「目标片当前布防视图」：
 *  · 目标片每 5 tick publishPlan（旗位、是否有 keeper 在岗、是否 open）；
 *  · 源片读 plan 决定是否补员，且只有 plan 新鲜（墙钟 90 秒）才认。
 * 两片的 Game.time 计数互不相关，所以新鲜度用 Date.now()。
 */

// ── 场景常量（本模块专为这条跨片线路而写，集中在此便于维护）──
const controlRoom = (): any => Memory.raL6Control;
const SOURCE_SHARD = "shard3";
const TARGET_SHARD = "shard2";
const SOURCE = "W31N55";
const PORTAL = "W30N50";
const STAGE = "W30N51";
const POST = "W30N52";
/** 两个岗格（slot → 坐标）。 */
const POSTS: { [slot: number]: [number, number] } = { 1: [3, 12], 2: [3, 11] };
const ROUTE = [SOURCE, "W31N56", "W30N56", "W30N55", "W30N54", "W30N53", POST, STAGE, PORTAL];
/** 各房中段固定跨房格（保证走位可复现）。 */
const PIN: { [room: string]: [number, number] } = { W31N55: [38, 0], W31N56: [49, 46], W30N56: [6, 49] };
const NAME = "raL6_W31N55_crossShard&s3W30N50-s2W30N50_keeper_";
/** 满编体型：4 TOUGH(XGHO2) / 27 RA(XKHO2) / 10 MOVE(XZHO2) / 9 HEAL(XLHO2)。 */
const BODY: [BodyPartConstant, number, string][] = [
    [TOUGH, 4, "XGHO2"], [RANGED_ATTACK, 27, "XKHO2"], [MOVE, 10, "XZHO2"], [HEAL, 9, "XLHO2"],
];
const PARTS: BodyPartConstant[] = BODY.reduce((all: BodyPartConstant[], [part, n]: [BodyPartConstant, number, string]) => {
    for (let i = 0; i < n; i++) all.push(part);
    return all;
}, []);
const BOOSTS_NEEDED: { [res: string]: number } = BODY.reduce((all: { [res: string]: number }, [, n, boost]: [BodyPartConstant, number, string]) => {
    all[boost] = n * 30;
    return all;
}, {});
const TASK = "raL6Keeper";
/** plan 新鲜度（毫秒，墙钟）：两片 tick 计数无关，只能用 Date.now()。 */
const FRESH_MS = 90000;
/** 目标岗剩余寿命低于它就派替补（行军 + 过门的时间）。 */
const LEAD = 650;
/** 换人后等待交接确认的宽限（tick）。 */
const TRANSFER_GRACE = 220;
/** 一次性建旗最多重试次数。 */
const FLAG_ATTEMPT_LIMIT = 12;

const range = (a: any, b: any): number => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
const owned = (room: any): boolean => (room?.controller?.my ?? room?.my) === true;
const position = (room: string, x: number, y: number): RoomPosition => new RoomPosition(x, y, room);
const terrainOpen = (x: number, y: number): boolean => !(Game.map.getRoomTerrain(POST).get(x, y) & TERRAIN_MASK_WALL);
/** 控制房是否我方且未开 safe mode（未开才允许站岗）。 */
const goalOpen = (): boolean => {
    const room = Game.rooms[controlRoom()];
    return room?.controller?.my === true && !room.controller.safeMode && !room.memory?.stopCrossShardAid;
};
const fresh = (p: any): boolean => {
    const age = Date.now() - p?.observedAt;
    return age >= 0 && age <= FRESH_MS;
};
/** 旗名与坐标都必须对得上（落点可站立由 parseFlag 另行校验）才算有效岗。 */
const exactPost = (slot: number, p: any): boolean => p && p.name === NAME + slot
    && Number.isInteger(p.x) && Number.isInteger(p.y)
    && p.x === POSTS[slot]?.[0] && p.y === POSTS[slot]?.[1];
const parseFlag = (flag: any): number | undefined => {
    // Game.map only describes this shard. Validate the actual flag and its
    // terrain on shard2, never the same-named room on the spawn shard.
    if (Game.shard.name !== TARGET_SHARD || flag?.pos?.roomName !== POST) return undefined;
    const slot = flag.name === NAME + "1" ? 1 : flag.name === NAME + "2" ? 2 : 0;
    if (slot && exactPost(slot, { name: flag.name, x: flag.pos.x, y: flag.pos.y }) && terrainOpen(flag.pos.x, flag.pos.y)) return slot;
    return undefined;
};
const inSpawn = (name: string): boolean => !!(Game.creeps as any)[name]
    || Object.values(Game.spawns).some((s: any) => (s.spawning && s.spawning.name === name));
const taskOf = (c: any): any => c.memory?.tasks?.[0];
/** 是否已长成满编且强化齐全（未孵化完不算）。 */
const fullyBoosted = (c: any): boolean => !c.spawning && c.body?.length === 50
    && BODY.every(([part, n, boost]) => c.body.filter((p: any) => p.type === part && p.boost === boost).length === n);
const hostile = (h: any): boolean => h.owner?.username === "zGeneral" && !h.spawning
    && h.body?.some((p: any) => p.type === RANGED_ATTACK && p.hits > 0);
const shielded = (h: any): boolean => h.pos.coverRampart?.() || false;

/** 逐房行军：每次只走一格边界（可选的固定 PIN 格保证路线稳定）。 */
const travel = (c: any, room: string, task: any): any => {
    const here = c.room.name;
    const key = here + ":" + room;
    if (task.exit?.key !== key) {
        const exits: any = Game.map.describeExits(here) || {};
        const dir = Number(Object.keys(exits).find((d: string) => exits[d] === room));
        if (!dir) return undefined;
        const pin = here === STAGE && room === POST ? [task.slot === 1 ? 11 : 12, 0] : PIN[here];
        const usePin = pin && ((dir === TOP && pin[1] === 0) || (dir === BOTTOM && pin[1] === 49)
            || (dir === LEFT && pin[0] === 0) || (dir === RIGHT && pin[0] === 49));
        const tile: any = usePin ? { x: pin[0], y: pin[1] } : c.pos.findClosestByPath(dir);
        if (!tile) return undefined;
        task.exit = { key, x: tile.x, y: tile.y, dir };
    }
    const e = task.exit;
    if (c.pos.x === e.x && c.pos.y === e.y) return c.move(e.dir);
    if (c.moveTo(position(here, e.x, e.y), { range: 0, maxRooms: 1, reusePath: 10, maxOps: 900 }) === ERR_NO_PATH) {
        delete task.exit;
    }
    return undefined;
};

/** 在 STAGE 房按 slot 站到集合位（11/12, 3）。 */
const rally = (c: any, task: any): any => {
    if (c.room.name !== STAGE) return travel(c, STAGE, task);
    const x = task.slot === 1 ? 11 : 12;
    if (c.pos.x !== x || c.pos.y !== 3) {
        c.moveTo(position(STAGE, x, 3), { range: 0, maxRooms: 1, reusePath: 10, maxOps: 600 });
    }
    return undefined;
};

const atPost = (c: any, p: any): boolean => c?.room.name === POST && p && c.pos.x === p.x && c.pos.y === p.y;
const goPost = (c: any, p: any): any => c.moveTo(position(POST, p.x, p.y), { range: 0, maxRooms: 1, reusePath: 5, maxOps: 600 });

/** 回源房回收（源房必须是我方且有 spawn）。 */
const retire = (c: any, home: string): boolean => {
    const room = Game.rooms[home];
    if (!owned(room) || !room.spawn?.length) return false;
    c.memory.roomName = home;
    c.popTask().addTask(UtilsTask.taskData("recycleCreep"));
    return true;
};

const pro: any = {
    parseFlag,

    /**
     * 目标片一次性建旗（Memory.raL6FlagOnce 显式授权，整数或十进制字符串都可）。
     * 只建缺失的旗、绝不移动/删除用户已有旗；建完要求读回确认。
     */
    placeFlagsOnce(): void {
        if (Game.shard.name !== TARGET_SHARD) return;
        const value = Memory.raL6FlagOnce;
        if (value == null) return;
        const tick = (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)))
            ? Number(value) : undefined;
        const job = tick === undefined ? value : { notBefore: tick, state: "pending", attempts: 0 };
        if (job.state !== "pending" || !Number.isSafeInteger(job.notBefore) || job.notBefore <= 0
            || Game.time < job.notBefore || !goalOpen()) return;
        const missing: [number, string][] = [];
        for (const slot of [1, 2]) {
            const name = NAME + slot;
            const flag = Game.flags[name];
            if (flag && parseFlag(flag) !== slot) {
                Memory.raL6FlagOnce = { notBefore: job.notBefore, state: "blocked", at: Game.time, conflict: name };
                return; // never move or delete the user's existing flag
            }
            if (!flag) missing.push([slot, name]);
        }
        if (!missing.length) {
            Memory.raL6FlagOnce = { notBefore: job.notBefore, state: "done", at: Game.time };
            return; // require Game.flags readback, not only createFlag return codes
        }
        if (Game.time < (job.retryAt || 0)) return;
        if ((job.attempts || 0) >= FLAG_ATTEMPT_LIMIT) {
            Memory.raL6FlagOnce = { ...job, state: "failed", at: Game.time };
            return;
        }
        const results: any = {};
        for (const [slot, name] of missing) {
            const [x, y] = POSTS[slot];
            const result: any = position(POST, x, y).createFlag(name, COLOR_RED, COLOR_WHITE);
            results[slot] = result === name ? "accepted" : result;
        }
        Memory.raL6FlagOnce = { ...job, attempts: (job.attempts || 0) + 1, retryAt: Game.time + 25, results };
    },

    /** 目标片布防视图（每 tick 缓存）：哪些岗有旗、在岗的是谁、是否 open。 */
    destinationView(): any {
        const game: any = Game;
        if (game._raL6View) return game._raL6View;
        const flags: any = {};
        const members: any = {};
        const groups: any = { 1: [], 2: [] };
        for (const slot of [1, 2]) {
            const f = Game.flags[NAME + slot];
            if (f && parseFlag(f) === slot) flags[slot] = { name: f.name, x: f.pos.x, y: f.pos.y, ttl: 0 };
        }
        const posts = Object.values(flags) as any[];
        const open = posts.length > 0 && goalOpen();
        if (flags[1] || flags[2]) {
            for (const c of Object.values(Game.creeps) as any[]) {
                const t = taskOf(c);
                if (t?.taskName === TASK && flags[t.slot]?.name === t.flagName && fullyBoosted(c)) groups[t.slot].push(c);
            }
        }
        for (const slot of [1, 2]) {
            if (!flags[slot]) continue;
            const ready = groups[slot].sort((a: any, b: any) => {
                const priority = (c: any): number => (c.room.name === POST || c.room.name === STAGE) && c.ticksToLive > 100 ? 1 : 0;
                return priority(b) - priority(a) || b.ticksToLive - a.ticksToLive || a.name.localeCompare(b.name);
            });
            const c = ready[0];
            if (c) {
                members[slot] = c;
                flags[slot].member = c.name;
                flags[slot].ttl = c.ticksToLive;
            }
            // A new replacement not yet selected for a post still confirms
            // the handoff, so the source does not spawn it a second time.
            flags[slot].arrived = ready.map((e: any) => e.name).slice(0, 3);
        }
        const ready = open && Object.keys(flags).every((s: string) => atPost(members[s], flags[s]));
        // 只有两个岗都配好且都到位，才记录实际在岗对
        if (ready && posts.length === 2) Memory.raL6KeeperPair = members[1].name + ":" + members[2].name;
        else delete Memory.raL6KeeperPair;
        return (game._raL6View = { flags, members, open });
    },

    /** 目标片：把布防视图发布到跨片数据。 */
    publishPlan(): any {
        if (Game.shard.name !== TARGET_SHARD) return undefined;
        const v = this.destinationView();
        const plan = { observedAt: Date.now(), open: v.open, slots: v.flags };
        if (v.flags[1] || v.flags[2] || Memory.raL6KeeperHadPlan) ManagerCrossShard.publishRaL6Plan(plan);
        if (v.flags[1] || v.flags[2]) Memory.raL6KeeperHadPlan = true;
        else delete Memory.raL6KeeperHadPlan;
        return plan;
    },

    /** 源片：读取目标片的布防视图。 */
    sourcePlan(): any { return ManagerCrossShard.shardData?.[TARGET_SHARD]?._raL6Keeper; },

    /** 源片：该岗位是否被授权（plan 新鲜、房 open、岗格对得上）。 */
    authorized(plan: any, slot: number): boolean {
        return (slot === 1 || slot === 2) && fresh(plan) && plan.open === true
            && exactPost(slot, plan.slots?.[slot]);
    },

    /** 源片：按 plan 补员（逐岗检查，缺谁补谁）。 */
    ensure(plan: any): void {
        if (Game.shard.name !== SOURCE_SHARD || !fresh(plan) || plan.open !== true) return;
        const room = Game.rooms[SOURCE];
        if (!owned(room) || (room.controller?.level ?? room.level) !== 8) return;
        const state: any = Memory.raL6KeeperSource || (Memory.raL6KeeperSource = {});
        for (const slot of [1, 2]) {
            if (!this.authorized(plan, slot)) {
                delete state[slot];
                continue;
            }
            const dst = plan.slots[slot];
            const entry = state[slot];
            if (entry && inSpawn(entry.name)) {
                delete entry.missingSince;
                continue;
            }
            // 已在目标片就位/在 arrived 名单里 → 视为交接完成
            if (entry && dst.member !== entry.name) {
                if (dst.arrived?.includes(entry.name)) {
                    delete entry.missingSince;
                    continue;
                }
                entry.missingSince ??= Game.time;
                if (Game.time - entry.missingSince < TRANSFER_GRACE) continue;
            }
            if (dst.member && dst.ttl > LEAD) continue;
            // 满编体型能量 6840（4*10 + 27*150 + 10*50 + 9*250），且要有空闲 spawn。
            if ((room.currentEnergyAvailable ?? room.energyAvailable ?? Infinity) < 6840
                || (Array.isArray(room.spawn) && !room.spawn.some((s: any) => !s.spawning && !room.spawnedMap?.[s.id]))) continue;
            if (!StationLab.boostAble(room, BOOSTS_NEEDED)) continue;
            const boostTasks = StationLab.generatorBoostResTask({ ...BOOSTS_NEEDED });
            const boost = boostTasks?.[0] || boostTasks?.head?.();
            if (!boost) continue;
            const tasks = [UtilsTask.taskData(TASK, undefined, { slot, flagName: dst.name }), boost];
            const name = StationHive.trySpawn(room, POST, PARTS, "raL6", tasks);
            if (name) {
                state[slot] = { name };
                (room._boost_need || (room._boost_need = [])).unshift(BOOSTS_NEEDED);
            }
        }
    },

    exec(): void {
        if (Game.shard.name === TARGET_SHARD && Memory.raL6FlagOnce != null) this.placeFlagsOnce();
        if (Game.time % 5 !== 0) return;
        if (Game.shard.name === TARGET_SHARD && (Memory.raL6KeeperHadPlan || Game.flags[NAME + "1"] || Game.flags[NAME + "2"])) {
            this.publishPlan();
        }
        if (Game.shard.name === SOURCE_SHARD) this.ensure(this.sourcePlan());
    },

    /** 是否允许这只爬进传送门（满编、岗位被授权、门的去向正确）。 */
    canEnterPortal(c: any, t: any, portal: any): boolean {
        const slot = t.raL6KeeperPortal;
        return Game.shard.name === SOURCE_SHARD && fullyBoosted(c)
            && this.authorized(this.sourcePlan(), slot)
            && portal.destination?.shard === TARGET_SHARD && portal.destination?.room === PORTAL;
    },

    /** 目标片：是否是当前真正在岗的 keeper（RaLCombat/raL1 依赖此判定）。 */
    isPosted(c: any): boolean {
        if (Game.shard.name !== TARGET_SHARD || c.room.name !== POST) return false;
        const v = this.destinationView();
        const t = taskOf(c);
        return v.open && v.members[t?.slot] === c && atPost(c, v.flags[t.slot]);
    },

    /** 是否该打这个目标（敌 zGeneral 的 RA 爬、未被 rampart 盖、3 格内且无更近的同类）。 */
    canShoot(c: any, target: any, enemies: any[]): boolean {
        return hostile(target) && !shielded(target) && range(c.pos, target.pos) <= 3
            && !enemies.some((e: any) => e !== target && hostile(e) && range(c.pos, e.pos) <= 3);
    },

    /** keeper 每 tick 主逻辑：治疗/强化校验 → 行军/过门 → 站岗 → 齐射。 */
    defend(c: any, t: any): void {
        if (!this.isPosted(c) || !global.RaLCombat?.healAlly(c)) c.heal(c); // also at full HP under threat
        const here = c.room.name;
        if (!fullyBoosted(c)) {
            // 源片强化失败（实验室没料）：等 3 tick 让 lab intent 落账，还没满编就回收重派
            if (Game.shard.name === SOURCE_SHARD && here === SOURCE && !c.spawning) {
                t.boostWaitAt ??= Game.time;
                if (Game.time - t.boostWaitAt > 3) {
                    c.memory.roomName = SOURCE;
                    c.popTask().addTask(UtilsTask.taskData("recycleCreep"));
                }
            }
            return;
        }
        if (Game.shard.name === SOURCE_SHARD) {
            const plan = this.sourcePlan();
            if (!this.authorized(plan, t.slot)) {
                // 授权被撤销且岗旗已不存在 → 回家回收
                if (fresh(plan) && !plan.slots?.[t.slot] && POSTS[t.slot] && t.flagName === NAME + t.slot) retire(c, SOURCE);
                return;
            }
            const i = ROUTE.indexOf(here);
            if (i >= 0 && i < ROUTE.length - 1) return travel(c, ROUTE[i + 1], t);
            if (here === PORTAL) {
                c.addTask(UtilsTask.taskData("moveCrossShardByPath", undefined, {
                    path: [{ shard: SOURCE_SHARD, roomName: PORTAL, x: 30, y: 8 }], peaceful: true,
                    expectedDestShard: TARGET_SHARD, expectedDestRoom: PORTAL, raL6KeeperPortal: t.slot,
                })).execLastTask();
            }
            return;
        }
        if (Game.shard.name !== TARGET_SHARD) return;
        const v = this.destinationView();
        const p = v.flags[t.slot];
        if (!p && POSTS[t.slot] && t.flagName === NAME + t.slot && !Game.flags[t.flagName] && retire(c, controlRoom())) return;
        if (here === PORTAL) {
            if (v.open) travel(c, STAGE, t);
            return;
        }
        if (here !== STAGE && here !== POST) return;
        if (!v.open || !p || t.flagName !== p.name || v.members[t.slot] !== c) return rally(c, t);
        if (here === STAGE) return travel(c, POST, t);
        if (!atPost(c, p)) return goPost(c, p);
        const enemies = global.RaLCombat?.hostiles(c.room) ?? c.room.find(FIND_HOSTILE_CREEPS);
        const focus = global.RaLCombat?.focus(c) ?? enemies.find((e: any) => this.canShoot(c, e, enemies));
        if (focus) c.rangedAttack(focus);
    },
};

/** 任务处理器：keeper 每 tick 走 defend。 */
Creep.prototype.raL6Keeper = function (this: any): void { pro.defend(this, this.lastTask()); };

global.RaL6Keeper = pro;

export { pro as raL6 };
