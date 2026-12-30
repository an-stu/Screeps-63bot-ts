/**
 * 外围外矿房 Invader 常规袭击防御（原 modules/strategy_outerInvaderDefense.js，global.OuterInvaderDefense）。
 *
 * 只管普通外矿房的 Invader 袭击：Source Keeper、invaderCore 与玩家攻防各有专门策略，
 * 不能用本控制器替代那些战斗。情报按房缓存在 Game._outerInvaderDefenseIntel，
 * 体型由 OuterInvaderPlan 选型、StationHive 出兵，回收统一走 recycleCreep。
 * 另注册 Creep.prototype.outerInvaderScout（侦察爬任务）。
 */
import { OIP_ORDERED_VERIFIED } from "./outerInvaderOrderVerifiedData";
import { OIP_SIM_DICT } from "./outerInvaderUnboostedDict";

/** 作战历史 Memory.outerInvaderHistory 的保留条数。 */
const MAX_HISTORY = 40;
/** 情报刷新间隔（tick）：signature 不变时也按这个周期重写。 */
const INTEL_REFRESH = 40;
/** 侦察爬派不出去的冷却（tick）。 */
const SCOUT_WAIT = 220;
/** 出兵窗口的安全余量（tick），叠加在行军/作战耗时之后。 */
const FIGHT_MARGIN = 35;
/** body 策略版本串：参与选型 signature，改策略就换版本。 */
const BODY_POLICY_VERSION = "kite-heal-v5";
/** 一次「没接触到敌人就过期」的进攻只允许重试一次。 */
const MAX_UNCONFIRMED_RETRIES = 1;
/** 允许重试的结果集合（都属「没接战就结束」，不是打输了）。 */
const RETRYABLE_RESULTS = new Set<any>([
    "expired-unconfirmed", "intel-expired-or-mixed", "intel-unavailable", "intel-expired",
]);
/** 防守爬角色名。 */
const ROLE = "outerHarvestDefenser";
/** 侦察爬角色名。 */
const SCOUT = "outerInvaderScout";
/** NPC Invader 的 owner username。 */
const INVADER_USERNAME = "Invader";

/** 是否带活体输出（近战或远程 > 0）的敌人 profile。 */
const dangerous = (u: any): boolean => u && (u.a > 0 || u.r > 0);
/** 房间里的敌对爬：优先用 project 的 getHostileCreeps，缺失时退回 find。 */
const hostileCreeps = (room: any): any[] => room.getHostileCreeps?.() ?? room.find(FIND_HOSTILE_CREEPS);
/** 是否是 NPC Invader（按 owner username 判定）。 */
const isInvader = (creep: any): boolean => creep.owner?.username === INVADER_USERNAME;
/** 是否是 Source Keeper（中九房的常驻环境，不算混入的第三方威胁）。 */
const isKeeper = (creep: any): boolean => creep.owner?.username === "Source Keeper";
/** 取房间记忆，不存在则建。 */
const roomMemory = (name: any): any => Memory.rooms[name] || (Memory.rooms[name] = {});

/**
 * defenser 出身体位顺序（用户 2026-12-28 硬规则）：
 * - 近战：MOVE 放最前面（_recalc-body 从尾部配满 100 血，前部先掉 hits 失效，保护后部 ATTACK/HEAL）；
 * - 远程防守：RA 在前、MOVE 在 RA 后（MOVE 靠后晚失效，风筝时更久保住移动能力），HEAL 放尾部。
 * 纯稳定重排并返回新数组：不修改入参、不增删部件；非法输入返回空数组。
 */
function orderDefenseBody(body: any, kind: any): any[] {
    if (!Array.isArray(body)) return [];
    const rank = (p: any): number => {
        if (kind === "melee") {
            if (p === MOVE) return 0;
            if (p === HEAL) return 3;
            return 1;
        }
        // Absorb the opening volley before losing ranged damage. Keep MOVE
        // behind RA and HEAL last, including plans reordered a second time.
        if (p === TOUGH) return -1;
        if (p === RANGED_ATTACK) return 0;
        if (p === MOVE) return 1;
        if (p === HEAL) return 2;
        return 3;
    };
    return body.map((p: any, i: number) => ({ p, i }))
        .sort((a: any, b: any) => rank(a.p) - rank(b.p) || a.i - b.i)
        .map((e: any) => e.p);
}

const orderPlanBodies = (plan: any): any =>
    plan && Array.isArray(plan.bodies)
        ? { ...plan, bodies: plan.bodies.map((b: any) => orderDefenseBody(b, plan.kind)) }
        : plan;

const groupKey = (units: any[]) => (units || []).map((u: any) => {
    const bprov = (Array.isArray(u?.boostProvenance) ? u.boostProvenance : []).map((p: any) => p.type + ":" + p.mineral).sort();
    return [u?.a || 0, u?.r || 0, u?.h || 0, u?.m || 0, u?.workCount || 0, bprov.join("+")].join(":");
}).sort().join("|");

// An exact simulated formation with no passing body must never fall back
// to a generic estimate. Other formations keep the analytical planner.
function failedMatrix(units: any[]): boolean {
    if (!units?.length || units.some(u => !u)) return false;
    const key = groupKey(units);
    return !!OIP_SIM_DICT[key] && !OIP_ORDERED_VERIFIED[key]?.length;
}

/** 是否还有未清完的敌群（≥2 只，且视野内或仍在有效期）。 */
const hasUnclearedGroup = (intel: any, visible: any): boolean => intel?.units?.length >= 2
    && (visible || intel.until > Game.time || intel.units.some((u: any) => u?.until > Game.time));

/** 是否是已验证过的双只组合（纯 RA 对 / 轻 hybrid 对 / 强化战士+纯奶对等），且两只都还没过期。 */
const testedGroup = (intel: any): boolean => !intel.mixed && !intel.unknown
    && intel.units.every((u: any) => u?.until > Game.time)
    && (OuterInvaderPlan.hasCounter?.(intel.units)
        || OuterInvaderPlan.lightWave?.(intel.units)
        || OuterInvaderPlan.isTestedRangerPair?.(intel.units)
        || OuterInvaderPlan.isTestedHybridPair?.(intel.units)
        || OuterInvaderPlan.isTestedFighterHealerPair?.(intel.units)
        || OuterInvaderPlan.isTestedBoostedHybridRangerPair?.(intel.units)
        // 用户 2026-12-07：其余多怪组合也按严格 profile 验证放行。
        || OuterInvaderPlan.isTestedMeleePair?.(intel.units)
        || OuterInvaderPlan.isTestedRangedHybridPair?.(intel.units)
        || OuterInvaderPlan.isTestedRangedHealerPair?.(intel.units)
        || OuterInvaderPlan.isGeneralSquad?.(intel.units));

const isGeneralPlan = (plan: any): boolean => typeof plan?.key === "string" && plan.key.startsWith("general-");

/** 方案是否属于「已验证可单人应对双只」的几种 key（强化混编+纯奶只对已验证组合放行）。 */
const testedGroupPlan = (plan: any, intel: any): boolean => plan?.bodies?.length === 1
    && (plan.verifiedCounter === true || (plan.key === "light-wave-ranged" || plan.key === "light-wave-melee")
            && OuterInvaderPlan.lightWave?.(intel?.units) === plan.key
        || plan.key === "two-ranged" || plan.key === "two-boosted-ranged-large" || plan.key === "two-light-hybrid"
        // 强化混编攻击手 + 纯奶：仅对已验证组合放行（2026-12-04 E42S29）
        || (plan.key === "boosted-melee-plus-healer"
            && !!OuterInvaderPlan.isTestedFighterHealerPair?.(intel?.units))
        // 用户 2026-12-07（E52S29）：强化 hybrid + 无强化 ranger 的已验证反制。
        || (plan.key === "boosted-hybrid-pair-kiter"
            && !!OuterInvaderPlan.isTestedBoostedHybridRangerPair?.(intel?.units)
            // 回合上限：排除 68/95 回合的马拉松组合（模拟矩阵里的长战样本）。
            && plan.rounds <= 30)
        // 用户 2026-12-07：其余已验证多怪组合对应的方案一并放行。
        || (plan.key === "two-melee" && !!OuterInvaderPlan.isTestedMeleePair?.(intel?.units))
        || (plan.key === "melee-plus-healer" && !!OuterInvaderPlan.isTestedFighterHealerPair?.(intel?.units))
        || (plan.key === "ranged-plus-hybrid" && !!OuterInvaderPlan.isTestedRangedHybridPair?.(intel?.units))
        || (plan.key === "ranged-plus-healer" && !!OuterInvaderPlan.isTestedRangedHealerPair?.(intel?.units))
        || (isGeneralPlan(plan) && !!OuterInvaderPlan.isGeneralSquad?.(intel?.units)));

/** 在场单位是否仍被已派出的方案完全覆盖（逐只比对攻/远/奶/移速与强化）。 */
const liveGroupStillCovered = (op: any, intel: any): boolean => {
    if (!op?.names?.length || intel.mixed || intel.unknown || !Array.isArray(op.choice?.rated)) return false;
    const intelRated = { units: op.choice.rated };
    return testedGroupPlan(op.choice?.plan, intelRated)
        && intel.units.every((u: any) => u && op.choice.rated.some((r: any) => r.id === u.id && u.attack <= r.attack
            && u.ranged <= r.ranged && u.heal <= r.heal && u.m <= r.m
            && u.boosts.every((b: any) => r.boosts.includes(b))));
};

/** 记一条作战历史（最多 MAX_HISTORY 条），返回该记录。 */
function history(room: any, intel: any): any {
    const id = room + ":" + Game.time;
    const records = Memory.outerInvaderHistory || (Memory.outerInvaderHistory = []);
    const record = { id, room, at: Game.time, until: intel.until, units: intel.units.map((u: any) => u && { ...u }) };
    records.push(record);
    if (records.length > MAX_HISTORY) records.splice(0, records.length - MAX_HISTORY);
    return record;
}

/** 按 op.id 找对应的历史记录。 */
function report(op: any): any {
    return Memory.outerInvaderHistory?.find((row: any) => row.id === op.id);
}

/** 收尾：写 op.result 并同步历史记录（已收尾则不动）。 */
function finish(op: any, result: any): void {
    if (!op || op.result) return;
    op.result = result;
    op.resultAt = Game.time;
    const row = report(op);
    if (!row) return;
    row.result = result;
    row.ended = Game.time;
    row.engaged = op.engaged || undefined;
    if (op.names?.length) {
        row.survivorsAtDecision = op.names.filter((name: any) => Game.creeps[name]).length;
        row.lowestHits = op.lowest;
    }
}

/** 已确认的敌人 TTL 上限：被混编/未知单位污染、不在 roster 内或数据不全都返回 null。 */
function confirmedDeadline(intel: any, roster?: any): any {
    if (!intel || intel.mixed || intel.unknown || !Array.isArray(intel.units)) return null;
    if (intel.units.some((u: any) => !u?.id || roster && !roster.includes(u.id))) return null;
    if (!intel.units.length || intel.units.some((u: any) => !Number.isFinite(u.until) || u.until <= 0)) return null;
    return Math.max(...intel.units.map((u: any) => u.until));
}

/** 把 op.until 刷新为确认后的截止 tick 并同步历史；已收尾返回 null。 */
function refreshDeadline(op: any, intel: any): any {
    if (!op || op.result) return null;
    const until = confirmedDeadline(intel, op.roster);
    if (until === null || until === op.until) return until;
    op.until = until;
    const row = report(op);
    if (row) {
        row.until = until;
        if (!row.units?.length || row.units.some((u: any) => !u)) row.units = intel.units.map((u: any) => ({ ...u }));
    }
    return until;
}

/**
 * 是否允许重试：上次是「没接战就结束」类结果、没接过战、次数未超 MAX_UNCONFIRMED_RETRIES 上限、
 * roster 未丢人，且情报仍在 INTEL_REFRESH * 3 之内。
 */
function canRetry(op: any, intel: any): boolean {
    if (!op || !RETRYABLE_RESULTS.has(op.result) || op.engaged
        || (op.attempt || 1) > MAX_UNCONFIRMED_RETRIES || !op.roster?.length) return false;
    if (op.lastSpawn === Game.time || op.names.some((name: any) => Game.creeps[name])) return false;
    const row = report(op);
    if (row?.engaged || row?.ended === Game.time) return false;
    const until = confirmedDeadline(intel, op.roster);
    if (until === null || until <= Game.time || !Number.isFinite(intel.at)) return false;
    const age = Game.time - intel.at;
    return age >= 0 && age <= INTEL_REFRESH * 3
        && new Set<any>(intel.units.map((u: any) => u.id)).size === op.roster.length;
}

