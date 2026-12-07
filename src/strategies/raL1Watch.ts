/**
 * shard2/W31N52 视野哨 + 一次性 raL1 旗清理（原 modules/strategy_raL1Watch.js，337 行，global.RaL1Watch）。
 *
 * 用户 2026-12-03 的流程：当前两只 raL1 只打这一趟，死后删旗不续派；之后在 shard2 派一只
 * 便宜 scouter 常驻 W31N52 看视野；一旦看到 hydralisk 这类攻击爬，立刻在 shard2/W30N52
 * (3,18) 插回 raL1 的 keeper 旗，让 W31N55 重新跨片出兵。
 *  · 旗名仍是既有的 `raL1_W31N55_crossShard&s3W30N50-s2W30N50_keeper_1`（及 _2），
 *    插旗位置由常量 / `Memory.raL1Watch` 覆盖，默认 (3,18)；不碰目标房硬编码岗哨。
 *  · 哨兵单槽轮换：一次只有一只在岗，spawn 起 1500 tick 换班；被打死也停在 nextSpawnAt
 *    绝不立刻补；3000t 的撤退判定由连续两代 1500t 接力完成（不是两只同时在岗）。
 *  · 当前两只是 2026-12-03 一次性孵化的（shard2 tick 78528341/78528471），spawnTime
 *    <= LEGACY_ONESHOT_TICK 或 taskId 为 manual-reassign 的旗标 noRespawn，落地后清理。
 *  · 用户 2026-12-04：确认对方撤退后删除 W30N52 的两面 keeper 旗；同 tick scan 若看到
 *    敌人会先清掉 `enemyRetreated`，因此不会误删。
 */

/** 本策略只在 shard2 生效。 */
const SHARD = "shard2";
/** 哨兵的孵化房。 */
const DEFAULT_HOME = "W31N51";
/** 观测房（视野哨常驻）。 */
const DEFAULT_WATCH = "W31N52";
/** 插旗默认目标房。 */
const DEFAULT_TARGET_ROOM = "W30N52";
/** 插旗默认坐标 X。 */
const DEFAULT_TARGET_X = 3;
/** 插旗默认坐标 Y。 */
const DEFAULT_TARGET_Y = 18;
/** 默认要维护的两面 keeper 旗（名字与房间名一字不改）。 */
const DEFAULT_FLAGS: any[] = [
    {
        name: "raL1_W31N55_crossShard&s3W30N50-s2W30N50_keeper_1",
        x: 3, y: 18, roomName: DEFAULT_TARGET_ROOM,
    },
    {
        name: "raL1_W31N55_crossShard&s3W30N50-s2W30N50_keeper_2",
        x: 3, y: 19, roomName: DEFAULT_TARGET_ROOM,
    },
];
/** 哨兵角色名（写进 creep.memory.role，用于旧槽迁移时筛爬）。 */
const ROLE = "raL1Watch";
/** 哨兵主任务名（对应 Creep.prototype.raL1Watch）。 */
const TASK = "raL1Watch";
/** 清理一次性旗的间隔（tick）。 */
const CLEAN_INTERVAL = 10;
/** 插旗触发冷却（tick）。 */
const TRIGGER_COOLDOWN = 100;
/** 槽位数：一次只有一只哨兵在岗。 */
const SLOT_COUNT = 1;
/** 单只哨兵寿命窗口（tick）。 */
const LIFECYCLE = 1500;
/** 确认撤退所需的连续无敌人窗口（tick）。 */
const RETREAT_WINDOW = 3000;
// 当前两只是 2026-12-03 这一次性任务孵化的（shard2 tick 78528341/78528471）。
// 之后哨兵重新插的旗 spawnTime 会大于该值，因此不会被标成 noRespawn。
const LEGACY_ONESHOT_TICK = 78528600;
/** 一直没落地的一次性旗，从 spawnTime 起最多留这么久（tick）。 */
const MAX_UNLANDED = 1600;

/** 读取配置：Memory.raL1Watch 覆盖 home/watch/targetRoom/flags，缺省值见顶部常量。 */
function config(): any {
    const saved: any = Memory.raL1Watch || {};
    const flags: any = Array.isArray(saved.flags) && saved.flags.length
        ? saved.flags.filter((item: any) => item && typeof item.name === "string").map((item: any, index: number) => ({
            name: item.name,
            x: Number.isInteger(item.x) ? item.x : (DEFAULT_FLAGS[index] || DEFAULT_FLAGS[0]).x,
            y: Number.isInteger(item.y) ? item.y : (DEFAULT_FLAGS[index] || DEFAULT_FLAGS[0]).y,
            roomName: item.roomName || DEFAULT_TARGET_ROOM,
        }))
        : DEFAULT_FLAGS.map((item: any) => ({ ...item }));
    return {
        enabled: saved.enabled !== false,
        home: saved.home || DEFAULT_HOME,
        watch: saved.watch || DEFAULT_WATCH,
        targetRoom: saved.targetRoom || DEFAULT_TARGET_ROOM,
        flags,
    };
}

