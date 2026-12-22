/**
 * 完全以旗标管理的小队战斗核心（原 modules/war_teamCore.js）。
 *
 * 三块职责：
 *  · SpawnTeam：消费 `spawnTeam_*` 旗的 memory.spawnList 逐只孵化，2000 tick 过期即删旗
 *  · ManageTeam：伤害/目标计算，以及 2 人纵列、4 人方阵两种队形调度
 *  · action：PathFinder + WarCache 代价矩阵的整队寻路、换角、集火与奶量估算
 *
 * 状态几乎都挂在旗标上：`flag._creeps` 每 tick 由 registerFlag1t 重建，
 * `flag._directCreeps / _direction / _targetPos` 等是本 tick 缓存；
 * 战斗爬用 `_usingAttack / _usingHeal / _usingRangeAttack` 标记该 tick 已用过的动作。
 */

/** 方阵四角的方向标记（↖ 左上、↗ 右上、↘ 右下、↙ 左下）。 */
const POS_MARK = ['↖', '↗', '↘', '↙'];
/** 方向标记 → POS_MARK 下标，用于 +2（对面）/ +3（邻座）轮转。 */
const POS_MARK_INDEX: any = { '↖': 0, '↗': 1, '↘': 2, '↙': 3 };
/** 方向标记 → 相对方阵左上角的坐标 [dx, dy]。 */
const POS_MARK_MAP: any = { '↖': [0, 0], '↗': [1, 0], '↙': [0, 1], '↘': [1, 1] };
/** 目标相对左上角的象限 → 该象限的两个角（先 A 后 B）。 */
const MASK_POS_MAP: any = [['↖', '↗'], ['↙', '↘']];
/** spawnTeam 旗孵化请求的最长存活 tick（超时删旗，避免一个战斗旗变成每 tick 的固定开销）。 */
const SPAWN_TEAM_TTL = 2000;
/** 小队寻路缓存：旗名 → PathFinder 路径，失效旗由 clearPathCache 每 tick 清理一次。 */
const teamPathCache: any = {};

/** 空任务：仅作为 registerFlag1t 的落点，孵化完成后立刻登记到旗上。 */
(Creep.prototype as any).doNothing = function (this: any): void {
    // 空任务占位：只作为任务栈落点，不产生动作。
};

/** 把爬登记到任务旗上：flag._creeps 是本 tick 列表，flag.memory.creeps 是持久 id 列表。 */
(Creep.prototype as any).registerFlag1t = function (this: any): void {
    if (this.spawning) return;
    const flag: any = this.headTaskFlag();
    if (flag) {
        // Lab timeout must not admit a partially boosted 1W3H. Cancel its pending
        // departure and recycle the incomplete wave; the template may retry later.
        if (flag.memory.requireFullT3 && !flag.memory.fullT3Ready) {
            // execRegFun visits every task in the stack, including the future
            // combat registration while Lab boosting is still the active task.
            if (this.lastTask()?.taskName === 'boostCreepBodyPart') return;
            const complete = this.body?.length === 50 && this.body.every((p: any) => p.boost?.startsWith('X'));
            if (flag.memory.boostFailedAt || !complete) {
                if (!flag.memory.boostFailedAt && this.memory.boostDoneTime === Game.time) return;
                flag.memory.boostFailedAt ||= Game.time;
                this.popTask().addTask(UtilsTask.taskData('recycleCreep'));
                return;
            }
        }
        if (!flag._creeps) flag._creeps = [];
        if (!flag._creeps.includes(this)) flag._creeps.push(this);

        if (!flag.memory.creeps) flag.memory.creeps = [];
        if (!flag.memory.creeps.contains(this.id)) flag.memory.creeps.push(this.id);
    }
};

/** 战局缓存容器（挂在 global.warMap，字段名沿用旧版；当前模块只写不读）。 */
const warMap: any = {
    roomCost: {},          // 缓存地形
    roomStructures: {},    // 缓存建筑
    roomCreeps: {},        // 敌对爬
    roomTowers: {},        // 塔伤
    roomDamegeMap: {},     // 伤害图（拼写沿用原字段名）
};
global.warMap = warMap;