/** verifiedCounter 单次失败可重试的结果集合（战斗/编组失败，不含窗口过期或混编）。 */
const COUNTER_RETRY_RESULTS = new Set<any>(["retreated", "member-lost", "boost-incomplete", "melee-reached", "no-safe-kite"]);
/** verifiedCounter 单波次最多尝试次数（首试最小方案 + 最多 2 次换方案重试，绝不无限重生）。 */
const MAX_VERIFIED_COUNTER_ATTEMPTS = 3;

function getCounterRetryMeta(mem: any, intel: any): any {
    if (!intel || !Array.isArray(intel.units) || !intel.units.length) {
        if (mem && mem.outerCounterRetryMeta) delete mem.outerCounterRetryMeta;
        return null;
    }
    const ids = intel.units.map((u: any) => u && u.id).filter(Boolean);
    let meta = mem.outerCounterRetryMeta;
    if (!meta || !Array.isArray(meta.unitIds) || !ids.some((id: any) => meta.unitIds.includes(id))) {
        meta = { unitIds: ids.slice(0, 20), spawns: 0, failedKeys: {} };
        mem.outerCounterRetryMeta = meta;
    } else {
        for (const id of ids) if (!meta.unitIds.includes(id) && meta.unitIds.length < 20) meta.unitIds.push(id);
        meta.failedKeys = meta.failedKeys || {};
    }
    return meta;
}

/** 已验证反击方案失败后的有界重试判定（状态挂在房间级 meta 上，op 被 observe 重建也不丢上限）。 */
function canRetryVerifiedCounter(mem: any, op: any, intel: any, meta: any): boolean {
    if (!meta || (meta.spawns || 0) >= MAX_VERIFIED_COUNTER_ATTEMPTS) return false;
    if (!op || !op.result || !op.choice?.plan?.verifiedCounter || !COUNTER_RETRY_RESULTS.has(op.result)) return false;
    if (Array.isArray(op.names) && op.names.some((name: any) => {
        const c = Game.creeps[name];
        if (!c) return false;
        const head = typeof c.headTask === "function" ? c.headTask() : null;
        if (c.memory?.directRecycle || (head && head.taskName !== "outerDefense")) return false;
        return Game.time - (op.resultAt || Game.time) < 40;
    })) return false;
    if (!intel || intel.mixed || intel.unknown || !Array.isArray(intel.units) || !intel.units.length) return false;
    const until = confirmedDeadline(intel, op.roster);
    if (until === null || until <= Game.time || !Number.isFinite(intel.at)) return false;
    const age = Game.time - intel.at;
    return age >= 0 && age <= INTEL_REFRESH * 3;
}

/** 库内反击 3 次额度耗尽后，允许的有界 legacy 兜底出兵上限（每波总数封顶 3+2=5，绝不无限刷）。 */
const MAX_LEGACY_FALLBACK_SPAWNS = 2;

/** 队里是否含纯 RA 单位（无 ATTACK 有 RA）：有纯 RA 一律只派远程。 */
function groupHasPureRanger(units: any): boolean {
    return Array.isArray(units) && units.some((u: any) => u && (u.a || 0) === 0 && (u.r || 0) > 0);
}

/** 库内反击失败且常规重试关闭后：房里仍有活 Invader、旧成员已撤离且窗口有效时允许兜底。 */
function canLegacyFallbackAfterCounter(op: any, intel: any, meta: any): boolean {
    if (!meta || (meta.fallbackSpawns || 0) >= MAX_LEGACY_FALLBACK_SPAWNS) return false;
    if (!op || !op.result || !op.choice?.plan) return false;
    if (Array.isArray(op.names) && op.names.some((name: any) => {
        const c = Game.creeps[name];
        if (!c) return false;
        const head = typeof c.headTask === "function" ? c.headTask() : null;
        if (c.memory?.directRecycle || (head && head.taskName !== "outerDefense")) return false;
        return Game.time - (op.resultAt || Game.time) < 40;
    })) return false;
    if (!intel || intel.mixed || intel.unknown || !Array.isArray(intel.units) || !intel.units.length) return false;
    const until = confirmedDeadline(intel, op.roster);
    if (until === null || until <= Game.time || !Number.isFinite(intel.at)) return false;
    const age = Game.time - intel.at;
    return age >= 0 && age <= INTEL_REFRESH * 3;
}

/**
 * 观测并缓存单房情报（每房每 tick 只算一次）：生成 signature/units/mixed/unknown/raidUntil，
 * 维护 outerInvaderIntel 与 outerInvaderOperation（roster 变了就换 op，旧的先收尾）。
 */
function observe(room: any, hostiles: any = hostileCreeps(room)): any {
    const game: any = Game;
    const cache: any = game._outerInvaderDefenseIntel || (game._outerInvaderDefenseIntel = {});
    if (Object.prototype.hasOwnProperty.call(cache, room.name)) return cache[room.name];
    const invaders = hostiles.filter(isInvader);
    const mem = roomMemory(room.name);
    if (!invaders.length && mem.outerCounterRetryMeta) delete mem.outerCounterRetryMeta;
    const op = mem.outerInvaderOperation;
    if (!hostiles.length && !mem.outerInvaderIntel?.units?.length && (!op || op.result)) return cache[room.name] = null;
    if (!invaders.length && !mem.outerInvaderIntel && !op) return cache[room.name] = null;
    const units = invaders.map((c: any) => {
        const unit = OuterInvaderPlan.profile(c);
        if (unit && c.pos) unit.pos = { x: c.pos.x, y: c.pos.y };
        return unit;
    }).sort((a: any, b: any) => (a?.id || "").localeCompare(b?.id || ""));
    const active = invaders.length > 0;
    const unknown = units.some((u: any) => !u);
    // 中九房只有 Source Keeper / Keeper Lair 是常驻环境，不算混入的第三方威胁：
    // 计入会让 Invader 小队情报直到时间确认不了，卡住 T3RA 专项派兵与 TTL 结算。
    let mixed = hostiles.some((c: any) => !isInvader(c) && !isKeeper(c)
        && (global.StationSources?.outerHostileIsThreat?.(c) ?? true))
        || !!room.controller?.owner && !room.controller.my;
    if ((active || unknown) && !mixed) mixed = room.find(FIND_HOSTILE_STRUCTURES).some((s: any) =>
        s.structureType === STRUCTURE_TOWER || s.structureType === STRUCTURE_RAMPART
        || s.structureType === STRUCTURE_INVADER_CORE);
    // signature 记每只的活体部件数与强化，不只是总数
    const signature = units.map((u: any) => u
        ? [u.id, u.a, u.r, u.h, u.m, u.boosts.join("+")].join(":") : "?").join("|");
    const raidUntil = active ? Game.time + Math.max(...invaders.map((c: any) => Number.isFinite(c.ticksToLive)
        && c.ticksToLive >= 0 ? c.ticksToLive : 1500)) : null;
    const intel: any = { at: Game.time, signature, units, mixed, unknown, raidUntil };
    intel.until = confirmedDeadline(intel);
    const old = mem.outerInvaderIntel;
    const positionsChanged = !!old && Array.isArray(old.units) && units.some((u: any, i: any) => {
        const prev = old.units[i];
        return !prev || prev.id !== u?.id || prev.pos?.x !== u?.pos?.x || prev.pos?.y !== u?.pos?.y;
    });
    if (!old || old.signature !== signature || old.mixed !== mixed || old.raidUntil !== raidUntil
        || Game.time - old.at >= INTEL_REFRESH || positionsChanged
        || units.some((u: any, i: any) => u && Math.abs(u.hp - (old.units[i]?.hp ?? u.hp)) >= 100)) {
        mem.outerInvaderIntel = intel;
    }
    if (active || unknown) {
        const roster = invaders.map((c: any) => c.id);
        const smallerRaid = !unknown && op?.result && roster.length < op.roster.length
            && (op.result === "group-hold" || op.engaged && (op.lastContactAt ?? op.engaged) >= Game.time - 3);
        if (!op || roster.some((id: any) => !op.roster.includes(id)) || smallerRaid) {
            if (op && !op.result) finish(op, "enemy-reinforced");
            const row = history(room.name, intel);
            mem.outerInvaderOperation = { id: row.id, roster, until: intel.until, names: [], attempt: 1 };
        } else refreshDeadline(op, intel);
    } else if (!mixed && op) {
        const victorious = !op.result && op.engaged && (op.lastContactAt ?? op.engaged) >= Game.time - 3
            && op.names.some((name: any) => Game.creeps[name]?.room?.name === room.name);
        if (victorious) {
            global.StationSources?.clearOuterInvaderRaid?.(room.name);
            finish(op, "clear-after-contact");
        } else if (op.until <= Game.time) finish(op, "expired-unconfirmed");
    }
    return cache[room.name] = intel;
}

/** 是否需要派侦察：只对无视野房间，按 raidUntil 老化与 outerInvaderSeen 历史判断。 */
function needsScout(name: any, room: any): boolean {
    if (room) return false;
    // 中九房只有 Source Keeper，不会有 Invader 突袭；已知 lair 房不再派 1-MOVE 侦察爬。
    if (global.StationSources?.isKeeperRoom?.(undefined, name)) return false;
    const mem = Memory.rooms[name];
    if (mem?.outerInvaderIntel) {
        const intel = mem.outerInvaderIntel;
        const until = intel.raidUntil ?? intel.until;
        return until > Game.time && (intel.unknown || Game.time - intel.at > INTEL_REFRESH * 3);
    }
    const old = mem?.outerInvaderSeen;
    return !old || (old.n > 0 && (!Number.isFinite(old.expireAt) || old.expireAt > Game.time));
}

/** 派一只单 MOVE 侦察爬：目标房与出兵房都写 retry 时间，避免重复派。 */
function scout(name: any, home: any): void {
    const tr = roomMemory(name);
    const last = tr.outerInvaderScout;
    const own = home.memory || roomMemory(home.name);
    if (last && Game.time < last.retryAt || own.outerInvaderScout && Game.creeps[own.outerInvaderScout]) return;
    home.spawnFailure = false;
    const arriveBy = Game.time + Math.max(125, 50 + Game.map.getRoomLinearDistance(home.name, name) * 60);
    const creep = StationHive.trySpawn(home, home.name, [MOVE], SCOUT,
        [{ taskName: SCOUT, roomName: name, home: home.name, arriveBy }]);
    if (creep) {
        tr.outerInvaderScout = { name: creep, retryAt: Game.time + SCOUT_WAIT };
        own.outerInvaderScout = creep;
    }
}

/** 估算从出兵房到目标房的单程 tick：优先实测行军时间，否则按路线长度。 */
function travelTicks(home: any, target: any, data: any): number {
    const length = data?.keeperTravelTime || data?.pathTime;
    if (Number.isFinite(length) && length > 0 && data?.pathOriginRoom === home.name) return Math.ceil(length * 1.5) + 15;
    // A decoded source-to-storage route also proves which home this estimate belongs to.
    const road = data?.roadPathStr && global.StationSources?.getOuterRoadPath?.(data);
    if (road?.length && road[0].roomName === target && road[road.length - 1].roomName === home.name)
        return Math.ceil(road.length * 1.5) + 15;
    const route = Game.map.findRoute(home.name, target, {
        routeCallback: (name: any): any => {
            const room = Game.rooms[name];
            return room?.controller?.owner && !room.controller.my ? Infinity : 1;
        },
    });
    return Array.isArray(route) ? Math.max(1, route.length) * 55 + 25 : Infinity;
}

/** 传统（计数型）防守派发是否仍有意义：没有 lair/core 且有现役敌人情报时才交回旧路径。 */
function guardLegacy(roomName: any, room: any): boolean {
    const mem = Memory.rooms[roomName];
    const intel = room ? observe(room) : mem?.outerInvaderIntel;
    if (mem?.outerLairCount || (mem?.invaderCore?.lastSeen && Game.time - mem.invaderCore.lastSeen <= 3000)
        || (room && intel?.mixed && room.find(FIND_HOSTILE_STRUCTURES)
            .some((s: any) => s.structureType === STRUCTURE_KEEPER_LAIR || s.structureType === STRUCTURE_INVADER_CORE))) {
        return false;
    }
    if (intel) return intel.units.length > 0;
    return !!mem?.outerInvaderSeen?.n && (mem.outerInvaderSeen.expireAt ?? Infinity) > Game.time;
}

/**
 * 无视野房间的结算：成员全没了 → member-lost；op 到期且无人存活 → expired-unconfirmed。
 * E57S29 实测（op 建在 78480796、防守爬 78480838 孵出）：成员还在路上时不能按 until 收尾，
 * 否则 run 会把刚出兵的爬就地回收（history: survivorsAtDecision=1, ended=78480839）。
 */
