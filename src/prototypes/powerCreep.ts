/**
 * PowerCreep 扩展（原 modules/prototype_powerCreep.js）。
 *
 * 依赖 prototype_creep.ts：启动时把 Creep.prototype 上的通用方法（addTask /
 * popTask / execLastTask / mainRoom / lastTaskObj / goTo 等）复制到 PowerCreep，
 * 再补上 PC 专属的技能判定（needOpXxx）与执行（OpXxx）。
 *
 * 每个 need* 判断“现在该不该放这个技能”，返回目标对象（或 false）；
 * Op* 负责移动、放技能、按结果弹栈。PC 的能力冷却与 ops 成本差异极大，
 * 下面保留的阈值与线上踩坑说明清理时不要删。
 */

// 把 creep 的方法全部挂到 powerCreep 上（代理对象拷贝会抛异常，忽略即可）。
_.keys(Creep.prototype).forEach((key: string) => {
    try {
        if (!(PowerCreep.prototype as any)[key]) (PowerCreep.prototype as any)[key] = (Creep.prototype as any)[key];
    } catch (e) {
        // 代理模式的属性会抛异常，跳过
    }
});

/** 使用 powerSpawn 孵化一只 PC 并写入 memory（role/roomName/tasks）。 */
PowerCreep.prototype.spawnPowerCreep = function (this: PowerCreep, powerSpawn: StructurePowerSpawn, role: string, roomName: string): number {
    // 核弹撤离窗口内不孵 PC：落地会把它一起抹掉（v0.78.580）。
    if ((global as any).StationDefense?.nukeEvacActive?.((powerSpawn as any)?.room)) return ERR_BUSY as any;
    this.memory = { role, roomName, tasks: [] } as any;
    return this.spawn(powerSpawn);
};

/** 寿命低于 1000 就需要回主房 renew。 */
PowerCreep.prototype.needRenewInRoom = function (this: PowerCreep): boolean {
    return (this.ticksToLive as number) < 1000;
};

/** 挂一个回主房 renew 的任务。 */
PowerCreep.prototype.addRenewMainRoomTask = function (this: any): void {
    this.addTask([UtilsTask.taskData("renewMainRoom")]);
};

/** renewMainRoom：走到 powerSpawn 续命，成功后弹出任务。 */
PowerCreep.prototype.renewMainRoom = function (this: any): void {
    const room = this.mainRoom();
    if (room && room.my && room.powerSpawn) {
        if (!this.pos.isNearTo(room.powerSpawn)) {
            this.moveTo(room.powerSpawn, { reusePath: 25 });
        } else if (OK === this.renew(room.powerSpawn)) {
            this.popTask().execLastTask();
        }
    }
};

// 随身 ops「够用就行」（用户 2026-12-18：P0 为何不产 ops / 一直拿满 / 多余的存起来）。
// 原来上限 1900 恰好等于高等 PC 的 store 容量（P0 容量 1900）：manager_creeps 的
// GENERATE_OPS 只看 freeCap 把 PC 灌到容量满 → freeCap=0 停发；needSaveOps 又写成
// `> 1900`（永远不可能成立）→ 满格后既不产 ops 也不上缴，成为死锁。
// 现在：上限 400（最大单次施法 OP_POWER 200 的 2 倍，也满足 needOpPowerSpawn 的
// store>=400 门槛）；到 400 停止生成，并把超出 200 的部分存回 storage，然后继续产。
global.OPS_MAX_CARRY_CNT = 400;
global.OPS_MIN_CARRY_CNT = 200;

/** REGEN_SOURCE 的提前量：冷却小于这个值就开始找 source。 */
const OP_SOURCE_WAIT_TIME = 50;

/**
 * 连续多少个 tick **原地不动**（位置完全没变）才认定这个 source 够不到、
 * 先把它记成「暂时不可达」、让 PC 去照顾**另一个** source
 * （用户 10-10：两个 source 都要，否则能量少很多）。
 *
 * ⚠️ 判据必须是「**没移动**」，不能是「累计失败次数」：PC 从 powerSpawn 走到
 * source 要几十格，路上每一 tick 都「不在射程内」但一直在动。10-10 第一版写的
 * 就是无条件计数，结果走到第 3 tick 就被判够不到、把 source 冷藏 200 tick ——
 * 12 只 PC 的 2 个 source 全被标记，**26/26 source 一个 REGEN 都没有**。
 * 2026-12-26 重建后 3 tick 阈值又误伤：新 PC 在 spawn 口被挤住 3 tick 就把两源
 * 都标记不可达（P0/E58S26 双源 0 覆盖）；提高到 15 tick 容忍临时堵路。
 */
const OP_SOURCE_STUCK_ATTEMPTS = 15;
/** 记成不可达的时长（tick），到点自动重试，不会永久放弃。 */
const OP_SOURCE_UNREACHABLE_TTL = 200;

/** 选出值得放 REGEN_SOURCE 的 source（跳过暂时不可达的）。 */
PowerCreep.prototype.needOpSource = function (this: any): Source | false {
    const pcPower = this.powers[PWR_REGEN_SOURCE];
    if (pcPower && pcPower.cooldown < OP_SOURCE_WAIT_TIME) {
        const source: Source[] = this.mainRoom().source;
        // 暂时够不到的先跳过（见 OP_SOURCE_STUCK_ATTEMPTS 的说明）——
        // 不跳的话它会一直返回同一个够不到的 source，另一个永远轮不到。
        const unreach = this.memory.opSourceUnreachable || {};
        for (const s of source) {
            const pathTime = StationSources.sourcePathTime(this.mainRoom(), s);
            if (s.effects && s.effects.length && s.effects.head().ticksRemaining >= pathTime + 5) continue;
            if (unreach[s.id] && unreach[s.id] > Game.time) continue;
            return s;
        }
    }
    return false;
};