/** 队形/寻路/攻击的动作库：同时供 ManageTeam 与外部（global.WarTeamCore.action）调用。 */
const action: any = {
    /** 打开后每 tick 画寻路与方阵连线（HelperVisual），线上排查用。 */
    debugShow: false,

    /** 按爬的即时伤害从高到低排序；伤害相同时按 id 字典序，保证排序稳定。 */
    sortTeamByDamage: (creeps: any[]): any[] => creeps.map((e: any) => [e, e.possibleDamage(true, 1, false, true)])
        .sort((a: any[], b: any[]) => a[1] === b[1] ? a[0].id.localeCompare(b[0].id) : b[1] - a[1])
        .map((a: any[]) => a[0]),

    /** 记录方阵四角各站着谁：flag._directCreeps[方向标记] = creep。 */
    checkTeam4Pos(flag: any): void {
        const originPos = action.getOriginPos(flag);
        flag._directCreeps = {};
        flag._creeps.forEach((e: any) => {
            const pos = e.pos.crossRoomSubPos(originPos);
            // 跨房门/非标准队形时差值会出现 -1/2，而 MASK_POS_MAP 只有 0/1 下标；
            // 越界爬本 tick 不参与队形标记（否则查表得到 undefined 会抛 TypeError 导致全队停摆）。
            const mark = MASK_POS_MAP[pos.x] && MASK_POS_MAP[pos.x][pos.y];
            if (mark) flag._directCreeps[mark] = e;
        });
    },

    /** 附近 5 格内出现敌人就取消寻路休眠（lastCalPath 归零）。 */
    checkNotSleep(flag: any): void {
        if (flag._creeps.find((e: any) => e.pos.findInRange(FIND_HOSTILE_CREEPS, 5).length > 0))
            flag.memory.lastCalPath = 0;
    },

    /** 按伤害高低交换方阵四个角的位置；返回是否真的发出过移动指令。 */
    switchTeam4Pos(flag: any): boolean {
        const originPos = action.getOriginPos(flag);
        const targetPos = flag._targetPos;
        if (flag._creeps.map((e: any) => e.pos.roomName).toSet().size > 1) return false; // 不都在一个房间
        if (!targetPos || Game.time % 2 === 0) return false;

        if (action.debugShow && targetPos.roomName === originPos.roomName) {
            HelperVisual.showLine(
                { x: originPos.x + 0.5, y: originPos.y + 0.5, roomName: originPos.roomName },
                { x: targetPos.x, y: targetPos.y, roomName: targetPos.roomName },
                "yellow");
        }

        const diff = targetPos.crossRoomSubPos(originPos);
        diff.x -= 0.5; diff.y -= 0.5;

        if (Math.min(Math.abs(diff.x), Math.abs(diff.y)) > 5) return false;

        const directA = MASK_POS_MAP[diff.x > 0 ? 1 : 0][diff.y > 0 ? 1 : 0]; // 第一个输出位置
        let directB: any; // 第二个输出位置
        const directD = POS_MARK[(POS_MARK_INDEX[directA] + 2) % 4]; // 第四个输出位置，A 的反方向

        const rotate45 = { x: -diff.x + diff.y, y: diff.x + diff.y }; // 目标方向先旋转 45 度
        if (rotate45.x === 0 || rotate45.y === 0) { // 正好在对角线上
            directB = POS_MARK[(POS_MARK_INDEX[directA] + 3) % 4]; // 直接找邻座
        } else {
            directB = MASK_POS_MAP[rotate45.y > 0 ? 1 : 0][rotate45.x > 0 ? 1 : 0]; // 旋转后的象限就是第二个位置
            if (directA === directB) directB = POS_MARK[(POS_MARK_INDEX[directA] + 3) % 4]; // 和第一个重了就换方向
        }
        const directC = POS_MARK[(POS_MARK_INDEX[directB] + 2) % 4]; // 第三个输出位置，B 的反方向

        // 位置已确定，开始按伤害交换站位
        // A dismantler cannot damage a creep. Give the contact tile to
        // the melee attacker when clearing the remaining guards.
        const fightingCreep = flag._targets?.some((t: any) => t.body && t.pos.isEqualTo(targetPos));
        const damageMap = flag._creeps.map((c: any) => [c.id, c.possibleDamage(!fightingCreep, 1, false, true)]).toMap();
        const switchPos = function (dir: any, others: any[]): void {
            const currentCreep = flag._directCreeps[dir]; // 这个角可能没人
            const currentDamage = flag._directCreeps[dir] ? damageMap[flag._directCreeps[dir].id] : 0;
            let damage = 0;
            let damageCreep: any = 0;
            let direct: any;
            others.map((e: any) => [e, flag._directCreeps[e]]).forEach((e: any) => { // 找比他伤害更高的爬
                if (e[1]) {
                    const d = damageMap[e[1].id];
                    if (damage < d) {
                        damage = d;
                        damageCreep = e[1];
                        direct = e[0];
                    }
                }
            });
            if (direct && currentDamage < damage) { // 交换位置
                flag._directCreeps[direct] = currentCreep;
                flag._directCreeps[dir] = damageCreep;
            }
        };
        switchPos(directA, [directB, directC, directD]);
        switchPos(directB, [directC, directD]);
        switchPos(directC, [directD]);
        flag._creeps.forEach((e: any) => e.memory.dontPullMe = false);
        let switched = false; // 是否交换过（= 发出过移动指令）
        for (const k in flag._directCreeps) {
            const creep = flag._directCreeps[k];
            if (creep) {
                const vec = POS_MARK_MAP[k];
                if (!vec) continue;
                if (originPos.x + vec[0] < 0 || originPos.x + vec[0] > 49 || originPos.y + vec[1] < 0 || originPos.y + vec[1] > 49) continue;
                const pos = new RoomPosition(originPos.x + vec[0], originPos.y + vec[1], creep.pos.roomName);
                if (pos.x !== creep.pos.x || pos.y !== creep.pos.y) {
                    creep.moveTo(pos);
                    switched = true;
                }
            }
        }
        flag._creeps.forEach((e: any) => e.memory.dontPullMe = true);
        return switched;
    },

    /** 取方阵左上角坐标；3 人时特判，退化为「右上角再往左一格」。 */
    getOriginPos(flag: any): any {
        if (flag._creeps.length < 3) return flag._creeps.head().pos;
        if (flag._originPos) return flag._originPos;

        const creeps = flag._creeps;
        const pos = (() => {
            let top: any; // 右上角（找不到左上角时的备选）
            for (let i = 0; i < creeps.length; i++) {
                for (let j = 0; j < creeps.length; j++) {
                    if (i === j) continue;
                    const vector = creeps[j].pos.crossRoomSubPos(creeps[i]);
                    if (vector.x >= 1 && vector.y >= 1) return creeps[i].pos; // 就是左上角
                    if (vector.x >= 1 && vector.y === 0) top = creeps[i].pos; // 记录右上角
                }
            }
            if (creeps.length === 3 && top) { // 只有 3 个的时候特判
                let cnt = 0;
                creeps.forEach((e: any) => {
                    const vec = e.pos.crossRoomSubPos(top);
                    if (vec.x >= 1 && vec.y === 0) cnt += 1;
                    if (vec.y >= 1 && vec.x === 0) cnt += 1;
                });
                if (cnt === 2) return top;
            }
            if (top) return top.getDirectPos(LEFT); // 右上角的左边
            return undefined;
        })();
        flag._originPos = pos;
        return pos;
    },

    /** 累加本 tick 需要拉开距离的对象（{pos, range}）。 */
    addAvoidObj(flag: any, objs: any[]): void {
        if (!flag._avoidObj) flag._avoidObj = objs;
        else flag._avoidObj = flag._avoidObj.concat(objs);
    },

    /** 收集范围内有威胁的敌人，按远近给出回避半径（远程爬多 3 格、近战 1 格）。 */
    avoidInRange(flag: any, range: number): any[] {
        const creeps = flag._creeps;
        let rooms = creeps.map((e: any) => e.room);
        if (flag.room) rooms.push(flag.room);
        rooms = _.uniq(rooms);
        const hostiles = rooms.map((e: any) => e.find(FIND_HOSTILE_CREEPS)).flat().filter((e: any): boolean | undefined => {
            if (!e.getActiveBodyparts(RANGED_ATTACK) && !e.getActiveBodyparts(ATTACK)) return;
            return !creeps.find((c: any) => c.pos.crossRoomGetRangeTo(e) > range + 5);
        });
        return hostiles.map((e: any) => {
            return { pos: e.pos, range: range + (e.getActiveBodyparts(RANGED_ATTACK) ? 3 : 1) };
        });
    },

    /** 目标贴到方阵对角时，往「让目标落到角外」的方向挪一格；挪不了返回 undefined。 */
    getSmallMove(flag: any): any {
        const startPos = action.getOriginPos(flag); // 以方阵左上角为起点
        const checkTeamMoveAble = (direction: any): boolean => {
            const pos = startPos.getDirectPos(direction);
            const nextTeamPos = _.values(POS_MARK_MAP).map((e: any) => new RoomPosition(pos.x + e[0], pos.y + e[1], pos.roomName));
            const nextCheckPos = nextTeamPos.filter((e: any) => !flag._creeps.find((c: any) => c.pos.isEqualTo(e)));
            return nextCheckPos.every((e: any) => e.walkable(true));
        };
        if (flag._attackingTarget) {
            const targetPos = flag._attackingTarget.pos;
            const diffX = targetPos.x - startPos.x;
            const diffY = targetPos.y - startPos.y;
            if (diffX === -1 && diffY === -1) { // 左上角
                if (checkTeamMoveAble(LEFT)) return LEFT;
                if (checkTeamMoveAble(TOP)) return TOP;
            } else if (diffX === 2 && diffY === -1) { // 右上角
                if (checkTeamMoveAble(TOP)) return TOP;
                if (checkTeamMoveAble(RIGHT)) return RIGHT;
            } else if (diffX === 2 && diffY === 2) { // 右下角
                if (checkTeamMoveAble(RIGHT)) return RIGHT;
                if (checkTeamMoveAble(BOTTOM)) return BOTTOM;
            } else if (diffX === -1 && diffY === 2) { // 左下角
                if (checkTeamMoveAble(BOTTOM)) return BOTTOM;
                if (checkTeamMoveAble(LEFT)) return LEFT;
            }
        }
        return undefined;
    },

    /**
     * 判断方阵往 nextPos 走会不会被挡。
     * OK 能走、true 被爬挡住、false 被建筑挡住；注意 false == 0，调用方必须用 === 比较。
     */
    getNextMoveOtherCreepInTheWay(flag: any, nextPos: any): any {
        if (!nextPos) return true;
        const creeps = flag._creeps;
        const direct = [RIGHT, BOTTOM_RIGHT, BOTTOM];
        const poss: any[] = creeps.length >= 3 ? direct.map((d: any) => nextPos.getDirectPos(d)) : [];
        poss.push(nextPos);
        if (!poss.every((e: any) => creeps.find((c: any) => e.isEqualTo(c)) || e.walkable(true))) { // 无法通行
            return !poss.find((e: any) => Game.rooms[e.roomName] && e.lookFor(LOOK_STRUCTURES).find((s: any) => s.hits));
        }
        return OK;
    },

    /** 寻路休眠期的兜底：每 7 tick 用 ticksToLive 相位错开做一次微调走位。 */
    stayAndSleepFindPath(flag: any): any {
        if (flag._creeps.head().ticksToLive % 7 === 0) return action.getSmallMove(flag);
        return undefined;
    },

    /** 缓存路径是否还能接着用（起点仍在路径首格旁边）。 */
    checkCachePathOK(flag: any): boolean {
        const startPos = action.getOriginPos(flag);
        return teamPathCache[flag.name] && teamPathCache[flag.name].length && startPos.isCrossRoomNearTo(teamPathCache[flag.name][0]);
    },

    /** 沿缓存路径给出下一步方向；路径失效或被挡返回 undefined。 */
    directionByCachePath(flag: any): any {
        const startPos = action.getOriginPos(flag);
        if (!(teamPathCache[flag.name] && teamPathCache[flag.name].length && startPos.isCrossRoomNearTo(teamPathCache[flag.name][0]))) return undefined;
        let nextPos = teamPathCache[flag.name][0];
        let direct = startPos.getDirectionTo(nextPos);
        teamPathCache[flag.name].shift();
        if (!direct) { // 跨房间边界时路径会连着两个边界 pos，取下一个
            nextPos = teamPathCache[flag.name][0];
            direct = startPos.getDirectionTo(nextPos);
            teamPathCache[flag.name].shift();
        }

        const result = action.getNextMoveOtherCreepInTheWay(flag, nextPos);
        if (result === OK) return direct;
        // false = 被建筑挡住，true = 被爬挡住；两种情况本 tick 都不移动，等下一 tick 重算
        return undefined;
    },

    /** 给整队寻路：处理休眠、路径缓存、flee/avoid 权重；成功时返回下一步方向。 */
    getTeamPathDirection(flag: any, goals: any[], pathMode: any): any {
        if (flag._creeps.filter((e: any) => e.fatigue).length) return undefined; // 有人疲劳不走
        // goal 可以是单个 {pos,range}，也可以是很多个
        const creeps = flag._creeps;
        const lastPathMode = flag.memory.pathMode;
        flag.memory.pathMode = pathMode;
        const startPos = action.getOriginPos(flag);

        const flee1Tick = pathMode === lastPathMode && (creeps.every((e: any) => e.hitsMax === e.hits) || !creeps.find((e: any) => e.pos.isBorder()));
        if ((flee1Tick && !pathMode) && action.checkCachePathOK(flag))
            return action.directionByCachePath(flag);

        // 不是自己的房间且贴边 1 格内有 spawn/tower 时启用「清 spawn」模式
        const forceSpawn = flag.room && !flag.room.my
            && creeps.some((c: any) => Game.map.getRoomLinearDistance(c.room.name, flag.room.name) <= 1)
            && goals.some((s: any) => s.structureType === STRUCTURE_SPAWN || s.structureType === STRUCTURE_TOWER);
        const checkAttackingStructs = (): any => creeps.every((e: any) => !e.pos.isBorder()) && goals.find((e: any) => creeps.find((c: any) => e.pos.isNearTo(c))); // 已经贴住建筑就不重算路径
        if ((flee1Tick && !pathMode) && (flag.memory.lastCalPath + 10 > Game.time || (forceSpawn && creeps.head().ticksToLive % 30 && checkAttackingStructs()))) {
            if (flag._creeps.head().ticksToLive % 7 === 0) return action.getSmallMove(flag);
            return undefined;
        }
        const newGoals: any[] = [];

        const needFlee = pathMode === "flee" ? 1 : 0;
        const reach = !pathMode && action.checkRanged(flag) ? 3 : 1;
        goals.forEach((e: any) => e._range = (!needFlee || !e.body) ? reach : (e.getActiveBodyparts(RANGED_ATTACK) ? 5 : (e.getActiveBodyparts(ATTACK) ? 3 : 1)));

        const visited: any = {};
        let rangePlus = pathMode === "avoid" ? 2 : (pathMode === "flee" ? 7 : 0);
        if (creeps.length === 2 && rangePlus) rangePlus += 1; // 两人小队要多一格
        goals = goals.sort((a: any, b: any) => (b._range || 0) - (a._range || 0));
        if (creeps.length < 3) {
            for (const item of goals) { // 1-2 人模式
                if (item.pos.x === 0 || item.pos.y === 0 || item.pos.x === 49 || item.pos.y === 49) continue; // 边缘目标会卡房门
                const p = new RoomPosition(item.pos.x, item.pos.y, item.pos.roomName);
                if (!visited[p.hashCode()]) {
                    visited[p.hashCode()] = true;
                    newGoals.push({ pos: p, range: rangePlus + (item._range || 1) });
                }
            }
        } else {
            for (const item of goals) { // 4 人模式：目标四角都算一次
                if (item.pos.x === 0 || item.pos.y === 0 || item.pos.x === 49 || item.pos.y === 49) continue;
                for (const itemA of [[0, 0], [-1, 0], [0, -1], [-1, -1]]) {
                    const p = new RoomPosition(item.pos.x + itemA[0], item.pos.y + itemA[1], item.pos.roomName);
                    if (!visited[p.hashCode()]) {
                        visited[p.hashCode()] = true;
                        newGoals.push({ pos: p, range: rangePlus + (item._range || 1) });
                    }
                }
            }
        }

        const avoidHostile = (flag.memory.forceStructs) && (pathMode !== "flee" && pathMode !== "avoid");
        const ret = PathFinder.search(
            startPos, newGoals, {
                roomCallback(roomName: string): any {
                    return WarCache.getMoveAbleCostMatrix(
                        roomName,
                        flag._creeps,
                        flag._canHeal,
                        flag._avoidObj,
                        rangePlus,
                        avoidHostile,
                        creeps.length >= 3,
                        forceSpawn,
                        pathMode ? 50 : 5, pathMode === "flee"
                    );
                },
                flee: pathMode === "flee",
                maxRooms: creeps.head().pos.roomName === flag.pos.roomName ? 2 : 16,
                maxOps: 6000,
            }
        );

        if (action.debugShow) {
            if (ret.path.length) HelperVisual.showPath(ret.path, "red");
        }
        if (ret.path.length === 0 || action.getNextMoveOtherCreepInTheWay(flag, ret.path.head()) !== OK) {
            action.stayAndSleepFindPath(flag);
            flag.memory.lastCalPath = Game.time;
            return undefined;
        }
        teamPathCache[flag.name] = ret.path;
        flag.memory.targetPos = ret.path.last();
        return startPos.getDirectionTo(ret.path.shift());
    },
    // Predict each possible focus separately: a tower cannot fire at all
    // four members at once. Forecasting must never submit an intent.
    incoming(flag: any, tick: number): any[] {
        const { power, afterTough, distance, support } = WarDamageCal;
        const creeps = flag._creeps;
        const hostileCreepsByRoom: any = flag._hostileCreepsByRoom ||= {};
        const hostileTowersByRoom: any = flag._hostileTowersByRoom ||= {};
        return creeps.map((c: any) => {
            const room = c.room;
            const enemies = hostileCreepsByRoom[room.name] ||= room.getHostileCreeps();
            const towers = hostileTowersByRoom[room.name] ||= room.getHostileStructures()
                .filter((t: any) => t.structureType === STRUCTURE_TOWER && t.store[RESOURCE_ENERGY] >= 10);
            const tower = towers.reduce((sum: number, t: any) => sum + t.getDamageTo(c), 0);
            let raw = tower;
            for (const enemy of enemies) {
                const d = distance(c, enemy);
                if (d > 3 + tick || enemy.spawning) continue;
                const p = power(enemy);
                const reaches = (r: number): boolean => d <= r || (d <= r + tick && !enemy.fatigue
                    && enemy.touchAbleNTickInRange(c, tick, r, 1));
                if (p.ranged && reaches(3)) raw += p.ranged;
                if (p.melee && reaches(1)) raw += p.melee;
            }
            const damage = afterTough(c, raw); const available = support(c, creeps);
            const remaining = Math.min(c.hitsMax, c.hits - damage + available);
            // A second volley sees only the armor actually left after healing.
            const unsafe = raw > 0 && (remaining <= 0 || damage > available
                && afterTough(c, raw, remaining) > available);
            return { c, raw, tower, damage, missing: c.hitsMax - c.hits, unsafe };
        });
    },
    healTeam(flag: any, forecast: any[]): void {
        const { power, distance } = WarDamageCal;
        const patients = forecast.map((f: any) => ({ ...f, need: f.missing + f.damage }));
        // Mobile defenders frequently mark a patient before the battery
        // fires. Attribute their shots once, to a reachable wounded unit
        // or healer. Keep the conservative per-member forecast for retreat.
        for (const [roomName, enemies] of Object.entries(flag._hostileCreepsByRoom || {}) as [string, any][]) {
            if (!flag._hostileTowersByRoom?.[roomName]?.length) continue;
            for (const enemy of enemies) {
                if (enemy.spawning) continue;
                const p = power(enemy);
                if (!p.ranged && !p.melee) continue;
                let focus: any; let best = -1; let incoming = 0;
                for (const patient of patients) {
                    const d = distance(enemy, patient.c);
                    const raw = (d <= 3 ? p.ranged : 0) + (d <= 1 ? p.melee : 0);
                    if (!raw) continue;
                    const score = patient.missing + power(patient.c).heal / HEAL_POWER + (patient.marked || 0);
                    if (score > best) { focus = patient; best = score; incoming = raw; }
                }
                if (focus) focus.marked = (focus.marked || 0) + incoming;
            }
        }
        // Spend direct heals first. A ranged heal consumes the ranged shot.
        const healers = flag._creeps.filter((c: any) => power(c).heal)
            .sort((a: any, b: any) => power(b).heal - power(a).heal);
        for (const healer of healers) {
            let best: any; let score = 0; let amount = 0; let ranged: boolean | undefined;
            for (const patient of patients) {
                if (patient.need <= 0) continue;
                const d = distance(healer, patient.c);
                if (d > 3) continue;
                const heal = d <= 1 ? power(healer).heal : power(healer).rangedHeal;
                // A full-health frontliner under six close towers can lose
                // all its armor in a single tick. Estimate focus from unmitigated
                // tower pressure, missing HP and active healing potential.
                const emergency = patient.need >= patient.c.hitsMax;
                const priority = (emergency ? 100000 : 0) + (patient.tower
                    ? patient.tower + power(patient.c).heal / HEAL_POWER
                        + patient.missing + (patient.marked || 0)
                        - (d > 1 ? power(healer).heal - heal : 0)
                    : Math.min(patient.need, heal) + patient.missing + patient.need / 10);
                if (priority > score) {
                    best = patient; score = priority; amount = heal; ranged = d > 1;
                }
            }
            if (!best) continue;
            const result = ranged ? healer.rangedHeal(best.c) : healer.heal(best.c);
            if (result !== OK) continue;
            best.need -= amount;
            healer._usingHeal = true;
            if (ranged) healer._usingRangeAttack = true;
        }
    },
    // Rank only hittable tiles. A private rampart inherits the objective
    // underneath it. Roads and containers never draw fire off a live tower.
    structures(flag: any, creep: any): any[] {
        const selected = flag._targets_select || [];
        const priority: any = { tower: 1, spawn: 2, rampart: 3, constructedWall: 4, road: 8, container: 8 };
        const tiles = new Map<number, any>();
        for (const s of creep.pos.findInRange(FIND_STRUCTURES, 3)) {
            if (!s.hits || s.my || s.structureType === "powerBank" || s.structureType === "controller") continue;
            const key = s.pos.x * 50 + s.pos.y;
            const score = selected.some((t: any) => t.pos.isEqualTo(s.pos)) ? 0 : priority[s.structureType] ?? 5;
            const previous = tiles.get(key);
            if (!previous) tiles.set(key, { target: s, score });
            else {
                if (s.structureType === STRUCTURE_RAMPART
                    || previous.target.structureType !== STRUCTURE_RAMPART && score < previous.score) previous.target = s;
                previous.score = Math.min(previous.score, score);
            }
        }
        return [...tiles.values()].sort((a: any, b: any) => a.score - b.score || a.target.hits - b.target.hits)
            .map((t: any) => t.target);
    },
    autoAttack(flag: any, creep: any, list: any[]): void {
        if (!list.length) return;
        const { distance, power } = WarDamageCal;
        const p = power(creep);
        if (p.ranged && !creep._usingRangeAttack) {
            const target = list.find((t: any) => distance(creep, t) <= 3);
            if (target) {
                // At range one splash retains full primary damage. Neutral
                // walls and roads require a single-target intent.
                const splash = distance(creep, target) === 1 && target.owner && list.length > 1;
                const code = splash ? creep.rangedMassAttack() : creep.rangedAttack(target);
                if (code === OK) {
                    creep._usingRangeAttack = true;
                    flag._attackingTarget ||= target;
                }
            }
        }
        if (creep._usingHeal || creep._usingAttack || !(p.work || p.melee)) return;
        const target = list.find((t: any) => (p.melee || t.structureType) && distance(creep, t) <= 1);
        if (!target) return;
        const code = target.structureType && p.work > p.melee ? creep.dismantle(target) : creep.attack(target);
        if (code === OK) {
            creep._usingAttack = true;
            flag._attackingTarget ||= target;
            if (creep.room.my && !target.structureType && creep.lastTask()?.taskName === "defenseAttacker") {
                const hits = creep.room._defenseHits ||= new Map();
                hits.set(target, (hits.get(target) || 0) + p.melee);
            }
        }
        // Room towers belong to StationTower (sentry rescue, safe mode and
        // shared focus). Never spend a tower intent from a travelling squad.
    },

    /** 4 人满血方阵、2 个近战手，且周围只有 1 个不在 rampart 里的近战敌人时，可以正面反打。 */
    antiAttackAble(flag: any): boolean {
        if (flag._creeps.length !== 4) return false;
        if (flag._creeps.find((e: any) => e.pos.isBorder())) return false;
        const attacker = flag._creeps.filter((e: any) => e.getActiveBodyparts(ATTACK));
        if (attacker.length !== 2) return false;
        if (flag._creeps.find((e: any) => e.hits !== e.hitsMax)) return false;
        const hostileAll = attacker[0].pos.findInRange(FIND_HOSTILE_CREEPS, 4).filter((e: any) => e.getActiveBodyparts(ATTACK) || e.getActiveBodyparts(RANGED_ATTACK));
        const hostileAttacker = hostileAll.filter((e: any) => e.getActiveBodyparts(ATTACK) && attacker.every((a: any) => e.pos.inRangeTo(a, 3)));
        if (hostileAttacker.length !== 1) return false;
        if (hostileAttacker[0].pos.findInRange(FIND_HOSTILE_STRUCTURES, 2, { filter: (e: any) => e.structureType === STRUCTURE_RAMPART }).length) return false;
        return true;
    },

    /** 按当前可输出成员的齐射评分给敌人排序（含 power creep，排除孵化中/lp136/掩体下）。 */
    combatTargets(members: any[]): any[] {
        const room = members[0].room;
        const enemies = room.getHostileCreeps().concat(room.find(FIND_HOSTILE_POWER_CREEPS));
        const { power, distance, volleyScore } = WarDamageCal;
        const scored: any[] = [];
        for (const enemy of enemies) {
            if (enemy.spawning || enemy.owner?.username === "lp136") continue;
            let raw = 0;
            for (const c of members) {
                const d = distance(c, enemy); const p = power(c);
                if (d <= 3 && !c._usingRangeAttack) raw += p.ranged;
                if (d <= 1 && !c._usingHeal) raw += p.melee;
            }
            if (raw && !enemy.pos.coverRampart()) scored.push({ enemy, score: volleyScore(enemy, raw, enemies) });
        }
        return scored.sort((a, b) => b.score - a.score || a.enemy.hits - b.enemy.hits
            || String(a.enemy.id).localeCompare(String(b.enemy.id))).map((e: any) => e.enemy);
    },

    /** 队里没有任何能输出伤害的部件（WORK / ATTACK）时返回 true。 */
    checkRanged(flag: any): boolean {
        return !flag._creeps.find((e: any) => e.getPartCnt(WORK) + e.getPartCnt(ATTACK));
    },

    /**
     * 每 tick 最多清一次寻路缓存里已删除的旗（一次性队旗不清理会一直堆积）。
     */
    clearPathCache(): void {
        const game: any = Game;
        if (game._clearPathCacheTick === Game.time) return;
        game._clearPathCacheTick = Game.time;
        for (const flagName in teamPathCache) {
            if (!Game.flags[flagName]) {
                delete teamPathCache[flagName];
            }
        }
    },

    /** 方阵排队：贴不上就先跟后一只；散太开时只让断开的成员按 range 1 追赶。 */
    team4together(flag: any): boolean {
        const creeps = flag._creeps;
        creeps.forEach((e: any) => e.memory.dontPullMe = false);
        let allNear = true;
        for (let i = 1; i < creeps.length; i++) {
            if (!creeps[i].pos.isCrossRoomNearTo(creeps[i - 1]))
                allNear = false;
        }
        if (flag._creeps.find((e: any) => e.fatigue)) return true; // 有人疲劳不走

        if (allNear) {
            if (!flag.pos.isCrossRoomNearTo(creeps.head())) {
                creeps.head().moveTo(flag);
                for (let i = 1; i < creeps.length; i++) {
                    creeps[i].moveTo(creeps[i - 1]);
                }
                return true;
            }
        } else {
            // Keep the front of a disconnected column still. Moving two already
            // adjacent leaders into one another's tile made them swap in place,
            // while the trailing members kept chasing a changing destination.
            for (let i = 1; i < creeps.length; i++) {
                if (!creeps[i].pos.isCrossRoomNearTo(creeps[i - 1]))
                    creeps[i].moveTo(creeps[i - 1], { range: 1, reusePath: 5 });
            }
            return false;
        }
        if (action.team4checkSquarePos(flag)) return true;
        return !action.team4reSquarePos(flag);
    },

    // In the handoff tick the front is already on the destination edge.
    // Waiting there bounces it back. The rear must step onto the matching
    // exit while the front steps inward, without counting a cross-room heal.
    finishPairCrossing(flag: any): boolean {
        const pair = flag._creeps;
        if (pair.length !== 2 || pair[0].pos.roomName === pair[1].pos.roomName
            || flag.memory.mode === "flee" || pair.some((c: any) => c.fatigue)) return false;
        const lead = pair.find((c: any) => c.pos.isBorder());
        if (!lead) return false;
        const rear = pair.find((c: any) => c !== lead);
        const exit = lead.pos.borderNextPos();
        if (rear.pos.isBorder() || !rear.pos.isNearTo(exit) || !exit.walkable(true)) return false;
        if (flag._needFlee || flag._needAvoid) {
            const risk = flag._forecast?.find((f: any) => f.c === lead);
            if (!risk?.tower || risk.raw !== risk.tower || flag._avoidObj?.length) return false;
            const nextHits = lead.hits - risk.damage;
            const heal = WarDamageCal.power(rear).heal + WarDamageCal.power(lead).heal;
            if (nextHits <= 0 || WarDamageCal.afterTough(lead, risk.raw, nextHits) > heal) return false;
        }
        const step = lead.pos.nearPos(1).filter((p: any) => !p.isBorder() && p.walkable(true))
            .sort((a: any, b: any) => a.crossRoomGetRangeTo(flag.pos) - b.crossRoomGetRangeTo(flag.pos))[0];
        if (!step) return false;
        const moved = lead.move(lead.pos.getDirectionTo(step));
        if (moved !== OK) return false;
        rear.move(rear.pos.getDirectionTo(exit));
        delete teamPathCache[flag.name];
        flag.memory.lastCalPath = 0;
        return true;
    },

    /** 2 人纵列靠拢：在边界时先让后面那只靠近，否则输出手优先后退。 */
    team2together(flag: any): boolean {
        const creeps = flag._creeps;
        if (creeps.last().pos.isBorder()) { // 在边界的时候
            if (!creeps.head().pos.inRangeTo(creeps.last(), 1)) creeps.last().moveTo(creeps.head()); // 差一格时先移动最后面的
            if (!creeps.head().pos.inRangeTo(creeps.last(), 2)) creeps.head().moveTo(creeps.last()); // 否则一起移动
        } else {
            if (!creeps.head().pos.inRangeTo(creeps.last(), 1)) creeps.head().moveTo(creeps.last()); // 两个靠近
            if (!creeps.head().pos.inRangeTo(creeps.last(), 2)) creeps.last().moveTo(creeps.head()); // 输出优先后退
        }
        flag.memory.lastCalPath = 0;
        return true;
    },
    /** 主动治疗/回避评估：按每人分别预测集火，给出 _forecast 与 flee/avoid。 */
    autoHealTeamActive(flag: any): any {
        const members = flag._creeps;
        flag._canHeal = Math.min(...members.map((c: any) =>
            WarDamageCal.rawHealCapacity(c, WarDamageCal.support(c, members))));
        const current = flag._forecast = action.incoming(flag, 0);
        action.healTeam(flag, current);
        const mode = flag.memory.mode;
        flag._needFlee = mode === "flee";
        flag._needAvoid = false;
        if (!flag._needFlee && mode !== "rash" && !action.antiAttackAble(flag)) {
            flag._needFlee = current.some((f: any) => f.unsafe);
            // Static tower pressure was already checked. Look ahead only
            // when a mobile threat is close enough to change the outcome.
            if (!flag._needFlee && members.some((c: any) => flag._hostileCreepsByRoom[c.room.name]
                .some((e: any) => WarDamageCal.distance(c, e) <= 5))) {
                flag._needFlee = action.incoming(flag, 1).some((f: any) => f.unsafe);
                flag._needAvoid = !flag._needFlee && action.incoming(flag, 2).some((f: any) => f.unsafe);
            }
        }
        return flag._needFlee;
    },

    /** 按房间分组：先打评分最高的敌人/建筑，先打塔/spawn 或已选目标。 */
    autoAttackTeam(flag: any): void {
        const rooms = new Map<any, any[]>();
        for (const c of flag._creeps) {
            if (!rooms.has(c.room)) rooms.set(c.room, []);
            rooms.get(c.room)!.push(c);
        }
        for (const [room, members] of rooms) {
            const enemies = action.combatTargets(members);
            for (const c of members) {
                const p = WarDamageCal.power(c);
                const structures = !room.my && (p.melee || p.ranged || p.work) ? action.structures(flag, c) : [];
                // Finish an exposed tower/spawn instead of chasing a worker
                // that the hostile battery can heal faster than we can shoot.
                const first = flag.memory.forceStructs || structures.some((s: any) =>
                    (s.structureType === STRUCTURE_TOWER || s.structureType === STRUCTURE_SPAWN ||
                        flag._targets_select?.some((t: any) => t.pos.isEqualTo(s.pos)))
                    && WarDamageCal.distance(c, s) <= (p.ranged && !c._usingRangeAttack ? 3 : 1));
                action.autoAttack(flag, c, first ? structures : enemies);
                action.autoAttack(flag, c, first ? enemies : structures);
            }
        }
    },

    /** 最近 7 tick 内需要回避时，把 1 格内的威胁记进 _avoidObj 参与寻路代价。 */
    avoidHostile(flag: any): void {
        if (flag._needAvoid || flag._needFlee) flag.memory.avoidLastTick = Game.time;
        if (flag.memory.avoidLastTick + 7 > Game.time) {
            const objects = action.avoidInRange(flag, 1);
            action.addAvoidObj(flag, objects);
        }
    },

    /** 4 人是否已互相相邻站成方阵（跨房时只允许在同一侧的边界格）。 */
    team4checkSquarePos(flag: any): boolean {
        const creeps = flag._creeps;
        if (creeps.filter((e: any) => e.pos.isBorder()).map((e: any) => e.pos.roomName).toSet().size > 1) return false;
        for (let i = 0; i < creeps.length; i++) {
            for (let j = i + 1; j < creeps.length; j++) {
                if (!creeps[i].pos.isCrossRoomNearTo(creeps[j])) {
                    creeps.forEach((e: any) => e.memory.dontPullMe = false);
                    return false;
                }
            }
        }
        creeps.forEach((e: any) => e.memory.dontPullMe = true);
        return true;
    },

    /** 2 人是否已经相邻；在自家房间且队首不在边界时，让后一只往外侧让位。 */
    checkTeam2(flag: any): boolean {
        const isNear = flag._creeps.head().pos.isCrossRoomNearTo(flag._creeps.last());
        if (isNear && flag._creeps.length === 2) {
            if (!flag._creeps.head().pos.isBorder()) {
                flag._creeps.last().moveOuterBorder(flag._creeps.head());
            }
        }
        return isNear;
    },

    /** 重新整队：在 4 人附近找 2×2 空格，再用二分图匹配把人分到最近的位置。 */
    team4reSquarePos(flag: any): boolean {
        let creeps = flag._creeps.take(4);
        creeps = _.shuffle(creeps);
        if (creeps.map((e: any) => e.pos.roomName).toSet().size > 1) return false; // 不都在一个房间

        for (let i = 0; i < creeps.length; i++) {
            for (let j = i + 1; j < creeps.length; j++) {
                if (creeps[i].pos.getRangeTo(creeps[j]) > 3) { // 走不到一起
                    return false;
                }
            }
        }
        const checkAble = (x: number, y: number): boolean => (x >= 0 && y >= 0 && x <= 49 && y <= 49);
        const posVisited: any = {};
        let offset: any = [[1, 1], [0, 1], [1, 0], [0, 0]];
        for (let checkBorder = 0; checkBorder <= 1; checkBorder++) {
            for (const member of creeps) {
                offset = _.shuffle(offset);
                const pos = member.pos;
                for (const k of offset) {
                    const i = k[0];
                    const j = k[1];
                    const hash = (pos.x + i) * 50 + pos.y + j;
                    if (posVisited[hash]) continue;
                    posVisited[hash] = true;
                    if (offset.every((o: any) => checkAble(pos.x + i - o[0], pos.y + j - o[1]))) {
                        const poss = offset.map((o: any) => new RoomPosition(pos.x + i - o[0], pos.y + j - o[1], creeps[0].pos.roomName));
                        if (!poss.every((e: any) => (!e.isBorder() || checkBorder) && creeps.find((c: any) => e.isEqualTo(c)) || e.walkable(true))) continue;
                        const isAllNear = creeps.every((c: any) => poss.find((p: any) => p.isNearTo(c)));
                        if (isAllNear) {
                            poss.forEach((e: any) => HelperVisual.showText({ pos: e }, e.walkable(true), "", "red", 0.4));
                            bipartiteGraphMatching(creeps, poss, (a: any, b: any) => a.pos.isNearTo(b)).forEach((e: any) => {
                                if (action.debugShow) HelperVisual.showLine(e[0], e[1]);
                                e[0].moveTo(e[1]);
                            });
                            return true;
                        }
                    }
                }
            }
        }
        return false;
    },

    /** 按 flag._direction 整队移动（3 人以上同向走，1~2 人时后者跟前者）。 */
    moveByDirection(flag: any): boolean {
        if (flag._creeps.find((e: any) => e.fatigue)) return false; // 有人疲劳不走
        if (!flag._direction && flag._creeps.length === 2) {
            if (flag._creeps[1].pos.isBorder() && flag._creeps[0].pos.isNearTo(flag._creeps[1]))
                flag._creeps[1].moveOuterBorder(flag._creeps[0]);
        }
        if (!flag._direction) return false; // 没有方向不走
        if (flag._creeps.length >= 3 && flag._creeps.find((e: any) => e.pos.isBorder() && e.pos.getDirectPos(flag._direction).roomName !== e.pos.roomName)) return false; // 下一步要跨房的不走

        if (flag._creeps.length >= 3) flag._creeps.forEach((e: any) => e.move(flag._direction));
        else {
            const a = flag._creeps.head();
            a.move(flag._direction);
            if (flag._creeps.length > 1) {
                const b = flag._creeps.last();
                b.move(b.pos.getDirectionTo(a));
            }
        }
        return true;
    },

    /** 过滤出有用目标：外部塞进来的 _targets_select 优先，否则现场扫结构/敌爬。 */
    targetFilter(flag: any): void {
        if (flag._targets_select?.length) flag._targets = flag._targets_select; // 旗标已经带进来了
        if (flag._needFlee) flag.memory.lastFleeTime = Game.time;

        // Rejoin the explicitly flagged structure after a defensive evasive move;
        // nearby support contacts should not silently replace the attack objective.
        if (flag._support_hostile?.length && flag.memory.mode === 'attack'
            && (!flag._targets_select?.length || flag._needFlee || flag._needAvoid)) flag._targets = flag._support_hostile;

        if (flag._needFlee && flag._avoidObj?.length) {
            // Run from actual nearby threats even when a distant building
            // is explicitly selected. Keep the order for the next advance.
            flag._targets = flag._avoidObj.map((o: any) => ({ pos: o.pos }));
        }
        if (!flag._targets) {
            const room = Game.rooms[flag.pos.roomName];
            const out: any[] = [];
            const forceStructs = flag._creeps && flag._creeps.find((e: any) => e.getActiveBodyparts(WORK)); // 工兵不打人

            if (room) {
                if (!room.my) {
                    let structs = room.find(FIND_STRUCTURES).filter((e: any) => e.hits && !e.my && e.structureType !== "powerBank");
                    const objectives = structs.filter((e: any) => e.structureType === "tower"
                        || e.structureType === STRUCTURE_SPAWN);
                    if (objectives.length) structs = objectives;
                    else structs = structs.filter((e: any) => e.structureType !== "road" && e.structureType !== "container");
                    // 整房 RCL8 基地有 200+ 建筑；4 人小队每个目标再展开 4 个落点，
                    // PathFinder 6000 ops 直接找不到路，整队原地不动（私服 W9N5 实测）。
                    // 只保留离旗最近的 12 个建筑，打完会自动刷新到下一批。
                    if (structs.length > 12) {
                        structs = structs.map((e: any) => [e, flag.pos.getRangeTo(e.pos)])
                            .sort((a: any, b: any) => a[1] - b[1]).slice(0, 12).map((e: any) => e[0]);
                    }
                    out.push(...structs);
                }
                const siege = out.some((s: any) => s.structureType === "tower" || s.structureType === STRUCTURE_SPAWN);
                const canFight = !forceStructs || flag._creeps.some((c: any) => {
                    const p = WarDamageCal.power(c);
                    return p.melee || p.ranged;
                });
                if (!siege && canFight && !flag.memory.forceStructs) {
                    out.push(...room.find(FIND_HOSTILE_POWER_CREEPS));
                    out.push(...room.find(FIND_HOSTILE_CREEPS));
                }
            }
            if (out.length === 0) out.push(flag);
            flag._targets = out;
        }
    },

    /** 选定本次寻路的目标点 _targetPos：优先正在打的目标，7 格内才锁定。 */
    targetFocus(flag: any): void {
        const originPos = action.getOriginPos(flag);
        let targetPos: any;
        if (flag._targets) {
            const target = !flag._targets_select?.length && flag._attackingTarget
                || originPos.findClosestByRange(flag._targets || []);
            if (flag.memory.findTarget) flag.memory.findTarget--;
            if (target && originPos.getRangeTo(target.pos.x + 0.5, target.pos.y + 0.5) < 7) {
                flag.memory.targetPos = target.pos;
                if (!target.structureType && target.name !== flag.name
                    && teamPathCache[flag.name] && teamPathCache[flag.name].length > 5) {
                    teamPathCache[flag.name] = teamPathCache[flag.name].take(5); // 只留前 5 步，避免绕远
                    flag.memory.lastCalPath = 0; // 取消寻路休眠
                }
                flag.memory.findTarget = 3;
            } else if (flag.memory.findTarget && flag.memory.lastCalPath && flag._creeps.map((e: any) => e.pos.roomName).toSet().size === 1) { // 没找到就马上换下一个目标
                flag.memory.lastCalPath = 0; // 取消寻路休眠
                flag.memory.findTarget = 0;
                delete teamPathCache[flag.name]; // 删除寻路缓存
            }
        }
        if (flag.memory.targetPos) {
            const t = flag.memory.targetPos;
            targetPos = new RoomPosition(t.x, t.y, t.roomName);
        }
        flag._targetPos = targetPos;
    },

    /** 4 人队走向目标：先换角，换不动就寻路，flee/avoid 时额外重排站位。 */
    team4moveToTarget(flag: any): void {
        action.checkTeam4Pos(flag);
        const switched = flag._needFlee ? false : action.switchTeam4Pos(flag); // 是否交换位置了
        if (!switched) {
            action.clearPathCache();
            action.checkNotSleep(flag);
            const pathMode = flag._needFlee ? "flee" : (flag._needAvoid ? "avoid" : undefined);
            if (pathMode === "avoid") {
                flag._direction = action.getTeamPathDirection(flag, flag._targets, pathMode);
                if (!flag._direction && !action.checkRanged(flag) && (flag.memory.lastCheckAvoid || 0) + 7 < Game.time) {
                    flag.memory.lastCheckAvoid = Game.time;
                    flag._direction = action.getTeamPathDirection(flag, flag._targets, "flee");
                }
            }
            else flag._direction = action.getTeamPathDirection(flag, flag._targets, pathMode);
            if (flag._direction) action.moveByDirection(flag);
            else if (flag._needFlee || flag._needAvoid) action.switchTeam4Pos(flag);
        }
    },

    /** 2 人队走向目标：按伤害排序（flee 时反序，输出手在后），寻路后整队移动。 */
    team2moveToTarget(flag: any): void {
        flag._creeps = action.sortTeamByDamage(flag._creeps);
        if (flag._needFlee) flag._creeps = flag._creeps.reverse();
        action.clearPathCache();
        action.checkNotSleep(flag);
        const pathMode = flag._needFlee ? "flee" : (flag._needAvoid ? "avoid" : undefined);
        if (pathMode === "avoid") {
            flag._direction = action.getTeamPathDirection(flag, flag._targets, pathMode);
            if (!flag._direction && !action.checkRanged(flag)) flag._direction = action.getTeamPathDirection(flag, flag._targets, "flee");
        }
        else flag._direction = action.getTeamPathDirection(flag, flag._targets, pathMode);
        if (flag._direction) action.moveByDirection(flag);
    },
};

