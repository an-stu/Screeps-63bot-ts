/**
 * 外围 Invader 的保守作战方案（原 modules/strategy_outerInvaderPlan.js，global.OuterInvaderPlan）。
 *
 * 只对已验证过的 body 组合（无强化，或 KO/GO/LO/ZH 等已知强化）给出体型；
 * 陌生的 body/boost 一律返回 null，派发时的 RCL/距离校验仍由调用方负责。
 * 全部是纯函数：输入 creep 或 profile（profile 是纯数据，可能已过 Memory 的 JSON 边界）。
 */
import { OIP_BUCKET_CHOICES, OIP_EXACT_MAP, OIP_RECIPES } from "./outerInvaderCounterData";

/** 部件名（离线/模拟器下 globalThis 没有 Screeps 常量，退回字符串）。 */
const OIP_PART: { [name: string]: any } = {
    MOVE: (globalThis as any).MOVE || "move",
    ATTACK: (globalThis as any).ATTACK || "attack",
    RANGED_ATTACK: (globalThis as any).RANGED_ATTACK || "ranged_attack",
    HEAL: (globalThis as any).HEAL || "heal",
    TOUGH: (globalThis as any).TOUGH || "tough",
    WORK: (globalThis as any).WORK || "work",
    CARRY: (globalThis as any).CARRY || "carry",
    CLAIM: (globalThis as any).CLAIM || "claim",
};

/** 费用兜底表（能量）：运行时 BODYPART_COST 缺失时才用。 */
const OIP_FALLBACK_COST: { [part: string]: number } = {
    move: 50,
    work: 100,
    attack: 80,
    carry: 50,
    ranged_attack: 150,
    heal: 250,
    claim: 600,
    tough: 10,
};

/** 三种战斗部件的计数键 / 有效值属性名 / 单件数值。 */
const OIP_PART_STATS: { [partType: string]: any } = {
    [OIP_PART.ATTACK]: { count: "a", stat: "attack", base: 30, boostStat: "attack" },
    [OIP_PART.RANGED_ATTACK]: { count: "r", stat: "ranged", base: 10, boostStat: "rangedAttack" },
    [OIP_PART.HEAL]: { count: "h", stat: "heal", base: 12, boostStat: "heal" },
};

/**
 * 认识的部件白名单；含白名单外的部件就判「陌生 body」直接放弃。
 * WORK 也记下来：它出现在已知的 E53S22 hybrid 上，但对爬无伤害，不改战斗分类。
 */
const OIP_SUPPORTED_ROLE_TYPES = new Set<any>([
    OIP_PART.MOVE,
    OIP_PART.ATTACK,
    OIP_PART.RANGED_ATTACK,
    OIP_PART.HEAL,
    OIP_PART.TOUGH,
    OIP_PART.WORK,
]);

/** kiter 方案的上限：HEAL 最多 2 个、RA 最多 20 个。 */
const OIP_KITER_MAX_HEAL = 2;
const OIP_KITER_MAX_RA = 20;

/** 是否为有限数字（profile 校验的第一道闸）。 */
function oipFinite(value: any): boolean {
    return typeof value === "number" && Number.isFinite(value);
}

/** 取部件费用表：优先运行时 BODYPART_COST，缺失时退回内置表。 */
function oipPartCostMap(): any {
    const gameCosts = (globalThis as any).BODYPART_COST;
    if (gameCosts && typeof gameCosts === "object") return gameCosts;
    return OIP_FALLBACK_COST;
}

/** 把 [部件, 数量] 列表摊平成 body 数组。 */
function oipBody(parts: any): any[] {
    const body: any[] = [];
    for (const [part, count] of parts) {
        for (let i = 0; i < count; i++) body.push(part);
    }
    return body;
}

/**
 * 把一只敌方爬折算成纯数据 profile（血量 / 攻 / 远 / 奶 / 部件数 / 强化来源）。
 * body 里出现不认识或数据不全的部件直接返回 null，不做猜测。
 */
function oipProfile(creep: any): any {
    if (!creep || typeof creep !== "object" || typeof creep.id !== "string" ||
        !Array.isArray(creep.body) || creep.body.length === 0 ||
        !oipFinite(creep.ticksToLive) || creep.ticksToLive < 0 ||
        !Game || !oipFinite(Game.time)) return null;

    const counts: { [key: string]: number } = { a: 0, r: 0, h: 0, m: 0, workCount: 0 };
    const effective: { [key: string]: number } = { attack: 0, ranged: 0, heal: 0 };
    const boosts = new Set<any>();
    const boostProvenance: any[] = [];
    const unsupported = new Set<any>();
    let hp = 0;

    for (const part of creep.body) {
        if (!part || typeof part.type !== "string" || part.type.length === 0 ||
            !oipFinite(part.hits) || part.hits < 0) return null;

        // 死掉的部件不计入角色、战力与强化
        if (part.hits === 0) continue;
        hp += part.hits;
        if (!OIP_SUPPORTED_ROLE_TYPES.has(part.type)) unsupported.add(part.type);

        if (part.type === OIP_PART.MOVE) counts.m++;
        if (part.type === OIP_PART.WORK) counts.workCount++;
        const stat = OIP_PART_STATS[part.type];
        if (stat) counts[stat.count]++;

        let multiplier = 1;
        if (part.boost !== undefined && part.boost !== null && part.boost !== "") {
            if (typeof part.boost !== "string") return null;
            const boostsTable = (globalThis as any).BOOSTS;
            const boostData = boostsTable && boostsTable[part.type] && boostsTable[part.type][part.boost];
            if (!boostData || typeof boostData !== "object") return null;
            boosts.add(part.boost);
            boostProvenance.push({ type: part.type, mineral: part.boost });
            if (stat) {
                const value = boostData[stat.boostStat];
                if (!oipFinite(value) || value <= 0) return null;
                multiplier = value;
            }
        }
        if (stat) effective[stat.stat] += stat.base * multiplier;
    }

    const profile = {
        id: creep.id,
        hp,
        until: Game.time + creep.ticksToLive,
        a: counts.a,
        r: counts.r,
        h: counts.h,
        m: counts.m,
        workCount: counts.workCount,
        attack: effective.attack,
        ranged: effective.ranged,
        heal: effective.heal,
        boosts: Array.from(boosts),
        boostProvenance,
        unsupported: Array.from(unsupported),
    };
    return profile;
}

/**
 * 校验 profile 是否自洽：字段类型、强化来源与计数一致、有效攻/远/奶可复算。
 * 主要用来挡住「过了 Memory JSON 边界」后脏掉或伪造的数据。
 */
function oipProfileIsValid(profile: any): boolean {
    if (!profile || typeof profile !== "object" || typeof profile.id !== "string" ||
        !oipFinite(profile.hp) || profile.hp < 0 || !oipFinite(profile.until) ||
        !["a", "r", "h", "m", "workCount"].every((key: any) =>
            Number.isInteger(profile[key]) && profile[key] >= 0) ||
        !["attack", "ranged", "heal"].every((key: any) =>
            oipFinite(profile[key]) && profile[key] >= 0) ||
        !Array.isArray(profile.boosts) || !profile.boosts.every((value: any) => typeof value === "string") ||
        !Array.isArray(profile.boostProvenance) || !profile.boostProvenance.every((use: any) =>
            use && typeof use.type === "string" && typeof use.mineral === "string") ||
        !Array.isArray(profile.unsupported) || !profile.unsupported.every((value: any) => typeof value === "string")) {
        return false;
    }

    const provenanceBoosts = Array.from(new Set(profile.boostProvenance.map((use: any) => use.mineral)));
    if (provenanceBoosts.length !== profile.boosts.length ||
        provenanceBoosts.some((boost: any) => !profile.boosts.includes(boost)) ||
        profile.boosts.some((boost: any) => !provenanceBoosts.includes(boost))) return false;

    const expected: { [key: string]: number } = { attack: 0, ranged: 0, heal: 0 };
    const checks: any[] = [
        ["a", "attack", OIP_PART.ATTACK, "attack", 30],
        ["r", "ranged", OIP_PART.RANGED_ATTACK, "rangedAttack", 10],
        ["h", "heal", OIP_PART.HEAL, "heal", 12],
    ];
    for (const [countKey, statKey, partType, property, base] of checks) {
        const uses = profile.boostProvenance.filter((use: any) => use.type === partType);
        if (uses.length > profile[countKey]) return false;
        expected[statKey] = (profile[countKey] - uses.length) * base;
        for (const use of uses) {
            const data = (globalThis as any).BOOSTS && (globalThis as any).BOOSTS[partType] &&
                (globalThis as any).BOOSTS[partType][use.mineral];
            const multiplier = data && data[property];
            if (!oipFinite(multiplier) || multiplier <= 0) return false;
            expected[statKey] += base * multiplier;
        }
    }
    return ["attack", "ranged", "heal"].every((key: any) => Math.abs(expected[key] - profile[key]) < 1e-9);
}