/**
 * 「容量悬崖」线：storage 用到这条线以上时，OP_STORAGE 一旦断档就再也回不来。
 *
 * OP_STORAGE 的效果只是**临时**扩容（4 级 5M / 5 级 8M），效果一过期容量立刻掉回
 * 基础 1M，而仓里已有的资源**不会消失** ⇒ `store.getFreeCapacity()` 变成**负数**，
 * 整仓彻底失去入货能力（11-12 实测 W31N55：4,741,167 / 1,000,000 ⇒ 余量 -3,741,167）。
 *
 * 这个状态没有任何自动出口：容量不会自己恢复，只能等 PC 攒够 100 ops 重放效果，
 * 而 PC 的 ops 收入只有 ~0.11/tick（GENERATE_OPS 4 级 = 6 点 / 50 tick）。
 * 所以**这条线以上的房，那 100 ops 是硬预算**，见 needOpSpawn 的预留判据。
 */
const OPS_STORAGE_CLIFF_CNT = 950000;

/** storage 是否已经处在容量悬崖之上（效果断档即卡死）。 */
PowerCreep.prototype.storageOnCapacityCliff = function (this: any): boolean {
    if (!this.powers[PWR_OPERATE_STORAGE]) return false;
    const room = this.mainRoom();
    const storage = room && room.storage;
    return !!(storage && storage.store.getUsedCapacity() > OPS_STORAGE_CLIFF_CNT);
};

/** 是否该给 storage 放 OP_STORAGE（付不起就返回 false，不挂任务）。 */
PowerCreep.prototype.needOpStorage = function (this: any, storage: StructureStorage | undefined): StructureStorage | false {
    const pcPower = this.powers[PWR_OPERATE_STORAGE];
    if (!storage) return false;
    const effect = storage.effects && storage.effects.find((e: any) => (e.effect ?? e.power) === PWR_OPERATE_STORAGE);
    // **付不起就别挂任务**（2026-11-12 W31N55）：usePower 的 ops 成本是 100，
    // 而 OpStorage 对 ERR_NOT_ENOUGH_RESOURCES 是「弹栈交给别人」—— 不在这里拦，
    // 就会每 3 tick 挂一次、下一 tick 必然失败弹掉，PC 整个周期都耗在这条注定
    // 失败的重试上（实测 P7 ops=40 时 tasks 恒为空、效果已断档 1 天以上）。
    // 拦掉之后 PC 会继续用 GENERATE_OPS 自己慢慢攒，攒到 100 自然重新开闸。
    if ((this.store[RESOURCE_OPS] || 0) < POWER_INFO[PWR_OPERATE_STORAGE].ops) return false;
    const shouldOperate = pcPower && !pcPower.cooldown && pcPower.level >= 1 &&
        storage.store.getUsedCapacity() > OPS_STORAGE_CLIFF_CNT &&
        (!effect || effect.ticksRemaining < 100);
    return shouldOperate ? storage : false;
};

/** 给 storage 放 OP_STORAGE，放完即弹栈。 */
PowerCreep.prototype.OpStorage = function (this: any): void {
    const pcPower = this.powers[PWR_OPERATE_STORAGE];
    const storage = this.lastTaskObj();
    if (!pcPower || pcPower.cooldown > 0 || !storage) {
        this.popTask().execLastTask();
        return;
    }
    if (!this.pos.inRangeTo(storage, 3)) {
        this.moveTo(storage, { range: 3, reusePath: 25 });
        return;
    }
    const code = this.usePower(PWR_OPERATE_STORAGE, storage);
    if (code === OK || code === ERR_INVALID_ARGS || code === ERR_NOT_ENOUGH_RESOURCES) {
        this.popTask().execLastTask();
    }
};