/** 开火爬：按名字优先（hydralisk），其次任意非 NPC 的武装玩家爬。 */
function threatCreep(creep: any): boolean {
    if (!creep || creep.spawning) return false;
    if (/^hydralisk/i.test(creep.name || "")) return true;
    const owner: any = creep.owner && creep.owner.username;
    if (!owner || owner === "Invader" || owner === "Source Keeper") return false;
    const armed: boolean = (creep.getActiveBodyparts && creep.getActiveBodyparts(ATTACK)) > 0
        || (creep.getActiveBodyparts && creep.getActiveBodyparts(RANGED_ATTACK)) > 0;
    return !!armed;
}

/** 从 `raL1Watch_<spawnTick>_sN` 里取孵化 tick（取不到按 0）。 */
const spawnTickFromName = (name: any): number => {
    const match = /^raL1Watch_(\d+)/.exec(name || "");
    return match ? Number(match[1]) : 0;
};

/**
 * 初始化单槽：从旧的双槽/无槽配置迁移时，只保留最新的一只在岗哨兵，旧爬自然老死；
 * 3000t 窗口从本次部署重新起算，避免把「两只同时」的历史混进来。
 */
function initSlots(): any {
    const saved: any = Memory.raL1Watch || (Memory.raL1Watch = {});
    if (Array.isArray(saved.slots) && saved.slots.length === SLOT_COUNT) {
        for (const slot of saved.slots) {
            if (slot.sawEnemy === undefined) slot.sawEnemy = false;
            if (slot.observedAt === undefined) slot.observedAt = 0;
            if (slot.cleanSince === undefined) {
                slot.cleanSince = (slot.name && Game.creeps[slot.name]) ? Game.time : null;
            }
            if (slot.diedAt === undefined) slot.diedAt = undefined;
        }
        return saved.slots;
    }
    const existing: any[] = (Object.values(Game.creeps) as any[])
        .filter((creep: any) => creep.memory && creep.memory.role === ROLE)
        .sort((a: any, b: any) => (spawnTickFromName(b.name) || 0) - (spawnTickFromName(a.name) || 0));
    const creep: any = existing[0];
    const slots: any = creep && creep.name
        ? [{
            name: creep.name,
            spawnedAt: spawnTickFromName(creep.name) || Game.time,
            nextSpawnAt: (spawnTickFromName(creep.name) || Game.time) + LIFECYCLE,
            sawEnemy: false, cleanSince: Game.time,
            diedAt: undefined, complete: false, observedAt: 0,
        }]
        : [{
            name: null, spawnedAt: 0, nextSpawnAt: Game.time,
            sawEnemy: false, cleanSince: null,
            diedAt: undefined, complete: false, observedAt: 0,
        }];
    saved.slots = slots;
    saved.slotInitAt = Game.time;
    return slots;
}

/**
 * 单只在役 scouter 的 cleanSince 已满 3000t（即连续两代 1500t 都没看到敌方爬），
 * 且当前在观测房有视野，才确认撤退。早死/遇敌会清空窗口。
 */
function maybeConfirmRetreat(cfg: any): void {
    const saved: any = Memory.raL1Watch || (Memory.raL1Watch = {});
    if (saved.enemyRetreated) return;
    const slots: any[] = initSlots();
    if (slots.length !== SLOT_COUNT) return;
    for (const slot of slots) {
        if (!slot.name || slot.cleanSince === undefined || slot.cleanSince === null
            || slot.sawEnemy) return;
        if (Game.time - slot.cleanSince < RETREAT_WINDOW) return;
        const creep: any = Game.creeps[slot.name];
        if (!creep || !creep.room || creep.room.name !== cfg.watch) return;
        if (!slot.observedAt || Game.time - slot.observedAt > 15) return;
    }
    saved.enemyRetreated = { at: Game.time, by: slots.map((slot: any) => slot.name) };
    saved.retreatConfirmedAt = Game.time;
}

