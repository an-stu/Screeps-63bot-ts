/**
 * 原 modules/station_sources.js 的 pro 对象方法分片 7/7（共享 sourcesPro/srcConst）。
 * 含防守爬统计/回收/编制/岗位分配、防守爬补员、能量源与路时估算、道路调试绘制、update 登记。
 */
import { sourcesPro as pro, srcConst } from "./sources_shared";

export const sourceMethods7: any = {
    /**
     * 该房「在役 + 在途」的防守爬：按任务栈里的目标房名全局统计，结果缓存在 Game 上。
     * 不能用 `spawnRoom.creeps("outerHarvestDefenser")`——到岗的看不见，编制永远差一只
     * （实测 W34N55 接替兵间隔只有 144 tick，一路白吃 spawn 队列和 5300 能量）。
     */
    outerDefenseAssignments(roomName: any) {
        const game: any = Game;
        if (game._outerDefAssignTick !== Game.time) {
            game._outerDefAssignTick = Game.time;
            const all: any = game._outerDefAssignAll = {};
            for (const name in Game.creeps) {
                const c = Game.creeps[name];
                if (c.memory.role !== "outerHarvestDefenser") continue;
                const t = c.headTask && c.headTask();
                if (!t || !t.roomName) continue;
                (all[t.roomName] = all[t.roomName] || []).push(c);
            }
        }
        return game._outerDefAssignAll[roomName] || [];
    },
    /**
     * T3 强化的「invader 小队」防守爬该不该回主房回收：T3 强化过 + 已在目标房内 +
     * 连续 OUTER_DEFENSE_RECYCLE_QUIET tick 没见过 Invader 爬（用户 10-04 指示：打完回主房回收）。
     * 选 spawn.recycleCreep 而不是 lab.unboostCreep：`_die` 按 ttl/1500 返还强化矿物
     * （刚打完 ttl≈1300~1400 ⇒ 每部件 26~28），unboost 固定只返 15 且 30 部件要 lab 冷却 4000~6000 tick。
     */
    squadDefenderShouldRecycle(creep: any, task: any) {
        if (!creep || !task || !task.roomName) return false;
        if (!creep.room || creep.room.name !== task.roomName) return false;   // 到场再判
        if (!creep.body || !creep.body.some((p: any) => p.boost)) return false; // 只有 T3 小队体型
        const invaders = creep.room.find(FIND_HOSTILE_CREEPS)
            .filter((c: any) => c.owner && c.owner.username === "Invader" && pro.outerInvaderIsAggressive(c));
        if (invaders.length) {
            creep.memory.invaderLastSeen = Game.time;
            return false;
        }
        if (!creep.memory.invaderLastSeen) creep.memory.invaderLastSeen = Game.time;
        return Game.time - creep.memory.invaderLastSeen > srcConst.OUTER_DEFENSE_RECYCLE_QUIET;
    },
    /**
     * 无威胁的普通矿房里，安静的防守爬应当退役回主房；keeper 房只要还有 lair 就一律留守。
     * 超编（场上多于编制）立刻退，不等安静期。
     */
    outerDefenderIdleShouldRetire(creep: any, room: any) {
        if (!creep || !creep.memory || !room) return false;
        // 单元测试的 room 桩 / 无视野伪 room：一律不退役
        if (typeof room.find != "function") return false;
        if (pro.defenseLairs(room).length) { delete creep.memory.idleSince; return false; }
        // 有可拆的 core = 有活干，别按“闲置”退役（用户 2026-12-06）。
        if (pro.defenderCoreTarget(room)) { delete creep.memory.idleSince; return false; }
        const hostiles = pro.defenseHostiles(room).filter((h: any) => pro.outerHostileIsThreat(h));
        if (hostiles.length) { delete creep.memory.idleSince; return false; }
        // 超编立刻退：按 ttl 最长者留一只，其余立刻回收。
        try {
            const mates = pro.outerDefenseAssignments(room.name);
            const quota = pro.outerDefenseQuota(room, room.name);
            if (mates.length > quota) {
                const keep = mates.slice().sort((a: any, b: any) =>
                    (b.ticksToLive || 0) - (a.ticksToLive || 0) || (a.name < b.name ? -1 : 1))[0];
                if (keep && keep.name !== creep.name) return true;
            }
        } catch (e) { /* 单元测试桩缺 FIND_* 全局：跳过超编判定，游戏里不会走到 */ }
        if (!creep.memory.idleSince) { creep.memory.idleSince = Game.time; return false; }
        return Game.time - creep.memory.idleSince > srcConst.OUTER_DEFENDER_IDLE_RECYCLE;
    },
    /**
     * 该外矿房需要几只防守爬（编制）：基线 srcConst.OUTER_DEFENSE_TARGET_CNT=2，可用
     * Memory.marketSettings.outerDefenseBase 覆盖（钳在 1~4）；有 lair 时按 ceil(lair/2)
     * 「一爬管两窝」加编，≥2 只 Invader 时固定 1（那只换 T3 远程体型）。
     * 战斗账：{A22,H11,M17} 单挑 keeper 8 tick 稳赢，1 打 2 必死（range 1 吃 800/发）；
     * 实测 W34N55 攒 3 只 keeper 时 2 只防守爬连同 4 只矿工一波里全灭。
     */
    outerDefenseQuota(room: any, roomName: any) {
        // 设成 1 = 只留一只防守爬兜整个房间（单只走完 4 个窝的闭环 168 tick / 300，来得及，
        // 但每个矿点被 keeper 占着的时长翻倍、单点故障、invader 来时 4 个窝全空）。
        let base = Number(Memory.marketSettings && Memory.marketSettings.outerDefenseBase)
            || srcConst.OUTER_DEFENSE_TARGET_CNT;
        base = Math.max(1, Math.min(4, base));
        // SK 窝区常态防守默认 1 只：1 只近战防守巡 3 能量源（+矿物）足够（单只闭环 <300t 重生周期）；
        // 想手动加回多只可在 Memory.marketSettings.outerKeeperDefenseQuota 指定。
        const keeperBase = Math.max(1, Math.min(4, Number(Memory.marketSettings && Memory.marketSettings.outerKeeperDefenseQuota) || 1));
        roomName = roomName || (room && room.name);
        if (!room) {
            const mem = (roomName && Memory.rooms[roomName]) || {};
            const lairs = Number(mem.outerLairCount) || 0;
            if (lairs) return keeperBase;
            // 普通外矿房（没有 lair 记录）：一只防守就够，不凭想象加派。
            return 1;
        }
        const hostiles = room.find(FIND_HOSTILE_CREEPS);
        // 双怪只由专项策略评估，最多一只近战，不挂 T3；打不过则维持撤退。
        // 只剩 heal-only Invader 不算威胁（用户 2026-11-29）。
        const invaders = hostiles.filter((c: any) => c.owner && c.owner.username === "Invader"
            && pro.outerInvaderIsAggressive(c));
        const otherHostiles = hostiles.filter((c: any) => !(c.owner && c.owner.username === "Invader"));
        if (hostiles.length && !invaders.length && !otherHostiles.length) {
            const lairs = room.find(FIND_STRUCTURES)
                .filter((s2: any) => s2.structureType === STRUCTURE_KEEPER_LAIR).length;
            if (!lairs) return 0;                 // 只剩 heal-only Invader：房间已安全
        }
        if (invaders.length >= 2) return 1;
        // 单只 invader 时两类房间分开算：keeper 房防守对象是 keeper，按窝数照旧加编
        // （不压缩编制），普通外矿房一只防守足够。
        if (invaders.length === 1) {
            const lairs = room.find(FIND_STRUCTURES)
                .filter((s2: any) => s2.structureType === STRUCTURE_KEEPER_LAIR).length;
            if (lairs) return keeperBase;
            return 1;
        }
        // SK 窝区常态配额 keeperBase（默认 1 只，覆盖全部活跃窝；不挖矿物时活跃窝不含远离源 mineral 窝）。
        const lairs = room.find(FIND_STRUCTURES).filter((s2: any) => s2.structureType === STRUCTURE_KEEPER_LAIR).length;
        if (lairs) return keeperBase;
        // 拿不到 lair 数据时按 Source Keeper 数退回旧口径。
        const keepers = hostiles.filter((c: any) => c.owner && c.owner.username === "Source Keeper").length;
        const otherFoes = hostiles.some((c: any) => !(c.owner && c.owner.username === "Invader"));
        // 普通外矿房的玩家/其它敌对：一只近战就够（用户 2026-12-03）。
        if (keepers === 0 && otherFoes) return 1;
        return Math.max(base, Math.min(4, keepers));
    },
    /**
     * 该敌人贴在哪个防守组的窝边上（返回组号；不在任何窝的守卫半径内 → undefined）。
     * 分组表由 outerDefenseLairGroups 按真实寻路距离算出并缓存进 room.memory，与
     * outerDefensePosts 用的是同一份，两边不会打架。
     */
    hostileDefenseGroup(room: any, lairs: any, hostile: any) {
        if (!room || !room.memory || !lairs || !lairs.length) return undefined;
        const groups = pro.outerDefenseLairGroups(room, lairs);
        for (let gi = 0; gi < groups.length; gi++) {
            if (pro.nearDefensePosts(hostile.pos, groups[gi])) return gi;
        }
        return undefined;
    },
    /**
     * 把 lair 两两配对，使每组内部来回要走的路最短——按真实寻路距离，不是按坐标排序
     * 对半切：W34N55 里 (7,17)↔(7,38) 直线只差 21 格、实际要绕 83 格，坐标切法合计
     * 97，最优 68（差 30%）。n ≤ 6，枚举最小权完美匹配，结果按 lair id 集合缓存进
     * room.memory，只算一次 —— 不会每 tick 跑 PathFinder。
     *
     * 缓存键是「lair id 按传入顺序 join」⇒ 所有调用点都必须传 defenseLairs(room) 的
     * 顺序；原来三处各传各的顺序，每 tick 互相把对方的缓存打掉，整组 PathFinder
     * （4 个窝 = 6 次跨房寻路）被反复重算，那是 outerHarvestDefenser 1.16 CPU/只的主因。
     */
    outerDefenseLairGroups(room: any, lairs: any) {
        // 不采矿物的 SK 房若编制只有 1 只防守爬：岗位分组直接只用活跃能量巢并合成单组，
        // 使这一只防守爬的岗位覆盖全部能量源窝，不把 mineral 巢编进分组（用户 2026-12-29）。
        if (room && pro.outerMineralOff(room.name)) {
            const active = pro.defenseLairsForWork(room);
            if (active.length) lairs = active;
            if (active.length && pro.outerDefenseQuota(room, room.name) <= 1) {
                const key0 = lairs.map((e: any) => e.id).join(",");
                const mem0 = room.memory;
                if (mem0.defenseLairGroupsKey !== key0 || !mem0.defenseLairGroups || mem0.defenseLairGroups.length !== 1) {
                    mem0.defenseLairGroupsKey = key0;
                    mem0.defenseLairGroups = [lairs.map((e: any) => e.id)];
                }
                return [lairs];
            }
        }
        const key = lairs.map((e: any) => e.id).join(",");
        const mem = room.memory;
        if (mem.defenseLairGroups && mem.defenseLairGroupsKey === key) {
            const byId: any = {};
            lairs.forEach((e: any) => byId[e.id] = e);
            const cached = mem.defenseLairGroups.map((ids: any) => ids.map((id: any) => byId[id]).filter((e: any) => e));
            if (cached.length && cached.every((x: any) => x.length)) return cached;
        }
        const n = lairs.length;
        const dist: number[][] = [];
        for (let i = 0; i < n; i++) {
            dist.push([]);
            for (let j = 0; j < n; j++) {
                if (i === j) dist[i].push(0);
                else if (j < i) dist[i].push(dist[j][i]);
                else {
                    const p = PathFinder.search(lairs[i].pos, lairs[j].pos,
                        { maxRooms: 1, plainCost: 1, swampCost: 5, range: 1 } as any);
                    dist[i].push(p && p.path ? p.path.length : 999);
                }
            }
        }
        const target = Math.ceil(n / srcConst.OUTER_DEFENSE_LAIRS_PER_CREEP);
        let best: any = null;
        const used: boolean[] = []; const cur: number[][] = [];
        const evalCur = () => {
            if (cur.length !== target) return;
            let cost = 0;
            cur.forEach((g: number[]) => {
                let mx = 0;
                for (let a = 0; a < g.length; a++) {
                    for (let b = a + 1; b < g.length; b++) mx = Math.max(mx, dist[g[a]][g[b]]);
                }
                cost += mx;
            });
            if (!best || cost < best.cost) best = { cost, groups: cur.map((g: number[]) => g.slice()) };
        };
        const rec = () => {
            if (cur.length > target) return;
            let i = -1;
            for (let k = 0; k < n; k++) if (!used[k]) { i = k; break; }
            if (i < 0) { evalCur(); return; }
            used[i] = true;
            for (let j = i + 1; j < n; j++) {
                if (used[j]) continue;
                used[j] = true;
                cur.push([i, j]);
                rec();
                cur.pop();
                used[j] = false;
            }
            cur.push([i]);
            rec();
            cur.pop();
            used[i] = false;
        };
        rec();
        const groups = best ? best.groups.map((g: any) => g.map((k: any) => lairs[k])) : [lairs];
        mem.defenseLairGroupsKey = key;
        mem.defenseLairGroups = groups.map((g: any) => g.map((e: any) => e.id));
        return groups;
    },
    /**
     * 两个窝之间来回跑时，每个窝待多久（见 OUTER_DEFENSE_LAIR_CYCLE 的推导）。
     * 可用 Memory.marketSettings.outerDefensePatrolDwell 直接指定固定值覆盖。
     */
    outerDefenseDwell(posts: any) {
        const fixed = Number(Memory.marketSettings && Memory.marketSettings.outerDefensePatrolDwell);
        if (fixed > 0) return fixed;
        if (posts.length < 2) return srcConst.OUTER_DEFENSE_PATROL_DWELL;
        const a = posts[0].pos; const b = posts[1].pos;
        const travel = Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
        const dwell = Math.round((srcConst.OUTER_DEFENSE_LAIR_CYCLE - travel * 2) / 2);
        return Math.max(srcConst.OUTER_DEFENSE_MIN_DWELL, Math.min(srcConst.OUTER_DEFENSE_MAX_DWELL, dwell));
    },
    /** 该位置是否在这组窝的接战半径内。 */
    nearDefensePosts(pos: any, posts: any) {
        if (!posts || !posts.length) return true;   // 没有窝就不限制，退回原来的全房接战
        for (const p of posts) {
            if (pos.roomName === p.pos.roomName && pos.getRangeTo(p.pos) <= srcConst.OUTER_DEFENSE_GUARD_RADIUS) return true;
        }
        return false;
    },
    /**
     * 外矿防守爬的派发与轮换。
     *
     * 旧轮换条件 `!hasSendSpawn` 本意是一次只派一只，但一旦标记置真就恒假 ⇒ 每 6 tick
     * （原 station_sources.js 的 exec 周期）再补生一只，加上防守爬进去就被 keeper 打死，成了「生一只、死一只」
     * 的无限补员。现在的规则（编制数见 outerDefenseQuota）：一只都没有 → 生；最老的快死了
     * （ttl <= outerDefenseReplaceLead）且还没派过接替 → 生一只接替并打标记；在役 + 在途
     * 不足编制 → 生；普通外矿房只有真的看到敌人 / lair / invaderCore 才派，且已有就不派。
     */
    trySpawnOuterDefenser(roomName: any, spawnRoom: any, isInvader: any) {
        // 不能用 spawnRoom.spawnFailure 早返回：它只是「本 tick 有过一次失败」的粘滞标记
        // （主房 keeper/carrier/upgrader 付不起或 spawn 正忙都会置真），拿它挡防守爬会让
        // 「敌人在场但 spawn 空闲」时也永远不试。真正的判据交给 StationHive.trySpawn。
        const targetName = roomName.name || roomName;
        const harRoom = Game.rooms[targetName];
        // 占矿房里的**玩家**敌对由占矿爬（AMH 近战）负责，不再叠一只常规防守爬；
        // 只有确实有 Invader 时才保留常规防御（2026-12-03 用户：一只就够了）。
        if (harRoom && Memory.contestRooms && Memory.contestRooms[targetName]) {
            const hasInvader = harRoom.find(FIND_HOSTILE_CREEPS)
                .some((c: any) => c.owner && c.owner.username === "Invader");
            if (!hasInvader) return null;
        }
        const sourceMemory = Memory.rooms[targetName];
        const data = sourceMemory && sourceMemory[pro.stationName]
            && _.values(sourceMemory[pro.stationName]).find((e: any) => e && e.id);
        const keeperRoom = pro.isKeeperRoom(harRoom, targetName);
        if (keeperRoom && !harRoom) global.OuterInvaderDefense?.settleAbsent?.(targetName);
        if (keeperRoom && data) {
            const squadCfg = pro.keeperInvaderSquadPlan(harRoom, spawnRoom, data, targetName);
            if (squadCfg) {
                const tasks = pro.generatorOuterHarDefenseTask(data, { keeperInvaderRa: true });
                tasks.push(StationLab.generatorBoostResTask(squadCfg.boostRes, spawnRoom).head());
                const name = StationHive.trySpawn(spawnRoom, spawnRoom.name, squadCfg.body, "outerHarvestDefenser", tasks);
                if (name) (Game as any)._keeperRaRooms?.add(targetName);
                if (name && Game.creeps[name]) {
                    Game.creeps[name].memory.keeperInvaderRa = true;
                    Game.creeps[name].memory.directRecycle = true;
                    Game.creeps[name].memory.squadBoostRes = squadCfg.boostRes;
                }
                return name;
            }
        }
        const retreat = pro.outerRetreatState(targetName);
        if (!keeperRoom && global.OuterInvaderDefense) {
            const result = OuterInvaderDefense.dispatch(targetName, spawnRoom, harRoom, pro.generatorOuterHarDefenseTask);
            if (result.handled) return result.name;
        }
        // Legacy dispatch cannot re-open a failed NPC pair or bypass visible
        // group intel. A new single is eligible as soon as vision confirms it.
        if (!data) return;
        const hasRaid = harRoom ? pro.outerInvaderCount(harRoom) > 0 : retreat?.npc || retreat?.count >= 2;
        // A missing SK patrol used to be impossible to replace during a light raid:
        // ordinary dispatch excludes lairs and the specialist rejects small waves.
        let restorePatrol = false;
        if (hasRaid) {
            if (!keeperRoom || !harRoom || pro.outerDefenseAssignments(targetName).length) return null;
            const body = pro.outerKeeperMeleeDefenseBody();
            const cost = body.reduce((n: number, type: BodyPartConstant) => n + BODYPART_COST[type], 0);
            if (cost > (spawnRoom.getEnergyCapacityAvailable?.() ?? spawnRoom.energyCapacityAvailable)) return null;
            const standIn = { hits: body.length * 100, hitsMax: body.length * 100,
                body: body.map((type: string) => ({ type, hits: 100 })) };
            if (!pro.keeperPatrolCanEngage(standIn, targetName)) return null;
            restorePatrol = true;
        }

        // 在役 + 在途的防守爬（见 outerDefenseAssignments：必须按任务栈全局数，
        // 只数「还站在出兵房里的」会永远差一只 → 每 6 tick 白派一只）。
        // front = 最老的那只（ttl 最小的）；还在出生的（ttl undefined）排最后。
        const defensers = pro.outerDefenseAssignments(targetName).slice();
        defensers.sort((a: any, b: any) => (a.ticksToLive || 9999) - (b.ticksToLive || 9999));
        const front = defensers.head();
        const quota = pro.outerDefenseQuota(harRoom, targetName);

        let needSpawn = false;
        let replacingFront = false;
        if (isInvader) {
            if (!front) needSpawn = true;
            else if (front.ticksToLive <= pro.outerDefenseReplaceLead(targetName, spawnRoom, front)) {
                // 派接替：hasSendSpawn 保证「对同一只老爬只派一次」，避免每 6 tick 重复生。
                // 但光有这个标记会把补员锁死：派出的接替已经死了标记仍在，老那只又低于
                // 提前量，就再也不会补 —— 防守直接断档。所以场上数量掉回目标以下时，
                // 必须无视标记继续补。
                if (!front.memory.hasSendSpawn || defensers.length < quota) {
                    needSpawn = true;
                    replacingFront = true;
                }
            } else if (defensers.length < quota) needSpawn = true;
        } else {
            // 普通外矿：确认有威胁才派
            if (!harRoom) return;
            let em: any = harRoom.find(FIND_HOSTILE_CREEPS).filter((h: any) => pro.outerHostileIsThreat(h)).head();
            if (!em) em = harRoom.find(FIND_HOSTILE_STRUCTURES)
                .filter((e: any) => e.structureType === STRUCTURE_INVADER_CORE || e.structureType === STRUCTURE_KEEPER_LAIR).head();
            if (em && !front) needSpawn = true;
        }
        if (!needSpawn) return;
        // 首次提出接替请求时记下时刻：成功生成后，差值就是「排队+生成」的真实耗时，
        // 写回 spawnRoom.memory.defSpawnQueueWait 供提前量使用。
        if (replacingFront && front && !front.memory.replaceRequestAt) {
            front.memory.replaceRequestAt = Game.time;
        }

        // This is max room capacity, not a temporary partly filled hive.
        // Only a current, bounded NPC matchup may authorize a slower melee body.
        const defenseCapacity = spawnRoom.getEnergyCapacityAvailable?.() ?? spawnRoom.energyCapacityAvailable;
        // 中九房只有 Source Keeper：容量不足 4200 时只能凑出被削弱的守军，1v1 也打不过 5000 血 Keeper；
        // 不派兵、上层防守满员闸也不放矿工/搬运（RCL7 容量 5600 起才开）。
        if (keeperRoom && !restorePatrol && Number.isFinite(defenseCapacity)
            && defenseCapacity < srcConst.OUTER_KEEPER_DEFENSE_CAPACITY) return null;
        let melee: any;
        const meleeTargets = harRoom && (() => {
            const live = pro.defenseHostiles(harRoom);
            if (live.some((c: any) => !["Invader", "Source Keeper"].includes(c.owner?.username) || !c.body?.length)
                || pro.defenseHostileStructures(harRoom).some((s: any) =>
                    [STRUCTURE_TOWER, STRUCTURE_RAMPART, STRUCTURE_INVADER_CORE].includes(s.structureType))) return null;
            melee = live;
            return live.map(pro.outerInvaderDuoStats);
        });
        const otherKeeperRoomThreat = keeperRoom && harRoom && pro.defenseHostiles(harRoom)
            .some((c: any) => c.owner?.username !== "Source Keeper" && pro.outerHostileIsThreat(c));
        const keeperMelee = restorePatrol || keeperRoom && !otherKeeperRoomThreat;
        const cfg = keeperMelee
            ? { body: pro.outerKeeperMeleeDefenseBody(), boostRes: {} }
            : pro.fitOuterDefenseBody(pro.getOuterHarDefenseBodyConfig(isInvader, harRoom, targetName),
                defenseCapacity, meleeTargets);
        if (!cfg) return;
        if (cfg.meleeBudget) {
            const ttl = Math.min(...melee.filter((c: any) => c.owner.username === "Invader")
                .map((c: any) => Number.isFinite(c.ticksToLive) ? c.ticksToLive : 0));
            const travel = (data.keeperTravelTime || data.pathTime
                || Game.map.getRoomLinearDistance(spawnRoom.name, targetName) * 50 + 25) * cfg.meleeBudget.travelFactor;
            if (!(cfg.body.length * 3 + travel + cfg.rounds + 35 < ttl)) return;
        }
        // 入侵者塔（invader core 部署后的防塔）/核心不派单兵试探：交给拆核/专项逻辑。
        if (harRoom && pro.defenseHostileStructures(harRoom)
            .some((s: any) => [STRUCTURE_TOWER, STRUCTURE_RAMPART, STRUCTURE_INVADER_CORE]
                .includes(s.structureType))) return null;
        // 自然死亡窗口不够出兵 + 赶路 + 接战就不派（与 duo 预算同口径）：
        // 「defenser 优先」只针对值得打的局面，临死前的入侵者不值得再烧一个兵。
        if (harRoom) {
            let invaderTtl = Infinity;
            for (const c of pro.defenseHostiles(harRoom)) {
                if (!c.owner || c.owner.username !== "Invader") continue;
                if (Number.isFinite(c.ticksToLive) && c.ticksToLive < invaderTtl) invaderTtl = c.ticksToLive;
            }
            const travel = data.keeperTravelTime || data.pathTime
                || Game.map.getRoomLinearDistance(spawnRoom.name, targetName) * 50 + 25;
            if (Number.isFinite(invaderTtl) && cfg.body.length * 3 + travel + 35 >= invaderTtl) return null;
        }
        // 出生即定岗：接替兵**继承**被接替者的岗位（它接的就是这个岗），补员兵挑当时
        // 人最少的那组。岗位连同「离这组窝最近的矿点」一起写进任务。
        const assign = pro.outerDefenseAssignmentForSpawn(harRoom, front, replacingFront);
        let assignOps: any = assign.group === undefined
            ? undefined : { defenseGroup: assign.group, defenseLairIds: assign.lairIds };
        if (cfg.kind === "rangedKiter")
            assignOps = Object.assign({}, assignOps || {}, { rangedKiter: true });
        const tasks = pro.generatorOuterHarDefenseTask(assign.station || data, assignOps);
        if (cfg.boostRes && _.keys(cfg.boostRes).length) {
            if (StationLab.boostAble(spawnRoom, cfg.boostRes)) {
                tasks.push(StationLab.generatorBoostResTask(cfg.boostRes).head());
            } else {
                // 换成等数量 RA 不影响 MOVE 比例，但成本会上升；放不进预算
                // 就保留未强化护甲，不让派兵失败卡住主房孵化。
                const replacement = cfg.body.map((type: any) => type === TOUGH ? RANGED_ATTACK : type);
                const cost = replacement.reduce((n: number, type: any) => n + (BODYPART_COST as any)[type], 0);
                if (!Number.isFinite(defenseCapacity) || cost <= defenseCapacity) cfg.body = replacement;
                cfg.boostRes = {};
            }
        }
        const name = StationHive.trySpawn(spawnRoom, spawnRoom.name, cfg.body, "outerHarvestDefenser", tasks);
        // 任务里的岗位同时落到 creep.memory（outerDefensePosts 优先认它）。
        // 新爬出生后**当 tick 就能**在 Game.creeps 里取到（spawning=true）。
        if (name && assign.group !== undefined) {
            const fresh = Game.creeps[name];
            if (fresh) {
                fresh.memory.defenseGroup = assign.group;
                fresh.memory.defenseLairIds = assign.lairIds;
            }
        }
        // 只有「为了接替最老那只而生的」才打标记，避免标记落到别的爬身上
        if (replacingFront && name) {
            front.memory.hasSendSpawn = true;
            // 实测本次「请求→成功生成」的排队耗时，回写进提前量公式。
            // 取历史最大值（封顶 600）：宁可提前量偏大多站一会，也不要空档。
            if (front.memory.replaceRequestAt) {
                pro.recordDefenseSpawnQueueWait(spawnRoom, Game.time - front.memory.replaceRequestAt);
                delete front.memory.replaceRequestAt;
            }
        }
        return name;
    },
    /** 记录该矿点本 tick 的能量刷新时刻与等级（power bank 计时用）。 */
    powerSource(room: any, source: any, level: any) {
        const tmp: any = room.memory[pro.stationName] = room.memory[pro.stationName] || {};
        if (source.id && !tmp[source.id]) tmp[source.id] = {};
        tmp[source.id].lastPowerTime = Game.time;
        tmp[source.id].lastPowerLevel = level;
    },
    /** 该矿点缓存的单程寻路时间（没有登记过就退回 50）。 */
    sourcePathTime(room: any, source: any) {
        const tmp: any = room.memory[pro.stationName] = room.memory[pro.stationName] || {};
        if (source.id && !tmp[source.id]) tmp[source.id] = {};
        return tmp[source.id].pathTime || 50;
    },
    /** 仅在 Memory.visualOuterRoad 配置时绘制缓存外矿路线，零常驻开销。 */
    drawOuterRoadDebug() {
        const debug: any = Memory.visualOuterRoad;
        if (!debug) return;
        if (debug.until && debug.until < Game.time) {
            delete Memory.visualOuterRoad;
            return;
        }
        const stations = Memory.rooms[debug.roomName] && Memory.rooms[debug.roomName][pro.stationName];
        if (!stations) return;
        // 画**所有矿点**的路线（除非指定 stationId）。原来只取第一个有路线的矿点画一条，
        // 看上去像「只有一条路」，主房出来后的分叉完全看不见。
        const list = debug.stationId
            ? [stations[debug.stationId]].filter((e: any) => e && e.roadPathStr)
            : _.values(stations).filter((e: any) => e && e.id && e.roadPathStr);
        if (!list.length) return;
        const palette = ["#00e5ff", "#ff9f43", "#a78bfa", "#34d399", "#f472b6"];
        list.forEach((data: any, si: number) => {
            const path = pro.getOuterRoadPath(data);
            if (!path || !path.length) return;
            const lineColor = palette[si % palette.length];
            path.forEach((pos: any, index: number) => {
                const previous = path[index - 1];
                const visual = new RoomVisual(pos.roomName);
                if (previous && previous.roomName === pos.roomName) {
                    visual.line(previous.x, previous.y, pos.x, pos.y, { color: lineColor, width: 0.12, opacity: 0.75 });
                }
                // 每个路点按**当前状态**上色，直接回答「这段路修好了没」：
                //   绿 = 已经是路   黄 = 已立工地   红 = 既无路也无工地（缺口）
                //   灰 = 被其它建筑占位（本来就无需铺路）
                const room = Game.rooms[pos.roomName];
                if (!room) return;
                let state = "gap";
                const st = room.lookForAt(LOOK_STRUCTURES, pos.x, pos.y);
                if (st.some((s: any) => s.structureType === STRUCTURE_ROAD)) state = "road";
                else if (st.length) state = "other";
                else if (room.lookForAt(LOOK_CONSTRUCTION_SITES, pos.x, pos.y)
                    .some((s: any) => s.structureType === STRUCTURE_ROAD)) state = "site";
                const color = state === "road" ? "#22c55e"
                    : state === "site" ? "#eab308"
                        : state === "other" ? "#94a3b8" : "#ef4444";
                visual.circle(pos.x, pos.y, { radius: 0.12, fill: color, opacity: 0.9 });
            });
            const start = path[0];
            const end = path.last();
            new RoomVisual(start.roomName).circle(start.x, start.y, { radius: 0.42, fill: "#22c55e", opacity: 0.85 });
            new RoomVisual(end.roomName).circle(end.x, end.y, { radius: 0.42, fill: "#f59e0b", opacity: 0.85 });
        });
    },
    /**
     * 刷新本房每个矿点的登记表（容器 / link / 坐标 / 缓存时间）。
     * link **不能**跟容器一起去重：原来 `!usedContainer[container.id]` 紧接上面刚置位的
     * 同一个键 ⇒ 过滤条件恒假 ⇒ links 永远空数组 ⇒ 所有矿点 link/link2 都写成 undefined，
     * 全程不报错却让 keeper 不塞 link、容器溢出落地衰减。2026-10-31 实测 14 房 28 个矿点
     * 全部 link=undefined，地面散落约 6 万能量（E55S39 两矿 17.6k，以 ~36/tick 增长）。
     */
    update(room: any) {
        const sources = (room as any)[LOOK_SOURCES];
        const usedContainer: any = {};
        // 也别改成「一个 link 只归一个矿点」：E41S32 两个源只隔 2 格，容器 (20,26)/(20,27)
        // 与 link (21,26)/(21,27) 互相都在 1 格内，独占会让后一个源一只 link 都拿不到；
        // 判据只留「贴着本矿点的容器」，与 2026-10-31 之前长期跑通的语义一致。
        const tmp: any = room.memory[pro.stationName] = room.memory[pro.stationName] || {};

        sources.forEach((e: any) => {
            if (!tmp[e.id]) tmp[e.id] = tmp[e.id] || {};
            let container: any = Game.getObjectById(tmp[e.id].container);
            if (container && (container.structureType !== STRUCTURE_CONTAINER
                || container.room?.name !== room.name || !container.pos?.isNearTo?.(e))) {
                container = null;
            }
            if (!container) container = (room as any)[STRUCTURE_CONTAINER]
                .filter((c: any) => c.pos.isNearTo(e) && !usedContainer[c.id]).head();
            // "一容器只归一个源"的去重：原来 usedContainer 只读从不写，恒为空对象，
            // 两个源共享容器时会被同时登记
            if (container) usedContainer[container.id] = true;
            let links: any[] = [];
            if (container) {
                links = (room as any)[STRUCTURE_LINK].filter((e2: any) => container.pos.isNearTo(e2));
            }
            tmp[e.id].roomName = e.room.name;
            tmp[e.id].id = e.id;
            tmp[e.id].x = e.pos.x;
            tmp[e.id].y = e.pos.y;
            tmp[e.id].creeps = tmp[e.id].creeps || [];
            tmp[e.id].spawnTime = tmp[e.id].spawnTime || 0;
            tmp[e.id].pathTime = tmp[e.id].pathTime || undefined;
            if (!room.controller && e.energyCapacity === (typeof SOURCE_ENERGY_KEEPER_CAPACITY === "number" ? SOURCE_ENERGY_KEEPER_CAPACITY : 4000))
                tmp[e.id].keeperSource = true;
            else delete tmp[e.id].keeperSource;
            tmp[e.id].container = container ? container.id : undefined;
            if (container && !room.controller?.my) tmp[e.id].containerSeen = Game.time;
            else delete tmp[e.id].containerSeen;
            tmp[e.id].link = links[0] ? links[0].id : undefined;
            tmp[e.id].link2 = links[1] ? links[1].id : undefined;
        });
    },
};