/** 给 source 放 REGEN_SOURCE；原地卡住 3 tick 记为暂时不可达后弹栈。 */
PowerCreep.prototype.OpSource = function (this: any): void {
    const pcPower = this.powers[PWR_REGEN_SOURCE];
    const source = this.lastTaskObj();
    if (pcPower.cooldown > OP_SOURCE_WAIT_TIME || !source) {
        // 必须 return：否则下面会拿着已弹出/undefined 的 source 继续 moveTo+usePower
        this.memory.opSourceStuck = 0;
        this.popTask().execLastTask();
        return;
    }
    // 够不到 / 放不出技能时必须**最终弹栈**，否则任务永久挂着（isFree 恒 false，
    // PC 的其它能力全被堵死）。但计数**只能算「原地不动」**：
    //
    // ⚠️ 10-10 第一版是无条件计数，结果 PC 从 powerSpawn 往 source 走的路上
    // （几十格、每 tick 都在移动）连数 3 tick 就被判「够不到」，把 source 标记成
    // 不可达 —— 12 只 PC 的 2 个 source **全被标记**，26/26 source 一个 REGEN 都没有，
    // `needOpSource` 恒返回 false，整条链看起来「能力没在用」。
    // 现在按位置是否变化计数（与 outerStuck / outerRoadStuck 同一套写法）：
    // 还在赶路就清零，真的贴着墙不动 3 tick 才认。
    const stuck = (): boolean => {
        const key = this.pos.roomName + ":" + this.pos.x + ":" + this.pos.y;
        if (this.memory.opSourceLastPos === key) {
            this.memory.opSourceStuck = (this.memory.opSourceStuck || 0) + 1;
        } else {
            this.memory.opSourceLastPos = key;
            this.memory.opSourceStuck = 1;      // 本 tick 就是「待在原地」的第 1 次
        }
        if (this.memory.opSourceStuck < OP_SOURCE_STUCK_ATTEMPTS) return false;
        const u = this.memory.opSourceUnreachable || (this.memory.opSourceUnreachable = {});
        u[source.id] = Game.time + OP_SOURCE_UNREACHABLE_TTL;
        this.memory.opSourceStuck = 0;
        this.popTask().execLastTask();
        return true;
    };
    if (!this.pos.inRangeTo(source, 3)) {
        this.moveTo(source, { range: 3, reusePath: 25 });
        stuck();
        return;
    }
    if (pcPower.cooldown) return;
    const code = this.usePower(PWR_REGEN_SOURCE, source);
    if (code === OK) {
        this.memory.opSourceStuck = 0;
        delete this.memory.opSourceLastPos;
        if (this.memory.opSourceUnreachable) delete this.memory.opSourceUnreachable[source.id];
        StationSources.powerSource(this.room, source, pcPower.level); // 标记被用 power，使爬的体积变大
        const mainRoom = this.mainRoom();
        const obj = mainRoom.storage || mainRoom.terminal || mainRoom.powerSpawn;
        if (obj) this.popTask().addTask(UtilsTask.task(obj, "goToNearPop")).execLastTask();
        return;
    }
    // 在射程内、冷却也是 0，但技能还是放不出去（ops 不够 / 目标无效）——
    // 这是**另一类**失败，跟「够不到」无关。只弹栈让它去干别的，
    // **不要**打不可达标记：否则会因为一个与可达性无关的原因把这个 source 冷藏 200 tick。
    this.memory.opSourceStuck = 0;
    this.popTask().execLastTask();
};

/** 房间是否有 powerBank 任务旗标（持久化查询，避免每 tick find）。 */
PowerCreep.prototype.hasPBInRoom = function (this: PowerCreep, room: Room): boolean {
    if (!global.ManagerFlags || (global.isCpuFeatureEnabled && !isCpuFeatureEnabled("powerBank"))) return false;
    const flags = ManagerFlags.getFlagsByPrefix("powerBank") || [];
    return flags.some((f: Flag) => f.getRoomName(1) === room.name);
};

// Operate Spawn 只影响效果持续期间**新开始**孵化的 creep（engine 在 spawnCreep 时按
// effect[level-1] 折算 needTime），不会缩短已经在孵化中的 remainingTime。
const OP_SPAWN_LOAD_WINDOW = 200;       // 滚动孵化占用率统计窗口（tick）
const OP_SPAWN_MIN_AVG_BUSY = 0.55;     // 持续平均占用率低于此值视为 spawn 余量充足
const OP_SPAWN_MIN_SPAN = 20;           // 至少积累这么久样本才采信滚动均值
const OP_SPAWN_MIN_CAST_INTERVAL = 60;  // 新加开/首开时的最小间隔（主位续杯不受此限，保证不断档）
const OP_SPAWN_REFRESH_LEAD = 40;       // 主加速位效果剩余 <40 tick 时原地续杯，避免断档
const OP_SPAWN_EXTRA_MIN_BUSY = 0.85;   // 1 个主加速位不够（滚动占用仍 ≥85%）时才加开临时加速

interface SpawnLoadSample { t: number; ratio: number }
const spawnLoadSamples: Record<string, SpawnLoadSample[]> = {};
const lastOpSpawnCast: Record<string, number> = {};

function spawnLoadKey(room: any): string {
    return (Game.shard?.name || "") + ":" + (room?.name || "");
}

/** 记录本 tick 瞬时占用率并返回近窗口时间加权平均占用率与实际统计跨度。 */
function recordSpawnLoad(room: any, activeCount: number, busyCount: number): { avgBusy: number; span: number } {
    const key = spawnLoadKey(room);
    const ratio = activeCount ? busyCount / activeCount : 0;
    const now = Game.time;
    const list = spawnLoadSamples[key] || (spawnLoadSamples[key] = []);
    const last = list[list.length - 1];
    if (!last || last.t !== now) list.push({ t: now, ratio });
    else last.ratio = ratio;
    const cutoff = now - OP_SPAWN_LOAD_WINDOW;
    while (list.length > 2 && list[1].t < cutoff) list.shift();
    if (list.length > 400) list.splice(0, list.length - 400);
    const start = Math.max(list[0].t, cutoff);
    let weight = 0;
    let busySum = 0;
    for (let i = 0; i < list.length; i++) {
        const a = Math.max(list[i].t, start);
        // 每个样本最多代表其后 30 tick；未观测的大段空窗不计入分母，避免把旧快照平铺成整段负载。
        const b = Math.min(i + 1 < list.length ? Math.min(list[i + 1].t, now) : now, a + 30);
        if (b > a) {
            weight += b - a;
            busySum += list[i].ratio * (b - a);
        }
    }
    return { avgBusy: weight > 0 ? busySum / weight : ratio, span: weight };
}

/** spawn 上生效中的 OP_SPAWN 效果（无则 undefined）。 */
function opSpawnEffect(spawn: any): any {
    if (!spawn?.effects) return undefined;
    return spawn.effects.find((e: any) => (e.effect ?? e.power) === PWR_OPERATE_SPAWN
        && (e.ticksRemaining == null || e.ticksRemaining > 0));
}