/** 归一化：活爬取 profile，纯数据 profile 复用；不合法一律 null。 */
function oipNormalize(unit: any): any {
    if (!unit || typeof unit !== "object") return null;
    if (Array.isArray(unit.body)) {
        const profile = oipProfile(unit);
        return profile && oipProfileIsValid(profile) ? profile : null;
    }

    // profile 是纯数据，可能已经过 Memory 的 JSON 边界
    return oipProfileIsValid(unit) ? unit : null;
}

/** 是否完全没有强化。 */
function oipNoBoost(profile: any): boolean {
    return profile.boosts.length === 0;
}

/** 纯远程：无 ATTACK/HEAL，1~3 个 RA。 */
function oipPureRanged(profile: any): boolean {
    return profile.a === 0 && profile.h === 0 && profile.r >= 1 && profile.r <= 3;
}

/** 纯近战：1~3 个 ATTACK，无 RA/HEAL。 */
function oipPureMelee(profile: any): boolean {
    return profile.a >= 1 && profile.a <= 3 && profile.r === 0 && profile.h === 0;
}

/** 纯治疗：1~5 个 HEAL，无 ATTACK/RA。 */
function oipPureHealer(profile: any): boolean {
    return profile.a === 0 && profile.r === 0 && profile.h >= 1 && profile.h <= 5;
}

/** 是否实测过的双纯 RA Invader（≤1000 血、≤5 MOVE、≤60 远程、只带 KO/GO）。 */
function oipIsTestedRangerPair(units: any): boolean {
    return Array.isArray(units) && units.length === 2 && units.every((p: any) => p && oipPureRanged(p)
        && p.hp > 0 && p.hp <= 1000 && p.m <= 5 && p.ranged <= 60
        && p.boosts.every((b: any) => b === "KO" || b === "GO"));
}

/** 是否实测过的双轻 hybrid（1A+1RA+1W、无强化、≤1000 血、≤5 MOVE）。 */
function oipIsTestedHybridPair(units: any): boolean {
    return Array.isArray(units) && units.length === 2 && units.every((p: any) => p && p.a === 1 && p.r === 1
        && p.h === 0 && p.workCount === 1 && p.hp > 0 && p.hp <= 1000 && p.m <= 5 && p.boosts.length === 0);
}

/**
 * 已验证的「强化混编攻击手 + 纯治疗」两怪组合（2026-12-04 E42S29 现场）：
 * 1A+1R+1W 手（tough2/move5，GO/KO/ZH/UH T1 强化 → atk60/ranged20）
 * + 5H 纯奶（heal60）。选型器给 boosted-melee-plus-healer（10A/1H/11M，
 * cost 1600，E48S29 实测近战对拼可胜）。
 */
function oipIsTestedFighterHealerPair(units: any): boolean {
    if (!Array.isArray(units) || units.length !== 2) return false;
    const safeBoost = ["GO", "KO", "UH", "ZH", "LO"];
    const fighter = units.find((p: any) => p && (p.a >= 1 || p.r >= 1));
    const healer = units.find((p: any) => p && p !== fighter && p.a === 0 && p.r === 0 && p.h >= 1);
    if (!fighter || !healer) return false;
    return fighter.a >= 1 && fighter.a <= 3 && fighter.r <= 1 && fighter.h === 0
        && fighter.hp > 0 && fighter.hp <= 1000 && fighter.m <= 5
        && fighter.attack <= 90 && fighter.ranged <= 30
        && (fighter.boosts || []).every((b: any) => safeBoost.includes(b))
        && healer.hp > 0 && healer.hp <= 1000 && healer.m <= 5
        && healer.h >= 1 && healer.h <= 5 && healer.heal >= 12 && healer.heal <= 120
        && (healer.boosts || []).every((b: any) => safeBoost.includes(b));
}

/** 已验证：两只无强化纯近战（1..3A，hp≤1000，m≤5）。 */
function oipIsTestedMeleePair(units: any): boolean {
    return Array.isArray(units) && units.length === 2 && units.every((p: any) => p && oipPureMelee(p)
        && (!p.boosts || p.boosts.length === 0) && p.hp > 0 && p.hp <= 1000 && p.m <= 5);
}

/** 已验证：无强化纯远程（0A/1..3R）+ 无强化 hybrid（1A/1R）。 */
function oipIsTestedRangedHybridPair(units: any): boolean {
    if (!Array.isArray(units) || units.length !== 2) return false;
    const ranged = units.find((p: any) => p && oipPureRanged(p));
    const hybrid = units.find((p: any) => p && p !== ranged && p.a === 1 && p.r === 1 && p.h === 0);
    if (!ranged || !hybrid) return false;
    return [ranged, hybrid].every((p: any) => (!p.boosts || p.boosts.length === 0)
        && p.hp > 0 && p.hp <= 1000 && p.m <= 5);
}

/** 已验证：无强化纯远程（0A/1..3R）+ 无强化纯奶（1..5H）。 */
function oipIsTestedRangedHealerPair(units: any): boolean {
    if (!Array.isArray(units) || units.length !== 2) return false;
    const ranged = units.find((p: any) => p && oipPureRanged(p));
    const healer = units.find((p: any) => p && p !== ranged && oipPureHealer(p));
    if (!ranged || !healer) return false;
    return [ranged, healer].every((p: any) => (!p.boosts || p.boosts.length === 0)
        && p.hp > 0 && p.hp <= 1000 && p.m <= 5);
}

/**
 * 强化进攻手 + 无强化搭档的 kiter 家族（用户 2026-12-07）：
 * 起始为 E52S29 实测的「强化 hybrid（1A/1R/5M，GO/KO/UH/ZH）+ 无强化 ranger
 * （0A/3R/5M）」；模拟/选型矩阵把同类也纳入（强化 melee/hybrid/ranger 任选
 * 一只 + 无强化 melee/hybrid/ranger 一只，双方 h=0、hp≤1000、m≤5）：
 * planner 给出的都是同一个远程 kiter 反制，评分回合 12~15。
 * 防误伤边界：只允许一只带强化、强化仅限 GO/KO/UH/ZH、至少一只会近战/远程；
 * 两只都强化（如双 hybrid，68 回合）或 95 回合马拉松组合不在放行范围。
 */
function oipIsTestedBoostedHybridRangerPair(units: any): boolean {
    if (!Array.isArray(units) || units.length !== 2) return false;
    const safeBoost = ["GO", "KO", "UH", "ZH"];
    if (units.some((u: any) => !u || u.h !== 0 || !(u.hp > 0) || u.hp > 1000 || u.m > 5
        || !Array.isArray(u.boosts) || !u.boosts.every((x: any) => safeBoost.includes(x)))) return false;
    const boosted = units.filter((u: any) => u.boosts.length);
    const plain = units.filter((u: any) => !u.boosts.length);
    if (boosted.length === 1 && plain.length === 1) {
        if (!units.some((u: any) => u.a > 0) || !units.some((u: any) => u.r > 0)) return false;
        return units.every((u: any) => u.a <= 3 && u.r <= 3 && u.attack <= 120 && u.ranged <= 60);
    }
    if (boosted.length === 2 && plain.length === 0) {
        // 现场 E52S29：两只都带 T1 强化（KO+GO 纯远程 + GO/KO/UH/ZH hybrid）。
        // 只放行「一只纯远程 + 一只会远程的混编」；两只都带近战的组合仍 hold。
        const ranger = units.find((u: any) => u.a === 0 && u.r >= 1);
        const fighter = units.find((u: any) => u !== ranger && u.a >= 1);
        if (!ranger || !fighter) return false;
        return ranger.ranged <= 60 && fighter.attack <= 60 && fighter.ranged <= 30
            && units.every((u: any) => u.a <= 3 && u.r <= 3 && u.attack <= 120 && u.ranged <= 60);
    }
    return false;
}

/**
 * 组装一个方案：key、类型、body 列表、首选输出方式、是否允许贴身。
 *
 * 身体部件顺序（依据官方 processor/intents/creeps/_recalc-body.js）：总 hits
 * 从身体**尾部**倒序回填，所以**头部部件先被打掉**。约定：
 *   · TOUGH 必须最前（engine 的 TOUGH 减伤折算是从头部顺序生效的）；
 *   · 远程/攻击部件放前面（先损失的是输出，而不是保命能力）；
 *   · MOVE 放中间（保持追/逃速度）；
 *   · HEAL 放最后（最晚被打掉，残局还能自愈/撤退）。
 * 用户 2026-12-07 E52S29：kiter 原来写成 [HEAL, MOVE, RA]，HEAL 最先死、
 * RA 最安全 —— 正好反了，已全部调成 [RA, MOVE, HEAL]。
 */