/** 单槽轮换：在岗就补字段，不在岗则按 nextSpawnAt 重新孵化（每 tick 最多孵一只）。 */
function ensureScouts(cfg: any): void {
    const saved: any = Memory.raL1Watch || (Memory.raL1Watch = {});
    const slots: any[] = initSlots();
    const home: any = Game.rooms[cfg.home];
    if (!home || !home.my || !home.spawn || !home.spawn.length) return;
    for (let i = 0; i < slots.length; i++) {
        const slot: any = slots[i];
        const creep: any = slot.name && Game.creeps[slot.name];
        if (creep) {
            if (!slot.spawnedAt) slot.spawnedAt = spawnTickFromName(slot.name) || Game.time;
            if (!slot.nextSpawnAt) slot.nextSpawnAt = slot.spawnedAt + LIFECYCLE;
            if (slot.cleanSince === undefined || slot.cleanSince === null) {
                slot.cleanSince = Game.time;
            }
            continue;
        }
        // 哨兵没了：自然老死（1500t）保留槽位的 clean 窗口；被打死则把窗口重置为现在，
        // 这样 3000t 的要求不会跨过一段视野空缺。
        if (slot.spawnedAt && slot.diedAt === undefined) {
            slot.diedAt = Game.time;
            const natural: boolean = Game.time >= slot.spawnedAt + LIFECYCLE - 10;
            slot.complete = natural;
            if (!natural) slot.cleanSince = null;
        }
        // 早死：nextSpawnAt 仍是 spawn + 1500t，所以继续等。
        // 核弹撤离窗口内不补哨兵（落地会一起抹掉，v0.78.580）。
        if (Game.time < (slot.nextSpawnAt || 0) || (global as any).StationDefense?.nukeEvacActive?.(home)) continue;
        const spawn: any = home.spawn.find((item: any) => !item.spawning);
        if (!spawn || !spawn.spawnCreep) continue;
        const name: string = "raL1Watch_" + Game.time + "_s" + i;
        if (Game.creeps[name]) continue;
        const task: any = UtilsTask.taskData(TASK, "registerRaL1Watch", {
            roomName: cfg.watch, home: cfg.home,
        });
        const code: number = spawn.spawnCreep([MOVE], name, {
            memory: { role: ROLE, roomName: cfg.watch, tasks: [task] },
        });
        saved.lastAttempt = Game.time;
        saved.lastCode = code;
        if (code === OK) {
            slot.name = name;
            slot.spawnedAt = Game.time;
            slot.nextSpawnAt = Game.time + LIFECYCLE;
            slot.sawEnemy = false;
            slot.diedAt = undefined;
            slot.complete = false;
            slot.observedAt = 0;
            if (slot.cleanSince === undefined || slot.cleanSince === null) {
                slot.cleanSince = Game.time;
            }
            saved.lastSpawn = Game.time;
            saved.scout = name;
            // 每 tick 只孵一只，另一槽下 tick 再试
            break;
        }
    }
}

/** 当前两只一次性 raL1：不续派；落地后由 cleanup 删旗。 */
function markLegacyOneShot(): void {
    for (const flag of Object.values(Game.flags) as any[]) {
        if (!flag.name || flag.name.indexOf("raL1_") !== 0
            || flag.name.indexOf("crossShard") < 0) continue;
        if (!flag.memory) continue;
        if (flag.memory.noRespawn) continue;
        const spawned: number = flag.memory.spawnTime || 0;
        const taskId: any = flag.memory.taskId || "";
        if ((spawned && spawned <= LEGACY_ONESHOT_TICK) || taskId === "manual-reassign") {
            flag.memory.noRespawn = true;
            if (!spawned) flag.memory.spawnTime = Game.time;
        }
    }
}

/**
 * 一次性旗的删除：
 *  · 已经落地（registerRaL1 每 tick 写 landedAt）且 Game.creeps 里连续 3 次查不到
 *    → 爬死了，删旗；
 *  · 一直没落地（可能死在半路）→ 从 spawnTime 起超过一只爬的寿命 + 余量，删旗。
 * 只处理带 noRespawn 的旗；哨兵后插的 keeper 旗不在此列。
 */
function cleanup(): void {
    for (const flag of Object.values(Game.flags) as any[]) {
        if (!flag.memory || !flag.memory.noRespawn) continue;
        const creepName: any = flag.memory.creepName;
        const creep: any = creepName && Game.creeps[creepName];
        if (creep) {
            delete flag.memory.missingCnt;
            continue;
        }
        const landed: number = flag.memory.landedAt || 0;
        if (landed) {
            flag.memory.missingCnt = (flag.memory.missingCnt || 0) + 1;
            if (flag.memory.missingCnt >= 3) flag.remove();
            continue;
        }
        const spawned: number = flag.memory.spawnTime || 0;
        if (spawned && Game.time - spawned > MAX_UNLANDED) flag.remove();
    }
}