/** spawn 是否已带有生效中的 OP_SPAWN 效果。 */
function spawnPowerActive(spawn: any): boolean {
    return !!opSpawnEffect(spawn);
}

/** 当前 ops 地板：基础 200，容量悬崖房再加上一次 OP_STORAGE 的 ops。 */
function spawnOpsFloor(pc: any): number {
    return 200 + (pc.storageOnCapacityCliff() ? POWER_INFO[PWR_OPERATE_STORAGE].ops : 0);
}

/** 出兵房是否有排队中的跨片驻军。 */
function garrisonQueue(room: any): boolean {
    return Object.values(Memory.crossShardGarrisons || {}).some((cfg: any) => {
        if (!cfg?.active || !cfg.dispatchEnabled || cfg.spawnRoom !== room.name
            || (cfg.originShard && cfg.originShard !== Game.shard.name) || !cfg.remote?.open) return false;
        const age = Date.now() - cfg.remote.observedAt;
        return age >= 0 && age <= 150000 && (cfg.dispatchError === "waiting spawn capacity"
            || (cfg.wave && Object.keys(cfg.roster || {}).length < (cfg.formation === "A1H1" ? 2 : 4)));
    });
}

function bestUnbuffedSpawn(room: any, activeSpawns: any[], urgent: boolean, nowBusy: number, excludeId?: string): any {
    const n = activeSpawns.length;
    const busyCount = activeSpawns.filter((s: any) => !!(s.spawning || room.spawnedMap?.[s.id])).length;
    let best: any;
    let bestKey: [number, number] | undefined;
    for (const s of activeSpawns) {
        if (s.id === excludeId || opSpawnEffect(s)) continue;
        let key: [number, number] | undefined;
        if (s.spawning) {
            key = [0, Math.max(0, s.spawning.remainingTime || 0)];
        } else if (urgent && (busyCount >= n - 1 || nowBusy >= 0.75)) {
            key = [1, room.spawnedMap?.[s.id] ? 1 : 0];
        }
        if (key && (!bestKey || key[0] < bestKey[0] || (key[0] === bestKey[0] && key[1] < bestKey[1]))) {
            best = s;
            bestKey = key;
        }
    }
    return best || false;
}

/**
 * 动态 OP_SPAWN（用户要求：spawn 时间够就只 OP 一个、保证不断档；不够再动态加）：
 * 1. 默认只锁一个主加速 spawn（memory.opSpawnId），剩余效果 <40 tick 时直接续同一个 spawn，不等归零、不换目标；
 *    主位续杯不受同房间 60 tick 间隔限制（PC 自身 OP_SPAWN 冷却 300 tick 早已转完），保证加速窗口无缝衔接。
 * 2. 余量充足（低占用滞回线）时主位不再续、任其自然到期省 ops；之后重新启动仍优先回原主位。
 * 3. 只有主位效果还很新（>150 tick）且整房 spawn 滚动占用仍 ≥85%（1 个加速不够）时，才逐个临时加开加速，
 *    上限 N-1（至少留 1 个普通位）；负载低于 85% 后不再续临时位，让其自然到期回落到 1 个主位。
 */
function nextSpawn(pc: any, room: any): any {
    const spawns = room?.spawn;
    if (!room?.my || !spawns?.length || room.controller?.isPowerEnabled === false) return false;
    const activeSpawns = spawns.filter((s: any) => s.my !== false && s.isActive?.() !== false);
    const n = activeSpawns.length;
    if (!n) return false;
    const busyCount = activeSpawns.filter((s: any) => !!(s.spawning || room.spawnedMap?.[s.id])).length;
    const nowBusy = busyCount / n;
    const { avgBusy, span } = recordSpawnLoad(room, n, busyCount);
    const urgent = garrisonQueue(room) || pc.hasPBInRoom(room);
    const longestRemaining = activeSpawns.reduce((m: number, s: any) =>
        Math.max(m, s.spawning?.remainingTime ?? 0), 0);
    const sustained = span >= OP_SPAWN_MIN_SPAN ? avgBusy >= OP_SPAWN_MIN_AVG_BUSY : nowBusy >= 0.75;

    pc.memory ||= {};
    // 只在真正返回施放目标时才写 opSpawnId：未施放的 tick 提前锁定会把首开目标锁死在旧快照上。
    const primary = activeSpawns.find((s: any) => s.id && s.id === pc.memory.opSpawnId)
        || bestUnbuffedSpawn(room, activeSpawns, urgent, nowBusy)
        || activeSpawns.find((s: any) => s.id) || activeSpawns[0];
    const primaryBuff = primary ? opSpawnEffect(primary) : undefined;
    const buffedCount = activeSpawns.filter(spawnPowerActive).length;

    // 1) 已有主位加速：按滞回线决定是否继续维持；维持则临到期 <40t 原地续杯，平时不另开新位（除非 1 个不够）。
    if (primaryBuff) {
        const keepPrimary = urgent || nowBusy >= 0.34 || avgBusy >= 0.4;
        if (!keepPrimary) return false;
        if (primary?.id) pc.memory.opSpawnId = primary.id;
        const rem = primaryBuff.ticksRemaining;
        if (rem == null || rem < OP_SPAWN_REFRESH_LEAD) return primary;
    } else {
        // 2) 当前主位未加速（首开或到期后重开）：要求负载确实吃紧才开，优先开回主位本身。
        const want = sustained || (urgent && nowBusy >= 0.67) || (nowBusy >= 1 && longestRemaining >= 120);
        if (!want) return false;
        if (Game.time - (lastOpSpawnCast[spawnLoadKey(room)] ?? -100000) < OP_SPAWN_MIN_CAST_INTERVAL) return false;
        const chosen = (primary && !opSpawnEffect(primary) && (primary.spawning || nowBusy >= 0.67))
            ? primary : bestUnbuffedSpawn(room, activeSpawns, urgent, nowBusy, undefined);
        if (chosen) {
            if (chosen.id) pc.memory.opSpawnId = chosen.id;
            return chosen;
        }
        return false;
    }

    // 3) 主位加速仍很新且整房仍持续高占用（1 个不够）：临时加开 1 个额外位（上限 N-1，负载回落自动退出）。
    const primaryFresh = primaryBuff.ticksRemaining == null || primaryBuff.ticksRemaining > 150;
    const overloaded = span >= 60 && avgBusy >= OP_SPAWN_EXTRA_MIN_BUSY && nowBusy >= 0.75;
    if (!primaryFresh || !overloaded) return false;
    const maxBuffedCap = n >= 2 ? n - 1 : 1;
    if (buffedCount >= maxBuffedCap) return false;
    if (Game.time - (lastOpSpawnCast[spawnLoadKey(room)] ?? -100000) < OP_SPAWN_MIN_CAST_INTERVAL) return false;
    return bestUnbuffedSpawn(room, activeSpawns, urgent, nowBusy, primary.id);
}