function oipPlan(key: any, kind: any, parts: any, offense: any, allowContact: any): any {
    return {
        key,
        kind,
        bodies: [oipBody(parts)],
        offense,
        allowContact,
    };
}

/** 无强化单体近战/hybrid：搜「能扛住 2 倍受伤 + 500 余量」的最小体型。 */
function oipSingleCandidate(profile: any): any {
    if (profile.boosts.length) return null; // 强化目标走 oipBoostedSingleCandidate
    if (!oipNoBoost(profile) || profile.hp > 1000 || profile.a < 1) return null;
    // 旧固定体型 6A/1H/7M、7A/1H/8M 安全但偏胖：对 Light Invader 白留好几个部件
    let best: any = null;
    const incoming = Math.max(0, profile.attack + profile.ranged);
    const enemyHeal = Math.max(0, profile.heal);
    for (let attack = 3; attack <= 15; attack++) {
        const dps = attack * 30 - enemyHeal;
        if (!(dps > 0)) continue;
        const rounds = Math.ceil(profile.hp / dps);
        if (!oipFinite(rounds) || rounds < 1 || rounds > 60) continue;
        for (let heal = 1; heal <= 6; heal++) {
            const damageTaken = Math.max(0, incoming - heal * 12) * rounds;
            // 近战平地也要 1 格/tick：MOVE ≥ 非 MOVE（旧固定体型给到 7/8 MOVE）
            for (let move = attack + heal; move <= 20; move++) {
                const parts = attack + heal + move;
                if (parts > 50) continue;
                const hp = parts * 100;
                if (hp <= damageTaken * 2 + 500) continue;
                const cost = attack * 80 + heal * 250 + move * 50;
                const key = [cost, parts, attack, heal, move];
                if (!best || key[0] < best.key[0]
                    || key[0] === best.key[0] && key[1] < best.key[1]) {
                    best = { key, attack, heal, move };
                }
            }
        }
    }
    if (!best) return null;
    return oipPlan(profile.r > 0 ? "single-hybrid" : "single-melee", "melee", [
        [OIP_PART.MOVE, best.move], [OIP_PART.ATTACK, best.attack], [OIP_PART.HEAL, best.heal],
    ], "attack", true);
}

/**
 * 纯治疗 Invader 波（无 ATTACK/RA）：优先用更大的无强化近战体型，而不是强化。
 * 逐个集火治疗单位（先杀治疗低的，剩余治疗递减）估算，按 extraTough=2 留血量余量；
 * 满速 MOVE=ATTACK，最小的无强化攻击数扛过 ≤60 回合即可；实在打不过返回 null 回落强化方案。
 */
function oipHealerMeleeCandidate(profiles: any): any {
    if (!Array.isArray(profiles) || !profiles.length
        || profiles.some((p: any) => !p || (p.attack || 0) > 0 || (p.ranged || 0) > 0 || !(p.h > 0))) return null;
    const targets = profiles.slice().sort((a: any, b: any) =>
        (a.heal || 0) - (b.heal || 0) || (a.hp || 0) - (b.hp || 0));
    const totalHeal = targets.reduce((n: any, p: any) => n + (p.heal || 0), 0);
    if (!(totalHeal > 0)) return null;
    for (let attack = 1; attack <= 25; attack++) {
        const dps = attack * 30;
        if (!(dps > totalHeal)) continue;
        let healLeft = totalHeal;
        let rounds = 0;
        let ok = true;
        for (const target of targets) {
            const net = dps - healLeft;
            if (!(net > 0)) { ok = false; break; }
            rounds += Math.ceil(((target.hp || 0) + 200) / net);
            if (rounds > 60) { ok = false; break; }
            healLeft = Math.max(0, healLeft - (target.heal || 0));
        }
        if (!ok) continue;
        const plan = oipPlan("unboosted-healer-melee", "melee", [
            [OIP_PART.MOVE, attack], [OIP_PART.ATTACK, attack],
        ], "attack", true);
        plan.noFallback = true;
        plan.verifiedCounter = true;
        plan.estimatedRounds = Math.max(1, rounds);
        return plan;
    }
    return null;
}

/** 单体纯治疗 Invader：只用 RA kiter，保持 30 净 DPS 以上且不进身。 */
function oipHealerCandidate(profile: any): any {
    if (!oipPureHealer(profile) || profile.hp > 1000
        || profile.boosts.some((boost: any) => boost !== "LO")) return null;
    // 就算它想跑也要留在远程射程内；净 DPS 只比观测治疗高 30 即可，自身不用强化
    const ranged = Math.ceil((profile.heal + 30) / 10);
    const move = Math.max(ranged, profile.m);
    if (ranged + move > 50) return null;
    const plan = oipPlan("single-healer", "ranged", [
        [OIP_PART.MOVE, move], [OIP_PART.RANGED_ATTACK, ranged],
    ], "ranged", false);
    plan.noFallback = true;
    return plan;
}

/**
 * 纯远程 Invader（无 ATTACK、带 RA）只能用远程 kiter 打：近战会被一直风筝。
 * 按目标的 RA/治疗/血量算最小可胜体型，HEAL ≤ 2、MOVE ≥ 目标；TOUGH 的
 * GO/GHO2/XGHO2 减伤折进有效血量。
 */
function oipRangedCandidate(profile: any): any {
    if (!profile || profile.a !== 0 || profile.r < 1 || profile.hp <= 0 || profile.hp > 1000) return null;
    const incoming = profile.ranged;
    const enemyHeal = Math.max(0, profile.heal);
    let armor = 1;
    let toughHp = 0;
    for (const use of profile.boostProvenance || []) {
        if (use.type !== OIP_PART.TOUGH) continue;
        toughHp += 100;
        const data = (globalThis as any).BOOSTS && (globalThis as any).BOOSTS[OIP_PART.TOUGH] &&
            (globalThis as any).BOOSTS[OIP_PART.TOUGH][use.mineral];
        if (data && oipFinite(data.damage) && data.damage > 0) armor = Math.min(armor, data.damage);
    }
    const effectiveHp = profile.hp + (armor < 1 ? toughHp * (1 / armor - 1) : 0);
    const minMove = Math.max(5, profile.m);
    let best: any = null;
    for (let ranged = 2; ranged <= OIP_KITER_MAX_RA; ranged++) {
        const dps = ranged * 10 - enemyHeal;
        if (!(dps > 0)) continue;
        const rounds = Math.ceil(effectiveHp / dps);
        if (!oipFinite(rounds) || rounds < 1 || rounds > 60) continue;
        for (let heal = 1; heal <= OIP_KITER_MAX_HEAL; heal++) {
            const damageTaken = Math.max(0, incoming - heal * 12) * rounds;
            for (let move = Math.max(minMove, ranged + heal); move <= 25; move++) {
                const parts = ranged + heal + move;
                if (parts > 50) continue;
                const hp = parts * 100;
                // 与近战方案同一余量口径；kiter 还要留出被逼角/换位的冗余
                if (hp <= damageTaken * 2 + 500) continue;
                const cost = ranged * 150 + heal * 250 + move * 50;
                const key = [cost, parts, ranged, heal, move];
                if (!best || key[0] < best.key[0]
                    || key[0] === best.key[0] && key[1] < best.key[1]) {
                    best = { key, ranged, heal, move };
                }
            }
        }
    }
    if (!best) return null;
    return oipPlan("single-ranged-kiter", "ranged", [
        [OIP_PART.RANGED_ATTACK, best.ranged], [OIP_PART.MOVE, best.move],
        [OIP_PART.HEAL, best.heal],
    ], "ranged", false);
}

/**
 * 非强化 kiter（用户 2026-12-30）：正常 3 格风筝 + 自疗，HEAL*12 覆盖敌方总远程输出
 * （净掉血≤0，不被磨掉 RA 武器），RA+HEAL=MOVE 保持同速；在此前提下取最小部件数，
 * 同部件数取低造价、高输出（缩短暴露时间）。容量/极端数值吃不下时返回 null，再由旧搜索兜底。
 */