/** 视野扫描：刷 observedAt；见到敌爬就重置 3000t 窗口；见到威胁且旗缺了就插回来。 */
function scan(cfg: any): void {
    const room: any = Game.rooms[cfg.watch];
    if (!room) return;
    const saved: any = Memory.raL1Watch || (Memory.raL1Watch = {});
    const slots: any[] = initSlots();
    const hostiles: any[] = room.find(FIND_HOSTILE_CREEPS).filter((creep: any) => !creep.spawning);
    for (const slot of slots) {
        if (!slot.name) continue;
        const creep: any = Game.creeps[slot.name];
        if (creep && creep.room && creep.room.name === cfg.watch) slot.observedAt = Game.time;
    }
    // 观测房里出现任何敌方爬，都作废待生效的「撤退确认」，并给两个槽（包括还没复活
    // 的死槽）重启 3000t 干净窗口。
    if (hostiles.length) {
        for (const slot of slots) {
            slot.sawEnemy = true;
            slot.cleanSince = Game.creeps[slot.name] ? Game.time : null;
        }
        saved.lastEnemyAt = Game.time;
        delete saved.enemyRetreated;
    }
    if (!hostiles.some(threatCreep)) return;
    const missing: any[] = cfg.flags.filter((target: any) => !Game.flags[target.name]);
    if (!missing.length) return;
    if (Game.time - (saved.lastTrigger || -Infinity) < TRIGGER_COOLDOWN) return;
    const results: any[] = [];
    for (const target of missing) {
        const result: any = new RoomPosition(target.x, target.y, target.roomName)
            .createFlag(target.name, COLOR_RED, COLOR_WHITE);
        results.push({ name: target.name, result });
    }
    saved.lastTrigger = Game.time;
    saved.lastResult = results;
}

/**
 * 用户 2026-12-04：确认对方撤退后删除 W30N52 的两面 keeper 旗。
 * 只删配置里的两个名字；如果同一 tick 的 scan 看到敌人，它会先清掉 `enemyRetreated`，
 * 因此不会误删。
 */
function removeKeeperFlags(cfg: any): void {
    const saved: any = Memory.raL1Watch || (Memory.raL1Watch = {});
    if (!saved.enemyRetreated) return;
    const room: any = Game.rooms[cfg.watch];
    if (room && room.find(FIND_HOSTILE_CREEPS).length) {
        delete saved.enemyRetreated;
        return;
    }
    const removed: any[] = [];
    for (const target of cfg.flags) {
        const flag: any = Game.flags[target.name];
        if (!flag) continue;
        flag.remove();
        removed.push(target.name);
    }
    if (removed.length) saved.lastRetreatRemoval = { at: Game.time, removed };
}

const pro: any = {
    threatCreep,
    config,
    markLegacyOneShot,
    cleanup,
    ensureScout: ensureScouts,
    ensureScouts,
    scan,
    maybeConfirmRetreat,
    removeKeeperFlags,
    /** 主流程：只在 shard2；每 10 tick 清理一次性旗，每 5 tick 扫视野。 */
    exec(): void {
        if (Game.shard.name !== SHARD) return;
        const cfg: any = config();
        if (!cfg.enabled) return;
        if (Game.time % CLEAN_INTERVAL === 0) {
            markLegacyOneShot();
            cleanup();
        }
        // 抢在房间经济 pass 之前占用 W31N51 的 spawn：3 tick 的 [MOVE] 哨兵不能等
        // 45 部件 carrier/worker 之间那一 tick 的空档。单槽只在 spawn + 1500 后复活。
        ensureScouts(cfg);
        if (Game.time % 5 === 0) scan(cfg);
        maybeConfirmRetreat(cfg);
        removeKeeperFlags(cfg);
    },
};

/** 哨兵主循环：没任务就自尽；走到观测房中央 (25,25) 附近驻守。 */
(Creep.prototype as any).raL1Watch = function (this: any): any {
    const task: any = this.lastTask();
    if (!task) return this.suicide();
    const target: any = new RoomPosition(25, 25, task.roomName);
    if (this.room.name !== task.roomName) {
        this.moveTo(target);
        return;
    }
    if (!this.pos.inRangeTo(target, 2)) this.moveTo(target, { range: 1 });
};

/** 落地登记：把当前任务房写进记忆，供观测/统计使用。 */
(Creep.prototype as any).registerRaL1Watch = function (this: any): void {
    const task: any = this.headTask();
    if (task) this.memory.watchRoom = task.roomName;
};

global.RaL1Watch = pro;

export { pro as raL1Watch };
