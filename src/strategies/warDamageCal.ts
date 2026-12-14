/**
 * 战斗伤害计算工具（原 modules/war_damageCal.js，global.WarDamageCal）。
 *
 * 提供 TOUGH 减伤（afterTough）、按需缓存的战力快照（power）、
 * 齐射目标评分（volleyScore）、塔强化倍率（towerMultiplier），
 * 以及破防所需伤害与塔伤害曲线。
 */

/**
 * 打死一只敌人需要多高的**每 tick 伤害**：把它的血（含 TOUGH 额外血量）摊到
 * BREAK_TICKS 个 tick 上，再叠加它每 tick 能奶回来的量。
 *
 * BREAK_TICKS=12 是标定值：source keeper 约 5000 血 + 17 个 TOUGH（1700），
 * 算出来 559/tick，对应 19 个 ATTACK 部件；加上抗压部件后落在 50 部件上限内，
 * 与手工调好的 {ATTACK:22, HEAL:11, MOVE:17} 一致。
 */
const BREAK_TICKS = 12;

// Engine damage is aggregated before TOUGH. Round the total reduction once,
// preserving overflow (same-tick healing can save a unit below zero HP).
function afterTough(creep: any, raw: number, hits?: number): number {
    let remaining = raw;
    let reduction = 0;
    const body: any[] = creep.body || [];
    for (let i = 0; i < body.length && remaining > 0; i++) {
        const part = body[i];
        const hp = hits === undefined ? part.hits
            : Math.min(100, hits - 100 * (body.length - i - 1));
        if (!(hp > 0)) continue;
        const ratio = part.type === "tough" && part.boost
            ? (global as any).BOOSTS?.tough?.[part.boost]?.damage || 1 : 1;
        const used = Math.min(remaining, hp / ratio);
        reduction += used * (1 - ratio);
        remaining -= used;
    }
    return Math.max(0, raw - Math.round(reduction));
}

// Invert the same ordered armor model for the path cost matrix. Do not
// assume that a destroyed TOUGH part can absorb the next tower volley.
function rawHealCapacity(c: any, heal: number): number {
    let raw = 0;
    for (const p of c.body || []) {
        if (heal <= 0) break;
        if (!(p.hits > 0)) continue;
        const used = Math.min(heal, p.hits);
        raw += used / (p.type === "tough" && p.boost
            ? (global as any).BOOSTS?.tough?.[p.boost]?.damage || 1 : 1);
        heal -= used;
    }
    return raw + heal;
}

// No persistent Memory. Each visible combatant is counted once per tick.
function power(c: any): any {
    if (c._combatPower?.tick === Game.time) return c._combatPower;
    const result: any = { tick: Game.time, melee: 0, ranged: 0, heal: 0, rangedHeal: 0, work: 0 };
    for (const part of c.body || []) {
        if (!(part.hits > 0)) continue;
        const b: any = part.boost ? (global as any).BOOSTS?.[part.type]?.[part.boost] : undefined;
        switch (part.type) {
            case "attack": result.melee += ATTACK_POWER * (b?.attack || 1); break;
            case "ranged_attack": result.ranged += RANGED_ATTACK_POWER * (b?.rangedAttack || 1); break;
            case "work": result.work += DISMANTLE_POWER * (b?.dismantle || 1); break;
            case "heal":
                result.heal += HEAL_POWER * (b?.heal || 1);
                result.rangedHeal += RANGED_HEAL_POWER * (b?.rangedHeal || 1);
        }
    }
    return (c._combatPower = result);
}

function distance(a: any, b: any): number {
    if (a.pos.roomName !== b.pos.roomName) return Infinity;
    return Math.max(Math.abs(a.pos.x - b.pos.x), Math.abs(a.pos.y - b.pos.y));
}

function support(target: any, allies: any): number {
    let total = 0;
    for (const ally of allies) {
        const d = distance(ally, target);
        if (d <= 3 && !ally.spawning) total += d <= 1 ? power(ally).heal : power(ally).rangedHeal;
    }
    return total;
}

// A guaranteed kill beats chip damage. Among breakable targets prefer
// fewer volleys, then remove enemy healing. Never count an out-of-range ally.
function volleyScore(target: any, raw: number, allies: any): number {
    const net = afterTough(target, raw) - support(target, allies);
    const hits = target.hits || 1;
    if (net <= 0) return net - 10000;
    return 100000 / Math.ceil(hits / net) + power(target).heal + net / 100;
}

// The engine multiplies operate/disrupt before rounding down each tower.
// Game objects expose effect; older private servers also expose power.
function towerMultiplier(tower: any): number {
    let multiplier = 1;
    for (const effect of tower.effects || []) {
        const id = effect.effect ?? effect.power;
        if (effect.ticksRemaining <= 0 || id == null ||
            (id !== (global as any).PWR_OPERATE_TOWER && id !== (global as any).PWR_DISRUPT_TOWER)) continue;
        multiplier *= (global as any).POWER_INFO?.[id]?.effect?.[effect.level - 1] ?? 1;
    }
    return multiplier;
}

const pro: any = {
    towerMultiplier,
    afterTough, rawHealCapacity, power, distance, support, volleyScore,
    /** 打死一只敌人所需的每 tick 伤害（见 BREAK_TICKS 说明）。 */
    possibleBreakDamage(creep: any, sumHeal?: number): number {
        const toughHits = ((creep.bodyCounts && creep.bodyCounts[TOUGH]) || 0) * 100;
        const hits = creep.hitsMax || creep.hits || 0;
        return Math.ceil((toughHits + hits) / BREAK_TICKS) + (sumHeal || 0);
    },

    /** 点到塔的距离 → 该点每 tick 承受的塔伤害（可乘强化倍率，向下取整）。 */
    calTowerDamage(dist: number, multiplier = 1): number {
        const base = 600 - 30 * Math.max(0, Math.min(15, dist - 5));
        return Math.floor(base * multiplier);
    },
};

global.WarDamageCal = pro;

export { pro as warDamageCal };