function settleAbsent(name: any): void {
    const mem = Memory.rooms[name];
    const op = mem?.outerInvaderOperation;
    if (!op || op.result) return;
    refreshDeadline(op, mem.outerInvaderIntel);
    const anyAlive = op.names.some((n: any) => Game.creeps[n]);
    if (op.names.length && op.lastSpawn !== Game.time && !anyAlive) {
        finish(op, "member-lost");
    } else if (!anyAlive && (op.until ?? mem.outerInvaderIntel?.raidUntil) > 0
        && (op.until ?? mem.outerInvaderIntel?.raidUntil) <= Game.time) {
        finish(op, "expired-unconfirmed");
    }
}

/**
 * 派发防守爬。返回 {handled:true} 表示本模块接管，旧计数型/按容量缩放的派发必须让位。
 * 一次稳定的遭遇/容量只选一次型；重试的 slot 与 attempt 只在真的出兵后才落盘。
 */
function dispatch(name: any, home: any, room: any, makeTasks: any): any {
    const handled = { handled: true };
    const mem = roomMemory(name);
    const intel = room ? observe(room) : mem.outerInvaderIntel;
    if (!room) settleAbsent(name);
    let op = mem.outerInvaderOperation;
    const group = hasUnclearedGroup(intel, !!room);
    if (group && failedMatrix(intel.units)) {
        if (op && !op.result) finish(op, "group-hold");
        const row = op && report(op);
        if (row) { row.plan = "hold"; row.holdReason = "no-passing-simulation"; }
        return handled;
    }
    // 只有已验证的 Light 组合能单人应对；解析式双人兜底会把半成型的队伍晾死
    if (group && !testedGroup(intel) && !liveGroupStillCovered(op, intel)) {
        if (op?.names?.length) finish(op, "group-hold");
        const row = op && report(op);
        if (row && !op.names?.length) {
            row.plan = "hold";
            row.holdReason = "unverified-group";
        }
        return handled;
    }
    const retryMeta = getCounterRetryMeta(mem, intel);
    const counterRetry = canRetryVerifiedCounter(mem, op, intel, retryMeta);
    if (counterRetry && op.choice?.plan?.key) retryMeta.failedKeys[op.choice.plan.key] = true;
    const retry = canRetry(op, intel) || counterRetry;
    // 库内 3 次反击用完后房里 Invader 还活着时不再彻底躺平：给最多 2 次有界 legacy 兜底。
    const legacyFallback = !retry && canLegacyFallbackAfterCounter(op, intel, retryMeta);
    const doRetry = retry || legacyFallback;
    if (!doRetry && needsScout(name, room)) {
        // E42S29：operation 已存在、intel 仍有效，但 choice.plan 是升级前缓存的 null。
        // 仍派 scout 刷新视野，但不 return —— 允许按内存 intel 先选型出兵。
        // E54S21（2026-12-06）：plan 已选好但一个成员都没孵出来（首轮能量/队列不够）
        // 时同样不能干等 —— intel 过期后 needsScout 成立，而在途 raid 又不许派 scout，
        // 曾把出兵永久冻住到 raid 自然过期。只要 intel 未过期、没有成员就允许按记忆
        // 情报出兵（plan 已有则沿用，没有则重选）。
        const canDecideWithoutVision = !room && intel && op && !op.result
            && intel.until > Game.time && !intel.unknown && !intel.mixed
            && !op.names.length;
        // 已知有袭击时不派侦察；新鲜 profile 仍可评估，过期的等 TTL 或视野
        const raidUntil = mem.outerRetreat?.expireAt ?? intel?.raidUntil ?? intel?.until;
        if (!(raidUntil > Game.time)) scout(name, home);
        if (!canDecideWithoutVision) return handled;
    }
    if (!intel || !guardLegacy(name, room)) return { handled: false };
    if (!op) return handled;
    if (op.result && !doRetry) {
        // 库内与兜底额度均耗尽（或窗口不够）后按原 op 结算等 TTL；平民仍按独立记录的 TTL 走
        return handled;
    }
    const until = doRetry ? confirmedDeadline(intel, op.roster) : refreshDeadline(op, intel);
    if (until === null || until <= Game.time) return handled;
    if (!mem.stationSources && room) global.StationSources?.update?.(room);
    const data = (Object.values(mem.stationSources || {}) as any[]).find((s: any) => s?.id);
    if (!data) return handled;
    const live = intel.units.filter((u: any) => u && u.until > Game.time);
    if (!live.length) return handled;
    // 一次稳定的遭遇/容量只选一次型，丢掉的队伍不再重生
    const cap = home.getEnergyCapacityAvailable?.() ?? home.energyCapacityAvailable;
    const vitality = live.map((u: any) => [u.id, Math.ceil(u.hp / 100), u.attack, u.ranged, u.heal].join(":")).join(",");
    const signature = home.name + "|" + cap + "|" + intel.signature + "|" + vitality + "|" + BODY_POLICY_VERSION;
    // 重试先起草、真出兵后才落盘：空闲侦察或 spawn 忙都不消耗重试额度
    const retryOf = doRetry ? op.id : null;
    if (doRetry) {
        op = { id: name + ":" + Game.time, roster: [...op.roster], until, names: [],
            attempt: (op.attempt || 1) + 1 };
    }
    // 旧的 null choice 没有当前 signature/时间戳，需要刷新；当前不可行的方案不必每 tick 全量搜体型，
    // 但容量或敌方 profile 一变就立刻失效
    const previous = op.choice;
    const needRanged = groupHasPureRanger(live);
    const refreshHold = previous && !previous.plan
        && (!Number.isFinite(previous.evaluatedAt) || Game.time - previous.evaluatedAt >= INTEL_REFRESH);
    const staleKind = needRanged && previous?.plan && previous.plan.kind !== "ranged";
    let effectiveUntil = until;
    for (const exp of [mem.outerInvaderSeen?.expireAt, mem.outerRetreat?.expireAt]) {
        if (Number.isFinite(exp) && exp < effectiveUntil) effectiveUntil = exp;
    }
    // Once the roster is complete there is no spawn decision to price.
    if (op.names.length && op.names.every((n: string) => Game.creeps[n] || op.lastSpawn === Game.time)
        && op.names.length >= op.choice?.plan?.bodies?.length) return handled;
    const estTravel = previous?.signature === signature && Number.isFinite(previous.baseTravel)
        ? previous.baseTravel : travelTicks(home, name, data);
    const fitsWindow = (p: any): boolean => {
        if (!p || !p.bodies || !p.bodies[0]) return false;
        const br = p.boostRes && Object.keys(p.boostRes).length ? p.boostRes : null;
        const cheapT1 = !!(br && Object.keys(br).every((k: any) => k === "KO" || k === "LO" || k === "UH" || k === "GO"));
        const extraMargin = br ? (cheapT1 ? 300 : 600) : 0;
        const rem = p.bodies.slice(0).reduce((n: number, b: any) => n + b.length * 3, 0);
        return Game.time + rem + estTravel * (p.meleeBudget?.travelFactor || 1) + Math.ceil((p.rounds || 30) * 1.4) + FIGHT_MARGIN + extraMargin < effectiveUntil;
    };
    const boostRecheck = previous?.needBoostRecheck && Game.time - previous.evaluatedAt >= 15;
    if (legacyFallback) {
        const lp = typeof OuterInvaderPlan.legacyChoose === "function"
            ? OuterInvaderPlan.legacyChoose(live, cap) : OuterInvaderPlan.choose(live, cap);
        const br = lp?.boostRes && Object.keys(lp.boostRes).length ? lp.boostRes : null;
        const ok = !!(lp && lp.bodies?.[0] && (!needRanged || lp.kind === "ranged") && fitsWindow(lp)
            && !(br && (!global.StationLab || !StationLab.boostAble(home, br))));
        op.choice = { signature: signature + "|legacyFb", plan: ok ? orderPlanBodies(lp) : null, evaluatedAt: Game.time,
            baseTravel: estTravel, travel: ok ? estTravel * (lp.meleeBudget?.travelFactor || 1) : 0, rated: live };
    } else if (!op.names.length && (!previous || previous.signature !== signature || refreshHold || boostRecheck || staleKind)) {
        let candidate: any = null;
        // 用户规则：敌方有纯 RA（a=0,r>0）只派远程风筝，没有纯 RA 只派近战。
        const expectedKind = needRanged ? "ranged" : "melee";
        const enemyRanged = live.reduce((n: number, u: any) => n + (Number(u?.ranged) || 0), 0);
        const healNeeded = enemyRanged > 0 ? Math.ceil(enemyRanged / 12) : 0;
        const healCountOf = (cand: any): number => (cand?.bodies?.[0] || []).filter((p: any) => p === HEAL).length;
        const sustainPenalty = (cand: any): number =>
            expectedKind === "ranged" && healNeeded > 0 && healCountOf(cand) < healNeeded ? 1 : 0;
        const boostTier = (cand: any): number => {
            const br = cand.boostRes && Object.keys(cand.boostRes).length ? cand.boostRes : null;
            if (!br) return 0; // 无强化永远优先
            return Object.keys(br).some((k: any) => k.startsWith("X")) ? 2 : 1; // 非 T3 强化其次，T3 最后
        };
        const libRaw = typeof OuterInvaderPlan.candidates === "function"
            ? OuterInvaderPlan.candidates(live, cap) : [];
        const formation = groupKey(live);
        const dictRaw = OIP_SIM_DICT[formation] || [];
        const dictPlans = dictRaw.map((d: any) => ({
            key: d.k, kind: d.kind, bodies: [d.body.slice()],
            boostRes: d.b && Object.keys(d.b).length ? { ...d.b } : undefined,
            rounds: d.r, verifiedCounter: true, allowContact: true,
        }));
        // 用户 2026-12-28：「应该从小到大找啊，尽可能小能打过就行」，且「一一对应」指一波小队对应一种体型
        // （除非配合编队否则只派一只，bodies 恒为单只）。解析最小体型也入池一起按部件数从小到大比。
        const legacyPool: any[] = [];
        if (typeof OuterInvaderPlan.legacyChoose === "function") {
            const lp = OuterInvaderPlan.legacyChoose(live, cap);
            if (lp && Array.isArray(lp.bodies) && lp.bodies.length === 1 && lp.bodies[0]?.length) {
                legacyPool.push(lp);
            }
        }
        const seenKeys = new Set<string>();
        const pool: any[] = [];
        for (const c of [...dictPlans, ...libRaw, ...legacyPool]) {
            if (!c || !Array.isArray(c.bodies) || c.bodies.length !== 1 || seenKeys.has(c.key)) continue;
            seenKeys.add(c.key);
            pool.push(c);
        }
        // 用户 2026-12-30：外矿防守优先加体型而不是加强化 —— 强化档位升序（无强化 > 非 T3 > T3）
        // → 同档位部件数升序 → 同体型优先可持续回血 → 造价 → key。
        // 先用 sim-defenser-body-order.cjs 验证过「套用 orderDefenseBody 后胜率达标」的候选；
        // 若验证候选全被库存/窗口/次数闸门挡住，再退回完整池兜底（保证不躺平）。
        pool.sort((a: any, b: any) => boostTier(a) - boostTier(b)
            || a.bodies[0].length - b.bodies[0].length
            || sustainPenalty(a) - sustainPenalty(b)
            || OuterInvaderPlan.cost(a.bodies[0]) - OuterInvaderPlan.cost(b.bodies[0])
            || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        let anyBoostSkipped = false;
        const tryPool = (list: any[]): any => {
            for (const cand of list) {
                if (!cand || !Array.isArray(cand.bodies) || cand.bodies.length !== 1) continue;
                if (cand.kind !== expectedKind) continue;
                if (op.excludedBoostKeys && op.excludedBoostKeys[cand.key]
                    && Game.time - op.excludedBoostKeys[cand.key] < 120) continue;
                if (retryMeta && retryMeta.failedKeys && retryMeta.failedKeys[cand.key]) continue;
                if (group && !testedGroupPlan(cand, intel)) continue;
                if (!fitsWindow(cand)) continue;
                const body = cand.bodies[0];
                const cost = OuterInvaderPlan.cost(body);
                if (!body?.length || body.length > 50 || !Number.isFinite(cost) || cost > cap) continue;
                if (!OuterInvaderPlan.plainSpeed(body) && !OuterInvaderPlan.supportsMeleeBudget(body, cand, cap)) continue;
                const br = cand.boostRes && Object.keys(cand.boostRes).length ? cand.boostRes : null;
                if (br && (!global.StationLab || !StationLab.boostAble(home, br))) {
                    anyBoostSkipped = true;
                    continue;
                }
                return cand;
            }
            return null;
        };
        const verifiedKeys = OIP_ORDERED_VERIFIED[formation];
        if (Array.isArray(verifiedKeys) && verifiedKeys.length) {
            const vSet = new Set(verifiedKeys);
            const verifiedPool = pool.filter(c => vSet.has(c.key));
            candidate = verifiedPool.length ? tryPool(verifiedPool) : null;
        }
        if (!candidate) candidate = tryPool(pool);
        if (!candidate && (!pool.length || needRanged)) {
            const fallback = OuterInvaderPlan.choose(live, cap);
            candidate = fallback ? tryPool([fallback]) : null;
        }
        const plan = candidate && candidate.kind === expectedKind ? orderPlanBodies(candidate) : null;
        op.choice = { signature, plan, evaluatedAt: Game.time,
            needBoostRecheck: (anyBoostSkipped && !candidate) || undefined,
            baseTravel: estTravel, travel: plan ? estTravel * (plan.meleeBudget?.travelFactor || 1) : 0, rated: live };
        const row = report(op);
        if (row) {
            row.plan = plan?.key ?? "hold";
            if (plan) delete row.holdReason;
            else row.holdReason = "no-affordable-verified-counter";
        }
    }
    const { plan, travel } = op.choice || {};
    if (!plan || !Number.isFinite(travel) || (needRanged && plan.kind !== "ranged")
        || (group && !testedGroupPlan(plan, intel))) return handled;
    if (op.home && op.home !== home.name) return handled;
    if (op.names.length && !op.names.every((n: any) => Game.creeps[n] || op.lastSpawn === Game.time)) {
        finish(op, "member-lost");
        return handled;
    }
    if (op.names.length >= plan.bodies.length) return handled;
    const remaining = plan.bodies.slice(op.names.length).reduce((n: any, body: any) => n + body.length * 3, 0);
    const boostRes = plan.boostRes && Object.keys(plan.boostRes).length ? plan.boostRes : null;
    const isCheapT1Boost = !!(boostRes && Object.keys(boostRes).every((k: any) => k === "KO" || k === "LO" || k === "UH" || k === "GO"));
    // 强化兵必须通过最后一次视野计算出的有效寿命（until 与 expireAt 取较小值）确认回本：
    //   T1 便宜强化（如 KO）：boost(50t) + 至少挽回 250t 采矿 = 300t 额外余量；
    //   T2/T3 强化（KHO2/XKHO2）：boost(50t) + 至少挽回 550t 采矿 = 600t 额外余量。
    const extraMargin = boostRes ? (isCheapT1Boost ? 300 : 600) : 0;
    if (Game.time + remaining + travel + Math.ceil(plan.rounds * 1.4) + FIGHT_MARGIN + extraMargin >= effectiveUntil) {
        if (op.names.length) finish(op, "late-to-assemble");
        else if (plan.verifiedCounter) op.choice = null;
        return handled;
    }
    const body = orderDefenseBody(plan.bodies[op.names.length], plan.kind);
    if (!OuterInvaderPlan.plainSpeed(body) && !OuterInvaderPlan.supportsMeleeBudget(body, plan, cap)) return handled;
    const cost = OuterInvaderPlan.cost(body);
    if (!Number.isFinite(cap) || cost === null || cost > cap
        || (home.currentEnergyAvailable ?? home.energyAvailable) < cost) return handled;
    if (boostRes && (!global.StationLab || !StationLab.boostAble(home, boostRes))) {
        if (!op.names.length && plan.verifiedCounter) {
            // 首选档在出兵瞬间库存不足：立刻清 choice 下一 tick 用 candidates 里下一档（T3→T2→T1→无强化）顶上
            op.choice = null;
            op.excludedBoostKeys = Object.assign({}, op.excludedBoostKeys, { [plan.key]: Game.time });
        }
        const row = report(op);
        if (row && !op.names.length) { row.plan = "hold"; row.holdReason = "insufficient-boost"; }
        return handled;
    }
    home.spawnFailure = false;
    const order = { id: op.id, home: home.name, slot: op.names.length, size: plan.bodies.length };
    const tasks = makeTasks(data, { outerInvaderOrder: order });
    if (boostRes && global.StationLab?.generatorBoostResTask) {
        tasks.push(StationLab.generatorBoostResTask(boostRes, home).head());
    }
    const nameSpawned = StationHive.trySpawn(home, home.name, body, ROLE, tasks);
    if (nameSpawned) {
        if (boostRes && Game.creeps[nameSpawned]) {
            Game.creeps[nameSpawned].memory.directRecycle = true;
            Game.creeps[nameSpawned].memory.requiredBoostRes = boostRes;
        }
        if (plan.verifiedCounter && retryMeta) retryMeta.spawns = (retryMeta.spawns || 0) + 1;
        if (legacyFallback && retryMeta) retryMeta.fallbackSpawns = (retryMeta.fallbackSpawns || 0) + 1;
        if (doRetry) {
            const row = history(name, intel);
            row.retryOf = retryOf;
            row.plan = plan.key;
            if (legacyFallback) row.fallbackAfterCounter = true;
            mem.outerInvaderOperation = op;
        }
        op.lastSpawn = Game.time;
        op.home = home.name;
        op.names.push(nameSpawned);
        const row = report(op);
        if (row) {
            row.home = home.name;
            row.sent = op.names.length;
            row.energy = plan.bodies.reduce((n: any, b: any) => n + OuterInvaderPlan.cost(b), 0);
        }
    }
    return { handled: true, name: nameSpawned };
}

/** 切比雪夫距离（Screeps 的射程与移动都按它算）。 */
const range = (pos: any, other: any): number => Math.max(Math.abs(pos.x - other.x), Math.abs(pos.y - other.y));
/** 活体 HEAL 部件数。 */
const healParts = (creep: any): number => creep.getActiveBodyparts(HEAL);

/** 活体 HEAL 每 tick 恢复量（含强化倍率）。 */
function healPowerOf(creep: any): number {
    let total = 0;
    const table = (globalThis as any).BOOSTS?.heal || {};
    for (const part of creep.body || []) {
        if (!part || part.hits <= 0 || part.type !== HEAL) continue;
        const mult = part.boost && table[part.boost] && table[part.boost].heal;
        total += 12 * (Number.isFinite(mult) && mult > 0 ? mult : 1);
    }
    return total;
}
/** 是否同房。 */
const sameRoom = (a: any, b: any): boolean => a.room.name === b.room.name;

/**
 * 朝目标房行军：相邻房先用 borderEntryCandidates 选定的出口格一步跨房（避免跨房 range 目标在
 * 拥堵/缓存路径下原地站死），其余退回目标房中心（25,25）20 格内停。
 */
function moveRoom(creep: any, room: any): any {
    if (creep.room && creep.room.name !== room) {
        const route = safeEntryPos(creep, room);
        if (route) {
            if (creep.pos.roomName === route.exit.roomName && creep.pos.x === route.exit.x && creep.pos.y === route.exit.y) {
                return creep.move(route.dir);
            }
            const code = creep.moveTo(route.exit, { range: 0, maxRooms: 1, reusePath: 4 });
            if (code !== ERR_NO_PATH) return code;
        }
    }
    return creep.moveTo(new RoomPosition(25, 25, room), { range: 20, reusePath: 10 });
}

/** 沿外矿缓存道路行军到矿房（方向 -1）；拿不到路线/接口时返回 false 交由 moveRoom 兜底。 */
function marchToRoom(creep: any, task: any): boolean {
    if (!task || !task.roomName || !creep.room || creep.room.name === task.roomName) return false;
    const pro: any = (globalThis as any).StationSources;
    if (!pro || typeof pro.moveOuterCarrierOnRoad !== "function") return false;
    const rm: any = Memory.rooms[task.roomName];
    const stations: any = rm && rm[pro.stationName || "stationSources"];
    const data: any = stations && (stations[task.id]
        || Object.values(stations).find((e: any) => e && e.id && e.roadPathStr));
    if (!data) return false;
    const ret: any = pro.moveOuterCarrierOnRoad(creep, task, data, -1);
    return ret !== false && ret !== ERR_NO_PATH && ret !== ERR_NO_BODYPART;
}

function borderEntryCandidates(fromRoom: any, targetRoom: any): any {
    const exits = Game.map?.describeExits?.(fromRoom);
    if (!exits) return null;
    let dir: any = null;
    for (const key of Object.keys(exits)) if ((exits as any)[key] === targetRoom) dir = Number(key);
    if (!dir) return null;
    const targetTerrain: any = Game.map?.getRoomTerrain?.(targetRoom);
    const homeTerrain: any = Game.map?.getRoomTerrain?.(fromRoom);
    if (!targetTerrain || typeof targetTerrain.get !== "function") return null;
    const walk = (terrain: any, x: number, y: number): boolean =>
        !terrain || typeof terrain.get !== "function" || terrain.get(x, y) !== 1;
    const list: any[] = [];
    if (dir === 3 || dir === 7) {
        const x = dir === 3 ? 0 : 49;
        const inner = dir === 3 ? 1 : 48;
        const exitX = dir === 3 ? 49 : 0;
        for (let y = 1; y <= 48; y++) {
            if (!walk(targetTerrain, x, y) || !walk(targetTerrain, inner, y)
                || !walk(homeTerrain, exitX, y)) continue;
            list.push({ x, y, exit: { x: exitX, y } });
        }
    } else if (dir === 1 || dir === 5) {
        const y = dir === 1 ? 49 : 0;
        const inner = dir === 1 ? 48 : 1;
        const exitY = dir === 1 ? 0 : 49;
        for (let x = 1; x <= 48; x++) {
            if (!walk(targetTerrain, x, y) || !walk(targetTerrain, x, inner)
                || !walk(homeTerrain, x, exitY)) continue;
            list.push({ x, y, exit: { x, y: exitY } });
        }
    }
    return list.length ? { dir, candidates: list } : null;
}

function safeEntryPos(creep: any, targetRoom: any): any {
    const border = borderEntryCandidates(creep.room?.name, targetRoom);
    if (!border) return null;
    const intel = Memory.rooms[targetRoom]?.outerInvaderIntel;
    const known = (Array.isArray(intel?.units) ? intel.units : [])
        .filter((u: any) => u?.pos && Number.isFinite(u.pos.x) && Number.isFinite(u.pos.y))
        .map((u: any) => u.pos);
    const terrain: any = Game.map?.getRoomTerrain?.(targetRoom);
    let best: any = null;
    let bestScore = -Infinity;
    for (const p of border.candidates) {
        let score = 0;
        if (known.length) {
            let nearest = Infinity;
            for (const e of known) nearest = Math.min(nearest, range(p, e));
            score += Math.min(nearest, 25) * 10;
        } else {
            // 无视野时避开边框中段（外矿道路/交战通常集中在门户中部）。
            score += Math.abs((p.x === 0 || p.x === 49 ? p.y : p.x) - 25) * 2;
        }
        if (terrain.get(p.x, p.y) === 2) score -= 5;
        if (score > bestScore) { bestScore = score; best = p; }
    }
    if (!best) return null;
    return {
        dir: border.dir,
        entry: new RoomPosition(best.x, best.y, targetRoom),
        exit: new RoomPosition(best.exit.x, best.exit.y, creep.room.name),
    };
}

function isBoostedDefender(creep: any): boolean {
    const req = creep && creep.memory && creep.memory.requiredBoostRes;
    return !!(creep && (creep.memory?.directRecycle
        || (req && Object.keys(req).length > 0)
        || (Array.isArray(creep.body) && creep.body.some((p: any) => p && p.boost))));
}

function hasRequiredBoosts(creep: any): boolean {
    const req = creep && creep.memory && creep.memory.requiredBoostRes;
    if (!req || !Object.keys(req).length) return true;
    for (const compound in req) {
        const need = Math.floor((req[compound] || 0) / 30);
        const have = (creep.body || []).filter((p: any) => p && p.hits > 0 && p.boost === compound).length;
        if (have < need) return false;
    }
    return true;
}

/**
 * 回收爬：撤退场景优先走 outerRetreatMove，否则压一条 recycleCreep 任务。
 */
function recycle(creep: any, task: any, retreat: any): any {
    if (isBoostedDefender(creep)) creep.memory.directRecycle = true;
    if (retreat && creep.room.name === task.roomName && global.StationSources?.outerRetreatMove) {
        if (healParts(creep)) creep.heal(creep);
        return StationSources.outerRetreatMove(creep, false);
    }
    creep.popTask().addTask(UtilsTask.taskData("recycleCreep"));
}

/**
 * 房间里是否还有活的危险 Invader（有近战或远程输出）。
 * 驻军靠它区分「继续原地驻守」与「有新敌人要打」。
 */
function liveInvaderDanger(room: any): boolean {
    return hostileCreeps(room).some((c: any) => isInvader(c) && dangerous(OuterInvaderPlan.profile(c)));
}

/**
 * 原地驻守：血量不满先自愈，再把站位交给 StationSources.parkOuterDefender
 * （道路/容器/贴边格都算堵路，挪到内圈空格）；该接口缺失时退回就地找相邻空位避让。
 * 返回 false 表示找不到不堵路的站位，调用方应回收。
 */
function garrison(creep: any): any {
    if (creep.hits < creep.hitsMax) creep.heal(creep);
    const park = global.StationSources?.parkOuterDefender;
    if (typeof park === "function") return park(creep);
    const pos = creep.pos;
    if (!pos || typeof pos.lookFor !== "function") return true;
    const blocking = (pos.lookFor(LOOK_STRUCTURES) || []).some((s: any) =>
        s.structureType === STRUCTURE_ROAD || s.structureType === STRUCTURE_CONTAINER);
    if (!blocking) return true;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = pos.x + dx;
            const y = pos.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            const tile = new RoomPosition(x, y, pos.roomName);
            if (typeof tile.walkable === "function" && !tile.walkable()) continue;
            if (typeof tile.lookFor === "function") {
                const structures = tile.lookFor(LOOK_STRUCTURES) || [];
                if (structures.some((e: any) => e.structureType === STRUCTURE_ROAD
                    || e.structureType === STRUCTURE_CONTAINER)) continue;
                if ((tile.lookFor(LOOK_CREEPS) || []).length) continue;
            }
            creep.moveTo(tile, { reusePath: 10 });
            return true;
        }
    }
    return true;
}

