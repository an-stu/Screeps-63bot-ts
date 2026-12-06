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
};

/** 把爬登记到任务旗上：flag._creeps 是本 tick 列表，flag.memory.creeps 是持久 id 列表。 */
(Creep.prototype as any).registerFlag1t = function (this: any): void {
    if (this.spawning) return;
    const flag: any = this.headTaskFlag();
    if (flag) {
        if (!flag._creeps) flag._creeps = [];
        // 理论上每 tick 只调用一次，不需要检测自己是否已在里面
        flag._creeps.push(this);

        if (!flag.memory.creeps) flag.memory.creeps = [];
        if (!flag.memory.creeps.contains(this.id)) flag.memory.creeps.push(this.id);
    }
};

/** 战局缓存容器（原代码只写不读，字段名保留以便外部按原名扩展）。 */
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
    debugShow: true,

    /** 按爬的即时伤害从高到低排序；伤害相同时按 id 字典序，保证排序稳定。 */
    sortTeamByDamage: (creeps: any[]): any[] => creeps.map((e: any) => [e, e.possibleDamage()])
        .sort((a: any[], b: any[]) => a[1] == b[1] ? a[0].id.localeCompare(b[0].id) : b[1] - a[1])
        .map((a: any[]) => a[0]),

    /** 记录方阵四角各站着谁：flag._directCreeps[方向标记] = creep。 */
    checkTeam4Pos(flag: any): void {
        const originPos = action.getOriginPos(flag);
        flag._directCreeps = {};
        flag._creeps.forEach((e: any) => {
            const pos = e.pos.crossRoomSubPos(originPos);
            // 跨房门/非标准队形时差值会出现 -1/2，而 MASK_POS_MAP 只有 0/1 下标；
            // 越界爬本 tick 不参与队形标记（源码裸查表会抛 TypeError 导致全队停摆）。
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
        if (!targetPos || Game.time % 2 == 0) return false;

        if (action.debugShow && targetPos.roomName == originPos.roomName) {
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
        let directC: any; // 第三个输出位置，B 的反方向
        const directD = POS_MARK[(POS_MARK_INDEX[directA] + 2) % 4]; // 第四个输出位置，A 的反方向

        const rotate45 = { x: -diff.x + diff.y, y: diff.x + diff.y }; // 目标方向先旋转 45 度
        if (rotate45.x == 0 || rotate45.y == 0) { // 正好在对角线上
            directB = POS_MARK[(POS_MARK_INDEX[directA] + 3) % 4]; // 直接找邻座
        } else {
            directB = MASK_POS_MAP[rotate45.y > 0 ? 1 : 0][rotate45.x > 0 ? 1 : 0]; // 旋转后的象限就是第二个位置
            if (directA == directB) directB = POS_MARK[(POS_MARK_INDEX[directA] + 3) % 4]; // 和第一个重了就换方向
        }
        directC = POS_MARK[(POS_MARK_INDEX[directB] + 2) % 4];

        // 位置已确定，开始按伤害交换站位
        const damageMap = flag._creeps.map((e: any) => [e.id, e.possibleDamage()]).toMap();
        const switchPos = function (dir: any, others: any[]): void {
            const currentCreep = flag._directCreeps[dir]; // 这个角可能没人
            const currentDamage = flag._directCreeps[dir] ? damageMap[flag._directCreeps[dir].id] : 0;
            let damage = 0;
            let damageCreep: any = 0;
            let direct: any = undefined;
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
                if (pos.x != creep.pos.x || pos.y != creep.pos.y) {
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
            let top: any = undefined; // 右上角（找不到左上角时的备选）
            for (let i = 0; i < creeps.length; i++) {
                for (let j = 0; j < creeps.length; j++) {
                    if (i == j) continue;
                    const vector = creeps[j].pos.crossRoomSubPos(creeps[i]);
                    if (vector.x >= 1 && vector.y >= 1) return creeps[i].pos; // 就是左上角
                    if (vector.x >= 1 && vector.y == 0) top = creeps[i].pos; // 记录右上角
                }
            }
            if (creeps.length == 3 && top) { // 只有 3 个的时候特判
                let cnt = 0;
                creeps.forEach((e: any) => {
                    const vec = e.pos.crossRoomSubPos(top);
                    if (vec.x >= 1 && vec.y == 0) cnt += 1;
                    if (vec.y >= 1 && vec.x == 0) cnt += 1;
                });
                if (cnt == 2) return top;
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
            if (diffX == -1 && diffY == -1) { // 左上角
                if (checkTeamMoveAble(LEFT)) return LEFT;
                if (checkTeamMoveAble(TOP)) return TOP;
            } else if (diffX == 2 && diffY == -1) { // 右上角
                if (checkTeamMoveAble(TOP)) return TOP;
                if (checkTeamMoveAble(RIGHT)) return RIGHT;
            } else if (diffX == 2 && diffY == 2) { // 右下角
                if (checkTeamMoveAble(RIGHT)) return RIGHT;
                if (checkTeamMoveAble(BOTTOM)) return BOTTOM;
            } else if (diffX == -1 && diffY == 2) { // 左下角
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
        if (flag._creeps.head().ticksToLive % 7 == 0) return action.getSmallMove(flag);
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

        const flee1Tick = pathMode == lastPathMode && (creeps.every((e: any) => e.hitsMax == e.hits) || !creeps.find((e: any) => e.pos.isBorder()));
        if ((flee1Tick && !pathMode) && action.checkCachePathOK(flag))
            return action.directionByCachePath(flag);

        // 不是自己的房间、贴边 1 格内、且目标是 spawn 时启用「清 spawn」模式
        const forceSpawn = (flag.room && !flag.room.my && creeps.find((e: any) => Game.map.getRoomLinearDistance(e.room.name, flag.room.name) <= 1) && goals.find((e: any) => e.structureType == STRUCTURE_SPAWN));
        const checkAttackingStructs = (): any => creeps.every((e: any) => !e.pos.isBorder()) && goals.find((e: any) => creeps.find((c: any) => e.pos.isNearTo(c))); // 已经贴住建筑就不重算路径
        if ((flee1Tick && !pathMode) && (flag.memory.lastCalPath + 10 > Game.time || (forceSpawn && creeps.head().ticksToLive % 30 && checkAttackingStructs()))) {
            if (flag._creeps.head().ticksToLive % 7 == 0) return action.getSmallMove(flag);
            return undefined;
        }
        const newGoals: any[] = [];

        const needFlee = pathMode == "flee" ? 1 : 0;
        goals.forEach((e: any) => e._range = (!needFlee || !e.body) ? 1 : (e.getActiveBodyparts(RANGED_ATTACK) ? 5 : (e.getActiveBodyparts(ATTACK) ? 3 : 1)));

        const visited: any = {};
        let rangePlus = pathMode == "avoid" ? 2 : (pathMode == "flee" ? 7 : 0);
        if (creeps.length == 2 && rangePlus) rangePlus += 1; // 两人小队要多一格
        goals = goals.sort((a: any, b: any) => (b._range || 0) - (a._range || 0));
        if (creeps.length < 3) {
            for (const item of goals) { // 1-2 人模式
                if (item.pos.x == 0 || item.pos.y == 0 || item.pos.x == 49 || item.pos.y == 49) continue; // 边缘目标会卡房门
                const p = new RoomPosition(item.pos.x, item.pos.y, item.pos.roomName);
                if (!visited[p.hashCode()]) {
                    visited[p.hashCode()] = true;
                    newGoals.push({ pos: p, range: rangePlus + (item._range || 1) });
                }
            }
        } else {
            for (const item of goals) { // 4 人模式：目标四角都算一次
                if (item.pos.x == 0 || item.pos.y == 0 || item.pos.x == 49 || item.pos.y == 49) continue;
                for (const itemA of [[0, 0], [-1, 0], [0, -1], [-1, -1]]) {
                    const p = new RoomPosition(item.pos.x + itemA[0], item.pos.y + itemA[1], item.pos.roomName);
                    if (!visited[p.hashCode()]) {
                        visited[p.hashCode()] = true;
                        newGoals.push({ pos: p, range: rangePlus + (item._range || 1) });
                    }
                }
            }
        }

        const avoidHostile = (flag.memory.forceStructs) && (pathMode != "flee" && pathMode != "avoid");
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
                        pathMode ? 50 : 5
                    );
                },
                flee: pathMode == "flee",
                maxRooms: creeps.head().pos.roomName == flag.pos.roomName ? 2 : 16,
                maxOps: 6000,
            }
        );

        if (action.debugShow) {
            if (ret.path.length) HelperVisual.showPath(ret.path, "red");
        }
        if (ret.path.length == 0 || action.getNextMoveOtherCreepInTheWay(flag, ret.path.head()) !== OK) {
            action.stayAndSleepFindPath(flag);
            flag.memory.lastCalPath = Game.time;
            return undefined;
        }
        teamPathCache[flag.name] = ret.path;
        flag.memory.targetPos = ret.path.last();
        return startPos.getDirectionTo(ret.path.shift());
    },
    /**
     * 估算小队能不能被奶住（返回 true = 扛不住，需要 flee/avoid）。
     *
     * 按当前 / 下一 tick / 下两 tick 三档累计「近战集火 + 远程集火 + tower + mass 固定伤害」，
     * 再用实际治疗量模拟一遍扣血。
     */
    canHoldHeal(flag: any, tick: number): boolean {
        const creeps = flag._creeps;
        const hostileCreepsByRoom: any = {};
        const hostileTowersByRoom: any = {};
        const getHostiles = (room: any): any => hostileCreepsByRoom[room.name]
            || (hostileCreepsByRoom[room.name] = room.getHostileCreeps());
        const getTowers = (room: any): any => hostileTowersByRoom[room.name]
            || (hostileTowersByRoom[room.name] = room.getHostileStructures().filter((e: any) => e.structureType == STRUCTURE_TOWER));

        // 先算出每只爬这一 tick 会被谁打到、吃多少伤害
        creeps.forEach((creep: any) => {
            const roomHostiles = getHostiles(creep.room);
            creep._ra_touch = roomHostiles // 远程攻击
                .filter((e: any) => e.pos.inRangeTo(creep, 3 + tick) && e.getPartCnt(RANGED_ATTACK) > 0
                    && e.touchAbleNTickInRange(creep, tick, 3, 1));
            creep._atk_ra_touch = roomHostiles // 近战，或者贴脸 mass
                .filter((e: any) => e.pos.inRangeTo(creep, 1 + tick) && (e.getPartCnt(ATTACK) > 0 || e.getPartCnt(RANGED_ATTACK) > 0)
                    && e.touchAbleNTickInRange(creep, tick, 1, 1));
            let possibleMaxDmg = 0; // 被集火伤害
            creep._ra_touch.forEach((e: any) => { // ra 集火
                if (e._ra_dmg == undefined) e._ra_dmg = e.possibleRangeDamage(1, false, true);
                possibleMaxDmg += e._ra_dmg;
            });
            creep._atk_ra_touch.forEach((e: any) => { // 近战集火
                // 满血互锤双倍伤害
                if (e._atk_dmg == undefined) e._atk_dmg = e.possibleAttackDamage(1, true) * ((creep.getPartCnt(ATTACK) && creep.hits == creep.hitsMax) ? 1 : 2);
                possibleMaxDmg += e._atk_dmg;
            });

            let towerDmg = 0;
            const towers = getTowers(creep.room);
            if (towers.find((e: any) => e.store[RESOURCE_ENERGY] >= 10)) {
                towerDmg = towers.map((e: any) => e.getDamageTo(creep)).sum();
            }

            creep._fixed_dmg = 0; // 固定伤害（只有被 mass 才有）
            creep._tower_dmg = towerDmg; // 塔伤
            creep._fired_dmg = possibleMaxDmg; // 被集火伤害
        });

        let uniqueAllDamage = 0; // 被火集的伤害合计
        // mass 伤害计算
        _.uniq(creeps.map((creep: any) => creep._atk_ra_touch).flat()).filter((e: any) => e.getPartCnt(RANGED_ATTACK) > 0).forEach((e: any) => {
            if (e._ra_dmg == undefined) e._ra_dmg = e.possibleRangeDamage(1, false, true);
            if (e._atk_dmg == undefined) e._atk_dmg = e.possibleRangeDamage(1, false, true);
            uniqueAllDamage += e._atk_dmg; // 被 atk 集火
            creeps.forEach((o: any) => o._fixed_dmg += o.pos.getRangeTo(e) <= 1 ? 1 : 0.4); // 近身按 mass 处理
        });
        _.uniq(creeps.map((creep: any) => creep._ra_touch).flat()).forEach((e: any) => { // 被 ra 集火
            if (e._ra_dmg == undefined) e._ra_dmg = e.possibleRangeDamage(1, false, true);
            uniqueAllDamage += e._ra_dmg;
        });

        // 第一次被打的最大值
        creeps.forEach((creep: any) => {
            const maxDamage = creep._fixed_dmg + creep._tower_dmg + creep._fired_dmg; // 最大受到的火集伤害
            creep._need_heal_dmg = creep.hitsMax - creep.hits + creep.possibleDamageHeedRealHeal(maxDamage, true); // 假设被集火后真正掉了多少血
            creep._showDamage = creep._need_heal_dmg;
            creep._showDamageTick = tick;
        });
        // 尝试奶回来
        creeps.forEach((healer: any) => { healer._heal_be_attack = healer.possibleHealDamage(1, false, healer.hits); });
        creeps.forEach((healer: any) => {
            const near = creeps.filter((e: any) => e.pos.isNearTo(healer));
            if (!near.length) return;
            const needHeal = near.maxBy((e: any) => e._need_heal_dmg); // 当前 tick 最需要奶的
            if (needHeal._need_heal_dmg > 0) {
                healer.heal(needHeal);
                needHeal._need_heal_dmg -= healer._heal_be_attack; // 打残后奶回来的
                if (needHeal._need_heal_dmg < 0) needHeal._need_heal_dmg = 0;
            }
        });

        // 第二 tick 被打时的需求
        creeps.forEach((creep: any) => {
            const maxDamage = creep._fixed_dmg + creep._tower_dmg + creep._fired_dmg; // 最大受到的火集伤害
            creep._need_heal_dmg_2t = creep._need_heal_dmg + creep.hitsMax - creep.hits + creep.possibleDamageHeedRealHeal(maxDamage, creep.hits + creep._need_heal_dmg);
        });

        // 第二 tick 的奶量（按自己掉血后的有效治疗）
        creeps.forEach((healer: any) => { healer._heal_be_attack_2t = healer.possibleHealDamage(1, false, healer.hits - healer._need_heal_dmg); });
        const firedHealer = creeps.maxBy((healer: any) => healer._heal_be_attack_2t - healer._heal_be_attack); // 被火集减少最多奶量的那个
        firedHealer._heal_be_attack = firedHealer._heal_be_attack_2t;
        creeps.forEach((healer: any) => {
            const needHeal = creeps.maxBy((e: any) => e._need_heal_dmg_2t);
            if (needHeal._need_heal_dmg_2t > 0) {
                needHeal._need_heal_dmg_2t -= healer._heal_be_attack; // 打残后奶回来的
                if (needHeal._need_heal_dmg_2t < 0) needHeal._need_heal_dmg_2t = 0;
            }
        });

        const allHealDmg = creeps.map((creep: any) => creep._heal_be_attack).sum();
        return creeps.map((creep: any) => creep._need_heal_dmg_2t).sum() / 2 + creeps.map((creep: any) => creep._fixed_dmg).sum() > allHealDmg // 现在的伤害能不能奶回来
            || creeps.find((creep: any) => creep.possibleHealHoldRealDamage(allHealDmg, creep.hitsMax - creep.hits - (creep._need_heal_dmg_2t + creep._fixed_dmg)) < creep._fixed_dmg + creep._tower_dmg + creep._fired_dmg); // 之后被打能不能奶回来
    },

    /**
     * 自动选目标攻击：远程集火/贴脸 mass、近战平 A、工兵拆建筑，并顺带调用自家塔。
     * @param list 候选目标（已经过滤过自己，可能含建筑和爬）
     */
    autoAttack(flag: any, creep: any, list: any[]): void {
        const posHashSet = _.values(flag._targets_select).map((e: any) => e.pos.hashCode()).toSet();
        const tmpList = list.filter((e: any) => (posHashSet.has(e.pos.hashCode()) || e.name) // 优先打 select 过的
            && (e.structureType == STRUCTURE_RAMPART || !e.pos.coverRampart()) && e.hits); // 过滤掉打不到的建筑
        list = tmpList.length ? tmpList : list.filter((e: any) => (e.structureType == STRUCTURE_RAMPART || !e.pos.coverRampart()) && e.hits);
        if (creep.getActiveBodyparts(RANGED_ATTACK)) {
            const target = list.filter((e: any) => e.pos.getRangeTo(creep) <= 3).sort((a: any, b: any) => a.hits - b.hits).head();
            if (target && !creep._usingRangeAttack) {
                creep._usingRangeAttack = true;
                flag._attackingTarget = target;

                if (!list.find((e: any) => !e.structureType) &&
                    list.filter((e: any) => e.owner)
                        .map((e: any) => creep.pos.getRangeTo(e)).map((r: number) => r <= 1 ? 10 : (r == 2 ? 4 : (r == 3 ? 1 : 0)))
                        .sum() > 10) { // 只找到建筑且收益高于 ra 时，只用 mass
                    creep.rangedMassAttack(); // 贴脸 mass
                } else if (!target.owner || creep.pos.getRangeTo(target) > 1) // rampart 里的不能 mass
                    creep.rangedAttack(target); // 远程集火
                else
                    creep.rangedMassAttack(); // 贴脸 mass
            }
        }
        if (creep._usingHeal) return; // 执行过治疗就没法再攻击
        if (creep.getActiveBodyparts(ATTACK)) {
            list.filter((e: any) => e.pos.getRangeTo(creep) <= 1).sort((a: any, b: any) => a.hits - b.hits).find((target: any): boolean => {
                const attackBack = (target.body && target.possibleAttackDamage(1, true)) || 0;
                if (!creep._usingAttack && creep.possibleDamageHeedRealHeal(attackBack * 2, true) < creep.hits) { // 打得过才锤人
                    flag._attackingTarget = target;
                    creep.attack(target);
                    return creep._usingAttack = true;
                }
                return false;
            });
        }
        if (creep.getActiveBodyparts(WORK)) {
            const target = list.filter((e: any) => e.structureType && e.pos.getRangeTo(creep) <= 1).sort((a: any, b: any) => a.hits - b.hits).head();
            if (target) {
                creep._usingAttack = true;
                flag._attackingTarget = target;
                creep.dismantle(target); // WORK 的优先级比 ATTACK 高
            }
            if (!flag._attackingTarget) {
                flag._attackingTarget = list.filter((e: any) => e.pos.getRangeTo(creep) <= 1).sort((a: any, b: any) => a.hits - b.hits).head();
            }
        }
        if (flag._attackingTarget && flag._creeps.head().room.my) {
            flag._creeps.head().room.tower.filter((e: any) => !e._used).forEach((e: any) => {
                e.attack(flag._attackingTarget);
                e._used = true;
            });
        }
    },

    /** 4 人满血方阵、2 个近战手，且周围只有 1 个不在 rampart 里的近战敌人时，可以正面反打。 */
    antiAttackAble(flag: any): boolean {
        if (flag._creeps.length != 4) return false;
        if (flag._creeps.find((e: any) => e.pos.isBorder())) return false;
        const attacker = flag._creeps.filter((e: any) => e.getActiveBodyparts(ATTACK));
        if (attacker.length != 2) return false;
        if (flag._creeps.find((e: any) => e.hits != e.hitsMax)) return false;
        const hostile_all = attacker[0].pos.findInRange(FIND_HOSTILE_CREEPS, 4).filter((e: any) => e.getActiveBodyparts(ATTACK) || e.getActiveBodyparts(RANGED_ATTACK));
        const hostile_attacker = hostile_all.filter((e: any) => e.getActiveBodyparts(ATTACK) && attacker.every((a: any) => e.pos.inRangeTo(a, 3)));
        if (hostile_attacker.length != 1) return false;
        if (hostile_attacker[0].pos.findInRange(FIND_HOSTILE_STRUCTURES, 2, { filter: (e: any) => e.structureType == STRUCTURE_RAMPART }).length) return false;
        return true;
    },

    /** 每只爬就近打 3 格内、不在 rampart 里的敌人（含 power creep）。 */
    attackCreepsTeam(flag: any): any {
        const creeps = flag._creeps;
        if (!creeps) return false;
        creeps.forEach((e: any) => {
            const targetCreepList: any[] = []; // 可以打的
            e.pos.findInRange(FIND_HOSTILE_CREEPS, 3).concat(e.pos.findInRange(FIND_HOSTILE_POWER_CREEPS, 3)).filter((c: any) => {
                const checkRam = c.pos.lookFor(LOOK_STRUCTURES).find((s: any) => s.structureType == STRUCTURE_RAMPART);
                if (!checkRam) targetCreepList.push(c);
            });
            action.autoAttack(flag, e, targetCreepList);
        });
    },

    /** 不在自家房间时顺手拆 3 格内建筑（按伤害从高到低排序后依次处理）。 */
    attackStructureTeam(flag: any): any {
        const creeps = action.sortTeamByDamage(flag._creeps).reverse();
        if (!creeps) return false;
        creeps.forEach((e: any) => {
            if (!e.room.my) action.autoAttack(flag, e, e.pos.findInRange(FIND_STRUCTURES, 3).filter((s: any) => s.hits));
        });
    },

    /** 队里没有任何能输出伤害的部件（WORK / ATTACK）时返回 true。 */
    checkRanged(flag: any): boolean {
        return !flag._creeps.find((e: any) => e.getPartCnt(WORK) + e.getPartCnt(ATTACK));
    },

    /**
     * 每 tick 最多清一次寻路缓存里已删除的旗。
     * 原实现用 `Game.__clearPathCache` 做一次性门闩且从不复位，缓存只增不减（一次性队旗会一直堆积）。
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

    /** 方阵排队：贴不上就先跟后一只；散太开时按 ticksToLive 相位交替追旗 / 追队。 */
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
        } else if (!(creeps.head().pos.crossRoomGetRangeTo(creeps[1]) > 2)) {
            creeps.head().moveTo(creeps[1]);
            for (let i = 1; i < creeps.length; i++) { creeps[i].moveTo(creeps[i - 1]); }
        } else {
            if (creeps.head().ticksToLive % 3 == 0) creeps.head().moveTo(flag);
            else if (creeps.head().ticksToLive % 3 == 1) creeps.head().moveTo(creeps[1]);
            const range = creeps.head().pos.crossRoomGetRangeTo(creeps[1]);
            for (let i = 1; i < creeps.length; i++) { if (creeps[i].pos.crossRoomGetRangeTo(creeps[i - 1]) >= range) creeps[i].moveTo(creeps[i - 1]); }
        }
        if (action.team4checkSquarePos(flag)) return true;
        return !action.team4reSquarePos(flag);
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
    /**
     * 主动治疗/回避评估：算出整队可奶量 _canHeal，按模式决定 flee / avoid。
     * rash 只算当前伤害，普通模式依次算下 2 tick（avoid）与下 1 tick（flee）。
     */
    autoHealTeamActive(flag: any): any {
        const allHeal = flag._creeps.filter((e: any) => e.body).map((e: any) => e.possibleHealDamage()).sum();
        flag._canHeal = flag._creeps.map((e: any) => e.possibleHealHoldRealDamage(allHeal) - (e.hitsMax - e.hits)).minBy((e: any) => e);

        const originPos = action.getOriginPos(flag);
        if (originPos) HelperVisual.showText(originPos.roomName, Math.ceil(flag._canHeal), { x: originPos.x + 0.5, y: originPos.y + 0.15 }, "cyan", 0.3);

        if (action.antiAttackAble(flag) || flag.memory.mode == 'rash') action.canHoldHeal(flag, 0);
        else if (flag.memory.mode == 'flee') {
            action.canHoldHeal(flag, 0);
            flag._needFlee = 'flee';
        } else {
            flag._needAvoid = action.canHoldHeal(flag, 2); // 下 2 tick 的行动可能受到伤害
            if (flag._needAvoid) flag._needFlee = action.canHoldHeal(flag, 1); // 下 1 tick 的行动可能受到伤害
            if (flag._needFlee) action.canHoldHeal(flag, 0); // 当前需要治疗的情况
        }

        flag._creeps.forEach((creep: any) => {
            const color = creep._showDamageTick == 1 ? "red" : "#b39800";
            if (creep._showDamageTick !== undefined)
                HelperVisual.showText(creep.pos.roomName, Math.ceil(creep._showDamage), { x: creep.pos.x, y: creep.pos.y - 0.45 }, color, 0.3);
        });

        if (flag._needFlee) HelperVisual.showText(flag._creeps.head().room.name, "flee", { x: flag._creeps.head().pos.x, y: flag._creeps.head().pos.y - 0.25 }, "blue", 0.3);
        else if (flag._needAvoid) HelperVisual.showText(flag._creeps.head().room.name, "avoid", { x: flag._creeps.head().pos.x, y: flag._creeps.head().pos.y - 0.25 }, "blue", 0.3);
        return flag._needFlee;
    },

    /** 先打爬，再拆建筑。 */
    autoAttackTeam(flag: any): void {
        action.attackCreepsTeam(flag);
        action.attackStructureTeam(flag);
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
        if (isNear && flag._creeps.length == 2) {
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
            for (let t = 0; t < creeps.length; t++) {
                offset = _.shuffle(offset);
                const pos = creeps[t].pos;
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
        if (!flag._direction && flag._creeps.length == 2) {
            if (flag._creeps[1].pos.isBorder() && flag._creeps[0].pos.isNearTo(flag._creeps[1]))
                flag._creeps[1].moveOuterBorder(flag._creeps[0]);
        }
        if (!flag._direction) return false; // 没有方向不走
        if (flag._creeps.length >= 3 && flag._creeps.find((e: any) => e.pos.isBorder() && e.pos.getDirectPos(flag._direction).roomName != e.pos.roomName)) return false; // 下一步要跨房的不走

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
        if (flag._targets_select) flag._targets = flag._targets_select; // 旗标已经带进来了
        if (flag._needFlee) flag.memory.lastFleeTime = Game.time;
        const forceSpawn = flag.memory.lastFleeTime + 50 < Game.time;

        if (flag._support_hostile && flag._support_hostile.length && flag.memory.mode == 'attack') flag._targets = flag._support_hostile;

        if (!flag._targets) {
            const room = Game.rooms[flag.pos.roomName];
            const out: any[] = [];
            const forceStructs = flag._creeps && flag._creeps.find((e: any) => e.getActiveBodyparts(WORK)); // 工兵不打人

            if (room) {
                if (!room.my) out.push(...room.find(FIND_STRUCTURES).filter((e: any) => e.hits && (forceSpawn ? e.structureType == STRUCTURE_SPAWN : true)));
                if (!forceStructs && !flag.memory.forceStructs) {
                    out.push(...room.find(FIND_HOSTILE_POWER_CREEPS));
                    out.push(...room.find(FIND_HOSTILE_CREEPS));
                }
            }
            if (out.length == 0) out.push(flag);
            flag._targets = out;
        }
    },

    /** 选定本次寻路的目标点 _targetPos：优先正在打的目标，7 格内才锁定。 */
    targetFocus(flag: any): void {
        const originPos = action.getOriginPos(flag);
        let targetPos: any = undefined;
        if (flag._targets) {
            const target = flag._attackingTarget ? flag._attackingTarget : originPos.findClosestByRange(flag._targets || []);
            if (flag.memory.findTarget) flag.memory.findTarget--;
            if (target && originPos.getRangeTo(target.pos.x + 0.5, target.pos.y + 0.5) < 7) {
                flag.memory.targetPos = target.pos;
                if (!target.structureType && target.name != flag.name
                    && teamPathCache[flag.name] && teamPathCache[flag.name].length > 5) {
                    teamPathCache[flag.name] = teamPathCache[flag.name].take(5); // 只留前 5 步，避免绕远
                    flag.memory.lastCalPath = 0; // 取消寻路休眠
                }
                flag.memory.findTarget = 3;
            } else if (flag.memory.findTarget && flag.memory.lastCalPath && flag._creeps.map((e: any) => e.pos.roomName).toSet().size == 1) { // 没找到就马上换下一个目标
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
            if (pathMode == "avoid") {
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
        if (pathMode == "avoid") {
            flag._direction = action.getTeamPathDirection(flag, flag._targets, pathMode);
            if (!flag._direction && !action.checkRanged(flag)) flag._direction = action.getTeamPathDirection(flag, flag._targets, "flee");
        }
        else flag._direction = action.getTeamPathDirection(flag, flag._targets, pathMode);
        if (flag._direction) action.moveByDirection(flag);
    },
};

/**
 * 小队孵化管理（粒度：小队）。旗名 `spawnTeam_{roomName}_{index}`，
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
        // carrier 数量不足 spawnList+1 时先补一个搬运，仍然不够就本 tick 不派战斗单位
        if (room.creeps("carrier", false).filter((e: any) => (e.ticksToLive || 1500) > 150).length < list.length + 1) {
            if (room.creeps("carrier").filter((e: any) => (e.ticksToLive || 1500) > 150).length >= 1)
                StationHive.trySpawn(room, room.name, StationCarry.getCarrierBodyConfig(room), "carrier", []);
        }
        if (room.creeps("carrier", false).filter((e: any) => (e.ticksToLive || 1500) > 150).length < list.length + 1)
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
        if (flag._creeps) flag._creeps = flag._creeps.filter((e: any) => e.lastTask().regFun == "registerFlag1t");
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
        if (creeps.length == 1) ManageTeam.execTeam2(flag);
        else if (creeps.length == 2) ManageTeam.execTeam2(flag);
        else if (creeps.length > 2) ManageTeam.execTeam4(flag);
    },

    /** 2 人队：line 模式排队，没贴上先靠拢，贴上后集火并前进。 */
    execTeam2(flag: any): void {
        if (flag.memory.mode == "line") {
            if (flag._creeps.length == 2) action.team4together(flag);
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

        if (flag.memory.mode == "line") {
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
    action: action,
    ManageTeam: ManageTeam,
    SpawnTeam: SpawnTeam,
};
global.WarTeamCore = WarTeamCore;

export { warMap, SpawnTeam, ManageTeam, WarTeamCore };