function oipUnboostedKiter(profiles: any): any {
    const list = (profiles || []).filter((p: any) => p && oipFinite(p.hp) && p.hp > 0);
    if (!list.length) return null;
    const enemyHeal = list.reduce((n: any, p: any) => n + (p.heal || 0), 0);
    const totalRanged = list.reduce((n: any, p: any) => n + (p.ranged || 0), 0);
    let effHp = 0;
    for (const p of list) {
        let toughHp = 0; let armor = 1;
        for (const use of p.boostProvenance || []) {
            if (use.type !== OIP_PART.TOUGH) continue;
            toughHp += 100;
            const data = (globalThis as any).BOOSTS && (globalThis as any).BOOSTS[OIP_PART.TOUGH] &&
                (globalThis as any).BOOSTS[OIP_PART.TOUGH][use.mineral];
            if (data && oipFinite(data.damage) && data.damage > 0) armor = Math.min(armor, data.damage);
        }
        effHp += p.hp + (armor < 1 ? toughHp * (1 / armor - 1) : 0);
    }
    const healNeeded = Math.max(2, Math.ceil(totalRanged / 12));
    if (!oipFinite(healNeeded) || healNeeded > 24) return null;
    let best: any = null;
    for (let ra = 1; ra <= OIP_KITER_MAX_RA; ra++) {
        const move = ra + healNeeded;
        const parts = ra + healNeeded + move;
        if (parts > 50) continue;
        const dps = ra * 10 - enemyHeal;
        if (!(dps > 0)) continue;
        const rounds = Math.ceil(effHp / dps);
        if (!oipFinite(rounds) || rounds < 1 || rounds > 60) continue;
        const cost = ra * 150 + healNeeded * 250 + move * 50;
        if (cost > 5000) continue;
        if (!best || parts < best.parts
            || parts === best.parts && (cost < best.cost
                || cost === best.cost && ra > best.ra)) {
            best = { cost, parts, ra, heal: healNeeded, move, rounds };
        }
    }
    if (!best) return null;
    const plan = oipPlan("boosted-hybrid-pair-kiter", "ranged", [
        [OIP_PART.RANGED_ATTACK, best.ra], [OIP_PART.MOVE, best.move],
        [OIP_PART.HEAL, best.heal],
    ], "ranged", false);
    plan.speedTie = true;   // RA+HEAL=MOVE：与敌人同速，风筝距离保持得住
    plan.verifiedCounter = true;
    return plan;
}

/** 旧的强化 kiter 搜索（小体型、容错更宽），容量吃不下时兜底。 */
function oipLegacyBoostedKiter(profiles: any): any {
    const incoming = profiles.reduce((sum: any, p: any) => sum + p.ranged, 0);
    const enemyHeal = profiles.reduce((sum: any, p: any) => sum + p.heal, 0);
    let effectiveHp = 0;
    for (const p of profiles) {
        let toughHp = 0; let armor = 1;
        for (const use of p.boostProvenance || []) {
            if (use.type !== OIP_PART.TOUGH) continue;
            toughHp += 100;
            const data = (globalThis as any).BOOSTS && (globalThis as any).BOOSTS[OIP_PART.TOUGH] &&
                (globalThis as any).BOOSTS[OIP_PART.TOUGH][use.mineral];
            if (data && oipFinite(data.damage) && data.damage > 0) armor = Math.min(armor, data.damage);
        }
        effectiveHp += p.hp + (armor < 1 ? toughHp * (1 / armor - 1) : 0);
    }
    const minMove = Math.max(5, ...profiles.map((p: any) => p.m));
    let best: any = null;
    for (let ranged = 2; ranged <= OIP_KITER_MAX_RA; ranged++) {
        const dps = ranged * 10 - enemyHeal;
        if (!(dps > 0)) continue;
        const rounds = Math.ceil(effectiveHp / dps);
        if (!oipFinite(rounds) || rounds < 1 || rounds > 120) continue;
        for (let heal = 1; heal <= OIP_KITER_MAX_HEAL + 2; heal++) {
            const damageTaken = Math.max(0, incoming - heal * 12) * rounds;
            for (let move = Math.max(minMove, ranged + heal); move <= 25; move++) {
                const parts = ranged + heal + move;
                if (parts > 50) continue;
                const hp = parts * 100;
                if (hp <= damageTaken * 2 + 500) continue;
                const cost = ranged * 150 + heal * 250 + move * 50;
                const key = [cost, parts, ranged, heal, move];
                if (!best || key[0] < best.key[0]
                    || key[0] === best.key[0] && key[1] < best.key[1]) {
                    best = { key, ranged, heal, move };
                }
            }
        }
    }
    if (!best) return null;
    return oipPlan("boosted-hybrid-pair-kiter", "ranged", [
        [OIP_PART.RANGED_ATTACK, best.ranged], [OIP_PART.MOVE, best.move],
        [OIP_PART.HEAL, best.heal],
    ], "ranged", false);
}

/**
 * 双只里至少一只带强化、且既有 ATTACK 又有 RA 的组合。
 * 用户 2026-12-04：优先最小**非强化**稳赢体型；容量吃不下时退回旧小型搜索。
 */
function oipBoostedHybridPairCandidate(profiles: any, capacity: any): any {
    if (!profiles.some((p: any) => p.boosts.length)) return null;
    if (!profiles.some((p: any) => p.a > 0) || !profiles.some((p: any) => p.r > 0)) return null;
    const stable = oipUnboostedKiter(profiles);
    // 容量吃不下就退回旧搜索（由 oipChoose 的容量闸/fallbackPair 决定能否派出）
    if (stable && (!oipFinite(capacity) || oipCost(stable.bodies[0]) <= capacity)) return stable;
    return oipLegacyBoostedKiter(profiles);
}

/** 双只组合：先按无强化分类逐条匹配已验证体型，最后才是强化兜底。 */
function oipTwoCandidate(profiles: any, capacity: any): any {
    if (!profiles.every(oipNoBoost)) {
        // 带 T1 KO/GO 的两只纯 RA：只有高 RCL 付得起一个 50 部件大 kiter。
        // 10 HEAL + 29 MOVE + 11 RA = 5,600 能量；对 120 ranged/tick 的 3RA+3RA 恰好净 0，RCL7+ 才派。
        if (profiles.every((p: any) => p.a === 0 && p.r >= 1 && p.h === 0)
            && profiles.some((p: any) => p.boosts.length)
            && profiles.every((p: any) => (p.boosts || []).every((b: any) => b === "KO" || b === "GO"))) {
            const plan = oipPlan("two-boosted-ranged-large", "ranged", [
                [OIP_PART.RANGED_ATTACK, 11], [OIP_PART.MOVE, 29], [OIP_PART.HEAL, 10],
            ], "ranged", false);
            plan.minCapacity = 5600;
            plan.noFallback = true;
            return plan;
        }
        // 带 LO 强化的 healer + 会近身的 hybrid：先走近战。E48S29 实测
        // 1A+1RA hybrid + 5H(LO) healer，kiter 被 120 heal/tick 抵消；
        // 10A 近战输出 300/tick、净 180，能在被磨死前解决两只。
        for (const [melee, healer] of [[profiles[0], profiles[1]], [profiles[1], profiles[0]]]) {
            if (melee.a >= 1 && melee.a <= 3 && melee.r <= 1 && melee.h === 0
                && healer.a === 0 && healer.r === 0 && healer.h >= 1 && healer.h <= 5) {
                return oipPlan("boosted-melee-plus-healer", "melee", [
                    [OIP_PART.MOVE, 11], [OIP_PART.ATTACK, 10], [OIP_PART.HEAL, 1],
                ], "attack", true);
            }
        }
        return oipBoostedHybridPairCandidate(profiles, capacity);
    }
    const [left, right] = profiles;

    if (oipPureMelee(left) && oipPureMelee(right)) {
        return oipPlan("two-melee", "melee", [
            [OIP_PART.MOVE, 13], [OIP_PART.ATTACK, 12], [OIP_PART.HEAL, 1],
        ], "attack", true);
    }

    for (const [melee, healer] of [[left, right], [right, left]]) {
        if (melee.a >= 1 && melee.a <= 3 && melee.r <= 1 && melee.h === 0 &&
            oipPureHealer(healer)) {
            // 105 局/组实测 ATTACK 前置可快 7 tick，但保守“持续对拼”边界
            // （无自愈、敌人不掉输出）会以 -20 血失败；MOVE 前置更稳，不改。
            return oipPlan("melee-plus-healer", "melee", [
                [OIP_PART.MOVE, 11], [OIP_PART.ATTACK, 10], [OIP_PART.HEAL, 1],
            ], "attack", true);
        }
    }

    for (const [ranged, hybrid] of [[left, right], [right, left]]) {
        if (oipPureRanged(ranged) && hybrid.a === 1 && hybrid.r === 1 && hybrid.h === 0) {
            // 用户 2026-12-07：填充件最优解是 1 TOUGH + 1 MOVE 成对，而不是 CARRY。
            // 官方重量：TOUGH 计入移动重量、CARRY 空载不计；为保持 MOVE=重量
            // （平地 1 格/tick），每加 1 TOUGH 必须加 1 MOVE。收益：
            //   每对 60 能量 = 200 血（TOUGH 与 MOVE 各 100），即 0.30 能量/血；
            //   CARRY 50 能量/100 血 = 0.50 能量/血。
            // 引擎 105 局/组（3 地形 × 35 随机站位）对 Light ranger+hybrid：
            //   3 对 ⇒ 22 部件/66 spawn tick，与 CARRY 版同孵化时间，胜率 105/105，
            //   最低剩余 82.7%；5 对 ⇒ 26 部件/78 tick，只是把最低剩余抬到 85.7%，
            //   清场 tick 不变。故取**孵化时间不增加的 3 对**（2180 能量、2200 血）。
            // TOUGH 必须放最前（先吸收伤害），HEAL 最后；填充件不能放尾部
            // （同血量的 CARRY 尾置版对同一组合只剩 76/105）。
            return oipPlan("ranged-plus-hybrid", "ranged", [
                [OIP_PART.TOUGH, 3], [OIP_PART.RANGED_ATTACK, 4], [OIP_PART.MOVE, 11],
                [OIP_PART.HEAL, 4],
            ], "ranged", true);
        }
    }

    if (oipPureRanged(left) && oipPureRanged(right) && left.ranged + right.ranged <= 60) {
        return oipPlan("two-ranged", "ranged", [
            [OIP_PART.RANGED_ATTACK, 4], [OIP_PART.MOVE, 10], [OIP_PART.HEAL, 6],
        ], "ranged", false);
    }

    for (const [ranged, healer] of [[left, right], [right, left]]) {
        if (oipPureRanged(ranged) && oipPureHealer(healer)) {
            return oipPlan("ranged-plus-healer", "ranged", [
                [OIP_PART.RANGED_ATTACK, 8], [OIP_PART.MOVE, 11], [OIP_PART.HEAL, 3],
            ], "ranged", false);
        }
    }
    return null;
}