/**
 * 用户 2026-12-06（shard2 E52S26 现场：驻守爬看着 invader core 发呆）：
 * 驻守时若房间里有**已部署的 1 级以下** invader core（不刷怪、没有塔），
 * 直接上去拆 —— 不必等 coreBuster 走完 150+ tick 的路。2 级起 core 有塔和
 * 刷怪，交给 coreBuster 的 T3 专队，驻守爬硬啃会被打穿。
 * 返回 true = 本 tick 已在处理 core（攻击或接近），调用方不要再 garrison。
 */
function strikeIdleCore(creep: any): boolean {
    if (!creep || !creep.room || typeof creep.getActiveBodyparts !== "function") return false;
    const room: any = creep.room;
    if (room._idleCoreTick !== Game.time) {
        room._idleCoreTick = Game.time;
        room._idleCore = (room.find(FIND_STRUCTURES) || []).find((s: any) =>
            s && s.structureType === STRUCTURE_INVADER_CORE
            && !(s.ticksToDeploy > 0) && (s.level || 0) <= 1) || null;
    }
    const core = room._idleCore;
    if (!core || !core.pos) return false;
    const melee = creep.getActiveBodyparts(ATTACK) > 0;
    const ranged = creep.getActiveBodyparts(RANGED_ATTACK) > 0;
    if (!melee && !ranged) return false;
    const dist = range(creep.pos, core.pos);
    // 引擎：attack 与 heal 同 tick 冲突（heal 优先、attack 被跳过）。
    // 近战够得着的这一 tick 只打不奶；其余时候照常自愈。
    if (melee && dist <= 1) {
        creep.attack(core);
        return true;
    }
    if (ranged && dist <= 3) creep.rangedAttack(core);
    else creep.moveTo(core, { range: melee ? 1 : 3, reusePath: 3 });
    if (creep.hits < creep.hitsMax) creep.heal(creep);
    return true;
}

