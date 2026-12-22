/**
 * raL1 一体化攻城小队 + 跨片驻防（原 modules/team_raL1.js）。
 *
 * 两块职责：
 *  · TeamRaL1（global.TeamRaL1）：按 raL1~raL5/raL7 旗标前缀孵化/续命远程攻城队，本地
 *    execSpawn 与跨片 execSpawnCrossShard 两条路；爬每 tick 的行为见
 *    Creep.prototype.raL1（选目标、拆建筑、风筝带 XUH2O 的敌人、残血跑出口）。
 *  · CrossShardGarrison（global.CrossShardGarrison）：W31N51/shard2 的跨片驻防，含
 *    侦察通报、4 人 2x2 方阵（A1H1 双人门卫列 + A2H2 四人组按房旗选定编成）、
 *    传送门驻点/落地走廊、守门人波次（keeper）、过传送门闸门与放行、
 *    recoveryImpact 三阶段（preserve/evacuate/rebuild）、罩下重组/风筝/单列接触、
 *    塔集火/补刀与集中治疗（garrison* 系列）。
 *
 * 导出的全局名：
 *  · global.raL1Target          强制集火目标 id（空串表示不强制）
 *  · global.pathData            跨片传送路径表（8 组已验证的 shard2/shard3 传送门对）
 *  · global.TeamRaL1            raL1~raL5/raL7 的体型/强化/孵化/跑批
 *  · global.CrossShardGarrison  跨片驻防调度
 *  · global.missionFunc.crossShardGarrisonPlan / crossShardGarrisonLanding /
 *    crossShardEscortReady / retirePortalGuard
 *
 * Creep.prototype：registerRaL1 / raL1 / registerCrossShardGarrison /
 *  crossShardGarrison / crossShardGarrisonScout（moveCrossShardByPath 在跨片管理器
 *  未加载时只补空转占位）。
 */

/** raL1 队伍的旗标前缀，同时是孵化时的 role 名。 */
const FLAG_PREFIX = "raL1";
/** 旗名里表示「常驻队」的标记：这类队不删旗，只清名循环重生。 */
const FLAG_MARK_KEEPER = "_keeper";
/** 旗名里表示「用 SKIP_ESCAPE_STEPS 站位撤退」的标记。 */
const FLAG_MARK_SKIP = "_skip";
/** 旗名里表示「跨片」的标记（必须出现在前缀之后）。 */
const FLAG_MARK_CROSS_SHARD = "crossShard";
/** 免打白名单玩家（lp136 是内测号）。 */
const FRIENDLY_OWNER = "lp136";
/** raL1 环形巡游的房间序列（源 roundRoom，14 项，下标必须按长度取模）。 */
const ROUND_ROOMS: string[] = [
    "E51S21",
    "E51S19",
    "E52S21",
    "E53S19",
    "E55S21",
    "E57S19",
    "E59S18",
    "E58S18",
    "E58S16",
    "E56S17",
    "E57S15",
    "E53S16",
    "E54S18",
    "E52S17",
];
/** _skip 队撤退时按当前房切换旗位置的两步站位（触发房 → 新旗位置）。 */
const SKIP_ESCAPE_STEPS: any[] = [
    { trigger: "E24N3", x: 8, y: 48, room: "E28N5" },
    { trigger: "E28N5", x: 39, y: 34, room: "E25N1" },
];

/**
 * 已验证的 shard2 <-> shard3 传送门对，与 strategy_crossShardSupply.PORTALS 一致。
 * 键是 "<originShard><originRoom>-<targetShard><targetRoom>"；旗的实际位置仍是目标，
 * 所以旗放在任何房（W30N51、W30N52 …）落地后会自己走过去。
 */
const DEFAULT_CROSS_SHARD_PATHS: any = {
    "s3E50S30-s2E50S30": { path: [{ shard: "shard3", roomName: "E50S30", x: 15, y: 5 }] },
    "s2E50S30-s3E50S30": { path: [{ shard: "shard2", roomName: "E50S30", x: 42, y: 27 }] },
    "s3E40S30-s2E40S30": { path: [{ shard: "shard3", roomName: "E40S30", x: 14, y: 8 }] },
    "s2E40S30-s3E40S30": { path: [{ shard: "shard2", roomName: "E40S30", x: 30, y: 37 }] },
    "s3E50S20-s2E50S20": { path: [{ shard: "shard3", roomName: "E50S20", x: 22, y: 5 }] },
    "s2E50S20-s3E50S20": { path: [{ shard: "shard2", roomName: "E50S20", x: 4, y: 15 }] },
    "s3W30N50-s2W30N50": { path: [{ shard: "shard3", roomName: "W30N50", x: 30, y: 8 }] },
    "s2W30N50-s3W30N50": { path: [{ shard: "shard2", roomName: "W30N50", x: 4, y: 21 }] },
};

global.raL1Target = "";

global.pathData = Object.assign({}, DEFAULT_CROSS_SHARD_PATHS,
    (Memory.pathData && typeof Memory.pathData === "object" && !Array.isArray(Memory.pathData))
        ? Memory.pathData : {},
    global.pathData || {});

// 兜底占位：跨片管理器尚未挂载时（如单独加载/测试），先让持久化的跨片任务空转；
// 管理器加载后会覆盖成真正的实现。
if (!(Creep.prototype as any).moveCrossShardByPath) {
    (Creep.prototype as any).moveCrossShardByPath = function (this: any): void {
        if (Game.time % 100 === 0) this.say("cross paused");
    };
}

// shard1 / E50S20

// One primary keeper owns the threat record and two temporary slots. These
// slots share its physical flag, not its spawn timer or in-transit identity.
function nodeWatch(flag: any): any {
    if (!flag?.name.startsWith("raL1_") || !flag.name.includes(FLAG_MARK_KEEPER)
        || !flag.memory?.spawnRooms?.length || flag.memory.noRespawn) return;
    const name: any = flag.pos.roomName;
    const cache: any = ((Game as any)._nodeWatches ||= {});
    if (cache[name]) return cache[name];
    const flags: any[] = (global.ManagerFlags?.getFlagsByPrefix?.("raL1") || Object.values(Game.flags || {}))
        .filter((f: any) => f.pos.roomName === name && f.name.includes(FLAG_MARK_KEEPER) && f.memory.spawnRooms?.length
            && !f.memory.noRespawn && f.name.startsWith("raL1_"));
    const primary: any = flags.find((f: any) => !f.memory.nodeReserve);
    if (!primary || primary.memory?.noNodeExpand === true) return;
    const room: any = Game.rooms?.[name]; const mem: any = primary.memory;
    if (room?.controller?.owner) return;
    const enemies: any[] = room ? garrisonHostiles(room).filter((e: any) => !e.spawning && e.owner?.username !== FRIENDLY_OWNER) : [];
    const ranged: any[] = enemies.filter((e: any) => e.getActiveBodyparts(RANGED_ATTACK) > 0);
    if (ranged.length >= 4) mem.nodeAlarm = Game.time;
    const alert: any = Number.isFinite(mem.nodeAlarm) && Game.time - mem.nodeAlarm < (room ? 50 : 150);
    if (!alert) {
        delete mem.nodeAlarm;
        delete mem.nodeTeam;
        delete mem.nodeRally;
    }
    return cache[name] = { primary, flags, enemies, alert, room };
}

function nodeSlot(flag: any, slot: any): any {
    return slot ? ((flag.memory.nodeSlots ||= {})[slot] ||= {}) : flag.memory;
}

function nodeRally(crew: any, node: any, enemies: any, closed: any, terrain: any, prev: any): any {
    const origin = node.pos; const room = crew[0]?.room;
    const safe = (x: any, y: any): any => garrisonSquareLegal(room, x, y, closed, terrain)
        && enemies.every((e: any) => Math.max(x - e.pos.x, e.pos.x - x - 1, y - e.pos.y, e.pos.y - y - 1) > 5);
    if (prev && safe(prev.x, prev.y) && garrisonRange(prev, origin) <= 14) return prev;
    // A common assembly point away from the exit, with four distinct tiles.
    let best; let score = Infinity;
    for (let x = Math.max(1, origin.x - 13); x <= Math.min(47, origin.x + 13); x++)
        for (let y = Math.max(1, origin.y - 13); y <= Math.min(47, origin.y + 13); y++) {
            const d = Math.max(Math.abs(x - origin.x), Math.abs(y - origin.y));
            if (d < 3 || !safe(x, y)) continue;
            const p = { x, y }; const cost = d * 4 + crew.reduce((n: any, c: any) => n + garrisonRange(p, c), 0);
            if (cost < score) { score = cost; best = p; }
        }
    return best;
}

function nodeCombat(room: any, watch: any, node: any): any {
    const team: any[] = room.find(FIND_MY_CREEPS).filter((c: any) => {
        const t = c.memory?.tasks?.[0];
        return !c.spawning && t?.taskName === "raL1" && watch.flags.some((f: any) => f.name === t.id);
    });
    const enemies: any[] = watch.enemies.filter((e: any) => !e.pos.coverRampart?.());
    const threats: any[] = enemies.filter(garrisonArmed);
    const range = garrisonRange;
    const fit = (c: any): any => c.body.length === 50 && c.body.every((p: any) => p.boost?.startsWith("X"))
        && c.getActiveBodyparts(RANGED_ATTACK) > 0 && c.getActiveBodyparts(HEAL) > 0 && c.hits >= c.hitsMax * 0.75;
    const mem: any = watch.primary.memory;
    const old: any[] = mem.nodeTeam || [];
    const crew: any[] = team.filter(fit).sort((a: any, b: any) => Number(old.includes(b.name)) - Number(old.includes(a.name))
        || b.ticksToLive - a.ticksToLive || a.name.localeCompare(b.name)).slice(0, 4);
    const pivot: any = garrisonPivot(crew);
    const closed: any = garrisonBlocks(room, crew); const terrain: any = Game.map.getRoomTerrain(room.name);
    const melee: any[] = threats.filter((e: any) => e.getActiveBodyparts(ATTACK) > 0);
    const unsafe: any = crew.some((c: any) => melee.some((e: any) => range(c, e) <= 2));
    const formed: any = pivot && !unsafe && crew.every((c: any) => !c.pos.isBorder());
    const frame: any = garrisonKeeperCombat(room, team, enemies);
    // Prefer a shared volley even if an individual could hit an easier decoy.
    const shooters: any[] = crew.filter((c: any) => frame.heal.get(c.name)?.direct !== false);
    const ranked: any[] = threats.map((e: any) => ({ e, count: shooters.filter((c: any) => range(c, e) <= 3).length,
        onNode: range(e, node) <= 3, dist: range(e, node) }))
        .sort((a: any, b: any) => b.count - a.count || Number(b.onNode) - Number(a.onNode)
            || a.e.hits - b.e.hits || a.dist - b.dist || a.e.name.localeCompare(b.e.name));
    const focus: any = ranked[0]?.e;
    for (const c of team) {
        if (focus && range(c, focus) <= 3) frame.shots.set(c.name, focus);
        garrisonIssueCombat(c, frame);
    }
    const key: any = "node:" + room.name;
    if (formed) {
        mem.nodeTeam = crew.map((c: any) => c.name);
        delete mem.nodeRally;
        const goal: any = focus && range(focus, node) <= 8 ? focus.pos : node.pos;
        // All four advance by the same vector or hold together. Stop once
        // the whole square has range; never path through a melee screen.
        if (focus && ranked[0].count === 4 && range(focus, node) <= 8) return;
        if (melee.some((e: any) => crew.some((c: any) => range(c, e) <= 3))) return;
        if (!crew.some((c: any) => c.fatigue)) {
            const goals: any[] = [];
            for (let x = goal.x - 3; x <= goal.x + 2; x++) for (let y = goal.y - 3; y <= goal.y + 2; y++)
                if (garrisonSquareLegal(room, x, y, closed, terrain))
                    goals.push({ pos: new RoomPosition(x, y, room.name), range: 0 });
            if (goals.length) garrisonNavigateSquare(crew, pivot, goals, key, undefined, true);
        }
        return;
    }
    delete mem.nodeTeam;
    const rally: any = mem.nodeRally = nodeRally(crew, node, threats, closed, terrain, mem.nodeRally);
    const spots: any[] = rally ? GARRISON_OFFSETS.map(([dx, dy]: any) => new RoomPosition(rally.x + dx, rally.y + dy, room.name)) : [];
    const seats: any = new Map();
    for (const c of crew) {
        const i = spots.findIndex((p: any) => range(c, p) === 0);
        if (i >= 0) seats.set(c, spots.splice(i, 1)[0]);
    }
    for (const c of team) {
        if (c.fatigue) continue;
        const close: any[] = threats.filter((e: any) => range(c, e) <= (e.getActiveBodyparts(RANGED_ATTACK) ? 4 : 2));
        if (close.length) {
            const flee: any = PathFinder.search(c.pos, close.map((e: any) => ({ pos: e.pos, range: e.getActiveBodyparts(RANGED_ATTACK) ? 4 : 2 })),
                { flee: true, maxRooms: 1, maxOps: 300 });
            const step: any = flee.path[0];
            if (step && !step.isBorder()) { c.move(c.pos.getDirectionTo(step)); continue; }
        }
        if (!crew.includes(c) || seats.has(c) || !spots.length) continue;
        const seat: any = spots.shift();
        c.moveTo(seat, { range: 0, maxRooms: 1, ignoreCreeps: false, reusePath: 0, costCallback: (name: any, m: any) => {
            for (const e of threats) {
                const r = e.getActiveBodyparts(RANGED_ATTACK) ? 4 : 2;
                for (let x = Math.max(0, e.pos.x - r); x <= Math.min(49, e.pos.x + r); x++)
                    for (let y = Math.max(0, e.pos.y - r); y <= Math.min(49, e.pos.y + r); y++) m.set(x, y, 255);
            }
            return m;
        } });
    }
}

/** 把这只爬登记到任务旗上：landedAt 是一次性旗的落地凭证。 */
(Creep.prototype as any).registerRaL1 = function (this: any): void {
    const flag: any = Game.flags[this.headTask().id];
    if (flag && flag.memory) {
        const state: any = nodeSlot(flag, this.headTask().nodeSlot);
        // Overlapping watches both register every tick. Keep the younger
        // one as the replacement clock even if the old guard registers last.
        const current: any = Game.creeps?.[state.creepName];
        if (flag.name.includes(FLAG_MARK_KEEPER) && current && current.name !== this.name
            && current.ticksToLive >= this.ticksToLive) return;
        state.creepName = this.name;
        // 落地凭证：watcher 只在该爬真在下片区跑过、随后从 Game.creeps 消失后才删旗。
        state.landedAt = Game.time;
        if (this.spawning) state.spawnTime = Game.time;
    }
};

/** 环形巡游：在 ROUND_ROOMS 里逐个房间待满 50 tick 再换下一间。 */
const funChangePos = (flag: any, creep: any): void => {
    if (creep.memory.lastRoomIndex === undefined) {
        creep.memory.lastRoomIndex = 0;
        flag.setPositionNextTick(new RoomPosition(25, 25, ROUND_ROOMS[creep.memory.lastRoomIndex]));
    }
    else if (ROUND_ROOMS[creep.memory.lastRoomIndex] === creep.room.name) {
        creep.memory.lastRoomTick += 1;
        if (creep.memory.lastRoomTick > 50) {
            // 只有 14 项，下标取模；否则越界后 new RoomPosition(25,25,undefined) 抛错，巡游停摆。
            creep.memory.lastRoomIndex = (creep.memory.lastRoomIndex + 1) % ROUND_ROOMS.length;
            flag.setPositionNextTick(new RoomPosition(25, 25, ROUND_ROOMS[creep.memory.lastRoomIndex]));
        }
    }
    else {
        creep.memory.lastRoomTick = 0;
    }
};

/** raL1 主循环：选目标、拆建筑、风筝带 XUH2O 的敌人、残血撤出口。 */
(Creep.prototype as any).raL1 = function (this: any): void {
    const flag: any = Game.flags[this.headTask().id];
    if (!flag) {
        this.suicide();
        return;
    }
    const keeper: any = flag.name.includes(FLAG_MARK_KEEPER) && this.body.some((p: any) => p.type === RANGED_ATTACK && p.hits > 0);
    if (keeper && this.room.name !== flag.pos.roomName) {
        // Transit is not a combat post. No chase, volley, exit retreat or
        // friendly swaps at the landing portal. Heal through incidental fire.
        if (this.body.some((p: any) => p.type === HEAL && p.hits > 0)) this.heal(this);
        return this.moveTo(flag.pos, { range: 1, ignoreCreeps: false });
    }
    if (keeper && flag.memory.spawnRooms?.length && !this.room.controller?.owner) {
        const watch: any = nodeWatch(flag);
        if (watch?.alert) {
            if (!watch.acted) {
                watch.acted = true;
                const node: any = this.room.find(FIND_STRUCTURES, { filter: (s: any) => s.structureType === "terminalNode" })[0];
                nodeCombat(this.room, watch, node || watch.primary);
            }
            return;
        }
    }
    // 目标房被别人 reserve/claim：先算塔/敌对爬伤害，拆得动才拆，拆不动就撤。
    if (global.RaL1Siege && RaL1Siege.tick(this, flag)) return;
    if (flag && flag.memory.roundRoom) funChangePos(flag, this);
    // A node is neutral, never a siege target. Resolve this before the
    // generic volley, flag-tile attack and chase logic can issue intents.
    if (keeper && !this.room.controller?.owner) {
        const room: any = this.room;
        if (room._terminalNode == null)
            room._terminalNode = room.find?.(FIND_STRUCTURES, { filter: (s: any) => s.structureType === "terminalNode" })?.[0] || false;
        const node: any = room._terminalNode;
        if (node?.pos) {
            const gap = (a: any, b: any): any => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
            const active = (c: any, type: any): any => c.body.some((p: any) => p.type === type && p.hits > 0);
            const threats: any[] = room._nodeThreats ||= (room.getHostileCreeps?.() || room.find(FIND_HOSTILE_CREEPS))
                .filter((c: any) => c.owner?.username !== FRIENDLY_OWNER && !c.pos.coverRampart?.())
                .map((c: any) => {
                    const melee = active(c, ATTACK); const ranged = active(c, RANGED_ATTACK);
                    const d = gap(c.pos, node.pos);
                    const rank = (melee && d <= 1 || ranged && d <= 3) ? 0 : melee || ranged ? 1 : 2;
                    return { c, melee, d, rank };
                }).sort((a: any, b: any) => a.rank - b.rank || a.c.hits - b.c.hits || a.d - b.d || String(a.c.id).localeCompare(String(b.c.id)));
            const near = (t: any): any => gap(this.pos, t.c.pos);
            const shot: any = threats.find((t: any) => near(t) <= 3);
            if (shot) this.rangedAttack(shot.c);
            if (!global.RaLCombat?.healAlly(this) && active(this, HEAL)) this.heal(this);
            const danger: any[] = threats.filter((t: any) => t.melee && near(t) <= 2);
            if (danger.length) {
                const flee: any = PathFinder.search(this.pos, danger.map((t: any) => ({ pos: t.c.pos, range: 2 })),
                    { flee: true, maxRooms: 1, maxOps: 150 });
                const step: any = flee.path[0];
                if (step && step.x > 0 && step.x < 49 && step.y > 0 && step.y < 49)
                    return this.move(this.pos.getDirectionTo(step));
                return;
            }
            const target: any = threats.find((t: any) => t.rank === 0);
            const opts: any = { maxRooms: 1, ignoreCreeps: false };
            if (target && near(target) > 3)
                return this.moveTo(target.c.pos, { ...opts, range: 3 });
            // Prefer the marked tile. A relocated node may be far from
            // the old flag. Keep both relief and incumbent off the exits.
            const interior = (p: any): any => p.x > 0 && p.x < 49 && p.y > 0 && p.y < 49;
            if (target && interior(this.pos)) return;
            const marked: any = gap(flag.pos, node.pos) <= 3 && interior(flag.pos) && flag.pos.walkable?.();
            const anchor: any = marked ? flag.pos : node.pos;
            if (gap(this.pos, anchor) > 4)
                return this.moveTo(anchor, { ...opts, range: 1 });
            const taken: any = room._keeperTiles ||= new Set();
            const key = (p: any): any => p.x * 50 + p.y;
            const open = (p: any): any => interior(p) && !taken.has(key(p)) && gap(p, node.pos) <= 3
                && (gap(p, this.pos) === 0 || p.walkable?.(true));
            const slot: any = marked && open(anchor) ? anchor :
                anchor.nearPos?.(2).filter(open).sort((a: any, b: any) =>
                    gap(a, anchor) - gap(b, anchor) || gap(a, this.pos) - gap(b, this.pos) || key(a) - key(b))[0];
            if (slot) {
                taken.add(key(slot));
                if (gap(slot, this.pos)) return this.moveTo(slot, { ...opts, range: 0 });
            } else if (gap(this.pos, anchor) > 1 || !interior(this.pos)) {
                return this.moveTo(anchor, { ...opts, range: 1 });
            }
            return;
        }
    }
    if (keeper && !this.room.controller?.owner) {
        // While the node is a ruin, hold nearby without chasing passing units.
        if (this.hits < this.hitsMax) this.heal(this);
        if (!this.pos.inRangeTo(flag.pos, 1) || this.pos.isBorder?.())
            this.moveTo(flag.pos, { range: 1, ignoreCreeps: false, maxRooms: 1 });
        return;
    }
    const focus: any = global.RaLCombat?.focus(this);
    // 只共享攻击意图；旗、走位、撤退仍各自独立，不要发出竞争的 mass-attack 意图。
    const focusShot: any = focus && this.body.some((p: any) => p.type === RANGED_ATTACK && p.hits > 0)
        && this.rangedAttack(focus) === OK;
    const focusStrike: any = focus && !focusShot && this.body.some((p: any) => p.type === ATTACK && p.hits > 0)
        && this.attack(focus) === OK;
    const shoot = (target: any): any => focusShot ? OK : this.rangedAttack(target);
    const splash = (): any => focusShot ? OK : this.rangedMassAttack();
    const strike = (target: any): any => focusStrike ? OK : this.attack(target);
    // eslint-disable-next-line prefer-const -- 先声明供 this.atk 闭包引用，稍后才赋值
    let tarPos: any; // 旗位置，本 tick 的巡游终点（在主循环里赋值）
    // 选目标：强制目标 → 3 tick 缓存 → 敌建筑/工地/爬/塔召唤物，逐级放宽。
    this.atk = function (this: any): void {
        let forcedTarget: any = Game.getObjectById(raL1Target as any);
        if (forcedTarget?.pos?.roomName !== this.room.name) forcedTarget = undefined;
        let cachedTarget: any = this.memory.raL1TargetUntil >= Game.time ? Game.getObjectById(this.memory.raL1TargetId) : undefined;
        if (cachedTarget && cachedTarget.pos.roomName !== this.room.name) cachedTarget = undefined;
        let em: any = forcedTarget || cachedTarget;
        let isHostileCreep: any = !!(em && em.body);
        let isHostileConstruction: any = false;
        let isSite: any = !!(em && em.progressTotal !== undefined && em.hits === undefined);
        if (!em) em = flag.room && flag.pos.lookFor(LOOK_STRUCTURES).find((e: any) => !e.my && e.structureType !== STRUCTURE_CONTAINER);
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, {
            range: 3, filter: (e: any) => e.hits && e.structureType !== STRUCTURE_WALL
                && e.structureType !== STRUCTURE_POWER_BANK && !e.pos.coverRampart(),
        });
        if (!em) {
            // owner 是 {username} 对象：原写法 e.owner.name 恒 undefined，白名单豁免完全无效。
            em = this.pos.findClosestByPath(FIND_HOSTILE_CREEPS, {
                filter: (e: any) => e.body.length > 2 && e.body.find((b: any) => b.type === RANGED_ATTACK)
                    && !e.pos.coverRampart() && e.owner.username !== FRIENDLY_OWNER,
            });
            if (em) isHostileCreep = true;
        }
        if (!em) {
            em = this.pos.findClosestByPath(FIND_HOSTILE_CREEPS, {
                filter: (e: any) => e.body.length > 2
                    && !e.body.find((b: any) => b.type === TOUGH && b.boost) && !e.pos.coverRampart(),
            });
            if (em) isHostileCreep = true;
        }
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_POWER_CREEPS);
        if (!em) {
            em = this.pos.findClosestByPath(FIND_HOSTILE_CONSTRUCTION_SITES, { filter: (e: any) => e.progress });
            if (em) isSite = true;
        }
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, {
            filter: (e: any) => e.structureType === STRUCTURE_SPAWN && e.structureType !== STRUCTURE_POWER_BANK,
        });
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, {
            filter: (e: any) => e.hits && e.structureType !== STRUCTURE_RAMPART && e.structureType !== STRUCTURE_POWER_BANK,
        });
        if (!em && this.room.controller && this.room.controller.owner && !this.room.my) {
            em = this.pos.findClosestByPath(FIND_STRUCTURES, { filter: (e: any) => e.hits });
        }
        if (!em) em = this.pos.findClosestByPath(FIND_HOSTILE_STRUCTURES, {
            filter: (e: any) => e.structureType !== STRUCTURE_INVADER_CORE
                && e.structureType !== STRUCTURE_CONTROLLER && e.structureType !== STRUCTURE_POWER_BANK,
        });
        if (!em) {
            em = this.pos.findClosestByPath(FIND_HOSTILE_CREEPS, { filter: (e: any) => !e.pos.coverRampart() });
            if (em) isHostileCreep = true;
        }

        if (!em) em = this.pos.findInRange(FIND_HOSTILE_CREEPS, 3, { filter: (e: any) => !e.pos.coverRampart() }).head();
        if (!em) em = this.pos.findInRange(FIND_HOSTILE_STRUCTURES, 3, { filter: (e: any) => e.structureType !== STRUCTURE_POWER_BANK }).head();

        if (em && !forcedTarget && !cachedTarget) {
            this.memory.raL1TargetId = em.id;
            this.memory.raL1TargetUntil = Game.time + 3;
        } else if (!em) {
            delete this.memory.raL1TargetId;
            delete this.memory.raL1TargetUntil;
        }

        if (em && global.HelperVisual && isCpuFeatureEnabled("visual")) HelperVisual.showText(em, "X");
        if (em && em.structureType) isHostileConstruction = true;
        if (isHostileConstruction) {
            if (!this.pos.inRangeTo(em, 2)) {
                this.moveTo(em);
            }
            else if (isSite) {
                this.moveTo(em);
            }
            if (this.pos.isNearTo(em) && (em.pos.coverRampart() || em.owner)) {
                const em1: any = this.pos.findInRange(FIND_HOSTILE_CREEPS, 3, {
                    filter: (e: any) => !e.pos.coverRampart() && !this.pos.isNearTo(e),
                }).head(); // 找附近的爬
                if (em1) shoot(em1);
                else splash();
            } else if (shoot(em) === ERR_NOT_IN_RANGE) {
                if (this.room.controller && this.room.controller.owner && !this.room.my) {
                    em = this.pos.findClosestByRange(FIND_STRUCTURES, { filter: (e: any) => e.hits });
                    shoot(em);
                }
            }
            const em1: any = this.pos.findInRange(FIND_HOSTILE_CREEPS, 3, {
                filter: (e: any) => !e.pos.coverRampart() && !this.pos.isNearTo(e),
            }).head(); // 找附近的爬
            if (em1) shoot(em1);
        } else if (isHostileCreep) {
            this.moveTo(em);
            if (this.pos.isNearTo(em) && em && em.body && this.body.find((e: any) => e.type === RANGED_ATTACK)) { splash(); }
            else if (this.pos.isNearTo(em) && em && em.body && this.body.find((e: any) => e.type === ATTACK)) { strike(em); }
            else if (shoot(em) === ERR_NOT_IN_RANGE) {
                if (this.room.controller && this.room.controller.owner && !this.room.my) {
                    em = this.pos.findClosestByRange(FIND_STRUCTURES, { filter: (e: any) => e.hits });
                    shoot(em);
                }
                else if (this.pos.isNearTo(em) && em.structureType !== STRUCTURE_WALL
                    && em.structureType !== STRUCTURE_ROAD && em.structureType !== STRUCTURE_CONTAINER) {
                    splash();
                }
            }
        } else if (em) {
            if (shoot(em) === ERR_NOT_IN_RANGE) {
                splash();
            }
            if (!this.pos.inRangeTo(em, 1)) {
                this.moveTo(em);
            }
        } else if (!em && !this.pos.isEqualTo(tarPos)) {
            this.moveTo(tarPos);
        }
        if (this.hits + 1002 < this.hitsMax) {
            const exit: any = this.pos.findClosestByPath(FIND_EXIT);
            if (exit) this.moveTo(exit);
        }
    };
    if (!global.RaLCombat?.healAlly(this) && this.body.find((e: any) => e.type === HEAL)
        && (this.hits < this.hitsMax || !this.body.find((e: any) => e.type === ATTACK)))
        this.heal(this);

    let attackHostile: any = null;
    attackHostile = this.pos.findInRange(FIND_HOSTILE_CREEPS, 3).find((e: any) => e.body.find((t: any) => t.boost === "XUH2O"));
    if (attackHostile) {
        if (this.room.controller && this.room.controller.owner && !this.room.my && this.room.tower.length) { // 房间有塔就往外面跑
            const exit: any = this.pos.findClosestByPath(FIND_EXIT);
            this.moveTo(exit);

            splash();
            if (flag.name.indexOf(FLAG_MARK_SKIP) >= 0) {
                for (const step of SKIP_ESCAPE_STEPS) {
                    if (this.pos.roomName === step.trigger) flag.setPositionNextTick(new RoomPosition(step.x, step.y, step.room));
                }
            }
        } else { // 跑到外面还在追就风筝他
            const em = attackHostile;
            if (this.pos.inRangeTo(em, 2)) { // 距离等于 2 的时候开始风筝
                em.range = this.pos.getRangeTo(em) + 1;
                const path = PathFinder.search(this.pos, em, { flee: true }).path;
                this.moveByPath(path);
                shoot(em);

                const exit: any = this.pos.findClosestByPath(FIND_EXIT);
                if (exit && this.pos.isNearTo(exit) && this.pos.isNearTo(em)) this.moveTo(exit);
            }
        }
        return;
    }

    /** 出门在外时的即时应手：贴身就群攻，3 格内打最厚的。 */
    this.atkOutRoom = function (this: any): any {
        let creeps: any = this.pos.findInRange(FIND_HOSTILE_CREEPS, 1);
        if (creeps.length) {
            return splash();
        }
        creeps = this.pos.findInRange(FIND_HOSTILE_CREEPS, 3);
        if (creeps.length) {
            shoot(creeps.maxBy((e: any) => -e.hits));
        }
    };

    if (!flag) return;
    tarPos = flag.pos;
    if (this.room.name !== flag.pos.roomName) {
        const inner = (pos: any): any => pos.x > 2 && pos.x < 47 && pos.y > 2 && pos.y < 47;
        if (this.hits + 1002 < this.hitsMax && !inner(this.pos) && !this.room.tower.find((e: any) => !e.my)) {
            this.atkOutRoom();
            this.moveTo(new RoomPosition(25, 25, this.room.name));
        } else if (this.hits + 1002 >= this.hitsMax) {
            this.atkOutRoom();
            this.moveTo(tarPos);
        } else {
            this.atk();
        }
    } else {
        if (this.hits + 1002 >= this.hitsMax) { // change
            this.atk();
        } else {
            this.atkOutRoom();
            this.moveTo(new RoomPosition(25, 25, this.room.name));
        }
    }
};

/** raL1~raL5 队伍的体型/强化配方，以及孵化、跨片投送与跑批。 */
const pro: any = {

    raBody1: ManagerCreeps.calcBodyPart([[TOUGH, 6], [RANGED_ATTACK, 22], [MOVE, 9], [HEAL, 12], [MOVE, 1]]),
    raBoost1: (): any => {
        return {
            [BOOST_RES.damage[2]]: 30 * 6,
            [BOOST_RES.rangedAttack[2]]: 30 * 22,
            [BOOST_RES.fatigue[2]]: 30 * 10,
            [BOOST_RES.heal[2]]: 30 * 12,
        };
    },
    raBody2: ManagerCreeps.calcBodyPart([[TOUGH, 4], [RANGED_ATTACK, 28], [MOVE, 10], [HEAL, 8]]),
    raBoost2: (): any => {
        return {
            [BOOST_RES.damage[2]]: 30 * 4,
            [BOOST_RES.fatigue[2]]: 30 * 10,
            [BOOST_RES.rangedAttack[2]]: 30 * 28,
            [BOOST_RES.heal[2]]: 30 * 8,
        };
    },
    raBody4: ManagerCreeps.calcBodyPart([[ATTACK, 10], [MOVE, 11], [HEAL, 1]]),
    raBody3: ManagerCreeps.calcBodyPart([[RANGED_ATTACK, 20], [MOVE, 25], [HEAL, 5]]),
    raBoost3: (): any => {
        return { [BOOST_RES.rangedAttack[0]]: 30 * 5 };
    },
    raBody5: ManagerCreeps.calcBodyPart([[RANGED_ATTACK, 7], [MOVE, 7]]),

    /** 跨片孵化：往起始分片的任务队列里写一条 spawnCreepCressShard 请求。 */
    execSpawnCrossShard(flag: any, raBody: any, raBoost?: any, slot: any = 0): any {
        if (!global.ManagerCrossShard) {
            if (Game.time % 100 === 0) Logger.log("TeamRaL1", flag.name + ": cross-shard manager is disabled");
            return;
        }
        // 一次性旗（目前是两面 W30N52 的 raL1）永不排队重生：爬死了由 watcher 删旗，
        // 之后再有 hydralisk 出现会新建 keeper 旗。
        if (flag.memory && flag.memory.noRespawn) return;
        // The primary flag always runs. The second flag owns its own
        // relief timer and only orders new bodies above the strict threshold.
        const watch: any = nodeWatch(flag);
        if (watch?.alert && !slot && watch.primary === flag) {
            // Two permanent flags normally exist; a lone primary needs three extras.
            const count: any = watch.flags.length;
            for (let n = 1; n <= 4 - count; n++) pro.execSpawnCrossShard(flag, raBody, raBoost, n);
        }
        const state: any = nodeSlot(flag, slot);
        if (flag.memory.nodeReserve && !watch?.alert) {
            const room: any = Game.rooms[flag.pos.roomName];
            if (!room || room.controller?.owner) return;
            if (room._terminalNode == null)
                room._terminalNode = room.find(FIND_STRUCTURES, { filter: (s: any) => s.structureType === "terminalNode" })[0] || false;
            if (!(room._terminalNode?.hits > 1300000)) return;
        }
        if (flag.name.indexOf(FLAG_MARK_KEEPER) >= 0) {
            const lead: any = flag.memory.travelLead || 750;
            const live: any = state.creepName && Game.creeps && Game.creeps[state.creepName];
            const elapsed: any = Game.time - (state.spawnTime || 0);
            const needEarlyReplace: any = live && live.ticksToLive <= lead
                && state.replacedFor !== live.name && elapsed >= 300;
            const lost: any = state.creepName && state.landedAt >= state.spawnTime && state.replacedFor !== state.creepName;
            const needDeadReplace: any = !live && state.creepName && (elapsed >= 800 || watch?.alert && lost && Game.time - state.landedAt >= 5);
            const needTimeoutReplace: any = !live && elapsed > (watch?.alert ? 850 : 1400);
            const needFallbackReplace: any = live && live.ticksToLive <= 200 && elapsed >= 700;
            if (state.taskId && (needEarlyReplace || needDeadReplace || needTimeoutReplace || needFallbackReplace)) {
                if (live && needEarlyReplace) state.replacedFor = live.name;
                else if (live && needFallbackReplace) delete state.creepName;
                delete state.taskId;
                log(flag.name, "spawn");
            }
            else if (!state.taskId) {
                state.spawnTime = Game.time;
            }
        }
        if (!state.taskId) {
            const crossData: any = flag.getCrossShardParams()[0];
            const pathData: any = global.pathData[crossData];
            const originShard: any = pathData && pathData.path && pathData.path[0]
                && pathData.path[0].shard;
            if (!originShard || !/^shard\d+$/.test(originShard))
                return Logger.log("TeamRaL1", " path error: " + crossData);
            // 旗必须放在路线的最终目的分片上：最后一次穿越后爬会在那里查 Game.flags[task.id]。
            const shardTokens: any = String(crossData).match(/s\d+/g) || [];
            const destShard: any = shardTokens.length > 1
                ? "shard" + shardTokens[shardTokens.length - 1].slice(1) : undefined;
            if (destShard && destShard !== Game.shard.name)
                return Logger.log("TeamRaL1", flag.name + " is on " + Game.shard.name
                    + ", destination is " + destShard);
            const mission: any = {
                func: "spawnCreepCressShard",
                data: {
                    flagName: flag.name,
                    spawnRoom: flag.getRoomName(),
                    // 目标就是用户放旗的位置，不是固定房间。
                    targetRoomName: flag.pos.roomName,
                    body: raBody,
                    role: FLAG_PREFIX,
                    tasks: [
                        UtilsTask.taskFlag(flag, FLAG_PREFIX, "registerRaL1"),
                        UtilsTask.taskData("moveCrossShardByPath", undefined, pathData),
                    ],
                },
            };
            if (flag.name.includes(FLAG_MARK_KEEPER) && Array.isArray(flag.memory.spawnRooms) && flag.memory.spawnRooms.length) {
                mission.data.keeperRooms = flag.memory.spawnRooms.slice(0, 8);
                mission.data.keeperBoosts = raBoost;
                if (watch) {
                    mission.data.keeperPriority = flag.memory.nodePriority || 1;
                    mission.data.tasks[0].nodeSlot = slot;
                    if (slot) mission.data.nodeSlot = slot;
                }
            }
            if (raBoost) mission.data.tasks.push(StationLab.generatorBoostResTask({ ...raBoost }, undefined, { requireFullT3: !!watch }).head());
            state.spawnTime = Game.time;
            state.taskId = ManagerCrossShard.addCrossShardRequest(originShard, mission);
        }
    },
    /**
     * 死队的旗该不该清掉（用户 2026-10-13 选 (a)：队伍死了任务即结束，不重生）。
     * 防抖：连续 3 次查不到（exec 每 3 tick 一次，约 9 tick）且距 spawnTime ≥10 tick 才算死；
     * _keeper 常驻队与带 taskId 的跨片队不清旗。返回 true 表示旗已删，调用方直接 return。
     */
    expireDeadTeamFlag(flag: any): any {
        const name: any = flag.memory.creepName;
        if (!name) return false;
        if (flag.name.indexOf(FLAG_MARK_KEEPER) >= 0) return false;
        if (flag.memory.taskId) return false;
        // 孵化中（Game.spawns 的 spawning 队列能查到占位名）按存活算：否则 150 tick
        // 孵化期一过、10 tick 宽限就 3 连 miss 误删旗。
        let spawningSomewhere = false;
        for (const sn in Game.spawns) {
            const spawning = (Game.spawns[sn] as any).spawning;
            if (spawning && spawning.name === name) {
                spawningSomewhere = true;
                break;
            }
        }
        if (Game.creeps[name] || spawningSomewhere
            || !flag.memory.spawnTime || Game.time - flag.memory.spawnTime < 10) {
            flag.memory.missingCnt = 0;
            return false;
        }
        flag.memory.missingCnt = (flag.memory.missingCnt || 0) + 1;
        if (flag.memory.missingCnt < 3) return false;
        flag.remove();
        return true;
    },
    /** 本片孵化：房间必须是自己的 8 级房且能强化，否则删旗/报警。 */
    execSpawn(flag: any, raBody: any, raBoost?: any): any {
        if (pro.expireDeadTeamFlag(flag)) return;
        if (!flag.memory.concatTime) flag.memory.concatTime = Game.map.getRoomLinearDistance(flag.pos.roomName, flag.getRoomName()) * 50;
        if (!flag.memory.creepName || (flag.name.indexOf(FLAG_MARK_KEEPER) >= 0 && flag.memory.spawnTime + 1450 - flag.memory.concatTime < Game.time)) {
            const roomName: any = flag.getRoomName();
            const room: any = Game.rooms[roomName];
            if (!room || !room.my || room.level < 8) {
                flag.remove();
                Logger.log("TeamRaL1", flag.getRoomName() + " 不是你的房间或没8级");
                return;
            }
            if (!StationLab.boostAble(room, raBoost)) {
                Logger.log("TeamRaL1", room.name + " 资源不足");
                return;
            }

            const task: any[] = [
                UtilsTask.taskFlag(flag, FLAG_PREFIX, "registerRaL1"),
            ];
            if (raBoost) task.push(StationLab.generatorBoostResTask(raBoost).head());
            // 占位：trySpawn 返回爬名后立即写 creepName——孵化约 150 tick，期间 Game.creeps
            // 还没有这只爬，没有占位会每 3 tick 重复排队（多 spawn 房能把 3 个 spawn 全排满）。
            const name: any = StationHive.trySpawn(room, "global", raBody, FLAG_PREFIX, task);
            if (name) flag.memory.creepName = name;
        }
    },
    /** 本地队伍跑批：按前缀分派体型，crossShard 旗走跨片那条路。 */
    exec(): void {
        if (global.taskDispatchThrottle !== false && Game.time % 3 !== 0) return;
        ManagerFlags.getFlagsByPrefix(FLAG_PREFIX).forEach((flag: any) => {
            if (flag.name.indexOf(FLAG_MARK_CROSS_SHARD) > 0)
                pro.execSpawnCrossShard(flag, pro.raBody1, pro.raBoost1());
            else
                pro.execSpawn(flag, pro.raBody1, pro.raBoost1());
        });
        ManagerFlags.getFlagsByPrefix("raL2").forEach((flag: any) => {
            if (flag.name.indexOf(FLAG_MARK_CROSS_SHARD) > 0)
                pro.execSpawnCrossShard(flag, pro.raBody2, pro.raBoost2());
            else
                pro.execSpawn(flag, pro.raBody2, pro.raBoost2());
        });
        ManagerFlags.getFlagsByPrefix("raL3").forEach((flag: any) => {
            if (flag.name.indexOf(FLAG_MARK_CROSS_SHARD) > 0)
                pro.execSpawnCrossShard(flag, pro.raBody3, pro.raBoost3());
            else
                pro.execSpawn(flag, pro.raBody3, pro.raBoost3());
        });
        ManagerFlags.getFlagsByPrefix("raL4").forEach((flag: any) => {
            if (flag.name.indexOf(FLAG_MARK_CROSS_SHARD) > 0)
                pro.execSpawnCrossShard(flag, pro.raBody4);
            else
                pro.execSpawn(flag, pro.raBody4);
        });
        ManagerFlags.getFlagsByPrefix("raL5").forEach((flag: any) => {
            if (flag.name.indexOf(FLAG_MARK_CROSS_SHARD) > 0)
                pro.execSpawnCrossShard(flag, pro.raBody5);
            else
                pro.execSpawn(flag, pro.raBody5);
        });
        ManagerFlags.getFlagsByPrefix("raL7").forEach((flag: any) => {
            if (flag.name.indexOf(FLAG_MARK_CROSS_SHARD) > 0)
                pro.execSpawnCrossShard(flag, pro.raBody3);
            else
                pro.execSpawn(flag, pro.raBody3);
        });
    },
    // 跨片 raL 旗放在目标分片上，派发只是往起始分片写请求，所以战斗暂停但
    // crossShard 开启的目标分片也必须继续跑。本地 raL 孵化仍留在 exec() 里。
    /** 只跑跨片那部分：战斗暂停的目标分片也要能派发。 */
    execCrossShard(): void {
        if (global.taskDispatchThrottle !== false && Game.time % 3 !== 0) return;
        const teams: any[] = [
            [FLAG_PREFIX, pro.raBody1, pro.raBoost1()],
            ["raL2", pro.raBody2, pro.raBoost2()],
            ["raL3", pro.raBody3, pro.raBoost3()],
            ["raL4", pro.raBody4, undefined],
            ["raL5", pro.raBody5, undefined],
            ["raL7", pro.raBody3, undefined],
        ];
        for (const [prefix, body, boost] of teams)
            ManagerFlags.getFlagsByPrefix(prefix).forEach((flag: any) => {
                if (flag.name.indexOf(FLAG_MARK_CROSS_SHARD) > 0)
                    pro.execSpawnCrossShard(flag, body, boost);
            });
    },
};

global.TeamRaL1 = pro;


// ── 跨片驻防（CrossShardGarrison）：W31N51 / shard2 ─────────────────────────
// 只在拥有起始/目标配置的两片开启。目的地决定安全模式，起始片负责孵化。
// 一次性侦察爬报告整个落地房（落点不保证）；战斗机单列行进，到塔区再摆 4 人 2x2，不追出该区。
// 现在另有 A1H1 门卫双人组（单列过传送门/窄门）、落地走廊与传送门驻点、守门人波次与撤退重建阶段。

/** 驻防方阵的默认锚点（塔区 41,35 一带）。 */
const GARRISON_DEFAULT_ANCHOR = { x: 41, y: 35 };
/** Memory 里驻防配置的键。 */
const GARRISON_MEMORY_KEY = "crossShardGarrisons";
/** 成员临期多少 tick 内就换新一波。 */
const GARRISON_REPLACE_TTL = 750;
/** 远程态势报告的最长有效期（毫秒/ticks 两种都用到）。 */
const GARRISON_PLAN_MAX_AGE = 150000;
/** 落地报告的最长有效期。 */
const GARRISON_LANDING_MAX_AGE = 90000;
/** Safe Mode 派发窗口上限。 */
const GARRISON_MAX_LEAD = 1000;
/** exec 的跑批间隔（每 10 tick 一次）。 */
const GARRISON_EXEC_INTERVAL = 10;
/** 方阵四个相对坐标；远程位 0/2 对着历史上观测到的北侧来路。 */
const GARRISON_OFFSETS: any[] = [[0, 0], [0, 1], [1, 0], [1, 1]];
function guardZone(room: any): any {
    const cfg = Memory.crossShardGarrisons?.[room?.name];
    if (!cfg || cfg.active === false || cfg.targetShard !== Game.shard.name) return;
    const z = cfg.safeZone || global.StationDefense?.specialConfig?.(room)?.safeZone;
    if (z && [z.minX, z.maxX, z.minY, z.maxY].every((n: any) => Number.isInteger(n) && n > 0 && n < 49)
        && z.minX <= z.maxX && z.minY <= z.maxY) return z;
}
/** 方阵寻路缓存：键 → {goalKey, path, tick}。 */
const garrisonTravelPaths: any = Object.create(null);
/** 集结点缓存：房名+任务 → {x,y,tick}。 */
const garrisonMusterCache: any = Object.create(null);

// A1H1 用单列穿过已验证的窄门；旧四人方阵过传送门时保持原体型（代码热重载也不例外）。
/** 该配置是否是 A1H1 双人组（单兵力小队）。 */
function gatePair(cfg: any): any {
    return cfg?.singleSquad === true;
}

/** 落地后第一只先让出落地通道，避免另一方穿越时互顶。 */
function garrisonClearRail(creep: any, partner?: any): any {
    // moveOuterBorder 可能在宽边上挑另一格出口；先落地的那只得在对方穿越时让开落地通道。
    const inside = creep.pos.nearPos(1).find((p: any) => !p.isBorder() && p.walkable(true));
    if (inside) return creep.move(creep.pos.getDirectionTo(inside));
    // 侦察爬或墙可能只留一条道，且被领队占着；两只一起挪，避免奶妈弹回对面。
    if (!partner || partner.fatigue || creep.fatigue || !creep.pos.isNearTo(partner)
        || partner.pos.isBorder()) return;
    const step = partner.pos.nearPos(1).find((p: any) => !p.isBorder() && p.walkable(true)
        && garrisonRange(p, creep) > 1);
    if (!step) return;
    partner.move(partner.pos.getDirectionTo(step));
    creep.move(creep.pos.getDirectionTo(partner));
    return undefined;
}

/** 保持双人组相邻；两只近战贴上来时优先向后缩一格，别让两只下一 tick 都再挨一下。 */
function retreatGatePair(front: any, medic: any, attackers: any): any {
    if (front.fatigue || medic.fatigue) return;
    const safety = (pos: any): any => Math.min(...attackers.map((c: any) => garrisonRange(pos, c)));
    const choices = (medic.pos.nearPos?.(1) || []).filter((p: any) => !p.isBorder() && p.walkable(true));
    choices.sort((a: any, b: any) => safety(b) - safety(a));
    const next = choices[0];
    if (!next || safety(next) < safety(medic) || safety(medic) < safety(front)) return;
    front.move(front.pos.getDirectionTo(medic));
    medic.move(medic.pos.getDirectionTo(next));
}

/** 传送门驻点是一条明确的落地走廊任务，绝不等于默许战斗单位进入无主房。 */
function portalPost(cfg: any): any {
    const p = cfg?.portalPost;
    return gatePair(cfg) && !!garrisonKeeperConfig(cfg) && !!p
        && Number.isInteger(p.x) && Number.isInteger(p.y) && p.x > 0 && p.x < 49 && p.y > 0 && p.y < 49
        && cfg.landingRoom === cfg.roomName && cfg.landingRoute?.length === 1
        && cfg.landingRoute[0] === cfg.roomName && cfg.originShard !== cfg.targetShard;
}

/** 该房是否仍是我们要守的房间（普通配置=自己的控制器；传送门驻点=落地房里的对向传送门还在）。 */
function guardRoom(room: any, cfg: any): any {
    if (!room) return false;
    if (!portalPost(cfg)) return !!room.controller?.my;
    if (room.controller || room.name !== cfg.roomName || Game.shard.name !== cfg.targetShard) return false;
    return room._guardPortalValid ??= room.getStructures().some((s: any) => s.structureType === "portal"
        && s.pos.x === cfg.portalPost.x && s.pos.y === cfg.portalPost.y
        && s.destination?.shard === cfg.originShard && s.destination?.room === cfg.path?.path?.[0]?.roomName);
}

/** 寻路代价回调：把传送门格标成不可走。 */
function avoidPortalTiles(room: any, name: any, matrix: any): any {
    if (name !== room.name) return false;
    for (const o of room.getStructures()) if (o.structureType === "portal") matrix.set(o.pos.x, o.pos.y, 255);
    return matrix;
}

// 房旗携带想要的编成。绝不改写已有波次的编成（包括在实验室里或在两片之间的爬）。
// 自己控制的房可以用同一任务照看它的最后一间中立进近房。受保护房仍是孵化/补员的键。
/** 该房是否是受保护房的「最后一间中立进近房」（门卫可以守在那里）。 */
function guardApproach(cfg: any, name: any): any {
    return !!name && gatePair(cfg) && !portalPost(cfg) && cfg.landingRoute?.[cfg.landingRoute.length - 2] === name
        && cfg.landingRoute[cfg.landingRoute.length - 1] === cfg.roomName && name !== cfg.roomName
        && !Game.rooms[name]?.controller;
}
/** 门卫当前应驻守的房名（门旗放在中立进近房时就是那间房，否则是受保护房）。 */
function guardPostRoom(cfg: any): any {
    const p: any = Game.flags?.[guardFlagName(cfg)]?.pos;
    return p && p.x > 0 && p.x < 49 && p.y > 0 && p.y < 49 && guardApproach(cfg, p.roomName)
        ? p.roomName : cfg.roomName;
}
/** 该房是否是这套配置当前有效的门卫驻点。 */
function validGuardPost(room: any, cfg: any): any {
    return room && room.name === guardPostRoom(cfg) && (room.name === cfg.roomName
        ? guardRoom(room, cfg) : Game.rooms[cfg.roomName]?.controller?.my);
}

/** 选门卫旗名与编成：按后缀旗序 1A1H→2A2H→InRoomA1H1Team→A1H1Team→A2H2Team，冲突/无旗则回退。 */
function guardOrder(cfg: any): any {
    const base = cfg.guardFlag || "crossShardGuard_" + cfg.roomName;
    const valid = (name: any): any => {
        const p: any = Game.flags?.[name]?.pos;
        return (p?.roomName === cfg.roomName || guardApproach(cfg, p?.roomName)) && p.x > 0 && p.x < 49 && p.y > 0 && p.y < 49;
    };
    const orders: any[] = portalPost(cfg) || !gatePair(cfg) ? [] : [
        ["1A1H", "A1H1"], ["2A2H", "A2H2"], ["InRoomA1H1Team", "A1H1"], ["A1H1Team", "A1H1"], ["A2H2Team", "A2H2"]
    ].filter(([suffix]: any) => valid(base + "_" + suffix));
    const conflict = new Set<any>(orders.map((o: any) => o[1])).size > 1;
    if (orders.length && !conflict) return { name: base + "_" + orders[0][0], formation: orders[0][1] };
    const recovery = cfg.recoveryImpact;
    const after = Number.isInteger(recovery) && Game.shard.name === cfg.targetShard && Game.time > recovery;
    // A vanished size flag must not reactivate a historical post-impact
    // quartet once the colony has its own core and no relief operation.
    // Keep explicit orders, including a plain recovery flag, authoritative.
    const home: any = after && Game.rooms[cfg.roomName];
    const recovered = home?.controller?.my && home.storage?.my && home.terminal?.my
        && home.spawn?.length && home.tower?.length && !Memory.crossShardBuilds?.[cfg.roomName];
    const quartet = after && (!recovered || valid(base) || conflict || !gatePair(cfg));
    return { name: base, formation: quartet ? "A2H2" : "A1H1", conflict };
}

// 两支近战双人组共用一波四个座位，但在一格宽的通道里按列（前-后）行进。
// 旧 2x2 远程方阵沿用原逻辑。
/** 该任务是否按 A1H1/A2H2 门卫列队逻辑（单列行进）行动。 */
function gateColumn(t: any): any {
    return t?.formation === "A1H1" || t?.formation === "A2H2" && t.gateColumn === true;
}
/** A2H2 后排（slot>=2）的列键带 :rear 后缀。 */
function columnKey(t: any): any { return t.slot >= 2 ? t.wave + ":rear" : t.wave; }
function hasGuardFlag(cfg: any): any {
    if (!cfg || !Game.flags) return false;
    const base = cfg.guardFlag || "crossShardGuard_" + cfg.roomName;
    const selected = Game.flags[guardFlagName(cfg)];
    if (selected?.memory?.noRespawn) return false;
    if (Game.flags[base]) return true;
    return ["1A1H", "2A2H", "InRoomA1H1Team", "A1H1Team", "A2H2Team"]
        .some((s: any) => !!Game.flags[base + "_" + s]);
}
/** 当前门卫旗名（guardOrder.name）。 */
function guardFlagName(cfg: any): any { return guardOrder(cfg).name; }
/** 取目标片里有效门卫驻点上的门旗位置。 */
function guardFlag(room: any, cfg: any): any {
    if (!cfg || !Game.shard || cfg.targetShard !== Game.shard.name || !validGuardPost(room, cfg) || cfg.active === false) return;
    const name = guardFlagName(cfg);
    const flag: any = Game.flags?.[name];
    const p: any = flag?.pos;
    if (p?.roomName === room.name && p.x >= 1 && p.x <= 48 && p.y >= 1 && p.y <= 48) return p;
}

/** 没有门旗时的默认门卫岗：入口内侧格 → keeper → entryAnchor → anchor，坐标夹到 1..48。 */
function defaultGuardPost(room: any, cfg: any): any {
    const entry = garrisonEntryTile(cfg.entryGate);
    const anchor = entry || cfg.keeper || cfg.entryAnchor || cfg.anchor;
    if (!anchor) return;
    const clamp = (n: any): any => Math.min(48, Math.max(1, n));
    return new RoomPosition(clamp(anchor.x), clamp(anchor.y), room.name);
}

// 给同波次预留互不重叠的座位。避开工人、哨兵、工地、已占格与其他波次经过的路线。
/** 为一组波次分配门卫座位（前-奶成对）；结果按房缓存。 */
function pairPosts(room: any, cfg: any, groups: any): any {
    const external = room.name !== cfg.roomName;
    const cache = external && (room._approachSeats ||= new Map());
    const prev = external ? cache.get(cfg.roomName) : room._pairPosts;
    if (prev) return prev;
    const seats: any = new Map();
    if (external) cache.set(cfg.roomName, seats);
    else room._pairPosts = seats;
    const flag = guardFlag(room, cfg);
    const point = flag || defaultGuardPost(room, cfg);
    if (!point || !groups.size || !room.getTerrain) return seats;
    const terrain = room.getTerrain(); const occupied: any = new Map(); const obstacles: any = new Set<any>(); const roads: any = new Set<any>();
    const key = (p: any): any => 50 * p.y + p.x;
    for (const o of room.find(FIND_CREEPS)) occupied.set(key(o.pos), o.name);
    for (const o of room.find(FIND_POWER_CREEPS)) occupied.set(key(o.pos), o.name);
    for (const o of room.getStructures()) {
        if (o.structureType === "road") roads.add(key(o.pos));
        else if (o.structureType === "portal" || o.structureType === "container" ||
            OBSTACLE_OBJECT_TYPES.includes(o.structureType) ||
            (o.structureType === "rampart" && !o.my && !o.isPublic)) obstacles.add(key(o.pos));
    }
    for (const o of room.find(FIND_MY_CONSTRUCTION_SITES)) obstacles.add(key(o.pos));
    for (const o of room.find(FIND_SOURCES)) obstacles.add(key(o.pos));
    if (room.controller?.pos) obstacles.add(key(room.controller.pos));
    const inside: any = external ? { x: 25, y: 25 } : cfg.anchor || room.storage?.pos || { x: 25, y: 25 };
    // 按整波排序。第二列先到就在旗外等，把旗点及紧邻格留给先导列。
    const ready = (crew: any): any => crew?.every((c: any, i: number) => c && garrisonBodyReady(c, i)) && crew[0].pos.isNearTo(crew[1]);
    const waves: any = new Set<any>([...groups.keys()].map((k: any) => Number(String(k).split(":")[0])));
    const byAge = [...waves].map((wave: any) => {
        const lead = groups.get(wave); const rear = groups.get(wave + ":rear");
        const full = ready(lead) && (!lead[0].memory?.tasks?.some((t: any) => t.gateColumn) || ready(rear));
        const near = full && lead.every((c: any) => garrisonRange(c, point) <= 4)
            && (!lead[0].memory?.tasks?.some((t: any) => t.gateColumn) || rear.every((c: any) => garrisonRange(c, point) <= 4));
        const superseded = Number.isInteger(cfg.recoveryImpact) && Game.time > cfg.recoveryImpact
            && guardOrder(cfg).formation === "A2H2" && !lead?.[0]?.memory?.tasks?.some((t: any) => t.gateColumn);
        const retiring = near && (superseded || [...lead, ...(rear || [])].some((c: any) => c?.ticksToLive <= 65));
        return { wave, full: !!full, priority: near && !retiring };
    }).sort((a: any, b: any) => Number(b.full) - Number(a.full) || Number(!!b.priority) - Number(!!a.priority) || a.wave - b.wave);
    let assigned = false;
    for (const { wave: id } of byAge) for (const wave of [id, id + ":rear"]) {
        const crew = groups.get(wave);
        if (!crew?.[0] || !crew[1]) continue;
        const rear = wave !== id && seats.get(id)?.primary;
        const primary = wave === id && !assigned;
        const legal = (p: any): any => p.x > 0 && p.x < 49 && p.y > 0 && p.y < 49
            && !(terrain.get(p.x, p.y) & TERRAIN_MASK_WALL) && !obstacles.has(key(p))
            && (!occupied.has(key(p)) || crew.some((c: any) => c.name === occupied.get(key(p))));
        const rank = (p: any, center: any): any => garrisonRange(p, center) * 100 + Number(roads.has(key(p))) * 12
            + garrisonRange(p, inside) * 2 + Math.abs(p.x - inside.x) + Math.abs(p.y - inside.y)
            + Math.abs(p.x - center.x) + Math.abs(p.y - center.y);
        const around = (center: any, radius: any): any => {
            const positions: any[] = [];
            for (let dx = -radius; dx <= radius; dx++) for (let dy = -radius; dy <= radius; dy++) {
                const p = { x: center.x + dx, y: center.y + dy };
                if (legal(p)) positions.push(p);
            }
            return positions.sort((a: any, b: any) => rank(a, center) - rank(b, center));
        };
        const fronts = around(point, 3);
        if (rear) {
            // 让两只攻击手贴着同一条边。旗靠门时优先选能罩住真正入口的那一格。
            const gate = garrisonEntryTile(cfg.entryGate);
            const side = (p: any): any => Math.min(p.x, 49 - p.x, p.y, 49 - p.y);
            const score = (p: any): any => Number(side(point) === 1 && side(p) !== 1) * 10
                + (gate && garrisonRange(point, gate) <= 2 ? garrisonRange(p, gate) : 0);
            // Prefer the occupied front on ties to avoid swapping a
            // settled pair. An entrance-facing tile still wins.
            fronts.sort((a: any, b: any) => score(a) - score(b)
                || Number(garrisonRange(b, crew[0]) === 0) - Number(garrisonRange(a, crew[0]) === 0));
        }
        for (const front of fronts) {
            if (rear && garrisonRange(front, point) !== 1) continue;
            if (!primary && !rear && garrisonRange(front, point) < 2) continue;
            const options = around(front, 1).filter((p: any) => key(p) !== key(front)
                && (primary || garrisonRange(p, point) > 0)
                && (!rear || garrisonRange(p, point) <= 1));
            // Keep an existing legal rear seat within direct healing range
            // of both fronts. Repathing around the occupied flag otherwise
            // competes with the pair's mandatory adjacency every other tick.
            const medic = (rear && garrisonRange(crew[0], front) === 0
                && options.find((p: any) => garrisonRange(p, crew[1]) === 0)) || options[0];
            if (!medic) continue;
            if (primary) assigned = true;
            obstacles.add(key(front)); obstacles.add(key(medic));
            seats.set(wave, {
                front: new RoomPosition(front.x, front.y, room.name),
                medic: new RoomPosition(medic.x, medic.y, room.name), primary,
            });
            break;
        }
    }
    return seats;
}

// 跨片传送门会把落地位置打散。两只分开时：先避开近战接触、给奶妈预疗，再从两端靠拢。
function regroupLanding(creep: any, partner: any, room: any): any {
    const healer = creep.getActiveBodyparts(HEAL) > 0;
    const threats = garrisonHostiles(room).filter((c: any) => garrisonArmed(c) && garrisonRange(creep, c) <= 5);
    if (healer) {
        if (partner && partner.hits < creep.hits && garrisonRange(creep, partner) <= 3
            && !threats.some((c: any) => garrisonRange(c, creep) <= 1)) creep.rangedHeal(partner);
        else creep.heal(creep);
    }
    if (!healer && creep.getActiveBodyparts(ATTACK) > 0) {
        const exposed = threats.find((e: any) => garrisonRange(creep, e) <= 1 && !e.getActiveBodyparts(ATTACK));
        if (exposed) creep.attack(exposed);
    }
    if (creep.fatigue) return;
    if (threats.length) {
        const portals = room.getStructures().filter((o: any) => o.structureType === "portal");
        const score = (p: any): any => {
            const safety = Math.min(...threats.map((c: any) => garrisonRange(p, c) - (c.getActiveBodyparts(RANGED_ATTACK) ? 3 : 1)));
            return Math.min(2, safety) * 100 - (partner ? garrisonRange(p, partner) : 0);
        };
        const choices = creep.pos.nearPos(1).filter((p: any) => !p.isBorder() && p.walkable(true)
            && !portals.some((o: any) => garrisonRange(p, o) === 0));
        choices.sort((a: any, b: any) => score(b) - score(a));
        if (choices.length && score(choices[0]) > score(creep)) creep.move(creep.pos.getDirectionTo(choices[0]));
        return;
    }
    if (partner && (healer || garrisonRange(creep, partner) > 2)) {
        const move = creep.originMoveTo || creep.moveTo;
        move.call(creep, partner, {
            range: 1, maxRooms: 1, ignoreCreeps: false, reusePath: 0,
            costCallback: (name: any, matrix: any): any => avoidPortalTiles(room, name, matrix),
        });
    } else if (creep.pos.isBorder()) garrisonClearRail(creep);
}

// 只统计对同一个奶妈连续、成功的近战意图。哪怕只有 1 点净伤害也说明换血在推进。
/** 门卫近战是否卡在一个被持续治疗的敌人身上；返回该目标或 undefined。 */
function stalledHealer(front: any, medic: any, enemies: any): any {
    const m = front.memory; const last = m?.guardStrike;
    if (!last) return;
    const target = enemies.find((c: any) => c.id === last.id);
    if (!target || target.getActiveBodyparts(ATTACK) || target.hits < last.hits
        || last.attack !== front.getActiveBodyparts(ATTACK)
        || last.ranged !== medic.getActiveBodyparts(RANGED_ATTACK)
        || last.heal !== target.getActiveBodyparts(HEAL)
        || last.support !== enemies.filter((c: any) => c !== target && garrisonRange(c, target) <= 3 && c.getActiveBodyparts(HEAL)).length) {
        delete m.guardStrike;
        return;
    }
    if (last.until > Game.time) return target;
    if (last.tick !== Game.time - 1) { delete m.guardStrike; return; }
    if (++last.flat >= 5) {
        last.until = Game.time + 30;
        return target;
    }
    return undefined;
}

// Compare the worst simultaneous melee exchange, including both hit-backs.
// A losing front can still retaliate passively without initiating a second hit.
function gateTradeSafe(front: any, medic: any, target: any, enemies: any): any {
    if (!target.body?.length || !front.body?.length) return false;
    const own = garrisonPower(front, ATTACK, "attack", 30);
    const counter = garrisonPower(target, ATTACK, "attack", 30);
    // Evaluate a retreating target as if it turns and attacks on contact.
    const incoming = garrisonIncoming(front, enemies) + counter * (garrisonRange(front, target) <= 1 ? 1 : 2);
    const heal = garrisonPower(medic, HEAL, "heal", 12);
    const loss = Math.max(0, Math.ceil(garrisonDamageAfterTough(front, incoming)) - heal);
    if (loss >= front.hits) return false;
    if (!loss) return true;
    const support = enemies.reduce((n: any, c: any) => {
        const d = garrisonRange(target, c);
        return n + (d <= 3 ? garrisonPower(c, HEAL, d <= 1 ? "heal" : "rangedHeal", d <= 1 ? 12 : 4) : 0);
    }, 0);
    const shot = garrisonPower(medic, RANGED_ATTACK, "rangedAttack", 10);
    const dealt = Math.floor(garrisonDamageAfterTough(target, 2 * own + shot)) - support;
    return dealt * front.hits > loss * target.hits;
}

// With no hostiles, let the medic lead so the point unit cannot block
// direct healing. Only the primary home pair may leave its post for aid.
function gateFieldAid(room: any, front: any, medic: any): any {
    const patients: any[] = room.find(FIND_CREEPS).filter((c: any) => c !== front && c !== medic && !c.spawning
        && c.hits > 0 && c.hits < c.hitsMax && !c.pos.isBorder?.());
    if (!patients.length || (typeof FIND_HOSTILE_POWER_CREEPS !== "undefined" && room.find(FIND_HOSTILE_POWER_CREEPS).length)) return false;
    // Room.getHostileCreeps has already excluded whitelisted allies.
    // The caller checks that list before entering this branch.
    patients.sort((a: any, b: any) => a.hits / a.hitsMax - b.hits / b.hitsMax || garrisonRange(medic, a) - garrisonRange(medic, b));
    const patient = patients[0]; const range = garrisonRange(medic, patient);
    if (range <= 1) medic.heal(patient);
    else if (range <= 3) medic.rangedHeal(patient);
    if (range > 1 && !front.fatigue && !medic.fatigue) {
        const move = medic.originMoveTo || medic.moveTo;
        const rc = move.call(medic, patient.pos, { range: 1, maxRooms: 1, reusePath: 2, ignoreCreeps: false,
            costCallback: (name: any, matrix: any): any => avoidPortalTiles(room, name, matrix) });
        if (rc === OK) front.move(front.pos.getDirectionTo(medic.pos));
    }
    return true;
}

// During handover, both adjacent pairs can break a healer neither can
// dent alone. Restrict joint pursuit to the defended home, never a portal.
function jointGateTarget(room: any, cfg: any, visible: any): any {
    if (!room.controller?.my || room.name !== cfg?.roomName || !gatePair(cfg) || portalPost(cfg)
        || !visible.length || !room._gatePairs || room._gatePairs.size < 2) return;
    if (room._jointGateFocus !== undefined && room._jointGateFocus !== null) return room._jointGateFocus || undefined;
    const pairs: any[] = [...room._gatePairs.values()].filter(([a, h]: any) => a && h && a.pos.isNearTo(h)
        && a.getActiveBodyparts(ATTACK) && h.getActiveBodyparts(HEAL)
        && a.hits >= a.hitsMax * 0.8 && h.hits >= h.hitsMax * 0.8);
    if (pairs.length < 2 || visible.some((c: any) => c.getActiveBodyparts(ATTACK))) return;
    let target; let best = Infinity;
    for (const c of visible) {
        if (!c.getActiveBodyparts(HEAL) && !c.getActiveBodyparts(RANGED_ATTACK)) continue;
        const distances = pairs.map(([a]: any) => garrisonRange(a, c)).sort((a: any, b: any) => a - b);
        const score = distances[1] * 2 + distances[0] + c.hits / c.hitsMax
            - (c.getActiveBodyparts(RANGED_ATTACK) ? 5 : 0)
            - (pairs.some(([a]: any) => a.memory?.guardFocus === c.id) ? 3 : 0);
        if (score < best) { target = c; best = score; }
    }
    room._jointGateFocus = target || false;
    return target;
}

function disabledFighter(c: any): any {
    return c.hits < c.hitsMax && !garrisonArmed(c) && !c.getActiveBodyparts(HEAL)
        && c.body?.some((p: any) => p.type === ATTACK || p.type === RANGED_ATTACK || p.type === HEAL);
}

// Only a replacement wave may escort. The posted pair never goes out to fetch workers.
function escortBuilders(cfg: any, portal: any): any {
    const cache: any = ((Game as any)._escortBuilders ||= {});
    return cache[cfg.roomName] ||= Object.values(Game.creeps).filter((c: any) => {
        const m = c.memory;
        if (m?.role !== "crossShardBuilder") return false;
        const t = m.tasks?.at(-1); const p = t?.path?.[0];
        return (m.crossShardBuildRoom || m.roomName) === cfg.roomName
            && !c.spawning && c.ticksToLive > 180 && t?.taskName === "moveCrossShardByPath"
            && t.path?.length === 1 && p?.shard === cfg.originShard && garrisonRange(p, portal) === 0;
    });
}

// Only a complete, same-wave pair actually in the destination covers
// the handoff. TTL travels with a creep; shard clocks cannot be subtracted.
function postedPairLife(cfg: any): any {
    const waves: any = new Map();
    for (const [slot, name, ttl, duty, wave, landed] of cfg.remote?.members || []) {
        if (wave === cfg.wave || !(landed || duty) || ![0, 1].includes(slot) || !(ttl > 0)) continue;
        if (!waves.has(wave)) waves.set(wave, []);
        waves.get(wave)[slot] = { name, ttl };
    }
    let life = 0;
    for (const [a, h] of waves.values()) if (a && h && a.name !== h.name)
        life = Math.max(life, Math.min(a.ttl, h.ttl));
    return life;
}

function escortManifest(api: any, cfg: any, pair: any, portal: any): any {
    if (!cfg.remote?.escort || cfg.remote.flagConflict || cfg.formation !== "A1H1") return true;
    const reserve = 150 + 50 * Math.max(0, (cfg.landingRoute?.length || 3) - 3);
    // Allow for stale telemetry without comparing two shards' tick counters.
    const age = Math.max(0, Date.now() - (cfg.remote.observedAt || 0));
    const slack = postedPairLife(cfg) - reserve - Math.ceil(age / 3000);
    // Urgency limits waiting for stragglers, never drops ready workers.
    const candidates: any[] = escortBuilders(cfg, portal);
    if (!candidates.length) return true;
    const nearby: any[] = candidates.filter((c: any) => garrisonRange(c, portal) <= 6)
        .sort((a: any, b: any) => garrisonRange(a, portal) - garrisonRange(b, portal));
    const start: any = cfg.portalStage.escortWait ??= Game.time;
    if (nearby.length < 2 && nearby.length < candidates.length &&
        Game.time - start < Math.min(100, Math.max(0, slack)) && pair.every((c: any) => c.ticksToLive > 400)) return false;
    const names: any[] = nearby.slice(0, 4).map((c: any) => c.name);
    if (names.length) {
        const manifest = { wave: cfg.wave, guards: pair.map((c: any) => c.name), workers: names };
        for (const c of pair) api.spec(c).escort = manifest;
        cfg.portalStage.manifest = manifest;
    }
    return true;
}

// Keep every room transition on a single exit. Civilians aim for the exit,
// not the attacker: turning to screen a flank must not reverse the column.
function escortBounds(matrix: any, goal: any, range: any): any {
    for (let i = 0; i < 50; i++) {
        if (range || goal.x !== i || goal.y !== 0) matrix.set(i, 0, 255);
        if (range || goal.x !== i || goal.y !== 49) matrix.set(i, 49, 255);
        if (range || goal.x !== 0 || goal.y !== i) matrix.set(0, i, 255);
        if (range || goal.x !== 49 || goal.y !== i) matrix.set(49, i, 255);
    }
}

function escortInward(c: any): any {
    const { x, y, roomName } = c.pos;
    const clamp = (n: any): any => Math.max(4, Math.min(45, n));
    escortMove(c, new RoomPosition(clamp(x), clamp(y), roomName), 1);
}

function escortMove(c: any, goal: any, range: any, foes: any = []): any {
    if (c.fatigue || garrisonRange(c, goal) <= range) return;
    const move = c.originMoveTo || c.moveTo;
    return move.call(c, goal, { range, maxRooms: 1, reusePath: 0, ignoreCreeps: false,
        costCallback: (name: any, matrix: any): any => {
            if (name !== c.room.name) return false;
            avoidPortalTiles(c.room, name, matrix);
            escortBounds(matrix, goal, range);
            for (const e of foes) {
                const radius = e.getActiveBodyparts(RANGED_ATTACK) ? 3 : 1;
                for (let x = Math.max(0, e.pos.x - radius - 1); x <= Math.min(49, e.pos.x + radius + 1); x++)
                    for (let y = Math.max(0, e.pos.y - radius - 1); y <= Math.min(49, e.pos.y + radius + 1); y++) {
                        const cost = garrisonRange(e, { x, y }) <= radius ? 255 : 35;
                        matrix.set(x, y, Math.max(matrix.get(x, y), cost));
                    }
            }
            return matrix;
        } });
}

function escortCover(pair: any, workers: any, foes: any, goal: any, hold: any): any {
    const [a, h] = pair;
    const near = (x: any, y: any): any => garrisonRange(x, y);
    const hurt = [a, h, ...workers].filter((c: any) => c.hits < c.hitsMax && near(h, c) <= 3)
        .sort((x: any, y: any) => x.hits / x.hitsMax - y.hits / y.hitsMax)[0];
    const inContact = foes.some((e: any) => near(a, e) <= 1 && e.getActiveBodyparts(ATTACK));
    const patient = inContact && near(a, h) <= 1 ? a : hurt || (near(a, h) <= 1 ? a : h);
    if (near(h, patient) <= 1) h.heal(patient);
    else h.rangedHeal(patient);
    const adjacent = foes.find((e: any) => near(a, e) <= 1);
    const shot = foes.find((e: any) => near(h, e) <= 3);
    if (shot) h.rangedAttack(shot);
    if (adjacent && (!adjacent.getActiveBodyparts(ATTACK) ||
        near(a, h) <= 1 && gateTradeSafe(a, h, adjacent, foes))) a.attack(adjacent);
    if (near(a, h) > 1) {
        escortMove(h, a.pos, 1);
        if (a.pos.isBorder()) garrisonClearRail(a, h);
        return;
    }
    if (h.pos.isBorder()) garrisonClearRail(h, a);
    if (a.fatigue || h.fatigue) return;
    let screen; let dist = 8;
    for (const w of workers) for (const e of foes) {
        const d = near(w, e);
        if (d >= dist) continue;
        dist = d;
        // Interpose one tile toward the nearest threat, including behind the tail.
        screen = new RoomPosition(Math.max(1, Math.min(48, w.pos.x + Math.sign(e.pos.x - w.pos.x))),
            Math.max(1, Math.min(48, w.pos.y + Math.sign(e.pos.y - w.pos.y))), w.room.name);
    }
    if (a.pos.isBorder()) return garrisonClearRail(a, h);
    // When the entire column is at a gate, stop shadowing a distant
    // pursuer and open the crossing. Never walk into a wall to interpose.
    if (screen && (a.room.getTerrain().get(screen.x, screen.y) === TERRAIN_MASK_WALL ||
        goal && dist > 3 && near(a, goal) <= 2 && !hold && goal.isBorder?.())) screen = undefined;
    const target = screen || goal;
    if ((!screen && hold) || !target || near(a, target) === 0) return;
    if (near(h, target) === 0) a.move(a.pos.getDirectionTo(h));
    else escortMove(a, target, 0);
    if (!h.pos.isBorder()) h.move(h.pos.getDirectionTo(a));
}

function escortStep(api: any, cfg: any, task: any): any {
    const m = task.escort;
    if (!m || task.formation !== "A1H1" || m.wave !== task.wave || !gatePair(cfg)) return false;
    const route = task.landingRoute; const home = Game.rooms[cfg.roomName];
    const pair = m.guards.map((n: any) => Game.creeps[n]);
    const report = (ready: any): any => ManagerCrossShard.addCrossShardRequest(cfg.originShard, {
        func: "crossShardEscortReady", data: { roomName: cfg.roomName, targetShard: cfg.targetShard,
            observedAt: Date.now(), wave: task.wave, ready, guards: m.guards }
    }, "escort:" + cfg.roomName + ":" + task.wave + ":" + Game.time + ":" + Number(ready));
    const finish = (): any => {
        if (cfg.escort?.wave === m.wave && cfg.escort.ready && !cfg.escort.departed) report(false);
        for (const c of pair) if (c && api.spec(c)?.wave === m.wave) delete api.spec(c).escort;
        if (cfg.escort?.wave === m.wave) delete cfg.escort;
        return false;
    };
    if (!cfg.active || !home?.controller?.my || guardPostRoom(cfg) !== home.name ||
        guardOrder(cfg).conflict || guardOrder(cfg).formation !== "A1H1" ||
        !route?.length || route.join() !== cfg.landingRoute?.join()) return finish();
    let state = cfg.escort;
    if (state && state.wave !== m.wave && state.guards.some((n: any) => Game.creeps[n])) return finish();
    if (!state || state.wave !== m.wave) state = cfg.escort = { ...m, start: Game.time };
    if (state.acted === Game.time) return true;
    const [a, h] = pair;
    if (pair.some((c: any, i: any) => !c || api.spec(c)?.wave !== task.wave || api.spec(c)?.slot !== i
        || c.lastTask()?.taskName !== "crossShardGarrison")) {
        if (Game.time - state.start > 20 || state.ready) return finish();
        for (const c of pair) if (c) regroupLanding(c, undefined, c.room);
        return true;
    }
    if (pair.some((c: any) => c.ticksToLive < 90) || Game.time - state.start > 300) return finish();
    const builders = m.workers.map((n: any) => Game.creeps[n]).filter((c: any) => c?.memory.role === "crossShardBuilder"
        && (c.memory.crossShardBuildRoom || c.memory.roomName) === cfg.roomName);
    const waiting = builders.filter((c: any) => c.room !== home);
    const settling = builders.filter((c: any) => c.room === home && Math.min(c.pos.x, c.pos.y, 49 - c.pos.x, 49 - c.pos.y) < 2);
    for (const c of settling) escortInward(c);
    const landing = Game.rooms[route[0]];
    if (!state.departed) {
        // A portal can deposit both guards against the same border. Move
        // inward first, and recover the exact adjacent room after a bounce.
        const misplaced = pair.filter((c: any) => c.room.name !== route[0]);
        if (misplaced.length && Game.time - state.start < 45) {
            state.acted = Game.time;
            if (state.ready) { state.ready = false; report(false); }
            for (const c of misplaced) {
                const dir = Game.map.findExit(c.room.name, route[0]);
                if (dir > 0 && !c.room.controller?.my) garrisonTravel(c, route[0]);
            }
            return true;
        }
        const edge = pair.filter((c: any) => Math.min(c.pos.x, c.pos.y, 49 - c.pos.x, 49 - c.pos.y) < 2);
        if (edge.length && Game.time - state.start < 45) {
            state.acted = Game.time;
            if (state.ready) { state.ready = false; report(false); }
            for (const c of edge) escortInward(c);
            return true;
        }
        const ready = !!landing && pair.every((c: any, i: any) => c.room === landing && garrisonBodyReady(c, i))
            && garrisonRange(a, h) <= 2 && garrisonLandingClear(landing);
        const onPost = api.units(cfg.roomName).filter((c: any) => c.room === home && !c.spawning && !c.pos.isBorder?.() && api.spec(c).wave !== m.wave
            && api.spec(c).taskName === "crossShardGarrison" && api.spec(c).formation === "A1H1");
        const life = postedPairLife({ wave: m.wave, remote: { members: onPost.map((c: any) => {
            const t = api.spec(c); return [t.slot, c.name, c.ticksToLive, true, t.wave, true];
        }) } });
        // Four workers cross one at a time. Start the transfer window
        // only once both guards are together and the landing is safe.
        if (ready && !state.ready) state.openedAt = Game.time;
        const elapsed = Game.time - (state.openedAt ?? state.start);
        const timeout = Math.min(55, Math.max(16 + 6 * m.workers.length, life - 110));
        if (elapsed >= timeout && !ready) return finish();
        if (elapsed < timeout && (ready !== state.ready || Game.time - state.sent >= 5)) {
            state.sent = Game.time; state.ready = ready;
            report(ready);
        }
        if (elapsed < timeout && (!ready || builders.length < m.workers.length)) {
            state.acted = Game.time;
            if (!ready) {
                if (landing && pair.every((c: any) => c.room === landing) && !garrisonLandingClear(landing))
                    runGatePair(landing, pair, cfg);
                else for (const c of pair) regroupLanding(c, c === a ? h : a, c.room);
            } else {
                h.heal(garrisonRange(a, h) <= 1 ? a : h);
                if (garrisonRange(a, h) > 1) escortMove(h, a.pos, 1);
            }
            for (const c of waiting) if (c.room === a.room) escortMove(c, h.pos, 2);
            return true;
        }
        state.departed = true;
        report(false);
    }
    if (!waiting.length) {
        if (!settling.length) return finish();
        state.acted = Game.time;
        if (a.room === home && h.room === home) escortCover(pair, settling, garrisonHostiles(home).filter(garrisonArmed), null, true);
        return true;
    }
    const index = Math.min(...waiting.map((w: any) => route.indexOf(w.room.name)));
    if (index < 0 || pair.some((c: any) => ![index, index + 1].includes(route.indexOf(c.room.name)))) return finish();
    const room = Game.rooms[route[index]]; const next = route[index + 1]; const dest = Game.rooms[next];
    const workers = waiting.filter((c: any) => c.room === room);
    const foes = garrisonHostiles(room).filter(garrisonArmed);
    const ahead = pair.filter((c: any) => c.room === dest);
    state.acted = Game.time;
    if (state.leg !== index) { state.leg = index; delete state.exit; }
    if (!state.exit) {
        const gate = next === home.name ? cfg.entryGate : cfg.landingExits?.[room.name];
        const dir: any = Game.map.findExit(room.name, next);
        const bypass = dest && dest !== home && !garrisonLandingClear(dest) && guardBypass(room, next, task, a);
        const unsafe = (p: any): any => foes.some((e: any) => garrisonRange(e, p) <= (e.getActiveBodyparts(RANGED_ATTACK) ? 5 : 3));
        const alternate = next === home.name && gate && unsafe(gate) && dir > 0 && room.find(dir).filter((p: any) => {
            const entry = garrisonEntryTile(p);
            return entry && !unsafe(p) && !garrisonHostiles(home).some((e: any) => garrisonArmed(e) && garrisonRange(e, entry) <= 4)
                && !(home.getTerrain().get(Math.max(1, Math.min(48, entry.x)), Math.max(1, Math.min(48, entry.y))) & TERRAIN_MASK_WALL);
        }).sort((x: any, y: any) => garrisonRange(x, a) - garrisonRange(y, a))[0];
        const exit = bypass || alternate || gate || (dir > 0 && a.pos.findClosestByPath(dir, { ignoreCreeps: true }));
        if (!exit) return true;
        state.exit = { x: exit.x, y: exit.y };
    }
    const exit = new RoomPosition(state.exit.x, state.exit.y, room.name);
    const entry = garrisonEntryTile(exit);
    if (!entry) return finish();
    const inside = new RoomPosition(Math.max(3, Math.min(46, entry.x)), Math.max(3, Math.min(46, entry.y)), next);
    const destFoes = dest ? garrisonHostiles(dest).filter(garrisonArmed) : [];
    const danger = dest && (dest.find(FIND_HOSTILE_POWER_CREEPS).length || dest !== home &&
        (dest.controller?.owner || dest.find(FIND_HOSTILE_STRUCTURES).some((s: any) => s.structureType === STRUCTURE_TOWER)));
    const nearExit = workers.every((w: any) => garrisonRange(w, exit) <= workers.length + 3);
    if (!ahead.length) {
        const far = workers.some((c: any) => garrisonRange(c, exit) > garrisonRange(a, exit)
            && Math.min(garrisonRange(c, h), garrisonRange(c, a)) > workers.length + 2);
        const hold = far || garrisonRange(a, exit) <= 1 && (!nearExit || danger || garrisonRange(a, h) > 1);
        escortCover(pair, workers, foes, exit, hold);
    } else if (ahead.length === 1) {
        const lead = ahead[0]; const tail = lead === a ? h : a;
        const contact = destFoes.find((e: any) => garrisonRange(lead, e) <= 1 && !e.getActiveBodyparts(ATTACK));
        if (contact && lead === a) a.attack(contact);
        if (lead.pos.isBorder()) garrisonClearRail(lead);
        else escortMove(lead, inside, 1);
        if (tail === h) h.heal(h);
        garrisonTravel(tail, next, exit);
    } else {
        const entered = waiting.filter((c: any) => c.room === dest);
        escortCover(pair, [...entered, { pos: new RoomPosition(entry.x, entry.y, next), room: dest }], destFoes, inside, false);
    }
    const coveredHome = dest === home && !danger && !destFoes.length && !ahead.length && nearExit
        && pair.every((c: any) => garrisonRange(c, exit) <= 6) && api.keeperStatus(home)?.ready;
    const cross = coveredHome || ahead.length === 2 && !danger && pair.every((c: any) => garrisonRange(c, entry) <= 6)
        && pair.every((c: any) => !c.pos.isBorder()) && !destFoes.some((e: any) => garrisonRange(e, entry) <= (e.getActiveBodyparts(RANGED_ATTACK) ? 4 : 2));
    for (const c of workers) {
        if (c.pos.isBorder()) { garrisonClearRail(c); continue; }
        const gap = Math.min(...pair.map((p: any) => garrisonRange(c, p)));
        if (!ahead.length && gap > 4 && garrisonRange(c, exit) < garrisonRange(a, exit)
            && !foes.some((e: any) => garrisonRange(c, e) <= 4)) continue;
        escortMove(c, exit, cross ? 0 : 1, foes);
    }
    for (const c of waiting) if (c.room === dest) escortMove(c, inside, 1, destFoes);
    return true;
}

// Assign the 4 tiles of a 2x2 square using squared Euclidean distance so both
// attackers always take the two front tiles facing `target` and both medics
// take the two rear tiles directly behind them (no Chebyshev diagonal ties).
// Keep all four in mutual direct-heal range. In a choke the existing
// paired movement remains the fallback, then the square reforms.
function marchGuardSquare(room: any, attackers: any, medics: any, goal: any): any {
    if (attackers.length !== 2 || medics.length !== 2 || !goal || !room.getTerrain || !room.find) return false;
    const crew = attackers.concat(medics);
    if (crew.some((c: any) => c.pos.isBorder?.() || c.hits < c.hitsMax * 0.65)) return false;
    if (crew.some((c: any) => c.fatigue)) return true;
    const terrain = room.getTerrain(); const closed = garrisonBlocks(room, crew); const pivot = garrisonPivot(crew);
    const target = goal.pos || goal;
    if (pivot) {
        const goals: any[] = [];
        for (let x = target.x - 2; x <= target.x + 1; x++) for (let y = target.y - 2; y <= target.y + 1; y++)
            if (garrisonSquareLegal(room, x, y, closed, terrain))
                goals.push({ pos: new RoomPosition(x, y, room.name), range: 0 });
        if (goals.some((g: any) => garrisonRange(g.pos, pivot) === 0)) {
            if (!goal.pos) return true;
            const seats = squareSlotsForTarget(pivot, target, attackers, medics, room.name);
            for (const [c, p] of seats) if (!c.pos.isEqualTo(p)) c.move(c.pos.getDirectionTo(p));
            return true;
        }
        return !!garrisonNavigateSquare(crew, pivot, goals, "guard:" + room.name + ":" + attackers[0].name, undefined, true);
    }
    const x0 = Math.round(crew.reduce((n: any, c: any) => n + c.pos.x, 0) / 4 - 0.5);
    const y0 = Math.round(crew.reduce((n: any, c: any) => n + c.pos.y, 0) / 4 - 0.5);
    let best; let score = Infinity;
    for (let x = x0 - 3; x <= x0 + 3; x++) for (let y = y0 - 3; y <= y0 + 3; y++) {
        if (!garrisonSquareLegal(room, x, y, closed, terrain)) continue;
        const cost = (Math.abs(x - x0) + Math.abs(y - y0)) * 4 + garrisonRange({ x, y }, target);
        if (cost < score) { score = cost; best = { x, y }; }
    }
    if (!best) return false;
    const seats = squareSlotsForTarget(best, target, attackers, medics, room.name);
    for (const [u, p] of seats) {
        if (u.pos.isEqualTo(p)) continue;
        if (u.pos.isNearTo(p)) u.move(u.pos.getDirectionTo(p));
        else escortMove(u, p, 0);
    }
    return true;
}

// Patrol only the explicitly watched graph. The flag is the home post,
// independent of which leg is currently under attack.
function patrolRoute(from: any, to: any, rooms: any): any {
    const queue: any[] = [[from]]; const seen: any = new Set([from]);
    for (const path of queue) {
        const name = path.at(-1);
        if (name === to) return path;
        for (const n of Object.values(Game.map.describeExits(name) || {}))
            if (rooms.includes(n) && !seen.has(n)) { seen.add(n); queue.push([...path, n]); }
    }
}

function patrolDestination(flag: any, intel: any, from: any, last: any): any {
    const rooms = flag.memory.nodePatrol;
    let best; let score = -Infinity;
    for (const n of rooms) {
        const s = intel[n];
        if (!s || s.owned || Game.time - s.tick > 12) continue;
        const route = patrolRoute(from, n, rooms);
        if (!route || route.some((k: any) => intel[k]?.owned)) continue;
        const threat = s.foes?.slice().sort((a: any, b: any) => a.d - b.d)[0];
        // Actual loss, imminent contact, approaching fighters, then quiet
        // nodes. A stale ruin cannot pull the squad away from a live node.
        const danger = s.node && threat && threat.d <= 3;
        // Across two exits the square can spend >90 ticks in transit.
        // Budget 75 per crossing plus assembly; keep the commitment as
        // the remaining distance shrinks, even on the ruin expiry tick.
        const lead = n === last ? 400 : Math.min(390, 70 + 75 * (route.length - 1));
        const due = s.respawn - Game.time;
        const prepare = threat && due >= -10 && due <= lead;
        const points = (s.loss ? 1400 : danger ? 1000 : s.node && threat ? 650 : s.node ? 180 :
            prepare ? 500 - Math.max(0, due) * 0.3 : threat ? 100 : 0)
            + (s.priority || 0) * 35 + (n === last ? 65 : 0) - 35 * (route.length - 1)
            - (threat ? Math.min(35, threat.d) : 0);
        if (points > score) { best = n; score = points; }
    }
    return best;
}

function patrolCrossed(crew: any, cross: any): any {
    return crew.every((c: any) => c.room.name === cross.to && !c.pos.isBorder());
}

function patrolStep(api: any, creep: any, t: any, cfg: any, flag: any): any {
    const fm = flag.memory; const rooms = fm.nodePatrol;
    if (!rooms.includes(creep.room.name)) return false;
    const cache: any = ((Game as any)._patrolWaves ||= new Set());
    if (cache.has(t.wave)) return true;
    const crew = garrisonBestSlots(api.units(cfg.roomName).filter((c: any) => {
        const a = api.spec(c);
        return a.wave === t.wave && a.taskName === "crossShardGarrison" && !c.spawning;
    }), (c: any) => api.spec(c)).filter(Boolean);
    if (!crew.length) return false;
    const home = Game.rooms[cfg.roomName]; const intel = home?.memory.nodeIntel || {};
    const lead = crew[0]; const room = lead.room;
    const state: any = lead.memory.nodePatrolState ||= {};
    // Leave the existing portal rendezvous in charge until the entire
    // wave has landed. Never divert civilians or the source-shard crew.
    const size = t.formation === "A1H1" ? 2 : 4;
    if (crew.length < size && !state.started) return false;
    if (crew.some((c: any) => !rooms.includes(c.room.name))) return false;
    cache.add(t.wave);
    state.started = true;
    const key = "patrol:" + cfg.roomName + ":" + t.wave;
    const cross = state.cross;
    if (cross) {
        const waiting = crew.filter((c: any) => c.room.name === cross.from);
        if (waiting.length === crew.length && Game.time - cross.tick > 12) {
            delete state.cross;
            return true;
        }
        if (!patrolCrossed(crew, cross)) {
            const reserved: any = new Set();
            for (const u of crew) {
                if (u.getActiveBodyparts(HEAL)) {
                    const patient = crew.find((v: any) => v.room === u.room && v.hits < v.hitsMax && u.pos.isNearTo(v));
                    u.heal(patient || u);
                }
                if (u.room.name === cross.from) {
                    const gate = cross.exits[Math.floor(api.spec(u).slot / 2)] || cross.exits[0];
                    garrisonTravel(u, cross.to, gate);
                } else if (u.pos.isBorder()) {
                    const p = u.pos.nearPos(1).find((p: any) => !p.isBorder() && p.walkable(true) && !reserved.has(p.x * 50 + p.y));
                    if (p) { reserved.add(p.x * 50 + p.y); u.move(u.pos.getDirectionTo(p)); }
                    else garrisonClearRail(u, crew.find((v: any) => v.room === u.room && !v.pos.isBorder() && u.pos.isNearTo(v)));
                } else if (garrisonRange(u, cross.inside) > 1) escortMove(u, new RoomPosition(cross.inside.x, cross.inside.y, cross.to), 1);
            }
            return true;
        }
        delete state.cross;
    }
    if (crew.some((c: any) => c.room !== room)) {
        // Recover a lost crossing record from the majority on the far
        // side. Hold that group instead of letting its front leave alone.
        const majority = crew.filter((c: any) => c.room === room);
        const tail = crew.find((c: any) => c.room !== room);
        if (majority.length === 3 && tail && rooms.includes(tail.room.name)) {
            const dir: any = Game.map.findExit(tail.room.name, room.name);
            if (dir > 0 && Object.values(Game.map.describeExits(tail.room.name) as any).includes(room.name)) {
                const exit = tail.pos.findClosestByRange(dir);
                if (exit) {
                    const q = garrisonEntryTile(exit);
                    state.cross = { tick: Game.time, from: tail.room.name, to: room.name, exits: [{ x: exit.x, y: exit.y }],
                        inside: { x: Math.max(3, Math.min(46, q.x)), y: Math.max(3, Math.min(46, q.y)), roomName: room.name } };
                    return true;
                }
            }
        }
        cache.delete(t.wave); delete state.started;
        return false;
    }
    const enemies = garrisonHostiles(room).filter((e: any) => !e.spawning && e.owner?.username !== FRIENDLY_OWNER &&
        (garrisonArmed(e) || e.getActiveBodyparts(HEAL) || e.getActiveBodyparts(WORK)));
    const attackers = crew.filter((c: any) => c.getActiveBodyparts(ATTACK)); const medics = crew.filter((c: any) => c.getActiveBodyparts(HEAL));
    if (crew.some((c: any) => c.pos.isBorder())) {
        for (const c of crew) if (c.pos.isBorder()) garrisonClearRail(c);
        for (const m of medics) m.heal(m);
        return true;
    }
    if (!state.target || Game.time - (state.checked || 0) >= 3) {
        state.target = patrolDestination(flag, intel, room.name, state.target) || flag.pos.roomName;
        state.checked = Game.time;
    }
    const target = state.target;
    const local = enemies.filter((e: any) => room.name === target || crew.some((c: any) => garrisonRange(c, e) <= 4));
    const groups: any = new Map();
    for (const c of crew) {
        const a = api.spec(c); const id = columnKey(a);
        if (!groups.has(id)) groups.set(id, [null, null]);
        groups.get(id)[a.slot % 2] = c;
    }
    if (size === 2 && crew.length === 2) {
        const [front, medic] = crew;
        if (!front.pos.isNearTo(medic)) {
            regroupLanding(front, medic, room);
            regroupLanding(medic, front, room);
            return true;
        }
        if (local.length) { runGatePair(room, crew, cfg); return true; }
    }
    if (size === 4 && local.length && runGateColumnSquad(room, cfg, groups, local, true)) return true;
    const frame = garrisonKeeperCombat(room, crew, enemies);
    for (const c of crew) garrisonIssueCombat(c, frame);
    const route = patrolRoute(room.name, target, rooms);
    if (!route || crew.length !== size) return true;
    if (route.length === 1) {
        const node = intel[target]?.node;
        const point = node || (target === flag.pos.roomName ? flag.pos : new RoomPosition(25, 25, target));
        if (point.roomName === room.name) {
            if (size === 2) {
                if (garrisonRange(lead, point) > 2 && !crew.some((c: any) => c.fatigue)) {
                    if (lead.moveTo(new RoomPosition(point.x, point.y, room.name), { range: 2, maxRooms: 1, ignoreCreeps: false }) === OK)
                        crew[1].move(crew[1].pos.getDirectionTo(lead));
                }
            } else marchGuardSquare(room, attackers, medics, point);
        }
        return true;
    }
    const next = route[1]; const s = intel[next];
    if (!s || Game.time - s.tick > 12 || s.owned) return true;
    const dir: any = Game.map.findExit(room.name, next);
    if (!(dir > 0)) return true;
    const exits = room.find(dir).filter((p: any) => {
        const q = garrisonEntryTile(p);
        return q && !s.foes.some((e: any) => garrisonRange(q, e) < 6)
            && !enemies.some((e: any) => garrisonRange(p, e) < 4);
    });
    if (!exits.length) return true;
    const pivot = garrisonPivot(crew);
    const best = exits.sort((a: any, b: any) => garrisonRange(lead, a) - garrisonRange(lead, b))[0];
    if (size === 2) {
        if (crew.some((c: any) => c.fatigue)) return true;
        if (!lead.pos.isNearTo(best)) {
            if (escortMove(lead, best, 0, enemies) === OK) crew[1].move(crew[1].pos.getDirectionTo(lead));
            return true;
        }
        const q = garrisonEntryTile(best);
        state.cross = { tick: Game.time, from: room.name, to: next, exits: [{ x: best.x, y: best.y }],
            inside: { x: Math.max(3, Math.min(46, q.x)), y: Math.max(3, Math.min(46, q.y)), roomName: next } };
        return true;
    }
    if (!pivot) {
        if (!marchGuardSquare(room, attackers, medics, best))
            for (const c of crew) escortMove(c, lead.pos, 1, enemies);
        return true;
    }
    if (crew.some((c: any) => c.fatigue)) return true;
    const plans = garrisonExitPlan(room, next, pivot, crew).filter((g: any) => exits.some((e: any) => e.x === g.exit.x && e.y === g.exit.y));
    const plan = plans.find((g: any) => !garrisonRange(g.pos, pivot));
    if (!plan && plans.length && garrisonNavigateSquare(crew, pivot, plans, key, undefined, true)) return true;
    const gate = plan?.exit || best;
    if (crew.some((c: any) => garrisonRange(c, gate) > 4)) {
        for (const c of crew) escortMove(c, best, 1, enemies);
        return true;
    }
    const q = garrisonEntryTile(gate);
    const second = exits.find((p: any) => garrisonRange(p, gate) === 1);
    state.cross = { tick: Game.time, from: room.name, to: next, exits: [{ x: gate.x, y: gate.y }, second && { x: second.x, y: second.y }],
        inside: { x: Math.max(3, Math.min(46, q.x)), y: Math.max(3, Math.min(46, q.y)), roomName: next } };
    return true;
}

function squareSlotsForTarget(topLeft: any, target: any, attackers: any, medics: any, roomName: any): any {
    const tiles = [
        new RoomPosition(topLeft.x, topLeft.y, roomName),
        new RoomPosition(topLeft.x + 1, topLeft.y, roomName),
        new RoomPosition(topLeft.x, topLeft.y + 1, roomName),
        new RoomPosition(topLeft.x + 1, topLeft.y + 1, roomName),
    ];
    if (target) {
        const tp = target.pos || target;
        const d2 = (p: any): any => (p.x - tp.x) * (p.x - tp.x) + (p.y - tp.y) * (p.y - tp.y);
        tiles.sort((a: any, b: any) => d2(a) - d2(b) || garrisonRange(a, tp) - garrisonRange(b, tp)
            || a.y - b.y || a.x - b.x);
    }
    const ordered = attackers.concat(medics);
    const slotOf: any = new Map();
    for (let i = 0; i < ordered.length && i < 4; i++) slotOf.set(ordered[i], tiles[i]);
    return slotOf;
}

// Landing-room 2x2 square ("方阵") flee-and-rally for A2H2 (gateColumn) squads.
// When enemies camp the W30N50 portal, flee far away to a single safe 2x2 corner
// while avoiding portals, borders, and enemy attack rings. Once all 4 form the
// tight 2x2 square, engage together via runGateColumnSquad (transfuser-first focus).
function landingSquareRally(room: any, cfg: any, waveCrew: any, groups: any, _wave: any): any {
    if (!room || !cfg || room.controller?.owner || portalPost(cfg) || !waveCrew?.length) return false;
    const hostiles = garrisonHostiles(room).filter((c: any) => !c.spawning && !c.pos.coverRampart?.());
    const armed = hostiles.filter(garrisonArmed);
    const combat = hostiles.filter((c: any) => garrisonArmed(c) || c.getActiveBodyparts(HEAL) > 0 || c.getActiveBodyparts(WORK) > 0);
    if (!armed.length) return false;

    const inRoom = waveCrew.filter((c: any) => c && !c.spawning && c.room === room);
    if (!inRoom.length) return false;
    // Once both columns have regrouped, do not reset a healthy wave's
    // approach for an unrelated enemy elsewhere on the highway. A real
    // portal camp or a threat to either pair still gets the full rally.
    const portals = (typeof room.getStructures === "function" ? room.getStructures() : [])
        .filter((s: any) => s.structureType === "portal");
    const paired = inRoom.length === 4 && groups?.size === 2 && [...groups.values()].every(([a, h]: any) =>
        a && h && a.room === room && h.room === room && garrisonRange(a, h) <= 1
        && a.getActiveBodyparts(ATTACK) > 0 && h.getActiveBodyparts(HEAL) > 0);
    if (paired && inRoom.every((c: any) => c.hits >= c.hitsMax * 0.9)
        && !armed.some((e: any) => inRoom.some((c: any) => garrisonRange(c, e) <= 6)
            || portals.some((p: any) => garrisonRange(p, e) <= 5))) return false;
    const xs = inRoom.map((c: any) => c.pos.x); const ys = inRoom.map((c: any) => c.pos.y);
    const formed = inRoom.length === 4
        && Math.max(...xs) - Math.min(...xs) <= 1
        && Math.max(...ys) - Math.min(...ys) <= 1
        && inRoom.every((c: any) => !c.pos.isBorder?.());

    // Once the 2x2 square is tightly formed and healthy (or finishing a low-HP enemy healer,
    // or already in melee contact), fight as a squad instead of aborting mid-fight and fleeing.
    const finishingHealer = inRoom.every((c: any) => c.hits >= c.hitsMax * 0.5)
        && combat.some((e: any) => e.getActiveBodyparts(HEAL) > 0 && e.hits <= 2000);
    const inContact = inRoom.some((c: any) => armed.some((e: any) => garrisonRange(c, e) <= 2));
    const healthy = inRoom.every((c: any) => c.hits >= c.hitsMax * 0.7)
        || finishingHealer
        || (inContact && inRoom.every((c: any) => c.hits >= c.hitsMax * 0.35));
    const hasAtkAndHeal = inRoom.some((c: any) => c.getActiveBodyparts(ATTACK) > 0)
        && inRoom.some((c: any) => c.getActiveBodyparts(HEAL) > 0);
    if (groups?.size && ((formed && healthy) || (inRoom.length < 4 && hasAtkAndHeal && inContact))) {
        if (runGateColumnSquad(room, cfg, groups, combat.length ? combat : armed, true)) {
            for (const c of inRoom) c._landingSquareTick = Game.time;
            return true;
        }
    }

    // Keep surviving medics healing wounded or exposed allies while sprinting away.
    const enemyAtk = armed.filter((c: any) => c.getActiveBodyparts(ATTACK) > 0);
    for (const c of inRoom) {
        if (!c.getActiveBodyparts(HEAL)) continue;
        const hurt = inRoom.filter((u: any) => u.hits < u.hitsMax && garrisonRange(c, u) <= 3)
            .sort((a: any, b: any) => a.hits / a.hitsMax - b.hits / b.hitsMax || garrisonRange(c, a) - garrisonRange(c, b))[0];
        const nearThreat = enemyAtk.some((e: any) => garrisonRange(c, e) <= 1);
        const patient = (hurt && (hurt === c || garrisonRange(c, hurt) <= 1 || !nearThreat)) ? hurt : c;
        if (c.pos.isNearTo(patient) || patient === c) c.heal(patient);
        else if (c.pos.inRangeTo(patient, 3)) c.rangedHeal(patient);
        else c.heal(c);
    }

    // Pick a single deterministic safe 2x2 rally square far from all armed hostiles.
    const terrain = room.getTerrain?.();
    const blocked: any = new Set();
    for (const s of (typeof room.getStructures === "function" ? room.getStructures() : [])) {
        if (s.structureType === "portal" || (typeof OBSTACLE_OBJECT_TYPES !== "undefined" && OBSTACLE_OBJECT_TYPES.includes(s.structureType))
            || (s.structureType === "rampart" && !s.my && !s.isPublic)) {
            blocked.add(s.pos.y * 50 + s.pos.x);
        }
    }
    const squareOk = (x: any, y: any): any => {
        for (let dx = 0; dx <= 1; dx++) for (let dy = 0; dy <= 1; dy++) {
            const tx = x + dx; const ty = y + dy;
            if (tx < 2 || tx > 47 || ty < 2 || ty > 47) return false;
            if (terrain && (terrain.get(tx, ty) & TERRAIN_MASK_WALL)) return false;
            if (blocked.has(ty * 50 + tx)) return false;
        }
        return true;
    };
    const minHostileDist = (x: any, y: any): any => Math.min(...armed.map((e: any) =>
        Math.max(x - e.pos.x, e.pos.x - x - 1, y - e.pos.y, e.pos.y - y - 1, 0)));
    const avgX = xs.reduce((s: any, v: any) => s + v, 0) / xs.length;
    const avgY = ys.reduce((s: any, v: any) => s + v, 0) / ys.length;
    let bestSq; let bestScore = -Infinity;
    for (let x = 3; x <= 45; x += 2) {
        for (let y = 3; y <= 45; y += 2) {
            if (!squareOk(x, y)) continue;
            const dEnemy = minHostileDist(x, y);
            const dTeam = Math.abs(x - avgX) + Math.abs(y - avgY);
            // Strongly prefer being >= 10 tiles away from the enemy portal camp;
            // once safely far, pick the closest safe corner for fast assembly.
            const score = Math.min(dEnemy, 12) * 100 - dTeam;
            if (score > bestScore) { bestScore = score; bestSq = { x, y }; }
        }
    }
    if (!bestSq) return false;

    // Assign the 4 square slots: attackers on the two tiles facing nearest enemy, medics directly behind.
    const cx = bestSq.x + 0.5; const cy = bestSq.y + 0.5;
    const nearest = armed.slice().sort((a: any, b: any) => garrisonRange({ x: cx, y: cy }, a) - garrisonRange({ x: cx, y: cy }, b))[0];
    const attackers = inRoom.filter((c: any) => c.getActiveBodyparts(ATTACK) > 0).sort((a: any, b: any) => a.name.localeCompare(b.name));
    const medics = inRoom.filter((c: any) => !c.getActiveBodyparts(ATTACK)).sort((a: any, b: any) => a.name.localeCompare(b.name));
    const slotOf = squareSlotsForTarget(bestSq, nearest, attackers, medics, room.name);

    const evadeCost = (name: any, matrix: any): any => {
        if (name !== room.name) return false;
        for (let i = 0; i < 50; i++) {
            matrix.set(i, 0, 255); matrix.set(i, 49, 255);
            matrix.set(0, i, 255); matrix.set(49, i, 255);
        }
        for (const p of portals) matrix.set(p.pos.x, p.pos.y, 255);
        for (const e of armed) {
            const rad = e.getActiveBodyparts(RANGED_ATTACK) ? 4 : 2;
            for (let dx = -rad; dx <= rad; dx++) for (let dy = -rad; dy <= rad; dy++) {
                const tx = e.pos.x + dx; const ty = e.pos.y + dy;
                if (tx > 0 && tx < 49 && ty > 0 && ty < 49 && matrix.get(tx, ty) < 200) matrix.set(tx, ty, 30);
            }
        }
        return matrix;
    };

    const claimedFlee: any = new Set();
    for (const c of inRoom) {
        c._landingSquareTick = Game.time;
        if (c.fatigue) continue;
        const goal = slotOf.get(c);
        if (!goal) continue;
        if (c.pos.isEqualTo(goal)) continue;
        // If an enemy is right on top of this creep, take the fastest safe step away
        // while staying off border walls (x/y <= 1 or >= 48) so creeps never pin each other.
        const closeEnemy = armed.filter((e: any) => garrisonRange(c, e) <= 5);
        if (closeEnemy.length) {
            const avail = (checkCreeps: any): any => (c.pos.nearPos?.(1) || []).filter((p: any) =>
                !p.isBorder() && p.walkable?.(checkCreeps)
                && !claimedFlee.has(p.y * 50 + p.x)
                && !portals.some((o: any) => garrisonRange(p, o) === 0));
            let choices = avail(true);
            if (!choices.length) choices = avail(false);
            const curSafe = Math.min(...closeEnemy.map((e: any) => garrisonRange(c, e)));
            const scoreStep = (p: any): any => {
                const safe = Math.min(...closeEnemy.map((e: any) => garrisonRange(p, e)));
                const edgePen = (p.x <= 1 || p.x >= 48 || p.y <= 1 || p.y >= 48) ? 30 : 0;
                return Math.min(safe, 8) * 20 - garrisonRange(p, goal) - edgePen;
            };
            choices.sort((a: any, b: any) => scoreStep(b) - scoreStep(a));
            if (choices.length && (curSafe <= 3 || scoreStep(choices[0]) > scoreStep(c.pos))) {
                claimedFlee.add(choices[0].y * 50 + choices[0].x);
                c.move(c.pos.getDirectionTo(choices[0]));
                continue;
            }
        }
        const mv = c.originMoveTo || c.moveTo;
        mv.call(c, goal, { range: 0, maxRooms: 1, ignoreCreeps: false, reusePath: 0, costCallback: evadeCost });
    }
    return true;
}

// Coordinated combat for a real A2H2 (gateColumn) squad defending our own room
// (or fighting as a formed 2x2 square in the neutral landing corridor).
// Focuses enemy HEAL (transfuser) first to collapse sustain without eating melee
// retaliation on the way in, cross-heals the most exposed attacker, and keeps
// both pairs moving together instead of pinning the rear pair on the flag.
function runGateColumnSquad(room: any, cfg: any, groups: any, visible: any, corridorMode: any = false): any {
    const allowedRoom = corridorMode
        ? (!room?.controller?.owner && !portalPost(cfg))
        : (room?.controller?.my && room.name === cfg?.roomName && !portalPost(cfg) && !room.controller.safeMode);
    if (!allowedRoom || !visible?.length || !groups?.size) return false;
    const participating: any[] = [];
    for (const pair of groups.values()) {
        if (!pair || pair.acted) continue;
        const [a, h] = pair;
        if (!a || !h || a.room !== room || h.room !== room || a.spawning || h.spawning) continue;
        if (!a.memory?.tasks?.some((t: any) => t.formation === "A2H2" && t.gateColumn === true)) continue;
        if (!a.getActiveBodyparts(ATTACK) || !h.getActiveBodyparts(HEAL) || garrisonRange(a, h) > 2) continue;
        participating.push(pair);
    }
    const minPairs = corridorMode ? 1 : 2;
    if (participating.length < minPairs) return false;
    const attackers = participating.map((p: any) => p[0]);
    const medics = participating.map((p: any) => p[1]);
    // Also fold in any lone surviving medic or attacker (whose partner died) so
    // they keep cross-healing and focus-firing with the squad instead of idling.
    const loneMedics: any[] = [];
    const loneAttackers: any[] = [];
    for (const pair of groups.values()) {
        if (!pair || pair.acted) continue;
        const [a, h] = pair;
        const aAlive = a && !a.spawning && a.room === room && a.getActiveBodyparts(ATTACK) > 0;
        const hAlive = h && !h.spawning && h.room === room && h.getActiveBodyparts(HEAL) > 0;
        if (!aAlive && hAlive && !medics.includes(h)) {
            pair.acted = true;
            medics.push(h);
            loneMedics.push(h);
        } else if (aAlive && !hAlive && !attackers.includes(a)) {
            pair.acted = true;
            attackers.push(a);
            loneAttackers.push(a);
        }
    }
    const avgDist = (c: any): any => attackers.reduce((s: any, a: any) => s + garrisonRange(a, c), 0) / attackers.length;
    const inRangeCnt = (c: any): any => attackers.filter((a: any) => garrisonRange(a, c) <= 1).length;
    const byTarget = (a: any, b: any): any => (inRangeCnt(b) - inRangeCnt(a))
        || (a.hits / (a.hitsMax || 1)) - (b.hits / (b.hitsMax || 1))
        || avgDist(a) - avgDist(b) || String(a.id).localeCompare(String(b.id));
    const healers = visible.filter((c: any) => c.getActiveBodyparts(HEAL) > 0).sort(byTarget);
    const armed = visible.filter((c: any) => c.getActiveBodyparts(ATTACK) > 0
        || c.getActiveBodyparts(RANGED_ATTACK) > 0 || c.getActiveBodyparts(WORK) > 0).sort(byTarget);
    const focus = healers[0] || armed[0] || visible.slice().sort(byTarget)[0];
    if (!focus) return false;
    room._a2h2SquadTarget = focus;

    // 1. Focus-fire attacks. While an enemy HEAL focus is still alive, avoid
    // opportunistic swings at adjacent ATTACK creeps (which trigger free 30A
    // retaliation while our squad closes onto the healer).
    const focusHasHeal = focus.getActiveBodyparts(HEAL) > 0;
    for (const a of attackers) {
        if (garrisonRange(a, focus) <= 1) {
            a.attack(focus);
        } else if (focusHasHeal) {
            const adjH = healers.find((c: any) => garrisonRange(a, c) <= 1);
            if (adjH) a.attack(adjH);
        } else {
            const adj = armed.find((c: any) => garrisonRange(a, c) <= 1)
                || visible.find((c: any) => garrisonRange(a, c) <= 1);
            if (adj) a.attack(adj);
        }
    }

    // 2. Projected cross-heal: focus heals on the wounded/exposed tank so two
    // medics never split heals across two full-HP attackers (causing a 2-tick
    // death under double-30A focus fire). When all threatened attackers are
    // undamaged and capped at 1v1 melee, spread heals normally.
    const enemyAtk = visible.filter((c: any) => c.getActiveBodyparts(ATTACK) > 0);
    const enemyRanged = visible.filter((c: any) => c.getActiveBodyparts(RANGED_ATTACK) > 0);
    const threatCount = (c: any): any => enemyAtk.reduce((n: any, e: any) => n + (garrisonRange(c, e) <= 1 ? 1 : 0), 0);
    const incomingEst = (c: any): any => {
        const meleeHits = threatCount(c);
        // 2x 30A breaks 15T XGHO2 on tick 1 (~3700 dmg); 1x 30A deals ~1080.
        const meleeDmg = meleeHits >= 2 ? 3600 : meleeHits === 1 ? 1080 : 0;
        const rangedDmg = enemyRanged.reduce((n: any, e: any) => n + (garrisonRange(c, e) <= 3 ? 300 : 0), 0);
        return meleeDmg + rangedDmg;
    };
    const assignedHeal: any = new Map();
    const healPower = (m: any): any => Math.max(12, (m.getActiveBodyparts(HEAL) || 0) * 48);
    const friendlies = attackers.concat(medics);
    const maxDoubleThreat = enemyAtk.length >= 2 && attackers.some((c: any) => threatCount(c) >= 2);
    // In a double-30A threat, lock BOTH medics onto the single most-damaged (or
    // lowest-slot tiebreak) threatened attacker — an enemy pair can only double-
    // focus one creep per tick, never both attackers simultaneously.
    const focusTank = maxDoubleThreat
        ? attackers.filter((c: any) => threatCount(c) >= 2)
            .sort((x: any, y: any) => (x.hits / (x.hitsMax || 1)) - (y.hits / (y.hitsMax || 1))
                || String(x.id).localeCompare(String(y.id)))[0]
        : null;
    const projHp = (c: any): any => c.hits - incomingEst(c) + (maxDoubleThreat ? 0 : (assignedHeal.get(c) || 0));
    for (const m of medics) {
        let patient;
        if (focusTank && (focusTank.hits < focusTank.hitsMax || threatCount(focusTank) >= 2)
            && garrisonRange(m, focusTank) <= 1
            && !friendlies.some((c: any) => c !== focusTank && c.hits < focusTank.hits * 0.65 && garrisonRange(m, c) <= 1)) {
            patient = focusTank;
        } else {
            const cands = friendlies.filter((c: any) => c.hits < c.hitsMax || incomingEst(c) > 0)
                .sort((x: any, y: any) => {
                    const px = projHp(x) / (x.hitsMax || 1); const py = projHp(y) / (y.hitsMax || 1);
                    return px - py
                        || (threatCount(y) - threatCount(x))
                        || ((y.getActiveBodyparts(ATTACK) > 0 ? 1 : 0) - (x.getActiveBodyparts(ATTACK) > 0 ? 1 : 0))
                        || garrisonRange(m, x) - garrisonRange(m, y)
                        || String(x.id).localeCompare(String(y.id));
                });
            patient = cands.find((c: any) => garrisonRange(m, c) <= 1)
                || cands.find((c: any) => garrisonRange(m, c) <= 3) || m;
        }
        if (m.pos.isNearTo(patient) || patient === m) {
            m.heal(patient);
            assignedHeal.set(patient, (assignedHeal.get(patient) || 0) + healPower(m));
        } else if (m.pos.inRangeTo(patient, 3)) {
            m.rangedHeal(patient);
            assignedHeal.set(patient, (assignedHeal.get(patient) || 0) + Math.round(healPower(m) / 3));
        } else {
            m.heal(m);
        }
    }

    if (corridorMode && typeof marchGuardSquare === "function" && attackers.length === 2 && medics.length === 2
        && !enemyAtk.some((e: any) => friendlies.some((c: any) => garrisonRange(c, e) <= 2))
        && marchGuardSquare(room, attackers, medics, focus)) {
        for (const pair of participating) pair.acted = true;
        return true;
    }
    // 3. Coordinated movement with reserved tiles so attackers never collide on
    // the same tile, never step forward into melee with medics behind them, and
    // rotate/step a broken-TOUGH tank out of double-30A contact.
    const noBorder = (name: any, matrix: any): any => {
        if (name !== room.name) return false;
        if (portalPost(cfg)) avoidPortalTiles(room, name, matrix);
        for (let i = 0; i < 50; i++) {
            matrix.set(i, 0, 255); matrix.set(i, 49, 255);
            matrix.set(0, i, 255); matrix.set(49, i, 255);
        }
        return matrix;
    };
    const reserved: any = new Set();
    const plannedPos: any = new Map();
    const reserve = (p: any): any => reserved.add(p.y * 50 + p.x);
    const posOf = (u: any): any => plannedPos.get(u) || u.pos;
    const stepFree = (p: any, selfPos: any): any => {
        if (!p || p.isBorder?.()) return false;
        if (reserved.has(p.y * 50 + p.x)) return false;
        if (p.walkable && !p.walkable(false)) return false;
        if (selfPos && p.x === selfPos.x && p.y === selfPos.y) return false;
        return true;
    };
    const tileOccupiedByUnmoving = (p: any, ignoreSet: any): any => {
        const list = typeof room.find === "function" && typeof FIND_MY_CREEPS !== "undefined"
            ? (room.find(FIND_MY_CREEPS) || []) : [];
        return list.some((c: any) => c.pos.x === p.x && c.pos.y === p.y && !ignoreSet.has(c));
    };
    const pickBestAdjStep = (unit: any, wantFn: any): any => {
        if (typeof unit.pos?.nearPos !== "function") return null;
        const cands = unit.pos.nearPos(1).filter((p: any) => stepFree(p, unit.pos)
            && !visible.some((e: any) => e.pos.x === p.x && e.pos.y === p.y)
            && !tileOccupiedByUnmoving(p, new Set([unit])));
        if (!cands.length) return null;
        cands.sort((a: any, b: any) => wantFn(b) - wantFn(a));
        return cands[0];
    };
    const noBorderReserved = (name: any, matrix: any): any => {
        if (noBorder(name, matrix) === false) return false;
        for (const k of reserved) matrix.set(k % 50, (k / 50) | 0, 255);
        return matrix;
    };

    for (const pair of participating) {
        pair.acted = true;
        const [a, m] = pair;
        if (a.pos.isBorder?.() && room.controller?.my && room.name === cfg?.roomName) {
            garrisonClearRail(a, m);
            continue;
        }
        if (m.pos.isBorder?.()) {
            // The final medic has no outside teammate to trigger defend's
            // entry branch. Leaving it here bounces it back every other tick.
            garrisonClearRail(m, a);
            continue;
        }
        if (a.fatigue || m.fatigue) continue;

        // Re-attach if medic drifted to range 2 (never drop the pair out of combat).
        if (!a.pos.isNearTo(m)) {
            const mv = m.originMoveTo || m.moveTo;
            mv.call(m, a.pos, { range: 1, maxRooms: 1, ignoreCreeps: false, reusePath: 0, costCallback: noBorderReserved });
            if (garrisonRange(a, focus) <= 1) continue;
        }

        // Survival step-back: if an attacker is facing >=2 adjacent 30A attackers
        // and TOUGH is already broken/hurt, pull back 1 tile to let medics top it off
        // (unless focus is about to die this tick).
        if (threatCount(a) >= 2 && a.hits < a.hitsMax * 0.9 && focus.hits > 3000) {
            const back = pickBestAdjStep(a, (p: any): any => {
                const tc = enemyAtk.reduce((n: any, e: any) => n + (garrisonRange(p, e) <= 1 ? 1 : 0), 0);
                const nearM = garrisonRange(p, m) <= 1 ? 20 : 0;
                const nearF = garrisonRange(p, focus) <= 1 ? 10 : 0;
                return (2 - tc) * 100 + nearM + nearF - garrisonRange(p, focus);
            });
            if (back && enemyAtk.reduce((n: any, e: any) => n + (garrisonRange(back, e) <= 1 ? 1 : 0), 0) < threatCount(a)) {
                reserve(back);
                const rc = a.move(a.pos.getDirectionTo(back));
                if (rc === OK && a.pos.isNearTo(m)) {
                    reserve(a.pos);
                    m.move(m.pos.getDirectionTo(a));
                }
                continue;
            }
        }

        if (garrisonRange(a, focus) <= 1) {
            // Track whether focus actually moved since last tick so we stick to
            // kiting transfusers/hydralisks without moving needlessly on tick 1.
            const prev = a._a2h2FocusPos;
            const focusMoved = prev && prev.id === focus.id && (prev.x !== focus.pos.x || prev.y !== focus.pos.y);
            a._a2h2FocusPos = { id: focus.id, x: focus.pos.x, y: focus.pos.y };
            if (focusMoved && (focusHasHeal || focus.getActiveBodyparts(RANGED_ATTACK) > 0)
                && !focus.pos.isBorder?.() && focus.pos.walkable?.(false) !== false
                && !reserved.has(focus.pos.y * 50 + focus.pos.x)) {
                reserve(focus.pos);
                const rc = a.move(a.pos.getDirectionTo(focus.pos));
                if (rc === OK && a.pos.isNearTo(m)) {
                    reserve(a.pos);
                    m.move(m.pos.getDirectionTo(a));
                }
            }
            // Keep medic adjacent to its OWN attacker (never break pair adjacency).
            if (!m.pos.isNearTo(a)) {
                const mv = m.originMoveTo || m.moveTo;
                mv.call(m, a.pos, { range: 1, maxRooms: 1, ignoreCreeps: false, reusePath: 0, costCallback: noBorderReserved });
            }
            continue;
        }
        a._a2h2FocusPos = { id: focus.id, x: focus.pos.x, y: focus.pos.y };

        // Protect fragile medics: if a medic ended up strictly closer to the focus
        // than its paired attacker, swap them so the attacker shields the front line.
        if (a.pos.isNearTo(m) && garrisonRange(m, focus) < garrisonRange(a, focus)
            && garrisonRange(m, focus) <= 2) {
            reserve(m.pos);
            reserve(a.pos);
            a.move(a.pos.getDirectionTo(m));
            m.move(m.pos.getDirectionTo(a));
            continue;
        }

        // Advance attacker using a reserved step toward focus (avoiding double-contact
        // flanks, keeping attackers cohesive against ALREADY-PLANNED teammate
        // positions so both medics stay in range 1 for cross-heal, and never
        // letting two attackers collide on the same tile).
        if (typeof a.pos?.nearPos === "function" && garrisonRange(a, focus) <= 4) {
            const curD = garrisonRange(a, focus);
            const otherAtks = attackers.filter((o: any) => o !== a);
            const step = pickBestAdjStep(a, (p: any): any => {
                const nd = garrisonRange(p, focus);
                const tc = enemyAtk.reduce((n: any, e: any) => n + (garrisonRange(p, e) <= 1 ? 1 : 0), 0);
                // Measure cohesion against teammates' PLANNED positions this tick.
                const cohPen = otherAtks.reduce((s: any, o: any) => {
                    const op = posOf(o);
                    const gap = garrisonRange(p, op);
                    return s + Math.max(0, gap - 1) * (plannedPos.has(o) ? 85 : 35);
                }, 0);
                const d2 = (p.x - focus.pos.x) ** 2 + (p.y - focus.pos.y) ** 2;
                const safeMedic = garrisonRange(p, m) <= 2 ? 15 : -80;
                return (curD - nd) * 100 - tc * 45 - cohPen + safeMedic - d2 * 0.5;
            });
            if (step && garrisonRange(step, focus) <= curD) {
                reserve(step);
                plannedPos.set(a, step);
                const rc = a.move(a.pos.getDirectionTo(step));
                if (rc === OK && a.pos.isNearTo(m)) {
                    // Only drag medic forward if its destination won't put it next to enemy ATTACK.
                    const mNextThreat = enemyAtk.reduce((n: any, e: any) => n + (garrisonRange(a.pos, e) <= 1 ? 1 : 0), 0);
                    if (mNextThreat === 0) {
                        reserve(a.pos);
                        plannedPos.set(m, a.pos);
                        m.move(m.pos.getDirectionTo(a));
                    } else if (garrisonRange(m, step) > 1) {
                        const safeM = pickBestAdjStep(m, (p: any): any => {
                            const mt = enemyAtk.reduce((n: any, e: any) => n + (garrisonRange(p, e) <= 1 ? 1 : 0), 0);
                            return (garrisonRange(p, step) <= 1 ? 100 : 0) - mt * 60 - garrisonRange(p, step) * 5;
                        });
                        if (safeM) { reserve(safeM); plannedPos.set(m, safeM); m.move(m.pos.getDirectionTo(safeM)); }
                    }
                }
                continue;
            }
        }
        const mv = a.originMoveTo || a.moveTo;
        const rc = mv.call(a, focus.pos, { range: 1, maxRooms: 1, ignoreCreeps: false, reusePath: 0, costCallback: noBorderReserved });
        if (rc === OK && a.pos.isNearTo(m)) {
            const mNextThreat = enemyAtk.reduce((n: any, e: any) => n + (garrisonRange(a.pos, e) <= 1 ? 1 : 0), 0);
            if (mNextThreat === 0) {
                reserve(a.pos);
                m.move(m.pos.getDirectionTo(a));
            }
        }
    }
    for (const la of loneAttackers) {
        if (la.fatigue || la.pos.isBorder?.()) continue;
        if (garrisonRange(la, focus) > 1) {
            const mv = la.originMoveTo || la.moveTo;
            mv.call(la, focus.pos, { range: 1, maxRooms: 1, ignoreCreeps: false, reusePath: 0, costCallback: noBorderReserved });
        }
    }
    for (const lm of loneMedics) {
        if (lm.fatigue || lm.pos.isBorder?.()) continue;
        const follow = attackers.filter((c: any) => c.hits < c.hitsMax || threatCount(c) > 0)
            .sort((x: any, y: any) => x.hits - y.hits || garrisonRange(lm, x) - garrisonRange(lm, y))[0]
            || attackers.slice().sort((x: any, y: any) => garrisonRange(lm, x) - garrisonRange(lm, y))[0];
        if (follow && garrisonRange(lm, follow) > 1) {
            const mv = lm.originMoveTo || lm.moveTo;
            mv.call(lm, follow.pos, { range: 1, maxRooms: 1, ignoreCreeps: false, reusePath: 0, costCallback: noBorderReserved });
        }
    }
    return true;
}

/** A1H1 双人组的每 tick 主循环：预疗、点杀、贴身换血、跟旗/换位/清落地通道。 */
function runGatePair(room: any, crew: any, cfg: any, seats?: any): any {
    const [front, medic] = crew;
    if (!front || !medic || front.room !== room || medic.room !== room) {
        const survivor = front || medic;
        if (survivor && portalPost(cfg)) regroupLanding(survivor, undefined, room);
        else if (survivor) garrisonSoloCombat(survivor, room);
        return;
    }
    const close = front.pos.isNearTo(medic);
    if (!close && portalPost(cfg)) {
        regroupLanding(front, medic, room);
        regroupLanding(medic, front, room);
        return;
    }
    if (medic.pos.isBorder?.()) garrisonClearRail(medic, front);
    const hostiles = garrisonHostiles(room);
    if (close && !hostiles.length && seats?.primary && room.controller?.my && room.name === cfg?.roomName
        && gatePair(cfg) && !portalPost(cfg) && !front.memory?.tasks?.some((t: any) => t.gateColumn)
        && front.hits === front.hitsMax && medic.hits === medic.hitsMax && medic.getActiveBodyparts(HEAL)
        && !front.pos.isBorder?.() && !medic.pos.isBorder?.() && gateFieldAid(room, front, medic)) return;
    const visible: any = room.controller?.safeMode ? [] : hostiles.filter((c: any) =>
        !c.spawning && !c.pos.coverRampart?.());
    const joint = close && jointGateTarget(room, cfg, visible);
    if (joint && front.memory) delete front.memory.guardStrike;
    const stalled = joint ? undefined : stalledHealer(front, medic, visible);
    const enemies: any = stalled ? visible.filter((c: any) => c !== stalled) : visible;
    const rank = (c: any): any => c.getActiveBodyparts(ATTACK) ? 4 : c.getActiveBodyparts(WORK) ? 3
        : c.getActiveBodyparts(RANGED_ATTACK) ? 2 : c.getActiveBodyparts(HEAL) ? 1 : 0;
    const range = (c: any): any => front.pos.getRangeTo(c);
    enemies.sort((a: any, b: any) => Number(range(b) <= 1) - Number(range(a) <= 1) || rank(b) - rank(a)
        || range(a) - range(b) || a.hits - b.hits);
    const melee = enemies.filter((c: any) => c.getActiveBodyparts(ATTACK));
    // 别为了追抱团的第二对而深追进房。先让一个对手自己脱离，同时继续罩住入口。
    const clustered = melee.length > 1 && garrisonRange(melee[0], melee[1]) <= 5;
    // 进近驻点保留很短的拦截半径。
    const post = guardFlag(room, cfg);
    const pinned = !!post;
    const outside = pinned && room.name !== cfg.roomName;
    const intercept = (c: any): any => outside && seats?.primary && garrisonArmed(c)
        && garrisonRange(c, post) <= 4 && garrisonRange(front, post) <= 4;
    const portal = portalPost(cfg) && room.name === cfg.roomName && Game.shard.name === cfg.targetShard;
    const pathOptions: any = portal ? { costCallback: (name: any, matrix: any): any => avoidPortalTiles(room, name, matrix) } : {};
    // 离开旗点只为清掉紧邻的落点环；清完立刻回来，不跟退却的堵路者走。
    const blocking = (c: any): any => portal && seats?.primary && garrisonArmed(c)
        && garrisonRange(c, cfg.portalPost) <= 1 && garrisonRange(c, seats.front) <= 2;
    let foe = enemies.find((c: any) => range(c) <= 1 || blocking(c) || intercept(c) || !pinned && rank(c) > 0 && (!seats || seats.primary
        && garrisonRange(c, seats.front) <= 6));
    // A ranged healer can keep firing while self-healing. Engage it
    // inside our own room, without luring approach guards off their flag.
    const chaseZone = !outside && !portal && room.name === cfg?.roomName && room.controller?.my;
    const homeHunt = chaseZone
        && !melee.some((c: any) => range(c) <= 3 || garrisonRange(c, medic) <= 3);
    const healer = (c: any): any => c.getActiveBodyparts(HEAL) > 0;
    const runner = (c: any): any => !c.getActiveBodyparts(ATTACK) && (healer(c) || c.getActiveBodyparts(RANGED_ATTACK) > 0 || disabledFighter(c));
    if (homeHunt) {
        const targets = enemies.filter(runner);
        // 远程奶妈后退也要继续追；不要为了追辅助放弃贴脸打更脆的目标。
        const target = joint || targets.find((c: any) => range(c) <= 1 && !c.getActiveBodyparts(RANGED_ATTACK))
            || targets.find((c: any) => range(c) <= 1)
            || targets.find((c: any) => c.id && c.id === front.memory?.guardFocus)
            || targets.find((c: any) => c.getActiveBodyparts(RANGED_ATTACK))
            || (!melee.length && targets[0]);
        if (target) foe = target;
        if (front.memory && target?.id) front.memory.guardFocus = target.id;
        else if (front.memory?.guardFocus) delete front.memory.guardFocus;
    }
    // Follow one beatable melee pair, including when the healer is
    // running behind it. Re-evaluate as soon as either side takes damage.
    const pursuit = chaseZone && close && melee.length === 1 && front.hits >= front.hitsMax * 0.8
        && medic.hits >= medic.hitsMax * 0.8 && front.getActiveBodyparts(ATTACK)
        && !visible.some((c: any) => c !== melee[0] && garrisonArmed(c))
        && gateTradeSafe(front, medic, melee[0], visible);
    if (pursuit && (!foe || range(foe) > 1)) foe = melee[0];
    const enemy = clustered && foe && range(foe) > 3 && !(homeHunt && runner(foe)) ? undefined : foe;
    // 接触前先给顶在前面的那只预疗。没护盾的近战换血会被反击，哪怕对方这 tick 没打算攻击。
    const contact = enemy && range(enemy) <= 1;
    const exchange = contact && enemy.getActiveBodyparts(ATTACK) > 0;
    const patient = exchange || front.hits < medic.hits || (contact && front.hits === medic.hits) ? front : medic;
    if (medic.pos.isNearTo(patient) || patient === medic) medic.heal(patient);
    else if (medic.pos.inRangeTo(patient, 3)) medic.rangedHeal(patient);
    else medic.heal(medic);
    if (enemy && close && medic.getActiveBodyparts(RANGED_ATTACK) && garrisonRange(medic, enemy) <= 3)
        medic.rangedAttack(enemy);
    const pressed = melee.filter((c: any) => range(c) <= 2);
    // 两发满 30A 加反击会打死前排。让对方的攻击自己触发反击，不再多送第三下。
    const doubleContact = pressed.filter((c: any) => range(c) <= 1).length >= 2;
    const losing = exchange && close && !doubleContact && !gateTradeSafe(front, medic, enemy, visible);
    if (contact && (close || homeHunt && runner(enemy)) && !doubleContact && !losing && front.getActiveBodyparts(ATTACK)) {
        const rc = front.attack(enemy);
        if (rc === OK && !joint && front.memory && enemy.id && healer(enemy) && !exchange && !stalled) {
            const m = front.memory;
            m.guardStrike = {
                tick: Game.time, id: enemy.id, hits: enemy.hits, flat: m.guardStrike?.id === enemy.id ? m.guardStrike.flat : 0,
                attack: front.getActiveBodyparts(ATTACK), ranged: medic.getActiveBodyparts(RANGED_ATTACK),
                heal: enemy.getActiveBodyparts(HEAL),
                support: visible.filter((c: any) => c !== enemy && garrisonRange(c, enemy) <= 3 && c.getActiveBodyparts(HEAL)).length,
            };
        }
    }
    // Never follow the front onto its just-vacated exit. When the
    // interior is occupied the medic must yield, not swap onto the rail.
    if (front.pos.isBorder?.() && room.controller?.my && room.name === cfg?.roomName) {
        garrisonClearRail(front, medic);
        return;
    }
    if (medic.pos.isBorder?.()) return;
    if (!close) {
        const follow = medic.originMoveTo || medic.moveTo;
        follow.call(medic, front, { range: 1, maxRooms: 1, ignoreCreeps: false, reusePath: 0, ...pathOptions });
        return;
    }
    if (pressed.length >= 2 || losing) return retreatGatePair(front, medic, pressed);
    if (front.fatigue || medic.fatigue || (pinned && !seats && !enemy)) return;
    const chip = pursuit && enemy === melee[0] || homeHunt && enemy && runner(enemy) && front.hits >= front.hitsMax * 0.8 && medic.hits >= medic.hitsMax * 0.8;
    if (contact) {
        // Attack resolves against the current position. Request that same
        // square for movement: if the runner leaves we follow it immediately;
        // if it stays the engine blocks both steps and preserves adjacency.
        if (chip && (!exchange || pursuit) && front.getActiveBodyparts(ATTACK)
            && enemy.pos.x > 0 && enemy.pos.x < 49 && enemy.pos.y > 0 && enemy.pos.y < 49 && !enemy.pos.isBorder?.() && enemy.pos.walkable?.(false) !== false
            && front.move(front.pos.getDirectionTo(enemy.pos)) === OK)
            medic.move(medic.pos.getDirectionTo(front.pos));
        return;
    }
    if (!chip && (front.hits < front.hitsMax || medic.hits < medic.hitsMax)) return;
    const goal = enemy?.pos || seats?.front || (cfg && defaultGuardPost(room, cfg));
    if (!goal) return;
    if (front.pos.isEqualTo(goal)) {
        if (!enemy && seats && !medic.pos.isEqualTo(seats.medic)) {
            const move = medic.originMoveTo || medic.moveTo;
            move.call(medic, seats.medic, { range: 0, maxRooms: 1, ignoreCreeps: false, reusePath: 0, ...pathOptions });
        }
        return;
    }
    // 奶妈正好站在目标点上时，与前排一 tick 内互换位置。
    if (!enemy && medic.pos.isEqualTo(goal) && !pressed.length) {
        front.move(front.pos.getDirectionTo(medic));
        medic.move(medic.pos.getDirectionTo(front));
        return;
    }
    const move = front.originMoveTo || front.moveTo;
    const rc = move.call(front, goal, {
        range: enemy ? 1 : 0, maxRooms: 1, ignoreCreeps: false, reusePath: 0,
        costCallback: (name: any, matrix: any): any => {
            if (name !== room.name) return false;
            if (portal) avoidPortalTiles(room, name, matrix);
            for (let i = 0; i < 50; i++) {
                matrix.set(i, 0, 255); matrix.set(i, 49, 255);
                matrix.set(0, i, 255); matrix.set(49, i, 255);
            }
            return matrix;
        },
    });
    if (rc === OK) medic.move(medic.pos.getDirectionTo(front));
    return undefined;
}

/** 两点的切比雪夫距离；缺坐标或跨房时返回 Infinity。 */
function garrisonRange(a: any, b: any): any {
    const p: any = a?.pos || a; const q: any = b?.pos || b;
    if (!p || !q || (p.roomName && q.roomName && p.roomName !== q.roomName)) return Infinity;
    return Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y));
}

const garrisonBodySpecs: any = Object.create(null);
/**
 * 取一波对应编成的体型与强化配方（按 key 缓存）：
 *  · A1H1 双人组：单数 slot 门卫奶妈（shots>1 时为 shots RA + (40-shots) HEAL + 10 MOVE；
 *    shots<=1 时切换为旧版 2 TOUGH + shots RA + (38-shots) HEAL + 10 MOVE），
 *    偶数 slot 近战杀手（8 TOUGH + 9 MOVE + 32 ATTACK + 1 MOVE）；
 *  · A2H2 四人组：TeamL2 的 getBoostHeal/getBoostAttack；
 *  · 旧方阵：TeamL2 的 R2H2 远程/治疗版。
 * 护甲零件提到最前面。
 */
function garrisonBodySpec(slot: any, formation: any, shots: any = 6): any {
    const healer = Number.isInteger(slot) && slot % 2 === 1;
    const melee = formation === "A2H2";
    const pair = formation === "A1H1";
    const key = pair ? (healer ? "gate-heal-" + shots : "gate-attack")
        : melee ? (healer ? "a2h2-heal" : "a2h2-attack") : (healer ? "heal" : "ranged");
    if (garrisonBodySpecs[key]) return garrisonBodySpecs[key];
    // 6RA breaks 25 boosted HEAL through 12 TOUGH and still survives
    // the tested 30A/30H exchanges. Recognize legacy medics in transit.
    const preset: any = pair ? (healer
        ? [...Array(shots <= 1 ? 2 : 0).fill(TOUGH), ...Array(9).fill(MOVE),
            ...Array((shots <= 1 ? 38 : 40) - shots).fill(HEAL), ...Array(shots).fill(RANGED_ATTACK), MOVE]
        : [...Array(8).fill(TOUGH), ...Array(9).fill(MOVE), ...Array(32).fill(ATTACK), MOVE])
        : melee ? (healer ? global.teamL2?.getBoostHeal?.() : global.teamL2?.getBoostAttack?.())
            : (healer ? global.teamL2?.getR2H2heal?.() : global.teamL2?.getR2H2ra?.());
    if (!Array.isArray(preset) || preset.length !== 50) return;
    // 8 个 T3 TOUGH 加强化治疗能扛住一次满 30A 的反击；末尾留 1 个 MOVE，换血后前排还能动。
    const body: any = preset.filter((p: any) => p === TOUGH).concat(preset.filter((p: any) => p !== TOUGH));
    const parts: any = [[TOUGH, "XGHO2"], [RANGED_ATTACK, "XKHO2"], [ATTACK, "XUH2O"], [MOVE, "XZHO2"], [HEAL, "XLHO2"]]
        .map(([type, boost]: any) => [type, boost, body.filter((p: any) => p === type).length]).filter((a: any) => a[2] > 0);
    // 汇总强化需求（化合物 → 30 × 件数）。
    const boosts: any = parts.reduce((out: any, part: any) => {
        out[part[1]] = part[2] * 30;
        return out;
    }, {});
    return garrisonBodySpecs[key] = { body, parts, boosts };
}

/** 该爬身上的强化件是否齐（数量、类型、强化、血量都对；按任务编成与是否带远程件判定）。 */
function garrisonBodyReady(creep: any, slot: any): any {
    const formation = creep.memory?.tasks?.find((t: any) => t?.taskName === "crossShardGarrison")?.formation;
    // In-flight medics can still have the previous 38 HEAL body.
    const shots: any = creep.body?.filter((p: any) => p.type === RANGED_ATTACK).length || 0;
    if (formation === "A1H1" && slot % 2 === 1 && ![0, 1, 5, 6].includes(shots)) return false;
    const design = garrisonBodySpec(slot, formation, shots);
    return !!design && design.parts.every(([type, boost, n]: any) => creep.body?.filter((p: any) =>
        p.type === type && p.boost === boost && p.hits > 0).length >= n);
}

/** 侦察/落地报告是否还在有效期内（毫秒时间戳）。 */
function garrisonFresh(frame: any, maxAge: any): any {
    const age = Date.now() - frame?.observedAt;
    return age >= 0 && age <= maxAge;
}

/** 按强化倍率累加某类零件的战力/奶量（无强化按 1 倍）。 */
function garrisonPower(creep: any, type: any, ability: any, base: any): any {
    return (creep.body || []).reduce((n: any, p: any) => n + (p.type === type && p.hits > 0
        ? base * (global.BOOSTS?.[type]?.[p.boost]?.[ability] || 1) : 0), 0);
}

/** 某爬的基础火力 [远程, 近战]。 */
function garrisonWeapon(creep: any): any {
    return [garrisonPower(creep, RANGED_ATTACK, "rangedAttack", 10), garrisonPower(creep, ATTACK, "attack", 30)];
}

/** 按距离算一组 [远程, 近战] 火力能打到多少（≤3 远程、≤1 近战）。 */
function garrisonFirepower([ranged, melee]: any, distance: any): any {
    return (distance <= 3 ? ranged : 0) + (distance <= 1 ? melee : 0);
}

/** 估算下一 tick 落到这只爬身上的伤害（近战 ≤1 格、远程 ≤3 格）。 */
function garrisonIncoming(creep: any, hostiles: any): any {
    return hostiles.reduce((sum: any, h: any) => sum + (garrisonRange(h, creep) <= 1
        ? garrisonPower(h, ATTACK, "attack", 30) : 0) + (garrisonRange(h, creep) <= 3
            ? garrisonPower(h, RANGED_ATTACK, "rangedAttack", 10) : 0), 0);
}

/** 让 TOUGH 件先吃伤害，返回真正打到爬身上的伤害总量。 */
function garrisonDamageAfterTough(creep: any, incoming: any): any {
    let actual = 0;
    for (const p of creep.body || []) {
        if (!incoming || !(p.hits > 0)) continue;
        const factor = p.type === TOUGH ? global.BOOSTS?.[TOUGH]?.[p.boost]?.damage || 1 : 1;
        const portion = Math.min(incoming, p.hits / factor);
        incoming -= portion;
        actual += portion * factor;
    }
    return actual + incoming;
}

/** 房间敌对爬列表（优先用 room.getHostileCreeps 的缓存）。 */
function garrisonHostiles(room: any): any {
    return room.getHostileCreeps ? room.getHostileCreeps() : room.find(FIND_HOSTILE_CREEPS);
}

/** 这只敌对爬带不带攻击零件。 */
function garrisonArmed(hostile: any): any {
    return hostile.getActiveBodyparts(ATTACK) > 0 || hostile.getActiveBodyparts(RANGED_ATTACK) > 0;
}

function fortressGarrison(cfg: any): any {
    return !!(cfg?.safeZone || cfg?.fortress);
}

/** 守门人配置是否合法：坐标在房内、firstWave 为正整数。 */
function garrisonKeeperConfig(cfg: any): any {
    const p = cfg?.keeper;
    if (!p || !Number.isInteger(p.x) || !Number.isInteger(p.y) || !Number.isInteger(p.firstWave)
        || p.firstWave <= 0 || p.x < 2 || p.x > 47 || p.y < 3 || p.y > 47) return;
    return p;
}

// Only the destination can compare its clock to the activation marker.
// Permit one normal guard rotation in the final travel window, never builders.
function garrisonSafeLead(cfg: any): any {
    if (!gatePair(cfg) || portalPost(cfg) || !garrisonKeeperConfig(cfg)) return 0;
    return Math.min(GARRISON_MAX_LEAD, Math.max(650, Number(cfg.leadTicks) || GARRISON_MAX_LEAD));
}

/** 该波次是否属于守门人波次（非 defense cohort、达到 firstWave 且未被 releasedThrough 豁免）。 */
function garrisonKeeperWave(keeper: any, wave: any, cohort?: any): any {
    return cohort !== "defense" && !!keeper && wave >= keeper.firstWave && wave > (keeper.releasedThrough || 0);
}

/** defense cohort 用 cfg.guard 子配置，否则用 cfg 自身。 */
function garrisonDispatchState(cfg: any, cohort: any): any {
    return cohort === "defense" ? cfg?.guard : cfg;
}

function guardInterior(room: any, p: any): any {
    const z = guardZone(room);
    if (!z) return true;
    return p.x >= z.minX && p.x <= z.maxX && p.y >= z.minY && p.y <= z.maxY;
}

function guardInteriorPath(room: any, matrix: any, square: any = false): any {
    if (!guardZone(room)) return matrix;
    const z = guardZone(room); const m = matrix.clone();
    for (let x = 0; x < 50; x++) for (let y = 0; y < 50; y++) {
        if (x < z.minX || y < z.minY || x + (square ? 1 : 0) > z.maxX || y + (square ? 1 : 0) > z.maxY) m.set(x, y, 255);
    }
    return m;
}

/** 方阵成员走向自己的点位：区内只走显式一步，避免旧 moveTo 记忆把爬带到防区外。 */
function garrisonStepToPost(creep: any, post: any, entryRally: any = false): any {
    const { room, pos } = creep;
    if (entryRally && !guardInterior(room, pos) && !guardInterior(room, post))
        return creep.moveTo(post, {
            range: 0, maxRooms: 1, reusePath: 0, maxOps: 600, costCallback: (name: any, matrix: any): any => {
                if (name !== room.name) return false;
                const z = guardZone(room);
                for (let x = z.minX; x <= z.maxX; x++) for (let y = z.minY; y <= z.maxY; y++) matrix.set(x, y, 255);
                return matrix;
            },
        });
    if (!guardInterior(room, post)) return;
    if (!guardZone(room) || !guardInterior(room, pos))
        return creep.moveTo(post, { range: 0, maxRooms: 1, reusePath: 4, maxOps: 600 });
    if (creep.fatigue) return;
    // 区内直接下显式一步，不再让旧的 moveTo 记忆选到边界外的格子。
    const next: any = pos.findPathTo(post, {
        range: 0, maxRooms: 1, maxOps: 600,
        costCallback: (n: any, m: any): any => n === room.name ? guardInteriorPath(room, m) : false,
    })[0];
    if (next && guardInterior(room, next)) return creep.move(pos.getDirectionTo(next.x, next.y));
    return undefined;
}

/** 目标片是否已在「召唤中」（正在孵化，或已开放过门）。 */
function garrisonPreparing(frame: any): any {
    return frame?.prepare === true || frame?.open === true;
}

/** 该配置要监视的房间列表（fortress 配置会并入默认走廊，最多 4 个）。 */
function garrisonWatchRooms(cfg: any): any {
    if (!fortressGarrison(cfg)) return cfg.scoutRoom ? [cfg.scoutRoom] : [];
    const explicit: any[] = Array.isArray(cfg.watchRooms) ? cfg.watchRooms : [];
    const all: any[] = [...(cfg.landingRoute?.length > 2 ? [cfg.landingRoute.at(-2)] : []), ...explicit.filter((n: any) => /^[WE]\d+[NS]\d+$/.test(n))];
    return [...new Set<any>(all)].slice(0, 4);
}

/** 绊线报告是否还新鲜（≤180 tick）。 */
function freshTripwire(report: any): any {
    const age = Game.time - report?.tick;
    return age >= 0 && age <= 180;
}

/** 走廊绊线：把可疑敌情压成一份房间记忆（本 tick 已有就直接复用）。 */
function garrisonTripwire(room: any, cfg: any): any {
    if (!room || !cfg) return null;
    const mem: any = Memory.rooms[room.name] || (Memory.rooms[room.name] = {});
    if (mem.garrisonScout?.tick === Game.time && "preparing" in mem.garrisonScout) return mem.garrisonScout;
    const owner = (o: any): any => o.owner?.username;
    const player = (o: any): any => {
        const name = owner(o);
        if (!name || name === "Invader" || name === "Source Keeper") return false;
        const watched = cfg.watchOwners;
        return !Array.isArray(watched) || watched.length === 0 || watched.includes(name);
    };
    const creeps: any[] = garrisonHostiles(room).filter(player);
    const ranged = (c: any): any => c.getActiveBodyparts(RANGED_ATTACK);
    const healer = (c: any): any => c.getActiveBodyparts(HEAL);
    const threat = (c: any): any => ranged(c) >= 3 && healer(c) >= 1;
    const group: any[] = creeps.filter((c: any) => !c.spawning && threat(c));
    // 看不到敌人的 Memory，只能用当前可见的孵化状态或活跃身体；中立走廊里「集结」就是第一证据。
    const hostileSpawnType: any = typeof FIND_HOSTILE_SPAWNS !== "undefined" ? FIND_HOSTILE_SPAWNS : null;
    const spawns: any[] = (hostileSpawnType === null
        ? (typeof FIND_HOSTILE_STRUCTURES !== "undefined"
            ? room.find(FIND_HOSTILE_STRUCTURES).filter((s: any) => s.structureType === "spawn") : [])
        : room.find(hostileSpawnType)).filter((s: any) => {
            const name = s.spawning?.name;
            return s.spawning && player(s) && (/^hydralisk(?:_|\b)/i.test(name || "")
                || creeps.some((c: any) => c.name === name && c.spawning && threat(c)));
        });
    const assembled = group.some((c: any, i: number) => group.slice(i + 1).some((d: any) => owner(c) === owner(d) && garrisonRange(c, d) <= 5));
    const preparing = !!spawns.length || creeps.some((c: any) => c.spawning && threat(c)) || assembled;
    return mem.garrisonScout = {
        tick: Game.time, hydralisk: group.length > 0, preparing, assembled,
        spawns: spawns.map((s: any) => [s.spawning.name, s.spawning.remainingTime]),
        enemies: creeps.slice(0, 12).map((c: any) => ({
            name: c.name, owner: owner(c), x: c.pos?.x, y: c.pos?.y,
            attack: c.getActiveBodyparts(ATTACK), ranged: ranged(c), heal: healer(c),
        })),
    };
}

// The first attacker may land several tiles away from its medic. A
// confirmed firing position beside the return portal is different from
// a distant hostile in the same highway. Unknown vision is not a clear.
function garrisonPortalCamp(cfg: any): any {
    const route = garrisonLandmarks(cfg);
    const room = route && Game.rooms[route.landingRoom];
    if (!room?.find) return;
    const portals = room.find(FIND_STRUCTURES).filter((s: any) => s.structureType === "portal"
        && s.destination?.shard === cfg.originShard && s.destination.room === route.path[0].roomName);
    if (!portals.length) return false;
    // A quartet arrives sequentially and scatters. Two attackers can
    // close from beyond the immediate ring before both medics regroup.
    // Count each portal separately and leave distant solo traffic alone.
    const armed = garrisonHostiles(room).filter((c: any) => !c.spawning && garrisonArmed(c));
    return portals.some((p: any) => {
        let nearby = 0;
        for (const c of armed) {
            const d = garrisonRange(c, p);
            if (d <= 5 || (d <= 10 && ++nearby >= 2)) return true;
        }
        return false;
    });
}

// A one-pair patrol can stage while the destination observer watches.
// A gap in vision never advances the safe interval.
function portalGuardReady(api: any, name: any): any {
    const cfg = api.config(name); const room = Game.rooms[name];
    if (!cfg || !portalPost(cfg) || !guardRoom(room, cfg)) return false;
    const status = api.keeperStatus(room);
    return !!status?.ready && status.members?.length === 2 && status.members.every((n: any) =>
        (Game.creeps[n]?.ticksToLive as any) > 180 && garrisonRange(Game.creeps[n], cfg.portalPost) <= 3);
}
function pairPortalWindow(cfg: any): any {
    const route = garrisonLandmarks(cfg); const room = route && Game.rooms[route.landingRoom];
    const state: any = cfg.portalWindow ||= {};
    const portals = room?.find(FIND_STRUCTURES).filter((p: any) => p.structureType === "portal"
        && p.destination?.shard === cfg.originShard && p.destination.room === route.path[0].roomName);
    if (room && !room.controller?.owner && portals?.length) {
        const near = garrisonHostiles(room).filter((e: any) => !e.spawning && garrisonArmed(e)
            && portals.some((p: any) => garrisonRange(p, e) <= 10));
        const weak = near.length === 1 && !near[0].getActiveBodyparts(ATTACK)
            && garrisonPower(near[0], RANGED_ATTACK, "rangedAttack", 10) <= 240;
        if ((near.length && !weak) || room.find(FIND_HOSTILE_POWER_CREEPS).length) {
            delete state.since;
        } else if (state.since == null || Game.time - state.seen > 12) state.since = Game.time;
        state.seen = Game.time;
    }
    return state.since != null && Game.time - state.seen <= 10 && Game.time - state.since >= 100;
}

/** 落地房是否安全：控制器无主、没有武装爬/力量爬/塔。 */
function garrisonLandingClear(room: any): any {
    return !room.controller?.owner && !garrisonHostiles(room).some(garrisonArmed)
        && !room.find(FIND_HOSTILE_POWER_CREEPS).length
        && !room.find(FIND_HOSTILE_STRUCTURES, { filter: (s: any) => s.structureType === STRUCTURE_TOWER }).length;
}

/** 该房是否被 cfg.corridorDefense 授权给当前波次做走廊防御（目标片、非防御 cohort、同波次）。 */
function garrisonCorridorAuthorized(roomName: any, task: any): any {
    const order = Memory[GARRISON_MEMORY_KEY]?.[task.roomName]?.corridorDefense;
    return Game.shard.name === task.targetShard && order?.roomName === roomName
        && Number.isInteger(order.wave) && order.wave === task.wave && task.cohort !== "defense";
}

// Only fully boosted melee columns can take an alternate crossing.
// Keep the civilian route closed until the armed camp actually clears.
function originGuardLane(room: any, task: any): any {
    return gateColumn(task) && task.originShard === Game.shard.name &&
        task.originRoute?.includes(room?.name) && room.name !== task.homeRoom && !room.controller?.owner &&
        !room.find(FIND_HOSTILE_POWER_CREEPS).length &&
        !room.find(FIND_HOSTILE_STRUCTURES, { filter: (s: any) => s.structureType === STRUCTURE_TOWER || s.structureType === "invaderCore" }).length;
}

/** 目标房被武装敌人堵住时，给 A1H1/A2H2 门卫列挑一个敌人罩不到的替代出口。 */
function guardBypass(room: any, next: any, task: any, front: any): any {
    const dest: any = Game.rooms[next];
    const origin = dest && originGuardLane(dest, task);
    if (!dest || dest.controller?.owner || !gateColumn(task)
        || !origin && (Game.shard.name !== task.targetShard || !task.landingRoute?.includes(next)) || next === task.roomName
        || dest.find(FIND_HOSTILE_POWER_CREEPS).length
        || dest.find(FIND_HOSTILE_STRUCTURES, { filter: (s: any) => s.structureType === STRUCTURE_TOWER }).length) return undefined;
    const enemies = garrisonHostiles(dest).filter(garrisonArmed);
    if (!enemies.length) return undefined;
    const dir: any = Game.map.findExit(room.name, next);
    if (!(dir > 0)) return undefined;
    const terrain: any = dest.getTerrain();
    const exits: any = room.find(dir).filter((exit: any) => {
        const p = garrisonEntryTile(exit);
        if (!p || enemies.some((c: any) => garrisonRange(c, p) < 9)) return false;
        const x = Math.min(48, Math.max(1, p.x)); const y = Math.min(48, Math.max(1, p.y));
        return !(terrain.get(x, y) & TERRAIN_MASK_WALL);
    });
    const order: any = front.memory.tasks.find((t: any) => t.taskName === "crossShardGarrison");
    const last = order?.bypassExit;
    const cached = last?.room === room.name && Game.time - last.tick < 12 && exits.find((p: any) => p.x === last.x && p.y === last.y);
    if (cached) return cached;
    const exit = exits.length ? front.pos.findClosestByPath(exits, { ignoreCreeps: true, maxRooms: 1 }) : undefined;
    if (exit && order) order.bypassExit = { room: room.name, x: exit.x, y: exit.y, tick: Game.time };
    return exit;
}

/** 下一间房能不能过：自己的房可过，中立房要求无主且无武装敌情。 */
function garrisonCanAdvance(next: any, task: any, arrived: any): any {
    if (next === task.roomName) return true; // 自己的房可能正需要主动防御
    const room: any = Game.rooms[next];
    if (arrived && garrisonCorridorAuthorized(next, task)) return !room?.controller?.owner;
    if (arrived) return !!room && (room._garrisonRouteClear ??= garrisonLandingClear(room));
    return !room || (!room.controller?.owner || room.controller.my) && !garrisonHostiles(room).some(garrisonArmed);
}

/** 校验并取出一组路线地标（传送门路径、落地房、两条腿的路线与出发路线）。 */
function garrisonLandmarks(cfg: any): any {
    const exit = cfg.path?.path?.[0];
    if (cfg.path?.path?.length !== 1 || !exit || exit.shard !== cfg.originShard) return;
    // 跨片落地是目的房里的任意一格，不是对面的返回传送门；这里只钉死房间名。
    const landingRoom = cfg.landingRoom || exit.roomName;
    const route = cfg.landingRoute || [landingRoom, cfg.roomName];
    if (!Array.isArray(route) || route[0] !== landingRoom || route[route.length - 1] !== cfg.roomName) return;
    const originRoute = cfg.originRoute || [cfg.spawnRoom, exit.roomName];
    if (!Array.isArray(originRoute) || originRoute[0] !== cfg.spawnRoom || originRoute[originRoute.length - 1] !== exit.roomName) return;
    return { path: cfg.path.path, landingRoom, route, originRoute };
}

// Two adjacent columns can exchange front tiles forever while each
// medic waits behind the other front. In a safe transit room, advance
// the compact group as one chain until the pairs separate cleanly.
function advanceGateChain(room: any, wave: any, exit: any): any {
    if (wave.length !== 4 || wave.some((c: any) => c.room !== room || c.fatigue || c.pos.isBorder()
        || c.hits !== c.hitsMax || garrisonRange(c, exit) <= 1)) return false;
    const fronts: [any, any] = [wave[0], wave[2]];
    if (garrisonRange(...fronts) > 1 || garrisonRange(wave[0], wave[1]) <= 1
        && garrisonRange(wave[2], wave[3]) <= 1) return false;
    if (garrisonHostiles(room).some((h: any) => garrisonArmed(h) && wave.some((c: any) => garrisonRange(c, h) <= 12))) return false;
    const chain = (path: any, rest: any): any => {
        if (!rest.length) return path;
        for (const c of rest) if (garrisonRange(path[path.length - 1], c) === 1) {
            const order = chain([...path, c], rest.filter((o: any) => o !== c));
            if (order) return order;
        }
    };
    fronts.sort((a: any, b: any) => garrisonRange(a, exit) - garrisonRange(b, exit));
    for (const front of fronts) {
        const order = chain([front], wave.filter((o: any) => o !== front));
        if (!order) continue;
        const step = front.pos.findPathTo(exit, { range: 0, maxRooms: 1, maxOps: 600, ignoreCreeps: false,
            costCallback: (n: any, m: any): any => avoidPortalTiles(room, n, m) })[0];
        if (!step || wave.some((c: any) => garrisonRange(c, step) === 0) || step.x === 0 || step.y === 0
            || step.x === 49 || step.y === 49) continue;
        for (let i = 0; i < 4; i++) {
            const c = order[i]; const p = i ? order[i - 1].pos : step;
            c._gateChainTick = Game.time;
            c.move(c.pos.getDirectionTo(p.x, p.y));
        }
        return true;
    }
    return false;
}

/** 单只跨房移动：先走到出口格再 move 出去，传送门格子标成不可走。 */
function garrisonTravel(creep: any, nextRoom: any, chosen?: any): any {
    const exit: any = Game.map.findExit(creep.room.name, nextRoom);
    if (exit < 0) return;
    const border: any = chosen ? new RoomPosition(chosen.x, chosen.y, creep.room.name) : creep.pos.findClosestByRange(exit);
    if (!border) return;
    if (creep.pos.isEqualTo(border)) creep.move(exit);
    else creep.moveTo(border, {
        range: 0, maxRooms: 1, reusePath: 8, maxOps: 1200, costCallback: (name: any, matrix: any) => {
            if (name !== creep.room.name) return matrix;
            for (const obj of creep.room.find(FIND_STRUCTURES, { filter: (s: any) => s.structureType === "portal" }))
                matrix.set(obj.pos.x, obj.pos.y, 255);
            return matrix;
        },
    });
    return undefined;
}

/** 四人方阵的左上角坐标；没摆成整齐 2x2 就返回 undefined。 */
function garrisonPivot(crew: any): any {
    if (crew.length !== 4 || !crew.every((c: any) => c.room.name === crew[0].room.name)) return;
    const x = Math.min(...crew.map((c: any) => c.pos.x)); const y = Math.min(...crew.map((c: any) => c.pos.y));
    if (new Set<any>(crew.map((c: any) => c.pos.x * 50 + c.pos.y)).size !== 4
        || crew.some((c: any) => c.pos.x > x + 1 || c.pos.y > y + 1)) return;
    return new RoomPosition(x, y, crew[0].room.name);
}

/** 本房不可走的格子集合（传送门/天然障碍/别人的 rampart/别人的爬）。 */
function garrisonBlocks(room: any, crew: any): any {
    const closed: any = new Set<any>(); const own: any = new Set<any>(crew.map((c: any) => c.id || c.name));
    for (const s of room.find(FIND_STRUCTURES)) {
        if (s.structureType === "portal" || OBSTACLE_OBJECT_TYPES.includes(s.structureType)
            || (s.structureType === "rampart" && !s.my && !s.isPublic)) closed.add(s.pos.x * 50 + s.pos.y);
    }
    for (const c of room.find(FIND_CREEPS)) if (!own.has(c.id || c.name)) closed.add(c.pos.x * 50 + c.pos.y);
    return closed;
}

/** 本房自己拥有的 rampart 覆盖表：格子整数键 → rampart（按房缓存）。 */
function garrisonOwnedCover(room: any): any {
    return room._garrisonOwnedCover ??= new Map(room.find(FIND_STRUCTURES)
        .filter((s: any) => s.structureType === "rampart" && s.my && s.hits > 0)
        .map((s: any): [number, any] => [s.pos.x * 50 + s.pos.y, s]));
}

/** 该格是否有健康（非公开且 ≥10 万 hits）的自有 rampart 可掩护。 */
function garrisonHealthyCover(cover: any, cell: any): any {
    const ramp = cover?.get(cell);
    return !!ramp && !ramp.isPublic && ramp.hits >= 100000;
}

/** 先扣掉该格 rampart 的掩护量（并为同轮齐射先拆罩预留伤害），得到真正落到爬身上的原始伤害。 */
function garrisonRawAfterCover(pos: any, hostiles: any, cover: any): any {
    const ramp = cover?.get(pos.x * 50 + pos.y);
    const raw = garrisonIncoming(pos, hostiles);
    if (!ramp || !raw) return raw;
    // rampart 先于爬的 TOUGH 吃伤害；同一轮齐射里若拆墙先把罩打掉，后面的伤害照常落到爬身上。
    const dismantle = hostiles.reduce((n: any, h: any) => garrisonRange(h, pos) <= 1 ? n +
        Math.max(0, garrisonPower(h, WORK, "dismantle", 50) - garrisonPower(h, ATTACK, "attack", 30)) : n, 0);
    return Math.max(0, raw - Math.max(0, ramp.hits - dismantle));
}

/** 在指定坐标上估算某爬下一 tick 的实际受伤（含罩与 TOUGH）。 */
function garrisonIncomingOn(creep: any, pos: any, hostiles: any, cover: any): any {
    return garrisonDamageAfterTough(creep, garrisonRawAfterCover(pos, hostiles, cover));
}

/**
 * 集中治疗规划：按治疗量降序的奶妈依次选患者，每选一次就扣减预测伤害再重排，
 * 避免多个奶妈叠在同一个已经回满的目标上；远程治疗会占用远程攻击 intent，
 * 所以能射击的奶妈只在目标存亡攸关（剩余血量 < 45%）时才放弃射击。
 */
function garrisonPlanHealing(crew: any, incoming: any, canShoot: any = new Set<any>()): any {
    const projected: any = new Map(crew.map((c: any): [string, any] => [c.name, c.hitsMax - c.hits + incoming.get(c.name)]));
    const heal: any = new Map();
    const medics = crew.filter((c: any) => c.getActiveBodyparts(HEAL) > 0).sort((a: any, b: any) =>
        garrisonPower(b, HEAL, "heal", 12) - garrisonPower(a, HEAL, "heal", 12)
        || a.getActiveBodyparts(RANGED_ATTACK) - b.getActiveBodyparts(RANGED_ATTACK)
        || a.name.localeCompare(b.name));
    for (const [i, medic] of medics.entries()) {
        let best: any;
        for (const c of crew) {
            const distance = garrisonRange(medic, c); const loss = projected.get(c.name);
            if (distance > 3 || loss <= 0) continue;
            const direct = distance <= 1; const amount = garrisonPower(medic, HEAL, direct ? "heal" : "rangedHeal", direct ? 12 : 4);
            const left = c.hitsMax - loss;
            // 直接治疗能与射击并存；远程治疗占远程 intent，只为保命才用。
            if (!direct && canShoot.has(medic.name) && left >= c.hitsMax * 0.45) continue;
            // 区分「保命」与「超出剩余在射程内治疗预算」的目标；能救下来就继续叠。
            const reserve = left <= 0 ? medics.slice(i + 1).reduce((total: any, other: any) => {
                const d = garrisonRange(other, c);
                return total + (d <= 3 ? garrisonPower(other, HEAL, d <= 1 ? "heal" : "rangedHeal", d <= 1 ? 12 : 4) : 0);
            }, 0) : 0;
            const tier = left <= 0 ? (left + amount + reserve > 0 ? 3 : 0) : left < c.hitsMax * 0.45 ? 2 : 1;
            const score = Math.min(amount, loss) - Math.max(0, left) / 4;
            if (!best || tier > best.tier || tier === best.tier && score > best.score)
                best = { patient: c, direct, amount, tier, score };
        }
        if (!best) continue;
        const { patient, direct, amount } = best;
        heal.set(medic.name, { patient, direct });
        // 每次决策后重排：已回满的目标在别人快死时不再抢治疗。
        projected.set(patient.name, projected.get(patient.name) - amount);
    }
    return { projected, heal };
}

/** 2x2 方阵能否摆在这个左上角（不压墙、不压占用格、留一格边）。 */
function garrisonSquareLegal(room: any, x: any, y: any, closed: any, terrain: any): any {
    return x >= 1 && y >= 1 && x < 48 && y < 48 && GARRISON_OFFSETS.slice(0, 4).every(([dx, dy]: any[]) =>
        terrain.get(x + dx, y + dy) !== TERRAIN_MASK_WALL && !closed.has((x + dx) * 50 + y + dy));
}

// 单列过境结束在房间边缘而不是敌后的驻点：进争议区前先在近处重新摆成方阵。
/** 在防守区外挑一个最近的合法 2x2 作为入场集结点（避开敌人齐射圈）。 */
function garrisonEntryMuster(room: any, slots: any, crew: any, hostiles: any): any {
    const closed = garrisonBlocks(room, crew); const terrain: any = Game.map.getRoomTerrain(room.name);
    const cx = Math.round(crew.reduce((sum: any, c: any) => sum + c.pos.x, 0) / crew.length);
    const cy = Math.round(crew.reduce((sum: any, c: any) => sum + c.pos.y, 0) / crew.length);
    let best: any; let score = Infinity;
    for (let x = cx - 4; x <= cx + 4; x++) for (let y = cy - 4; y <= cy + 4; y++) {
        if (!garrisonSquareLegal(room, x, y, closed, terrain)) continue;
        const posts = GARRISON_OFFSETS.slice(0, 4).map(([dx, dy]: any) => ({ x: x + dx, y: y + dy, roomName: room.name }));
        if (posts.some((pos: any) => guardInterior(room, pos))) continue;
        // 别把集结点摆进敌人的齐射圈，也别让领头的自己越线。
        const cost = posts.reduce((sum: any, p: any, i: number) => slots[i] ? sum + garrisonRange(p, slots[i].pos) * 30
            + garrisonIncomingOn(slots[i], p, hostiles, null) : sum, 0);
        if (cost < score) { best = posts; score = cost; }
    }
    return best?.map((p: any) => new RoomPosition(p.x, p.y, room.name)) || [];
}

/** 选择防守区里的射击位：优先有 rampart 掩护、火力能覆盖敌人且不在敌人齐射里的 2x2。 */
function garrisonFiringPosts(room: any, crew: any, hostiles: any, cover: any, pressInside: any = false, threats: any = hostiles): any {
    if (!pressInside && !cover.size) return [];
    const terrain: any = Game.map.getRoomTerrain(room.name); const closed = garrisonBlocks(room, crew);
    const pivot = garrisonPivot(crew);
    const weapons: any = crew.map(garrisonWeapon);
    const offsets: any = pivot ? crew.map((c: any) => [c.pos.x - pivot.x, c.pos.y - pivot.y]) : GARRISON_OFFSETS.slice(0, 4);
    const origins: any = new Set<any>();
    if (pressInside) {
        const z = guardZone(room);
        if (!z) return [];
        for (let x = z.minX; x < z.maxX; x++) for (let y = z.minY; y < z.maxY; y++) {
            if (hostiles.some((h: any) => h.pos.x >= x - 3 && h.pos.x <= x + 4 && h.pos.y >= y - 3 && h.pos.y <= y + 4)) origins.add(x * 50 + y);
        }
    } else for (const cell of cover.keys()) {
        if (!garrisonHealthyCover(cover, cell)) continue;
        const x = Math.floor(cell / 50); const y = cell % 50;
        for (const [dx, dy] of GARRISON_OFFSETS.slice(0, 4))
            if (x - dx >= 1 && y - dy >= 1) origins.add((x - dx) * 50 + y - dy);
    }
    let best: any; let score = -Infinity;
    for (const cell of origins) {
        const x = Math.floor(cell / 50); const y = cell % 50;
        if (!garrisonSquareLegal(room, x, y, closed, terrain)) continue;
        const posts = offsets.map(([dx, dy]: any) => ({ x: x + dx, y: y + dy, roomName: room.name }));
        if (posts.some((p: any) => !guardInterior(room, p) || garrisonRange(p, room.controller) <= 2)) continue;
        const shots = posts.reduce((sum: any, p: any, i: number) => sum + Math.max(0, ...hostiles.map((h: any) =>
            garrisonFirepower(weapons[i], garrisonRange(p, h)))), 0);
        if (!shots) continue;
        const sheltered = posts.reduce((sum: any, p: any, i: number) => sum + (garrisonHealthyCover(cover, p.x * 50 + p.y) ? (i % 2 === 0 ? 2 : 1) : 0), 0);
        const distance = Math.max(...posts.map((p: any, i: number) => garrisonRange(p, crew[i].pos)));
        // 在基地里，对入侵者的射程比待着的掩体更重要：别为掩体牺牲射界。
        if (pressInside && posts.some((p: any, i: number) => garrisonIncomingOn(crew[i], p, threats, cover) > crew[i].hits * 0.35)) continue;
        const value = pressInside ? shots * 3 + sheltered * 20 - distance * 35 : sheltered * 500 + shots - distance * 20;
        if (value > score) {
            // slot 0 始终是左上角导航目标（即使实际方阵旋转了）；掩体分用实际偏移算。
            best = GARRISON_OFFSETS.slice(0, 4).map(([dx, dy]: any) => ({ x: x + dx, y: y + dy }));
            score = value;
        }
    }
    return best?.map((p: any) => new RoomPosition(p.x, p.y, room.name)) || [];
}

/** 受掩护重组/撤回计划的缓存：房名 → {wave, posts, until}。 */
const garrisonReformRetreat: any = Object.create(null);
/** 格子整数键。 */
const garrisonCell = (p: any): any => p.x * 50 + p.y;

/**
 * 受伤时钻罩重组（或沿上一次撤退计划继续）：只在有成员站在健康 rampart 上、或正在撤退、
 * 或仍在挨打时启用。把每个成员到候选点位的短路径按「会被打多少」定价，
 * 避开敌人射程与阻塞格；找不到计划就原地 hold，不单独后撤、也不丢下罩里的同伴。
 */
function garrisonProtectedReform(room: any, slots: any, hostiles: any, cover: any, innerPosts: any, wave: any, underFire: any = false): any {
    const crew = slots.filter(Boolean);
    const held = slots.map((c: any) => c && garrisonHealthyCover(cover, garrisonCell(c.pos)) ? c.pos : null);
    const first = held.find(Boolean);
    const previous = garrisonReformRetreat[room.name];
    const continuing = !!previous && previous.wave === wave && previous.until >= Game.time;
    if (!first && !continuing && !underFire) return;
    const occupied: any = new Set<any>(crew.map((c: any) => garrisonCell(c.pos)));
    const blocked = garrisonBlocks(room, crew); const terrain: any = Game.map.getRoomTerrain(room.name);
    const cache: any = slots.map(() => new Map<any, any>());
    const damage: any = slots.map(() => new Map<any, any>());
    const rawDamage: any = new Map<any, any>();
    const risk = (i: any, p: any): any => {
        const k = garrisonCell(p); const values = damage[i];
        if (!rawDamage.has(k)) rawDamage.set(k, garrisonRawAfterCover(p, hostiles, cover));
        if (!values.has(k)) values.set(k, garrisonDamageAfterTough(slots[i], rawDamage.get(k)));
        return values.get(k);
    };
    const path = (i: any, post: any): any => {
        const creep = slots[i]; const start = creep.pos; const k = garrisonCell(post); const paths = cache[i];
        if (paths.has(k)) return paths.get(k);
        const result = (): any => {
            const ceiling = creep.hits * 0.85;
            if (garrisonCell(start) === k) return risk(i, post) < ceiling ? [] : undefined;
            if (creep.getActiveBodyparts(MOVE) <= 0 || !start.findPathTo || occupied.has(k)
                || garrisonRange(start, post) > 12) return;
            const route: any = start.findPathTo(new RoomPosition(post.x, post.y, room.name), {
                range: 0, maxRooms: 1, maxOps: 350, ignoreCreeps: false,
                costCallback: (name: any, matrix: any): any => {
                    if (name !== room.name) return false;
                    if (guardInterior(room, start)) matrix = guardInteriorPath(room, matrix);
                    // 在这条短路径周边的小方框里给危险定价；下面再逐格硬校验实际路线。
                    for (let x = Math.max(1, Math.min(start.x, post.x) - 2); x <= Math.min(48, Math.max(start.x, post.x) + 2); x++)
                        for (let y = Math.max(1, Math.min(start.y, post.y) - 2); y <= Math.min(48, Math.max(start.y, post.y) + 2); y++) {
                            const p = { x, y }; const key = garrisonCell(p);
                            if (key === garrisonCell(start)) continue;
                            const cost = matrix.get(x, y); const incoming = risk(i, p);
                            if (cost === 255) continue;
                            if (blocked.has(key) || occupied.has(key) || incoming >= ceiling) matrix.set(x, y, 255);
                            else if (incoming) matrix.set(x, y, Math.min(254, Math.max(cost, 2) + Math.ceil(incoming / 25)));
                        }
                    return matrix;
                },
            }) || [];
            if (!route.length || route.length > 12 || garrisonCell(route[route.length - 1]) !== k) return;
            let prior = start; let loss = 0;
            for (const p of route) {
                const cell = garrisonCell(p);
                if (garrisonRange(prior, p) !== 1 || blocked.has(cell) || occupied.has(cell)
                    || terrain.get(p.x, p.y) === TERRAIN_MASK_WALL
                    || guardInterior(room, prior) && !guardInterior(room, p)) return;
                loss += risk(i, p);
                if (loss >= ceiling) return;
                prior = p;
            }
            return route;
        };
        const value = result();
        paths.set(k, value);
        return value;
    };
    const routePlan = (posts: any, mode: any): any => {
        const steps: any = new Map(); const reserved: any = new Set<any>();
        if (mode === "retreat" && crew.some((c: any) => c.fatigue)) return;
        for (let i = 0; i < slots.length; i++) {
            const c = slots[i]; const post = posts[i];
            if (!c) continue;
            if (!post) return;
            const route = path(i, post); const p = route?.[0];
            if (!route || p && reserved.has(garrisonCell(p))) return;
            if (p) { reserved.add(garrisonCell(p)); if (!c.fatigue) steps.set(c.name, p); }
        }
        return { mode, steps };
    };
    if (continuing) {
        const plan = routePlan(previous.posts, "retreat");
        if (plan) return plan;
        // 新的障碍/敌人可能让所有步都失效。别让撤退各自为战，也别丢下罩里的成员。
        return { mode: "hold", steps: new Map() };
    }

    const choices: any[] = [];
    const local: any = first ? GARRISON_OFFSETS.slice(0, 4).map(([dx, dy]: any) => [first.x - dx, first.y - dy]) : [];
    if (!first) {
        const x = Math.round(crew.reduce((n: any, c: any) => n + c.pos.x, 0) / crew.length);
        const y = Math.round(crew.reduce((n: any, c: any) => n + c.pos.y, 0) / crew.length);
        for (let a = x - 2; a <= x + 1; a++) for (let b = y - 2; b <= y + 1; b++) local.push([a, b]);
    }
    const outside = crew.every((c: any) => !guardInterior(room, c.pos));
    for (const [x, y] of local) {
        if (!garrisonSquareLegal(room, x, y, blocked, terrain)) continue;
        const cells = GARRISON_OFFSETS.slice(0, 4).map(([a, b]: any) => ({ x: x + a, y: y + b, roomName: room.name }));
        if (cells.some((p: any) => guardInterior(room, p) === outside) || held.some((p: any) => p && !cells.some((q: any) => garrisonCell(p) === garrisonCell(q)))) continue;
        const taken: any = new Set<any>(held.filter(Boolean).map(garrisonCell));
        const options: any = Array.from(held);
        const assign = (i: any, score: any): any => {
            if (i === slots.length) { choices.push({ posts: options.slice(), score, pivot: x * 50 + y }); return; }
            if (!slots[i] || held[i]) { assign(i + 1, score); return; }
            for (const p of cells) {
                const key = garrisonCell(p);
                if (taken.has(key) || occupied.has(key) && key !== garrisonCell(slots[i].pos)) continue;
                taken.add(key); options[i] = p;
                assign(i + 1, score + garrisonRange(slots[i].pos, p) * 30 + risk(i, p) - (garrisonHealthyCover(cover, key) ? 60 : 0));
                taken.delete(key);
            }
            return undefined;
        };
        assign(0, 0);
    }
    choices.sort((a: any, b: any) => a.score - b.score);
    const tried: any = new Map<any, any>();
    let attempts = 0;
    for (const { posts, pivot } of choices) {
        if (!first) {
            const count = tried.get(pivot) || 0;
            if (count >= 2) continue;
            if (attempts++ >= 12) break;
            tried.set(pivot, count + 1);
        }
        const plan = routePlan(posts, "regroup");
        if (plan) return plan;
    }
    const retreat = routePlan(innerPosts, "retreat");
    if (retreat && retreat.steps.size) {
        garrisonReformRetreat[room.name] = { wave, posts: innerPosts, until: Game.time + 12 };
        return retreat;
    }
    return { mode: "hold", steps: new Map() };
}

/**
 * 一波被拆到路线两头时，落后的那半往前走一间房。
 * 2026-11-28 实测：wave 84534470 前半停在 W31N56 (41,47)、后半在 W31N55 (2,15)，
 * 1300+ tick 零移动、剩 136 tick 寿命；落地腿同样（wave 84542970，约 900 tick）。
 * 只有真的有人已经在前面的房里才动，而且只走进 garrisonCanAdvance 判定为空的房。
 */
function garrisonRejoinStep(creep: any, task: any, crew: any, arrived: any): any {
    // 落地腿也会死锁：三个过了边界在集合点等第四个，落后的那个在隔壁房自己的点等。
    if (Game.shard.name !== (arrived ? task.targetShard : task.originShard)) return false;
    const route = arrived ? task.landingRoute : task.originRoute;
    if (!Array.isArray(route)) return false;
    const index = route.indexOf(creep.room.name);
    if (index < 0) return false;
    const ahead = crew.some((c: any) => c !== creep && !c.spawning && c.room.name !== creep.room.name
        && route.indexOf(c.room.name) > index);
    if (!ahead) return false;
    const next = route[index + 1];
    if (!next) return false;
    // 出发腿只有整队才能过（且必须走传送门）；目标房要以完整一波到达。
    if (!arrived && next === task.roomName && next !== task.portalPath?.[0]?.roomName) return false;
    if (!garrisonCanAdvance(next, task, arrived)) {
        // If a split pair loses roomExit, rejoin at the partner's actual
        // crossing instead of waiting for a distant hostile to disappear.
        const dest = Game.rooms[next]; const partner = crew.find((c: any) => c.room === dest);
        // A2H2 moves as two pairs. A broad bypass can cross before the
        // leader writes roomExit. Keep the same checks for either column.
        const landingLane = arrived && gateColumn(task) && next !== task.roomName
            && dest && !dest.controller?.owner && !dest.find(FIND_HOSTILE_POWER_CREEPS).length
            && !dest.find(FIND_HOSTILE_STRUCTURES, { filter: (s: any) => s.structureType === STRUCTURE_TOWER
                || s.structureType === "invaderCore" }).length;
        if (!partner || !(arrived ? landingLane : originGuardLane(dest, task)) || crew.length !== 2 ||
            !crew.every((c: any) => garrisonBodyReady(c, c.memory.tasks.find((t: any) => t.taskName === "crossShardGarrison")?.slot))) return false;
        const dir: any = Game.map.findExit(creep.room.name, next);
        const exits: any = dir > 0 && creep.room.find(dir).filter((p: any) => {
            const q = garrisonEntryTile(p);
            return q && garrisonRange(q, partner) <= (arrived ? 2 : 4) &&
                !garrisonHostiles(dest).some((e: any) => garrisonArmed(e) && garrisonRange(e, q) <= (arrived ? 6 : 4));
        });
        if (!exits?.length) return false;
        exits.sort((a: any, b: any) => garrisonRange(a, creep) - garrisonRange(b, creep));
        // Two columns can reach the same alternative gate in the same tick.
        // Keep their trailing medics from competing for one border tile.
        if (task.gateColumn) {
            const claimed: any = creep.room._guardRejoinExits ||= new Set();
            const chosen = exits.find((p: any) => !claimed.has(p.x * 50 + p.y));
            if (!chosen) return false;
            claimed.add(chosen.x * 50 + chosen.y);
            garrisonTravel(creep, next, chosen);
            return true;
        }
        garrisonTravel(creep, next, exits[0]);
        return true;
    }
    const gate = arrived ? undefined : Memory.crossShardGarrisons?.[task.roomName]?.originExits?.[creep.room.name];
    garrisonTravel(creep, next, gate ? { x: gate.x, y: gate.y } : undefined);
    return true;
}

/** 在一个房里整队：找最近的合法 2x2 左上角，各自走到自己的点位；返回是否已在点位上/可达。 */
function garrisonMuster(creep: any, task: any, crew: any, baseOverride?: any): any {
    // 在家或在分段过境后集结，是普通房里唯一的自主移动；方阵没齐之前谁都不许离开。
    const room = creep.room; const key = room.name + ":" + task.roomName + ":" + task.wave + (baseOverride ? ":handover" : "");
    let p = garrisonMusterCache[key];
    if (!p || Game.time - p.tick > 30) {
        const preferred = Game.shard.name === task.originShard && Memory.crossShardGarrisons?.[task.roomName]?.muster?.[room.name];
        const base = baseOverride || preferred || (task.roomExit?.to === room.name && task.roomExit.landing)
            || (room.name === task.homeRoom && room.spawn?.[0]?.pos) || creep.pos;
        const terrain: any = Game.map.getRoomTerrain(room.name); const closed = garrisonBlocks(room, crew);
        let best: any; let rank = Infinity;
        for (let x = base.x - 5; x <= base.x + 5; x++) for (let y = base.y - 5; y <= base.y + 5; y++) {
            if (!garrisonSquareLegal(room, x, y, closed, terrain)) continue;
            if (!GARRISON_OFFSETS.every(([a, b]: any) => guardInterior(room, { x: x + a, y: y + b }))) continue;
            const r = garrisonRange({ x, y }, base);
            if (r < rank) { rank = r; best = { x, y, tick: Game.time }; }
        }
        p = best;
        if (p) garrisonMusterCache[key] = p;
    }
    const slot = GARRISON_OFFSETS[task.slot];
    if (!p || !slot) return false;
    const post = new RoomPosition(p.x + slot[0], p.y + slot[1], room.name);
    if (creep.pos.isEqualTo(post)) return true;
    const rc = garrisonStepToPost(creep, post);
    return typeof ERR_NO_PATH === "undefined" || rc !== ERR_NO_PATH;
}

/** 走廊防御已授权时，门卫列（单列）按顺序走过下一个房（领队先走、后续跟随排队）。 */
function garrisonCorridorColumn(creep: any, task: any, crew: any, next: any, gate: any): any {
    if (!next || !garrisonCanAdvance(next, task, true) || crew.some((c: any) => c.fatigue)) return;
    const room = creep.room; const dir: any = Game.map.findExit(room.name, next);
    if (dir < 0) return;
    const exit: any = gate ? room.find(dir).find((p: any) => p.x === gate.x && p.y === gate.y) : crew[0].pos.findClosestByRange(dir);
    if (!exit) return;
    const order = crew.slice().sort((a: any, b: any) => garrisonRange(a, exit) - garrisonRange(b, exit) || a.name.localeCompare(b.name));
    const connected = order.every((c: any, i: number) => i === 0 || garrisonRange(c, order[i - 1]) <= 1); const index = order.indexOf(creep);
    if (connected && garrisonRange(order[0], exit) === 0) {
        const landing = { x: exit.x, y: exit.y };
        if (dir === LEFT) landing.x = 49; else if (dir === RIGHT) landing.x = 0;
        else if (dir === TOP) landing.y = 49; else landing.y = 0;
        const crossing = { from: room.name, to: next, exit: { x: exit.x, y: exit.y }, landing };
        for (const c of crew) global.CrossShardGarrison.spec(c).roomExit = crossing;
        return garrisonTravel(creep, next, exit);
    }
    if (index === 0) { if (connected) creep.moveTo(exit, { maxRooms: 1, range: 0, reusePath: 3 }); return; }
    const prev = order[index - 1];
    if (connected || garrisonRange(creep, prev) > 1) creep.moveTo(prev.pos, { maxRooms: 1, range: connected ? 0 : 1, reusePath: 2 });
    return undefined;
}

/** 整队朝一个方向挪一格（8 方向 + 原地）；同一 key 每 tick 只发一次。 */
function garrisonMoveSquare(crew: any, direction: any, key: any): any {
    if (!direction || crew.some((c: any) => c.fatigue || c.getActiveBodyparts(MOVE) <= 0)) return false;
    const step = [[0, 0], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]][direction];
    if (!step || crew.some((c: any) => guardInterior(c.room, c.pos) && !guardInterior(c.room, { x: c.pos.x + step[0], y: c.pos.y + step[1] }))) return false;
    const game: any = Game;
    const moves: any = game._garrisonMoveIssued || (game._garrisonMoveIssued = {});
    if (moves[key]) return false;
    moves[key] = true;
    const war = global.WarTeamCore?.action;
    if (!war?.team4checkSquarePos({ _creeps: crew })) return false;
    const moved = war.moveByDirection({ _creeps: crew, _direction: direction });
    if (moved) crew[0].room._garrisonSquareTick = Game.time;
    return moved;
}

/** 区内进场的候选 2x2 落点（避开武装敌人能打到的格子）。 */
function garrisonIngressGoals(room: any, crew: any, closed: any, terrain: any): any {
    const z = guardZone(room); const goals: any[] = [];
    if (!z) return goals;
    const threats: any[] = garrisonHostiles(room).filter(garrisonArmed).map((c: any) => ({
        pos: c.pos,
        range: c.getActiveBodyparts(RANGED_ATTACK) > 0 ? 3 : 1,
    }));
    for (let x = z.minX; x < z.maxX; x++) for (let y = z.minY; y < z.maxY; y++) {
        if (!garrisonSquareLegal(room, x, y, closed, terrain)) continue;
        if (threats.some((h: any) => h.pos.x >= x - h.range && h.pos.x <= x + 1 + h.range
            && h.pos.y >= y - h.range && h.pos.y <= y + 1 + h.range)) continue;
        goals.push({ pos: new RoomPosition(x, y, room.name), range: 0 });
    }
    return goals;
}

/**
 * 没有可达点位时的最后手段：走到能打到敌人的位置开火。挡路的爬也是目标不是墙。
 * 优先选敌方奶妈够不到的目标，其次是没武装的，让齐射真的能打死东西而不是喂对方转化奶。
 */
function garrisonContactGoals(room: any, _crew: any, _closed: any, _terrain: any): any {
    const hostiles = garrisonHostiles(room).filter((c: any) => !c.spawning);
    if (!hostiles.length) return [];
    const healers = hostiles.filter((c: any) => c.getActiveBodyparts(HEAL) > 0);
    const exposed = (c: any): any => !healers.some((h: any) => garrisonRange(h, c) <= 3);
    const harmless = hostiles.filter((c: any) => !garrisonArmed(c));
    const pool = harmless.filter(exposed);
    // 先杀最便宜的：这 tick 能打死的目标比活过齐射的更近目标更值。
    const order = (a: any, b: any): any => a.hits - b.hits || String(a.id || a.name).localeCompare(String(b.id || b.name));
    return (pool.length ? pool.slice().sort(order) : harmless.length ? harmless : hostiles)
        .map((c: any) => ({ pos: c.pos, range: 3 }));
}

// Lone surviving medic (partner died): never sit idle. Stay alive, cross-heal
// wounded/exposed friendly fighters, follow the squad from range 1, or kite
// away if no friendly fighters remain in the room.
function assistSquadAsHealer(healer: any, room: any): any {
    if (!healer || !room || !healer.getActiveBodyparts?.(HEAL)) return false;
    const isCombat = (c: any): any => c && c !== healer && !c.spawning && (
        c.getActiveBodyparts?.(ATTACK) > 0 || c.getActiveBodyparts?.(RANGED_ATTACK) > 0
        || (c.memory?.tasks || []).some((t: any) => t?.taskName === "crossShardGarrison" || t?.taskName === "raL1"));
    const allMy = typeof room.find === "function" && typeof FIND_MY_CREEPS !== "undefined"
        ? (room.find(FIND_MY_CREEPS) || []) : [];
    const allies = allMy.filter(isCombat);
    const hostiles = typeof garrisonHostiles === "function" ? garrisonHostiles(room).filter((c: any) => !c.spawning) : [];
    const armed = hostiles.filter((c: any) => c.getActiveBodyparts?.(ATTACK) > 0 || c.getActiveBodyparts?.(RANGED_ATTACK) > 0);
    const hurtAllies = allies.filter((c: any) => c.hits < c.hitsMax)
        .sort((a: any, b: any) => a.hits / (a.hitsMax || 1) - b.hits / (b.hitsMax || 1) || garrisonRange(healer, a) - garrisonRange(healer, b));
    const exposed = allies.filter((c: any) => armed.some((e: any) => garrisonRange(c, e) <= 2))
        .sort((a: any, b: any) => a.hits / (a.hitsMax || 1) - b.hits / (b.hitsMax || 1) || garrisonRange(healer, a) - garrisonRange(healer, b));

    let healed = false;
    if (healer.hits < healer.hitsMax * 0.65) {
        healer.heal(healer);
        healed = true;
    } else {
        const p1 = hurtAllies.find((c: any) => garrisonRange(healer, c) <= 1) || exposed.find((c: any) => garrisonRange(healer, c) <= 1);
        const p3 = hurtAllies.find((c: any) => garrisonRange(healer, c) <= 3);
        const adjAlly = allies.find((c: any) => garrisonRange(healer, c) <= 1);
        if (p1) { healer.heal(p1); healed = true; }
        else if (healer.hits < healer.hitsMax) { healer.heal(healer); healed = true; }
        else if (p3) { healer.rangedHeal(p3); healed = true; }
        else if (adjAlly) { healer.heal(adjAlly); healed = true; }
        else { healer.heal(healer); healed = true; }
    }

    if (!healer.fatigue) {
        const anchor = hurtAllies[0] || exposed[0] || allies.slice().sort((a: any, b: any) => garrisonRange(healer, a) - garrisonRange(healer, b))[0];
        if (anchor && garrisonRange(healer, anchor) > 1) {
            const mv = healer.originMoveTo || healer.moveTo;
            mv.call(healer, anchor.pos, { range: 1, maxRooms: 1, reusePath: 1, ignoreCreeps: false,
                costCallback: (n: any, m: any): any => (typeof avoidPortalTiles === "function" ? avoidPortalTiles(room, n, m) : m) });
        } else if (!anchor && armed.length && typeof healer.pos?.nearPos === "function") {
            const cur = Math.min(...armed.map((e: any) => garrisonRange(healer, e)));
            if (cur <= 5) {
                const portals = typeof room.getStructures === "function"
                    ? room.getStructures().filter((s: any) => s.structureType === "portal") : [];
                const choices = healer.pos.nearPos(1).filter((p: any) => !p.isBorder?.() && p.walkable?.(true)
                    && !portals.some((o: any) => garrisonRange(p, o) === 0));
                choices.sort((a: any, b: any) => Math.min(...armed.map((e: any) => garrisonRange(b, e))) - Math.min(...armed.map((e: any) => garrisonRange(a, e))));
                if (choices.length && Math.min(...armed.map((e: any) => garrisonRange(choices[0], e))) >= cur) {
                    healer.move(healer.pos.getDirectionTo(choices[0]));
                }
            }
        }
    }
    return healed;
}

/** 单只爬的独立战斗（方阵不存在/只剩一只/脱离时的兜底）：治疗自己并打射程内最脆的目标。 */
function garrisonSoloCombat(creep: any, room: any): any {
    const hostiles = garrisonHostiles(room).filter((c: any) => !c.spawning);
    if (!hostiles.length) return false;
    if (creep.getActiveBodyparts(HEAL) > 0
        && !creep.getActiveBodyparts(ATTACK) && !creep.getActiveBodyparts(RANGED_ATTACK)) {
        return assistSquadAsHealer(creep, room);
    }
    if (creep.hits < creep.hitsMax * 0.6 && creep.getActiveBodyparts(HEAL) > 0) creep.heal(creep);
    const inRange = hostiles.filter((e: any) => garrisonFirepower(garrisonWeapon(creep), garrisonRange(creep, e)) > 0);
    if (!inRange.length) return false;
    const target = inRange.slice().sort((a: any, b: any) => a.hits - b.hits
        || String(a.id || a.name).localeCompare(String(b.id || b.name)))[0];
    const range = garrisonRange(creep, target);
    if (range <= 1 && creep.getActiveBodyparts(ATTACK) > 0) creep.attack(target);
    if (creep.getActiveBodyparts(RANGED_ATTACK) > 0) {
        if (range <= 1) creep.rangedMassAttack();
        else if (range <= 3) creep.rangedAttack(target);
    }
    return true;
}

// 没有安全可去的点位时：站到敌人进来的出口格上，堵住增援落点，并把进来的就地爆发掉。
/** 按离敌群最近的边界格排出口停位（优先真正的出口列，且内侧格可达）。 */
function garrisonDoorGoals(room: any, crew: any, closed: any, terrain: any): any {
    const hostiles = garrisonHostiles(room).filter((c: any) => !c.spawning);
    if (!hostiles.length || !crew.length) return [];
    const cx = hostiles.reduce((n: any, h: any) => n + h.pos.x, 0) / hostiles.length;
    const cy = hostiles.reduce((n: any, h: any) => n + h.pos.y, 0) / hostiles.length;
    const own: any = new Set<any>(crew.map((c: any) => c.pos.x * 50 + c.pos.y));
    const taken: any = new Set<any>(); const goals: any[] = []; const edges: any[] = [];
    for (let i = 1; i < 49; i++) {
        edges.push({ x: 49, y: i, d: Math.abs(49 - cx) + Math.abs(i - cy) });
        edges.push({ x: 0, y: i, d: Math.abs(0 - cx) + Math.abs(i - cy) });
        edges.push({ x: i, y: 49, d: Math.abs(i - cx) + Math.abs(49 - cy) });
        edges.push({ x: i, y: 0, d: Math.abs(i - cx) + Math.abs(0 - cy) });
    }
    edges.sort((a: any, b: any) => a.d - b.d || a.y - b.y || a.x - b.x);
    for (const e of edges) {
        if (goals.length >= crew.length) break;
        const key = e.x * 50 + e.y;
        if (taken.has(key) || closed.has(key) || own.has(key)) continue;
        if (terrain.get(e.x, e.y) === TERRAIN_MASK_WALL) continue;
        // 边界列部分有墙；没人走得到的座位比没有座位更糟。
        const inside = { x: e.x === 49 ? 48 : e.x === 0 ? 1 : e.x, y: e.y === 49 ? 48 : e.y === 0 ? 1 : e.y };
        if (terrain.get(inside.x, inside.y) === TERRAIN_MASK_WALL || closed.has(inside.x * 50 + inside.y)) continue;
        taken.add(key);
        goals.push({ pos: new RoomPosition(e.x, e.y, room.name), range: 0 });
    }
    return goals;
}

// 近战贴到小队就是灭队：先从所有武装敌人的攻击距离里退出来，保持远程齐射，再从远处重新交战。
/** 被近战贴上时的风筝步：用 WarCache 代价矩阵向敌人射程外找一格并 move。 */
function garrisonKiteStep(creep: any, hostiles: any): any {
    if (creep.fatigue || !global.WarCache || !hostiles.length) return false;
    const threats = hostiles.filter(garrisonArmed);
    if (!threats.length) return false;
    const reach = (h: any): any => h.getActiveBodyparts(RANGED_ATTACK) > 0 ? 4 : 2;
    if (!threats.some((h: any) => garrisonRange(h, creep) <= reach(h))) return false;
    const avoid = threats.map((h: any) => ({ pos: h.pos, range: reach(h) }));
    const matrix: any = WarCache.getMoveAbleCostMatrix(creep.room.name, [creep], 1000, undefined, 0, true, false, false, 5);
    const result = PathFinder.search(creep.pos, avoid, {
        flee: true, maxRooms: 1, maxOps: 4000,
        roomCallback: (name: any): any => name === creep.room.name ? matrix : false,
    });
    if (!result.path.length) return false;
    const step = result.path[0];
    const dx = Math.sign(step.x - creep.pos.x); const dy = Math.sign(step.y - creep.pos.y);
    const direction = [[0, 0], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]]
        .findIndex(([a, b]: any) => a === dx && b === dy);
    if (direction <= 0) return false;
    return creep.move(direction) === OK;
}

// 房间重建期间，留一名成员守住入口格：走进来的都会被提前打掉，支援建造的工人不被打断。
// 座位记在记忆里，最后一个敌人死掉后也留在原地。
/** 门卫的入口内侧座位：先复用记忆里可达的座位，否则从离敌人最近的出口里选。 */
function garrisonDoorSeat(room: any, creep: any, hostiles: any, closed: any, terrain: any, fallback: any): any {
    const mem: any = Memory.rooms[room.name] || (Memory.rooms[room.name] = {});
    const last = mem.garrisonDoorSeat;
    // 站在真正的出口格上会被弹去隔壁房：保留选中的门，但占它第一格可走的内侧格。
    const inset = (p: any): any => {
        if (!p) return undefined;
        const x = Math.max(1, Math.min(48, p.x)); const y = Math.max(1, Math.min(48, p.y));
        for (const [dx, dy] of [[0, 0], [0, -1], [0, 1], [-1, 0], [1, 0]]) {
            const a = x + dx; const b = y + dy;
            if (a < 1 || a > 48 || b < 1 || b > 48 || garrisonRange({ x: a, y: b }, p) > 1
                || terrain.get(a, b) === TERRAIN_MASK_WALL || closed.has(a * 50 + b)) continue;
            if (last?.x !== a || last?.y !== b) mem.garrisonDoorSeat = { x: a, y: b, tick: Game.time };
            return new RoomPosition(a, b, room.name);
        }
        return undefined;
    };
    if (last && !closed.has(last.x * 50 + last.y)
        && terrain.get(last.x, last.y) !== TERRAIN_MASK_WALL) {
        const saved = inset(last);
        if (saved) return saved;
    }
    if (hostiles.length) {
        for (const seat of garrisonDoorGoals(room, [creep], closed, terrain)) {
            const p = inset(seat.pos);
            if (p) return p;
        }
    }
    if (fallback) return inset(fallback);

    return null;
}

/**
 * 守门人波次的战斗帧：罩掩护下的受伤预估、集中治疗规划、按「这 tick 能否打死/净伤害」
 * 排行挑选集火目标，并映射到每只输出爬的射击目标。按帧缓存到 room._garrisonKeeperFrame 的自波段。
 */
function garrisonKeeperCombat(room: any, crew: any, visible?: any): any {
    const enemies: any = room.controller?.safeMode ? [] : (visible || garrisonHostiles(room));
    const cover = garrisonOwnedCover(room); const incoming: any = new Map<any, any>();
    const ranged: any = crew.filter((c: any) => c.getActiveBodyparts(RANGED_ATTACK) > 0);
    const inRange: any = new Map<any, any>(ranged.map((c: any): [string, any] => [c.name, enemies.filter((e: any) => garrisonRange(c, e) <= 3)]));
    for (const c of crew) incoming.set(c.name, garrisonIncomingOn(c, c.pos, enemies, cover));
    const { heal, projected } = garrisonPlanHealing(crew, incoming, new Set<any>([...inRange].filter(([, a]: any) => a.length).map(([n]: any) => n)));
    const output: any = ranged.filter((c: any) => heal.get(c.name)?.direct !== false);
    const choices: any = enemies.map((e: any) => {
        const power = output.reduce((n: any, c: any) => n + (inRange.get(c.name).includes(e)
            ? garrisonPower(c, RANGED_ATTACK, "rangedAttack", 10) : 0), 0);
        // 敌人回血比我们输出快的目标会浪费齐射。
        const repair = enemies.reduce((n: any, h: any) => {
            const d = garrisonRange(h, e);
            return n + (d <= 3 ? garrisonPower(h, HEAL, d <= 1 ? "heal" : "rangedHeal", d <= 1 ? 12 : 4) : 0);
        }, 0);
        return { e, power, net: garrisonDamageAfterTough(e, power) - repair };
    }).filter((o: any) => o.power > 0);
    choices.sort((a: any, b: any) => Number(b.net >= b.e.hits) - Number(a.net >= a.e.hits)
        || Number(b.net > 0) - Number(a.net > 0) || b.net - a.net || a.e.hits - b.e.hits
        || String(a.e.name).localeCompare(String(b.e.name)));
    const shots: any = new Map<any, any>(output.map((c: any): [string, any] => [c.name, choices.find((o: any) => inRange.get(c.name).includes(o.e))?.e]));
    return { heal, shots, projected };
}

// 小队只有在真正的火力有东西可打时才算交火：两个奶妈在点转化奶、两只 21-RA 攻击手闲着不算。
// 2x2 被地形卡住不能动时也不能让防御僵住：朝同一个接触目标排成单列（领队先、跟随贴上）。
/** 排成单列逼近接触目标（或堵门）：领队走向目标，跟随者贴住前一只；不会走进武装敌人的射程。 */
function garrisonFileToContact(creep: any, crew: any, hostiles: any): any {
    if (creep.fatigue || !hostiles.length || !global.WarCache) return false;
    const healers = hostiles.filter((c: any) => c.getActiveBodyparts(HEAL) > 0);
    const exposed = (c: any): any => !healers.some((h: any) => garrisonRange(h, c) <= 3);
    const harmless = hostiles.filter((c: any) => !garrisonArmed(c));
    const pool = harmless.filter(exposed);
    const order0 = crew.filter((c: any) => !c.spawning).sort((a: any, b: any) => a.name.localeCompare(b.name));
    const seat = order0.indexOf(creep);
    if (seat < 0) return false;
    let goal: any; let range = 3;
    if (!pool.length) {
        // 剩下的目标都在敌方治疗泡里：继续喂齐射没意义，堵门并爆发掉走进来的。
        const doors = garrisonDoorGoals(creep.room, crew, garrisonBlocks(creep.room, crew),
            Game.map.getRoomTerrain(creep.room.name));
        if (!doors[seat]) return false;
        goal = doors[seat].pos; range = 0;
    } else {
        const chosen = pool.length ? pool : harmless.length ? harmless : hostiles;
        // 先打命中血量最低的：小队集火能打死的目标，而不是把齐射摊在活下来的目标上。
        goal = chosen.slice().sort((a: any, b: any) => a.hits - b.hits || garrisonRange(creep, a) - garrisonRange(creep, b))[0].pos;
    }
    const order = pool.length
        ? crew.filter((c: any) => !c.spawning).sort((a: any, b: any) => garrisonRange(a, goal) - garrisonRange(b, goal) || a.name.localeCompare(b.name))
        : order0;
    const index = order.indexOf(creep);
    if (index < 0) return false;
    // 绝不走进武装敌人能打到的格子：单列是为了绕地形，不是给敌方方阵喂人头。
    const threats = hostiles.filter(garrisonArmed);
    const costCallback = (name: any): any => {
        if (name !== creep.room.name) return false;
        const matrix: any = WarCache.getMoveAbleCostMatrix(name, [creep], 1000, undefined, 0, true, false, false, 5);
        for (const h of threats) {
            const range = h.getActiveBodyparts(RANGED_ATTACK) > 0 ? 3 : 1;
            for (let x = Math.max(0, h.pos.x - range); x <= Math.min(49, h.pos.x + range); x++)
                for (let y = Math.max(0, h.pos.y - range); y <= Math.min(49, h.pos.y + range); y++) {
                    if (x === creep.pos.x && y === creep.pos.y) continue;
                    matrix.set(x, y, 255);
                }
        }
        return matrix;
    };
    const ahead = index > 0 && pool.length ? order[index - 1] : null;
    if (ahead && garrisonRange(creep, ahead) > 1)
        return creep.moveTo(ahead.pos, { range: 1, maxRooms: 1, reusePath: 2, costCallback }) === OK;
    return creep.moveTo(goal, { range, maxRooms: 1, reusePath: 2, costCallback }) === OK;
}

/** 小队里是否还有「半火力以上却没分到射击目标」的输出爬（空转判定）。 */
function garrisonIdleShooter(crew: any, shots: any): any {
    const power = (c: any): any => garrisonPower(c, RANGED_ATTACK, "rangedAttack", 10) + garrisonPower(c, ATTACK, "attack", 30);
    const best = Math.max(0, ...crew.map(power));
    return crew.some((c: any) => power(c) >= best * 0.5 && !shots.get(c.name));
}

/** 按帧下发战斗意图：奶 + 射击（近战/远程/贴身群攻）。 */
function garrisonIssueCombat(creep: any, frame: any): any {
    const heal = frame.heal.get(creep.name);
    if (heal) creep[heal.direct ? "heal" : "rangedHeal"](heal.patient);
    const target = frame.shots.get(creep.name);
    if (!target) return;
    const range = garrisonRange(creep, target);
    if (range <= 1 && !heal && creep.getActiveBodyparts(ATTACK) > 0) creep.attack(target);
    if (creep.getActiveBodyparts(RANGED_ATTACK) > 0 && heal?.direct !== false) {
        if (range <= 1) creep.rangedMassAttack();
        else if (range <= 3) creep.rangedAttack(target);
    }
}

/**
 * 整队按共享路径挪到 goals 附近（每 tick 一格，goalKey 变了就重算）。
 * goals 不可达时依次退到 fallbackGoals（进近落点）、contactGoals（接触目标，寻路时避开敌人射程）；
 * 第 2/3 级备选路线每 tick 重算不缓存。
 */
function garrisonNavigateSquare(crew: any, pivot: any, goals: any, key: any, fallbackGoals?: any, forKeeper: any = false, contactGoals?: any): any {
    if ((!goals.length && !fallbackGoals && !contactGoals) || crew.some((c: any) => c.fatigue)) return;
    const { room } = crew[0]; const goalKey = goals.map((g: any) => g.pos.x + ":" + g.pos.y + ":" + g.range).join(";");
    const terrain: any = Game.map.getRoomTerrain(room.name); const closed = garrisonBlocks(room, crew);
    const inside = !forKeeper && guardZone(room) && crew.every((c: any) => guardInterior(room, c.pos));
    if (inside) key += ":interior";
    if (fallbackGoals || contactGoals) {
        // 每个成员执行同一帧；寻路失败也是共享决定，而不是每 tick 四次独立搜索。
        const runs: any = room._garrisonIngressRuns ||= new Map();
        if (runs.get(key) === Game.time) return;
        runs.set(key, Game.time);
    }
    const data = garrisonTravelPaths[key];
    if (data?.goalKey === goalKey && data.path[0]?.isEqualTo(pivot)) data.path.shift();
    let next = data?.goalKey === goalKey && data.path[0];
    if (!next || garrisonRange(next, pivot) !== 1 || !garrisonSquareLegal(room, next.x, next.y, closed, terrain)) {
        if (!global.WarCache) return;
        // 全房方阵路线需要远超旧 2400 ops 的预算；小预算只返回 incomplete，整队原地不动。
        const maxOps = Game.shard.name === "shard2" ? 12000 : 6000;
        const search = (targets: any, safeContact: any = false): any => PathFinder.search(pivot, targets, {
            maxRooms: 1, maxOps,
            roomCallback: (name: any): any => {
                if (name !== room.name) return false;
                const matrix: any = WarCache.getMoveAbleCostMatrix(name, crew, 1000, undefined, 0, true, true, false, 5);
                if (safeContact) {
                    // 逼近时绝不能把方阵送进 T3 齐射圈：武装敌人能打到的格子全部不可走。
                    for (const h of garrisonHostiles(room).filter(garrisonArmed)) {
                        const range = h.getActiveBodyparts(RANGED_ATTACK) > 0 ? 3 : 1;
                        for (let x = Math.max(0, h.pos.x - range); x <= Math.min(49, h.pos.x + range); x++)
                            for (let y = Math.max(0, h.pos.y - range); y <= Math.min(49, h.pos.y + range); y++) {
                                if (crew.some((c: any) => c.pos.x === x && c.pos.y === y)) continue;
                                matrix.set(x, y, 255);
                            }
                    }
                }
                return inside ? guardInteriorPath(room, matrix, true) : matrix;
            },
        });
        let result: any = goals.length ? search(goals) : undefined; let stage = 0;
        if (!result || result.incomplete) {
            const alternatives = fallbackGoals?.(room, crew, closed, terrain);
            if (alternatives?.length) { result = search(alternatives); stage = 1; }
        }
        if ((!result || result.incomplete) && contactGoals) {
            const contact = contactGoals(room, crew, closed, terrain);
            if (contact?.length) { result = search(contact, true); stage = 2; }
        }
        if (!result || result.incomplete) return;
        // 备选路线每 tick 重算：哪个点位/敌人可达会随着敌人移动与死亡变化。
        if (stage === 0) garrisonTravelPaths[key] = { goalKey, path: result.path, tick: Game.time };
        else delete garrisonTravelPaths[key];
        next = result.path[0];
    }
    if (garrisonTravelPaths[key]) garrisonTravelPaths[key].tick = Game.time;
    if (!next || !garrisonSquareLegal(room, next.x, next.y, closed, terrain)) return false;
    return garrisonMoveSquare(crew, pivot.getDirectionTo(next), key);
}

/** 为整队挑出口停位：优先把 2x2 顶到门口，够不着时退而求其次找可达的近门停位。 */
function garrisonExitPlan(room: any, next: any, pivot: any, crew: any, pin?: any): any {
    const dir: any = Game.map.findExit(room.name, next);
    if (dir < 0) return;
    const exits: any = room.find(dir).filter((p: any) => !pin || p.x === pin.x && p.y === pin.y);
    const closed = garrisonBlocks(room, crew); const terrain: any = Game.map.getRoomTerrain(room.name);
    if (pin?.staging) {
        const { x, y } = pin.staging;
        return exits.length && garrisonSquareLegal(room, x, y, closed, terrain)
            ? [{ pos: new RoomPosition(x, y, room.name), range: 0, exit: { x: pin.x, y: pin.y }, dir }] : [];
    }
    const choices: any[] = []; const seen: any = new Set<any>();
    for (const e of exits) {
        // 让方阵贴着边界走；那一两格的阈值交给有界的共享过境记录处理。
        for (let offset = 0; offset < 2; offset++) {
            const x = dir === RIGHT ? 47 : dir === LEFT ? 1 : e.x - offset;
            const y = dir === BOTTOM ? 47 : dir === TOP ? 1 : e.y - offset;
            if (seen.has(x * 50 + y) || !garrisonSquareLegal(room, x, y, closed, terrain)) continue;
            seen.add(x * 50 + y);
            choices.push({ pos: new RoomPosition(x, y, room.name), range: 0, exit: { x: e.x, y: e.y }, dir });
        }
    }
    if (!choices.length && exits.length) {
        // 有些真门在离边界好几格处就收窄成一格：保留整方阵，直到某个区内停位能让
        // 四名成员都在 ≤8 个单人步内摸到同一个出口。
        const pass = (x: any, y: any): any => x >= 0 && y >= 0 && x < 50 && y < 50
            && terrain.get(x, y) !== TERRAIN_MASK_WALL && !closed.has(x * 50 + y);
        for (const e of exits) {
            const dist: any = new Map<any, any>([[e.x * 50 + e.y, 0]]); const queue: any[] = [[e.x, e.y, 0]];
            for (const item of queue) {
                const [x, y, d] = item;
                if (d >= 8) continue;
                for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
                    const X = x + a; const Y = y + b; const k = X * 50 + Y;
                    if (pass(X, Y) && !dist.has(k)) { dist.set(k, d + 1); queue.push([X, Y, d + 1]); }
                }
            }
            let depth = Infinity; let best: any[] = [];
            for (const [x, y] of queue) {
                if (!garrisonSquareLegal(room, x, y, closed, terrain)) continue;
                if (!GARRISON_OFFSETS.every(([a, b]: any) => dist.has((x + a) * 50 + y + b))) continue;
                const score = Math.max(...GARRISON_OFFSETS.map(([a, b]: any) => dist.get((x + a) * 50 + y + b)));
                if (score < depth) { depth = score; best = []; }
                if (score === depth) best.push({ pos: new RoomPosition(x, y, room.name), range: 0, exit: { x: e.x, y: e.y }, dir });
            }
            choices.push(...best);
        }
    }
    choices.sort((a: any, b: any) => garrisonRange(pivot, a.pos) - garrisonRange(pivot, b.pos));
    return choices.slice(0, 48);
}

/** 按 spec 里的 slot 把候选爬塞进 4 个位置（同一个 slot 取剩余寿命长的）。 */
function garrisonBestSlots(units: any, spec: any): any {
    const list: any[] = Array(4).fill(null);
    for (const c of units) {
        const i = spec(c).slot;
        if (Number.isInteger(i) && i >= 0 && i < 4 && (!list[i] || (c.ticksToLive || 0) > (list[i].ticksToLive || 0))) list[i] = c;
    }
    return list;
}

/**
 * 在点位附近评估 9 个候选格，返回整队该走的方向（决定不动时返回 null）。
 * 评分含：撤退时减伤/降低死亡压力/靠回点位，交战时增加齐射覆盖与接近目标，罩下额外加权 250。
 */
function garrisonManeuver(room: any, crew: any, posts: any, hostiles: any, focus: any, uncovered: any, towerRange: any = 8, cover?: any): any {
    const pivot = garrisonPivot(crew); const home = posts[0];
    if (!pivot || !home || crew.some((c: any) => c.fatigue || c.getActiveBodyparts(MOVE) <= 0)) return;
    const target = focus || (guardZone(room) ? null
        : hostiles.filter((h: any) => garrisonRange(h, home) <= 9)
            .sort((a: any, b: any) => garrisonRange(a, home) - garrisonRange(b, home)
                || String(a.id || a.name).localeCompare(String(b.id || b.name)))[0]);
    const retreat = crew.some((c: any) => c.hits < c.hitsMax * 0.7 || (uncovered.get(c.name) || 0) > c.hits * 0.22);
    if (!target && garrisonRange(pivot, home) === 0 && !retreat) return;
    const closed = garrisonBlocks(room, crew); const terrain: any = Game.map.getRoomTerrain(room.name);
    const towers = (room.tower || []).filter((t: any) => t.my !== false && (t.store?.[RESOURCE_ENERGY] || 0) >= 10);
    const healBudget = crew.reduce((n: any, c: any) => n + garrisonPower(c, HEAL, "heal", 12), 0);
    const firepower: any = crew.map(garrisonWeapon);
    const pressure = (x: any, y: any): any => crew.map((c: any) => {
        const a = { x: x + c.pos.x - pivot.x, y: y + c.pos.y - pivot.y, roomName: room.name };
        return garrisonIncomingOn(c, a, hostiles, cover);
    });
    const before = pressure(pivot.x, pivot.y);
    const deathPressure = (p: any): any => Math.max(...p.map((n: any, i: number) => n / Math.max(1, crew[i].hits)));
    let best = -Infinity; let next: any = null;
    // 原地不动也是候选；平手时绝不乱走，也不会变成单独追人。
    for (const [dx, dy] of [[0, 0], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]]) {
        const x = pivot.x + dx; const y = pivot.y + dy; const pos = { x, y, roomName: room.name };
        if (garrisonRange(pos, home) > 6 || !garrisonSquareLegal(room, x, y, closed, terrain)) continue;
        if (crew.some((c: any) => guardInterior(room, c.pos) && !guardInterior(room, { x: c.pos.x + dx, y: c.pos.y + dy }))) continue;
        if (GARRISON_OFFSETS.some(([a, b]: any) => garrisonRange({ x: x + a, y: y + b }, room.controller) <= 2)) continue;
        if (towers.length && !GARRISON_OFFSETS.every(([a, b]: any) => towers.some((t: any) => garrisonRange({ x: x + a, y: y + b }, t) <= towerRange))) continue;
        const after = pressure(x, y); const damage = after.reduce((n: any, v: any) => n + v, 0); const prevDamage = before.reduce((n: any, v: any) => n + v, 0);
        if ((dx || dy) && !retreat && ((damage > healBudget * 0.95 && damage > prevDamage) || deathPressure(after) > 0.5)) continue;
        const d = garrisonRange(pos, home); const targetDistance = target ? garrisonRange(pos, target) : 0;
        const shots = target ? crew.reduce((n: any, c: any, i: number) => n + garrisonFirepower(firepower[i],
            garrisonRange({ x: x + c.pos.x - pivot.x, y: y + c.pos.y - pivot.y }, target)), 0) : 0;
        const covered = cover && hostiles.length ? crew.filter((c: any) =>
            garrisonHealthyCover(cover, (x + c.pos.x - pivot.x) * 50 + y + c.pos.y - pivot.y)).length : 0;
        const metric = (retreat ? -damage - deathPressure(after) * 1500 - d * 25
            : target ? shots * 0.4 - targetDistance * 28 - d * 4 - damage * 0.08 : -d * 100) + covered * 250;
        if (metric > best) { best = metric; next = (dx || dy) ? new RoomPosition(x, y, room.name) : null; }
    }
    return next ? pivot.getDirectionTo(next) : null;
}

/** 驻防点位缓存：房名+锚点+人数 → {tick, posts}。 */
const garrisonPostCache: any = Object.create(null);
/** 各房的「撤回门口」截止 tick。 */
const garrisonFallBackUntil: any = Object.create(null);

/** 门口那一格的对侧内侧格（入口格贴边时翻到对边）。 */
function garrisonEntryTile(gate: any): any {
    if (!gate || ![gate.x, gate.y].every((v: any) => Number.isInteger(v) && v >= 0 && v <= 49)) return;
    if (gate.x === 0 || gate.x === 49) return { x: 49 - gate.x, y: gate.y };
    if (gate.y === 0 || gate.y === 49) return { x: gate.x, y: 49 - gate.y };
    return undefined;
}

/** 在锚点附近挑一组驻防点位：优先四人齐射能覆盖入口的方阵，其次少占路/少挤占。 */
function garrisonPositions(room: any, cfg: any, count: any): any {
    const anchor = cfg.anchor || GARRISON_DEFAULT_ANCHOR;
    const range = cfg.towerRange || 7; const entry = cfg.entry;
    const key = room.name + ":" + anchor.x + ":" + anchor.y + ":" + count + ":" + range + ":" + (entry ? entry.x + ":" + entry.y : "-");
        const cached = garrisonPostCache[key];
    if (cached && Game.time - cached.tick < 20) return cached.posts;
    const terrain: any = Game.map.getRoomTerrain(room.name);
    const blockers: any = new Set<any>(); const roads: any = new Set<any>();
    for (const obj of room.find(FIND_STRUCTURES)) {
        const p = obj.pos.x * 50 + obj.pos.y;
        if (obj.structureType === "road") roads.add(p);
        if (obj.structureType === "portal" || obj.structureType === "container"
            || OBSTACLE_OBJECT_TYPES.includes(obj.structureType)
            || (obj.structureType === "rampart" && !obj.my && !obj.isPublic)) blockers.add(p);
    }
    const towers = (room.tower || []).filter((t: any) => t.my !== false);
    const legal = (x: any, y: any): any => x > 0 && y > 0 && x < 49 && y < 49 && terrain.get(x, y) !== TERRAIN_MASK_WALL
        && guardInterior(room, { x, y }) && !blockers.has(x * 50 + y) && garrisonRange({ x, y }, room.controller) > 3
        && (!towers.length || towers.some((t: any) => garrisonRange({ x, y }, t) <= range));
    let best: any; let bestCoverage = 0; let score = Infinity;
    for (let x = anchor.x - 4; x <= anchor.x + 4; x++) for (let y = anchor.y - 4; y <= anchor.y + 4; y++) {
        const slots: any[] = GARRISON_OFFSETS.slice(0, Math.max(4, count)).map(([dx, dy]: any[]) => [x + dx, y + dy]);
        if (!slots.slice(0, 4).every(([a, b]: any[]) => legal(a, b))) continue;
        const extras: any[] = slots.slice(4).map(([a, b]: any[]) => legal(a, b) ? [a, b] : null);
        const posts: any[] = [...slots.slice(0, 4), ...extras];
        // 火力要能打到门外那一格：优先四人齐射，不强求方阵贴门的哪一侧。
        const coverage = entry ? posts.slice(0, 4).filter(([a, b]: any[]) => garrisonRange({ x: a, y: b }, entry) <= 3).length : 0;
        if (entry && !coverage) continue;
        const value = garrisonRange({ x, y }, anchor) * 4 + extras.filter((p: any) => !p).length * 5
            + posts.filter((p: any) => p && roads.has(p[0] * 50 + p[1])).length * 7;
        if (coverage > bestCoverage || (coverage === bestCoverage && value < score)) {
            bestCoverage = coverage; score = value; best = posts;
        }
    }
    if (entry && !best) { garrisonPostCache[key] = { tick: Game.time, posts: [] }; return []; }
    const free: any[] = [];
    for (let x = anchor.x - 5; x <= anchor.x + 5; x++) for (let y = anchor.y - 5; y <= anchor.y + 5; y++) {
        if (legal(x, y) && !best?.some((p: any) => p && p[0] === x && p[1] === y)) free.push([x, y]);
    }
    free.sort((a: any, b: any) => Number(roads.has(a[0] * 50 + a[1])) - Number(roads.has(b[0] * 50 + b[1]))
        || garrisonRange({ x: a[0], y: a[1] }, anchor) - garrisonRange({ x: b[0], y: b[1] }, anchor));
    const posts: any[] = (best || Array(count).fill(null)).map((p: any) => p || free.shift())
        .map((p: any) => p && new RoomPosition(p[0], p[1], room.name));
    garrisonPostCache[key] = { tick: Game.time, posts };
    return posts;
}

// ── 驻防调度器（global.CrossShardGarrison）─────────────────────────────────

/**
 * 跨片驻防调度：Memory.crossShardGarrisons + 任务 spec 驱动，不依赖旗标。
 * 支持 A1H1 双人门卫（singleSquad）与守门人波次（keeper）、传送门驻点（portalPost）、
 * 落地走廊、recoveryImpact 三阶段（preserve/evacuate/rebuild）与 defense cohort（cfg.guard）。
 */
const garrisonPro: any = {
    memoryKey: GARRISON_MEMORY_KEY,
    replaceTtl: GARRISON_REPLACE_TTL,
    /** 取某个驻防点（房名）对应的 Memory 配置。 */
    config(name: any): any { return Memory[GARRISON_MEMORY_KEY]?.[name]; },
    /** 一波固定 4 只；A1H1 门卫双人组是 2 只。 */
    squad(cfg: any): any { return gatePair(cfg) && cfg.formation === "A1H1" ? 2 : 4; },
    /** 该驻防点名下的候选爬（本 tick 缓存全局搜索结果，使用时按 spec 再验证）。 */
    units(name: any): any {
        const game: any = Game;
        const tick: any = game._crossGarrisonUnits || (game._crossGarrisonUnits = {});
        const assigned = (c: any): any => {
            const task = garrisonPro.spec(c);
            return task && (task.garrisonRoom || task.roomName) === name;
        };
        // 孵化/强化/防御可能在本 tick 里临时插任务：缓存全局搜索结果、不缓存归属，
        // 用到时对小候选列表重新校验。
        if (tick[name]) return tick[name].filter(assigned);
        return tick[name] = (Object.values(Game.creeps) as any[]).filter(assigned);
    },
    /** 该爬身上的驻防任务（战斗或侦察）。 */
    spec(creep: any): any {
        return creep.memory?.tasks?.find((t: any) => t?.taskName === "crossShardGarrison" || t?.taskName === "crossShardGarrisonScout");
    },
    /** 守卫拦截判定：守门人配置下没有完整的非 keeper 四人组在岗时，让守门人波次出来拦截。 */
    keeperIntercept(room: any, keeper: any): any {
        if (!keeper || !fortressGarrison(garrisonPro.config(room.name)) || room.controller?.safeMode) return false;
        // 结构缓存会把每个缺失的 24 位属性当成对象 id，所以这个字段首次读到是 null。
        if (typeof room._garrisonKeeperIntercept === "boolean") return room._garrisonKeeperIntercept;
        const intruder = garrisonHostiles(room).some((c: any) => guardInterior(room, c.pos) && garrisonArmed(c));
        if (!intruder) return room._garrisonKeeperIntercept = false;
        const base = garrisonPro.units(room.name).filter((c: any) => !c.spawning && c.room.name === room.name
            && garrisonPro.spec(c).taskName === "crossShardGarrison" && !garrisonKeeperWave(keeper, garrisonPro.spec(c).wave, garrisonPro.spec(c).cohort));
        // 第二个四人组守住入口。如果这是唯一可用的一组，基地内已被突破优先。别把重叠的残波算成完整防御组。
        const ready: any = new Map<any, any>();
        for (const c of base) {
            const t = garrisonPro.spec(c);
            if (!ready.has(t.wave)) ready.set(t.wave, new Set<any>());
            ready.get(t.wave).add(t.slot);
        }
        return room._garrisonKeeperIntercept = ![...ready.values()].some((slots: any) => slots.size === 4);
    },
    /** 守门人波次帧：主位/预备位（旗下方两格）、交接（只在预备位满编时放行）、准备状态。 */
    keeperFrame(room: any): any {
        if (room._garrisonKeeperFrame) return room._garrisonKeeperFrame;
        const cfg = garrisonPro.config(room.name); const keeper = garrisonKeeperConfig(cfg);
        if (!keeper || cfg.active === false || cfg.targetShard !== Game.shard.name || !room.controller?.my) return;
        const flag = guardFlag(room, cfg);
        const pivot = flag && flag.x <= 47 && flag.y >= 3 && flag.y <= 47 ? flag : keeper;
        const main = new RoomPosition(pivot.x, pivot.y, room.name);
        const standby = new RoomPosition(pivot.x, pivot.y - 2, room.name);
        const waves: any = new Map<any, any>();
        for (const c of garrisonPro.units(room.name)) {
            const t = garrisonPro.spec(c);
            if (c.spawning || c.room.name !== room.name || gateColumn(t) || t.taskName !== "crossShardGarrison" || !garrisonKeeperWave(keeper, t.wave, t.cohort)) continue;
            if (!waves.has(t.wave)) waves.set(t.wave, []);
            waves.get(t.wave).push(c);
        }
        const groups: any = [...waves.entries()].sort((a: any, b: any) => a[0] - b[0]).map(([wave, list]: any) => {
            const slots = garrisonBestSlots(list, (c: any) => garrisonPro.spec(c)); const crew = slots.filter(Boolean); const pivot = garrisonPivot(crew);
            const full = crew.length === 4 && slots.every((c: any, i: number) => garrisonBodyReady(c, i));
            return { wave, slots, crew, pivot, full };
        });
        const on = (group: any, p: any): any => group?.full && garrisonRange(group.pivot, p) === 0;
        let holder = groups.find((g: any) => g.wave === keeper.holdingWave) || groups.find((g: any) => on(g, main)) || groups.find((g: any) => g.full);
        if (holder && on(holder, main)) keeper.holdingWave = holder.wave;
        const successor = holder && keeper.holdingWave === holder.wave
            ? groups.find((g: any) => g.wave > holder.wave && on(g, standby)) : undefined;
        if (successor) {
            // 两个 2×2 方阵罩着同一个门。四个强化齐全的替补没占住之前，不交出现任岗位。
            keeper.releasedThrough = holder.wave;
            keeper.holdingWave = successor.wave;
            holder = successor;
        }
        const byWave = new Map<any, any>(groups.filter((g: any) => garrisonKeeperWave(keeper, g.wave)).map((g: any): [any, any] => [g.wave, {
            ...g, goal: g === holder ? main : standby,
        }]));
        const ready = !garrisonPro.keeperIntercept(room, keeper) && !!holder && (on(holder, main) || (keeper.holdingWave === holder.wave && holder.full
            && holder.pivot?.x === main.x && holder.pivot.y >= standby.y && holder.pivot.y <= main.y));
        const status = { ready, wave: holder?.wave, position: { x: main.x, y: main.y }, members: holder?.crew.map((c: any) => c.name) || [] };
        return room._garrisonKeeperFrame = { byWave, status };
    },
    /** 门卫双列名单：key（波次或 wave:rear）→ [前排, 奶妈]；按房缓存。 */
    pairRoster(room: any, home: any = room.name): any {
        const external = home !== room.name;
        const cache = external && (room._approachPairs ||= new Map());
        const prev = external ? cache.get(home) : room._gatePairs;
        if (prev) return prev;
        const groups: any = new Map<any, any>();
        for (const c of garrisonPro.units(home)) {
            const t = garrisonPro.spec(c);
            if (c.spawning || c.room !== room || !gateColumn(t) || t.taskName !== "crossShardGarrison") continue;
            const key = columnKey(t);
            if (!groups.has(key)) groups.set(key, [null, null]);
            groups.get(key)[t.slot % 2] = c;
        }
        if (external) cache.set(home, groups);
        else room._gatePairs = groups;
        return groups;
    },
    /** 门卫岗位是否就绪：双人组（可选带后排）都在旗点/座位的正确格上且体型齐备。 */
    keeperStatus(room: any): any {
        const cfg = garrisonPro.config(room.name);
        if (gatePair(cfg) && Game.shard.name === cfg.targetShard && cfg.keeper && cfg.active !== false && guardRoom(room, cfg)) {
            const postName = guardPostRoom(cfg);
            if (postName !== room.name) {
                room = Game.rooms[postName];
                if (!validGuardPost(room, cfg) || garrisonHostiles(room).some(garrisonArmed)) return { ready: false, members: [] };
            }
            const groups: any = garrisonPro.pairRoster(room, cfg.roomName);
            const flag = guardFlag(room, cfg); const posts: any = pairPosts(room, cfg, groups);
            for (const [wave, crew] of groups) {
                if (typeof wave !== "number" || cfg.escort?.wave === wave && cfg.escort.guards.some((n: any) => Game.creeps[n])) continue;
                const seats = posts.get(wave);
                if (flag && (!seats?.primary || garrisonRange(crew[0], flag) > 0
                    || garrisonRange(crew[1], seats.medic) > 0)) continue;
                if (!crew.every((c: any, i: number) => c && garrisonBodyReady(c, i)) || !crew[0].pos.isNearTo(crew[1])) continue;
                if ((!flag && garrisonRange(crew[0], cfg.keeper) > 3) || crew.some((c: any) => c.pos.x >= 49 || c.pos.x <= 0
                    || c.pos.y >= 49 || c.pos.y <= 0)) continue;
                const members = crew.map((c: any) => c.name);
                if (garrisonPro.spec(crew[0]).gateColumn) {
                    const key = wave + ":rear"; const rear = groups.get(key); const post = posts.get(key);
                    if (!post || !rear?.every((c: any, i: number) => c && garrisonBodyReady(c, i + 2))
                        || garrisonRange(rear[0], post.front) !== 0 || garrisonRange(rear[1], post.medic) !== 0
                        || garrisonRange(crew[0], rear[0]) !== 1) continue;
                    members.push(...rear.map((c: any) => c.name));
                }
                return { ready: true, wave, members, postRoom: room.name, position: { x: crew[0].pos.x, y: crew[0].pos.y } };
            }
        }
        if (cfg && room.name !== cfg.roomName) return { ready: false, members: [] };
        return garrisonPro.keeperFrame(room)?.status;
    },
    /** 守门人波次战斗：开火/奶、被近战贴脸风筝、重建期最底 slot 守门、卡住时排单列逼近或回主位。 */
    defendKeeper(creep: any, task: any, room: any): any {
        const wave: any = garrisonPro.keeperFrame(room)?.byWave.get(task.wave);
        if (!wave) return;
        const combat: any = wave.combat ||= garrisonKeeperCombat(room, wave.crew);
        garrisonIssueCombat(creep, combat);
        const hostiles = garrisonHostiles(room).filter((c: any) => !c.spawning);
        if (garrisonKiteStep(creep, hostiles)) return;
        // 重建期：一名成员留在门口打掉走进来的，支援建造的工人不被打断。
        const cfg = garrisonPro.config(task.roomName);
        // 由存活的最低 slot 守门，这样原来的 slot 0 阵亡后岗位仍有人。
        const doorSlot = wave.crew.length ? Math.min(...wave.crew.map((c: any) => garrisonPro.spec(c).slot)) : task.slot;
        // 满编守门人必须能占住四个岗位；拆走最低 slot 会同时挡住下一波与援建。
        if (!wave.full && (cfg.doorGuard === true || !(room.spawn && room.spawn.length)) && task.slot === doorSlot) {
            const seat = garrisonDoorSeat(room, creep, hostiles, garrisonBlocks(room, wave.crew),
                Game.map.getRoomTerrain(room.name), garrisonEntryTile(cfg.entryGate));
            if (seat) {
                // 用房内路径 + 每 tick 显式一步走到座位：edge 列被堵时 moveTo 会绕道隔壁房，守门员就在两房来回弹。
                if (garrisonRange(creep, seat) > 0) {
                    const next = creep.pos.findPathTo(seat, { range: 0, maxRooms: 1, maxOps: 1500 })[0];
                    // findPathTo 返回纯坐标，getDirectionTo 解析不了，这里自己推方向。
                    const dx = next ? Math.sign(next.x - creep.pos.x) : 0; const dy = next ? Math.sign(next.y - creep.pos.y) : 0;
                    const direction = [[0, 0], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]]
                        .findIndex(([a, b]: any) => a === dx && b === dy);
                    if (direction > 0) creep.move(direction);
                    // 记着的座位走不到会让守门员永久卡住；丢掉它，下一 tick 重选可达座位。
                    else if (Memory.rooms[room.name]) delete Memory.rooms[room.name].garrisonDoorSeat;
                }
                return;
            }
        }
        const engaged = !garrisonIdleShooter(wave.crew, combat.shots);
        if (engaged) return;
        // 占着门却没有目标在射程内，就是基地被拆时整队空转的原因：朝敌人逼近而不是站着守。
        // 未成形的波次排单列进去，而不是在岗位上等齐再摆方阵。
        if (hostiles.length) {
            if (wave.pivot) {
                garrisonNavigateSquare(wave.crew, wave.pivot, [], task.roomName + ":keeper-contact:" + task.wave,
                    undefined, true, garrisonContactGoals);
                if (room._garrisonSquareTick !== Game.time) garrisonFileToContact(creep, wave.crew, hostiles);
            } else garrisonFileToContact(creep, wave.crew, hostiles);
            return;
        }
        if (!wave.full || wave.slots[task.slot] !== creep) return;
        const p = wave.goal;
        if (garrisonRange(wave.pivot, p) === 0) return;
        const closed = garrisonBlocks(room, wave.crew); const terrain: any = Game.map.getRoomTerrain(room.name);
        if (!garrisonSquareLegal(room, p.x, p.y, closed, terrain)) return;
        if (wave.pivot) return garrisonNavigateSquare(wave.crew, wave.pivot, [{ pos: p, range: 0 }],
            task.roomName + ":keeper:" + task.wave, undefined, true);
        const [dx, dy] = GARRISON_OFFSETS[task.slot]; const spot = new RoomPosition(p.x + dx, p.y + dy, room.name);
        if (garrisonRange(creep, spot) > 0) creep.moveTo(spot, { range: 0, maxRooms: 1, reusePath: 5 });
        return undefined;
    },
    /** 走廊绊线上报（只在本片、配置启用且该房在监视表里时）。 */
    reportTripwire(room: any, home: any): any {
        const cfg = garrisonPro.config(home);
        return cfg && cfg.active !== false && cfg.targetShard === Game.shard.name
            && garrisonWatchRooms(cfg).includes(room.name) ? garrisonTripwire(room, cfg) : null;
    },
    /** 找一个还没有视野、需要派侦察去的监视房（同一房间隔 150 tick）。 */
    nextTripwire(cfg: any, room: any): any {
        // Worker recruitment consults this same query before yielding a spawn.
        if (!cfg || cfg.active === false || room.controller?.safeMode || !hasGuardFlag(cfg)) return;
        if (Memory.crossShardBuilds?.[room.name]?.requireKeeperPost && !room.storage
            && (room.energyAvailable < 350 || !room.creeps("worker").length)) return;
        return garrisonWatchRooms(cfg).find((n: any) => !Game.rooms[n]
            && Game.time - (cfg.tripwireSentAt?.[n] ?? -Infinity) > 150);
    },

    /** 收另一片的态势/落地通报并写回本片配置；返回是否采纳。 */
    receivePlan(data: any, landing: any = false): any {
        const cfg = data && garrisonPro.config(data.roomName);
        if (!cfg || cfg.originShard !== Game.shard.name || cfg.targetShard !== data.targetShard
            || !garrisonFresh(data, GARRISON_PLAN_MAX_AGE)) return false;
        if (cfg.active === false) {
            // tick 计数是片内本地的：只有目的地带着同一激活标记的新鲜确认才能激活起始片。
            if ((!fortressGarrison(cfg) && !garrisonSafeLead(cfg)) || landing || !Number.isInteger(cfg.armAfterSafeMode)
                || (data.safeMode || 0) > garrisonSafeLead(cfg)
                || data.armedFor !== cfg.armAfterSafeMode || !Array.isArray(data.members)) return false;
            cfg.active = true;
            cfg.armedFor = cfg.armAfterSafeMode;
            delete cfg.armAfterSafeMode;
            delete cfg.remote;
            delete cfg.landing;
            if (!garrisonPro.units(cfg.roomName).length) {
                cfg.wave = 0; cfg.waveDeployed = false; cfg.roster = {};
                delete cfg.portalCrew;
            }
        }
        if (landing) {
            if (data.landingRoom !== garrisonLandmarks(cfg)?.landingRoom) return false;
            if (!cfg.landing || data.observedAt >= cfg.landing.observedAt) cfg.landing = {
                observedAt: data.observedAt, clear: data.clear === true, room: data.landingRoom,
            };
        } else if (!cfg.remote || data.observedAt >= cfg.remote.observedAt) {
            if (!Array.isArray(data.members)) return false;
            const lost = data.ownershipLost === true && !portalPost(cfg);
            const paused = lost || (data.safeMode || 0) > garrisonSafeLead(cfg);
            if (lost) {
                cfg.active = false;
                delete cfg.armAfterSafeMode;
                delete cfg.portalCrew;
            }
            cfg.remote = {
                observedAt: data.observedAt, safeMode: data.safeMode || 0,
                open: !paused && data.open === true, prepare: !paused && data.prepare === true,
                aidReady: data.aidReady === true, aidWave: data.aidWave, aidSize: data.aidSize,
                members: data.members.slice(0, cfg.guard?.enabled === true ? 24 : 16), scoutTtl: data.scoutTtl || 0,
            };
            if (gatePair(cfg) && portalPost(cfg)) {
                cfg.remote.waitPortal = data.waitPortal === true;
                cfg.remote.portalCamp = data.portalCamp === true;
                if (!cfg.remote.portalCamp) delete cfg.blockedWave;
            }
            if (gatePair(cfg) && !portalPost(cfg)) {
                cfg.remote.formation = data.formation === "A2H2" ? "A2H2" : "A1H1";
                cfg.remote.flagConflict = data.flagConflict === true;
                cfg.remote.routeBlocked = data.routeBlocked === true;
                cfg.remote.portalCamp = data.portalCamp === true;
                cfg.remote.waitPortal = data.waitPortal === true;
                cfg.remote.postReady = data.postReady;
                if (!cfg.remote.portalCamp) delete cfg.blockedWave;
                cfg.remote.aidPending = data.aidPending === true;
                cfg.remote.aidComplete = data.aidComplete === true;
                cfg.remote.escort = data.escort === true && data.formation === "A1H1" && !data.flagConflict;
                cfg.remote.preserve = data.preserve === true;
                cfg.remote.rebuild = data.rebuild === true;
            }
            cfg.dispatchEnabled = cfg.remote.open;
            if (paused) {
                for (const c of garrisonPro.units(cfg.roomName)) {
                    const task = garrisonPro.spec(c);
                    if (!Game.rooms[task.homeRoom]?.controller?.my) continue;
                    c.memory.roomName = task.homeRoom;
                    c.memory.tasks = [{ taskName: "recycleCreep" }];
                }
            }
        }
        return true;
    },
    receiveEscort(data: any): any {
        const cfg = data && garrisonPro.config(data.roomName); const release = cfg?.portalCrew;
        if (!release?.manifest || cfg.originShard !== Game.shard.name || cfg.targetShard !== data.targetShard
            || data.wave !== cfg.wave || release.wave !== data.wave || !Array.isArray(data.guards)
            || data.guards.join() !== release.names.join() || !garrisonFresh(data, 45000)
            || release.observedAt > data.observedAt || release.observedAt === data.observedAt
                && !release.accepting && data.ready) return false;
        release.observedAt = data.observedAt;
        release.accepting = data.ready === true;
        return true;
    },

    /** 过门闸门：配置/分片/路线/体型/落地报告/放行记录全满足才放行（门前环 + 有序放行）。 */
    canEnterPortal(creep: any, task: any, portal: any): any {
        const tag = task.garrisonPortal; const cfg = garrisonPro.config(tag.roomName); const route = cfg && garrisonLandmarks(cfg);
        const state = garrisonDispatchState(cfg, tag.cohort);
        if (!cfg || !route || cfg.active === false || cfg.originShard !== Game.shard.name
            || portal.destination?.shard !== cfg.targetShard || portal.destination?.room !== route.landingRoom
            || !garrisonFresh(cfg.remote, GARRISON_PLAN_MAX_AGE) || !cfg.remote.open) return false;
        if (portalPost(cfg) && garrisonRange(portal, route.path[0]) !== 0) return false;
        const scout = task.garrisonPortal.kind === "scout";
        if (!scout && (!state || tag.wave !== undefined && tag.wave !== state.wave)) return false;
        // `landingGate:false` 让该房免掉「落地房必须新鲜安全」的要求（用户 2026-12-11：没人守落地房，出去打）。
        const skipLanding = cfg.landingGate === false;
        if (!scout && (!garrisonBodyReady(creep, task.garrisonPortal.slot)
            || (!skipLanding && (!garrisonFresh(cfg.landing, GARRISON_LANDING_MAX_AGE)
                || cfg.landing?.room !== route.landingRoom || !cfg.landing?.clear)))) return false;
        if (!scout && (fortressGarrison(cfg) || gatePair(cfg))) {
            const release = state.portalCrew;
            if (!release || release.wave !== state.wave || release.names?.length !== garrisonPro.squad(state) || !release.names.includes(creep.name)) return false;
            // 已相邻的单位可以任意顺序冲门；重试时也绝不让脆弱的奶妈走在攻击手前面。
            if (release.ordered) {
                const slot = release.names.indexOf(creep.name);
                if (slot !== tag.slot || release.names.slice(0, slot).some((n: any) => Game.creeps[n])) return false;
            }
            // 第一次穿越之前要重新核对全部点名成员；记录过短放行之后，剩下成员有短窗口逐个过。
            if (release.startedAt == null) {
                // Only hold the leading hop. Once the front has crossed,
                // keep the ordered 30-tick release for the remaining crew.
                if (state.formation === "A2H2" && cfg.remote.portalCamp) return false;
                if (cfg.remote.waitPortal && (cfg.remote.postReady === false || cfg.remote.portalCamp || !garrisonFresh(cfg.remote, 60000)
                    || !release.names.every((n: any) => Game.creeps[n] && !Game.creeps[n].fatigue
                        && garrisonRange(Game.creeps[n], portal) <= 1))) return false;
                if (!release.names.every((n: any) => {
                    const c = Game.creeps[n]; const s = c && garrisonPro.spec(c);
                    return c && !c.spawning && s?.wave === state.wave && garrisonBodyReady(c, s.slot)
                        && garrisonRange(c, portal) <= 4;
                })) return false;
            } else if (Game.time - release.startedAt > 30) return false;
        }
        const game: any = Game;
        const used: any = game._garrisonPortalUsed || (game._garrisonPortalUsed = {});
        const key = portal.id || portal.pos.roomName + ":" + portal.pos.x + ":" + portal.pos.y;
        if (used[key] && used[key] !== creep.name) return false;
        used[key] = creep.name;
        if (!scout && (fortressGarrison(cfg) || gatePair(cfg))) state.portalCrew.startedAt ??= Game.time;
        return true;
    },
    // 死掉的侦察爬丢掉的是视野，不是阻塞本身。只有之后再直接观察到才能解封那段路。路线编辑会自动去掉过期房间。
    /** 落地走廊（路线去掉终点房）是否无武装阻塞；把已知阻塞记在 cfg.aidBlockedRooms。 */
    aidRouteClear(cfg: any): any {
        if (!gatePair(cfg) || portalPost(cfg)) return true;
        const route = garrisonLandmarks(cfg)?.route;
        if (!route) return false;
        const blocked = route.slice(0, -1).filter((n: any) => {
            const room: any = Game.rooms[n];
            return room ? garrisonHostiles(room).some(garrisonArmed) : cfg.aidBlockedRooms?.includes(n);
        });
        if (blocked.length) cfg.aidBlockedRooms = blocked;
        else delete cfg.aidBlockedRooms;
        return !blocked.length;
    },
    /** 目标片体检：传送门驻点特判、绊线、威胁、派侦察、记录敌情，并把态势通报回起始片。 */
    audit(cfg: any): any {
        const room: any = Game.rooms[cfg.roomName];
        // 空 highway 在最后一个守军过期后失去视野：黑暗期间仍维持这条有序任务；
        // 起始片过门前仍会核对真正的出发传送门与完整点名双人组。
        const portal = portalPost(cfg);
        // No vision is not a clear observation. Keep the last report until
        // the observer returns; canEnterPortal rejects stale reports.
        if (portal && cfg.waitPortal && !room) return;
        if (portal && cfg.active !== false && Game.shard.name === cfg.targetShard && !guardRoom(room, cfg)) {
            if (cfg.audit && Game.time - cfg.audit.tick < 20) return;
            if (room) cfg.portalSeen = false;
            const open = !room && !!cfg.portalSeen;
            cfg.audit = { tick: Game.time, open, visible: !!room, portalMissing: !!room };
            ManagerCrossShard.addCrossShardRequest(cfg.originShard, {
                func: "crossShardGarrisonPlan", data: {
                    roomName: cfg.roomName, targetShard: cfg.targetShard,
                    observedAt: Date.now(), open, prepare: open, members: [], aidReady: false, scoutTtl: 0,
                },
            }, "garrison-plan:" + cfg.roomName + ":" + Game.time);
            return;
        }
        // A missing observation is not evidence of a lost controller.
        if (!portal && cfg.active !== false && Game.shard.name === cfg.targetShard && room?.controller?.my === false) {
            const sent = ManagerCrossShard.addCrossShardRequest(cfg.originShard, {
                func: "crossShardGarrisonPlan", data: {
                    roomName: cfg.roomName, targetShard: cfg.targetShard,
                    observedAt: Date.now(), ownershipLost: true, open: false, prepare: false, members: [], aidReady: false,
                },
            }, "garrison-plan:" + cfg.roomName + ":" + Game.time);
            cfg.dispatchEnabled = false;
            delete cfg.armAfterSafeMode;
            if (sent) cfg.active = false;
            return;
        }
        if (!guardRoom(room, cfg)) return;
        if (portal) cfg.portalSeen = true;
        // 用户 2026-12-20：跨 shard 驻守严格由旗帜控制，不再自动重建旗帜。
        // 仅当显式配置 autoCreateGuardFlag: true 时才允许自动建旗。
        if (cfg.keeper && cfg.autoCreateGuardFlag === true && !cfg.guardFlagCreated && Game.flags) {
            const name = guardFlagName(cfg);
            const point = gatePair(cfg) ? defaultGuardPost(room, cfg) : new RoomPosition(cfg.keeper.x, cfg.keeper.y, room.name);
            if (Game.flags[name] || point?.createFlag?.(name, COLOR_CYAN, COLOR_GREEN) === name)
                cfg.guardFlagCreated = true;
        }
        const flagPresent = hasGuardFlag(cfg);
        const routeClear = garrisonPro.aidRouteClear(cfg);
        const flagMemory = Game.flags?.[guardFlagName(cfg)]?.memory;
        const waitPortal = !!(cfg.waitPortal || flagMemory?.waitPortal);
        const required = flagMemory?.requirePortalPost;
        const postReady = required ? portalGuardReady(garrisonPro, required) : undefined;
        const camp = waitPortal ? !pairPortalWindow(cfg) : gatePair(cfg) && !portal ? garrisonPortalCamp(cfg) : false;
        if (camp) cfg.portalCampAt = Game.time;
        const portalCamp = camp === true || (camp == null && Game.time - (cfg.portalCampAt ?? -Infinity) < 30);
        if (camp === false) delete cfg.portalCampAt;
        const safeLead = garrisonSafeLead(cfg);
        const waiting = (room.controller?.safeMode || 0) > safeLead;
        if (cfg.audit && Game.time - cfg.audit.tick < (waitPortal ? 5 : 20) && cfg.audit.routeClear === routeClear && !!cfg.audit.portalCamp === portalCamp && !!cfg.audit.waitPortal === waitPortal
            && cfg.audit.flagPresent === flagPresent && cfg.audit.postReady === postReady
            && ((cfg.audit.safeMode || 0) > safeLead) === waiting
            && !!cfg.audit.safeMode === !!room.controller?.safeMode) return;
        const order = guardOrder(cfg);
        const impact = cfg.recoveryImpact;
        const staged = Number.isInteger(impact);
        const after = staged && Game.time > impact && order.formation === "A2H2";
        const evacuating = staged && Game.time >= impact - 250 && Game.time <= impact + 3;
        const safe = room.controller?.safeMode || 0;
        const lead = Math.min(GARRISON_MAX_LEAD, Math.max(650, Number(cfg.leadTicks) || GARRISON_MAX_LEAD));
        const watch = garrisonWatchRooms(cfg);
        const reports: any = watch.map((n: any) => Game.rooms[n] ? garrisonTripwire(Game.rooms[n], cfg) : Memory.rooms?.[n]?.garrisonScout)
            .filter(freshTripwire);
        const tripwire = reports.some((r: any) => fortressGarrison(cfg) ? r.assembled : r.hydralisk);
        const staging = reports.some((r: any) => r.preparing);
        const scoutRoom = waitPortal ? undefined : garrisonPro.nextTripwire(cfg, room);
        if (scoutRoom && global.StationHive && room.spawn && room.spawn.length) {
            room.spawnFailure = false;
            const scout = StationHive.trySpawn(room, cfg.roomName, [MOVE], "outerInvaderScout",
                [{
                    taskName: "outerInvaderScout", roomName: scoutRoom, home: cfg.roomName,
                    arriveBy: Game.time + 120, garrisonTripwire: true,
                }]);
            if (scout) (cfg.tripwireSentAt ||= {})[scoutRoom] = Game.time;
        }
        const hostiles = garrisonHostiles(room); const units: any = garrisonPro.units(cfg.roomName);
        const keeper = garrisonKeeperConfig(cfg); const keeperStatus: any = keeper ? garrisonPro.keeperStatus(room) : undefined;
        const armedPlayer = hostiles.some((c: any) => c.owner?.username !== "Invader"
            && c.owner?.username !== "Source Keeper" && garrisonArmed(c));
        // Guard transit is allowed near expiry. Civilian release stays closed.
        // 用户 2026-12-20：没有 crossShardGuard_<ROOM>（及 _1A1H/_2A2H 等后缀）旗帜时，
        // 一律停派（open/prepare = false），不再硬编码常驻。
        const open = flagPresent && !waiting && !evacuating && (keeper ? true : fortressGarrison(cfg)
            ? armedPlayer || tripwire : hostiles.length > 0 || tripwire);
        const prepare = flagPresent && !waiting && !evacuating && (open || fortressGarrison(cfg) && staging);
        const postRoom = guardPostRoom(cfg);
        const fighters: any = units.filter((c: any) => garrisonPro.spec(c).taskName === "crossShardGarrison");
        const patrolRooms = Game.flags?.[order.name]?.memory?.nodePatrol;
        const members = fighters.map((c: any) => {
            const t = garrisonPro.spec(c); const landed = c.room.name === postRoom
                && !(t.formation === "A1H1" && c.pos?.isBorder?.());
            // A keeper wave isn't a deployment until it owns a real firing
            // square; arrival in a room alone must not start its replacement.
            const onDuty = landed && (!garrisonKeeperWave(keeper, t.wave, t.cohort)
                || keeperStatus?.ready && keeperStatus.wave === t.wave);
            const patrolling = patrolRooms?.includes(c.room.name) && t.formation === order.formation;
            const entry: any[] = [t.slot, c.name, c.ticksToLive ?? 1500, !!(onDuty || patrolling), t.wave];
            if (gatePair(cfg)) entry.push(!!(landed || patrolling));
            return entry;
        });
        const scoutTtl = Math.max(0, ...units.filter((c: any) => garrisonPro.spec(c).taskName === "crossShardGarrisonScout")
            .map((c: any) => c.ticksToLive ?? 1500));
        const inRoom: any = fighters.filter((c: any) => c.room.name === postRoom);
        cfg.audit = {
            tick: Game.time, postRoom, flagPresent, portalCamp, waitPortal, postReady,
            phase: staged ? (evacuating ? "evacuate" : after ? "rebuild" : Game.time > impact ? "guard" : "preserve") : undefined,
            routeClear, flag: order.name, formation: order.formation, flagConflict: order.conflict || undefined,
            safeMode: safe, safeModeAvailable: room.controller?.safeModeAvailable || 0,
            hostiles: hostiles.length, hostileOwners: [...new Set<any>(hostiles.map((c: any) => c.owner?.username))].slice(0, 4),
            hostileHeal: hostiles.reduce((n: any, c: any) => n + c.getActiveBodyparts(HEAL), 0),
            hostileRangedAttack: hostiles.reduce((n: any, c: any) => n + c.getActiveBodyparts(RANGED_ATTACK), 0),
            hostileAttack: hostiles.reduce((n: any, c: any) => n + c.getActiveBodyparts(ATTACK), 0),
            hostileBoosted: hostiles.filter((c: any) => c.body?.some((p: any) => p.boost)).length,
            garrison: inRoom.length, garrisonNames: inRoom.map((c: any) => c.name),
            garrisonReady: inRoom.filter((c: any) => garrisonBodyReady(c, garrisonPro.spec(c).slot)).length,
            inTransit: fighters.length - inRoom.length, towers: (room.tower || []).map((t: any) => t.store[RESOURCE_ENERGY] || 0),
            lastHostileTick: hostiles.length ? Game.time : (cfg.audit?.lastHostileTick || 0), dispatchWindow: lead,
            tripwire, scoutRoom, watchRooms: watch, prepare, open,
            ...(keeperStatus ? { keeper: keeperStatus } : {}),
            ...(cfg.guard?.enabled === true ? {
                guard: {
                    members: inRoom.filter((c: any) => !garrisonKeeperWave(keeper,
                        garrisonPro.spec(c).wave, garrisonPro.spec(c).cohort)).map((c: any) => c.name),
                },
            } : {}),
        };
        if (hostiles.length) cfg.lastAttack = Object.assign({ tick: Game.time }, {
            creeps: hostiles.slice(0, 8).map((c: any) => [c.owner?.username, c.name, c.pos.x, c.pos.y,
                (c.body || []).filter((p: any) => p.hits > 0).reduce((n: any, p: any) => {
                    const k = p.type + (p.boost ? ":" + p.boost : "");
                    n[k] = (n[k] || 0) + 1;
                    return n;
                }, {})]),
        });
        ManagerCrossShard.addCrossShardRequest(cfg.originShard, {
            func: "crossShardGarrisonPlan", data: {
                roomName: cfg.roomName, targetShard: cfg.targetShard,
                observedAt: Date.now(), armedFor: cfg.armedFor, safeMode: safe, open, prepare, members, scoutTtl,
                formation: order.formation, flagConflict: order.conflict, routeBlocked: !routeClear, portalCamp, waitPortal, postReady,
                aidPending: !!Memory.crossShardBuilds?.[room.name]?.pending?.length,
                aidComplete: !Memory.crossShardBuilds?.[room.name],
                escort: !safe && gatePair(cfg) && !portal && postRoom === room.name && order.formation === "A1H1"
                    && !order.conflict && !evacuating && (!staged || Game.time < impact - 900 || Game.time > impact + 3) && !!cfg.keeper
                    && cfg.landingRoute?.length > 1 && !!Memory.crossShardBuilds?.[room.name],
                preserve: !safe && staged && Game.time < impact - 900,
                rebuild: !safe && after && !evacuating,
                aidReady: !patrolRooms?.length && !safe && !evacuating && (!after || keeperStatus?.members?.length === 4)
                    && !portal && !!keeperStatus?.ready && !hostiles.some(garrisonArmed)
                    && routeClear,
                aidWave: keeperStatus?.wave, aidSize: keeperStatus?.members?.length,
            },
        }, "garrison-plan:" + cfg.roomName + ":" + Game.time);
    },

    /** 这个 slot 本波是否有人（含正在孵化、在途宽限、已落地）；defense cohort 传自己的 state。 */
    covered(cfg: any, slot: any, units: any, state: any = cfg): any {
        const all = cfg.remote.members.filter((x: any) => x[0] === slot && x[4] === state.wave);
        const record = state.roster[slot];
        if (all.some((x: any) => x[2] > 0)) return true;
        const here = units.find((c: any) => garrisonPro.spec(c).slot === slot && garrisonPro.spec(c).taskName === "crossShardGarrison"
            && garrisonPro.spec(c).wave === state.wave && (c.spawning || (c.ticksToLive || 0) > 180));
        if (here) {
            if (record?.name === here.name) record.lastSeen = Game.time;
            return true;
        }
        if (!record) return false;
        if (all.some((x: any) => x[1] === record.name)) { record.landed = true; return false; }
        // 刚离开起始片的 Game.creeps、还没进下一份目标片报告之间，要给真实出生留位。
        return !record.landed && Game.time - (record.lastSeen || record.tick) < 90;
    },
    // 起始片绝不替换最终波：视野缺失或死掉的侦察爬都不能结束它。只有两端都空了才退役。
    /** 传送门驻点最终波退役：起始片确认两端无存活后请求目标片删旗并清配置。 */
    finishPortal(cfg: any): any {
        const wave = cfg.finalWave;
        if (!portalPost(cfg) || !Number.isInteger(wave) || wave !== cfg.wave || Game.shard.name !== cfg.originShard) return;
        if (garrisonPro.units(cfg.roomName).some((c: any) => garrisonPro.spec(c).wave === wave)
            || Object.values(cfg.roster || {}).some((r: any) => Game.creeps[r.name])) {
            delete cfg.departedAt;
            return;
        }
        cfg.departedAt ??= Game.time;
        if (Game.time - cfg.departedAt < 90 || Game.time - (cfg.lastRetireRequest ?? -Infinity) < 50) return;
        if (garrisonFresh(cfg.remote, GARRISON_PLAN_MAX_AGE) && cfg.remote.members?.some((m: any) => m[4] === wave && m[2] > 0)) return;
        cfg.lastRetireRequest = Game.time;
        ManagerCrossShard.addCrossShardRequest(cfg.targetShard, {
            func: "retirePortalGuard", data: { roomName: cfg.roomName, wave, originShard: cfg.originShard, targetShard: cfg.targetShard },
        }, "retire-portal:" + cfg.roomName + ":" + wave + ":" + Game.time);
    },
    /** 退役通报接收器（目标片删门旗、清配置；起始片收到 done 后清配置）。 */
    retire(data: any): any {
        const cfg = garrisonPro.config(data?.roomName);
        if (!data || !cfg || !portalPost(cfg) || !Number.isInteger(data.wave) || cfg.finalWave !== data.wave
            || cfg.originShard !== data.originShard || cfg.targetShard !== data.targetShard) return true;
        if (Game.shard.name === cfg.originShard && data.done === true) {
            if (cfg.wave === data.wave && cfg.departedAt != null && !garrisonPro.units(cfg.roomName).length)
                delete Memory[GARRISON_MEMORY_KEY][cfg.roomName];
        } else if (Game.shard.name === cfg.targetShard && !data.done) {
            // 还有一只存活就保留它的任务与旗。
            if (garrisonPro.units(cfg.roomName).length) return true;
            const name = cfg.guardFlag || "crossShardGuard_" + cfg.roomName;
            const flag: any = Game.flags?.[name];
            if (flag?.pos.roomName === cfg.roomName && flag.remove() !== OK) return false;
            ManagerCrossShard.addCrossShardRequest(cfg.originShard, {
                func: "retirePortalGuard", data: { ...data, done: true },
            }, "retired-portal:" + cfg.roomName + ":" + data.wave);
            delete Memory[GARRISON_MEMORY_KEY][cfg.roomName];
        }
        return true;
    },
    /**
     * 起始片孵化：按缺口补人；出发后掉人就整波重发，绝不单兵上路。
     * A1H1/A2H2 门卫列会按到达记录设替换提前量，并支持 defense cohort 的捐献房（donors）。
     */
    ensure(cfg: any, cohort?: any): any {
        const state = garrisonDispatchState(cfg, cohort);
        if (!state || (cohort === "defense" && (state.enabled !== true || gatePair(cfg)))) return;
        if (portalPost(cfg) && cfg.finalWave) {
            garrisonPro.finishPortal(cfg);
            return;
        }
        if (!garrisonFresh(cfg.remote, GARRISON_PLAN_MAX_AGE) || !garrisonPreparing(cfg.remote)) {
            state.dispatchError = "waiting observed spawn or assembly";
            return;
        }
        if (!global.StationLab || !global.StationHive) return;
        const units: any = garrisonPro.units(cfg.roomName);
        const tracked = gatePair(cfg) && !cohort;
        if (tracked && cfg.remote.postReady !== undefined && (!cfg.remote.postReady || cfg.remote.portalCamp)) {
            state.dispatchError = "waiting for safe portal guard";
            return;
        }
        const size = garrisonPro.squad(state);
        const members: any = cfg.remote.members.filter((x: any) => x[4] === state.wave && x[2] > 0);
        const atTarget: any = members.filter((x: any) => x[3]);
        const complete = new Set<any>(atTarget.map((x: any) => x[0])).size >= size;
        if (complete) state.waveDeployed = true;
        const keeper = garrisonKeeperConfig(cfg);
        const present = tracked ? members.filter((x: any) => x[5] || x[3]) : atTarget;
        const arrived = new Set<any>(present.map((x: any) => x[0])).size >= size;
        const inbound = tracked && state.formation === "A1H1" && !portalPost(cfg);
        // Migrate a pair already on station without treating time spent there as travel.
        if (inbound && state.arrivedWave === state.wave && state.lastTravelTicks > 0 && state.travelBudget > 0 && !state.timingWave) {
            state.replacementLead = Math.min(1100, Math.max(600, state.lastTravelTicks + 150 + 100));
            state.timingWave = state.wave;
        }
        // 实际到达就启动替换计时（战斗中也是），但绝不授权援建。TTL 能跨片传递，
        // 而两片的 tick 计数不能相减。
        if (tracked && arrived && state.arrivedWave !== state.wave) {
            state.arrivedWave = state.wave;
            const travel = Math.max(0, 1500 - Math.min(...present.map((x: any) => x[2])));
            // Measure spawn, boosts and both legs on the outgoing pair's clock.
            // Only match the same two names, never a survivor or an unrelated wave.
            const sample = state.handoffSample;
            delete state.handoffSample;
            delete state.lastHandoff;
            if (inbound && sample?.wave === state.wave) {
                const old = cfg.remote.members.filter((x: any) => sample.names.includes(x[1]) && x[2] > 0 && (x[3] || x[5]));
                const overlap = Math.min(...old.map((x: any) => x[2]));
                if (old.length === 2 && overlap < sample.ttl)
                    state.lastHandoff = { overlap, elapsed: sample.ttl - overlap };
            }
            // Decay a slow trip gradually instead of resetting to a single fast run.
            // A long blockade must not inflate the lead for dozens of
            // normal trips, but leave time for an escorted portal transfer.
            const estimate = inbound ? Math.max(travel, Math.min(730, state.travelBudget || 0) - 30) : travel;
            if (inbound) state.travelBudget = estimate;
            const lead = Math.min(1100, Math.max(650, estimate + 150 + (inbound ? 160 : 80)));
            state.lastTravelTicks = travel;
            state.replacementLead = lead;
            if (inbound) {
                state.timingWave = state.wave;
                // Allow one report interval for dispatch jitter. Bound clock skew
                // and keep delayed transfers conservative when the old pair expired.
                const elapsed = state.lastHandoff?.elapsed;
                const normal = elapsed ? Math.max(travel + 210, elapsed + 110) : travel + 250;
                if (!sample || elapsed) state.replacementLead = Math.min(1100, Math.max(600, normal));
            }
        }
        // 捐献房最多同时跑 3 个 spawn；首次升级（A1H1→A2H2）再让出一个 50 件孵化周期才开始行军。
        const upgrading = tracked && state.formation === "A1H1" && cfg.remote.formation === "A2H2";
        const routine = state.replacementLead || 900;
        const cautious = inbound ? Math.max(routine, Math.min(730, state.travelBudget || 0) + 310) : routine;
        const lead = tracked ? Math.min(1100, ((upgrading || cfg.remote.routeBlocked) ? cautious : routine) + (upgrading ? 150 : 0) + (cfg.remote.routeBlocked ? 120 : 0))
            : keeper ? 900 : GARRISON_REPLACE_TTL;
        const stillComplete = keeper ? new Set<any>(members.map((x: any) => x[0])).size >= size : complete;
        const replace = (): any => {
            const other = cohort === "defense" ? cfg.wave : cfg.guard?.wave;
            state.wave = Math.max(Game.time, (state.wave || 0) + 1, (other || 0) + 1);
            delete state.handoffSample;
            if (inbound && arrived && present.length === 2 && !upgrading)
                state.handoffSample = { wave: state.wave, names: present.map((x: any) => x[1]), ttl: Math.min(...present.map((x: any) => x[2])) };
            state.waveDeployed = false; state.roster = {}; delete state.portalCrew; delete state.portalStage;
            if (tracked) {
                state.formation = !portalPost(cfg) && cfg.remote.formation === "A2H2" ? "A2H2" : "A1H1";
                state.squad = state.formation === "A2H2" ? 4 : 2;
            } else delete state.formation;
            return undefined;
        };
        if (tracked && cfg.remote.flagConflict) {
            state.dispatchError = "conflicting guard flags";
            return;
        }
        // Builders already staged cannot use a posted pair. Advance only
        // the next replacement and only when the current pair has arrived.
        const escortDue = tracked && arrived && cfg.remote.escort && cfg.remote.open
            && state.formation === "A1H1" && cfg.remote.formation === "A1H1"
            && members.some((x: any) => x[2] <= Math.min(1100, Math.max(lead, cautious) + 170))
            && (cfg.remote.aidPending || escortBuilders(cfg, cfg.path?.path?.[0]).some((c: any) => c.ticksToLive > lead - 80));
        // Both slots are already on the destination shard, so rotating the
        // source wave cannot strand a partner at the portal. A delayed pair
        // may no longer have even one normal trip left before expiry.
        const lateLanding = tracked && !arrived && !portalPost(cfg) && state.formation === "A1H1"
            && new Set<any>(members.map((x: any) => x[0])).size === 2 && members.some((x: any) => x[2] <= 650);
        if (lateLanding || escortDue || !state.wave || (upgrading && cfg.remote.rebuild) || ((state.waveDeployed || tracked && state.arrivedWave === state.wave)
            && (!stillComplete || (tracked ? members : atTarget).some((x: any) => x[2] <= lead)))) replace();
        state.roster = state.roster || {};
        let missing = Array.from({ length: garrisonPro.squad(state) }, (_: any, i: number) => i)
            .filter((i: any) => !garrisonPro.covered(cfg, i, units, state));
        if (tracked && cfg.remote.waitPortal && cfg.remote.portalCamp) {
            // One staged pair per blockade. Do not keep replacing an expired
            // wave or filling scouts while the route is shut.
            if (cfg.blockedWave != null && (cfg.blockedWave !== state.wave ||
                missing.some((i: any) => state.roster[i]))) return;
            cfg.blockedWave = state.wave;
        }
        // 旧版 roster 只在实际需要补员时才迁移到 A1H1/A2H2。
        if (tracked && !["A1H1", "A2H2"].includes(state.formation) && missing.length) {
            replace();
            missing = Array.from({ length: garrisonPro.squad(state) }, (_: any, i: number) => i);
        }
        if (missing.length && Object.keys(state.roster).length >= garrisonPro.squad(state) && (
            cfg.remote.members.some((x: any) => x[4] === state.wave)
            || units.some((c: any) => garrisonPro.spec(c).wave === state.wave && c.room.name !== state.spawnRoom))) {
            // 出发后掉人绝不能只补一只上高速；直接换一整波新的。
            replace();
            missing = Array.from({ length: garrisonPro.squad(state) }, (_: any, i: number) => i);
        }
        if (cohort === "defense" && missing.length === 4 && !Object.keys(state.roster).length) {
            const requested = state.nextA2H2SpawnRoom;
            const formation = requested ? "A2H2" : undefined;
            const spec = garrisonBodySpec(0, formation);
            if (!spec) { state.dispatchError = "missing TeamL2 R2H2 bodies"; return; }
            const recipe: any = {};
            for (const slot of missing) {
                const design = garrisonBodySpec(slot, formation);
                if (!design) { state.dispatchError = "missing requested team body"; return; }
                for (const [type, amount] of Object.entries(design.boosts)) recipe[type] = (recipe[type] || 0) + Number(amount);
            }
            const cost = Utils.getBodyEnergyNeed(spec.body);
            const options: any[] = Array.isArray(state.donors) ? state.donors : [];
            const donor = options.find((d: any) => {
                if (!Array.isArray(d?.originRoute) || d.originRoute[0] !== d.spawnRoom || (requested && d.spawnRoom !== requested)) return false;
                const r: any = Game.rooms[d.spawnRoom];
                return r?.my && r.spawn.some((s: any) => !s.spawning && s.isActive())
                    && (r.currentEnergyAvailable ?? r.energyAvailable) >= cost
                    && garrisonLandmarks({ ...cfg, spawnRoom: d.spawnRoom, originRoute: d.originRoute })
                    && StationLab.boostAble(r, recipe);
            });
            if (!donor) { state.dispatchError = "waiting eligible guard donor"; return; }
            state.spawnRoom = donor.spawnRoom; state.originRoute = donor.originRoute;
            state.formation = formation;
        }
        const room: any = Game.rooms[state.spawnRoom]; const land = garrisonLandmarks(cohort === "defense"
            ? { ...cfg, spawnRoom: state.spawnRoom, originRoute: state.originRoute } : cfg);
        if (!room?.my || !land) return;
        const available = (): any => room.currentEnergyAvailable ?? room.energyAvailable;
        const free = (): any => room.spawn.some((s: any) => !s.spawning && !room.spawnedMap?.[s.id] && s.isActive());
        const tasksFor = (kind: any, slot: any): any => {
            const task = UtilsTask.taskData(kind === "scout" ? "crossShardGarrisonScout" : "crossShardGarrison",
                "registerCrossShardGarrison", {
                    roomName: cfg.roomName, garrisonRoom: cfg.roomName, slot,
                    originShard: cfg.originShard, targetShard: cfg.targetShard, homeRoom: state.spawnRoom,
                    landingRoom: land.landingRoom, landingRoute: land.route, originRoute: land.originRoute,
                    portalPath: land.path, wave: state.wave, ...(cohort === "defense" ? { cohort } : {}),
                    ...(state.formation ? { formation: state.formation } : {}),
                    ...(tracked && state.formation === "A2H2" ? { gateColumn: true } : {}),
                });
            return [task];
        };
        // 名单齐了也可能全在起始片：整波到位之前，落地报告要一直保持新鲜。
        if (!cfg.remote.waitPortal && !(tracked && state.formation === "A1H1" && missing.length && cfg.landingGate === false) && !portalPost(cfg) && cohort !== "defense" && (missing.length || !complete || cfg.remote.routeBlocked)
            && cfg.remote.scoutTtl < (tracked ? 450 : 180) && !units.some((c: any) => garrisonPro.spec(c).taskName === "crossShardGarrisonScout"
                && (c.spawning || (c.ticksToLive || 0) > (tracked ? 450 : 180))) && Game.time - (cfg.scoutSentAt ?? -Infinity) > 70 && free() && available() >= 50) {
            const scout = StationHive.trySpawn(room, cfg.roomName, [MOVE], FLAG_PREFIX, tasksFor("scout", null));
            if (scout) cfg.scoutSentAt = Game.time;
        }
        for (const slot of missing) {
            const spec = garrisonBodySpec(slot, state.formation);
            if (!spec) { state.dispatchError = "missing requested team body"; return; }
            const { body, boosts } = spec; const cost = Utils.getBodyEnergyNeed(body);
            if (!free() || available() < cost) { state.dispatchError = "waiting spawn capacity"; return; }
            if (!StationLab.boostAble(room, boosts)) { state.dispatchError = "boostAble=false"; return; }
            // StationLab 会就地消费 task.data：不能把 role 缓存的配方直接给它，
            // 否则同 role 的两次孵化会共用同一张订单。
            const tasks = tasksFor("member", slot).concat(StationLab.generatorBoostResTask({ ...boosts }, room, { requireFullT3: true }));
            if (tasks.length < 2) { state.dispatchError = "no boost task"; return; }
            const name = StationHive.trySpawn(room, cfg.roomName, body, FLAG_PREFIX, tasks);
            if (!name) { state.dispatchError = "spawn rejected"; return; }
            state.roster[slot] = { name, tick: Game.time };
            state.lastDispatch = { tick: Game.time, name, slot };
            if (state.formation === "A2H2" && state.nextA2H2SpawnRoom === state.spawnRoom) delete state.nextA2H2SpawnRoom;
        }
        delete state.dispatchError;
        return undefined;
    },

    /** 起跳进传送门：给任务链补一条跨片移动任务（带人的要等放行）。 */
    startPortal(creep: any, task: any, kind: any): any {
        const cfg = garrisonPro.config(task.roomName);
        if (!cfg || !garrisonFresh(cfg.remote, GARRISON_PLAN_MAX_AGE) || !cfg.remote.open) {
            if (creep.ticksToLive < 180) { creep.memory.roomName = task.homeRoom; creep.popTask().addTask(UtilsTask.taskData("recycleCreep")); }
            return;
        }
        if (kind === "member" && !garrisonBodyReady(creep, task.slot)) {
            task.boostWaitAt ??= Game.time;
            if (Game.time - task.boostWaitAt > 3) { creep.memory.roomName = task.homeRoom; creep.popTask().addTask(UtilsTask.taskData("recycleCreep")); }
            return;
        }
        if (kind === "member" && !task.portalReleased) return;
        if (!task.portalPath?.length) return;
        creep.addTask(UtilsTask.taskData("moveCrossShardByPath", undefined, {
            path: task.portalPath,
            expectedDestShard: task.targetShard, peaceful: true,
            garrisonPortal: {
                roomName: task.roomName, kind, wave: task.wave, slot: task.slot,
                ...(task.cohort === "defense" ? { cohort: task.cohort } : {}),
            },
        })).execLastTask();
        return undefined;
    },

    /** 侦察爬：过门→落地报告→给整队点亮下一段没有视野的路。 */
    scout(creep: any, task: any): any {
        if (Game.shard.name === task.originShard) return garrisonPro.startPortal(creep, task, "scout");
        if (Game.shard.name !== task.targetShard) return;
        const room = creep.room; const route = task.landingRoute; const index = route?.indexOf(room.name) ?? -1;
        const atLanding = room.name === task.landingRoom;
        if (atLanding) {
            const clear = garrisonLandingClear(room);
            const cfg = garrisonPro.config(task.roomName);
            if (!clear && gatePair(cfg)) garrisonPro.aidRouteClear(cfg);
            if (task.landingClear !== clear || Game.time - (task.landingReportAt ?? -Infinity) >= 8) {
                task.landingClear = clear; task.landingReportAt = Game.time;
                ManagerCrossShard.addCrossShardRequest(task.originShard, {
                    func: "crossShardGarrisonLanding", data: {
                        roomName: task.roomName, targetShard: task.targetShard,
                        observedAt: Date.now(), landingRoom: task.landingRoom, clear,
                    },
                }, "garrison-landing:" + task.roomName + ":" + Game.time);
            }
            // 仍然通报不安全的落地房，但别让远处的近战对从后面踏上这条 highway 时困住护卫。
            const canScout = !clear && gatePair(cfg) && cfg.landingGate === false
                && !room.controller?.owner && !room.find(FIND_HOSTILE_POWER_CREEPS).length
                && !room.find(FIND_HOSTILE_STRUCTURES, { filter: (s: any) => s.structureType === STRUCTURE_TOWER }).length
                && !garrisonHostiles(room).some((c: any) => garrisonArmed(c) && garrisonRange(c, creep) <= 6);
            if ((!clear && !canScout) || Game.time < (task.scoutRetryAt || 0)) return;
        }
        if (index < 0 || !route[index + 1] || route.length <= 2) return;
        const fighters: any = garrisonPro.units(task.roomName).filter((c: any) => !c.spawning && garrisonPro.spec(c).taskName === "crossShardGarrison");
        const wave = Math.max(-Infinity, ...fighters.map((c: any) => garrisonPro.spec(c).wave ?? 0));
        const crew: any = garrisonBestSlots(fighters.filter((c: any) => (garrisonPro.spec(c).wave ?? 0) === wave), (c: any) => garrisonPro.spec(c));
        const pair = crew[0] && garrisonPro.spec(crew[0]).formation === "A1H1";
        const full = pair ? !!crew[1] : crew.every(Boolean);
        if (!atLanding) {
            const threatened = garrisonHostiles(room).some((c: any) => garrisonArmed(c) && garrisonRange(c, creep) <= 5);
            if (threatened) task.scoutRetryAt = Game.time + 25;
            if (threatened || !full || crew.every((c: any) => !c || c.room.name === task.roomName)) {
                const cfg = garrisonPro.config(task.roomName);
                if (!threatened && (cfg?.aidBlockedRooms?.includes(room.name)
                    || gatePair(cfg) && cfg.audit?.keeper?.ready && room.name !== task.roomName)) {
                    if (creep.pos.isBorder()) garrisonClearRail(creep);
                    return;
                }
                return garrisonTravel(creep, route[index - 1]);
            }
            const { x, y } = creep.pos;
            if (gatePair(garrisonPro.config(task.roomName)) && crew.some((c: any) => c?.room === room)
                && (x <= 1 || x >= 48 || y <= 1 || y >= 48)) {
                // 在第二名成员穿越前先清空内侧落地通道。
                const inner = creep.pos.nearPos(1).find((p: any) => p.x > 1 && p.x < 48 && p.y > 1 && p.y < 48 && p.walkable(true));
                if (inner) return creep.move(creep.pos.getDirectionTo(inner));
            }
            if (x === 0 || x === 49 || y === 0 || y === 49) { // 保持视野，同时不踩回边界外面
                const inside = new RoomPosition(Math.max(1, Math.min(48, x)), Math.max(1, Math.min(48, y)), room.name);
                return creep.move(creep.pos.getDirectionTo(inside));
            }
        }
        // 四人都过完传送门之前留在落地侧；都过完了再把第一段无主路的视野带给战斗机。
        const next = route[index + 1];
        // The posted pair cannot also scout the route for civilian relief.
        // Recheck an unseen intermediate leg without moving the home guard.
        const checkLane = atLanding && gatePair(garrisonPro.config(task.roomName)) && !Game.rooms[next]
            && garrisonPro.config(task.roomName)?.audit?.keeper?.ready;
        if (next !== task.roomName && (checkLane || full && crew.some((c: any) => c?.room.name === room.name)))
            return garrisonTravel(creep, next);
        return undefined;
    },

    /**
     * A1H1 双人组过境/行进：落地走廊内集合、被追就地开战（runGatePair）、
     * 出走廊/家门口外跳向守门房、对齐后按路线单列推进、门口发 portalStage/portalCrew 放行。
     */
    travelPair(creep: any, task: any, arrived: any, crew: any, waveCrew: any = crew): any {
        const room = creep.room; const cfg = garrisonPro.config(task.roomName);
        if (!arrived && task.portalReleased) return garrisonPro.startPortal(creep, task, "member");
        const transit = arrived && !room.controller?.owner && task.landingRoute?.includes(room.name);
        if (transit && room.name === task.landingRoom && !task.roomExit && task.gateColumn && task.formation === "A2H2") {
            if (creep._landingSquareTick === Game.time) return;
            const groups: any = new Map();
            for (const c of waveCrew) {
                if (!c || c.room !== room) continue;
                const sp = garrisonPro.spec(c); const key = columnKey(sp);
                if (!groups.has(key)) groups.set(key, [null, null]);
                groups.get(key)[sp.slot % 2] = c;
            }
            if (landingSquareRally(room, cfg, waveCrew, groups, task.wave)) return;
        }
        if (transit && room.name === task.landingRoom && !task.roomExit
            && (crew.length < 2 || crew.every((c: any) => c.room === room) && !crew[0].pos.isNearTo(crew[1]))) {
            let partner = crew.find((c: any) => c !== creep && c.room === room);
            if (!partner && creep.getActiveBodyparts(HEAL) > 0 && !creep.getActiveBodyparts(ATTACK)) {
                partner = waveCrew.find((c: any) => c !== creep && c.room === room && !c.spawning && c.getActiveBodyparts(ATTACK) > 0)
                    || waveCrew.find((c: any) => c !== creep && c.room === room && !c.spawning);
            }
            return regroupLanding(creep, partner, room);
        }
        if (transit && crew.length === 2 && crew.every((c: any) => c.room === room)
            && garrisonHostiles(room).some((c: any) => garrisonArmed(c) && crew.some((u: any) => garrisonRange(c, u) <=
                (room.name !== task.landingRoom && !c.getActiveBodyparts(RANGED_ATTACK) ? 12 : 3)))) {
            if (crew[0]._escortAction !== Game.time) {
                crew[0]._escortAction = Game.time;
                runGatePair(room, crew, cfg);
            }
            return;
        }
        if (creep.getActiveBodyparts(HEAL)) {
            const patient = crew.find((c: any) => c.room === room && c.hits < c.hitsMax && creep.pos.isNearTo(c));
            creep.heal(patient || creep);
        }
        if (transit && task.gateColumn && task.formation === "A2H2" && cfg?.entryGate
            && guardPostRoom(cfg) === task.roomName && task.landingRoute.at(-2) === room.name && task.landingRoute.at(-1) === task.roomName
            && waveCrew.length === 4 && !waveCrew.some((c: any) => garrisonPro.spec(c)?.roomExit)) {
            if (creep._gateChainTick === Game.time) return;
            const gate = cfg.entryGate;
            if (advanceGateChain(room, waveCrew, new RoomPosition(gate.x, gate.y, room.name))) return;
        }
        if (crew.length !== 2 || crew.some((c: any) => c.room !== room)) {
            // 宽出口可能在 roomExit 写入之前就把领队送走。家门是入站路线的最后一间，
            // 所以普通的向前重聚走不到这次向外的跳跃。
            if (arrived && room.name === task.roomName && cfg) {
                const next = guardPostRoom(cfg);
                const partner = crew.find((c: any) => c.room.name === next);
                if (next !== room.name && partner) {
                    const dir: any = Game.map.findExit(room.name, next);
                    if (dir > 0) {
                        const exit = room.find(dir).sort((a: any, b: any) =>
                            garrisonRange(garrisonEntryTile(a), partner) - garrisonRange(garrisonEntryTile(b), partner))[0];
                        if (exit) return garrisonTravel(creep, next, exit);
                    }
                }
            }
            if (garrisonRejoinStep(creep, task, crew, arrived)) return;
            if (creep.pos.isBorder()) garrisonClearRail(creep);
            return;
        }
        const [front, medic] = crew;
        if (front.fatigue || medic.fatigue) return;
        const approach = task.gateColumn ? 6 : 4;
        if (!front.pos.isNearTo(medic) && (arrived || room.name !== task.portalPath?.[0]?.roomName
            || crew.some((c: any) => garrisonRange(c, task.portalPath[0]) > approach))) {
            if (creep === medic) medic.moveTo(front, { range: 1, maxRooms: 1, reusePath: 3 });
            else if (front.pos.isBorder()) garrisonClearRail(front);
            return;
        }
        const outward = arrived && room.name === task.roomName && guardPostRoom(cfg) !== task.roomName;
        const route = outward ? [room.name, guardPostRoom(cfg)] : arrived ? task.landingRoute : task.originRoute;
        const index = route.indexOf(room.name);
        if (index < 0) return;
        const next = route[index + 1];
        const enemies = garrisonHostiles(room).filter(garrisonArmed);
        const originTransit = !arrived && enemies.length && originGuardLane(room, task)
            && crew.every((c: any) => garrisonBodyReady(c, garrisonPro.spec(c).slot));
        if (!transit && enemies.length && !originTransit) {
            const enemy = enemies.find((h: any) => front.pos.isNearTo(h));
            if (creep === front && enemy) front.attack(enemy);
            return;
        }
        if (!next) {
            if (arrived) return;
            const p = task.portalPath[0];
            if (task.gateColumn && waveCrew.length !== 4) return;
            // 等待中的前排可能挡住 5 格外的小队医，让四只各自靠拢即可，不放松放行半径。
            if (waveCrew.every((c: any) => c.room === room && garrisonRange(c, p) <= approach)) {
                if (!garrisonFresh(cfg?.remote, GARRISON_PLAN_MAX_AGE) || !cfg.remote.open) return;
                // 先各自靠到门环，再统一放行；窄环上后面的 slot 可以退一步排队。
                cfg.portalStage ??= { tick: Game.time };
                const radius = !cfg.remote.waitPortal && Game.time - cfg.portalStage.tick >= 10 ? 2 : 1;
                if (!waveCrew.every((c: any) => !c.fatigue && garrisonRange(c, p) <= radius)) {
                    if (garrisonRange(creep, p) > 1) {
                        const move = creep.originMoveTo || creep.moveTo;
                        return move.call(creep, new RoomPosition(p.x, p.y, p.roomName),
                            {
                                range: 1, maxRooms: 1, ignoreCreeps: false, reusePath: 0,
                                costCallback: (name: any, matrix: any): any => avoidPortalTiles(room, name, matrix),
                            });
                    }
                    return;
                }
                if (cfg.remote.waitPortal && (cfg.remote.postReady === false || cfg.remote.portalCamp || !garrisonFresh(cfg.remote, 60000))) return;
                if (task.formation === "A1H1" && !escortManifest(garrisonPro, cfg, waveCrew, p)) return;
                const manifest = cfg.portalStage.manifest;
                delete cfg.portalStage;
                cfg.portalCrew = {
                    wave: task.wave,
                    names: waveCrew.slice().sort((a: any, b: any) => garrisonPro.spec(a).slot - garrisonPro.spec(b).slot).map((c: any) => c.name),
                    ordered: true,
                    manifest,
                };
                for (const c of waveCrew) garrisonPro.spec(c).portalReleased = true;
                return garrisonPro.startPortal(creep, task, "member");
            }
            if (task.gateColumn && crew.every((c: any) => garrisonRange(c, p) <= 3)) return;
            if (creep === front) front.moveTo(new RoomPosition(p.x, p.y, p.roomName), { range: 2, maxRooms: 1, reusePath: 5 });
            else medic.move(medic.pos.getDirectionTo(front));
            return;
        }
        let bypass: any;
        if (!(outward && !Game.rooms[next]) && !garrisonCanAdvance(next, task, arrived)) {
            if ((!arrived && !(Game.rooms[next] && originGuardLane(Game.rooms[next], task)))
                || !crew.every((c: any) => garrisonBodyReady(c, garrisonPro.spec(c).slot))) return;
            if (front._bypassTick !== Game.time) {
                front._bypassTick = Game.time;
                front._bypassExit = guardBypass(room, next, task, front);
            }
            bypass = front._bypassExit;
            if (!bypass) return;
        }
        const dir: any = Game.map.findExit(room.name, next);
        if (dir < 0) return;
        const gate = outward ? garrisonEntryTile(cfg.entryGate) : arrived ? (next === task.roomName ? cfg.entryGate : cfg.landingExits?.[room.name])
            : cfg.originExits?.[room.name];
        let exit = bypass || (gate ? new RoomPosition(gate.x, gate.y, room.name) : front.pos.findClosestByPath(dir, { ignoreCreeps: true }));
        if (originTransit) {
            if (creep === front) {
                const contact = enemies.find((e: any) => garrisonRange(e, front) <= 1);
                if (contact && (!contact.getActiveBodyparts(ATTACK) || gateTradeSafe(front, medic, contact, enemies)))
                    front.attack(contact);
            } else {
                const target = enemies.find((e: any) => garrisonRange(e, medic) <= 3);
                if (target && medic.getActiveBodyparts(RANGED_ATTACK)) medic.rangedAttack(target);
            }
            const safe = (p: any): any => !enemies.some((e: any) => garrisonRange(e, p) <= (e.getActiveBodyparts(RANGED_ATTACK) ? 6 : 4));
            if (!bypass && (!exit || !safe(exit))) {
                const options = room.find(dir).filter(safe);
                if (options.length) exit = front.pos.findClosestByPath(options, { ignoreCreeps: true, maxRooms: 1 }) || exit;
            }
        }
        if (!exit) return;
        if (front.pos.isNearTo(exit)) {
            const crossing = { from: room.name, to: next, exit: { x: exit.x, y: exit.y }, landing: garrisonEntryTile(exit) };
            for (const c of crew) garrisonPro.spec(c).roomExit = crossing;
            return garrisonTravel(creep, next, exit);
        }
        const landingTransit = transit && task.gateColumn && room.name === task.landingRoom && enemies.length;
        if (creep === front && (originTransit || landingTransit)) escortMove(front, exit, 0, enemies);
        else if (creep === front) garrisonTravel(front, next, exit);
        else medic.move(medic.pos.getDirectionTo(front));
        return undefined;
    },

    /** 战斗机行进：过门→整队→沿路线走→到门口再交给传送门；门卫列走 travelPair。 */
    travel(creep: any, task: any, arrived: any): any {
        if (!arrived) {
            const cfg = garrisonPro.config(task.roomName);
            const state = garrisonDispatchState(cfg, task.cohort);
            const fresh = garrisonFresh(cfg?.remote, GARRISON_PLAN_MAX_AGE);
            if (!cfg || cfg.active === false || state?.wave !== task.wave || (fresh && !garrisonPreparing(cfg.remote))) {
                if (creep.room.name === task.homeRoom) { creep.memory.roomName = task.homeRoom; creep.popTask().addTask(UtilsTask.taskData("recycleCreep")); }
                return;
            }
            if (!fresh) return;
        }
        if (task.gateColumn && !arrived && task.portalReleased) return garrisonPro.startPortal(creep, task, "member");
        const key = task.roomName + ":" + task.wave + ":" + creep.room.name;
        const available: any = garrisonPro.units(task.roomName).filter((c: any) => {
            const s = garrisonPro.spec(c);
            return !c.spawning && s.taskName === "crossShardGarrison" && s.wave === task.wave
                && c.lastTask()?.taskName === "crossShardGarrison" && (arrived || garrisonBodyReady(c, s.slot));
        });
        const waveCrew: any = garrisonBestSlots(available, (c: any) => garrisonPro.spec(c)).filter(Boolean);
        if (task.gateColumn && !arrived && waveCrew.length !== 4) return;
        const crew = task.gateColumn ? waveCrew.filter((c: any) => columnKey(garrisonPro.spec(c)) === columnKey(task)) : waveCrew;
        const corridor = arrived && garrisonCorridorAuthorized(creep.room.name, task);
        let corridorFrame: any;
        if (corridor) {
            const frames: any = creep.room._garrisonCorridorFrames ||= new Map<any, any>();
            if (!frames.has(task.wave)) frames.set(task.wave, garrisonKeeperCombat(creep.room, waveCrew.filter((c: any) => c.room === creep.room)));
            corridorFrame = frames.get(task.wave);
            garrisonIssueCombat(creep, corridorFrame);
        }
        if (arrived && gateColumn(task) && task.roomExit?.to === creep.room.name &&
            creep.room.name === task.roomName) delete task.roomExit;
        const s = task.roomExit;
        if (s) {
            if (creep.room.name === s.from) {
                if (!arrived || garrisonCanAdvance(s.to, task, true)) return garrisonTravel(creep, s.to, s.exit);
                if (gateColumn(task)) {
                    // 领队过界后绝不丢下第二名成员。
                    if (crew.some((c: any) => c.room.name === s.to) && !Game.rooms[s.to]?.controller?.owner)
                        return garrisonTravel(creep, s.to, s.exit);
                    delete task.roomExit;
                    return garrisonPro.travelPair(creep, task, arrived, crew, waveCrew);
                }
                return;
            }
            if (creep.room.name === s.to) {
                if (gateColumn(task) && (crew.length !== 2 || crew.some((c: any) => c.room.name !== s.to))) {
                    if (creep.pos.isBorder()) garrisonClearRail(creep);
                    return;
                }
                if (!gateColumn(task) && (crew.length !== 4 || crew.some((c: any) => c.room.name !== s.to))) return garrisonMuster(creep, task, crew.filter((c: any) => c.room.name === s.to));
                for (const c of crew) delete garrisonPro.spec(c).roomExit;
            }
        }
        if (gateColumn(task)) return garrisonPro.travelPair(creep, task, arrived, crew, waveCrew);
        if (!arrived && task.portalReleased) return garrisonPro.startPortal(creep, task, "member");
        if (crew.length !== 4 || crew.some((c: any) => c.room.name !== creep.room.name)) {
            // 强化好的单位可以在 spawn 房或落地格旁边等，但不能自己走出这间房——除非同路线
            // 前面已经有人进了下一个房间，那落后的就走这一间（见 garrisonRejoinStep）。
            if (arrived || garrisonBodyReady(creep, task.slot)) {
                if (garrisonRejoinStep(creep, task, crew, arrived)) return;
                return garrisonMuster(creep, task, crew.filter((c: any) => c.room.name === creep.room.name));
            }
            return garrisonPro.startPortal(creep, task, "member");
        }
        const room = creep.room; const seen = garrisonHostiles(room);
        const route = arrived ? task.landingRoute : task.originRoute;
        const index = route?.indexOf(room.name) ?? -1;
        const next = route?.[index + 1];
        const pivot = garrisonPivot(crew);
        if (!pivot) {
            const hasSquare = garrisonMuster(creep, task, crew);
            if (!hasSquare && corridor && index >= 0) return garrisonCorridorColumn(creep, task, crew, next,
                next === task.roomName ? garrisonPro.config(task.roomName)?.entryGate : undefined);
            return;
        }
        if (!corridor && seen.some(garrisonArmed)) return;
        if (index < 0) return;
        const focus = corridorFrame && [...corridorFrame.shots.values()].find((e: any) => e && garrisonArmed(e));
        if (focus) {
            const direction = garrisonManeuver(room, crew, [pivot], seen, focus, corridorFrame.projected, 50, garrisonOwnedCover(room));
            return garrisonMoveSquare(crew, direction, key + ":engage");
        }
        if (!next) {
            if (arrived) return;
            const p = task.portalPath[0];
            if (crew.every((c: any) => garrisonRange(c, p) <= 4)) {
                const cfg = garrisonPro.config(task.roomName);
                const state = garrisonDispatchState(cfg, task.cohort);
                if (!garrisonFresh(cfg?.remote, GARRISON_PLAN_MAX_AGE) || !cfg.remote.open) return;
                if (fortressGarrison(cfg) && state?.portalCrew?.wave !== state?.wave)
                    state.portalCrew = { wave: state.wave, names: crew.map((c: any) => c.name) };
                for (const c of crew) garrisonPro.spec(c).portalReleased = true;
                return garrisonPro.startPortal(creep, task, "member");
            }
            return garrisonNavigateSquare(crew, pivot, [{ pos: new RoomPosition(p.x, p.y, p.roomName), range: 3 }], key);
        }
        if (!garrisonCanAdvance(next, task, arrived)) return;
        const routeConfig = garrisonPro.config(task.roomName);
        const pin = arrived && next === task.roomName ? garrisonPro.config(task.roomName)?.entryGate
            : !arrived ? routeConfig?.squareExits?.[room.name] : undefined;
        const chosen = garrisonExitPlan(room, next, pivot, crew, pin) || [];
            const near = chosen.find((x: any) => x.pos.isEqualTo(pivot));
        if (near) {
            const landing = { x: near.exit.x, y: near.exit.y };
            if (near.dir === LEFT) landing.x = 49; else if (near.dir === RIGHT) landing.x = 0;
            else if (near.dir === TOP) landing.y = 49; else landing.y = 0;
            const crossing = { from: room.name, to: next, exit: near.exit, landing };
            for (const c of crew) garrisonPro.spec(c).roomExit = crossing;
            return garrisonTravel(creep, next, near.exit);
        }
        return garrisonNavigateSquare(crew, pivot, chosen, key);
    },

    /**
     * 本 tick 的战斗帧，按房缓存：方阵点位（内圈/入口/回退/射击/入场集结）、
     * 集中治疗、按「可击杀/净伤害」分档的集火与每只输出爬的射击目标、
     * 罩下重组（reform）、塔补刀（towerAid）、卡住（stalled）与转移/进场（transfer）。
     */
    combatFrame(room: any): any {
        if (room._garrisonCombatFrame) return room._garrisonCombatFrame;
        const cfg = garrisonPro.config(room.name);
        if (!cfg || cfg.active === false || cfg.targetShard !== Game.shard.name) return;
        const keeper = garrisonKeeperConfig(cfg); const intercept = garrisonPro.keeperIntercept(room, keeper);
        const all: any = garrisonPro.units(room.name).filter((c: any) => !c.spawning && c.room.name === room.name
            && garrisonPro.spec(c).taskName === "crossShardGarrison" && (intercept || !garrisonKeeperWave(keeper, garrisonPro.spec(c).wave, garrisonPro.spec(c).cohort)));
        if (!all.length) return;
        const waves: any = new Map<any, any>();
        for (const c of all) {
            const w = garrisonPro.spec(c).wave;
            if (!waves.has(w)) waves.set(w, []);
            waves.get(w).push(c);
        }
        const ready: any = [...waves.entries()].map(([wave, cs]: any) => {
            const slots = garrisonBestSlots(cs, (c: any) => garrisonPro.spec(c)); const crew = slots.filter(Boolean);
            return { wave, slots, count: crew.length, formed: !!garrisonPivot(crew) };
        });
        ready.sort((a: any, b: any) => b.count - a.count || Number(b.formed) - Number(a.formed) || (b.wave || 0) - (a.wave || 0));
        const slots: any = ready[0].slots;
        const crew: any = slots.filter(Boolean);
        const fortified = !!guardZone(room);
        const innerPosts: any = garrisonPositions(room, cfg, slots.length);
        const entryPosts: any = !fortressGarrison(cfg) && cfg.entryAnchor
            ? garrisonPositions(room, { anchor: cfg.entryAnchor, entry: garrisonEntryTile(cfg.entryGate), towerRange: 19 }, slots.length) : [];
        const fallbackPosts: any = cfg.entryFallback
            ? garrisonPositions(room, { anchor: cfg.entryFallback, towerRange: 16 }, slots.length) : innerPosts;
        const armed: any = room.controller?.safeMode ? [] : garrisonHostiles(room);
        const cover = fortified || armed.length ? garrisonOwnedCover(room) : null;
        const incoming: any = new Map<any, any>(crew.map((c: any): [string, any] => [c.name, garrisonIncomingOn(c, c.pos, armed, cover)]));
        // 伤害预测区分实际攻击零件；选目标不区分：拆墙的、奶妈、侦察都是合法目标。
        const weapons: any = new Map<any, any>(crew.map((c: any): [any, any] => [c, garrisonWeapon(c)]));
        const inRange: any = new Map<any, any>(armed.map((enemy: any): [any, any] => [enemy, crew.filter((c: any) => garrisonFirepower(weapons.get(c), garrisonRange(c, enemy)) > 0)]));
        const canShoot = new Set<any>([...inRange.values()].flat().map((c: any) => c.name));
        const { projected, heal } = garrisonPlanHealing(crew, incoming, canShoot);
        const shotChoices: any[] = [];
        let focus: any; let focusNet = 0; let bestTier = -1; let best = -Infinity;
        for (const e of armed) {
            // 防御移动仍被围栏限制，但已在进场途中挨打的队友可以原地开火不前进。
            const shots = (c: any): any => {
                const h = heal.get(c.name); const [ranged, melee] = weapons.get(c);
                return garrisonFirepower([h?.direct === false ? 0 : ranged, h ? 0 : melee], garrisonRange(c, e));
            };
            const shooters: any = inRange.get(e).filter((c: any) => shots(c) > 0);
            if (!shooters.length) continue;
            const damage = shooters.reduce((n: any, c: any) => n + shots(c), 0)
                + (room.tower || []).filter((t: any) => !t._used && (t.store[RESOURCE_ENERGY] || 0) >= 10)
                    .reduce((n: any, t: any) => n + (t.getDamageTo?.(e) || 0), 0);
            const repair = armed.reduce((n: any, h: any) => {
                const d = garrisonRange(h, e);
                return n + (d <= 3 ? garrisonPower(h, HEAL, d <= 1 ? "heal" : "rangedHeal", d <= 1 ? 12 : 4) : 0);
            }, 0);
            const net = garrisonDamageAfterTough(e, damage) - repair;
            const tier = net >= e.hits ? 2 : net > 0 ? 1 : 0;
            const value = net + garrisonPower(e, HEAL, "heal", 12) * 0.3 - e.hits * 0.08;
            shotChoices.push({ target: e, shooters, tier, value, net });
            if (tier > bestTier || tier === bestTier && (value > best
                || value === best && String(e.id || e.name) < String(focus?.id || focus?.name))) {
                bestTier = tier; best = value; focus = e; focusNet = net;
            }
        }
        const shots: any = new Map<any, any>();
        // 同一档内按净伤害排：回血超过齐射的奶妈不能压过小队真能打死的拆墙手。
        shotChoices.sort((a: any, b: any) => b.tier - a.tier || b.net - a.net || a.target.hits - b.target.hits
            || String(a.target.id || a.target.name).localeCompare(String(b.target.id || b.target.name)));
        // 能够到小队集火目标的人全部打它；射界不同的成员改打自己能打到的最佳敌人，而不是白丢一回合。
        for (const { target, shooters } of shotChoices)
            for (const c of shooters) if (!shots.has(c.name)) shots.set(c.name, target);
        const pivot = garrisonPivot(crew); const formed = !!pivot;
        if (formed) delete garrisonReformRetreat[room.name];
        const underFire = fortified && crew.some((c: any) => incoming.get(c.name) > 0);
        const intruders: any = fortified ? armed.filter((e: any) => guardInterior(room, e.pos)) : [];
        // 受掩护重组只针对来袭火力：否则两块分开的自家 rampart 会把小队钉在够不着已占领基地入侵者的位置。
        const reform: any = cover && !formed && (!intruders.length || underFire)
            ? garrisonProtectedReform(room, slots, armed, cover, innerPosts, ready[0].wave, underFire) : undefined;
        const danger = armed.length && crew.some((c: any) => c.hits < c.hitsMax * 0.7 || (projected.get(c.name) || 0) > c.hits * 0.22);
        if (danger && entryPosts.every(Boolean) && entryPosts.length === 4) garrisonFallBackUntil[room.name] = Game.time + 35;
        const fallBack = (garrisonFallBackUntil[room.name] || 0) > Game.time;
        const hasEntry = entryPosts.length === 4 && entryPosts.every(Boolean)
            && (room.tower || []).some((t: any) => (t.store?.[RESOURCE_ENERGY] || 0) >= 10);
        const outside = fortified && crew.every((c: any) => !guardInterior(room, c.pos));
        const entryRally = !!cover && armed.length > 0 && outside && !formed;
        const firingPosts: any = fortified && cover && armed.length && crew.length === 4 && !entryRally && !reform
            ? garrisonFiringPosts(room, crew, intruders.length ? intruders : armed, cover, !!intruders.length, armed) : [];
        const posts: any = entryRally ? garrisonEntryMuster(room, slots, crew, armed) : firingPosts.length ? firingPosts
            : hasEntry ? (fallBack && fallbackPosts.every(Boolean) && fallbackPosts.length === 4 ? fallbackPosts : entryPosts) : innerPosts;
        // 进/退距离超过一次战术机动时，把整方阵交给预置点位；四人绝不散开去追。和平时期
        // 一律允许走过去：garrisonManeuver 只在点位 6 格内选格，没有 entryAnchor 的方阵
        // 过界后离点位 18 格就再也走不到（2026-11-29 实测 W31N51 (46,17) vs (41,35)）。
        const contact = !!focus || crew.some((c: any) => incoming.get(c.name) > 0);
        const ingress = formed && fortified && !danger && crew.some((c: any) => !guardInterior(room, c.pos));
        const transfer = formed && posts[0] && garrisonRange(pivot, posts[0]) > (firingPosts.length ? 1 : 2)
            && (firingPosts.length || fallBack || !armed.length || hasEntry
                || !contact && crew.some((c: any) => !guardInterior(room, c.pos)));
        const outsideContact = outside && contact && !firingPosts.length;
        const direction = formed && !transfer && !ingress && garrisonManeuver(room, crew, outsideContact ? [pivot] : posts, armed,
            focus, projected, outsideContact ? 50 : hasEntry ? 19 : 8, cover);
        let patient: any; let deficit = 0;
        for (const c of crew) {
            const loss = projected.get(c.name); const damage = incoming.get(c.name);
            if (damage <= 0 || loss <= c.hitsMax - c.hits) continue; // 已分配的治疗足以覆盖来袭齐射
            const shortfall = loss - c.hitsMax * 0.55;
            if (shortfall > deficit) { patient = c; deficit = shortfall; }
        }
        return room._garrisonCombatFrame = {
            slots, posts, focus, focusNet, heal, shots, formed, direction, armed, entryRally, reform,
            towerAid: patient ? { patient, deficit } : {}, wave: ready[0].wave, pivot,
            // 没东西可打又无处可走：朝敌人压过去，而不是站在基地前发呆。
            stalled: formed && garrisonIdleShooter(crew, shots) && !transfer && !reform && !direction,
            transfer: transfer || ingress ? { pivot, post: posts[0], ingress } : null,
        };
    },

    /** 塔要集火的那只（本 tick 战斗帧的目标）。 */
    towerFocus(room: any): any { return garrisonPro.combatFrame(room)?.focus; },

    /** 塔补刀：仍有武装敌情时返回需要额外伤害的伤员与缺口。 */
    towerAssist(room: any): any {
        const frame = garrisonPro.combatFrame(room);
        return frame?.armed.length ? frame.towerAid : undefined;
    },

    /** 塔打的这只还能不能打死（净伤害为正）。 */
    towerFocusIsBreakable(room: any, target: any): any {
        const f = garrisonPro.combatFrame(room);
        return !!f && f.focus === target && f.focusNet > 0;
    },

    /** 塔是否需要紧急补能量（有武装敌情且没开 Safe Mode）。 */
    towerSupplyUrgent(room: any): any {
        const cfg = garrisonPro.config(room.name);
        return !!(cfg && cfg.active !== false && cfg.targetShard === Game.shard.name && !room.controller?.safeMode
            && garrisonHostiles(room).some(garrisonArmed));
    },

    /** 战斗机主循环：过门/行进/整队/门卫列/守门人/战斗帧意图下发，入口格让位与排队修正。 */
    defend(creep: any, task: any): any {
        if (Game.shard.name === task.originShard && task.portalPath) return garrisonPro.travel(creep, task, false);
        if (task.targetShard && Game.shard.name !== task.targetShard) return;
        const order = gateColumn(task) && garrisonPro.config(task.roomName);
        if (order && task.escort && escortStep(garrisonPro, order, task)) return;
        // A pre-upgrade patrol may already be across the exit when code reloads.
        if (order?.guardPatrol?.wave === task.wave && guardPostRoom(order) === task.roomName) {
            if (creep.room.name === order.guardPatrol.room) {
                if (creep.getActiveBodyparts(HEAL)) creep.heal(creep);
                return garrisonTravel(creep, task.roomName, order.guardPatrol.gate);
            }
            if (order.guardPatrol.names.every((n: any) => !Game.creeps[n] || Game.creeps[n].room.name === task.roomName))
                delete order.guardPatrol;
        }
        const patrol = order && Game.flags?.[guardFlagName(order)];
        if (patrol?.memory?.nodePatrol?.length && guardPostRoom(order) !== task.roomName
            && patrolStep(garrisonPro, creep, task, order, patrol)) return;
        const postRoom = order ? guardPostRoom(order) : task.roomName;
        if (creep.room.name !== postRoom) {
            if (creep.hits < creep.hitsMax) creep.heal(creep);
            if (task.landingRoute) return garrisonPro.travel(creep, task, true);
            // 老配置没有新路线也保持兼容，但意外的新落点不追。
            if (!task.landingRoute) creep.moveTo(new RoomPosition(25, 25, task.roomName));
            return;
        }
        // Clear the rail independently of flag presence, combat and
        // execution order. The last arriving medic may be the only unit
        // on an exit, with its partner already two tiles inside.
        if (task.gateColumn && task.formation === "A2H2" && creep.pos.isBorder?.()
            && creep.pos.nearPos && (creep.room.controller?.my || postRoom !== task.roomName)) {
            if (creep.getActiveBodyparts(HEAL)) creep.heal(creep);
            const pair: any = garrisonPro.pairRoster(creep.room, task.roomName).get(columnKey(task));
            return garrisonClearRail(creep, pair?.[1 - task.slot % 2]);
        }
        // 已落地的成员站在入口格上会挡住本波其余成员：还有人没进来时先把门让开。
        if (!(creep.pos.x > 0 && creep.pos.y > 0 && creep.pos.x < 49 && creep.pos.y < 49)
            && garrisonPro.units(task.roomName).some((c: any) => !c.spawning && c.room.name !== creep.room.name
                && garrisonPro.spec(c).wave === task.wave)) {
            // 四只按 slot 扇形散开：共用一格会让第二只落地时又把门堵上。
            const [dx, dy] = GARRISON_OFFSETS[task.slot] || [0, 0];
            if (task.formation === "A1H1" && creep.pos.nearPos) {
                if (creep.getActiveBodyparts(HEAL)) creep.heal(creep);
                return garrisonClearRail(creep);
            }
            const x = (creep.pos.x === 49 ? 47 : creep.pos.x === 0 ? 2 : creep.pos.x) + dx;
            const y = (creep.pos.y === 49 ? 47 : creep.pos.y === 0 ? 2 : creep.pos.y) + dy;
            return creep.moveTo(new RoomPosition(x, y, postRoom), { range: 0, maxRooms: 1, reusePath: 3 });
        }
        if (gateColumn(task)) {
            const room = creep.room; const pair: any = garrisonPro.pairRoster(room, task.roomName).get(columnKey(task));
            if (postRoom !== task.roomName && !validGuardPost(room, order)) return;
            if (task.roomExit?.to === room.name) delete task.roomExit;
            if (pair && !pair.acted) {
                const cfg = garrisonPro.config(task.roomName);
                if (!cfg || cfg.active === false) return;
                const groups: any = garrisonPro.pairRoster(room, task.roomName);
                const visible: any = room.controller?.safeMode ? [] : garrisonHostiles(room).filter((c: any) =>
                    !c.spawning && !c.pos.coverRampart?.()
                    && (garrisonArmed(c) || c.getActiveBodyparts(HEAL) > 0 || c.getActiveBodyparts(WORK) > 0));
                if (task.formation === "A2H2" && runGateColumnSquad(room, cfg, groups, visible, postRoom !== task.roomName)) return;
                pair.acted = true;
                if (portalPost(cfg) && !guardRoom(room, cfg)) {
                    for (const c of pair) if (c) garrisonSoloCombat(c, room);
                    return;
                }
                const seats = pairPosts(room, cfg, groups).get(columnKey(task));
                runGatePair(room, pair, cfg, seats);
            }
            return;
        }
        const keeper = garrisonKeeperConfig(garrisonPro.config(task.roomName));
        if (garrisonKeeperWave(keeper, task.wave, task.cohort) && !garrisonPro.keeperIntercept(creep.room, keeper)
            && garrisonPro.keeperFrame(creep.room)?.byWave.has(task.wave))
            return garrisonPro.defendKeeper(creep, task, creep.room);
        const f = garrisonPro.combatFrame(creep.room);
        if (!f) { garrisonSoloCombat(creep, creep.room); return; }
        const i = task.slot; const other = f.slots[i]; const post = f.posts[i];
        if (other !== creep) {
            // 不是当前方阵的波次也要打：站在敌人旁边发呆的守军正是要防的失效场景。
            garrisonSoloCombat(creep, creep.room);
            if ((task.wave || 0) > (f.wave || 0)) {
                // 新一波刚到时旧方阵还占着位：先在锚点集合，再整体接位。
                const batch = garrisonPro.units(task.roomName).filter((c: any) => c.room.name === creep.room.name
                    && garrisonPro.spec(c).wave === task.wave);
                return garrisonMuster(creep, task, batch, garrisonPro.config(task.roomName)?.anchor || GARRISON_DEFAULT_ANCHOR);
            }
            if (!f.armed.length && other && f.slots.every(Boolean)) {
                creep.popTask().addTask(UtilsTask.taskData("recycleCreep"));
            } else if (creep.hits < creep.hitsMax) creep.heal(creep);
            return;
        }
        garrisonIssueCombat(creep, f);
        if (garrisonKiteStep(creep, f.armed)) return;
        if (f.transfer) garrisonNavigateSquare(f.slots, f.transfer.pivot,
            f.transfer.post ? [{ pos: f.transfer.post, range: 0 }] : [], task.roomName + ":post-transfer",
            f.transfer.ingress ? garrisonIngressGoals : undefined, false, garrisonContactGoals);
        else if (f.stalled) garrisonNavigateSquare(f.slots, f.pivot, [], task.roomName + ":contact",
            undefined, false, garrisonContactGoals);
        else if (f.formed) garrisonMoveSquare(f.slots, f.direction, task.roomName + ":combat");
        else if (f.reform) {
            const step = f.reform.steps.get(creep.name);
            if (step && !creep.fatigue) creep.move(creep.pos.getDirectionTo(step.x, step.y));
        } else if (post && garrisonRange(creep, post) > 0) {
            // 这里单只移动只是为了把破掉的方阵重新拼起来；战斗推进/后撤统一由 WarTeamCore 下发。
            garrisonStepToPost(creep, post, f.entryRally);
        }
        if (!f.shots.size && f.armed.length && creep.room._garrisonSquareTick !== Game.time)
            garrisonFileToContact(creep, f.slots.filter(Boolean), f.armed);
        return undefined;
    },

    /** 驻防跑批：每 10 tick 一次，按片体检或孵化，并清过期缓存；非门卫配置另有 defense cohort。 */
    exec(): any {
        if (Game.time % GARRISON_EXEC_INTERVAL !== 0) {
            // Retry before background jobs can take a newly idle spawn.
            // Keep scouting, audits and idle garrisons on the normal cadence.
            for (const cfg of Object.values(Memory[GARRISON_MEMORY_KEY] || {}) as any[]) {
                // An observer's view may last only one tick between audits.
                if (cfg?.active && cfg.targetShard === Game.shard.name && cfg.audit?.waitPortal) {
                    if (Game.rooms[cfg.landingRoom || cfg.landingRoute?.[0]]) garrisonPro.audit(cfg);
                    continue;
                }
                if (!cfg?.active || cfg.originShard !== Game.shard.name || !gatePair(cfg)
                    || cfg.formation !== "A1H1" || cfg.dispatchError !== "waiting spawn capacity") continue;
                const room: any = Game.rooms[cfg.spawnRoom];
                if (room?.spawn?.some((s: any) => !s.spawning && !room.spawnedMap?.[s.id] && s.isActive()))
                    garrisonPro.ensure(cfg);
            }
            return undefined;
        }
        if (Game.time % 200 === 0) for (const cache of [garrisonTravelPaths, garrisonMusterCache, garrisonPostCache])
            for (const [k, v] of Object.entries(cache) as any[]) if (Game.time - v.tick > 600) delete cache[k];
        for (const cfg of Object.values(Memory[GARRISON_MEMORY_KEY] || {}) as any[]) {
            if (!cfg || !cfg.roomName) continue;
            if (cfg.active === false) {
                const lead = garrisonSafeLead(cfg);
                if ((!fortressGarrison(cfg) && !lead) || Game.shard.name !== cfg.targetShard || !Number.isInteger(cfg.armAfterSafeMode)
                    || Game.time < cfg.armAfterSafeMode - lead) continue;
                const room: any = Game.rooms[cfg.roomName];
                if (!room?.controller?.my || (room.controller.safeMode || 0) > lead) continue;
                cfg.active = true;
                cfg.armedFor = cfg.armAfterSafeMode;
                delete cfg.armAfterSafeMode;
                delete cfg.audit;
            }
            if (Game.shard.name === cfg.targetShard) garrisonPro.audit(cfg);
            if (Game.shard.name === cfg.originShard) {
                garrisonPro.ensure(cfg);
                if (!gatePair(cfg) && cfg.guard?.enabled === true) garrisonPro.ensure(cfg, "defense");
            }
        }
        return undefined;
    },
};

/** 登记驻防任务：把房名与 slot 写进 creep memory，方便外部统计。 */
(Creep.prototype as any).registerCrossShardGarrison = function (this: any): void {
    const t = (this.memory.tasks || [])[0];
    if (t?.taskName === "crossShardGarrison" || t?.taskName === "crossShardGarrisonScout") {
        this.memory.garrisonRoom = t.garrisonRoom || t.roomName;
        this.memory.garrisonSlot = t.slot;
    }
};
/** 驻防战斗任务入口（Creep.prototype.crossShardGarrison）。 */
(Creep.prototype as any).crossShardGarrison = function (this: any): void { garrisonPro.defend(this, this.lastTask()); };
/** 驻防侦察任务入口（Creep.prototype.crossShardGarrisonScout）。 */
(Creep.prototype as any).crossShardGarrisonScout = function (this: any): void { garrisonPro.scout(this, this.lastTask()); };

// 跨片的 missionFunc 入口：态势/落地通报都落到同一个接收器上；retirePortalGuard 处理最终波退役。
global.missionFunc = global.missionFunc || {};
global.missionFunc.retirePortalGuard = (d: any): any => garrisonPro.retire(d);
global.missionFunc.crossShardEscortReady = (d: any): any => garrisonPro.receiveEscort(d);
global.missionFunc.crossShardGarrisonPlan = (d: any): any => garrisonPro.receivePlan(d);
global.missionFunc.crossShardGarrisonLanding = (d: any): any => garrisonPro.receivePlan(d, true);
global.CrossShardGarrison = garrisonPro;

export { pro as teamRaL1, garrisonPro as crossShardGarrison };
