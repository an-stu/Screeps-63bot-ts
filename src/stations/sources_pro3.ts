/**
 * 原 modules/station_sources.js 的 pro 对象方法分片 3/7（共享 sourcesPro/srcConst）。
 * 含 Invader 威胁/双怪情报、散兵与 kiter 防守编组、撤退状态与出口/路线工具方法。
 */
import { sourcesPro as pro, srcConst } from "./sources_shared";

/**
 * 官方引擎实测事实（engine/src/processor/intents/creeps/keepers/pretick.js 与 rangedAttack.js）：
 *  · Source Keeper 无强化（17T/13M/10A/10RA），不追人，只往绑定 source 走；
 *    贴身（d≤1）同 tick 打 attack(300)+ranged(100)=400，d=2~3 打 ranged(100)，d≥4 完全打不到。
 *  · T3RA 16×RA(XKHO2) 单点 rangedAttack = 640（无距离衰减、无近战反伤），5000 血 Keeper 约 8t 点掉；
 *    4×HEAL 未强化自奶 48/t，1~2 只 Keeper 在 range 3 对射时奶量足以覆盖减伤后的掉血。
 */
function keeperRaLiveKeepers(room: any): any[] {
    return pro.defenseHostiles(room).filter((c: any) =>
        c && c.owner && c.owner.username === "Source Keeper" && pro.outerHostileIsThreat(c));
}

function keeperRaHealSelf(creep: any): void {
    // 引擎 tick.js 先结算伤害再加治疗并封顶 hitsMax：满血按下也能奶到本 tick 受到的伤害；
    // heal 不挡 rangedAttack / move（intents.js priorities 已核实）。仅当 HEAL 部件全毁（hits=0）时不按。
    if (creep.getActiveBodyparts?.(HEAL) > 0) creep.heal(creep);
}

function keeperRaExitGoal(creep: any, toRoomName: any): { x: number; y: number } | null {
    if (!toRoomName || typeof creep.room.findExitTo !== "function") return null;
    const dir = creep.room.findExitTo(toRoomName);
    if (dir === TOP) return { x: creep.pos.x, y: 0 };
    if (dir === BOTTOM) return { x: creep.pos.x, y: 49 };
    if (dir === LEFT) return { x: 0, y: creep.pos.y };
    if (dir === RIGHT) return { x: 49, y: creep.pos.y };
    return null;
}

function keeperRaPickShootTarget(creep: any, sks: any[], invaders: any[], preferSk: boolean): any {
    const inRange = (arr: any[]) => arr.filter((c: any) => c && c.pos && creep.pos.getRangeTo(c.pos) <= 3)
        .sort((a: any, b: any) => a.hits - b.hits || creep.pos.getRangeTo(a.pos) - creep.pos.getRangeTo(b.pos));
    const skHit = inRange(sks);
    const invHit = inRange(invaders);
    if (preferSk && skHit.length) return skHit[0];
    if (invHit.length) return invHit[0];
    return skHit.length ? skHit[0] : null;
}

/**
 * 3×3 局部安全步（不跑 PathFinder，单只 T3RA 极低 CPU）：
 *  · avoidSk=true（风筝/撤退）：优先远离 Keeper 伤害圈（d≥4 零伤害），不滞留 range≤2，再兼顾射界与出口推进；
 *  · avoidSk=false（接近目标）：候选落点绝不进入任何 Keeper 的 range < minSkFloor，再逼近 goalRange 内的 goal。
 */
function keeperRaBestStep(
    creep: any,
    sks: any[],
    opts: {
        goal?: { x: number; y: number } | null;
        goalRange?: number;
        avoidSk?: boolean;
        minSkFloor?: number;
        shootTarget?: any;
        goalWeight?: number;
    },
): { x: number; y: number } | null {
    if (creep.fatigue > 0) return null;
    const room = creep.room;
    const px = creep.pos.x;
    const py = creep.pos.y;
    const terrain = Game.map?.getRoomTerrain?.(room.name);
    const wallMask = typeof TERRAIN_MASK_WALL !== "undefined" ? TERRAIN_MASK_WALL : 1;
    const swampMask = typeof TERRAIN_MASK_SWAMP !== "undefined" ? TERRAIN_MASK_SWAMP : 2;
    const hasLook = typeof room.lookForAt === "function";
    const avoidSk = opts.avoidSk !== false;
    const minSkFloor = opts.minSkFloor ?? (avoidSk ? 0 : 3);
    const goal = opts.goal || null;
    const goalRange = opts.goalRange ?? 0;
    const goalWeight = opts.goalWeight ?? 40;
    let best: { x: number; y: number } | null = null;
    let bestScore = -Infinity;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            const x = px + dx;
            const y = py + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            const pos = (dx === 0 && dy === 0) ? creep.pos : new RoomPosition(x, y, room.name);
            if (typeof pos.walkable === "function") {
                if (!pos.walkable()) continue;
            } else if (terrain && typeof terrain.get === "function" && terrain.get(x, y) === wallMask) continue;
            if (hasLook) {
                const there = room.lookForAt(LOOK_CREEPS, x, y) || [];
                if (there.some((c: any) => c && c.name !== creep.name)) continue;
            }
            let minSk = 50;
            let skDmg = 0;
            let pressure = 0;
            for (const s of sks) {
                const d = Math.max(Math.abs(x - s.pos.x), Math.abs(y - s.pos.y));
                if (d < minSk) minSk = d;
                if (d <= 1) skDmg += 400;
                else if (d <= 3) skDmg += 100;
                // 平滑排斥势场：消除多只 SK 围成半圆时「所有邻格 skDmg 与原地相同」的局部平台死锁
                if (d < 6) pressure += 6 - d;
            }
            const goalD = goal ? Math.max(Math.abs(goal.x - x), Math.abs(goal.y - y)) : 0;
            let score = 0;
            if (avoidSk) {
                if (minSk < minSkFloor) score -= 100000 + (minSkFloor - minSk) * 10000;
                score += -skDmg * 100 - pressure * 150 - goalD * goalWeight;
                if (opts.shootTarget && opts.shootTarget.pos
                    && Math.max(Math.abs(opts.shootTarget.pos.x - x), Math.abs(opts.shootTarget.pos.y - y)) <= 3) {
                    score += 500;
                }
            } else {
                if (minSk < minSkFloor) score -= 100000 + (minSkFloor - minSk) * 10000;
                if (goal) score += goalD <= goalRange ? 5000 - goalD * 10 : -goalD * 100;
                score -= skDmg * 20;
            }
            // 只有已经脱险（或本来就朝目标接近）才给原地奖励，防止在险境平台里选「不动」
            if (dx === 0 && dy === 0 && (avoidSk ? pressure === 0 : true)) score += 15;
            if (terrain && typeof terrain.get === "function" && terrain.get(x, y) === swampMask) score -= 80;
            if (score > bestScore) { bestScore = score; best = { x, y }; }
        }
    }
    return best;
}

function keeperRaMoveStep(creep: any, step: { x: number; y: number } | null): void {
    if (!step || (step.x === creep.pos.x && step.y === creep.pos.y)) return;
    creep.move(creep.pos.getDirectionTo(new RoomPosition(step.x, step.y, creep.room.name)));
}