/**
 * 驻军遇新危险直接打（打不过由外矿策略另派对应配置）；没危险就地驻守。
 * 已打完/被替换、不在当前订单编制里的防守爬都走这里，所以既不离开房间也不回收。
 */
function engageOrGarrison(creep: any, task: any): boolean {
    if (!creep || !creep.room || !task || creep.room.name !== task.roomName) return false;
    const enemies = hostileCreeps(creep.room)
        .filter((c: any) => isInvader(c) && dangerous(OuterInvaderPlan.profile(c)));
    if (!enemies.length) {
        // 先拆旁边的低级 core（用户 2026-12-06），没 core 才原地驻守。
        if (!strikeIdleCore(creep) && !garrison(creep)) recycle(creep, task, false);
        return true;
    }
    const target = (typeof creep.pos.findClosestByRange === "function"
        ? creep.pos.findClosestByRange(enemies) : null) || enemies[0];
    const dist = range(creep.pos, target.pos);
    if (creep.getActiveBodyparts(ATTACK) > 0 && dist <= 1) creep.attack(target);
    else if (creep.getActiveBodyparts(RANGED_ATTACK) > 0 && dist <= 3) creep.rangedAttack(target);
    if (dist > 1) creep.moveTo(target, { reusePath: 3 });
    if (creep.hits < creep.hitsMax) creep.heal(creep);
    return true;
}

/**
 * 驻守只做原地治疗：先自愈，再治 3 格内血量比例最低的友军（贴住就 heal，
 * 否则 rangedHeal）。不为伤员移动 —— 旧的 healOuterAfterInvader 追着伤员走，
 * 会让驻守位置一直漂移（2026-12-07）。
 */
function healInPlace(creep: any): void {
    if (!creep || typeof creep.getActiveBodyparts !== "function") return;
    if (!creep.getActiveBodyparts(HEAL)) return;
    if (creep.hits < creep.hitsMax) {
        creep.heal(creep);
        return;
    }
    if (typeof FIND_MY_CREEPS === "undefined" || !creep.pos
        || typeof creep.pos.findInRange !== "function") return;
    const hurt = creep.pos.findInRange(FIND_MY_CREEPS, 3, {
        filter: (e: any) => e !== creep && e.hits < e.hitsMax,
    }).sort((a: any, b: any) => a.hits / a.hitsMax - b.hits / b.hitsMax)[0];
    if (!hurt) return;
    if (creep.pos.isNearTo(hurt)) creep.heal(hurt);
    else if (typeof creep.rangedHeal === "function") creep.rangedHeal(hurt);
}

/**
 * 目标从情报里消失、但还没进清场分支时的兜底：没有危险就地驻守，
 * 有危险返回 false 把控制权交回常规战斗/撤退流程。
 */
function tryGarrison(creep: any, task: any): boolean {
    if (!creep || !creep.room || !task || creep.room.name !== task.roomName) return false;
    if (liveInvaderDanger(creep.room)) return false;
    // 有可拆的低级 core 就先拆（用户 2026-12-06），别原地驻守干等专队。
    if (strikeIdleCore(creep)) return true;
    if (!garrison(creep)) recycle(creep, task, false);
    return true;
}

/**
 * 战斗结束后（operation 已结束/目标消失）不要直接回家：只要记忆里的矿房
 * 已清（零 Invader、非 mixed/unknown）就走回矿房驻守；矿房仍有危险时才按
 * 原逻辑撤退/回收。
 */
function backToGarrisonOrRecycle(creep: any, task: any): any {
    // 用户 2026-12-20：强化的防守爬打完必须立即回主房 directRecycle，绝不驻守消耗 TTL/化合物。
    if (isBoostedDefender(creep)) return recycle(creep, task, false);
    if (creep.room.name === task.roomName) {
        if (tryGarrison(creep, task)) return;
        return recycle(creep, task, true);
    }
    const intel = Memory.rooms[task.roomName]?.outerInvaderIntel;
    const clear = intel && Array.isArray(intel.units) && intel.units.length === 0
        && !intel.unknown && !intel.mixed;
    if (clear) return moveRoom(creep, task.roomName);
    return recycle(creep, task, true);
}

/** 相邻可走格候选（自身位置在最前；有疲劳时只给原地）。 */
function nearbyTiles(creep: any, peer?: any): any[] {
    const options = [creep.pos];
    if (creep.fatigue) return options;
    const { x, y, roomName } = creep.pos;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if ((!dx && !dy) || x + dx < 1 || x + dx > 48 || y + dy < 1 || y + dy > 48) continue;
            const pos = new RoomPosition(x + dx, y + dy, roomName);
            if (pos.walkable(!peer || range(pos, peer.pos) !== 0)) options.push(pos);
        }
    }
    return options;
}

/** 朝某格走一步（已在目标格则不动）。 */
function moveOne(creep: any, position: any): void {
    if (position && range(creep.pos, position)) creep.move(creep.pos.getDirectionTo(position));
}

/** 站在 pos 上每 tick 会吃到的敌方伤害（ranged 3 格内、attack 1 格内）。 */
function incomingAt(pos: any, enemies: any): number {
    return enemies.reduce((n: any, e: any) => {
        const dist = range(pos, e.creep.pos);
        return n + (dist <= 3 ? e.unit.ranged : 0) + (dist <= 1 ? e.unit.attack : 0);
    }, 0);
}

/**
 * 无接战撤退：优先往「自家所在的那条边」退一格，绝不猜目的地、不跨房；
 * 退无可退再交给 recycle。通用撤退规划会把被逼角的 kiter 往内陆带。
 */
function retreatNoContact(creep: any, task: any, op: any, enemies: any[] = []): any {
    const home = op.home || task.home;
    const exits = home && Game.map.describeExits?.(creep.room.name);
    const side = Number(Object.keys(exits || {}).find((dir: any) => exits[dir] === home));
    const { x, y, roomName } = creep.pos;
    const horizontal = side === 3 || side === 7;
    const edge = side === 1 || side === 7 ? 0 : 49;
    if (!creep.fatigue && side && Math.abs((horizontal ? x : y) - edge) === 1) {
        let best: any;
        let pressure = Infinity;
        for (const delta of [0, -1, 1]) {
            const along = (horizontal ? y : x) + delta;
            if (along < 1 || along > 48) continue; // 角落的相邻格可能出口在错的一侧
            const pos = new RoomPosition(horizontal ? edge : along, horizontal ? along : edge, roomName);
            if (!pos.walkable(true)) continue;
            const risk = incomingAt(pos, enemies);
            if (risk < pressure) {
                best = pos;
                pressure = risk;
            }
        }
        if (best) {
            if (healParts(creep)) creep.heal(creep);
            return moveOne(creep, best);
        }
    }
    return recycle(creep, task, true);
}

/** 选集火目标：已接战且仍在 3 格内就续打原目标，否则按距离与输出重选。 */
function focus(op: any, front: any, enemies: any): any {
    const live = enemies.find((e: any) => e.creep.id === op.focus);
    // 接战后把伤害压在同一个目标上，不要每次换位就重选；跑出射程才重新锁
    if (live && range(front.pos, live.creep.pos) <= 3) return live.creep;
    const aim = enemies.slice().sort((a: any, b: any) => range(front.pos, a.creep.pos) - range(front.pos, b.creep.pos)
        || b.unit.ranged + b.unit.attack - a.unit.ranged - a.unit.attack)[0]?.creep;
    if (aim) op.focus = aim.id;
    return aim;
}

/** 记录一次有效接触：接战/接触/进度时间戳，以及敌方掉血进展（换目标不能清零进度）。 */
function contact(op: any, target: any): void {
    op.lastContactAt = Game.time;
    if (!op.engaged) {
        op.engaged = Game.time;
        op.lastProgress = Game.time;
    }
    if (!Number.isFinite(op.phaseContactAt)) op.phaseContactAt = Game.time;
    if (Number.isFinite(op.searchSince)) {
        delete op.searchSince;
        op.phaseContactAt = Game.time;
        op.lastProgress = Game.time;
    }
    const seen = op._enemyHp || (op._enemyHp = {});
    if (seen[target.id] === undefined || target.hits < seen[target.id]) op.lastProgress = Game.time;
    seen[target.id] = target.hits;
    op.lastTarget = target.id;
    op.lastEnemyHits = target.hits;
}

/** 是否停滞：搜索期按 280 / 75 tick，接战期按最近开火/掉血进展与阶段超时。 */
function stalled(op: any, rounds: any): boolean {
    const start = op.searchSince ?? op.arrived;
    if (!op.engaged || Number.isFinite(op.searchSince)) return Number.isFinite(start)
        && (Game.time - start > 280 || Game.time - (op.approachAt ?? start) > 75);
    const r = Number.isFinite(rounds) && rounds > 0 ? rounds : 30;
    const lastActivity = Math.max(op.lastProgress ?? 0, op.lastContactAt ?? 0);
    return Game.time - lastActivity > Math.max(40, r + 25)
        || Game.time - (op.phaseContactAt ?? op.engaged) > r * 5 + 60;
}

/** 不接触 kiter 的安全格：躲开近战 1~2 格，取受压最小、离目标最近的一格。 */
function noContactRangedStep(creep: any, enemies: any, target: any): any {
    const melee = enemies.filter((e: any) => e.unit.a);
    let best: any;
    let bestDamage = incomingAt(creep.pos, enemies);
    let bestRange = -1;
    for (const pos of nearbyTiles(creep)) {
        // hybrid 在 2 格外这一 tick 就能贴上来，走到 3 格可提前避掉
        if (melee.some((e: any) => range(pos, e.creep.pos) <= (e.unit.m ? 2 : 1))) continue;
        const damage = incomingAt(pos, enemies);
        const distance = range(pos, target.pos);
        if (damage > bestDamage || (damage === bestDamage && distance <= bestRange)) continue;
        best = pos;
        bestDamage = damage;
        bestRange = distance;
    }
    return best;
}