/** 是否该给 spawn 放 OP_SPAWN（默认只 OP 一个主位并保证不断档，不够再动态加，余量足不烧 ops）。 */
PowerCreep.prototype.needOpSpawn = function (this: any): StructureSpawn | false {
    const power = this.powers[PWR_OPERATE_SPAWN];
    // 冷却中也先调 nextSpawn 采样负载，否则 300t 冷却造成样本空洞、解锁瞬间 avgBusy 失真。
    const target = power ? nextSpawn(this, this.mainRoom()) : false;
    if (!power || power.cooldown > 0 || (this.store[RESOURCE_OPS] || 0) < spawnOpsFloor(this)) return false;
    return target;
};

/** 给 spawn 放 OP_SPAWN（含主位临到期续杯）；执行前复核仍是当前应放目标，成功记录时间，否则弹栈。 */
PowerCreep.prototype.OpSpawn = function (this: any): void {
    const power = this.powers[PWR_OPERATE_SPAWN];
    const spawn = this.lastTaskObj();
    const room = this.mainRoom();
    const target = room ? nextSpawn(this, room) : false;
    if (!power || power.cooldown > 0 || !spawn || !room
        || (this.store[RESOURCE_OPS] || 0) < spawnOpsFloor(this)
        || !target || target.id !== spawn.id) {
        this.popTask().execLastTask();
        return;
    }
    if (!this.pos.inRangeTo(spawn, 3)) {
        this.moveTo(spawn, { range: 3, reusePath: 25 });
        return;
    }
    const code = this.usePower(PWR_OPERATE_SPAWN, spawn);
    if (code === OK) lastOpSpawnCast[spawnLoadKey(room)] = Game.time;
    if (code !== ERR_NOT_IN_RANGE) this.popTask().execLastTask();
};

// OPF 的常规任务栈在 MIN_CPU 下休眠：这里只按既有的 3 tick 节奏处理本房救援队列，
// 绝不抢占仍在执行的任务。
(PowerCreep.prototype as any).serviceReliefSpawn = function (this: any, room: any): boolean {
    const power = this.powers[PWR_OPERATE_SPAWN];
    if (!power || power.cooldown > 25 || this.room !== room || this.memory.roomName !== room.name
        || this.needRenewInRoom() || global.StationDefense?.nukeEvacActive?.(room)) return false;
    const tasks = this.memory.tasks || [];
    if (tasks.length && (tasks.length !== 1 || tasks[0].taskName !== "goToNearPop")) return false;
    const target = nextSpawn(this, room);
    if (!target) return false;
    const ops = this.store[RESOURCE_OPS] || 0;
    const floor = spawnOpsFloor(this);
    const due = room.storage && this.needOpStorage(room.storage);
    if (due) return false;
    let action: string;
    let code: number;
    if (ops < floor) {
        const amount = Math.min(floor + POWER_INFO[PWR_OPERATE_SPAWN].ops - ops,
            this.store.getFreeCapacity(RESOURCE_OPS));
        const from = [room.storage, room.terminal].find((s: any) => s && s.store[RESOURCE_OPS] >= floor - ops);
        if (!from || amount < floor - ops) return false;
        if (tasks.length) this.popTask();
        action = "withdraw";
        code = this.withdraw(from, RESOURCE_OPS, Math.min(amount, from.store[RESOURCE_OPS]));
        if (code === ERR_NOT_IN_RANGE) this.moveTo(from, { range: 1, maxRooms: 1, reusePath: 5 });
    } else {
        if (power.cooldown > 0) return false;
        if (tasks.length) this.popTask();
        action = "operate";
        code = this.usePower(PWR_OPERATE_SPAWN, target);
        if (code === OK) lastOpSpawnCast[spawnLoadKey(room)] = Game.time;
        if (code === ERR_NOT_IN_RANGE) this.moveTo(target, { range: 3, maxRooms: 1, reusePath: 5 });
    }
    this.memory.spawnService = { tick: Game.time, action, spawn: target.name, level: power.level, code };
    return true;
};

