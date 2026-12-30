/**
 * 原 modules/station_sources.js 的 pro 对象方法分片 1/7（共享 sourcesPro/srcConst）。
 * 含 keeper 体型与接力、外矿搬运/防守体型、任务生成、路线编码与 source 容器选址等方法。
 */
import { sourcesPro as pro, srcConst } from "./sources_shared";

export const sourceMethods1: any = {
    /** 站点登记表的 Memory 键名（Memory.rooms[room][pro.stationName]）。 */
    stationName: "stationSources",

    /**
     * 考虑 spawn 上 OP_SPAWN 加速效果后的预期单只孵化耗时（tick）：
     * 按当前带加速效果的活跃 spawn 占比计算加权平均耗时倍率，避免按未加速满时长过度提前接班。
     * 最多砍到基础耗时的 50% 兜底（防止落到无加速 spawn 时排队迟到）；无 OP_SPAWN 时与原值完全一致。
     */
    effectiveSpawnTicks(spawnRoom: any, bodyOrLen: any): number {
        const len = typeof bodyOrLen === "number" ? bodyOrLen : (bodyOrLen?.length || 0);
        const base = len * (typeof CREEP_SPAWN_TIME === "number" ? CREEP_SPAWN_TIME : 3);
        const spawns = spawnRoom?.spawn;
        if (!base || !spawns?.length) return base;
        let sumF = 0;
        let cnt = 0;
        for (const s of spawns) {
            if (s.my === false || s.isActive?.() === false) continue;
            cnt++;
            const ef = (s.effects || []).find((e: any) => (e.effect ?? e.power) === PWR_OPERATE_SPAWN
                && (e.ticksRemaining == null || e.ticksRemaining > 0));
            const effArr = POWER_INFO[PWR_OPERATE_SPAWN]?.effect;
            const lvl = ef ? (ef.level || 1) : 0;
            const f = (ef && effArr && effArr[lvl - 1] > 0) ? effArr[lvl - 1] : 1;
            sumF += f;
        }
        if (!cnt || sumF >= cnt) return base;
        const avgF = sumF / cnt;
        return Math.max(Math.ceil(base * 0.5), Math.round(base * avgF));
    },
    /**
     * 主房能量闸门：可支配能量低于阈值时判定外矿会饿死主房，外矿 keeper/carrier 缓生。
     * 可支配 = storage + terminal 超出市场储备的部分；reserve 夹到阈值本身，
     * 避免「terminal 有钱却恒判穷」自锁（2026-10-04 W33N55，锁了几千 tick）。
     * keeper 阈值 2 万、carrier 3 万；不再扣 spawn/extension 瞬时缺口，否则闸门
     * 会跟着出爬节奏反复开合（2026-10-10 W34N55）。
     */
    outerMineStarvesSpawnRoom(spawnRoom: any, isCarrier: any) {
        if (!spawnRoom || !spawnRoom.my) return true;
        if (!spawnRoom.storage) return false; // 无 storage 的低级房不做限制
        const threshold = isCarrier ? 30000 : 20000;
        const terminalEnergy = spawnRoom.terminal ? (spawnRoom.terminal.store[RESOURCE_ENERGY] || 0) : 0;
        // 市场储备不能比闸门阈值本身还大，否则 terminal 里的能量永远算不进可支配。
        const reserve = Math.min(srcConst.OUTER_TERMINAL_RESERVE, threshold);
        const disposableEnergy = (spawnRoom.storage.store[RESOURCE_ENERGY] || 0)
            + Math.max(0, terminalEnergy - reserve);
        const disposable = disposableEnergy;
        return disposable < threshold;
    },
    /** shard3 省 CPU 模式才放大 keeper 编组，其余分片保持 6W 标准编组。 */
    usesLargeEnergyKeeper() {
        return Game.shard?.name === "shard3" && typeof isSaveCpu !== "undefined" && isSaveCpu;
    },
    /**
     * keeper 体型：默认 3 组 2W1M（4,000 源要在 300 tick 内挖完需 4 组）。
     * 省 CPU 模式按 Memory.marketSettings.outerMaxPartCnt / LARGE_* 常量放大编组，
     * 主房满编额外补 CARRY（8 个），保证一组一趟能带走。
     * 源被 PWR_REGEN_SOURCE 强化时按加成等级补 WORK 追再生速率（用户 2026-12-07 E34S29）。
     */
    getHarvesterBodyConfig(energy: any, isOutRoom: any, level: any, data: any) {
        let maxGroups = isOutRoom && data?.keeperSource ? 4 : 3;
        if (pro.usesLargeEnergyKeeper()) {
            const configured = Number(Memory.marketSettings?.outerMaxPartCnt);
            maxGroups = level < 8 ? 4 : isOutRoom
                ? (configured > 0 ? Math.floor(configured) : srcConst.LARGE_OUTER_KEEPER_GROUPS)
                : srcConst.LARGE_HOME_KEEPER_GROUPS;
            maxGroups = Math.max(1, Math.min(16, maxGroups));
        }
        // 强化后再生 = 自然 10/tick + 每级 50/15≈3.33/tick，6W（12/tick）挖不过来。
        // 每组 2 WORK = HARVEST_POWER*2 = 4/tick，按加成等级补到覆盖再生速率（上限 16 组）。
        const powerActive = !!(data && Number.isFinite(data.lastPowerTime)
            && Game.time - data.lastPowerTime <= 3000 && (data.lastPowerLevel || 0) > 0);
        let regenCarry = false;
        if (powerActive) {
            const regen = (data.energyCapacity || 3000) / srcConst.SOURCE_REGEN_TICKS
                + (data.lastPowerLevel || 0) * 50 / 15;
            const need = Math.ceil(regen / (HARVEST_POWER * 2));
            if (need > maxGroups) { maxGroups = need; regenCarry = true; }
        }
        maxGroups = Math.max(1, Math.min(16, maxGroups));
        // 中九房矿工双倍 MOVE（8W/8M）：4 MOVE 的 8W 矿工 3 tick/格 (0.33/s)，
        // 只比出窝 Keeper (0.25/s) 快一点点，2 格贴脸时跑不出射程 3 会在 13 击
        // 内被打死（vlab 实测 t1048/1383/1722）；8 MOVE 可 1 格/tick 甩开。
        const keeperMobility = !!(isOutRoom && data && data.keeperSource);
        const movesPerGroup = keeperMobility ? 2 : 1;
        // 中九房单守军循环已实测稳定（v0.78.747 连续 ~600t 三矿工全程 1900/1900 满血），
        // 移除矿工 1 HEAL 及配套 1 MOVE，省造价。
        const keeperHeal = 0;
        const extraMove = keeperHeal; // HEAL 也计入移速重量：MOVE 数 = WORK+HEAL
        const groupCost = BODYPART_COST[WORK] * 2 + BODYPART_COST[MOVE] * movesPerGroup;
        const carryFor = (groups: any) => !isOutRoom && groups === srcConst.LARGE_HOME_KEEPER_GROUPS
            ? 8
            : regenCarry && groups >= 5 ? Math.min(8, Math.max(3, Math.ceil(groups / 2)))
            : Math.min(2, Math.ceil(groups / 5));
        let num = 0;
        let carry = 0;
        for (let groups = 1; groups <= maxGroups; groups++) {
            const nextCarry = carryFor(groups);
            const cost = groups * groupCost + nextCarry * BODYPART_COST[CARRY]
                + keeperHeal * BODYPART_COST[HEAL] + extraMove * BODYPART_COST[MOVE];
            if (!(cost <= energy)) break;
            num = groups;
            carry = nextCarry;
        }
        // 引擎从 body[0] 开始扣血（_recalc-body 从尾部填满 hits）：WORK 在前、
        // MOVE 垫底；中九矿工配 1 HEAL 垫在 MOVE 前——每波被出窝 Keeper 咬掉
        // 2~3 块 WORK 后，采集中自动回满血复原（HARVEST 16/tick > 再生 13.33）。
        return num ? ManagerCreeps.calcBodyPart([[WORK, num * 2], [CARRY, carry],
            ...(keeperHeal ? [[HEAL, keeperHeal]] : []),
            [MOVE, num * movesPerGroup + extraMove]]) : [];
    },
    /**
     * 省 CPU：shard3 常驻的多拍节流。一只 keeper 一次 harvest 产出
     * HARVEST_POWER × WORK 能量，当它相对源再生速度超编时，把 harvest intent
     * 摊到多个 tick 上（按 ticksToLive % step 跳拍），省下每 tick 首次 intent 的
     * ~0.2 CPU，同时留 1.03 余量保证不减少实际产出。**不按 bucket 门控**：
     * 桶回到 5000 以上就恢复逐 tick 采集会把桶再次抽干。
     */
    skipKeeperHarvestForCpu(creep: any, source: any, station: any) {
        if (!pro.usesLargeEnergyKeeper()) return false;
        const regen = (source.energyCapacity || 3000) / srcConst.SOURCE_REGEN_TICKS
            + (station && station.lastPowerTime + 3000 > Game.time ? (station.lastPowerLevel || 0) * 50 / 15 : 0);
        const work = creep.getActiveBodyparts?.(WORK) ?? creep.getPartCnt(WORK);
        if (!work || !(regen > 0)) return false;
        // One harvest call yields HARVEST_POWER * WORK (2 * WORK) energy.
        // On shard3 keepers are oversized relative to source regeneration, so
        // spread their harvest intents over several ticks instead of paying
        // the ~0.2 CPU first-intent cost every tick. Keep a small margin so
        // skipped phases never reduce source output. This is unconditional on
        // shard3 (not bucket-gated): recovering the bucket above 5000 used to
        // immediately re-enable every-tick harvest and drain it again.
        const yieldPerCall = work * (typeof HARVEST_POWER === "number" ? HARVEST_POWER : 2);
        let step = Math.floor(yieldPerCall / regen);
        while (step > 1 && yieldPerCall / step < regen * 1.03) step--;
        if (step <= 1) return false;
        return ((creep.ticksToLive || 0) % step) !== 0;
    },
    /** 记录 keeper 首次到岗的实际行军时间（1500 - ticksToLive），作为接力提前量的实测值。 */
    recordKeeperArrival(creep: any, task: any, data: any) {
        if (!Number.isFinite(creep.ticksToLive) || creep.ticksToLive <= 0) return;
        delete task.keeperArrivalPending;
        // 独立估算：carrier 的 pathTime 受路长限制，不反映烂地/拥堵。
        data.keeperTravelTime = Math.min(srcConst.KEEPER_TRAVEL_CAP, Math.max(1, 1500 - creep.ticksToLive));
    },
    /**
     * keeper 接力提前量 = 行军时间 + 生成耗时 + 用户 margin（默认 16）+ 单 spawn
     * 房的共享缓冲，行军时间取实测/路长/直线距离估计并封顶 KEEPER_TRAVEL_CAP。
     */
    keeperSuccessionLead(spawnRoom: any, roomName: any, data: any, body: any) {
        let travel = Number(data.keeperTravelTime) || Number(data.pathTime);
        if (!(travel > 0)) {
            if (roomName === spawnRoom.name) {
                const ranges = (spawnRoom.spawn || []).map((s: any) => s.pos
                    ? Math.max(Math.abs(s.pos.x - data.x), Math.abs(s.pos.y - data.y)) : NaN).filter(Number.isFinite);
                travel = ranges.length ? Math.max(1, 2 * Math.min(...ranges)) : 30;
            } else {
                const route = pro.getOuterRoadPath(data);
                const rooms = Game.map?.getRoomLinearDistance?.(spawnRoom.name, roomName) || 1;
                travel = route?.length ? route.length * 2 : 50 * rooms + 25;
            }
        }
        const value = Memory.marketSettings?.keeperSuccessionMargin;
        const margin = Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : srcConst.KEEPER_SUCCESSION_MARGIN;
        const spawnTicks = pro.effectiveSpawnTicks(spawnRoom, body);
        const sharedSpawnBuffer = spawnRoom.spawn?.length === 1 ? Math.min(spawnTicks, 30) : 0;
        return Math.min(travel, srcConst.KEEPER_TRAVEL_CAP) + spawnTicks + margin + sharedSpawnBuffer;
    },
    /** 外矿矿物采集爬：固定 15M/30W/4C 满编体型（energy 只保留签名，不参与计算）。 */
    getMineralHarvesterBodyConfig(_energy: any, keeperRoom?: any) {
        if (keeperRoom) {
            // 中九房矿爬：50 部件（3800E），1:1 MOVE 保证满载平原 1 格/tick，
            // 1 HEAL 处理 Keeper 远程溅射，MOVE 垫底防受伤失速。
            return ManagerCreeps.calcBodyPart([[WORK, 22], [CARRY, 2], [HEAL, 1], [MOVE, 25]]);
        }
        return ManagerCreeps.calcBodyPart({ [MOVE]: 15, [WORK]: 30, [CARRY]: 4 });
    },
    /** claim 回转爬：CLAIM+MOVE 成对配平，最多 8 对，按预算逐个加。 */
    getReverserBodyConfig(energy: any) {
        let current = 0;
        const cost = BODYPART_COST[CLAIM] + BODYPART_COST[MOVE];
        let num = 0;
        while (current + cost <= energy) {
            num += 1;
            current += cost;
            if (num >= 8) break;
        }
        return ManagerCreeps.calcBodyPart({ [MOVE]: num, [CLAIM]: num });
    },
    /**
     * 普通外矿搬运爬：2C1M 组（满载道路全速），满编 33C+17M = 50 部件 / 1,650 容量。
     * 每组按 2:1 排列，最后一组补 1:1 尾件保满载机动；有 targetCarry 时按需求收组，
     * 预算不够就减组，连一组都付不起返回空数组（不生成无效体型）。
     */
    getOuterHarCarrierBodyConfig(energy: any, maxPart: any, targetCarry: any) {
        const partLimit = Math.min(50, Math.max(0, Math.floor(maxPart || 0)));
        const budget = Math.max(0, energy || 0);
        let triples = Math.min(Math.floor(partLimit / 3), 16);
        // 按需求定体型：一组 2C1M 载 2 部件，调用方传 need/fleet + margin；
        // 两参调用保持历史满编。
        if (Number.isFinite(targetCarry) && targetCarry > 0)
            triples = Math.min(triples, Math.ceil(targetCarry / 2));
        while (triples > 0 && triples * (BODYPART_COST[CARRY] * 2 + BODYPART_COST[MOVE]) > budget) triples--;
        if (triples === 0) return [];
        const body: any[] = [];
        for (let i = 0; i < triples; i++) body.push(CARRY, CARRY, MOVE);
        const extraCost = BODYPART_COST[CARRY] + BODYPART_COST[MOVE];
        const needsTail = !Number.isFinite(targetCarry) || targetCarry <= 0 || triples * 2 < targetCarry;
        if (needsTail && body.length + 2 <= partLimit && triples * (BODYPART_COST[CARRY] * 2 + BODYPART_COST[MOVE]) + extraCost <= budget) {
            body.push(CARRY, MOVE);
        }
        return body;
    },
    /**
     * 修路搬运爬（前缀 2 WORK + 搬运组）：修路版固定 2 WORK，其余优先 2C1M 组。
     * 满载道路全速要求 `2×MOVE ≥ CARRY+WORK`，所以预算与部件上限允许时把末组升成
     * 2C2M；放不下就退回 2C1M+MOVE 尾组。50 部件满编 = 31C+17M+2W（1,550 容量）。
     */
    getOuterHarCarrierBuildBodyConfig(energy: any, maxPart: any, targetCarry?: any) {
        const partLimit = Math.min(50, Math.max(0, Math.floor(maxPart || 0)));
        const budget = Math.max(0, energy || 0);
        const workCost = BODYPART_COST[WORK] * 2;
        const groupCost = BODYPART_COST[CARRY] * 2 + BODYPART_COST[MOVE];
        let triples = Math.max(0, Math.min(Math.floor((partLimit - 2) / 3), 16));
        if (Number.isFinite(targetCarry) && targetCarry > 0) {
            triples = Math.min(triples, Math.max(1, Math.ceil(targetCarry / 2)));
        }
        while (triples > 0 && triples * groupCost + workCost > budget) triples--;
        if (triples === 0) return [];
        const body: any[] = [WORK, WORK];
        for (let i = 0; i < triples; i++) {
            if (i === triples - 1) body.push(CARRY, MOVE, MOVE);
            else body.push(CARRY, CARRY, MOVE);
        }
        const extraMoveCost = BODYPART_COST[MOVE];
        const needFullLast = !Number.isFinite(targetCarry) || targetCarry <= 0 || triples * 2 - 1 < targetCarry;
        if (needFullLast && body.length + 1 <= partLimit && triples * groupCost + workCost + extraMoveCost <= budget) {
            // 多出的 MOVE 把兜底尾组换成 2C2M 收尾。
            body.splice(body.length - 3, 3, CARRY, CARRY, MOVE, MOVE);
        }
        return body;
    },
    /** 冷启动例外：只出一只紧凑 WORK 搬运爬（4W 或 2W），不整体放宽全队预算。 */
    getOuterBootstrapCarrierBody(energy: any, longBareTail: any): any {
        for (const work of [4, 2]) {
            const carry = 8;
            const move = longBareTail ? work + carry : Math.ceil((work + carry) / 2);
            if (work * BODYPART_COST[WORK] + carry * BODYPART_COST[CARRY] + move * BODYPART_COST[MOVE] <= energy)
                return [...Array(work).fill(WORK), ...Array(carry).fill(CARRY), ...Array(move).fill(MOVE)];
        }
    },
    /**
     * 估算「最近一批工地之后还剩多少裸地载重段」：跳过已有路/容器与可共享格，
     * 缺口超过 OUTER_ROAD_SITE_BATCH 后按沼泽权重 5、平原 1 累加，累计 ≥12
     * 判定需要更多 MOVE；没视野或没路线时返回 undefined（交由调用方保守处理）。
     */
    outerBootstrapNeedsMoreMove(data: any) {
        const path = pro.getOuterRoadPath(data);
        if (!path?.length) return undefined;
        let missing = 0; let tailWeight = 0;
        for (const p of path) {
            if (p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49) continue;
            const room = Game.rooms[p.roomName];
            if (!room) return undefined;
            const buildings = room.lookForAt(LOOK_STRUCTURES, p.x, p.y);
            if (buildings.some((s: any) => s.structureType === STRUCTURE_ROAD || s.structureType === STRUCTURE_CONTAINER)
                || !pro.outerRoadCanShareTile(buildings)) continue;
            if (++missing <= srcConst.OUTER_ROAD_SITE_BATCH) continue;
            tailWeight += room.getTerrain().get(p.x, p.y) === TERRAIN_MASK_SWAMP ? 5 : 1;
            if (tailWeight >= 12) return true;
        }
        return false;
    },
    /**
     * 两只「未强化、都会 RA」的 Invader（E53S22 型）才走 RCL4 可造的 RA kiter；
     * 有塔/rampart/invaderCore/keeperLair 或任一只带 boost、带 HEAL 都不算。
     */
    isUnboostedRangedPair(room: any, hostiles: any) {
        if (!room || !hostiles) return false;
        const relevant = hostiles.filter((c: any) => c.owner?.username === "Invader" || pro.outerHostileIsThreat(c));
        if (relevant.length !== 2) return false;
        const invaders = hostiles.filter((c: any) => c.owner && c.owner.username === "Invader");
        if (invaders.length !== 2) return false;
        if (pro.defenseHostileStructures(room).some((s: any) => s.structureType === STRUCTURE_TOWER
            || s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_INVADER_CORE
            || s.structureType === STRUCTURE_KEEPER_LAIR)) return false;
        for (const c of invaders) {
            if (!c.body || !c.body.length || c.body.some((p: any) => p.boost)) return false;
            if (!c.body.some((p: any) => p.hits !== 0 && p.type === RANGED_ATTACK)) return false;
            if (c.body.some((p: any) => p.hits !== 0 && p.type === HEAL)) return false;
        }
        return true;
    },
    /** 无视野时用最后目击画像（n=2、有远程、无 HEAL、无 boost）判断同一种对手。 */
    isUnboostedRangedPairMemory(roomName: any) {
        const seen = roomName && Memory.rooms && Memory.rooms[roomName] && Memory.rooms[roomName].outerInvaderSeen;
        const p = seen && seen.profile;
        return !!(p && p.n === 2 && p.ranged > 0 && p.heal === 0 && !p.boosted);
    },
    /**
     * 外矿防守爬的体型与 boost 需求：按房间里实际敌情估算 ATTACK（30 伤/件，打穿
     * 对面「能奶起来的最大有效血量」）和 HEAL（XGHO2 后只 30% 掉血，12 奶/件）；
     * 无视野/无活体敌人退回固定模板，入侵房一律不低于手工调好的 22A/3H/25M 大体型。
     * @return {{body: string[], boostRes: Object}}
     */
    getOuterHarDefenseBodyConfig(isInvader: any, harRoom: any, roomName: any) {
        // 近战 reaper（Overmind zerglings.sourceKeeper 同源思路）：前 12 MOVE 承伤、
        // ATTACK 居中保住输出、HEAL 放最后，后置 13 MOVE 保护到重伤阶段（仍 0.5 速
        // 快过 Keeper 0.33 速可退到 range 4 自愈）。旧版 25 MOVE 全在前排，掉血超
        // 2500 后 MOVE 全灭原地被 Keeper 磨死（vlab t723 首次派兵实测）。
        const meleeBody = () => ({
            body: ManagerCreeps.calcBodyPart([[MOVE, 12], [ATTACK, 22], [HEAL, 3], [MOVE, 13]]), boostRes: {}});
        const smallBody = () => ({body: ManagerCreeps.calcBodyPart({[MOVE]: 10, [ATTACK]: 9, [HEAL]: 1}), boostRes: {}});
        if (!harRoom) {
            // 无视野：优先按最后目击画像选体型，不要动不动就回 50 部件近战。
            const seen = roomName && Memory.rooms && Memory.rooms[roomName] && Memory.rooms[roomName].outerInvaderSeen;
            const profile = seen && seen.profile;
            if (isInvader && profile && profile.n === 1 && profile.heal === 0 && !profile.boosted
                && (profile.ranged + profile.attack) <= 2) {
                // 小混合怪保持 6 ATTACK 和 1 HEAL，补足平原速度。
                return {body: ManagerCreeps.calcBodyPart({[MOVE]:7, [ATTACK]:6, [HEAL]:1}), boostRes:{}};
            }
            if (isInvader && pro.isUnboostedRangedPairMemory(roomName)) {
                return {kind:"rangedKiter", body: ManagerCreeps.calcBodyPart({[HEAL]:3, [MOVE]:5, [RANGED_ATTACK]:2}), boostRes:{}};
            }
            return isInvader ? meleeBody() : smallBody();
        }

        // invader 远程风筝小队（≥2 只 Invader 爬）：纯近战摸不到边退边打的小队
        // （实测被磨死），才换强化远程（TOUGH 前置先结算减伤）。资源够时
        // boostAble 通过即挂 T3；拿不出化合物则由 trySpawnOuterDefenser 剥 TOUGH。
        const squadBody = () => ({
            body: ManagerCreeps.calcBodyPart({[TOUGH]: 2, [RANGED_ATTACK]: 17, [HEAL]: 6, [MOVE]: 25}),
            boostRes: {
                [BOOST_RES.damage[2]]: 2 * 30,
                [BOOST_RES.heal[2]]: 6 * 30,
                [BOOST_RES.rangedAttack[2]]: 17 * 30,
            },
        });
        const hostiles = harRoom.getHostileCreeps().filter((c: any) =>
            c.owner?.username === "Invader" || pro.outerHostileIsThreat(c));
        if (!hostiles.length) {
            // 没有活体敌人：只有 lair / invaderCore 时用能拆掉它的配置即可。
            const hasNest = harRoom.find(FIND_HOSTILE_STRUCTURES)
                .some((e: any) => e.structureType === STRUCTURE_KEEPER_LAIR || e.structureType === STRUCTURE_INVADER_CORE);
            if (!hasNest) return {body: ManagerCreeps.calcBodyPart({[MOVE]: 6, [ATTACK]: 5, [HEAL]: 1}), boostRes: {}};
            return isInvader ? meleeBody() : smallBody();
        }

        if (isInvader && pro.isUnboostedRangedPair(harRoom, hostiles)) {
            // E53S22 实测：2T5M3RA + 2T5M1RA1W1A，两只未强化 RA 怪。它们会把纯近战/
            // 大 squad 风筝死；RCL4 出兵房只有 1300 能量，2RA + 3HEAL + 5MOVE = 1300 满速。
            return {kind:"rangedKiter", body: ManagerCreeps.calcBodyPart({[HEAL]:3, [MOVE]:5, [RANGED_ATTACK]:2}), boostRes:{}};
        }
        if (isInvader && hostiles.filter((e: any) => e.owner.username === "Invader").length >= 2) {
            // 优先派「RA+HEAL=MOVE 的最小非强化 kiter」（sim/invader-kiter-matrix.mjs
            // 标定，E57S29 双强化 Invader 对应 3RA/10HEAL/13MOVE = 3,600）；
            // 老 2T/17RA/6H/25M 大 squad（5,320）只在拟合不出来时兜底。
            const invaderProfiles = hostiles.filter((e: any) => e.owner.username === "Invader")
                .map((e: any) => global.OuterInvaderPlan?.profile
                    ? global.OuterInvaderPlan.profile(e) : null)
                .filter(Boolean);
            const kite = invaderProfiles.length >= 2 && global.OuterInvaderPlan?.boostedKiter
                ? global.OuterInvaderPlan.boostedKiter(invaderProfiles) : null;
            if (kite) {
                kite.kind = "rangedKiter";
                return kite;
            }
            return squadBody();
        }
        const sumDamage = hostiles.map((e: any) => e.possibleDamage(false, 2)).sum();      // 距离 2 时的全部伤害
        const sumHeal = hostiles.map((e: any) => e.possibleHealDamage(1, false)).sum();    // 对面全部奶量
        // 这里原来调 e.possibleToughBeHitsDamage()，该方法全代码库不存在（看得见敌人
        // 就抛 TypeError），改用 WarDamageCal.possibleBreakDamage。
        const maxTough = hostiles.map((e: any) => WarDamageCal.possibleBreakDamage(e, sumHeal)).maxBy((e: any) => e) || 0;
        let attackCnt = Math.max(1, Math.ceil(maxTough / 30) + Math.ceil(sumDamage * 0.3 / 30));
        let healCnt = Math.max(1, Math.ceil(sumDamage * 0.3 / 12));
        // 50 部件只能带 25 个非 MOVE；压缩作战部件比例而不是减 MOVE。
        if (attackCnt + healCnt > 25) {
            healCnt = Math.max(1, Math.min(24, Math.floor(25 * healCnt / (attackCnt + healCnt))));
            attackCnt = 25 - healCnt;
        }
        const moveCnt = attackCnt + healCnt;
        const boostRes = {};
        // 同上：MOVE 放最前当肉盾，ATTACK/HEAL 放后面保住输出与续航。
        const body = ManagerCreeps.calcBodyPart([[MOVE, moveCnt], [ATTACK, attackCnt], [HEAL, healCnt]]);
        // 上面按「当前看得见的那几只、且按 dis=2 只算远程」估，贴身时（keeper 满配 50
        // 部件约 400/发）会奶量不足被反杀（实测算出仅 16A+5H）。入侵房一律不低于
        // 手工调好的 22 ATTACK 大体型。
        if (isInvader) {
            const big = meleeBody().body;
            if (body.length < big.length) return { body: big, boostRes: {} };
        }
        return {body, boostRes};
    },
    /**
     * 把防守体型压到当前 spawn 房的能量上限内：MOVE 不足 2 倍部件（跑不动）、
     * 超过 50 部件直接判无效；先试 OuterInvaderPlan.fitMelee，再按 kiter/近战模板缩编。
     */
    fitOuterDefenseBody(cfg: any, capacity: any, meleeTargets: any) {
        const body = cfg?.body;
        if (!body?.length || body.length > 50 || body.filter((type: any) => type === MOVE).length * 2 < body.length) return null;
        if (!Number.isFinite(capacity)) return cfg;
        const cost = (parts: any) => parts.reduce((total: any, type: any) => total + ((BODYPART_COST as any)[type] ?? Infinity), 0);
        if (cost(body) <= capacity) return cfg;
        if (meleeTargets && !body.includes(RANGED_ATTACK) && !Object.keys(cfg.boostRes || {}).length) {
            const fit = global.OuterInvaderPlan?.fitMelee?.(body, capacity, meleeTargets());
            if (fit) return {...cfg, ...fit};
        }
        if (cfg.kind === "rangedKiter") {
            let ra = 2; let heal = 3;
            const price = () => ra * (BODYPART_COST[RANGED_ATTACK] + BODYPART_COST[MOVE])
                + heal * (BODYPART_COST[HEAL] + BODYPART_COST[MOVE]);
            if (price() > capacity) ra = 1;
            while (price() > capacity && heal > 1) heal--;
            return price() <= capacity ? {kind:cfg.kind,
                body:ManagerCreeps.calcBodyPart([[HEAL,heal],[MOVE,ra+heal],[RANGED_ATTACK,ra]]),boostRes:{}} : null;
        }
        const attack = Math.min(24, Math.floor((capacity - BODYPART_COST[HEAL] - BODYPART_COST[MOVE])
            / (BODYPART_COST[ATTACK] + BODYPART_COST[MOVE])));
        return attack >= 1 ? {body:ManagerCreeps.calcBodyPart([[MOVE,attack+1],[ATTACK,attack],[HEAL,1]]),boostRes:{}} : null;
    },
    /** 主房 keeper 任务：出房视野任务 + harvestEnergyKeeper，登记站点并标记到岗pending。 */
    generatorHarTask(data: any) {
        return [
            UtilsTask.taskOutView(data.id, data.roomName, data.x, data.y, "harvestEnergyKeeper", "registerStationSources", {keeperArrivalPending:true})
        ];
    },
    /** 外矿 keeper 任务：同上，但用 harvestEnergyOuterKeeper（外矿路径/撤离逻辑不同）。 */
    generatorOuterHarTask(data: any) {
        return [
            UtilsTask.taskOutView(data.id, data.roomName, data.x, data.y, "harvestEnergyOuterKeeper", "registerStationSources", {keeperArrivalPending:true})
        ];
    },
    /**
     * 外矿矿物任务：regFun 必须留空 —— 原来传 "registerStationSources" 会把矿物 id
     * 当成 source 写进 stationSources，被 trySpawnOuterHarKeeper 当成矿点派能量爬。
     * 矿物爬补员由 trySpawnOuterMineralKeeper 按 role + 任务房间判断，不需要登记表。
     */
    generatorOuterMineTask(data: any) {
        return [
            UtilsTask.taskOutView(data.id, data.roomName, data.x, data.y, "harvestMineralOuterKeeper", undefined)
        ];
    },
    /** 外矿搬运任务：harvestEnergyOuterCarry，交回房间时登记到 registerStationSourcesCarryOutRoom。 */
    generatorOuterHarCarryTask(data: any) {
        return [
            UtilsTask.taskOutView(data.id, data.roomName, data.x, data.y, "harvestEnergyOuterCarry", "registerStationSourcesCarryOutRoom")
        ];
    },
    /**
     * 把一只 carrier 的站点登记从 fromData 迁到 toData，并保证目标列表里 id 唯一：
     * 动态改派与空任务恢复都走这里，老改派留下的重复副本不能继续虚高旧矿点的补员数。
     */
    migrateOuterCarrierRegistration(fromData: any, toData: any, creepId: any) {
        if (!toData || creepId === undefined || creepId === null) return;
        if (fromData && fromData !== toData && Array.isArray(fromData.carryCreeps)) {
            const oldList = fromData.carryCreeps;
            const nextList = oldList.filter((id: any) => id !== creepId);
            if (nextList.length !== oldList.length) fromData.carryCreeps = nextList;
        }

        const targetList = toData.carryCreeps || [];
        let found = false;
        let changed = !toData.carryCreeps;
        const uniqueList = [];
        for (const id of targetList) {
            if (id === creepId) {
                if (found) { changed = true; continue; }
                found = true;
            }
            uniqueList.push(id);
        }
        if (!found) {
            uniqueList.push(creepId);
            changed = true;
        }
        if (changed) toData.carryCreeps = uniqueList;
    },
    /** 蓝图位置归一化：structMap 值可能是编码字符串，也可能是 [[x,y]] 数组。 */
    structMapPositions(value: any) {
        if (typeof value == 'string') return Utils.decodePosArray(value);
        if (Array.isArray(value)) return value;
        return [];
    },
    /** 路径坐标编码：0-49 → 单字符（与房间索引共用 62 字符字母表）。 */
    rc(n: any) { return "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"[n]; },
    /** 路径坐标解码：单字符 → 0-49。 */
    dc(c: any) { return "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz".indexOf(c); },
    /**
     * 外矿路径紧凑序列化：先存房间名表（逗号分隔 + ";"），每路点再存 3 字符
     * （房间索引 + x + y）。不用 Room.serializePath，因为它对 PathFinder 路径的
     * 房间跨界步编码不稳定。
     */
    serializeOuterRoadPath(path: any) {
        const rooms: any[] = [];
        const roomIndex: any = {};
        path.forEach((p: any) => {
            if (roomIndex[p.roomName] === undefined) {
                roomIndex[p.roomName] = rooms.length;
                rooms.push(p.roomName);
            }
        });
        let code = rooms.join(",") + ";";
        path.forEach((p: any) => {
            code += pro.rc(roomIndex[p.roomName]) + pro.rc(p.x) + pro.rc(p.y);
        });
        return code;
    },
    /**
     * 爬能不能站上这一格 —— **全代码库只允许这一份判定**：只有己方/公开 rampart、
     * container、road 可站，其余建筑（含 link）都会挡路。寻路代价矩阵、路线复检、
     * outerRoadComplete、铺工地四处共用，任一处不一致就会出现「寻路能走、实际卡死」。
     */
    outerRoadStructureWalkable(s: any) {
        return s.structureType === STRUCTURE_ROAD
            || s.structureType === STRUCTURE_CONTAINER
            || (s.structureType === STRUCTURE_RAMPART && (s.my || s.isPublic));
    },
    /** 这条路能在本单位/公开 rampart 下铺或修；容器与其它已建建筑仍不可共享格。 */
    outerRoadCanShareTile(structures: any) {
        return structures.every((s: any) => s.structureType === STRUCTURE_ROAD
            || s.structureType === STRUCTURE_RAMPART && (s.my || s.isPublic));
    },
    /**
     * 该格可站人：把可走建筑滤掉，只要还剩不可走建筑就否决。一格最多一个不可走建筑
     * （rampart 可叠），所以不用数个数。原来写「有一个可走就算可走」，同格 rampart
     * 会掩盖 nuker —— 实测 (22,30) 寻路直接穿过 nuker。
     */
    outerRoadTileWalkable(structures: any) {
        return !structures.some((s: any) => !pro.outerRoadStructureWalkable(s));
    },
    /**
     * 容器工作格（容器、容器工地、或 stationSources.containerPos 预留位）：不需要路，
     * 也不修这一格的旧路（用户 2026-11-29）。取货/交接站在容器格上完成，不是通道格；
     * 否则修路爬每趟都修回去，且旧路 <50% 会让 outerRoadComplete 永远判未完成。
     */
    outerRoadContainerTile(room: any, x: any, y: any) {
        if (!room || !room.lookForAt) return false;
        if (room.lookForAt(LOOK_STRUCTURES, x, y).some((s: any) => s.structureType === STRUCTURE_CONTAINER)) return true;
        if (typeof LOOK_CONSTRUCTION_SITES != "undefined"
            && room.lookForAt(LOOK_CONSTRUCTION_SITES, x, y).some((s: any) => s.structureType === STRUCTURE_CONTAINER)) return true;
        return pro.outerRoadReservedContainerTileSet(room).has(x + ":" + y);
    },
    /**
     * 路书为 source 预留的 container 格（离 source 1 格，road 只到外侧 2 格处；
     * 用户 2026-11-30 E48S29）。容器与工地都没立时只能靠 stationSources.containerPos
     * 记住这一格；按房间对象缓存，一 tick 只算一次。
     */
    outerRoadReservedContainerTileSet(room: any) {
        if (!room) return new Set();
        const cached = room._outerRoadReservedContainerTiles;
        if (cached && cached.tick === Game.time) return cached.tiles;
        const tiles = new Set();
        const sm = Memory.rooms?.[room.name]?.[pro.stationName];
        if (sm) {
            for (const id in sm) {
                const d = sm[id];
                if (d && d.containerPos && d.roomName === room.name)
                    tiles.add(d.containerPos.x + ":" + d.containerPos.y);
            }
        }
        room._outerRoadReservedContainerTiles = {tick:Game.time, tiles};
        return tiles;
    },
    /**
     * 把路书靠近 source 的相邻格裁掉：road 终点必须离 source ≥2 格，source 与 road
     * 终点之间那一格留给 container（不铺路）。返回 {path, containerPos}，
     * containerPos 仅在确实裁出合法形状时给出。
     */
    trimOuterRoadSourceApproach(path: any, data: any) {
        if (!path || path.length < 2 || !data || data.x === undefined || data.y === undefined)
            return {path, containerPos:undefined};
        // 只在容器尚未落地前预留源旁第一格；以真实容器为起点的路线要保留第一步。
        if (data.container) return {path, containerPos:undefined};
        let i = 0;
        while (i < path.length && path[i].roomName === data.roomName
            && Math.max(Math.abs(path[i].x - data.x), Math.abs(path[i].y - data.y)) <= 1) i++;
        if (!i) return {path, containerPos:undefined};
        const first = path[0];
        if (Math.max(Math.abs(first.x - data.x), Math.abs(first.y - data.y)) !== 1)
            return {path, containerPos:undefined}; // 首点就是 source 本身，不处理
        const next = path[i];
        if (!next || next.roomName !== data.roomName
            || Math.max(Math.abs(next.x - data.x), Math.abs(next.y - data.y)) < 2
            || Math.max(Math.abs(next.x - first.x), Math.abs(next.y - first.y)) > 1)
            return {path, containerPos:undefined};
        return {path:path.slice(i), containerPos:{x:first.x, y:first.y}};
    },
    /**
     * 外矿 source 容器选址：优先 source 邻格中**已有道路**的那格（容器与 road/rampart
     * 同格合法，容器、keeper 工位、运输路三合一，不会出现 E33S29 那种路在 35,21、
     * 容器在 35,23 的错位）；没有道路时按「朝主房方向 + 邻格开阔度」挑，保证确定性。
     */
    preferredOuterSourceContainerPosition(room: any, source: any): any {
        if (!room || !source || !source.pos) return;
        if (!Game.map || typeof Game.map.getRoomTerrain != "function") return;
        const terrain = Game.map.getRoomTerrain(room.name);
        const parse = (name: any) => {
            const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name || "");
            return m ? {x:(m[1] === "W" ? -1 : 1) * +m[2], y:(m[3] === "S" ? -1 : 1) * +m[4]} : null;
        };
        const homeName = pro.outerHomeRoom(room.name);
        const a = parse(room.name); const b = homeName && parse(homeName);
        const homeVec = a && b ? {x:b.x - a.x, y:b.y - a.y} : null;
        // 不能把容器放在兄弟矿点缓存路线的路点上：否则该格不铺路，路线首点/中段会
        // 压着容器留下断口（E49S28 (13,23) container 被 (14,24) 挡住）。
        const routeTiles = new Set<string>();
        const stations = room.memory && room.memory[pro.stationName];
        if (stations) {
            for (const sid in stations) {
                if (sid === source.id) continue;
                const other = stations[sid];
                if (!other || !other.roadPathStr) continue;
                const otherPath = pro.getOuterRoadPath(other);
                if (!otherPath) continue;
                for (const q of otherPath) {
                    if (q.roomName === room.name) routeTiles.add(q.x + ":" + q.y);
                }
            }
        }
        const candidates: any[] = [];
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = source.pos.x + dx; const y = source.pos.y + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                if (terrain.get(x, y) & TERRAIN_MASK_WALL) continue;
                const structures = room.lookForAt(LOOK_STRUCTURES, x, y) || [];
                if (structures.some((st: any) => st.structureType !== STRUCTURE_ROAD
                    && st.structureType !== (typeof STRUCTURE_RAMPART != "undefined" ? STRUCTURE_RAMPART : "rampart"))) continue;
                const sites = (typeof LOOK_CONSTRUCTION_SITES != "undefined" && room.lookForAt)
                    ? room.lookForAt(LOOK_CONSTRUCTION_SITES, x, y) || [] : [];
                if (sites.length) continue;                 // 已有工地（含 road）先不抢格
                if (routeTiles.has(x + ":" + y)) continue;  // 不占兄弟矿点的缓存路点
                const hasRoad = structures.some((st: any) => st.structureType === STRUCTURE_ROAD);
                let roadNear = 0; let roadTwo = 0;
                for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) {
                    if ((!ox && !oy) || terrain.get(x + ox, y + oy) & TERRAIN_MASK_WALL) continue;
                    const at = room.lookForAt(LOOK_STRUCTURES, x + ox, y + oy) || [];
                    let road = at.some((st: any) => st.structureType === STRUCTURE_ROAD);
                    if (!road && typeof LOOK_CONSTRUCTION_SITES != "undefined") {
                        const nearSites = room.lookForAt(LOOK_CONSTRUCTION_SITES, x + ox, y + oy) || [];
                        road = nearSites.some((st: any) => st.structureType === STRUCTURE_ROAD);
                    }
                    if (!road) continue;
                    roadNear++;
                    // 容器应该是 source 与路端点之间的那一格：路端点距 source 2 格
                    // （中间隔着容器），优先这种 roadTwo，而不是贴着 source 的路。
                    if (Math.max(Math.abs(x + ox - source.pos.x), Math.abs(y + oy - source.pos.y)) >= 2) roadTwo++;
                }
                let open = 0;
                for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) {
                    if ((!ox && !oy) || terrain.get(x + ox, y + oy) & TERRAIN_MASK_WALL) continue;
                    open++;
                }
                const toward = homeVec ? homeVec.x * dx + homeVec.y * dy : 0;
                candidates.push({x, y, selfRoad:hasRoad ? 1 : 0, roadTwo:-roadTwo,
                    roadNear:-roadNear, toward:-toward, open:-open});
            }
        }
        if (!candidates.length) return;
        candidates.sort((l: any, r: any) => l.selfRoad - r.selfRoad || l.roadTwo - r.roadTwo
            || l.roadNear - r.roadNear || l.toward - r.toward || l.open - r.open
            || l.x - r.x || l.y - r.y);
        return {x:candidates[0].x, y:candidates[0].y, roomName:room.name};
    },
    outerSourceContainerSite(room: any, source: any) {
        if (!source) return;
        const sites = (typeof FIND_MY_CONSTRUCTION_SITES != "undefined" && typeof room.find == "function")
            ? room.find(FIND_MY_CONSTRUCTION_SITES) || []
            : room.constructionSite || [];
        return sites.find((site: any) => site.structureType === STRUCTURE_CONTAINER && site.pos.isNearTo(source.pos));
    },
    /** 外矿 source 容器不存在时：把 keeper 定到优选格并在那里立容器工地（预留位优先）。 */
    ensureOuterKeeperContainerSite(creep: any, source: any) {
        if (!creep || !source || !creep.room) return;
        const room = creep.room;
        const existing = pro.outerSourceContainerSite(room, source);
        if (existing) {
            if (!creep.pos.isEqualTo(existing.pos)) creep.moveTo(existing, {range:0});
            return existing;
        }
        let pos = pro.preferredOuterSourceContainerPosition(room, source);
        // 路书已经把 source 邻格定为 container 位（road 终点退到 2 格外），优先用它。
        const station = room.memory && room.memory[pro.stationName] && room.memory[pro.stationName][source.id];
        const reserved = station && station.containerPos;
        if (reserved && Math.max(Math.abs(reserved.x - source.pos.x), Math.abs(reserved.y - source.pos.y)) === 1)
            pos = {x:reserved.x, y:reserved.y, roomName:room.name};
        if (!pos) {
            if (creep.ticksToLive % 7 === 0 && typeof creep.pos.createConstructionSite == "function") {
                creep.pos.createConstructionSite(STRUCTURE_CONTAINER);
            }
            return;
        }
        // Both planned and inferred positions are plain coordinates.
        if (!creep.pos.isEqualTo(pos.x, pos.y)) {
            creep.moveTo(pos.x, pos.y, {range:0});
            return;
        }
        if (creep.ticksToLive % 7 === 0 && typeof room.createConstructionSite == "function") {
            // 路书预留格上可能还压着旧的 road 工地（一格只能有一个工地）；
            // 先拆掉它，container 才能落地（用户 2026-11-30 E48S29）。
            const sites = (typeof LOOK_CONSTRUCTION_SITES != "undefined" && room.lookForAt)
                ? (room.lookForAt(LOOK_CONSTRUCTION_SITES, pos.x, pos.y) || []) : [];
            sites.filter((s: any) => s.structureType === STRUCTURE_ROAD).forEach((s: any) => s.remove());
            room.createConstructionSite(pos.x, pos.y, STRUCTURE_CONTAINER);
        }
    },
    /** source 与升级容器的工作格（每可见房间每 tick 只算一次），寻路时按 40 罚。 */
    outerRoadSourceContainerTileSet(room: any) {
        if (!room) return new Set();
        const cached = room._outerRoadSourceContainerTileCache;
        if (cached && cached.tick === Game.time) return cached.tiles;
        const sources = room.find ? (room.find(FIND_SOURCES) || []) : (room.source || []);
        const controller = room.controller?.my || room.my ? room.controller : undefined;
        if (!sources.length && !controller) {
            const empty = new Set();
            room._outerRoadSourceContainerTileCache = {tick: Game.time, tiles: empty};
            return empty;
        }
        const structures = room.getStructures ? room.getStructures()
            : (room.find ? (room.find(FIND_STRUCTURES) || []) : []);
        const sites = room.constructionSite || (room.find && typeof FIND_CONSTRUCTION_SITES != "undefined"
            ? (room.find(FIND_CONSTRUCTION_SITES) || []) : []);
        const containerTiles = new Set();
        const structuresByTile: any = {};
        structures.forEach((s: any) => {
            const key = s.pos.x + ":" + s.pos.y;
            (structuresByTile[key] || (structuresByTile[key] = [])).push(s);
            if (s.structureType === STRUCTURE_CONTAINER) containerTiles.add(key);
        });
        sites.forEach((s: any) => {
            if (s.structureType === STRUCTURE_CONTAINER) containerTiles.add(s.pos.x + ":" + s.pos.y);
        });
        const planned = room.memory && room.memory.structMap && room.memory.structMap[STRUCTURE_CONTAINER];
        pro.structMapPositions(planned).forEach((p: any) => {
            containerTiles.add((p.x !== undefined ? p.x : p[0]) + ":" + (p.y !== undefined ? p.y : p[1]));
        });
        // 路书预留的 container 格（road 终点在 2 格外）：还没立工地也要当工作格保护。
        const sm = room.memory && room.memory[pro.stationName];
        if (sm) {
            for (const id in sm) {
                const d = sm[id];
                if (d && d.containerPos && d.roomName === room.name)
                    containerTiles.add(d.containerPos.x + ":" + d.containerPos.y);
            }
        }
        const tiles = new Set();
        const addTile = (x: any, y: any) => {
            const key = x + ":" + y;
            if (!containerTiles.has(key)) return;
            const at = structuresByTile[key] || [];
            if (!at.some((s: any) => !pro.outerRoadStructureWalkable(s))) tiles.add(key);
        };
        sources.concat(controller ? [controller] : []).forEach((src: any) => {
            const pos = src.pos || src;
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    const x = pos.x + dx; const y = pos.y + dy;
                    if (x < 0 || x > 49 || y < 0 || y > 49) continue;
                    if (dx || dy) addTile(x, y);
                }
            }
        });
        const upgradeId = controller && room.memory?.stationUpgrade?.container;
        const upgrade = upgradeId && Game.getObjectById(upgradeId);
        if (upgrade?.structureType === STRUCTURE_CONTAINER && upgrade.pos?.roomName === room.name) {
            addTile(upgrade.pos.x, upgrade.pos.y);
        }
        room._outerRoadSourceContainerTileCache = {tick: Game.time, tiles};
        return tiles;
    },
};