const KITER_STAGE_EDGE = 8;
const KITER_STAGE_CENTER_RANGE = 6;

function edgeDistance(pos: any): number {
    return Math.min(pos.x, pos.y, 49 - pos.x, 49 - pos.y);
}

// 仅用于「被贴身/无路可退时」判断：按最坏输出和 1.1x 回合余量估算能否站桩打死。
// 强 kiter 被边界/墙逼到角落时不应立刻放弃整场战斗（旧逻辑满血就 no-safe-kite）。
function canStandFight(creep: any, enemies: any, plan: any): boolean {
    if (!creep || !plan || !(creep.hits > 0)) return false;
    const melee = plan.kind === "melee";
    const parts = melee ? creep.getActiveBodyparts?.(ATTACK) ?? 0 : creep.getActiveBodyparts?.(RANGED_ATTACK) ?? 0;
    if (!parts) return false;
    const dps = parts * (melee ? 30 : 10);
    let enemyHp = 0;
    let enemyHeal = 0;
    let incoming = 0;
    for (const e of enemies) {
        if (!e?.unit) continue;
        enemyHp += Number.isFinite(e.unit.hp) ? e.unit.hp : 1000;
        enemyHeal += Number.isFinite(e.unit.heal) ? e.unit.heal : 0;
        incoming += (Number.isFinite(e.unit.attack) ? e.unit.attack : 0)
            + (Number.isFinite(e.unit.ranged) ? e.unit.ranged : 0);
    }
    const netDps = dps - enemyHeal;
    if (!(netDps > 0) || !(enemyHp > 0)) return false;
    const rounds = Math.ceil(enemyHp / netDps * 1.1);
    const heal = (creep.getActiveBodyparts?.(HEAL) ?? 0) * 12;
    return Math.max(0, incoming - heal) * rounds < creep.hits * 0.8;
}

function isSafeKiteStep(pos: any, enemies: any): boolean {
    return enemies.every((e: any) => !e.unit.a || range(pos, e.creep.pos) > (e.unit.m ? 2 : 1));
}

function kiteStep(creep: any, enemies: any, target: any): any {
    if (!creep || creep.fatigue || !target) return null;
    const melee = enemies.filter((e: any) => e.unit.a > 0);
    if (!melee.length) return null;
    const terrain: any = Game.map?.getRoomTerrain?.(creep.room.name);
    let best: any = null;
    let bestScore = -Infinity;
    for (const pos of nearbyTiles(creep)) {
        if (pos.x === creep.pos.x && pos.y === creep.pos.y) continue;
        let minMelee = Infinity;
        let unsafe = 0;
        for (const e of melee) {
            const gap = range(pos, e.creep.pos);
            if (gap < minMelee) minMelee = gap;
            const reach = e.unit.m ? 2 : 1;
            if (gap <= reach) unsafe += reach + 1 - gap;
        }
        if (!Number.isFinite(minMelee)) minMelee = 8;
        const targetGap = range(pos, target.pos);
        const edge = edgeDistance(pos);
        const swamp = terrain && terrain.get ? terrain.get(pos.x, pos.y) === 2 : false;
        let score = 0;
        if (unsafe) score -= 10000 * unsafe;
        score += Math.min(minMelee, 5) * 100;
        score += targetGap <= 3 ? 200 : -100 - targetGap * 10;
        score += Math.min(edge, 8) * 25;
        if (swamp) score -= 60;
        if (score > bestScore) { bestScore = score; best = pos; }
    }
    return best;
}


/** 计算远程爬当前 RA 每 tick 输出（含强化倍率）。 */
function counterRangedDps(creep: any): number {
    const table = (globalThis as any).BOOSTS?.ranged_attack || {};
    let dps = 0;
    for (const part of creep.body || []) {
        if (!part || part.type !== RANGED_ATTACK || part.hits <= 0) continue;
        const mult = part.boost && table[part.boost] && table[part.boost].rangedAttack || 1;
        dps += 10 * mult;
    }
    return dps;
}

/** 目标点 pos 受到某敌方单位范围内交叉治疗的估计（范围 1 全量，2~3 格按 rangedHeal 折算）。 */
function sustainAt(e: any, enemies: any): number {
    let sum = 0;
    for (const o of enemies) {
        if (!o.unit.h) continue;
        const d = range(o.creep.pos, e.creep.pos);
        if (d <= 1) sum += o.unit.heal;
        else if (d <= 3) sum += o.unit.heal * 0.35;
    }
    return sum;
}

/** 在射程内优先挑「最快能杀掉」的目标（扣除周围交叉治疗），跳过刚因打不动被短期拉黑的目标。 */
function counterTarget(creep: any, op: any, enemies: any, ourDps: number, maxRange: number): any {
    const inRange = enemies.filter((e: any) => range(creep.pos, e.creep.pos) <= maxRange);
    const basePool = inRange.length ? inRange : enemies;
    const bm = op._banTargets || {};
    const unbanned = basePool.filter((e: any) => !(bm[e.creep.id] > Game.time));
    const pool = unbanned.length ? unbanned : basePool;
    const cost = (e: any): number => {
        const d = range(creep.pos, e.creep.pos);
        const sus = sustainAt(e, enemies);
        const net = ourDps - sus;
        const effDps = net > ourDps * 0.12 ? net : Math.max(4, ourDps * 0.05);
        let val = e.creep.hits / effDps;
        if (net <= ourDps * 0.12) val += 60;
        return val * (e.unit.h > 0 ? 0.85 : 1) + (d > maxRange ? (d - maxRange) * 2 : 0) - (e.unit.ranged + e.unit.attack) * 0.0005;
    };
    const sorted = pool.slice().sort((a: any, b: any) => cost(a) - cost(b));
    if (!sorted.length) return null;
    const best = sorted[0];
    const cur = pool.find((e: any) => e.creep.id === op.focus);
    if (cur && range(creep.pos, cur.creep.pos) <= maxRange && inRange.length) {
        return cost(best) < cost(cur) * 0.7 ? best.creep : cur.creep;
    }
    return best.creep;
}

/** verifiedCounter 专用停滞判据：未接战 150t 无接近/接触进展才放弃；接战后按 rounds 留足窗口且无开火进展才退。 */
function counterStalled(op: any, rounds: any): boolean {
    const last = Math.max(op.lastContactAt ?? 0, op.approachAt ?? 0, op.arrived ?? 0, op.engaged ?? 0);
    if (!(last > 0)) return false;
    const limit = op.engaged ? Math.max(60, (Number.isFinite(rounds) ? rounds : 40) + 40) : 150;
    return Game.time - last > limit;
}

/** 掉血/断输出时的风筝后撤步：优先远离近战与敌方射程，边退边自疗。 */
function retreatKiteStep(creep: any, enemies: any[]): any {
    if (!creep || creep.fatigue) return null;
    const terrain: any = Game.map?.getRoomTerrain?.(creep.room.name);
    let best: any = null;
    let bestScore = -Infinity;
    for (const pos of nearbyTiles(creep)) {
        let incoming = incomingAt(pos, enemies);
        let minMelee = Infinity;
        let minDist = Infinity;
        let meleeRisk = 0;
        for (const e of enemies) {
            const gap = range(pos, e.creep.pos);
            if (gap < minDist) minDist = gap;
            if (e.unit.a > 0) {
                const reach = e.unit.m ? 2 : 1;
                if (gap <= reach) {
                    incoming += e.unit.attack * 4;
                    meleeRisk += e.unit.attack * 6;
                }
                if (gap < minMelee) minMelee = gap;
            }
        }
        if (!Number.isFinite(minMelee)) minMelee = 8;
        const edge = edgeDistance(pos);
        const swamp = terrain && terrain.get ? terrain.get(pos.x, pos.y) === 2 : false;
        let score = -incoming * 12 + Math.min(minDist, 7) * 35
            + Math.min(minMelee, 7) * 55 + Math.min(edge, 4) * 8 - meleeRisk;
        if (swamp) score -= 25;
        if (pos.x === creep.pos.x && pos.y === creep.pos.y) score += 15;
        if (score > bestScore) { bestScore = score; best = pos; }
    }
    if (!best || (best.x === creep.pos.x && best.y === creep.pos.y)) return null;
    return best;
}

/** 验证反击远程单体：正常 3 格风筝（不主动贴身）；吃压/掉输出时先远离+自疗，恢复后再打。 */
function fightCounterRanged(creep: any, task: any, op: any, plan: any, enemies: any): any {
    const dNow = Math.min(...enemies.map((e: any) => range(creep.pos, e.creep.pos)));
    if (!Number.isFinite(op.approachRange) || dNow < op.approachRange - 0.5) {
        op.approachRange = dNow;
        op.approachAt = Game.time;
    }
    const activeRa = creep.getActiveBodyparts(RANGED_ATTACK);
    op._raMax = Math.max(op._raMax || 0, activeRa);
    const hpRatio = creep.hitsMax > 0 ? creep.hits / creep.hitsMax : 0;
    const healRate = healPowerOf(creep);
    const incomingNow = incomingAt(creep.pos, enemies);
    const lostRa = activeRa < op._raMax;
    if (!op._kiteHeal && (hpRatio < 0.85 || lostRa || (hpRatio < 0.99 && incomingNow > healRate))) {
        op._kiteHeal = true;
    }
    if (op._kiteHeal && hpRatio >= 0.95 && !lostRa && activeRa > 0
        && (incomingNow <= healRate || hpRatio >= 0.99)) {
        delete op._kiteHeal;
    }
    if (hpRatio < 0.45 || counterStalled(op, plan.rounds)) {
        finish(op, "retreated");
        return recycle(creep, task, true);
    }
    if (healParts(creep)) creep.heal(creep);
    // 当前集火目标持续 18 tick 无净掉血：拉黑 60 tick 并立刻换下一个目标（每个新目标给足连续 18 tick，绝不两目标来回跳）
    const curFocusObj = op.focus ? enemies.find((e: any) => e.creep.id === op.focus)?.creep : null;
    if (curFocusObj && range(creep.pos, curFocusObj.pos) <= 3) {
        if (op._trackFocusId !== curFocusObj.id || curFocusObj.hits < (op._trackFocusHp ?? Infinity)) {
            op._trackFocusId = curFocusObj.id;
            op._trackFocusHp = curFocusObj.hits;
            op._trackFocusAt = Game.time;
        }
        const baseT = op._trackFocusAt ?? op.arrived ?? Game.time;
        if (Game.time - baseT > 18) {
            const bm = op._banTargets || (op._banTargets = {});
            bm[curFocusObj.id] = Game.time + 60;
            op.focus = undefined;
            op._trackFocusId = undefined;
            op._trackFocusAt = undefined;
        }
    }
    const target = counterTarget(creep, op, enemies, counterRangedDps(creep), 3);
    if (!target) return recycle(creep, task, false);
    op.focus = target.id;
    if (activeRa > 0 && range(creep.pos, target.pos) <= 3) {
        if (creep.rangedAttack(target) === OK) contact(op, target);
    }
    // 掉血/断输出：先远离战场并自疗，恢复到安全状态再回去输出，而不是硬换到没武器。
    if (op._kiteHeal) {
        const step = retreatKiteStep(creep, enemies);
        if (step) moveOne(creep, step);
        return;
    }
    // 超射程接近用 PathFinder 全局绕墙：E33S29 这类 800+ 墙格迷宫里 3×3 贪心 Chebyshev 步会卡进墙凹角，
    // approachRange 150t 不变导致满血 counterStalled 误判 retreated。
    if (range(creep.pos, target.pos) > 3) {
        if (!creep.fatigue) creep.moveTo(target, { range: 3, maxRooms: 1, reusePath: 2, ignoreCreeps: false });
        return;
    }
    const options = nearbyTiles(creep);
    if (options.length <= 1) return;
    let best = creep.pos;
    let bestScore = Infinity;
    for (const pos of options) {
        let risk = incomingAt(pos, enemies) * 5;
        for (const e of enemies) {
            if (e.unit.a > 0) {
                const gap = range(pos, e.creep.pos);
                const reach = e.unit.m ? 2 : 1;
                if (gap <= reach) risk += e.unit.attack * 10;
                else if (gap <= 2) risk += e.unit.attack * 2;
            }
        }
        const dT = range(pos, target.pos);
        // 正常风筝：保持 3 格射程，不主动贴身（旧逻辑更喜欢 dT 更小，会自己走进近战/集火）
        risk += Math.abs(dT - 3) * 80;
        if (dT > 3) risk += 500 + (dT - 3) * 80;
        const edge = edgeDistance(pos);
        if (edge < 5) risk += (5 - edge) * 40;
        if (pos === creep.pos) risk -= 10;
        if (risk < bestScore) { bestScore = risk; best = pos; }
    }
    if (best !== creep.pos) moveOne(creep, best);
}