/**
 * 小队孵化管理（粒度：小队）。旗名 `spawnTeam_{roomName}_{后缀}`，
 * 每次 exec 只派一只，spawnList 消费完即删旗。
 */
const SpawnTeam: any = {
    /** 取孵化队列：旗标 memory 优先，其次 powerBank 队列（Game 上的本 tick 缓存再其次是 Memory）。 */
    getQueueMemory(flag: any): any {
        if (!flag) return undefined;
        if (flag.memory && Array.isArray(flag.memory.spawnList)) return flag.memory;
        const game: any = Game;
        if (game._powerBankSpawnQueues && game._powerBankSpawnQueues[flag.name]) return game._powerBankSpawnQueues[flag.name];
        return Memory.powerBankSpawnQueues && Memory.powerBankSpawnQueues[flag.name];
    },

    /** 删掉该旗的队列（同时清 powerBank 队列）并移除旗标。 */
    removeQueue(flag: any): void {
        const game: any = Game;
        if (game._powerBankSpawnQueues) delete game._powerBankSpawnQueues[flag.name];
        if (Memory.powerBankSpawnQueues) delete Memory.powerBankSpawnQueues[flag.name];
        flag.remove();
    },

    /** 该旗是否还带 spawnList（外部判断队列是否有效用）。 */
    hasSpawnList(flag: any): boolean {
        const memory = SpawnTeam.getQueueMemory(flag);
        return !!(memory && Array.isArray(memory.spawnList));
    },

    /** 消费一次孵化请求：保证 carrier 够用后只派队首一只。 */
    exec(flag: any): any {
        if (!flag) return Logger.log("WarTeam", "flag can not exit");
        const memory = SpawnTeam.getQueueMemory(flag);
        if (!memory || !Array.isArray(memory.spawnList)) {
            Logger.warning("WarTeam", "Removing invalid spawnTeam flag", flag.name);
            SpawnTeam.removeQueue(flag);
            return;
        }
        if (Game.shard?.name === "shard3") {
            const task = memory.spawnList[0]?.tasks?.find((t: any) => t.taskName === "AttackerPB" || t.taskName === "HealerPB");
            if (task) {
                const mission = Game.flags[task.flagName];
                if (!mission) return SpawnTeam.removeQueue(flag);
            }
        }
        if (memory.requiredT3Flag && Game.flags[memory.requiredT3Flag]?.memory?.boostFailedAt) {
            SpawnTeam.removeQueue(flag);
            return;
        }
        if (!memory.spawnList.length) {
            SpawnTeam.removeQueue(flag);
            return;
        }
        // 队列是短命的：一旦被 spawn 占满挡住就永远留着，会把一个战斗旗变成每 tick 的固定 CPU 开销。
        // 旧队列没有时间戳，统一按过期处理。
        if (!Number.isFinite(memory.createdAt)
            || Game.time - memory.createdAt > SPAWN_TEAM_TTL) {
            Logger.warning("WarTeam", "Removing expired spawnTeam flag", flag.name);
            SpawnTeam.removeQueue(flag);
            return;
        }
        const room = Game.rooms[flag.pos.roomName];
        if (!room || !room.my) {
            flag.remove();
            return Logger.log("WarTeam", "room " + flag.pos.roomName + " is not yours");
        }

        const list = memory.spawnList;
        // 训练房（Memory.trainingHome）不做 5-carrier 补车门槛：否则 spawn
        // 会一直补车、战队列饿死（私服实测 9 分钟无队员出生）。
        const needCarry = Memory.trainingHome ? 1 : list.length + 1;
        // carrier 数量不足 needCarry 时先补一个搬运，仍然不够就本 tick 不派战斗单位
        if (room.creeps("carrier", false).filter((e: any) => (e.ticksToLive || 1500) > 150).length < needCarry) {
            if (room.creeps("carrier").filter((e: any) => (e.ticksToLive || 1500) > 150).length >= 1)
                StationHive.trySpawn(room, room.name, StationCarry.getCarrierBodyConfig(room), "carrier", []);
        }
        if (room.creeps("carrier", false).filter((e: any) => (e.ticksToLive || 1500) > 150).length < needCarry)
            return;

        const head = list.head();
        if (head) {
            const result = StationHive.trySpawn(flag.room, flag.room.my ? flag.room.name : "global", head.body, "team", head.tasks);
            if (result) list.shift();
        }
    },
};
global.SpawnTeam = SpawnTeam;

