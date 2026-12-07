/**
 * station_sources.js 的 pro 对象片段 3（原文件第 3604~4304 行）。
 *
 * 请求范围 3604~4300：3604 行是 `outerHostileIsThreat` 的 JSDoc 行，方法体从 3605 行
 * 开始（已是方法起点，上一方法 outerInvaderIsAggressive 在 3603 行收尾）；4300 行落在
 * `outerHomeRoom` 中间，按约定读到该方法结束（4304 行）。共 22 个方法，全部是
 * `let pro = { ... }` 对象自身的属性，没有游离在 pro 之外的顶层 const/函数，也没有
 * 房间名字面量列表（房间号只出现在注释里），因此不需要 SOURCES_SPECIAL_ROOMS。
 *
 * 依赖的模块作用域常量：OUTER_INVADER_DUO_INTEL_TTL、OUTER_INVADER_LIFE_FALLBACK、
 * OUTER_INVADER_EXPIRE_MARGIN、OUTER_RETREAT_ROUTE_LOOKAHEAD、OUTER_RETREAT_ROUTE_DANGER、
 * OUTER_KEEPER_FLEE_RANGE。它们已在 sources.ts 里定义，但**尚未**进入 srcConst 表，
 * 本文件按约定写成 `srcConst.xxx`，整合时必须补进 srcConst（否则运行期为 undefined）。
 *
 * 本段方法都不使用 `this`；跨片段/同片段调用一律走 `pro.xxx()` 形式。
 */