/**
 * 通用「单只强化 Invader」近战反制：不枚举 boost 类型，按 profile 的实际
 * 攻/远/奶/血 + TOUGH 减伤算最小可胜体型（用户 2026-12-28：尽可能减少体型和强化，
 * 无强化能打过就不强化）。部件数最少优先、其次造价最低；真实胜负由
 * scripts/sim-defenser-body-order.cjs 多环境模拟复核，未过验证的不进已验证表。
 */
function oipBoostedSingleCandidate(profile: any): any {
    if (!profile || !profile.boosts.length || profile.hp <= 0 || profile.hp > 1000) return null;
    const incoming = Math.max(0, profile.attack + profile.ranged);
    const enemyHeal = Math.max(0, profile.heal);
    let armor = 1;
    for (const use of profile.boostProvenance || []) {
        if (use.type !== OIP_PART.TOUGH) continue;
        const data = (globalThis as any).BOOSTS && (globalThis as any).BOOSTS[OIP_PART.TOUGH] &&
            (globalThis as any).BOOSTS[OIP_PART.TOUGH][use.mineral];
        if (data && oipFinite(data.damage) && data.damage > 0) armor = Math.min(armor, data.damage);
    }
    let best: any = null;
    for (let attack = 4; attack <= 24; attack++) {
        for (let heal = 0; heal <= Math.min(15, 25 - attack); heal++) {
            // 平地每个非 MOVE 部件 2 疲劳、1 个 MOVE 清 2，所以公路 2:1 不够，取 MOVE ≥ 非 MOVE。
            for (let move = attack + heal; move <= 25; move++) {
                const parts = attack + heal + move;
                const dps = attack * 30 * armor - enemyHeal;
                if (!(dps > 0)) continue;
                const rounds = Math.ceil(profile.hp / dps);
                if (!oipFinite(rounds) || rounds < 1 || rounds > 60) continue;
                const damageTaken = Math.max(0, incoming - heal * 12) * rounds;
                const hp = parts * 100;
                // 余量只做廉价预筛（15% + 100）；真实胜负由多环境模拟验证
                if (hp <= damageTaken * 1.15 + 100) continue;
                const cost = attack * 80 + heal * 250 + move * 50;
                const better = !best || parts < best.parts
                    || (parts === best.parts && (cost < best.cost
                        || (cost === best.cost && (attack < best.attack
                            || (attack === best.attack && (heal < best.heal
                                || (heal === best.heal && move < best.move)))))));
                if (better) best = { parts, cost, attack, heal, move };
            }
        }
    }
    if (!best) return null;
    return oipPlan("single-boosted-counter", "melee", [
        [OIP_PART.MOVE, best.move], [OIP_PART.ATTACK, best.attack], [OIP_PART.HEAL, best.heal],
    ], "attack", true);
}

/** 我方输出全额、敌方治疗也全额计算时，杀光这批敌人需要几回合。 */
function oipRounds(profiles: any, grossDamage: any): any {
    const totalHeal = profiles.reduce((sum: any, profile: any) => sum + profile.heal, 0);
    const netDamage = grossDamage - totalHeal;
    if (netDamage <= 0) return null;
    return profiles.reduce((sum: any, profile: any) => sum + Math.ceil(profile.hp / netDamage), 0);
}

/** 容量不足时的双人远程兜底：从便宜到贵挑一个「治疗 > 敌方总伤」的小体型对。 */
function oipFallbackPair(profiles: any, capacity: any): any {
    const enemyIncoming = profiles.reduce((sum: any, profile: any) => sum + profile.attack + profile.ranged, 0);
    const enemyHeal = profiles.reduce((sum: any, profile: any) => sum + profile.heal, 0);
    const specs: any[] = [
        { r: 2, h: 3, m: 5, cost: 1300 },
        { r: 2, h: 2, m: 4, cost: 1000 },
        { r: 1, h: 2, m: 3, cost: 800 },
        { r: 1, h: 1, m: 2, cost: 500 },
    ].sort((a: any, b: any) => a.cost - b.cost);

    for (const spec of specs) {
        if (spec.cost > capacity) continue;
        const selfHeal = 2 * spec.h * 12;
        const oneFrontlinerDamage = spec.r * 10;
        if (selfHeal <= enemyIncoming || oneFrontlinerDamage <= enemyHeal) continue;
        const rounds = oipRounds(profiles, oneFrontlinerDamage);
        if (!oipFinite(rounds) || rounds < 1) continue;

        const body = oipBody([
            [OIP_PART.HEAL, spec.h],
            [OIP_PART.MOVE, spec.m],
            [OIP_PART.RANGED_ATTACK, spec.r],
        ]);
        return {
            key: `ranged-pair-r${spec.r}h${spec.h}m${spec.m}`,
            kind: "pair",
            bodies: [body.slice(), body.slice()],
            rounds,
            allowContact: false,
        };
    }
    return null;
}

/** 按 BODYPART_COST（或兜底表）累加 body 费用；有未知部件返回 null。 */
function oipCost(body: any): any {
    if (!Array.isArray(body) || body.length === 0) return null;
    const costs = oipPartCostMap();
    let total = 0;
    for (const part of body) {
        if (typeof part !== "string") return null;
        const value = costs[part];
        if (!oipFinite(value) || value < 0) return null;
        total += value;
    }
    return total;
}

/** 平地满速：MOVE 数 ≥ 非 MOVE/非 CARRY 的部件数（且 body 不超过 50 部件）。 */
function oipPlainSpeed(body: any): boolean {
    if (!Array.isArray(body) || !body.length || body.length > 50) return false;
    // 用户 2026-12-07：空载 CARRY 不计移动重量（官方 move_weight 只算
    // 非 MOVE/非 CARRY 部件 + 载货）。防守爬出生/作战时不携带资源，所以
    // 扁平体型里的 CARRY 不应逼着多配 MOVE（旧写法把 CARRY 也计入重量，
    // 曾把 ranged-plus-hybrid 逼成 M14、费用 2600；实际 M8 即平地 1 格/tick）。
    const weight = body.filter((part: any) => part !== OIP_PART.MOVE && part !== OIP_PART.CARRY).length;
    return body.filter((part: any) => part === OIP_PART.MOVE).length >= weight;
}

/**
 * 容量不足时把满编近战削成预算体型：留全部非 MOVE 部件，MOVE 按剩余能量配，
 * 但必须仍满足「路速 + 至少每 2 tick 一格」，否则返回 null。
 */