/** 小队指挥：伤害/目标计算 + 2 人 / 4 人队形的动作派发。 */
const ManageTeam: any = {
    /** 4 人是否已站成方阵（不足 4 只或还在孵化直接 false）。 */
    checkSquare(flag: any): boolean {
        const creeps = flag._creeps;
        if (!creeps || creeps.filter((e: any) => !e.spawning).length < 4) return false;
        return action.team4checkSquarePos(flag);
    },

    /** 每 tick 算伤害：只保留仍在执行 registerFlag1t 的爬，再治疗/回避/攻击。 */
    execCalDamage(flag: any): any {
        if (flag._creeps) flag._creeps = flag._creeps.filter((e: any) => !e.spawning && e.lastTask()?.regFun === "registerFlag1t");
        if (!flag._creeps || !flag._creeps.length) return false;

        action.autoHealTeamActive(flag); // 得到是否逃跑
        action.avoidHostile(flag);
        action.autoAttackTeam(flag);
    },

    /** 每 tick 算目标：过滤目标后按人数分派 2 人 / 4 人队形逻辑。 */
    execCalTarget(flag: any): void {
        if (!flag._creeps || !flag._creeps.length) return;
        action.targetFilter(flag);
        const creeps = flag._creeps;
        if (creeps) creeps.forEach((e: any) => WarCache.getRoomStructures(e.room.name)); // 刷新全部建筑缓存
        if (creeps.length === 1) ManageTeam.execTeam2(flag);
        else if (creeps.length === 2) ManageTeam.execTeam2(flag);
        else if (creeps.length > 2) ManageTeam.execTeam4(flag);
    },

    /** 2 人队：line 模式排队，没贴上先靠拢，贴上后集火并前进。 */
    execTeam2(flag: any): void {
        if (action.finishPairCrossing(flag)) return;
        if (flag.memory.mode === "line") {
            if (flag._creeps.length === 2) action.team4together(flag);
            else flag._creeps[0].moveTo(flag);
        }
        else if (!action.checkTeam2(flag)) {
            action.team2together(flag);
        } else {
            action.targetFocus(flag);
            action.team2moveToTarget(flag);
        }
    },

    /** 4 人队：line 模式排队，没站成方阵先整队，站好方阵后集火并前进。 */
    execTeam4(flag: any): void {
        if (action.debugShow) flag._creeps.filter((e: any) => e.body).map((e: any) => HelperVisual.showText(e, e.possibleHealDamage(), undefined, "green", 0.3));

        if (flag.memory.mode === "line") {
            action.team4together(flag);
        }
        else if (!action.team4checkSquarePos(flag)) {
            if (!action.team4reSquarePos(flag))
                action.team4together(flag);
        } else {
            action.targetFocus(flag);
            action.team4moveToTarget(flag);
        }
    },
};
global.ManageTeam = ManageTeam;

/** 对外聚合入口：其它模块用 global.WarTeamCore.action 复用寻路/队形。 */
const WarTeamCore: any = {
    action,
    ManageTeam,
    SpawnTeam,
};
global.WarTeamCore = WarTeamCore;

export { warMap, SpawnTeam, ManageTeam, WarTeamCore };