import { sourcesPro as pro, srcConst } from "./sources_shared";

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
        let rounds = 0, damage = 3 * targets.reduce((n: any, t: any) => n + t.ranged, 0);
        for (let i = 0; i < targets.length; i++) {
            const target = targets[i], remaining = targets.slice(i);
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
        let best: any, rank = Infinity;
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
    /**
     * 特化 RA 风筝手（E53S22 两只未强化 RA Invader）：只要有 Invader 就每 tick 自奶；
     * 默认针对**最近**的敌人（距离相同才按 RA 威胁排序），能打到就 rangedAttack；
     * 打不到靠到 3 格；已能打到则选一格同时拉开与所有 Invader 距离的落点。
     * 体型由 getOuterHarDefenseBodyConfig 的 rangedKiter 分支决定。
     */
    outerDefenseRangedKiter(creep: any, task: any) {
        if (!creep || !task) return;
        if (creep.room.name != task.roomName) {
            creep.goTo(new RoomPosition(25, 25, task.roomName));
            return;
        }
        const live = pro.defenseHostiles(creep.room)
            .filter((c: any) => c.owner && c.owner.username == "Invader" && pro.outerInvaderIsAggressive(c));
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
        let best: any, bestMin = -1, bestTarget = -1;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = creep.pos.x + dx, y = creep.pos.y + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                const pos = new RoomPosition(x, y, creep.room.name);
                if (typeof pos.walkable == "function" && !pos.walkable()) continue;
                let minRange = Infinity, targetRange = 0;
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
        const invaders = hostiles.filter((e: any) => e.owner && e.owner.username == "Invader");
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
        const invadersOnly = n > 0 && otherHostiles === 0;
        const duo = invaders.length === 2 && !otherHostiles
            ? pro.outerInvaderDuoIntel(room, invaders) : undefined;
        cache[room.name] = {t: Game.time, n: n, threatCount: threatCount, maxTtl: maxTtl, duo, invadersOnly, otherHostiles};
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
                    if (part.type == RANGED_ATTACK) profile.ranged++;
                    else if (part.type == ATTACK) profile.attack++;
                    else if (part.type == HEAL) profile.heal++;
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
            const otherThreats = Number.isFinite(liveInfo.otherHostiles) ? liveInfo.otherHostiles : 0;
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
                        firstSeen: firstSeen,
                        lastSeen: Game.time,
                        maxTtl: maxTtl,
                        npc: total > 0,
                        expireAt: Game.time + maxTtl + (total > 0 ? 0 : srcConst.OUTER_INVADER_EXPIRE_MARGIN),
                        duo: info.duo,
                        duoSent: info.duo && info.duo.key === prev?.duo?.key ? prev.duoSent : undefined,
                        invadersOnly: invadersOnly,
                        otherHostiles: otherHostiles,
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
        if (!pos || !mineRoom || pos.roomName == mineRoom) return -1;
        const exits = Game.map && Game.map.describeExits ? Game.map.describeExits(pos.roomName) : null;
        if (!exits) return -2;
        for (const dir in exits) {
            if ((exits as any)[dir] != mineRoom) continue;
            const d = Number(dir);
            if (d == 1) return pos.y;                 // 上方
            if (d == 5) return 49 - pos.y;            // 下方
            if (d == 7) return pos.x;                 // 左侧
            if (d == 3) return 49 - pos.x;            // 右侧
            if (d == 8) return Math.max(pos.x, pos.y); // 左上角
            if (d == 2) return Math.max(49 - pos.x, pos.y);
            if (d == 6) return Math.max(pos.x, 49 - pos.y);
            if (d == 4) return Math.max(49 - pos.x, 49 - pos.y);
        }
        return -2; // 不与该矿区房相邻
    },
    /** 撤退期间放行「已在矿区外、正在回主房」的搬运爬（2026-11-30 shard2/E48S30），只禁止进被侵矿房。 */
    outerCarrierReturningDuringRetreat(creep: any, task: any) {
        return !!(creep && task && task.mineRoom && creep.room
            && !pro.outerRetreatState(task.mineRoom)?.npc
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
                if (!h.pos || h.pos.roomName != point.roomName) continue;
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
                    if (p.roomName == roomName) tiles.add(p.x + ":" + p.y);
                }
            }
        }
        const mineralStation = global.StationMineral && Memory.rooms[roomName]
            && Memory.rooms[roomName][StationMineral.stationName];
        if (mineralStation) {
            for (const id in mineralStation) {
                const path = pro.getOuterRoadPath(mineralStation[id]);
                for (const p of path || []) {
                    if (p.roomName == roomName) tiles.add(p.x + ":" + p.y);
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
            if (pos.getRangeTo(controller.pos) != 1) return false;
            if (roadTiles.has(pos.x + ":" + pos.y)) return false;
            if (typeof pos.walkable === "function" && !pos.walkable()) return false;
            if (typeof pos.lookFor === "function") {
                const road = pos.lookFor(LOOK_STRUCTURES).some((s: any) => s.structureType == STRUCTURE_ROAD);
                if (road) return false;
            }
            return true;
        };
        const cached = creep.memory && creep.memory.reserveStand;
        if (cached && cached.id === controller.id) {
            const pos = new RoomPosition(cached.x, cached.y, room.name);
            if (usable(pos)) return pos;
        }
        let best: any, bestScore = Infinity;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = controller.pos.x + dx, y = controller.pos.y + dy;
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
    outerRetreatExitTargets(creep: any, hunter: any) {
        if (!creep || !creep.pos || !hunter || !hunter.pos) return null;
        const roomName = creep.pos.roomName;
        const exits = Game.map && Game.map.describeExits ? Game.map.describeExits(roomName) : null;
        if (!exits) return null;
        const targets = [];
        for (const dirKey in exits) {
            const adjacent = (exits as any)[dirKey];
            if (!adjacent) continue;
            const dir = Number(dirKey);
            let bx = creep.pos.x, by = creep.pos.y;
            if (dir == 1) by = 0;
            else if (dir == 5) by = 49;
            else if (dir == 7) bx = 0;
            else if (dir == 3) bx = 49;
            else continue; // describeExits 只有四个正方向
            const border = new RoomPosition(bx, by, roomName);
            const dist = Math.max(Math.abs(bx - hunter.pos.x), Math.abs(by - hunter.pos.y));
            targets.push({dir:dir, adjacent:adjacent, border:border, dist:dist});
        }
        targets.sort((a: any, b: any) => b.dist - a.dist);
        const result = [];
        for (const t of targets) {
            // 已在本房边界格：直接跨进相邻房；否则先走到这条边的边界格。
            if (creep.pos.x == t.border.x && creep.pos.y == t.border.y) {
                let across;
                if (t.dir == 1) across = new RoomPosition(creep.pos.x, 49, t.adjacent);
                else if (t.dir == 5) across = new RoomPosition(creep.pos.x, 0, t.adjacent);
                else if (t.dir == 7) across = new RoomPosition(49, creep.pos.y, t.adjacent);
                else across = new RoomPosition(0, creep.pos.y, t.adjacent);
                result.push(across);
            }
            result.push(t.border);
        }
        return result.length ? result : null;
    },
    /** 当前房与矿区房相邻的方向（describeExits 的 key）；不相邻返回 null。 */
    outerRetreatMineSide(roomName: any, mineRoom: any) {
        const exits = Game.map && Game.map.describeExits ? Game.map.describeExits(roomName) : null;
        if (!exits) return null;
        for (const dir in exits) {
            if ((exits as any)[dir] == mineRoom) return Number(dir);
        }
        return null;
    },
    /**
     * 撤退主流程（2026-11-28~30）：矿区房内先沿缓存路回主房，路线被堵或 hunter 贴近才换
     * 「最远边界」出口；矿区房外退到离边界 2~4 格、避开缓存路/road 的待命格。dropEnergy
     * 时先在矿房丢能量；targetRoom 是显式跨房目标，只做本地待命不自寻路过去。
     */
    outerRetreatMove(creep: any, dropEnergy: any, targetRoom: any) {
        let task = creep.headTask?.();
        if (targetRoom && !task) task = {roomName:targetRoom};
        if (!task) return;
        const mineRoom = targetRoom || task.mineRoom || task.roomName;
        const stations = Memory.rooms[mineRoom]?.[pro.stationName];
        const data = stations?.[task.stationId || task.id] || Object.values(stations||{}).find((s: any) => s?.roadPathStr);
        const raid = pro.outerRetreatState(mineRoom);
        if (raid?.npc && creep.memory) creep.memory.outerRaidWaitRoom = mineRoom;
        if (dropEnergy && creep.pos.roomName === mineRoom && creep.store?.[RESOURCE_ENERGY] > 0) creep.drop(RESOURCE_ENERGY);

        // 先看当前房里的追兵：已经在待命点但 Invader 追出来时要继续拉开。
        // 路线安全检查要用全部敌人，不能只看离自己最近的那只（另一只可能正站在回主房的路线格上）。
        const hostiles = creep.room && creep.room.find
            ? (creep.room.getHostileCreeps?.() ?? creep.room.find(FIND_HOSTILE_CREEPS)).filter(pro.outerHostileIsThreat) : null;
        const hunter = hostiles
            ? creep.pos.findClosestByRange(hostiles)
            : creep.pos.findClosestByRange(FIND_HOSTILE_CREEPS);
        const threats = hostiles || (hunter ? [hunter] : []);
        const {x, y, roomName} = creep.pos;
        const outside = roomName !== mineRoom;

        if (hunter && outside && creep.pos.getRangeTo(hunter) <= 3) {
            const step = PathFinder.search(creep.pos, {pos:hunter.pos, range:8}, {flee:true, maxRooms:1}).path[0];
            if (step && (!outside || (step.x > 0 && step.x < 49 && step.y > 0 && step.y < 49))) {
                return pro.defenseStep(creep, new RoomPosition(step.x, step.y, creep.room.name), 0);
            }
        }
        if (outside) {
            // E41S29 → E42S29：撤退爬待命在 (48,20)/(47,20) 一带会反复挡住按道路进场的
            // 防守爬，待命应离边界至少两格，同时避开交通格。
            const side = pro.outerRetreatMineSide(roomName, mineRoom);
            const edge = side ? pro.outerRetreatEdgeDistance(creep.pos, mineRoom) : -2;
            if (!side || edge < 0) {
                // 已在安全远处的爬可沿已知路线游走；显式跨房目标必须先本地待命，不能自己寻路过去。
                if (!targetRoom && raid?.npc && data && !creep.fatigue)
                    pro.moveOuterCarrierOnRoad(creep,task,data,-1);
                return;
            }
            if (creep.fatigue) return;
            let holdX = Math.max(1, Math.min(48, x)), holdY = Math.max(1, Math.min(48, y));
            if (side == 1) holdY = 2;        // 矿区在北
            else if (side == 5) holdY = 47;  // 矿区在南
            else if (side == 7) holdX = 2;   // 矿区在西
            else if (side == 3) holdX = 47;  // 矿区在东
            const terrain = Game.map?.getRoomTerrain?.(roomName);
            const local = creep.room;
            const byMine = local && (local._outerRetreatLanes ||= Object.create(null));
            let lanes = byMine?.[mineRoom];
            if (!lanes) {
                lanes = new Set();
                for (const source of Object.values(Memory.rooms[mineRoom]?.[pro.stationName] || {}) as any[]) {
                    if (!source?.id) continue;
                    for (const p of pro.getOuterRoadPath(source) || [])
                        if (p.roomName === roomName) lanes.add(p.x * 50 + p.y);
                }
                if (byMine) byMine[mineRoom] = lanes;
            }
            const parking = local && (local._outerRetreatParking ||= new Set());
            const structuresAt = (tx: any, ty: any) => local?.lookForAt?.(LOOK_STRUCTURES,tx,ty) || [];
            const onLane = (tx: any, ty: any, structures: any) => lanes.has(tx * 50 + ty)
                || structures.some((s: any) => s.structureType === STRUCTURE_ROAD);
            const safeStructures = (structures: any) => structures.every((s: any) => s.structureType !== STRUCTURE_CONTAINER
                && pro.outerRoadStructureWalkable(s));
            if (edge >= 2 && edge <= 4) {
                const structures = structuresAt(x,y);
                if (!onLane(x,y,structures) && safeStructures(structures)) return;
            }
            const depth = (tx: any, ty: any) => side === 1 ? ty : side === 5 ? 49 - ty : side === 7 ? tx : 49 - tx;
            const options = {range:0, maxRooms:1, maxOps:250, reusePath:4, ignoreCreeps:false};
            let fallback: any;
            for (const wantedDepth of [2,3,4]) for (let r = 0; r <= 3; r++) {
                for (let tx = Math.max(1, holdX-r); tx <= Math.min(48, holdX+r); tx++) {
                    for (let ty = Math.max(1, holdY-r); ty <= Math.min(48, holdY+r); ty++) {
                        if (Math.max(Math.abs(tx-holdX), Math.abs(ty-holdY)) !== r) continue;
                        const key = tx * 50 + ty, d = depth(tx,ty);
                        if (d !== wantedDepth || (tx === x && ty === y) || parking?.has(key)
                            || terrain?.get(tx,ty) === TERRAIN_MASK_WALL
                            || local?.lookForAt?.(LOOK_CREEPS,tx,ty)?.length) continue;
                        const structures = structuresAt(tx,ty);
                        if (!safeStructures(structures)) continue;
                        if (onLane(tx,ty,structures)) {
                            // 狭窄通道没有路旁格时，至少进到更深处，不停回门口。
                            if (d > Math.max(edge,2) && (!fallback || d > fallback.d)) fallback = {tx,ty,key,d};
                            continue;
                        }
                        const result = creep.moveTo(new RoomPosition(tx,ty,roomName),options);
                        if (result === ERR_NO_PATH) continue;
                        if (result === OK) parking?.add(key);
                        return result;
                    }
                }
            }
            if (fallback) {
                const result = creep.moveTo(new RoomPosition(fallback.tx,fallback.ty,roomName),options);
                if (result === OK) parking?.add(fallback.key);
                return result;
            }
            return; // do not fall back across the border（不跨边界兜底）
        }

        // 还在矿区房内：**先走缓存路回主房，路线前方有怪才换出口**。
        // 2026-11-30 E48S29：旧逻辑按「离 hunter 最远的边界」出口，从东侧矿区往北/西横穿
        // 反而扎进 (34,31) 的怪群；实际应沿缓存路向南进 E48S30。只有 hunter 已经贴近
        // （≤FLEE_RANGE）或路线前方 LOOKAHEAD 段有敌对爬时，才退回「最远边界」的应急出口。
        if (!outside && hunter) {
            if (creep.pos.getRangeTo(hunter.pos) > srcConst.OUTER_KEEPER_FLEE_RANGE
                && data && !pro.outerRetreatRoadBlocked(creep, data, threats)) {
                if (pro.moveOuterCarrierOnRoad(creep, task, data, 1)) return;
            }
            const exits = pro.outerRetreatExitTargets(creep, hunter);
            if (exits) {
                for (const target of exits) {
                    const code = creep.moveTo(target, {range:0, maxRooms:2, reusePath:4});
                    if (typeof ERR_NO_PATH == "undefined" || code !== ERR_NO_PATH) return code;
                }
            }
        }

        // 仍在矿区房内（或看不到 hunter）：沿缓存路 +1 往主房方向撤离。
        if (pro.moveOuterCarrierOnRoad(creep, task, data, 1)) return;
        // 兜底：缓存路不可用时仍先离开矿区房；跨房 moveTo 支持。
        const home = creep.memory?.roomName || pro.outerHomeRoom(mineRoom);
        if (home && home != creep.pos.roomName) {
            return creep.moveTo(new RoomPosition(25, 25, home));
        }
        if (hunter) {
            const step = PathFinder.search(creep.pos, {pos:hunter.pos, range:8}, {flee:true, maxRooms:1}).path[0];
            if (step) return pro.defenseStep(creep, new RoomPosition(step.x, step.y, creep.room.name), 0);
        }
        return;
    },
    /** 外矿房对应的主房：读放在该矿区、名字为 har_<home> 的旗。 */
    outerHomeRoom(mineRoom: any) {
        for (const name in Game.flags) {
            const flag = Game.flags[name];
            if (flag.pos.roomName == mineRoom && name.indexOf("har_") == 0) {
                const home = flag.memory?.spawnRoom || name.slice(4).split("_")[0];
                if (home) return home;
            }
        }
        return null;
    },
    // ===== 片段结束（对应源文件 4304 行 outerHomeRoom 结尾） =====
};