function oipReducedMelee(body: any, capacity: any, targets: any): any {
    const fullCost = oipCost(body);
    if (!oipPlainSpeed(body) || !(fullCost > capacity) || !oipFinite(capacity)
        || body.includes(OIP_PART.RANGED_ATTACK) || !body.includes(OIP_PART.ATTACK)
        || !Array.isArray(targets) || !targets.length || targets.length > 2
        || targets.some((t: any) => !t || [t.hits, t.attack, t.ranged, t.heal, t.toughness, t.extraArmor].some(
            (v: any) => !oipFinite(v) || v < 0)
            || !t.hits || !(t.toughness > 0 && t.toughness <= 1) || t.ranged > 0 && !t.attack)
        || !targets.some((t: any) => t.attack > 0)) return null;
    const fixed = body.filter((p: any) => p !== OIP_PART.MOVE);
    const moveCost = oipPartCostMap()[OIP_PART.MOVE];
    const moves = Math.floor((capacity - oipCost(fixed)) / moveCost);
    // 预算体型也要路速，且至少 2 tick 走一格
    if (moves < Math.ceil(fixed.length / 2)) return null;
    let left = moves;
    const fitted = body.filter((p: any) => p !== OIP_PART.MOVE || left-- > 0);
    const travelFactor = Math.ceil(fixed.length / moves);
    const attack = fixed.filter((p: any) => p === OIP_PART.ATTACK).length * 30;
    const margin = Math.min(fitted.length * 65, fitted.indexOf(OIP_PART.ATTACK) * 100 + 100);
    let rounds = 0;
    // 同一只爬可能先撞上任意一只：按两种顺序都算，各自死前按满攻击力、计入反击，
    // ATTACK 回合不把自己的 HEAL 算进来，并为慢体型限制接近时的远程暴露。
    for (const order of [targets, targets.slice().reverse()]) {
        let damage = 3 * travelFactor * targets.reduce((n: any, t: any) => n + t.ranged, 0); let turns = 0;
        for (const [i, t] of order.entries()) {
            const live = order.slice(i);
            const dps = attack - live.reduce((n: any, e: any) => n + e.heal, 0) / t.toughness;
            if (!(dps > 0)) return null;
            const duration = Math.ceil((t.hits + t.extraArmor) / dps);
            turns += duration;
            damage += duration * live.reduce((n: any, e: any) => n + e.attack + e.ranged, t.attack);
        }
        if (damage >= margin || turns > 60) return null;
        rounds = Math.max(rounds, turns);
    }
    return { body: fitted, rounds, meleeBudget: { fullCost, travelFactor } };
}

/** 把 profile 转成削体型算法要的靶子数据（TOUGH 折成 toughness + 额外血量）。 */
function oipMeleeTarget(profile: any): any {
    let toughness = 1; let extraArmor = 0;
    for (const part of profile.boostProvenance) {
        if (part.type !== OIP_PART.TOUGH) continue;
        const ratio = (globalThis as any).BOOSTS?.[OIP_PART.TOUGH]?.[part.mineral]?.damage;
        if (!(ratio > 0 && ratio <= 1)) return null;
        toughness = Math.min(ratio, toughness);
        extraArmor += 100 * (1 / ratio - 1); // 受强化的活部件：100 HP 是安全上限
    }
    const { attack, ranged, heal } = profile;
    return { hits: profile.hp, attack, ranged, heal, toughness, extraArmor };
}

/** 外部传入的预算体型是否合理：必须是单只近战、超原容量、MOVE 处在 2 tick 一格档。 */
function oipSupportsMeleeBudget(body: any, plan: any, capacity: any): boolean {
    const budget = plan?.meleeBudget;
    if (plan?.kind !== "melee" || plan.bodies?.length !== 1 || !budget
        || !oipFinite(budget.fullCost) || !(budget.fullCost > capacity) || budget.travelFactor !== 2
        || !Array.isArray(body) || !body.length || body.length > 50 || body.includes(OIP_PART.RANGED_ATTACK)
        || !body.includes(OIP_PART.ATTACK)) return false;
    const moves = body.filter((part: any) => part === OIP_PART.MOVE).length;
    const cost = oipCost(body);
    return cost !== null && cost <= capacity && moves * 2 < body.length && moves * 2 >= body.length - moves;
}

// Only full, recognizable Light rosters on first contact. Once engaged,
// liveGroupStillCovered compares the wounded survivors to this original roster.
function oipLightWave(units: any): any {
    if (!Array.isArray(units) || units.length < 3 || units.length > 5
        || units.some((u: any) => !oipProfileIsValid(u) || u.unsupported.length || u.hp !== 1000 || u.m !== 5)
        || new Set(units.map((u: any) => u.id)).size !== units.length) return null;
    const hybrid = units.find((u: any) => u.a === 1 && u.r === 1 && !u.h && u.workCount === 1);
    if (!hybrid) return null;
    const medics = units.filter((u: any) => u.h === 5 && !u.a && !u.r && !u.workCount
        && (oipNoBoost(u) || u.heal === 120 && u.boosts.every((b: any) => b === "LO")));
    const boosted = medics.filter((u: any) => u.heal === 120).length;
    const ranger = units.find((u: any) => u.r === 3 && !u.a && !u.h && !u.workCount);
    if (ranger && oipNoBoost(hybrid) && medics.length === units.length - 2) {
        const triple = medics.length === 1 && !boosted && ranger.ranged === 60
            && ranger.boosts.every((b: any) => b === "GO" || b === "KO");
        const quad = medics.length === 2 && boosted === 1 && oipNoBoost(ranger);
        if (triple || quad) return "light-wave-ranged";
    }
    if (medics.length === units.length - 1 && (
        medics.length === 3 && boosted === 1 && oipNoBoost(hybrid)
        || medics.length === 4 && boosted === 2 && hybrid.attack === 60 && hybrid.ranged === 20
            && hybrid.boosts.every((b: any) => ["GO", "KO", "ZH", "UH"].includes(b))
    )) return "light-wave-melee";
    return null;
}

/**
 * 通用外矿 Invader 小队（2..5 只）反制选型（经 vlab 真实 @screeps/engine 实测标定）：
 *   1. 无纯远程风筝怪（仅近战/混编/治疗）：优先无强化 [25M, 22A, 3H]（5010E，0 化合物），
 *      实测对 Y1+2H3(480 heal/t) 37t 全胜、对 Y3+4H3(960 heal/t) 11t 全胜；
 *   2. 含远程风筝怪、无 TOUGH 强化且治疗 ≤180/t：优先无强化 [20RA, 25M, 5H]（5500E，0 化合物），
 *      实测对 2R0+2H0(120 heal/t) 39t 无伤全胜、对 Y0+R0+3H0(180 heal/t) 92t 无伤全胜；
 *   3. 其余重治疗 / 强化远程小队：按最低成本强化档位递进（KO → KHO2 → XKHO2 → XKHO2+LHO2 → XKHO2+XLHO2），
 *      全部标记 boostRes + directRecycle，战斗结束零静默等待立即回主房 spawn.recycleCreep；
 *   4. 若房间能量容量不足或缺少对应化合物，由上层正常 hold 等待 Invader 自然消失。
 */