/** 是否该给 tower 放 OP_TOWER（只在被攻击时花 10 ops/100t）。 */
PowerCreep.prototype.needOpTower = function (this: any): StructureTower | false {
    const pcPower = this.powers[PWR_OPERATE_TOWER];
    if (!pcPower || pcPower.cooldown > 0) return false;
    if ((this.store[RESOURCE_OPS] || 0) < 100) return false;
    const room = this.mainRoom();
    if (!room || !room.my || !room.tower || !room.tower.length) return false;
    const hostile = room.getHostileCreeps();
    if (!hostile.length && room.find(FIND_HOSTILE_POWER_CREEPS).length === 0) return false;
    const tower = room.tower.find((t: any) => (t.energy || 0) >= 10
        && (!t.effects || !t.effects.some((e: any) => e.power === PWR_OPERATE_TOWER)));
    return tower || false;
};

/** 给 tower 放 OP_TOWER。 */
PowerCreep.prototype.OpTower = function (this: any): void {
    const pcPower = this.powers[PWR_OPERATE_TOWER];
    const tower = this.lastTaskObj();
    if (!pcPower || pcPower.cooldown > 0 || !tower) {
        this.popTask().execLastTask();
        return;
    }
    if (!this.pos.inRangeTo(tower, 3)) {
        this.moveTo(tower, { range: 3, reusePath: 25 });
        return;
    }
    const code = this.usePower(PWR_OPERATE_TOWER, tower);
    if (code !== ERR_NOT_IN_RANGE) this.popTask().execLastTask();
};

/** PC 身上 ops 太多时是否该存回主房（主房 ops 不足或仓满）。 */
PowerCreep.prototype.needSaveOps = function (this: any): boolean | undefined {
    const mainRoom = this.mainRoom();
    if (mainRoom.storage && (mainRoom.storage.store[RESOURCE_OPS] < 100000 || mainRoom.storage.store.getFreeCapacity(RESOURCE_OPS) > 100000)) {
        return (this.store[RESOURCE_OPS] || 0) >= OPS_MAX_CARRY_CNT;
    }
    return undefined;
};

/** 把多余的 ops 存回主房（预留 OPS_MIN_CARRY_CNT）。 */
PowerCreep.prototype.saveRoomOps = function (this: any): void {
    const cnt = (this.store[RESOURCE_OPS] || 0) - OPS_MIN_CARRY_CNT;
    if (cnt <= 0) return;
    const mainRoom = this.mainRoom();
    const saveObj = mainRoom.storage || mainRoom.mineral;
    if (saveObj) {
        this.addTask([
            UtilsTask.task(saveObj, "fillRes", undefined, {
                resType: RESOURCE_OPS,
                resCount: cnt,
            }),
        ]);
    }
};

/**
 * 是否该用 PWR_GENERATE_OPS 产 ops。
 *
 * 这是每只 PC 0 级自带、无消耗、只吃冷却的产 ops 能力。整个代码库此前
 * 从未调用过它 —— ops 归零的 PC 全是「所在房 ops < 200、needGetOps 不成立」
 * 才饿死的，而这条本可以一直白产（2026-11-03）。
 */
PowerCreep.prototype.needGenerateOps = function (this: any): boolean {
    const pw = this.powers[PWR_GENERATE_OPS];
    if (!pw || pw.cooldown > 0) return false;
    return (this.store[RESOURCE_OPS] || 0) < OPS_MAX_CARRY_CNT;
};

/** 瞬时动作：成功即入冷却，失败（ERR_TIRED 等）静默轮空即可，不占任务栈。 */
PowerCreep.prototype.generateOps = function (this: any): number {
    return this.usePower(PWR_GENERATE_OPS);
};

/** 是否该从主房取 ops。 */
PowerCreep.prototype.needGetOps = function (this: any): boolean {
    return this.store[RESOURCE_OPS] < OPS_MIN_CARRY_CNT && StationCarry.roomMassStoreCnt(this.mainRoom(), RESOURCE_OPS) >= 200;
};

/** 从主房补 ops 到 OPS_MIN_CARRY_CNT。 */
PowerCreep.prototype.getRoomOps = function (this: any): void {
    const cnt = OPS_MIN_CARRY_CNT - (this.store[RESOURCE_OPS] || 0);
    if (cnt <= 0) return;
    const mainRoom = this.mainRoom();
    const saveObj = mainRoom.storage || mainRoom.mineral;
    if (saveObj) {
        this.addTask(StationCarry.generatorMassStoreCarry(mainRoom, RESOURCE_OPS, cnt));
    }
};

/** 走到 controller 并开启房间 power。 */
PowerCreep.prototype.roomPowerEnable = function (this: any): void {
    const controller = this.lastTaskObj();
    if (!this.pos.isNearTo(controller)) {
        this.goTo(controller);
    } else {
        this.enableRoom(controller);
        this.popTask().execLastTask();
    }
};