/** 验证反击近战单体：贴身集火目标（优先奶妈/低血），不因残敌纯远程就提前放弃已接战的胜局。 */
function fightCounterMelee(creep: any, task: any, op: any, plan: any, enemies: any): any {
    const dmNow = Math.min(...enemies.map((e: any) => range(creep.pos, e.creep.pos)));
    if (!Number.isFinite(op.approachRange) || dmNow < op.approachRange - 0.5) {
        op.approachRange = dmNow;
        op.approachAt = Game.time;
    }
    const activeAtt = creep.getActiveBodyparts(ATTACK);
    op._noWeaponTicks = activeAtt > 0 ? 0 : (op._noWeaponTicks || 0) + 1;
    if (op.lowest < 0.35 || op._noWeaponTicks >= 8 || counterStalled(op, plan.rounds)) {
        finish(op, "retreated");
        return recycle(creep, task, true);
    }
    const adjacent = enemies.filter((e: any) => range(creep.pos, e.creep.pos) === 1)
        .sort((a: any, b: any) => (a.unit.h > 0 ? 0 : 1) - (b.unit.h > 0 ? 0 : 1) || a.creep.hits - b.creep.hits);
    if (adjacent.length && activeAtt > 0) {
        const hit = adjacent[0].creep;
        if (creep.attack(hit) === OK) contact(op, hit);
        return;
    }
    if (healParts(creep) && creep.hits < creep.hitsMax) creep.heal(creep);
    const target = enemies.slice().sort((a: any, b: any) => range(creep.pos, a.creep.pos) - range(creep.pos, b.creep.pos) || a.creep.hits - b.creep.hits)[0]?.creep;
    if (!target) return recycle(creep, task, false);
    op.focus = target.id;
    // 未贴身用 PathFinder 绕墙贴脸（不用 3×3 贪心 Chebyshev 步，防墙凹角/走廊卡死满血撤退）。
    if (!creep.fatigue) creep.moveTo(target, { range: 1, maxRooms: 1, reusePath: 2, ignoreCreeps: false });
}

/** 单体作战：近战贴脸、kiter 保持距离；掉血/断部件/停滞就撤退。 */
function fightSingle(creep: any, task: any, op: any, plan: any, enemies: any): any {
    if (plan.verifiedCounter) return plan.kind === "melee"
        ? fightCounterMelee(creep, task, op, plan, enemies)
        : fightCounterRanged(creep, task, op, plan, enemies);
    if (plan.kind === "ranged" && plan.allowContact === false
        && enemies.some((e: any) => e.unit.a && range(creep.pos, e.creep.pos) <= 1)
        && !canStandFight(creep, enemies, plan)) {
        // 真被近战贴到：横向走一格买不到距离（对方同 tick 会跟上）
        finish(op, "melee-reached");
        return retreatNoContact(creep, task, op, enemies);
    }
    // Melee can kill the incoming hybrid before chasing its passive escorts.
    const fighter = (plan.key === "light-wave-melee" || plan.key === "general-melee-unboosted") && enemies.find((e: any) => e.unit.a);
    const target = fighter ? fighter.creep : focus(op, creep, enemies);
    const maxRange = plan.kind === "melee" ? 1 : 3;
    const d = range(creep.pos, target.pos);
    // 无路沼泽一格要 5 tick：按「真的没有进展」判停，而不是只看进房时长
    if (op.lastTarget && !enemies.some((e: any) => e.creep.id === op.lastTarget)) {
        // 第一只远程已死，找剩下那只是移动而不是对着尸体停滞
        op.searchSince = Game.time;
        delete op.lastTarget;
        delete op.approachRange;
        delete op.approachAt;
    }
    if ((!op.engaged || Number.isFinite(op.searchSince)) && d < (op.approachRange ?? Infinity)) {
        op.approachRange = d;
        op.approachAt = Game.time;
    }
    if (op.lowest < 0.35 || !creep.getActiveBodyparts(plan.kind === "melee" ? ATTACK : RANGED_ATTACK)
        || stalled(op, plan.rounds)) {
        finish(op, "retreated");
        return recycle(creep, task, true);
    }
    if (plan.kind === "melee") {
        // A wounded hybrid loses ATTACK before its last MOVE. Finish adjacent
        // survivors and chase passive medics, but don't chase a mobile ranger.
        if (!enemies.some((e: any) => e.unit.a) && enemies.some((e: any) => e.unit.r && e.unit.m)
            && !enemies.some((e: any) => range(creep.pos, e.creep.pos) === 1)) {
            finish(op, "target-now-kites");
            return recycle(creep, task, true);
        }
        const adjacent = d === 1 ? target : enemies.find((e: any) => range(creep.pos, e.creep.pos) === 1)?.creep;
        if (adjacent) {
            if (creep.attack(adjacent) === OK) contact(op, adjacent);
            if (fighter && d > 1) creep.moveTo(target, { range: 1, maxRooms: 1, reusePath: 2 });
            else if (!enemies.some((e: any) => e.unit.a) && edgeDistance(adjacent.pos) > 0)
                moveOne(creep, adjacent.pos);
            return; // ATTACK 与 HEAL 冲突
        }
        if (healParts(creep) && creep.hits < creep.hitsMax) creep.heal(creep);
        creep.moveTo(target, { range: 1, maxRooms: 1, reusePath: 4 });
        return;
    }
    if (plan.chaseRanged) {
        if (healParts(creep)) creep.heal(creep);
        const attackers = enemies.filter((e: any) => e.unit.a > 0 || e.unit.r > 0);
        const pool = (attackers.length ? attackers : enemies).slice().sort((a: any, b: any) => {
            const aIn3 = range(creep.pos, a.creep.pos) <= 3 ? 0 : 1;
            const bIn3 = range(creep.pos, b.creep.pos) <= 3 ? 0 : 1;
            if (aIn3 !== bIn3) return aIn3 - bIn3;
            if (a.creep.hits !== b.creep.hits) return a.creep.hits - b.creep.hits;
            return range(creep.pos, a.creep.pos) - range(creep.pos, b.creep.pos);
        });
        const aim = pool[0].creep;
        const aimDist = range(creep.pos, aim.pos);
        if (aimDist <= 3) {
            if (creep.rangedAttack(aim) === OK) contact(op, aim);
        } else {
            const in3 = enemies.filter((e: any) => range(creep.pos, e.creep.pos) <= 3)
                .sort((a: any, b: any) => a.creep.hits - b.creep.hits);
            if (in3.length && creep.rangedAttack(in3[0].creep) === OK) contact(op, in3[0].creep);
        }
        if (aimDist > 2) creep.moveTo(aim, { range: 2, maxRooms: 1, reusePath: 1 });
        return;
    }
    const melee = plan.allowContact === false ? enemies.filter((e: any) => e.unit.a > 0) : [];
    const nearestMelee = melee.length ? Math.min(...melee.map((e: any) => range(creep.pos, e.creep.pos))) : Infinity;
    if (melee.length && nearestMelee > 3 && !creep.fatigue
        && edgeDistance(creep.pos) < KITER_STAGE_EDGE) {
        // 不从房间边格/死角接战：先在边缘安全距离外走进内圈，再开始风筝。
        if (healParts(creep)) creep.heal(creep);
        if (d <= maxRange && creep.rangedAttack(target) === OK) contact(op, target);
        if (creep.moveTo(new RoomPosition(25, 25, creep.room.name),
            { range: KITER_STAGE_CENTER_RANGE, maxRooms: 1, reusePath: 4 }) !== -2) return;
    }
    if (healParts(creep)) creep.heal(creep); // RA 与直接 HEAL 互不影响
    if (d <= maxRange && creep.rangedAttack(target) === OK) contact(op, target);
    if (plan.key === "light-wave-ranged") {
        if (d > 3 || !edgeDistance(creep.pos)) creep.moveTo(target, { range: 2, maxRooms: 1, reusePath: 3 });
        return;
    }
    if (plan.allowContact === false && melee.length) {
        const shouldKite = nearestMelee <= 3 || edgeDistance(creep.pos) < KITER_STAGE_EDGE;
        if (shouldKite) {
            const safer = creep.fatigue ? null : kiteStep(creep, enemies, target);
            if (safer && isSafeKiteStep(safer, enemies)) return moveOne(creep, safer);
            if (canStandFight(creep, enemies, plan)) {
                if (d > maxRange) creep.moveTo(target, { range: 3, maxRooms: 1, reusePath: 4 });
                return;
            }
            finish(op, "no-safe-kite");
            return retreatNoContact(creep, task, op, enemies);
        }
    }
    const meleeNear = enemies.some((e: any) => e.unit.a && range(creep.pos, e.creep.pos) <= 2);
    if (meleeNear) {
        if (!plan.allowContact) {
            if (canStandFight(creep, enemies, plan)) {
                if (d > maxRange) creep.moveTo(target, { range: 3, maxRooms: 1, reusePath: 4 });
                return;
            }
            const safer = noContactRangedStep(creep, enemies, target);
            if (safer) return moveOne(creep, safer);
            finish(op, "no-safe-kite");
            return retreatNoContact(creep, task, op, enemies);
        }
        const safer = nearbyTiles(creep).sort((a: any, b: any) => incomingAt(a, enemies) - incomingAt(b, enemies)
            || range(b, target.pos) - range(a, target.pos))[0];
        if (safer && incomingAt(safer, enemies) < incomingAt(creep.pos, enemies)) moveOne(creep, safer);
    } else if (d > maxRange) creep.moveTo(target, { range: 3, maxRooms: 1, reusePath: 4 });
}

/**
 * 双人阵型选位（每 op 每 tick 缓存）：前后相邻、前手能打到 3 格、后手在伤害范围外，
 * 总受压还要小于双方 HEAL 覆盖。被逼角/疲劳/掉血导致无解时返回 null。
 */
function pairMotion(op: any, front: any, rear: any, enemies: any, target: any): any {
    const game: any = Game;
    const cache: any = game._outerInvaderPairMotion || (game._outerInvaderPairMotion = {});
    if (Object.prototype.hasOwnProperty.call(cache, op.id)) return cache[op.id];
    const cover = 12 * (healParts(front) + healParts(rear));
    // 后手留在伤害范围外，两人都能把直接 HEAL 给前手；被逼角/疲劳/掉血就撤。
    // 带 MOVE 的攻击者在同一 tick 能多进一格，所以要多留那一格；纯远程不会冲。
    const safeRear = (pos: any): any => enemies.every((e: any) => {
        const minimum = e.unit.r ? 4 : e.unit.a ? 3 : 1;
        return range(pos, e.creep.pos) >= minimum + (e.unit.a && e.unit.m ? 1 : 0);
    });
    const safeFront = (pos: any): any => enemies.every((e: any) => !e.unit.a || range(pos, e.creep.pos) >= (e.unit.m ? 4 : 3))
        && incomingAt(pos, enemies) < cover;
    const atShot = range(front.pos, target.pos) === 3;
    if (atShot && safeFront(front.pos) && safeRear(rear.pos)
        && !enemies.some((e: any) => e.unit.a && range(front.pos, e.creep.pos) <= 3)) {
        return cache[op.id] = [front.pos, rear.pos];
    }
    let best: any;
    let score = Infinity;
    const terrain = Game.map.getRoomTerrain?.(front.room.name);
    const swamp = (pos: any): number => terrain?.get(pos.x, pos.y) === 2 ? 3 : 0;
    const frontTiles = nearbyTiles(front, rear);
    const rearTiles = nearbyTiles(rear, front);
    for (const a of frontTiles) {
        for (const b of rearTiles) {
            if (range(a, b) !== 1 || !safeRear(b) || !safeFront(a)) continue;
            if (range(a, rear.pos) === 0 && range(b, front.pos) === 0) continue;
            const shot = range(a, target.pos);
            const pressure = enemies.some((e: any) => e.unit.a && range(a, e.creep.pos) <= 3);
            const value = Math.abs(shot - 3) * 10 + (pressure ? 4 : 0)
                + range(a, front.pos) * (1 + swamp(a)) + range(b, rear.pos) * (1 + swamp(b));
            if (value < score) {
                score = value;
                best = [a, b];
            }
        }
    }
    return cache[op.id] = best || null;
}