function oipGeneralSquadCandidate(profiles: any, capacity: any): any {
    if (!Array.isArray(profiles) || profiles.length < 2 || profiles.length > 5) return null;
    if (profiles.some((p: any) => !p || p.unsupported.length > 0 || p.hp <= 0 || p.hp > 1000 || p.m > 5)) return null;
    if (!profiles.some((p: any) => p.a > 0 || p.r > 0)) return null;
    const totalHeal = profiles.reduce((s: any, p: any) => s + (p.heal || 0), 0);
    const totalRanged = profiles.reduce((s: any, p: any) => s + (p.ranged || 0), 0);
    const totalAttack = profiles.reduce((s: any, p: any) => s + (p.attack || 0), 0);
    const totalIncoming = totalRanged + totalAttack;
    const hasRanger = profiles.some((p: any) => p.a === 0 && p.r > 0);
    const hasToughBoost = profiles.some((p: any) => (p.boostProvenance || []).some((u: any) => u.type === OIP_PART.TOUGH));

    if (!hasRanger) {
        if (totalIncoming <= 220 && totalHeal <= 960) {
            if (oipFinite(capacity) && capacity < 5010) return null;
            const plan = oipPlan("general-melee-unboosted", "melee", [
                [OIP_PART.MOVE, 25], [OIP_PART.ATTACK, 22], [OIP_PART.HEAL, 3],
            ], "attack", true);
            plan.noFallback = true;
            plan.estimatedRounds = 38;
            return plan;
        }
        return null;
    }

    if (oipFinite(capacity) && capacity < 5500) return null;

    if (!hasToughBoost && totalHeal <= 180 && totalIncoming <= 120) {
        const plan = oipPlan("general-ranged-unboosted", "ranged", [
            [OIP_PART.RANGED_ATTACK, 20], [OIP_PART.MOVE, 25], [OIP_PART.HEAL, 5],
        ], "ranged", true);
        plan.noFallback = true;
        plan.chaseRanged = true;
        plan.estimatedRounds = totalHeal > 120 ? 95 : 45;
        return plan;
    }

    let plan: any = null;
    if ((totalHeal <= 360 && totalIncoming <= 180 && (!hasToughBoost || totalHeal === 0))
        || (totalHeal === 0 && totalIncoming <= 260)) {
        plan = oipPlan("general-ranged-ko", "ranged", [
            [OIP_PART.RANGED_ATTACK, 20], [OIP_PART.MOVE, 25], [OIP_PART.HEAL, 5],
        ], "ranged", true);
        plan.boostRes = { KO: 600 };
        plan.estimatedRounds = 50;
    } else if (totalHeal <= 480 && totalIncoming <= 180) {
        plan = oipPlan("general-ranged-kho2", "ranged", [
            [OIP_PART.RANGED_ATTACK, 20], [OIP_PART.MOVE, 25], [OIP_PART.HEAL, 5],
        ], "ranged", true);
        plan.boostRes = { KHO2: 600 };
        plan.estimatedRounds = 35;
    } else if (totalHeal <= 720 && totalIncoming <= 120) {
        plan = oipPlan("general-ranged-xkho2", "ranged", [
            [OIP_PART.RANGED_ATTACK, 20], [OIP_PART.MOVE, 25], [OIP_PART.HEAL, 5],
        ], "ranged", true);
        plan.boostRes = { XKHO2: 600 };
        plan.estimatedRounds = 25;
    } else if (totalHeal <= 720 && totalIncoming <= 260) {
        plan = oipPlan("general-ranged-xkho2-lho2", "ranged", [
            [OIP_PART.RANGED_ATTACK, 20], [OIP_PART.MOVE, 25], [OIP_PART.HEAL, 5],
        ], "ranged", true);
        plan.boostRes = { XKHO2: 600, LHO2: 150 };
        plan.estimatedRounds = 30;
    } else if (totalHeal <= 720 && totalIncoming <= 360) {
        plan = oipPlan("general-ranged-xkho2-xlho2", "ranged", [
            [OIP_PART.RANGED_ATTACK, 22], [OIP_PART.MOVE, 25], [OIP_PART.HEAL, 3],
        ], "ranged", true);
        plan.boostRes = { XKHO2: 660, XLHO2: 90 };
        plan.estimatedRounds = 45;
    }
    if (!plan) return null;
    plan.noFallback = true;
    plan.chaseRanged = true;
    plan.directRecycle = true;
    return plan;
}

function oipIsGeneralSquad(units: any): boolean {
    if (!Array.isArray(units) || units.length < 2 || units.length > 5) return false;
    const normalized = units.map(oipNormalize);
    if (normalized.some((p: any) => !p)) return false;
    return !!oipGeneralSquadCandidate(normalized, 12900);
}

/** 选方案总入口：归一化 → 按只数/部件分类 → 校验成本与容量，必要时削体型或兜底。 */
function oipLegacyChoose(units: any, capacity: any): any {
    if (!Array.isArray(units) || units.length < 1 || units.length > 5 ||
        !oipFinite(capacity) || capacity < 0 || !Game ||
        !oipFinite(Game.time)) return null;
    const normalized = units.map(oipNormalize);
    if (normalized.some((profile: any) => !profile || profile.unsupported.length > 0 || profile.hp <= 0 ||
        profile.hp > 1000 || profile.until <= Game.time)) return null;
    const profiles = normalized;

    let candidate: any;
    if (profiles.every((profile: any) => profile.attack <= 0 && profile.ranged <= 0)) {
        candidate = oipHealerMeleeCandidate(profiles);
    } else if (profiles.length > 2) {
        const key = oipLightWave(profiles);
        if (key) {
            candidate = key === "light-wave-ranged"
                ? oipPlan(key, "ranged", [[OIP_PART.MOVE, 25], [OIP_PART.RANGED_ATTACK, 23], [OIP_PART.HEAL, 2]], "ranged", true)
                : oipPlan(key, "melee", [[OIP_PART.MOVE, 25], [OIP_PART.ATTACK, 25]], "attack", true);
            candidate.noFallback = true;
        } else {
            candidate = oipGeneralSquadCandidate(profiles, capacity);
        }
    } else if (profiles.length === 1) {
        const profile = profiles[0];
        if (profile.attack <= 0 && profile.ranged <= 0) {
            candidate = oipHealerCandidate(profile);
        } else if (profile.attack === 0) {
            // 纯远程/远程+治疗目标永远远程风筝；近战会被一直拉开距离
            candidate = oipRangedCandidate(profile);
        } else {
            candidate = oipSingleCandidate(profile);
            if (!candidate && profile.boosts.length) {
                // 带 ATTACK 的目标会主动贴身：按实际攻/远/奶/血/TOUGH 减伤算近战体型
                candidate = oipBoostedSingleCandidate(profile);
            }
        }
    } else {
        if (profiles.every((profile: any) => profile.attack <= 0 && profile.ranged <= 0)) return null;
        if (oipIsTestedHybridPair(profiles)) {
            candidate = oipPlan("two-light-hybrid", "melee", [
                [OIP_PART.MOVE, 15], [OIP_PART.ATTACK, 14], [OIP_PART.HEAL, 1],
            ], "attack", true);
            candidate.noFallback = true;
        } else {
            candidate = oipTwoCandidate(profiles, capacity);
            if (!candidate) candidate = oipGeneralSquadCandidate(profiles, capacity);
        }
    }
    if (!candidate) return null;

    const recommended = candidate.bodies[0];
    const bodyCost = oipCost(recommended);
    if (bodyCost === null || !oipPlainSpeed(recommended)) return null;
    if (candidate.minCapacity && capacity < candidate.minCapacity) return null;
    if (bodyCost > capacity) {
        if (candidate.noFallback) return null;
        if (candidate.kind === "melee") {
            const targets = profiles.map(oipMeleeTarget);
            const fit = targets.every(Boolean) && oipReducedMelee(recommended, capacity, targets);
            if (fit) return { key: candidate.key + "-budget", kind: "melee", bodies: [fit.body],
                rounds: fit.rounds, allowContact: true, meleeBudget: fit.meleeBudget };
        }
        return oipFallbackPair(profiles, capacity);
    }

    const offense = candidate.offense === "attack"
        ? recommended.filter((part: any) => part === OIP_PART.ATTACK).length * 30
        : recommended.filter((part: any) => part === OIP_PART.RANGED_ATTACK).length * 10;
    // Include contact gaps and boosted TOUGH measured in sim/outer-light-wave.cjs.
    const rounds = candidate.estimatedRounds
        || (profiles.length > 2 ? (profiles.length === 3 ? 40 : 90) : oipRounds(profiles, offense));
    if (!oipFinite(rounds) || rounds < 1) return null;

    const result: any = {
        key: candidate.key,
        kind: candidate.kind,
        bodies: candidate.bodies,
        rounds,
        allowContact: candidate.allowContact,
    };
    if (candidate.boostRes) result.boostRes = candidate.boostRes;
    if (candidate.chaseRanged) result.chaseRanged = true;
    if (candidate.directRecycle) result.directRecycle = true;
    if (candidate.verifiedCounter) result.verifiedCounter = true;
    return result;
}


interface OipCounterTemplate {
    key: string;
    kind: "ranged" | "melee";
    body: string[];
    boostRes: { [mineral: string]: number } | null;
    boostTotal: number;
    rounds: number;
    cost: number;
}

let oipCounterTemplatesCache: OipCounterTemplate[] | null = null;

function oipCounterTemplates(): OipCounterTemplate[] {
    if (oipCounterTemplatesCache) return oipCounterTemplatesCache;
    const out: OipCounterTemplate[] = [];
    for (const r of OIP_RECIPES) {
        if (!r || !Array.isArray(r.segs) || !r.segs.length) { out.push(null as any); continue; }
        const body: string[] = [];
        const boostRes: { [mineral: string]: number } = {};
        for (const [pt, count, mineral] of r.segs) {
            for (let i = 0; i < count; i++) body.push(pt);
            if (mineral) boostRes[mineral] = (boostRes[mineral] || 0) + count * 30;
        }
        if (!body.length || body.length > 50 || !oipPlainSpeed(body)) { out.push(null as any); continue; }
        const cost = oipCost(body);
        if (cost === null || !Number.isFinite(cost)) { out.push(null as any); continue; }
        const boostTotal = Object.keys(boostRes).reduce((n, k) => n + boostRes[k] / 30, 0);
        out.push({
            key: r.key, kind: r.kind, body, boostRes: Object.keys(boostRes).length ? boostRes : null,
            boostTotal, rounds: r.rounds, cost,
        });
    }
    oipCounterTemplatesCache = out;
    return out;
}