/** 是否该对 powerSpawn 放 OP_POWER（要有足够能量烧完一个完整周期）。 */
PowerCreep.prototype.needOpPowerSpawn = function (this: any): any {
    const room = this.mainRoom();
    if (!room || !room.my || !room.storage) return false;
    // **不要用账号级 isEnergyAbundant() 当闸门**（用户 2026-10-21）。
    // 下面几行是**本房级**判据（能量/power/ops），足够保护能量。
    // 一个 OPERATE_POWER 周期能烧掉多少 energy，就要求仓里先有那么多。
    // 一次 processPower = (1 + 等级) 个 power，每 power 50 energy，效果约 1000 tick：
    //   4 级 ⇒ 5 个/tick × 1000 tick × 50 = 250,000 energy
    // 不够就不开效果（否则烧到一半效果过期，等于白花 ops）。
    const pcLevel = (this.powers[PWR_OPERATE_POWER] || {}).level || 0;
    const batchEnergy = Number((Memory.marketSettings || {}).powerBatchEnergy) > 0
        ? Number(Memory.marketSettings.powerBatchEnergy)
        : 50 * (1 + pcLevel) * 1000;
    const opCost = (typeof POWER_INFO !== "undefined" && POWER_INFO[PWR_OPERATE_POWER]?.ops) || 200;
    if (this.store[RESOURCE_OPS] < opCost || (room.storage.store[RESOURCE_POWER] || 0) < 3000
        || room.storage.store[RESOURCE_ENERGY] < batchEnergy) return false;
    if (StationCarry.roomMassStoreCnt(room, RESOURCE_OPS) < 600) return false;
    const pcPower = this.powers[PWR_OPERATE_POWER];
    // CPU bucket 闸只在 shard3（省 CPU 集中烧）生效：主烧房 >3000、其余 >6000；其他 shard 不看 bucket。
    const isShard3MainBurn = Game.shard?.name === "shard3"
        && !!(global.StationCarry && global.StationCarry.isShard3MainBurnRoom?.(room));
    const bucketOk = Game.shard?.name !== "shard3"
        || !!(Game.cpu && Game.cpu.bucket > (isShard3MainBurn ? 3000 : 6000));
    if (pcPower && pcPower.cooldown < OP_SOURCE_WAIT_TIME && bucketOk) {
        const s = room.powerSpawn;
        if (!s || !s.effects || !s.effects.length
            || s.effects.head().ticksRemaining <= pcPower.cooldown + 20) {
            return s;
        }
    }
    return false;
};

/** 给 powerSpawn 放 OP_POWER（冷却结束后由下一 tick 弹栈）。 */
PowerCreep.prototype.OpPowerSpawn = function (this: any): void {
    const pcPower = this.powers[PWR_OPERATE_POWER];
    const powerSpawn = this.lastTaskObj();
    if (pcPower.cooldown > 0 || !powerSpawn) {
        this.popTask().execLastTask();
        return;
    }
    if (!this.pos.inRangeTo(powerSpawn, 3)) {
        this.moveTo(powerSpawn, { reusePath: 25 });
        return;
    }
    const code = this.usePower(PWR_OPERATE_POWER, powerSpawn);
    if (code !== OK && code !== ERR_NOT_IN_RANGE) this.popTask().execLastTask();
};

/** 给 factory 放 OP_FACTORY，非成功且非射程错误一律弹栈。 */
PowerCreep.prototype.OpFactory = function (this: any): void {
    const pcPower = this.powers[PWR_OPERATE_FACTORY];
    const factory = this.lastTaskObj();
    if (pcPower.cooldown > 0 || !factory) {
        this.popTask().execLastTask();
        return;
    }
    if (!this.pos.inRangeTo(factory, 3)) {
        this.moveTo(factory, { reusePath: 25 });
        return;
    }
    // ops 不足（ERR_NOT_ENOUGH_RESOURCES）时冷却不变、任务不弹 ⇒ 原写法
    // 下一 tick 原样重试，PC 在任务栈上永久卡死（isFree 恒 false，
    // needGetOps 再也轮不到）。非 OK 且非 NOT_IN_RANGE 一律弹栈。
    const code = this.usePower(PWR_OPERATE_FACTORY, factory);
    if (code !== OK && code !== ERR_NOT_IN_RANGE) this.popTask().execLastTask();
};

/** 是否该对 extension 放 OP_EXTENSION（能量缺口够大时才用）。 */
PowerCreep.prototype.needOpExt = function (this: any): any {
    const pcPower = this.powers[PWR_OPERATE_EXTENSION];
    if (pcPower && !pcPower.cooldown && pcPower.level >= 1) {
        const room = this.mainRoom();
        const needFillRatio = 1 - room.energyAvailable / room.energyCapacityAvailable;
        if (needFillRatio < (isSaveCpu ? 0.1 : pcPower.level * 0.1 + 0.1)) {
            this.memory.opExtSleep = 0;
            return false;
        }
        const t = [room.storage, room.terminal].maxBy((e: any) => e.store[RESOURCE_ENERGY]);
        if (t && t.store[RESOURCE_ENERGY] > room.energyCapacityAvailable) {
            // 隔一次放一次，避免每次 fill 都触发（旧逻辑保留）。
            if (this.memory.opExtSleep === 1) {
                this.memory.opExtSleep = 0;
                return t;
            }
            if (!this.memory.opExtSleep) this.memory.opExtSleep = 1;
            else this.memory.opExtSleep += 1;
        }
    }
    return false;
};

/** 给 extension 放 OP_EXTENSION（能量缺口达标才放，放完弹栈）。 */
PowerCreep.prototype.OpExt = function (this: any): void {
    const container = this.lastTaskObj();
    if (!container) {
        this.popTask().execLastTask();
        return;
    }
    if (!this.pos.inRangeTo(container, 3)) {
        this.moveTo(container, { range: 3, reusePath: 25 });
        return;
    }
    const room = this.mainRoom();
    const pcPower = this.powers[PWR_OPERATE_EXTENSION];
    const needFillRatio = 1 - room.energyAvailable / room.energyCapacityAvailable;
    if (needFillRatio >= (isSaveCpu ? 0.1 : pcPower.level * 0.1 + 0.1)) {
        this.usePower(PWR_OPERATE_EXTENSION, container);
    }
    this.popTask().execLastTask();
};