/** 双人战斗：先校验阵型是否还成立（掉血/治疗覆盖/停滞），再按 pairMotion 移动并集中输出。 */
function fightPair(creep: any, task: any, op: any, mates: any, enemies: any): any {
    const [front, rear] = mates;
    const target = focus(op, front, enemies);
    const touching = range(front.pos, rear.pos) === 1;
    const currentIn = incomingAt(front.pos, enemies);
    const rearIn = incomingAt(rear.pos, enemies);
    // 前手掉血会让可用 HEAL 下降：下轮齐射前已经盖不住就不要继续扛
    const frontHeal = 12 * healParts(front);
    const rearHeal = 12 * healParts(rear);
    const cover = frontHeal + rearHeal;
    if (op.lowest < 0.60 || Math.max(currentIn, rearIn) >= cover
        || (rearIn && currentIn && (rearIn > rearHeal || currentIn > frontHeal))
        || stalled(op, op.choice.plan.rounds)) {
        finish(op, "formation-broken");
        return recycle(creep, task, true);
    }
    const order = touching && pairMotion(op, front, rear, enemies, target);
    if (!order) {
        if (currentIn || rearIn || (op.engaged && touching)) {
            finish(op, "no-safe-formation");
            return recycle(creep, task, true);
        }
        // 安全处重整队形；后手绝不追进敌方射程
        if (creep === rear && !touching && range(rear.pos, front.pos) > 1)
            return rear.moveTo(front, { range: 1, maxRooms: 1, reusePath: 4 });
        if (creep === front && touching && !op.engaged) {
            op.waitFormation ??= Game.time;
            if (Game.time - op.waitFormation > 10) finish(op, "no-safe-formation");
        }
        return;
    }
    delete op.waitFormation;
    const patient = currentIn && rearIn ? creep
        : rearIn || rear.hits < rear.hitsMax && !currentIn ? rear : front;
    if (healParts(creep)) creep.heal(patient);
    if (range(creep.pos, target.pos) <= 3 && creep.rangedAttack(target) === OK) contact(op, target);
    moveOne(creep, order[creep === front ? 0 : 1]);
}

/** 行军阶段：双人不齐时后手追前手、前手在房内等；都在房内且已相邻就继续走位。 */
function approach(creep: any, task: any, mates: any, plan?: any): any {
    if (mates.length < 2) {
        if (plan?.kind === "ranged" && plan.allowContact === false) {
            const route = safeEntryPos(creep, task.roomName);
            if (route) {
                if (creep.pos.x === route.exit.x && creep.pos.y === route.exit.y
                    && creep.pos.roomName === route.exit.roomName) {
                    creep.move(route.dir);
                    return;
                }
                if (creep.moveTo(route.exit, { range: 0, maxRooms: 1, reusePath: 4 }) !== -2) return;
            }
        }
        if (marchToRoom(creep, task)) return;
        return moveRoom(creep, task.roomName);
    }
    const [front, rear] = mates;
    if (!sameRoom(front, rear)) {
        if (creep === rear) {
            if (front.room.name === task.roomName && marchToRoom(rear, task)) return;
            return moveRoom(rear, front.room.name);
        }
        if (creep.pos.x === 0 || creep.pos.x === 49 || creep.pos.y === 0 || creep.pos.y === 49)
            return creep.moveTo(new RoomPosition(Math.max(1, Math.min(48, creep.pos.x)),
                Math.max(1, Math.min(48, creep.pos.y)), creep.room.name), { range: 0, maxRooms: 1 });
        return;
    }
    if (creep === front && range(front.pos, rear.pos) === 1) {
        if (marchToRoom(front, task)) return;
        return moveRoom(front, task.roomName);
    }
    if (creep === rear) return rear.moveTo(front, { range: front.fatigue ? 1 : 0, reusePath: 3 });
}

/** 防守爬主循环（ROLE）：校验 op/情报/编成后行军、接战，掉队或该退时回收。 */
function run(creep: any, task: any): any {
    const op = Memory.rooms[task.roomName]?.outerInvaderOperation;
    const order = task.outerInvaderOrder;
    const atMine = creep.room.name === task.roomName;
    const intel = atMine ? observe(creep.room) : Memory.rooms[task.roomName]?.outerInvaderIntel;
    // 不在当前订单编制里的 defenser（打完驻守的、被替换的）：矿房内遇新危险就直接打，
    // 没危险就地驻守（让开道路）——不离开、不回收。
    const activeMember = op && order && op.id === order.id
        && Array.isArray(op.names) && op.names.includes(creep.name);
    if (atMine && !activeMember) {
        if (isBoostedDefender(creep) && !liveInvaderDanger(creep.room)) return recycle(creep, task, false);
        engageOrGarrison(creep, task);
        return;
    }
    if (!op || op.id !== order.id) {
        return backToGarrisonOrRecycle(creep, task);
    }
    if (!op.engaged && creep.memory?.boostDoneTime !== Game.time && !hasRequiredBoosts(creep)) {
        finish(op, "boost-incomplete");
        return recycle(creep, task, false);
    }
    if (hasUnclearedGroup(intel, atMine)
        && !((testedGroup(intel) && testedGroupPlan(op.choice?.plan, intel))
            || liveGroupStillCovered(op, intel))) {
        finish(op, "group-hold");
        return recycle(creep, task, true);
    }
    if (atMine && (!intel || !intel.unknown && !intel.mixed && intel.units.length === 0)) {
        // 用户 2026-12-20：强化的防守爬清场后必须立刻回主房 directRecycle，绝不驻守消耗 TTL/化合物。
        if (isBoostedDefender(creep)) return recycle(creep, task, false);
        // 胜利后原地驻守，不回收、不离开房间；驻守必须找得到不堵路的站位，找不到就回收；
        // 只原地治疗，不追伤员（追人会一直移动）。
        // 用户 2026-12-06（E52S26）：房里还有已部署的低级 core 时先拆它。
        if (strikeIdleCore(creep)) return;
        healInPlace(creep);
        if (!garrison(creep)) recycle(creep, task, false);
        return;
    }
    if (op.result) {
        if (atMine && (op.result === "melee-reached" || op.result === "no-safe-kite")
            && op.choice?.plan?.kind === "ranged" && op.choice.plan.allowContact === false) {
            return retreatNoContact(creep, task, op);
        }
        return backToGarrisonOrRecycle(creep, task);
    }
    const until = refreshDeadline(op, intel);
    if (until === null || Game.time >= until) {
        finish(op, intel?.mixed ? "mixed-threat" : until === null ? "intel-unavailable" : "intel-expired");
        return backToGarrisonOrRecycle(creep, task);
    }
    const plan = op.choice?.plan;
    if (!plan) return backToGarrisonOrRecycle(creep, task);
    // 敌方攻/远/奶或强化高于选型时的记录 → 方案不再成立
    if (atMine && op.choice.rated && intel.units.some((u: any) => u && op.choice.rated.some((r: any) =>
        r.id === u.id && (u.attack > r.attack || u.ranged > r.ranged || u.heal > r.heal
            || u.boosts.some((boost: any) => !r.boosts.includes(boost)))))) {
        finish(op, "enemy-recovered");
        return recycle(creep, task, true);
    }
    const mates = op.names.map((n: any) => Game.creeps[n]);
    if (mates.some((c: any) => !c)) {
        if (op.lastSpawn === Game.time) return;
        finish(op, "member-lost");
        return backToGarrisonOrRecycle(creep, task);
    }
    if (mates.length < order.size || mates.some((c: any) => c.spawning)) return;
    if (!atMine) return approach(creep, task, mates, plan);
    if (mates.some((c: any) => c.room.name !== task.roomName)) {
        if (incomingAt(creep.pos, hostileCreeps(creep.room).filter(isInvader)
            .map((c: any) => ({ creep: c, unit: OuterInvaderPlan.profile(c) }))
            .filter((e: any) => dangerous(e.unit)))) {
            finish(op, "contact-before-assembly");
            return recycle(creep, task, true);
        }
        return approach(creep, task, mates, plan);
    }
    // A ranged unit may already be in firing range on the arrival tile.
    // Keep its shot and heal, but reserve the final move intent for entry.
    const entering = plan.kind === "ranged" && mates.length === 1 && edgeDistance(creep.pos) === 0;
    op.arrived ??= Game.time;
    op.lowest = Math.min(op.lowest ?? 1, ...mates.map((c: any) => c.hits / c.hitsMax));
    const units = new Map<string, any>(intel.units.filter(Boolean).map((u: any) => [u.id, u]));
    const enemies = hostileCreeps(creep.room).filter((c: any) => units.has(c.id))
        .map((c: any) => ({ creep: c, unit: units.get(c.id) }));
    if (!enemies.length) {
        // 目标从 Intel 里消失但还没触发清场分支：驻守，不原地发愣也不离开。
        tryGarrison(creep, task);
        return;
    }
    if (plan.kind === "pair") return fightPair(creep, task, op, mates, enemies);
    const action = fightSingle(creep, task, op, plan, enemies);
    if (entering && !op.result && !creep.fatigue) {
        const inside = nearbyTiles(creep).slice(1).sort((a, b) => incomingAt(a, enemies) - incomingAt(b, enemies));
        if (inside.length) moveOne(creep, inside[0]);
    }
    return action;
}

/** 侦察爬主循环（SCOUT）：tripwire 模式只守入口；一次性侦察完成任务立即自杀，不回主房 recycle。 */
(Creep.prototype as any).outerInvaderScout = function (this: any): any {
    const task = this.lastTask();
    const room = Game.rooms[task.roomName];
    // 兼容旧任务上遗留的 keeperReturning 标记：不再走回主房回收，直接就地自尽。
    if (task.keeperReturning) {
        const home = Memory.rooms[task.home];
        if (home?.outerInvaderScout === this.name) delete home.outerInvaderScout;
        return this.suicide();
    }
    if (task.garrisonTripwire) {
        const cfg = global.CrossShardGarrison?.config(task.home);
        const report = room && global.CrossShardGarrison?.reportTripwire(room, task.home);
        if (!cfg || cfg.active === false || (!room && Game.time >= task.arriveBy)) task.tripwireReturning = true;
        if (this.room.name === task.roomName && report?.enemies.some((e: any) => (e.attack || e.ranged)
            && Math.max(Math.abs(this.pos.x - e.x), Math.abs(this.pos.y - e.y)) <= 6)) task.tripwireReturning = true;
        if (task.tripwireReturning) {
            // 守望结束/取消后不跑回主房 recycle，当场释放登记并自杀。
            const home = Memory.rooms[task.home];
            if (home?.outerInvaderScout === this.name) delete home.outerInvaderScout;
            return this.suicide();
        }
        if (this.room.name !== task.roomName) return moveRoom(this, task.roomName);
        // 只在入口附近保视野，不因接触往深处压；tripwire 不是经济侦察，也不登记外矿
        const { x, y } = this.pos;
        if (x === 0 || y === 0 || x === 49 || y === 49) {
            const inside = new RoomPosition(Math.max(1, Math.min(48, x)), Math.max(1, Math.min(48, y)), room.name);
            this.moveTo(inside, { range: 0, maxRooms: 1, reusePath: 2 });
        }
        return;
    }
    if (room || Game.time >= task.arriveBy) {
        if (room) {
            if (!Memory.rooms[room.name]?.stationSources) global.ManagerRooms?.refreshRoom?.(room);
            StationSources.outerInvaderCount(room);
            observe(room);
        }
        const home = Memory.rooms[task.home];
        if (home?.outerInvaderScout === this.name) delete home.outerInvaderScout;
        // 一次性情报已入库（或到达窗口过期），包括无防守需求的中九/Keeper Lair 房：一律就地自杀，不回程 recycle。
        return this.suicide();
    }
    return moveRoom(this, task.roomName);
};

/** 对外接口（挂 global.OuterInvaderDefense，与 JS 版同名）。 */
const pro: any = {
    /** 观测并缓存单房情报。 */
    observe,
    /** 是否需要派侦察。 */
    needsScout,
    /** 无视野房间的结算。 */
    settleAbsent,
    /** 派发防守爬。 */
    dispatch,
    /** 传统（计数型）派发是否仍有效。 */
    guardLegacy,
    /** 防守爬主循环。 */
    run,
    /** 回收（旧接口名，sources 仍在调 retireLegacy）。 */
    retireLegacy: recycle,
    /** 模拟字典只读视图（诊断/单测核对用）。 */
    simDict: () => OIP_SIM_DICT,
    /** defenser 体部件顺序规整（近战 MOVE 最前，远程 MOVE 在 RA 后）。 */
    orderBody: orderDefenseBody,
    /** 改序后多环境模拟验证通过的候选表（只读核对用）。 */
    orderVerifiedDict: () => OIP_ORDERED_VERIFIED,
};

global.OuterInvaderDefense = pro;

export { pro as outerInvaderDefense };