/** 队里是否含纯 RA 单位（无 ATTACK、有 RA）：用户规则「只要有纯RA就派远程」。 */
function oipGroupHasPureRanger(profiles: any[]): boolean {
    return Array.isArray(profiles) && profiles.some((u: any) => u && (u.a || 0) === 0 && (u.r || 0) > 0);
}

/** 互斥威胁分桶索引（0..23）：hasMelee*12 + H档*3 + 总输出档（H<=60/200/360；DPS<=120/280）。 */
function oipCounterBucket(profiles: any[]): number {
    let H = 0;
    let dps = 0;
    let hasMelee = 0;
    // 只要队里有纯 RA 就按远程桶选远程风筝候选；含近战/hybrid（u.a>0）且无纯 RA 才进近战桶。
    // 旧写法任一 u.a>0 就 hasMelee=1，会把「1A1R hybrid + 纯RA」整队塞进纯近战桶（全近战候选）。
    const pureRanger = oipGroupHasPureRanger(profiles);
    for (const u of profiles) {
        if (!pureRanger && u.a > 0) hasMelee = 1;
        H += u.heal || 0;
        dps += (u.attack || 0) + (u.ranged || 0);
    }
    const hb = H <= 60 ? 0 : H <= 200 ? 1 : H <= 360 ? 2 : 3;
    const db = dps <= 120 ? 0 : dps <= 280 ? 1 : 2;
    return hasMelee * 12 + hb * 3 + db;
}

function oipUnitExactKey(u: any): string {
    const bprov = (Array.isArray(u.boostProvenance) ? u.boostProvenance : []).map((p: any) => p.type + ":" + p.mineral).sort();
    return [u.a || 0, u.r || 0, u.h || 0, u.m || 0, u.workCount || 0, bprov.join("+")].join(":");
}

function oipGroupExactKey(profiles: any[]): string {
    return profiles.map(oipUnitExactKey).sort().join("|");
}

let oipExactMapCache: Map<string, number[]> | null = null;
function oipExactMap(): Map<string, number[]> {
    if (oipExactMapCache) return oipExactMapCache;
    const m = new Map<string, number[]>();
    for (const row of OIP_EXACT_MAP || []) {
        if (row && typeof row.sig === "string" && Array.isArray(row.recipes) && row.recipes.length) m.set(row.sig, row.recipes);
    }
    oipExactMapCache = m;
    return m;
}

/** 实测反击候选：精确组成签名命中优先（多站位复核主方案排首），其后为该威胁桶备选；按 capacity 过滤。 */
function oipCounterCandidates(units: any, capacity: any): any[] {
    if (!Array.isArray(units) || units.length < 1 || units.length > 6 || !Game || !oipFinite(Game.time)) return [];
    const profiles: any[] = [];
    for (const u of units) {
        const p = oipNormalize(u);
        if (!p || p.unsupported.length > 0 || !(p.hp > 0) || (Number.isFinite(p.until) && p.until <= Game.time)) return [];
        profiles.push(p);
    }
    const exactIds = oipExactMap().get(oipGroupExactKey(profiles)) || [];
    const bucket = oipCounterBucket(profiles);
    const idxList = OIP_BUCKET_CHOICES[bucket] || [];
    const templates = oipCounterTemplates();
    const capOk = !Number.isFinite(capacity) || capacity > 0;
    const exactSet = new Set<number>(exactIds);
    const combined = exactIds.concat(idxList);
    const seenIdx = new Set<number>();
    const out: any[] = [];
    const hasMeleeEnemy = profiles.some((u: any) => u.a > 0);
    const pureRanger = oipGroupHasPureRanger(profiles);
    for (const ti of combined) {
        if (seenIdx.has(ti)) continue;
        seenIdx.add(ti);
        const t = templates[ti];
        if (!t) continue;
        // 有纯 RA 一律只派远程（含精确签名命中的近战也滤掉）；无纯 RA 时混合/近战按近战桶。
        if (pureRanger && t.kind !== "ranged") continue;
        if (!exactSet.has(ti) && t.kind === "melee" && !hasMeleeEnemy) continue;
        if (Number.isFinite(capacity) && (!capOk || t.cost > capacity)) continue;
        const plan: any = {
            key: t.key, kind: t.kind, bodies: [t.body.slice()], rounds: t.rounds,
            allowContact: true, verifiedCounter: true,
        };
        if (t.boostRes) plan.boostRes = { ...t.boostRes };
        out.push(plan);
    }
    // 用户 2026-12-30：外矿防守优先加体型而不是加强化 —— 无论精确/分桶候选是否命中，
    // 补一个该类型的最大无强化候选（ru_22 / mu_22）进池；能否采用由模拟验证表/容量窗口决定。
    const fallbackKind = pureRanger ? "ranged" : hasMeleeEnemy ? "melee" : null;
    if (fallbackKind) {
        const t = templates.find((it: any) => it && it.kind === fallbackKind && !it.boostRes);
        if (t && !out.some((p: any) => p.key === t.key)
            && !(Number.isFinite(capacity) && t.cost > capacity)) {
            out.push({
                key: t.key, kind: t.kind, bodies: [t.body.slice()], rounds: t.rounds,
                allowContact: true, verifiedCounter: true,
            });
        }
    }
    return out;
}

/** 选方案总入口：优先返回精确签名/威胁桶的实测反击方案，无可负担方案时退回旧解析选型。 */
function oipChoose(units: any, capacity: any): any {
    const verified = oipCounterCandidates(units, capacity);
    if (verified.length) return verified[0];
    const legacy = oipLegacyChoose(units, capacity);
    // 硬规则兜底：有纯 RA 时宁可无方案等待也不退成近战。
    if (legacy && oipGroupHasPureRanger(units) && legacy.kind !== "ranged") return null;
    return legacy;
}

/** 是否有针对该入侵编队的已验证反制方案（非空 1..6 只有效 profile 且桶候选非空）。 */
function oipHasCounter(units: any): boolean {
    if (!Array.isArray(units) || units.length < 1 || units.length > 6) return false;
    return oipCounterCandidates(units, Infinity).length > 0;
}

/** 对外接口（挂 global.OuterInvaderPlan，与 JS 版同名同序）。 */
const pro: any = {
    /** 敌方爬 → 纯数据 profile（不认识就 null）。 */
    profile: oipProfile,
    /** 选一套反制方案。 */
    choose: oipChoose,
    /** 跳过 verifiedCounter 库的旧解析选型（反制库额度耗尽后的有界兜底用）。 */
    legacyChoose: oipLegacyChoose,
    /** 精确组成/威胁桶对应的实测反击候选列表（主方案优先，含后备档位）。 */
    candidates: oipCounterCandidates,
    /** 是否已有针对该入侵编队的实测反制方案。 */
    hasCounter: oipHasCounter,
    /** Light 波次小队判定（light-wave-ranged / light-wave-melee / null）。 */
    lightWave: oipLightWave,
    /** 是否通用外矿 Invader 小队（2..5 只）。 */
    isGeneralSquad: oipIsGeneralSquad,
    /** 是否实测过的双纯 RA。 */
    isTestedRangerPair: oipIsTestedRangerPair,
    /** 是否实测过的双轻 hybrid。 */
    isTestedHybridPair: oipIsTestedHybridPair,
    /** 是否实测过的「强化混编攻击手 + 纯治疗」两怪组合。 */
    isTestedFighterHealerPair: oipIsTestedFighterHealerPair,
    /** 是否实测过的「强化进攻手 + 无强化搭档」kiter 家族。 */
    isTestedBoostedHybridRangerPair: oipIsTestedBoostedHybridRangerPair,
    /** 是否实测过的双纯近战。 */
    isTestedMeleePair: oipIsTestedMeleePair,
    /** 是否实测过的「纯远程 + hybrid」两怪组合。 */
    isTestedRangedHybridPair: oipIsTestedRangedHybridPair,
    /** 是否实测过的「纯远程 + 纯奶」两怪组合。 */
    isTestedRangedHealerPair: oipIsTestedRangedHealerPair,
    /** body 费用。 */
    cost: oipCost,
    /** 是否平地满速。 */
    plainSpeed: oipPlainSpeed,
    /** 容量不足时的削体型近战。 */
    fitMelee: oipReducedMelee,
    /** 非强化 kiter 搜索。 */
    boostedKiter: oipUnboostedKiter,
    /** 校验外部传入的预算体型。 */
    supportsMeleeBudget: oipSupportsMeleeBudget,
};

global.OuterInvaderPlan = pro;

export { pro as outerInvaderPlan };