/** 是否该对 lab 放 OP_LAB（节流检查，lab 有效果剩余不足 50 tick 才放）。
 * shard2 允许低级 LAB（1 级起）也生效；其余分片保持 4 级门槛。 */
PowerCreep.prototype.needOpLab = function (this: any): any {
    const pcPower = this.powers[PWR_OPERATE_LAB];
    const minLabLevel = Game.shard?.name === "shard2" ? 1 : 4;
    if (pcPower && pcPower.level < minLabLevel) return false;
    if (pcPower && pcPower.cooldown < OP_SOURCE_WAIT_TIME
        && (global.taskDispatchThrottle === false || Game.time % 5 === 1)) {
        const room = this.mainRoom();
        const obj = room?.memory?.[StationLab.stationName];
        if (!obj?.otherLabs) return false;
        const otherLabs = obj.otherLabs.map((id: string) => Game.getObjectById(id));
        for (const lab of otherLabs) {
            if (lab && (global.isSaveCpu === false || Game.cpu.bucket > 2000)
                && (!lab.effects || !lab.effects.length || lab.effects.head().ticksRemaining < 50)) {
                return lab;
            }
        }
    }
    return false;
};

/** 给 lab 放 OP_LAB（放完靠下一 tick 冷却 > 0 弹栈）。 */
PowerCreep.prototype.OpLab = function (this: any): void {
    const pcPower = this.powers[PWR_OPERATE_LAB];
    const lab = this.lastTaskObj();
    if (pcPower.cooldown > 0 || !lab) {
        this.popTask().execLastTask();
        return; // 原来缺 return：弹栈后继续用已失效的 lab 走 move/usePower
    }
    if (!this.pos.inRangeTo(lab, 3)) {
        this.moveTo(lab, { range: 3, reusePath: 25 });
        return;
    }
    this.usePower(PWR_OPERATE_LAB, lab);
};

/** 是否该对 mineral 放 OP_MINERAL（ops 充足且不在一次性采收期；低级效果也会积累矿量）。 */
PowerCreep.prototype.needOpMineral = function (this: any): any {
    const pcPower = this.powers[PWR_REGEN_MINERAL];
    if (!(pcPower && pcPower.cooldown < OP_SOURCE_WAIT_TIME)) return false;
    // 只在 ops 充足时使用：PC 身上至少保留保底 ops（不足时由产 ops / 房间采购 / needGetOps 补）。
    const opsFloor = global.StationMineral && StationMineral.mineralRegenOpsFloor
        ? StationMineral.mineralRegenOpsFloor() : 200;
    if ((this.store[RESOURCE_OPS] || 0) < opsFloor) return false;
    if (this.memory && this.memory.opMineralBlocked && this.memory.opMineralBlocked > Game.time) return false;
    const room = this.mainRoom();
    const obj = room && room.memory && room.memory[StationMineral.stationName];
    // 没有矿物记忆的房间（新占/无 mineral）obj 为 undefined，直接取 .id 会抛
    // TypeError，被 catchError 吞掉后本 PC 整 tick 后续分支全部跳过
    if (!obj || !obj.id) return false;
    if (obj.regenHarvesting) return false; // 已攒够，矿爬正在一次性采收：暂停续效果
    const mineral = Game.getObjectById(obj.id);
    // 采尽/再生中的矿不吃 REGEN_MINERAL（usePower 会 OK 但无效果/无冷却，不能每 tick 空放）。
    if (!mineral || !((mineral as any).mineralAmount > 0) || (mineral as any).ticksToRegeneration) return false;
    // 已攒够批量：不再续效果，等最后一次效果自然走完（<=100t）后由矿爬一次性采到 0。
    if (global.StationMineral && StationMineral.mineralRegenHarvestAmount
        && (mineral as any).mineralAmount >= StationMineral.mineralRegenHarvestAmount(room)) return false;
    if (!(mineral as any).effects || !(mineral as any).effects.length
        || (mineral as any).effects.head().ticksRemaining < 5) {
        return mineral;
    }
    return false;
};

/** 给 mineral 放 OP_MINERAL。 */
PowerCreep.prototype.OpMineral = function (this: any): void {
    const pcPower = this.powers[PWR_REGEN_MINERAL];
    const mineral = this.lastTaskObj();
    if (pcPower.cooldown > 5 || !mineral || !(mineral as any).mineralAmount) {
        this.popTask().execLastTask();
        return;
    }
    if (!this.pos.inRangeTo(mineral, 3)) {
        this.moveTo(mineral, { range: 3, reusePath: 25 });
        return;
    }
    // 与 OpFactory 同理：ops 耗尽返回 ERR_NOT_ENOUGH_RESOURCES 时必须弹栈，
    // 否则 PC 永久卡死在本任务上（needGetOps 永远轮不到）。
    const code = this.usePower(PWR_REGEN_MINERAL, mineral);
    if (code === OK) {
        if (this.memory) delete this.memory.opMineralBlocked;
    } else if (code !== ERR_NOT_IN_RANGE) {
        // 采尽/再生中的矿若拒绝目标，不每 tick 重试；退避 100 tick 后再试。
        if (code === ERR_INVALID_TARGET && this.memory) this.memory.opMineralBlocked = Game.time + 100;
        this.popTask().execLastTask();
    }
};