export const sourceMethods3: any = {
    /**
     * 玩家的 Power Bank 收割爬（如 Dakryolith 的 PowerHarvester1E33S30）只是**路过**
     * 外矿房：带 ATTACK 部件但不打我们的爬。按不存在处理，不触发外矿防守、民用暂停
     * 或 otherHostiles 记账（用户 2026-12-06）。只豁免玩家爬；Invader NPC 永远算威胁。
     */
    outerHostileIsPassiveHarvester(creep: any) {
        if (!creep || creep.my || !creep.owner) return false;
        if (creep.owner.username === "Invader") return false;
        return /^power[\s_-]*harvester/i.test(String(creep.name || ""));
    },
    /** FIND_HOSTILE_CREEPS 也含别人无武装的矿工/搬运；外矿只认活攻击部件。 */
    outerHostileIsThreat(creep: any) {
        if (!creep || creep.my) return false;
        if (pro.outerHostileIsPassiveHarvester(creep)) return false;
        if (typeof creep.getActiveBodyparts === "function")
            return creep.getActiveBodyparts(ATTACK) > 0 || creep.getActiveBodyparts(RANGED_ATTACK) > 0;
        // 拿不到 body 的情报不当作「无攻击性」，保守按威胁处理。
        return !Array.isArray(creep.body) || creep.body.some((p: any) => p && p.hits !== 0
            && (p.type === ATTACK || p.type === RANGED_ATTACK));
    },
    /**
     * 双 Invader 情报：房里正好两只、无塔/rampart/invader core/keeper lair 才登记，
     * 返回按 heal 降序的 targets 与存活截止 until（供防守爬可行性预算）。
     */
    outerInvaderDuoIntel(room: any, invaders: any) {
        if (room.controller?.owner && !room.controller.my) return;
        if (invaders.some((c: any) => !c.id || !c.body?.length || !Number.isFinite(c.hits) || !Number.isFinite(c.ticksToLive))) return;
        if (pro.defenseHostileStructures(room).some((s: any) => s.structureType === STRUCTURE_TOWER
            || s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_INVADER_CORE
            || s.structureType === STRUCTURE_KEEPER_LAIR)) return;
        // 这个顺序只用于**可行性预算**（按最坏情况先算掉 heal 单位）；实战选目标在
        // fightOuterInvaderDuo 里按距离重排（2026-11-29：先打近的，不固定先打 heal）。
        const targets = invaders.map(pro.outerInvaderDuoStats)
            .sort((a: any, b: any) => b.heal - a.heal || (a.id < b.id ? -1 : 1));
        // 近战防守爬能拦住「近战 + 奶妈」，拦不住纯远程风筝组合，别乐观估算。
        if (!targets.some((t: any) => t.attack) || targets.some((t: any) => t.ranged && !t.attack)) return;
        return {key: targets.map((t: any) => t.id).sort().join(":"), targets,
            until: Game.time + Math.min(...invaders.map((c: any) => c.ticksToLive))};
    },
    /** 估算 melee 防守爬打完 duo 需要多少 tick：逐只按剩余 heal/toughness 折算，伤害超预算返回 0。 */
    outerInvaderDuoFightTicks(targets: any, body: any, hits: any) {
        const attack = pro.outerInvaderDuoStats({body}).attack;
        if (!attack || !body.some((p: any) => p.type === MOVE && p.hits > 0)
            || !body.some((p: any) => p.type === HEAL && p.hits > 0)) return 0;
        let rounds = 0; let damage = 3 * targets.reduce((n: any, t: any) => n + t.ranged, 0);
        for (let i = 0; i < targets.length; i++) {
            const target = targets[i]; const remaining = targets.slice(i);
            const net = attack - remaining.reduce((n: any, t: any) => n + t.heal, 0) / target.toughness;
            if (net <= 0) return 0;
            const ticks = Math.ceil((target.hits + target.extraArmor) / net);
            rounds += ticks;
            // ATTACK 与 HEAL 互斥，接触期间不能自奶；近战目标还会在意图之外自动反伤。
            damage += ticks * remaining.reduce((n: any, t: any) => n + t.attack + t.ranged, target.attack);
        }
        let armor = 0;
        for (const p of body) { if (p.type === ATTACK) break; armor += Math.max(0, p.hits); }
        // 第一片 ATTACK 被磨掉一点可以接受，但不能预算到打穿它，否则伤害估算失真。
        return rounds > 0 && damage < Math.min(hits * 0.65, armor + 100) ? rounds : 0;
    },
    /** 给 duo 挑现有防守爬：按行军距离取最近，且剩余寿命要够「往返 + 打完」。 */
    outerInvaderDuoFighter(roomName: any, state: any) {
        const duo = state.count === 2 && state.duo;
        if (!duo || Game.time >= duo.until || Game.time - state.lastSeen > srcConst.OUTER_INVADER_DUO_INTEL_TTL) return;
        let best: any; let rank = Infinity;
        for (const c of pro.outerDefenseAssignments(roomName)) {
            if (c.spawning || c.headTask().invaderDuoAbandoned === duo.key
                || (typeof c.lastTask === "function" && c.lastTask()?.taskName !== "outerDefense")) continue;
            const edge = pro.outerRetreatEdgeDistance(c.pos, roomName);
            const travel = c.room.name === roomName ? 0 : edge >= 0 ? edge + 10
                : Game.map.getRoomLinearDistance(c.room.name, roomName) * 50;
            const rounds = pro.outerInvaderDuoFightTicks(duo.targets, c.body || [], c.hits);
            if (!rounds || (c.ticksToLive || 0) <= rounds + travel || Game.time + travel + rounds >= duo.until) continue;
            if (travel < rank || (travel === rank && (!best || c.name < best.name))) { best = c; rank = travel; }
        }
        return best;
    },
    // A patrol may clear a small raid only if active parts can outlast
    // the exchange. Never send it back into a wave assigned to the T3 unit.
    keeperPatrolCanEngage(creep: any, name: string) {
        const intel = Memory.rooms[name]?.outerInvaderIntel;
        if (!intel || intel.mixed || intel.unknown || !intel.units?.length) return false;
        const live = intel.units.filter((u: any) => u?.until > Game.time);
        if (!live.length || live.length > 2 || creep.hits < creep.hitsMax * 0.7) return false;
        if (pro.keeperInvaderSquadAssigned(name)) return false;
        const incoming = live.reduce((sum: number, u: any) => sum + u.attack + u.ranged, 0);
        const heal = live.reduce((sum: number, u: any) => sum + u.heal, 0);
        const net = pro.outerInvaderDuoStats(creep).attack - heal;
        if (!(net > 0) || incoming >= 180 || heal >= 180) return false;
        if (live.some((u: any) => !Number.isFinite(u.hp) || u.unsupported?.length)) return false;
        const hp = live.reduce((sum: number, u: any) => sum + u.hp, 0);
        const retaliation = Math.max(...live.map((u: any) => u.attack));
        return (incoming + retaliation) * (Math.ceil(hp / net) + 4) < creep.hits * 0.65;
    },
    keeperInvaderSquadBody() {
        // XGHO2 TOUGH 盾在前吸伤、HEAL 居中续航、XKHO2 RA 深护输出、MOVE 垫底保移速。
        // 120 组/套件引擎矩阵：T3双远程 / T3双远程+奶 / 540与720重奶均 100% 清场、最低血量≥87%、RA全存活。
        return {
            body: ManagerCreeps.calcBodyPart([[TOUGH, 5], [HEAL, 4], [RANGED_ATTACK, 16], [MOVE, 25]]),
            boostRes: { XGHO2: 5 * 30, XKHO2: 16 * 30 }, // 150 XGHO2 + 480 XKHO2
        };
    },
    /**
     * Keeper 房小规模 Invader 波的紧凑配置（vlab 真实引擎 4.3.3 对 E56S25 型
     * 3 单位波：1 只 3RA + 2 只 5HEAL（一只 XLHO2 强化）逐一验证清场）：
     *  - 混合 T3/T1：2 LO + 8 XKHO2 + 2 KO + 12 MOVE，24 部件/2600 能量，
     *    强化 XKHO2 240 + KO 60 + LO 60，35 tick 清场且满血；
     *  - 全 T2 零 T3：1 LHO2 + 11 KHO2 + 12 MOVE，24 部件/2500 能量，
     *    强化 LHO2 30 + KHO2 330，51 tick 清场且满血（KHO2 缺货时不选）；
     *  - 全 T1：2 LO + 19 KO + 21 MOVE，42 部件/4400 能量，
     *    强化 LO 60 + KO 570，29 tick 清场且满血；
     *  - 兜底仍保留原 50 部件全 T3 重体型（面对高火力/高 HP 波时使用）。
     * fightTicks 取模拟实测清场 tick，recoveryMargin 为经济回本余量；派发前要求
     * 生成 + 强化 + 行军 + 战斗 + 余量全部小于敌方剩余 TTL，确保来得及打完。
     */
    keeperInvaderCompactConfigs() {
        const rep = (type: any, n: any) => Array.from({ length: n }, () => type);
        return [
            {
                key: "compact_mixed_t3_t1",
                body: [...rep(HEAL, 2), ...rep(RANGED_ATTACK, 8), ...rep(RANGED_ATTACK, 2), ...rep(MOVE, 12)],
                boostRes: { LO: 60, XKHO2: 240, KO: 60 },
                fightTicks: 35, recoveryMargin: 300,
            },
            {
                key: "compact_t2_no_t3",
                body: [...rep(HEAL, 1), ...rep(RANGED_ATTACK, 11), ...rep(MOVE, 12)],
                boostRes: { LHO2: 30, KHO2: 330 },
                fightTicks: 51, recoveryMargin: 300,
            },
            {
                key: "compact_t1_only",
                body: [...rep(HEAL, 2), ...rep(RANGED_ATTACK, 19), ...rep(MOVE, 21)],
                boostRes: { LO: 60, KO: 570 },
                fightTicks: 29, recoveryMargin: 300,
            },
            {
                key: "heavy_t3_full",
                ...pro.keeperInvaderSquadBody(),
                fightTicks: 30, recoveryMargin: 600,
            },
        ];
    },
    /**
     * 4 单位高治疗 Invader 波（现场 E56S25：1 只 3RA + 3 只 5HEAL XLHO2，总治疗 720/t、
     * 总 HP 4000）。vlab 真实引擎 4.3.3 多次重复实测：
     *  · 旧 50 部件全 T3 重体型（16RA，640 dps）打不穿治疗，超时 0 伤害；
     *  · 20RA+20M 全 XKHO2（800 dps，40 部件/4000 能量/600 XKHO2）13 tick 清场且仅掉 70 血；
     *  · 18RA+18M 全 XKHO2（720 dps，36 部件/3600 能量/540 XKHO2）36 tick 清场（5/5 通过）；
     *  · 17RA+17M 全 XKHO2（680 dps，34 部件/3400 能量/510 XKHO2）44 tick 清场（4/4 通过）；
     *  · 无 T3 库存兜底 37RA+13M 全 KO（T1，1110 KO）45 tick 清场且几乎满血。
     * 优先小体型/少强化；TTL 更紧时自动退到清场更快的 ra20_t3。
     */
    keeperInvaderHeavyHealConfigs() {
        const rep = (type: any, n: any) => Array.from({ length: n }, () => type);
        return [
            {
                key: "compact_ra18_t3",
                body: [...rep(RANGED_ATTACK, 18), ...rep(MOVE, 18)],
                boostRes: { XKHO2: 18 * 30 },
                fightTicks: 36, recoveryMargin: 300,
            },
            {
                key: "compact_ra20_t3",
                body: [...rep(RANGED_ATTACK, 20), ...rep(MOVE, 20)],
                boostRes: { XKHO2: 20 * 30 },
                fightTicks: 13, recoveryMargin: 300,
            },
            {
                key: "compact_ra17_t3",
                body: [...rep(RANGED_ATTACK, 17), ...rep(MOVE, 17)],
                boostRes: { XKHO2: 17 * 30 },
                fightTicks: 44, recoveryMargin: 300,
            },
            {
                key: "compact_t1_ra37",
                body: [...rep(RANGED_ATTACK, 37), ...rep(MOVE, 13)],
                boostRes: { KO: 37 * 30 },
                fightTicks: 45, recoveryMargin: 300,
            },
        ];
    },
    keeperInvaderSquadAssigned(targetName: any) {
        if (!targetName || !Game.creeps) return false;
        const game: any = Game;
        if (game._keeperRaTick !== Game.time) {
            game._keeperRaTick = Game.time;
            game._keeperRaRooms = new Set<string>();
            for (const c of Object.values(Game.creeps) as any[]) {
                if (c?.memory?.role !== "outerHarvestDefenser") continue;
                for (const task of c.memory.tasks || []) {
                    if (task?.taskName === "outerDefense" && task.keeperInvaderRa)
                        game._keeperRaRooms.add(task.roomName);
                }
            }
        }
        return game._keeperRaRooms.has(targetName);
    },
    keeperInvaderSquadPlan(harRoom: any, spawnRoom: any, data: any, targetName: any) {
        targetName = targetName || (harRoom && harRoom.name);
        if (!targetName || !spawnRoom) return null;
        if (!pro.isKeeperRoom(harRoom, targetName)) return null;
        if (!harRoom && !Memory.rooms[targetName]?.outerInvaderIntel?.units?.length) return null;
        if (harRoom && !pro.defenseHostiles(harRoom).some((c: any) => c.owner?.username === "Invader")) return null;
        if (pro.keeperInvaderSquadAssigned(targetName)) return null;
        const cap = spawnRoom.getEnergyCapacityAvailable?.() ?? spawnRoom.energyCapacityAvailable;
        let invCount = 0;
        let aggCount = 0;
        let totalHeal = 0;
        let totalIncoming = 0;
        let totalHp = 0;
        let maxInvaderTtl = 0;
        let hasFiniteTtl = false;
        const mem = Memory.rooms && Memory.rooms[targetName];
        if (harRoom) {
            if (pro.defenseHostileStructures(harRoom)
                .some((s: any) => [STRUCTURE_TOWER, STRUCTURE_RAMPART, STRUCTURE_INVADER_CORE]
                    .includes(s.structureType))) return null;
            const contacts = pro.defenseHostiles(harRoom);
            if (contacts.some((c: any) => c.owner?.username !== "Invader"
                && c.owner?.username !== "Source Keeper" && pro.outerHostileIsThreat(c))) return null;
            const allInvaders = contacts
                .filter((c: any) => c.owner && c.owner.username === "Invader");
            const invaders = allInvaders.filter((c: any) => pro.outerInvaderIsAggressive(c));
            if (allInvaders.some((c: any) => !Number.isFinite(c.ticksToLive) || !c.body?.length)) return null;
            invCount = allInvaders.length;
            aggCount = invaders.length;
            for (const c of allInvaders) {
                const ds = pro.outerInvaderDuoStats(c);
                totalHp += Number.isFinite(c.hits) ? c.hits : 1000;
                totalHeal += ds.heal || 0;
                totalIncoming += (ds.attack || 0) + (ds.ranged || 0);
                if (Number.isFinite(c.ticksToLive)) {
                    hasFiniteTtl = true;
                    if (c.ticksToLive > maxInvaderTtl) maxInvaderTtl = c.ticksToLive;
                }
            }
        } else {
            // 全房撤退后常无视野（Game.rooms[targetName] 为 undefined），改读落盘情报 outerInvaderIntel。
            // A Keeper and its lair are excluded from mixed by observe().
            const intel = mem && mem.outerInvaderIntel;
            if (!intel || intel.mixed || intel.unknown || !Array.isArray(intel.units) || !intel.units.length) return null;
            if (mem.invaderCore && mem.invaderCore.lastSeen && Game.time - mem.invaderCore.lastSeen <= 3000) return null;
            if (intel.units.some((u: any) => !Number.isFinite(u?.until))) return null;
            const liveUnits = intel.units.filter((u: any) => u && Number.isFinite(u.until) && u.until > Game.time);
            invCount = liveUnits.length;
            aggCount = liveUnits.filter((u: any) => (u.attack || 0) > 0 || (u.ranged || 0) > 0).length;
            totalHp = liveUnits.reduce((sum: any, u: any) => sum + (Number.isFinite(u.hp) ? u.hp : 1000), 0);
            totalHeal = liveUnits.reduce((sum: any, u: any) => sum + (u.heal || 0), 0);
            totalIncoming = liveUnits.reduce((sum: any, u: any) => sum + (u.attack || 0) + (u.ranged || 0), 0);
            for (const u of liveUnits) {
                hasFiniteTtl = true;
                const ttl = u.until - Game.time;
                if (ttl > maxInvaderTtl) maxInvaderTtl = ttl;
            }
        }
        // 与最后一次视野记录的 expireAt 对齐（防止过时/偏大的 until 放行残余波）。
        if (mem) {
            for (const exp of [mem.outerInvaderSeen && mem.outerInvaderSeen.expireAt, mem.outerRetreat && mem.outerRetreat.expireAt]) {
                if (Number.isFinite(exp)) {
                    const ttl = exp - Game.time;
                    if (!hasFiniteTtl || ttl < maxInvaderTtl) {
                        maxInvaderTtl = ttl;
                        hasFiniteTtl = true;
                    }
                }
            }
        }
        // One high-output attacker with dedicated healers can also pin a mine.
        // Do not pay for a specialist against healers alone or a light duo.
        // A 50-part solo cannot withstand a core garrison casting several
        // thousand damage per volley, even behind the complete TOUGH shield.
        if (!aggCount || totalIncoming >= 5000) return null;
        // 轻型双怪留给常驻巡逻，重火力或重治疗才升级。
        // 但高火力强化小队（合计有效火力 ≥180/t，如两只 XKHO2 远程 240/t）必须放行：
        // 中九房 guardLegacy=false 且传统 outerInvaderCount>0 拦截，卡在 <3 会零防守空等 TTL（E56S26 实测）。
        if (invCount < 3 && totalHeal < 180 && totalIncoming < 180) return null;
        // 必须从最后一次视野确认到明确剩余寿命，未知寿命一律不盲派强化兵。
        if (!hasFiniteTtl) return null;
        // 小规模低火力波（单只攻击手 + 治疗）用 vlab 验证过的紧凑配置；
        // 4 单位/高治疗（XLHO2 重奶）波改用高 DPS 轻量 RA 编组，不能沿用打不动的 16RA 重装。
        const compactWave = invCount >= 3 && aggCount <= 1 && totalIncoming <= 60
            && totalHeal >= 180 && totalHp <= 4000;
        const heavyHealWave = totalHp > 3000 || totalHeal >= 400 || invCount >= 4;
        const candidates = compactWave
            ? (heavyHealWave ? pro.keeperInvaderHeavyHealConfigs() : pro.keeperInvaderCompactConfigs())
            : [{ key: "heavy_t3_full", ...pro.keeperInvaderSquadBody(), fightTicks: 30, recoveryMargin: 600 }];
        // 行军时间优先取实测路线 pathTime，而不是可能含出生/驻留等待、被 600 上限
        // 放大的 keeperTravelTime；否则 E56S25 这类 600 会凭空吃掉 428 tick 窗口。
        const pickTravel = (sd: any) => {
            const p = Number(sd && sd.pathTime);
            const k = Number(sd && sd.keeperTravelTime);
            if (p > 0 && k > 0) return Math.min(p, k);
            return p > 0 ? p : (k > 0 ? k : 0);
        };
        let travel = 0;
        const ss = mem && mem[pro.stationName];
        if (ss && typeof ss === "object") {
            for (const sid in ss) {
                const sd = ss[sid];
                if (!sd || typeof sd !== "object") continue;
                const t = pickTravel(sd);
                if (t > travel) travel = t;
            }
        }
        if (!travel) {
            travel = pickTravel(data)
                || Game.map.getRoomLinearDistance(spawnRoom.name, targetName) * 50 + 25;
        }
        let cfg: any = null;
        for (const cand of candidates) {
            if (Number.isFinite(cap) && cand.body.reduce((sum: number, part: BodyPartConstant) =>
                sum + BODYPART_COST[part], 0) > cap) continue;
            const fightTicks = Number.isFinite(cand.fightTicks) ? cand.fightTicks : 30;
            const recovery = Number.isFinite(cand.recoveryMargin) ? cand.recoveryMargin : 600;
            // 要求 生成 + 强化 + 行军 + 实测战斗 + 回本余量 全部放进敌方剩余寿命。
            if (cand.body.length * 3 + 50 + travel + fightTicks + recovery >= maxInvaderTtl) continue;
            if (!global.StationLab || !StationLab.boostAble(spawnRoom, cand.boostRes)) continue;
            cfg = cand;
            break;
        }
        if (!cfg) return null;
        return cfg;
    },
    retireKeeperInvaderRa(creep: any) {
        if (!creep) return;
        creep.memory.directRecycle = true;
        return creep.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    },
    outerDefenseKeeperInvaderRa(creep: any, task: any) {
        if (!creep || !task || !task.roomName) return;
        // 必须带足本编制要求的 XKHO2 RA 与 XGHO2 TOUGH 强化（未强化满在出门接战前立即回收，不白烧 TTL）；
        // 旧在途爬无 squadBoostRes 时回退原 600 XKHO2（20 RA）判据。
        if (!creep.memory.keeperInvaderRaEngaged && creep.memory.boostDoneTime !== Game.time) {
            // 通用强化校验：按 squadBoostRes 里每种化合物要求的部件数逐个核对，支持
            // 混搭 T3/T1/T2 配置（旧逻辑只认 XKHO2/XGHO2，会把混合配置误回收）。
            // 按 boost 字段计数，不看 p.hits：掉血时前部部件 hits 会归 0 但 boost 仍在
            // （回血可恢复），用 hits>0 会误判未强化而提前回收。
            const br = creep.memory.squadBoostRes || { XKHO2: 600 };
            const body = creep.body || [];
            for (const resType in br) {
                const need = Math.ceil((Number(br[resType]) || 0) / 30);
                if (need <= 0) continue;
                const have = body.filter((p: any) => p && p.boost === resType).length;
                if (have < need) return pro.retireKeeperInvaderRa(creep);
            }
        }
        const homeName = creep.memory.roomName || (creep.mainRoom && creep.mainRoom()?.name) || task.roomName;
        const sks = keeperRaLiveKeepers(creep.room);
        let nearestSkDist = Infinity;
        for (const s of sks) {
            const d = creep.pos.getRangeTo(s.pos);
            if (d < nearestSkDist) nearestSkDist = d;
        }
        const atTarget = creep.room.name === task.roomName;
        const live = pro.defenseHostiles(creep.room)
            .filter((c: any) => c.owner && c.owner.username === "Invader");

        // 清场后回主房 directRecycle 前：若附近（≤6 格）还有 Source Keeper，先边自奶边退边还手脱离 Keeper 圈，
        // 不直接切 recycleCreep 沿路挨打；脱战（>6 格/回主房）或 40t 兜底超时后再回收（recycleCreep 内也会自奶）。
        const targetRoom = Game.rooms[task.roomName];
        const inTargetClear = atTarget && !live.length;
        let inTransitClear = false;
        if (!atTarget && targetRoom) {
            inTransitClear = !pro.defenseHostiles(targetRoom)
                .some((c: any) => c.owner && c.owner.username === "Invader");
        }
        if (inTargetClear || inTransitClear) {
            if (creep.room.name !== homeName && sks.length && nearestSkDist <= 6) {
                const since = creep.memory.keeperRaRetreatAt ?? Game.time;
                creep.memory.keeperRaRetreatAt = since;
                if (Game.time - since <= 40) {
                    keeperRaHealSelf(creep);
                    const st = keeperRaPickShootTarget(creep, sks, live, true);
                    if (st) creep.rangedAttack(st);
                    const step = keeperRaBestStep(creep, sks, {
                        goal: keeperRaExitGoal(creep, homeName), goalRange: 0, avoidSk: true,
                        minSkFloor: nearestSkDist >= 4 ? 4 : 0, goalWeight: 40, shootTarget: st,
                    });
                    keeperRaMoveStep(creep, step);
                    return;
                }
            }
            if (creep.memory.keeperRaRetreatAt !== undefined) delete creep.memory.keeperRaRetreatAt;
            return pro.retireKeeperInvaderRa(creep);
        }
        if (creep.memory.keeperRaRetreatAt !== undefined) delete creep.memory.keeperRaRetreatAt;

        // 在途（目标房仍有 Invader）：行军途中遇 Keeper 贴近（≤4 格）先绕开并自奶还手，不沿道路硬吃伤害。
        if (!atTarget) {
            keeperRaHealSelf(creep);
            if (sks.length && nearestSkDist <= 4) {
                const st = keeperRaPickShootTarget(creep, sks, live, true);
                if (st) creep.rangedAttack(st);
                const step = keeperRaBestStep(creep, sks, {
                    goal: keeperRaExitGoal(creep, task.roomName) || { x: 25, y: 25 },
                    goalRange: 0, avoidSk: true, minSkFloor: nearestSkDist >= 4 ? 4 : 0, goalWeight: 80, shootTarget: st,
                });
                keeperRaMoveStep(creep, step);
                return;
            }
            const defenseData = Memory.rooms[task.roomName]
                && Memory.rooms[task.roomName][pro.stationName]
                && Memory.rooms[task.roomName][pro.stationName][task.id];
            if (!defenseData || !pro.moveOuterCarrierOnRoad(creep, task, defenseData, -1)) {
                creep.moveTo(new RoomPosition(25, 25, task.roomName));
            }
            return;
        }

        creep.memory.keeperInvaderRaEngaged = true;
        keeperRaHealSelf(creep);
        // 优先集火 3 格内低血攻击手（RANGED_ATTACK / ATTACK）；追击到 range 3 射程即可，不再贴到 range 2。
        const attackers = live.filter((h: any) => (h.body || []).some((p: any) =>
            p && p.hits > 0 && (p.type === RANGED_ATTACK || p.type === ATTACK)));
        const list = (attackers.length ? attackers : live).slice().sort((a: any, b: any) => {
            const aIn3 = creep.pos.getRangeTo(a) <= 3 ? 0 : 1;
            const bIn3 = creep.pos.getRangeTo(b) <= 3 ? 0 : 1;
            if (aIn3 !== bIn3) return aIn3 - bIn3;
            if (a.hits !== b.hits) return a.hits - b.hits;
            return creep.pos.getRangeTo(a) - creep.pos.getRangeTo(b);
        });

        if (sks.length && nearestSkDist <= 4) {
            const sksIn2 = sks.filter((s: any) => creep.pos.getRangeTo(s.pos) <= 2);
            const sksIn3 = sks.filter((s: any) => creep.pos.getRangeTo(s.pos) <= 3);
            // 站着点杀 SK 只在血盾完整（hits ≥ 90%，TOUGH 部件有 hits 吃 XGHO2 减伤）且非围攻/非贴身时划算：
            // 掉出 TOUGH 血量带后自奶只有 ≤48/t，换血净亏且易在 range 3↔4 间乒乓掉血。
            // 因此避险态下一旦拉开到 minSk ≥4（出 SK 射程）就设硬下限不再退回，绝不反复进出挨打。
            const fightSks = sksIn2.length === 0 && sksIn3.length < 3 && creep.hits >= creep.hitsMax * 0.9;
            if (!fightSks) {
                const st = keeperRaPickShootTarget(creep, sks, list, true);
                if (st) creep.rangedAttack(st);
                const step = keeperRaBestStep(creep, sks, {
                    avoidSk: true, minSkFloor: nearestSkDist >= 4 ? 4 : 0, shootTarget: st,
                });
                keeperRaMoveStep(creep, step);
                return;
            }
            // 血盾完整、1~2 只近身 Keeper 且不在贴身圈：不把它们当空气，直接集火顺手打掉（约 8~9t 一只），
            // 落点始终与所有 Keeper 保持 range ≥3，绝不走进贴脸圈。
            const focusSk = sks.slice().sort((a: any, b: any) => {
                const aR = creep.pos.getRangeTo(a.pos);
                const bR = creep.pos.getRangeTo(b.pos);
                const aIn3 = aR <= 3 ? 0 : 1;
                const bIn3 = bR <= 3 ? 0 : 1;
                return aIn3 - bIn3 || a.hits - b.hits || aR - bR;
            })[0];
            const focusR = creep.pos.getRangeTo(focusSk.pos);
            if (focusR <= 3) creep.rangedAttack(focusSk);
            else {
                const invIn3 = list.find((h: any) => creep.pos.getRangeTo(h) <= 3);
                if (invIn3) creep.rangedAttack(invIn3);
            }
            const step = keeperRaBestStep(creep, sks, {
                goal: focusSk.pos, goalRange: 3, avoidSk: false, minSkFloor: 3,
            });
            keeperRaMoveStep(creep, step);
            return;
        }

        // 附近无 Keeper（全部 ≥5 格）：正常打 Invader；房里仍有 SK 时接近路线也避开 SK 4 格圈。
        const target = list[0];
        const r = creep.pos.getRangeTo(target);
        if (r <= 3) {
            creep.rangedAttack(target);
        } else {
            const in3 = live.filter((h: any) => creep.pos.getRangeTo(h) <= 3)
                .sort((a: any, b: any) => a.hits - b.hits);
            if (in3.length) creep.rangedAttack(in3[0]);
        }
        if (r > 3) {
            if (sks.length) {
                const step = keeperRaBestStep(creep, sks, {
                    goal: target.pos, goalRange: 3, avoidSk: false, minSkFloor: 4,
                });
                keeperRaMoveStep(creep, step);
            } else {
                creep.moveTo(target, { range: 3, reusePath: 1, ignoreCreeps: false });
            }
        }
    },
    outerDefenseRangedKiter(creep: any, task: any) {
        if (!creep || !task) return;
        if (creep.room.name !== task.roomName) {
            creep.goTo(new RoomPosition(25, 25, task.roomName));
            return;
        }
        const live = pro.defenseHostiles(creep.room)
            .filter((c: any) => c.owner && c.owner.username === "Invader" && pro.outerInvaderIsAggressive(c));
        if (!live.length) {
            return creep.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
        }
        // 只要房里还有 Invader，HEAL 每 tick 都按下；没挨打/满血也照按，不能等掉血后才开始奶（2026-11-30）。
        creep.heal(creep);
        const stats = new Map<string, any>(live.map((c: any) => [c.id, pro.outerInvaderDuoStats(c)]));
        const primary = live.slice().sort((a: any, b: any) => {
            const range = creep.pos.getRangeTo(a) - creep.pos.getRangeTo(b);
            if (range) return range;
            const sa: any = stats.get(a.id) || {}; const sb: any = stats.get(b.id) || {};
            return (sb.ranged - sa.ranged) || (sb.attack - sa.attack) || (a.id < b.id ? -1 : 1);
        })[0];
        const primaryRange = creep.pos.getRangeTo(primary);
        if (primaryRange <= 3) creep.rangedAttack(primary);

        if (primaryRange > 3) {
            creep.moveTo(primary, {range:3, reusePath:8});
            return;
        }
        // 已经能打到最近目标：找一格同时拉开与所有 Invader 距离的落点，避免站在两只的 3 格交集里。
        let best: any; let bestMin = -1; let bestTarget = -1;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = creep.pos.x + dx; const y = creep.pos.y + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                const pos = new RoomPosition(x, y, creep.room.name);
                if (typeof pos.walkable == "function" && !pos.walkable()) continue;
                let minRange = Infinity; let targetRange = 0;
                for (const enemy of live) {
                    const range = pos.getRangeTo(enemy.pos);
                    if (range < minRange) minRange = range;
                    if (enemy === primary) targetRange = range;
                }
                if (minRange > bestMin || (minRange === bestMin && targetRange > bestTarget)) {
                    best = pos;
                    bestMin = minRange;
                    bestTarget = targetRange;
                }
            }
        }
        if (best) creep.moveTo(best, {range:0, reusePath:4});
        return;
    },
    /** duo 近战实战：先打最近的（同距优先非 heal，再按 id 稳定）；打不了就记 abandoned、回血并撤退。 */
    fightOuterInvaderDuo(creep: any, task: any, state: any) {
        const hostiles = pro.defenseHostiles(creep.room);
        const key = task.invaderDuoKey;
        const ids = key.split(":");
        const live = hostiles.filter((c: any) => ids.includes(c.id));
        const rated = state.count === 2 && state.duo?.key === key;
        const targets = rated ? state.duo.targets : live.map(pro.outerInvaderDuoStats);
        task.invaderDuoContact ??= Game.time;
        if (!live.length || live.length !== hostiles.length || Game.time - task.invaderDuoContact > 55
            || (!rated && !pro.outerInvaderDuoFightTicks(targets, creep.body, creep.hits))) {
            task.invaderDuoAbandoned = key;
            if (creep.hits < creep.hitsMax) creep.heal(creep);
            return pro.outerRetreatMove(creep, false);
        }
        // 先打最近的：距离相同时优先非 heal 目标（heal 在后），再按 id 稳定排序。
        const statsById = new Map<string, any>(targets.map((t: any) => [t.id, t]));
        const target = live.slice().sort((a: any, b: any) => {
            const range = creep.pos.getRangeTo(a) - creep.pos.getRangeTo(b);
            if (range) return range;
            const heal = (statsById.get(a.id)?.heal || 0) - (statsById.get(b.id)?.heal || 0);
            if (heal) return heal;
            return a.id < b.id ? -1 : 1;
        })[0];
        creep.memory.targetId = target.id;
        if (creep.attack(target) === OK) return; // 不能加自奶意图，会取消这次攻击
        if (creep.hits < creep.hitsMax) creep.heal(creep);
        pro.defenseStep(creep, target, 1);
        return;
    },
    /**
     * duo 没有现成防守爬时，按预算造一只 melee（11MOVE/10ATTACK/1HEAL）：算出「赶路 +
     * 打完 + 10 tick 余量」仍赶在 duo 存活期内才造，否则返回 null。
     */
    trySpawnOuterInvaderDuo(roomName: any, spawnRoom: any, state: any) {
        const duo = state.count === 2 && state.duo;
        if (!duo || state.duoSent || Game.time - state.lastSeen > srcConst.OUTER_INVADER_DUO_INTEL_TTL
            || pro.outerInvaderDuoFighter(roomName, state)) return null;
        const data: any = Object.values(Memory.rooms[roomName]?.[pro.stationName] || {}).find((e: any) => e?.id);
        if (!data) return null;
        const fullBody = ManagerCreeps.calcBodyPart([[MOVE,11],[ATTACK,10],[HEAL,1]]);
        const capacity = spawnRoom.getEnergyCapacityAvailable?.() ?? spawnRoom.energyCapacityAvailable;
        const fit = global.OuterInvaderPlan?.fitMelee?.(fullBody, capacity, duo.targets);
        const body = fit?.body || fullBody;
        const rounds = fit?.rounds || pro.outerInvaderDuoFightTicks(duo.targets,
            body.map((type: any) => ({type, hits:100})), body.length * 100);
        const travel = (data.keeperTravelTime || data.pathTime || Game.map.getRoomLinearDistance(spawnRoom.name,roomName) * 50)
            * (fit?.meleeBudget.travelFactor || 1);
        if (!rounds || Game.time + body.length * 3 + travel + rounds + 10 >= duo.until) return null;
        const cost = body.reduce((n: any, p: any) => n + (BODYPART_COST as any)[p], 0);
        const budget = spawnRoom.currentEnergyAvailable ?? spawnRoom.energyAvailable;
        if (Number.isFinite(capacity) && capacity < cost || !(budget >= cost)) return null;
        const tasks = pro.generatorOuterHarDefenseTask(data,{invaderDuoSpawn:true,invaderDuoKey:duo.key});
        const name = StationHive.trySpawn(spawnRoom,spawnRoom.name,body,"outerHarvestDefenser",tasks);
        if (name) state.duoSent = name;
        return name;
    },
    /**
     * 统计房内 Invader（含无攻击部件的 healer）：总数 n、带攻击部件的威胁数 threatCount、
     * 最大 TTL、双怪情报；结果按房缓存到 Game._outerInvaderCnt，并把结构画像写进
     * Memory.outerInvaderSeen（变化时或每 50 tick 一次），供失视野后的编制决策。
     */
    outerInvaderCount(room: any) {
        if (!room) return 0;
        const cache = (Game as any)._outerInvaderCnt || ((Game as any)._outerInvaderCnt = {});
        const hit = cache[room.name];
        if (hit && hit.t === Game.time) return hit.n;
        const hostiles = room.getHostileCreeps ? room.getHostileCreeps() : room.find(FIND_HOSTILE_CREEPS);
        global.OuterInvaderDefense?.observe(room, hostiles);
        const invaders = hostiles.filter((e: any) => e.owner && e.owner.username === "Invader");
        const aggressive = invaders.filter(pro.outerInvaderIsAggressive);
        const n = invaders.length;                 // 总数：双怪判定仍要含 healer
        const threatCount = aggressive.length;     // 只有带攻击部件的才算威胁
        let maxTtl = null;
        for (const invader of invaders) {
            const ttl = Number.isFinite(invader.ticksToLive) && invader.ticksToLive >= 0
                ? invader.ticksToLive : srcConst.OUTER_INVADER_LIFE_FALLBACK;
            if (maxTtl === null || ttl > maxTtl) maxTtl = ttl;
        }
        // maxTtl 供无视野时的自然死亡推算；没有 TTL 的 NPC 用标准寿命兜底。
        const otherHostiles = hostiles.filter((e: any) => e.owner?.username !== "Invader" && pro.outerHostileIsThreat(e)).length;
        // 中九房只有 Source Keeper：它们不是突袭威胁，不能触发外矿撤退闩锁。
        const otherThreats = hostiles.filter((e: any) => e.owner?.username !== "Invader" && e.owner?.username !== "Source Keeper" && pro.outerHostileIsThreat(e)).length;
        const invadersOnly = n > 0 && otherHostiles === 0;
        const duo = invaders.length === 2 && !otherHostiles
            ? pro.outerInvaderDuoIntel(room, invaders) : undefined;
        cache[room.name] = {t: Game.time, n, threatCount, maxTtl, duo, invadersOnly, otherHostiles, otherThreats};
        // 有变化或每 50 tick 落一次，避免 Memory 抖动；零视野不能抹掉仍在等待的目击记录。
        const mem = Memory.rooms[room.name] || (Memory.rooms[room.name] = {});
        const seen = mem.outerInvaderSeen;
        const expireAt = maxTtl === null ? undefined : Game.time + maxTtl;
        const retained = !n && ((mem.outerRetreat?.npc && mem.outerRetreat.expireAt > Game.time)
            || ((seen?.profile?.n || seen?.n) > 0 && seen.expireAt > Game.time
                && (mem.outerInvaderClearedAt ?? -Infinity) < seen.t));
        if (!retained && (!seen || seen.n !== threatCount || seen.profile?.n !== n || seen.expireAt !== expireAt
            || Boolean(seen.otherHostiles) !== Boolean(otherHostiles) || Game.time - seen.t >= 50)) {
            // 结构画像：失视野后仍能判断「两只未强化 RA 组合」，选择特化 kiter，而不是退回近战/22RA 大 squad。
            const profile = {n: invaders.length, ranged: 0, attack: 0, heal: 0, boosted: false};
            for (const invader of invaders) {
                for (const part of (invader.body || [])) {
                    if (!part || part.hits === 0) continue;
                    if (part.boost) profile.boosted = true;
                    if (part.type === RANGED_ATTACK) profile.ranged++;
                    else if (part.type === ATTACK) profile.attack++;
                    else if (part.type === HEAL) profile.heal++;
                }
            }
            mem.outerInvaderSeen = {n: threatCount, t: Game.time, otherHostiles: otherHostiles || undefined,
                maxTtl: maxTtl ?? undefined, expireAt, profile};
        }
        return n;
    },
    /** 当前威胁 Invader 数（只有 heal/无攻击部件的不计）。 */
    outerInvaderThreatCount(room: any) {
        if (!room) return 0;
        pro.outerInvaderCount(room);
        const hit = (Game as any)._outerInvaderCnt && (Game as any)._outerInvaderCnt[room.name];
        return hit && Number.isFinite(hit.threatCount) ? hit.threatCount : 0;
    },
    /**
     * 读取/修正该房的撤退状态：旧记录按最后目击 + 标准寿命补 expireAt；到期则清理并记
     * outerInvaderClearedAt。没有撤退记录但有未过期目击时，用目击时刻播种一次（绝不用当前 tick）。
     */
    outerRetreatState(roomName: any) {
        const mem = Memory.rooms && Memory.rooms[roomName];
        let state = mem && mem.outerRetreat;
        if (!state && mem) {
            const seen = mem.outerInvaderSeen;
            const count = seen?.profile?.n || seen?.n;
            // 跨房目击可能没有撤退记录：用那次目击的时间播种一次，绝不用盲视野的当前 tick。
            if (count > 0 && Number.isFinite(seen.t) && (mem.outerInvaderClearedAt ?? -Infinity) < seen.t) {
                const expireAt = Number.isFinite(seen.maxTtl) ? seen.t + seen.maxTtl
                    : seen.expireAt ?? seen.t + srcConst.OUTER_INVADER_LIFE_FALLBACK;
                if (Game.time < expireAt) state = mem.outerRetreat = {npc:true,count,threatCount:seen.n,
                    invadersOnly:!seen.otherHostiles,otherHostiles:seen.otherHostiles||0,
                    tick:seen.t,firstSeen:seen.t,lastSeen:seen.t,expireAt};
                else {
                    if (!seen.otherHostiles && (mem.lastHostileSeen ?? -Infinity) <= seen.t)
                        pro.markOuterInvaderCleared(mem, seen.t);
                    delete seen.expireAt;
                }
            }
        }
        if (!state) return null;
        // 兼容旧状态：纯 Invader 的旧记录补 npc 并按观察寿命重算；缺 expireAt 的按标准寿命补齐。
        if (!state.npc && state.invadersOnly === true && Number.isFinite(state.maxTtl)
            && Number.isFinite(state.lastSeen)) {
            state.npc = true;
            state.expireAt = state.lastSeen + state.maxTtl;
        }
        if (!state.expireAt) {
            const lastSeen = state.lastSeen || state.tick || Game.time;
            state.expireAt = lastSeen + srcConst.OUTER_INVADER_LIFE_FALLBACK + srcConst.OUTER_INVADER_EXPIRE_MARGIN;
        }
        if (state.npc ? Game.time >= state.expireAt : Game.time > state.expireAt) {
            const coveredAt = Number.isFinite(state.lastSeen) ? state.lastSeen
                : Number.isFinite(state.tick) ? state.tick : null;
            const explicitlyMixed = state.invadersOnly === false
                || (Number.isFinite(state.otherHostiles) && state.otherHostiles > 0);
            // 之后的普通敌对目击可能是玩家/keeper，不能让旧 Invader 事件清掉更新的威胁情报。
            const newerHostile = Number.isFinite(mem.lastHostileSeen)
                && Number.isFinite(coveredAt) && mem.lastHostileSeen > coveredAt;
            const legacyInvadersOnly = state.invadersOnly === undefined && state.otherHostiles === undefined;
            if (Number.isFinite(coveredAt) && !explicitlyMixed && !newerHostile
                && (state.invadersOnly === true || legacyInvadersOnly)) {
                pro.markOuterInvaderCleared(mem, coveredAt);
            }
            delete mem.outerRetreat;
            if (state.npc && (mem.outerInvaderSeen?.expireAt ?? Infinity) <= state.expireAt)
                delete mem.outerInvaderSeen.expireAt;
            return null;
        }
        return state;
    },
    /** 单调记录「已确认清场」的时刻，避免旧目击把已清状态反复翻回去。 */
    markOuterInvaderCleared(mem: any, coveredAt: any) {
        if (!mem || !Number.isFinite(coveredAt)) return;
        const prev = mem.outerInvaderClearedAt;
        if (!Number.isFinite(prev) || coveredAt > prev) mem.outerInvaderClearedAt = coveredAt;
    },
    /** 打赢 NPC 后清掉该房撤退记录；玩家/keeper 的威胁不因此清除。 */
    clearOuterInvaderRaid(roomName: any) {
        const mem = Memory.rooms[roomName];
        if (!mem) return;
        const state = mem.outerRetreat;
        if (state?.npc) delete mem.outerRetreat;
        if (mem.outerInvaderSeen) delete mem.outerInvaderSeen.expireAt;
        pro.markOuterInvaderCleared(mem, Game.time);
    },
    /**
     * 每 tick 的撤退判定：视野内统计总威胁（Invader + 武装玩家爬，后者只记在 otherHostiles），
     * 维护 Memory.outerRetreat 后再交给 outerRetreatState 做到期/清理收尾。
     */
    outerRetreatCheck(roomOrName: any) {
        const rooms: any = Game.rooms || {};
        const room = typeof roomOrName == "string" ? rooms[roomOrName] : roomOrName;
        const roomName = room ? room.name : roomOrName;
        if (!roomName) return null;
        const mem = Memory.rooms[roomName] || (Memory.rooms[roomName] = {});
        if (room && (typeof room.find==="function" || typeof room.getHostileCreeps==="function")) {
            // 先留住上一次观测，outerInvaderCount 会刷新缓存条目。
            const previousSeen = mem.outerInvaderSeen;
            const previousLastHostileSeen = mem.lastHostileSeen;
            const total = pro.outerInvaderCount(room);
            const threatCount = pro.outerInvaderThreatCount(room);
            const liveInfo = ((Game as any)._outerInvaderCnt && (Game as any)._outerInvaderCnt[room.name]) || {};
            // 武装**玩家**爬同样是威胁：原来只有 Invader 的 threatCount 触发撤退，
            // 玩家武装爬只记在 otherHostiles —— keeper/reserver 看着“无威胁”直接走进
            // 别人的防守爬堆（E46S29 实测被反杀）。
            const otherThreats = Number.isFinite(liveInfo.otherThreats) ? liveInfo.otherThreats
                : Number.isFinite(liveInfo.otherHostiles) ? liveInfo.otherHostiles : 0;
            const prior = total ? mem.outerRetreat : pro.outerRetreatState(roomName);
            const pendingNpc = !total && prior?.npc;
            const effectiveThreat = total + otherThreats;
            if (!effectiveThreat && !pendingNpc) {
                const oldRetreat = mem.outerRetreat;
                const oldSeenTick = previousSeen && previousSeen.n > 0 && Number.isFinite(previousSeen.t)
                    ? previousSeen.t : null;
                const oldRetreatTick = oldRetreat && (Number.isFinite(oldRetreat.lastSeen)
                    ? oldRetreat.lastSeen : Number.isFinite(oldRetreat.tick) ? oldRetreat.tick : null);
                const trace = oldRetreat || oldSeenTick !== null || Number.isFinite(previousLastHostileSeen);
                const latest = Math.max(Number.isFinite(oldSeenTick) ? oldSeenTick : -Infinity,
                    Number.isFinite(oldRetreatTick) ? oldRetreatTick : -Infinity,
                    Number.isFinite(previousLastHostileSeen) ? previousLastHostileSeen : -Infinity);
                const alreadyCovered = Number.isFinite(mem.outerInvaderClearedAt)
                    && mem.outerInvaderClearedAt >= latest;
                if (trace && latest <= Game.time && !alreadyCovered) {
                    pro.markOuterInvaderCleared(mem, Game.time);
                }
            }
            if (pendingNpc) {
                // 一帧看不到（或没视野）不等于确认打赢：保留原 expireAt，不叠 TTL。
                // 例外（用户 2026-12-06 E54S21）：有视野、零 Invader、我方爬就在房里
                // （防守爬清场驻守）且没有 invaderCore/武装玩家 = 亲眼确认清场；否则
                // operation 以非胜利结果收尾时闩锁要挂到 NPC 自然死亡，门口干等 ~1000 tick。
                const own = pro.defenseAllies(room).filter((c: any) => !c.spawning);
                const core = pro.defenseHostileStructures(room)
                    .some((s: any) => s.structureType === STRUCTURE_INVADER_CORE);
                if (!total && !otherThreats && own.length && !core) {
                    pro.markOuterInvaderCleared(mem, prior.lastSeen ?? prior.tick ?? Game.time);
                    delete mem.outerRetreat;
                    if (mem.outerInvaderSeen) delete mem.outerInvaderSeen.expireAt;
                    return null;
                }
                return prior;
            }
            if (effectiveThreat >= 1) {
                const info = liveInfo;
                const maxTtl = Number.isFinite(info.maxTtl) ? info.maxTtl : srcConst.OUTER_INVADER_LIFE_FALLBACK;
                const prev = mem.outerRetreat;
                // 同 tick 不重复写，但仍要走完到期处理。
                if (prev?.tick !== Game.time) {
                    const firstSeen = prev && prev.firstSeen ? prev.firstSeen : Game.time;
                    const otherHostiles = otherThreats;
                    const invadersOnly = total > 0 && !otherHostiles;
                    mem.outerRetreat = {
                        tick: Game.time,
                        count: total + otherHostiles,
                        threatCount: threatCount + otherHostiles,
                        firstSeen,
                        lastSeen: Game.time,
                        maxTtl,
                        npc: total > 0,
                        expireAt: Game.time + maxTtl + (total > 0 ? 0 : srcConst.OUTER_INVADER_EXPIRE_MARGIN),
                        duo: info.duo,
                        duoSent: info.duo && info.duo.key === prev?.duo?.key ? prev.duoSent : undefined,
                        invadersOnly,
                        otherHostiles,
                    };
                }
            } else if (mem.outerRetreat) delete mem.outerRetreat;
        }
        // NPC 清除由防守爬或最后观测的到期时间判定。
        return pro.outerRetreatState(roomName);
    },
    /**
     * 撤退到外矿房**外面 1~2 格**等待（2026-11-28），不跑回主房 storage：返回当前房
     * 沿矿区方向的边界深度；已在矿区房内或与该房不相邻时返回负值。
     */
    outerRetreatEdgeDistance(pos: any, mineRoom: any) {
        if (!pos || !mineRoom || pos.roomName === mineRoom) return -1;
        const exits = Game.map && Game.map.describeExits ? Game.map.describeExits(pos.roomName) : null;
        if (!exits) return -2;
        for (const dir in exits) {
            if ((exits as any)[dir] !== mineRoom) continue;
            const d = Number(dir);
            if (d === 1) return pos.y;                 // 上方
            if (d === 5) return 49 - pos.y;            // 下方
            if (d === 7) return pos.x;                 // 左侧
            if (d === 3) return 49 - pos.x;            // 右侧
            if (d === 8) return Math.max(pos.x, pos.y); // 左上角
            if (d === 2) return Math.max(49 - pos.x, pos.y);
            if (d === 6) return Math.max(pos.x, 49 - pos.y);
            if (d === 4) return Math.max(49 - pos.x, 49 - pos.y);
        }
        return -2; // 不与该矿区房相邻
    },
    /** 撤退期间放行「已在矿区外、正在回主房」的搬运爬（含 NPC 入侵撤退），只禁止再进被侵矿房。 */
    outerCarrierReturningDuringRetreat(creep: any, task: any) {
        return !!(creep && task && task.mineRoom && creep.room
            && creep.room.name !== task.mineRoom && task.roadDir !== -1);
    },
    /** 缓存路前方 LOOKAHEAD(8) 格内、DANGER(4) 范围内有敌对爬就算路线被堵（E51S27 实测有怪站路线格）。 */
    outerRetreatRoadBlocked(creep: any, data: any, threats: any) {
        const path = pro.getOuterRoadPath(data);
        if (!path || !path.length) return true;
        const nearest = pro.nextRoadPathIndex(path, creep.pos);
        if (nearest.dist >= 999) return true;
        const end = Math.min(path.length, nearest.index + srcConst.OUTER_RETREAT_ROUTE_LOOKAHEAD + 1);
        for (let i = nearest.index; i < end; i++) {
            const point = path[i];
            for (const h of threats) {
                if (!h.pos || h.pos.roomName !== point.roomName) continue;
                if (h.pos.getRangeTo(point) <= srcConst.OUTER_RETREAT_ROUTE_DANGER) return true;
            }
        }
        return false;
    },
    /** 本房所有外矿缓存路上的格子（x:y），用于避开 reserver 站位。 */
    outerRoadTiles(roomName: any) {
        const tiles = new Set();
        const station = Memory.rooms[roomName] && Memory.rooms[roomName][pro.stationName];
        if (station) {
            for (const id in station) {
                const path = pro.getOuterRoadPath(station[id]);
                for (const p of path || []) {
                    if (p.roomName === roomName) tiles.add(p.x + ":" + p.y);
                }
            }
        }
        const mineralStation = global.StationMineral && Memory.rooms[roomName]
            && Memory.rooms[roomName][StationMineral.stationName];
        if (mineralStation) {
            for (const id in mineralStation) {
                const path = pro.getOuterRoadPath(mineralStation[id]);
                for (const p of path || []) {
                    if (p.roomName === roomName) tiles.add(p.x + ":" + p.y);
                }
            }
        }
        return tiles;
    },
    /**
     * reserver 在控制器旁的站位：贴控制器（range 1）、避开外矿缓存路与已有 road，
     * 取离自己最近的一格并缓存进 memory.reserveStand（E52S29 (4,26) 压路实测）。
     */
    reserveOuterHarStandPos(creep: any, controller: any) {
        if (!creep || !creep.pos || !controller || !controller.pos) return null;
        const room = controller.room;
        if (!room) return null;
        const roadTiles = pro.outerRoadTiles(room.name);
        const usable = (pos: any) => {
            if (pos.getRangeTo(controller.pos) !== 1) return false;
            if (roadTiles.has(pos.x + ":" + pos.y)) return false;
            if (typeof pos.walkable === "function" && !pos.walkable()) return false;
            if (typeof pos.lookFor === "function") {
                const road = pos.lookFor(LOOK_STRUCTURES).some((s: any) => s.structureType === STRUCTURE_ROAD);
                if (road) return false;
            }
            return true;
        };
        const cached = creep.memory && creep.memory.reserveStand;
        if (cached && cached.id === controller.id) {
            const pos = new RoomPosition(cached.x, cached.y, room.name);
            if (usable(pos)) return pos;
        }
        let best: any; let bestScore = Infinity;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = controller.pos.x + dx; const y = controller.pos.y + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                const pos = new RoomPosition(x, y, room.name);
                if (!usable(pos)) continue;
                const score = creep.pos.getRangeTo(pos);
                if (score < bestScore) {
                    bestScore = score;
                    best = pos;
                }
            }
        }
        if (!best) return null;
        if (creep.memory) creep.memory.reserveStand = {id: controller.id, x: best.x, y: best.y};
        return best;
    },
    /**
     * 还在矿区房里、且看得到 Invader 时的撤退出口（2026-11-29 E51S27）：为每条出口边算
     * 一个目标，按「离 hunter 越远越优先」排序；已在本房边界格时先给出跨进相邻房的格。
     */
    outerRetreatExitTargets(creep: any, hunter: any, preferRoom?: any) {
        if (!creep || !creep.pos || !hunter || !hunter.pos) return null;
        const roomName = creep.pos.roomName;
        const exits = Game.map && Game.map.describeExits ? Game.map.describeExits(roomName) : null;
        if (!exits) return null;
        const getTerrain = (name: any) => (Game.map && Game.map.getRoomTerrain ? Game.map.getRoomTerrain(name) : null);
        const tHere = getTerrain(roomName);
        const tAdjCache: { [room: string]: any } = {};
        const walk = (t: any, x: number, y: number) =>
            !t || typeof t.get !== "function" || t.get(x, y) !== 1;
        const targets: any[] = [];
        for (const dirKey in exits) {
            const adjacent: any = (exits as any)[dirKey];
            if (!adjacent) continue;
            const dir = Number(dirKey);
            if (dir !== 1 && dir !== 3 && dir !== 5 && dir !== 7) continue;
            if (!(adjacent in tAdjCache)) tAdjCache[adjacent] = getTerrain(adjacent);
            const tAdj = tAdjCache[adjacent];
            // 只枚举真实可通行的出口格对：边界格、本房内格、邻房跨边格都不是墙，
            // 避免旧逻辑按 creep 坐标硬凑 (0, creep.y) 落到墙角导致 moveTo ERR_NO_PATH。
            for (let i = 1; i <= 48; i++) {
                const bx = dir === 7 ? 0 : dir === 3 ? 49 : i;
                const by = dir === 1 ? 0 : dir === 5 ? 49 : i;
                const ax = dir === 7 ? 49 : dir === 3 ? 0 : bx;
                const ay = dir === 1 ? 49 : dir === 5 ? 0 : by;
                const innerX = bx === 0 ? 1 : bx === 49 ? 48 : bx;
                const innerY = by === 0 ? 1 : by === 49 ? 48 : by;
                if (!walk(tHere, bx, by) || !walk(tHere, innerX, innerY) || !walk(tAdj, ax, ay)) continue;
                const border = new RoomPosition(bx, by, roomName);
                const across = new RoomPosition(ax, ay, adjacent);
                const dist = Math.max(Math.abs(bx - hunter.pos.x), Math.abs(by - hunter.pos.y));
                const isCurrent = creep.pos.x === bx && creep.pos.y === by;
                const creepDist = Math.abs(bx - creep.pos.x) + Math.abs(by - creep.pos.y);
                targets.push({ border, across, dist, creepDist, isCurrent, isHome: !!preferRoom && adjacent === preferRoom });
            }
        }
        targets.sort((a: any, b: any) => {
            if (a.isHome !== b.isHome) return a.isHome ? -1 : 1;
            // 回主房出口选离自己最近的格，少绕路；其它出口按离 hunter 越远越优先兜底。
            if (a.isHome) return a.creepDist - b.creepDist || b.dist - a.dist;
            return b.dist - a.dist || Number(b.isCurrent) - Number(a.isCurrent);
        });
        // 脚下已是出口格时只给「跨到邻房」目标，绝不重复放自身坐标（moveTo 自身返回 OK 会让循环误判成功原地不动）。
        const result = targets.map((t: any) => t.isCurrent ? t.across : t.border);
        return result.length ? result : null;
    },
    /** 当前房与矿区房相邻的方向（describeExits 的 key）；不相邻返回 null。 */
    outerRetreatMineSide(roomName: any, mineRoom: any) {
        const exits = Game.map && Game.map.describeExits ? Game.map.describeExits(roomName) : null;
        if (!exits) return null;
        for (const dir in exits) {
            if ((exits as any)[dir] === mineRoom) return Number(dir);
        }
        return null;
    },
};
