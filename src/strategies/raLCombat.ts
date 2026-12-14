/**
 * raL1–6 小队协同（原 modules/strategy_raLCombat.js，global.RaLCombat）。
 *
 * 提供三件事：集火目标（volley）、队友治疗、房内敌情缓存。
 *  · raL1–5 共用 raL1 任务；raL6 只有在授权岗位（RaL6Keeper.isPosted）才算成员；
 *  · 集火至少要两名射手能打到同一目标才齐射，避免各自为战；
 *  · 治疗只奶满血队友（受伤的 raL 保留自愈），且近战贴身/被塔火力覆盖时不打断输出。
 */

const gap = (a: any, b: any): number => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
const active = (c: any, type: BodyPartConstant): boolean => !!(c.body && c.body.some((p: any) => p.type === type && p.hits > 0));
const activeTask = (c: any): any => {
    const tasks = c.memory?.tasks;
    return !c.spawning && tasks?.length === 1 ? tasks[0] : undefined;
};

/** 房内 raL 成员快照（每 tick 缓存到 room 对象）。 */
function state(room: any): any {
    if (room._raLCombat?.tick === Game.time) return room._raLCombat;
    const members: any[] = [];
    for (const c of room.find(FIND_MY_CREEPS)) {
        if (c.room.name !== room.name) continue;
        const task = activeTask(c);
        const keeper = task?.taskName === "raL6Keeper";
        if (keeper ? !global.RaL6Keeper?.isPosted(c) : task?.taskName !== "raL1" || !Game.flags[task.id]) continue;
        members.push({ c, keeper, ranged: active(c, RANGED_ATTACK), melee: active(c, ATTACK), heal: active(c, HEAL) });
    }
    return (room._raLCombat = { tick: Game.time, members });
}

function hostiles(room: any): any[] {
    const s = state(room);
    return (s.hostiles ??= room.find(FIND_HOSTILE_CREEPS));
}

/**
 * 选出本 tick 的齐射目标（每 tick 缓存到 state.volley）。
 * 目标筛选：未在孵化、非友军白名单、不在 rampart 覆盖下；射手需在射程内，
 * raL6 还要过 RaL6Keeper.canShoot；手动指定目标（global.raL1Target）时禁用 raL1 自动分配。
 */
function focus(c: any): any {
    const room = c.room;
    const s = state(room);
    if (s.members.length < 2) return undefined;
    if (!s.volley) {
        const enemies = hostiles(room);
        const manual = global.raL1Target && (Game.getObjectById(global.raL1Target) as any)?.pos?.roomName === room.name;
        const candidates: any[] = [];
        for (const enemy of enemies) {
            if (enemy.spawning || enemy.owner?.username === "lp136" || enemy.pos.coverRampart?.()) continue;
            const shooters = s.members.filter((m: any) => {
                const d = gap(m.c.pos, enemy.pos);
                if (!(m.ranged && d <= 3) && !(m.melee && d <= 1)) return false;
                return m.keeper ? global.RaL6Keeper.canShoot(m.c, enemy, enemies) : !manual;
            });
            if (shooters.length < 2) continue;
            const { power, volleyScore } = WarDamageCal;
            const raw = shooters.reduce((sum: number, m: any) => {
                const p = power(m.c);
                return sum + (p.ranged || p.melee);
            }, 0);
            const score = volleyScore(enemy, raw, enemies);
            candidates.push({ target: enemy, shooters, score });
        }
        // Preserve the largest reachable volley within the same class.
        candidates.sort((a, b) => Number(b.score > 0) - Number(a.score > 0)
            || b.shooters.length - a.shooters.length || b.score - a.score
            || a.target.hits - b.target.hits
            || String(a.target.id ?? a.target.name).localeCompare(String(b.target.id ?? b.target.name)));
        s.volley = candidates[0] || { shooters: [] };
    }
    return s.volley.shooters.some((m: any) => m.c === c) ? s.volley.target : undefined;
}

/**
 * 给受伤最重的队友治疗（自己受伤时返回 false，保留自愈）。
 * 近战贴身或处于敌方塔火力范围时不奶队友，避免 HEAL 意图取消自家 ATTACK。
 */
function healAlly(c: any): boolean {
    if (c.hits < c.hitsMax) return false; // retain each raL's self-heal when wounded
    const room = c.room;
    const s = state(room);
    if (s.members.length < 2) return false;
    const own = s.members.find((m: any) => m.c === c);
    if (!own?.heal) return false;
    let patient: any;
    let distance = 0;
    let missing = 0;
    for (const m of s.members) {
        if (m.c === c) continue;
        const d = gap(c.pos, m.c.pos);
        const deficit = m.c.hitsMax - m.c.hits;
        if (d <= 3 && (deficit > missing || (deficit === missing && deficit > 0 && d < distance))) {
            patient = m.c;
            distance = d;
            missing = deficit;
        }
    }
    if (!patient) return false;
    // A healthy raL under fire still pre-heals itself; a melee unit in contact
    // must not cancel its own ATTACK with an ally HEAL intent.
    if (room.controller?.owner && !room.controller.my && room.tower?.length) return false;
    if (hostiles(room).some((e: any) => {
        const d = gap(c.pos, e.pos);
        return (own.melee && d <= 1) || (active(e, RANGED_ATTACK) && d <= 4) || (active(e, ATTACK) && d <= 2);
    })) return false;
    return (distance <= 1 ? c.heal(patient) : c.rangedHeal(patient)) === OK;
}

global.RaLCombat = { focus, healAlly, hostiles };

export { focus as raLFocus, healAlly as raLHealAlly, hostiles as raLHostiles };
