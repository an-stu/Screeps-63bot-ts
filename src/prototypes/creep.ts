/**
 * Creep 扩展（原 modules/prototype_creep.js）：任务栈、通用动作与战斗数值估算。
 *
 * 任务栈约定：`creep.memory.tasks` 是一个“任务对象数组”，数组最后一个元素是
 * 当前正在执行的任务；每个任务带 `taskName`（对应 Creep.prototype 上的处理函数）
 * 与 `regFun`（初始化时批量注册的处理函数名）。popTask 只弹栈，execLastTask 执行
 * 新的栈顶。
 *
 * 模块加载时还会包裹 Room.prototype.find / lookForAt / lookForAtArea，
 * 让敌对查找自动排除白名单玩家。
 */

/** 友军名单（打野/防守判定用）。 */
const whiteList = new Set<string>([
    "6g3y",
    "wangyin316",
    "ANATKH",
    "XANFLORP",
    "joe95_1",
    "joe95",
    "Welmen",
]);

/** 当前白名单（保持函数形式，方便以后改成动态配置）。 */
function getWhitelist(): Set<string> {
    return whiteList;
}

/** 敌我判定的公共工具：由 owner.username 与 my 决定。 */
function isFriend(o: any): boolean {
    return getWhitelist().has(o.owner.username) && !o.my;
}

function isHostile(o: any): boolean {
    return !getWhitelist().has(o.owner.username) && !o.my;
}

// ---- 白名单过滤：包装 Room.find / lookForAt / lookForAtArea ----
// 包裹 Room 的查找方法，让敌对查找自动排除白名单玩家。

const originFind = Room.prototype.find;
(Room.prototype as any).find = function (this: Room, type: any, opts?: any): any {
    const result = (originFind as any).call(this, type, opts);
    if (type === FIND_HOSTILE_CREEPS
        || type === FIND_HOSTILE_CONSTRUCTION_SITES
        || type === FIND_HOSTILE_POWER_CREEPS
        || type === FIND_HOSTILE_SPAWNS
        || type === FIND_HOSTILE_STRUCTURES) {
        return _.filter(result, (o: any) => !getWhitelist().has(o.owner.username));
    }
    return result;
};

/** LOOK_FRIEND / LOOK_HOSTILE 过滤后的 lookForAt。 */
const originLookForAt: any = Room.prototype.lookForAt;
(Room.prototype as any).lookForAt = function (this: Room, type: any, firstArg: any, secondArg: any): any {
    if (type === "LOOK_FRIEND") {
        const result = originLookForAt.call(this, LOOK_CREEPS, firstArg, secondArg);
        return _.filter(result, isFriend);
    }
    if (type === "LOOK_HOSTILE") {
        const result = originLookForAt.call(this, LOOK_CREEPS, firstArg, secondArg);
        return _.filter(result, isHostile);
    }
    return originLookForAt.call(this, type, firstArg, secondArg);
};

/** 区域查找结果按友军过滤（asArray=false 时是 {x:{y:[obj]}} 结构）。 */
function solveArea(result: any, asArray: boolean): any {
    if (!asArray) {
        for (const i in result) {
            const temp = result[i];
            for (const j in temp) {
                let tmp = temp[j];
                if (tmp) tmp = _.filter(tmp, (o: any) => getWhitelist().has(o.owner.username) && !o.my);
                if (tmp.length === 0) temp[i] = undefined;
                else temp[i] = tmp;
            }
        }
        return result;
    }
    return _.filter(result, (o: any) => getWhitelist().has(o.creep.owner.username) && !o.creep.my);
}

const originLookForAtArea: any = Room.prototype.lookForAtArea;
(Room.prototype as any).lookForAtArea = function (this: Room, type: any, top: number, left: number, bottom: number, right: number, asArray?: boolean): any {
    if (type === "LOOK_FRIEND") {
        const result = originLookForAtArea.call(this, LOOK_CREEPS, top, left, bottom, right, asArray);
        return solveArea(result, !!asArray);
    }
    if (type === "LOOK_HOSTILE") {
        const result = originLookForAtArea.call(this, LOOK_CREEPS, top, left, bottom, right, asArray);
        return solveArea(result, !!asArray);
    }
    return originLookForAtArea.call(this, type, top, left, bottom, right, asArray);
};

/** 资源搬运优先级（越靠前越优先搬走，用于清仓/卖货）。 */
global.RES_PRIORITY_LIST = [
    "device", "machine", "essence", "organism", "circuit", "hydraulics", "emanation", "organoid",
    "microchip", "frame", "spirit", "muscle", "transistor", "fixtures", "extract", "tissue", "switch",
    "tube", "concentrate", "phlegm", "silicon", "metal", "mist", "biomass", "wire", "alloy",
    "condensate", "cell", "liquid", "crystal", "composite", "XUHO2", "XZHO2", "XKHO2", "XLHO2",
    "XGHO2", "XUH2O", "XZH2O", "XKH2O", "XLH2O", "XGH2O", "UHO2", "ZHO2", "KHO2", "LHO2",
    "GHO2", "UH2O", "ZH2O", "KH2O", "LH2O", "GH2O", "power", "utrium_bar", "purifier",
    "reductant", "lemergium_bar", "keanium_bar", "zynthium_bar", "oxidant", "ghodium_melt",
    "battery", "OH", "UO", "ZO", "KO", "LO", "GO", "UH", "ZH", "KH", "LH", "GH", "U", "L",
    "K", "Z", "X", "O", "H", "G", "ops", "energy",
];
global.RES_PRIORITY_MAP = {};
for (let i = 0; i < global.RES_PRIORITY_LIST.length; i++) {
    global.RES_PRIORITY_MAP[global.RES_PRIORITY_LIST[i]] = global.RES_PRIORITY_LIST.length - i;
}

/** 在 creep 上方显示首个任务名。 */
Creep.prototype.sayHeadTask = function (this: any): void {
    const head = this.memory.tasks[0];
    if (head) HelperVisual.showText(this, head.taskName);
};

/** 在 creep 上方显示当前（最后一个）任务名。 */
Creep.prototype.sayLastTask = function (this: any): void {
    const tasks = this.memory.tasks;
    const head = tasks[tasks.length - 1];
    if (head) HelperVisual.showText(this, head.taskName);
};

/** 依次执行任务栈里每个任务的注册函数（regFun）。 */
Creep.prototype.execRegFun = function (this: any): void {
    const memory = this.memory;
    const tasks = memory && memory.tasks;
    if (!tasks || !tasks.length) return;
    for (const task of tasks) {
        if (task && task.regFun && typeof this[task.regFun] == "function") {
            this[task.regFun]();
        }
    }
};

/** 弹出栈顶任务（不执行下一条）。 */
Creep.prototype.popTask = function (this: any): any {
    this.memory.tasks.pop();
    return this;
};

/** 栈顶（当前正在执行）任务。 */
Creep.prototype.lastTask = function (this: any): any {
    const tasks = this.memory.tasks;
    return tasks[tasks.length - 1];
};

/** 栈底（最先入栈）任务。 */
Creep.prototype.headTask = function (this: any): any {
    return this.memory.tasks[0];
};

/** 栈顶任务的目标对象（id 解析）。 */
Creep.prototype.lastTaskObj = function (this: any): any {
    const tasks = this.memory.tasks;
    const last = tasks[tasks.length - 1];
    if (last) return Game.getObjectById(last.id);
    return undefined;
};

/** 栈底任务的目标对象（id 解析）。 */
Creep.prototype.headTaskObj = function (this: any): any {
    const head = this.memory.tasks[0];
    if (head) return Game.getObjectById(head.id);
    return undefined;
};

/** 栈顶任务对应的旗帜。 */
Creep.prototype.headTaskFlag = function (this: any): any {
    const head = this.memory.tasks[0];
    if (head) return Game.flags[head.id] || Game.flags[head.flagName];
    return undefined;
};

/** 压入任务；支持单个任务或任务数组，空任务忽略。 */
Creep.prototype.addTask = function (this: any, task: any): any {
    if (!task) return this;
    if (task.taskName) {
        this.memory.tasks.push(task);
    } else if (Array.isArray(task)) {
        for (const t of task) this.addTask(t);
    }
    return this;
};

/** 压任务并立即执行。 */
Creep.prototype.addTaskAndExec = function (this: any, task: any): any {
    this.addTask(task);
    this.execLastTask();
    return this;
};

/**
 * 一条任务链在一个 tick 内最多展开多少层。
 *
 * 任务处理器之间会互相「弹掉自己、执行下一条」（`popTask(); execLastTask();`），
 * 而另一条链会反过来「加一条任务、立刻执行」（`addTask(x); return this.execLastTask();`）。
 * 两者撞在一起就是**互相递归**：实测 `carryRes` ↔ `fillHive` 死循环
 * （RangeError: Maximum call stack size exceeded，线上 37 次、CPU 均值 32.96、桶从 3280 掉到 73）。
 * 触发条件：某个**零 CARRY 容量**的爬拿到 `fillHive` —— 它在 `carryRes` 里
 * `storeFull()` 恒真（`getFreeCapacity() <= 0` 对 0 容量成立），于是弹回
 * `fillHive`，`fillHive` 看 storage 有能量又加一条 `carryRes`……无限。
 *
 * 正常任务链一次 tick 最多展开两三层，10 层足够宽裕；撞上限就停下，并把现场
 * 节流记到 Memory._taskChainDeep 与日志，避免整个 tick 崩在栈溢出上。
 */
const TASK_EXEC_MAX_DEPTH = 10;

/** 执行当前（栈顶）任务；带递归深度保护与断环。 */
Creep.prototype.execLastTask = function (this: any): any {
    const memory = this.memory;
    const depth = (this._taskExecDepth || 0) + 1;
    if (depth > TASK_EXEC_MAX_DEPTH) {
        this._taskExecDepth = 0;
        // 先记录现场再做全局节流：过去这里是每只爬每次溢出都打一行，
        // 一个卡死的循环能把控制台刷满；现在每 100 tick 最多一条，同时把
        // role/任务链写进 Memory._taskChainDeep 供定位。
        const tasks = memory.tasks || [];
        const chain = tasks.map((t: any) => t.taskName).join(">");
        let rec = Memory._taskChainDeep;
        if (!rec || !rec.samples) rec = Memory._taskChainDeep = { samples: {} };
        if (rec.tick !== Game.time) { rec.tick = Game.time; rec.tickCount = 0; }
        rec.count = (rec.count || 0) + 1;
        if (rec.tickCount++ < 50) {
            const role = memory.role || "?";
            rec.roles = rec.roles || {};
            rec.roles[role] = (rec.roles[role] || 0) + 1;
            const key = role + "|" + chain;
            let s = rec.samples[key];
            if (!s && Object.keys(rec.samples).length < 20) {
                s = rec.samples[key] = {
                    role, chain: chain.slice(0, 300), name: this.name,
                    room: this.room && this.room.name, n: 0, first: Game.time,
                };
            }
            if (s) {
                s.n++;
                s.last = Game.time;
                s.name = this.name;
                s.room = this.room && this.room.name;
            }
        }
        if (!rec.lastLog || Game.time - rec.lastLog >= 100) {
            rec.lastLog = Game.time;
            if (global.log) log("task chain too deep", this.name, memory.role, chain);
        }
        // 通用断环：能在一 tick 里递归超过 10 层的任务链已经是病态循环，
        // 直接弹掉栈顶打断它；连续 3 tick 还在超深说明每次都会重新长出来，
        // 清空该爬的任务链，交给 station/strategy 下个 pass 重新派活。
        const prev = memory._taskDeep;
        const streak = prev && prev.tick === Game.time - 1 ? (prev.streak || 0) + 1 : 1;
        if (streak >= 3) {
            memory.tasks = [];
            memory._taskDeep = { tick: Game.time, streak: 0, cleared: chain.slice(0, 200) };
        } else {
            if (memory.tasks && memory.tasks.length) memory.tasks.pop();
            memory._taskDeep = { tick: Game.time, streak };
        }
        return this;
    }
    this._taskExecDepth = depth;
    try {
        // 任意己方房间被武装入侵时，平民撤进 rampart 核心区、worker 在区内修墙。
        if (depth === 1 && global.StationDefense
            && StationDefense.safeZoneTick && StationDefense.safeZoneTick(this)) return this;
        if (depth === 1 && global.StationSources
            && StationSources.outerHostileSafetyFlee
            && StationSources.outerHostileSafetyFlee(this)) return this;
        // 搬运爬每 tick 顺手捡当前格墓碑/大掉落能量（不绕路）；捡到后已压好回程任务，下面照常执行本 tick 移动。
        if (depth === 1 && (memory.role === "outerHarvestEnergyCarrier" || memory.role === "carrier")
            && (global.StationCarry as any)?.scavengeCurrentEnergy) {
            (global.StationCarry as any).scavengeCurrentEnergy(this);
        }
        if (depth === 1 && memory.role === "worker" && this.room.name === memory.roomName
            && this.room.memory?.downgradeReserveTicks && global.StrategyBuildCrossShard?.reserveUpgrade?.(this)) return this;
        // One nearby creep re-signs each owned controller after a sign-set update.
        // StationUpgrade caches the selected signer per room, so the other creeps
        // only pay for a couple of property checks after the room is signed.
        const room = this.room;
        if (global.StationUpgrade && room.my && room.controller
            && room._controllerSignSettledTick !== Game.time
            && StationUpgrade.trySignController(this)) return this;
        if (memory.tasks.length) {
            const taskName = memory.tasks.last().taskName;
            // A bootstrap deployment can deliberately omit optional task modules.
            // Leave such a task intact for a later module restore, but never turn it
            // into an exception on every tick.
            if (typeof this[taskName] == "function") this[taskName]();
        }
        // Check after the whole stack unwinds: some handlers pop their last
        // task without recursing. A completed delivery can step aside this
        // tick, while the next real task's movement must take precedence.
        if (depth === 1) {
            // Ordinary in-zone tasks may toggle dontPullMe themselves. Reassert
            // the civilian lock after the whole task chain, before another
            // creep's BetterMove pass can try to push/pull this one.
            if (global.StationDefense && StationDefense.safeZoneForCreep) {
                StationDefense.safeZoneForCreep(this);
            }
            const current = this.memory;
            const idle = current.tasks.length === 0;
            if ((idle || current.dontPullMe)
                && (current.role === "carrier" || current.role === "outerHarvestEnergyCarrier")
                && global.StationUpgrade) StationUpgrade.clearCarrierTraffic?.(this);
            if (idle && current.dontPullMe) current.dontPullMe = false;
        }
    } finally {
        this._taskExecDepth = depth - 1;
    }
    return this;
};

// 旧版 raL1 视野哨角色（strategy_raL1Watch 已退役）的兼容清理：
// 只弹出该角色遗留的 raL1Watch 任务；其它侦察/任务不动。
(Creep.prototype as any).raL1Watch = function retireLegacyRaL1WatchTask(this: any): any {
    if (!this.memory || this.memory.role !== "raL1Watch") return this;
    const task = this.lastTask();
    if (task && task.taskName === "raL1Watch") this.popTask();
    return this;
};

/** 是否有空闲（任务栈为空）。 */
Creep.prototype.isFree = function (this: any): boolean {
    return !this.memory.tasks.length;
};

/** 身上某部件的数量（自己人或野外 creep 分别缓存在 memory/实例上）。 */
Creep.prototype.getPartCnt = function (this: any, bodyPart: string): number {
    if (this.my) {
        const name = bodyPart + "+";
        if (this.memory[name] === undefined) {
            this.memory[name] = this.body.filter((e: any) => e.type === bodyPart).length;
        }
        return this.memory[name];
    }
    const name = bodyPart + "+";
    if (this[name] === undefined) {
        this[name] = this.body.filter((e: any) => e.type === bodyPart).length;
    }
    return this[name];
};

/** 未强化的某部件数量。 */
Creep.prototype.getUnBoostPartCnt = function (this: any, bodyPart: string): number {
    return this.body.filter((e: any) => e.type === bodyPart && !e.boost).length;
};

/** 走到目标（默认走栈顶任务目标），支持纯坐标任务。 */
Creep.prototype.goTo = function (this: any, obj?: any): void {
    if (!obj) obj = this.lastTask();
    if (!obj) return;
    let target: RoomPosition | undefined;
    if (obj.pos) target = obj.pos;
    else if (Number.isInteger(obj.x) && Number.isInteger(obj.y)) target = new RoomPosition(obj.x, obj.y, obj.roomName);
    if (!target) return;
    if (Game.shard?.name === "shard3") {
        const key = `${target.roomName}:${target.x},${target.y}`;
        const blocked = this.memory?._goToNoPath;
        if (blocked && blocked.key === key && blocked.until > Game.time) return;
        const opts: MoveToOpts = {
            reusePath: Game.cpu.bucket < 5000 ? 30 : 20,
            ignoreCreeps: true,
        };
        if (Game.cpu.bucket >= 8000) opts.visualizePathStyle = { stroke: "#ff0374" };
        const code = this.moveTo(target, opts);
        if (code === ERR_NO_PATH && this.memory) {
            const strikes = (blocked && blocked.key === key ? (blocked.strikes || 1) + 1 : 1);
            const delay = Math.min(60, 15 * Math.pow(2, strikes - 1));
            this.memory._goToNoPath = { key, strikes, until: Game.time + delay };
        } else if (blocked && blocked.key === key) {
            delete this.memory._goToNoPath;
        }
        return;
    }
    this.moveTo(target, { visualizePathStyle: { stroke: "#ff0374" } });
};

/** 侦察兵：到达目标房后刷新情报并自杀，没情报时先去刷新。 */
Creep.prototype.scouterToRoom = function (this: any): any {
    const target = this.lastTask().roomName;
    const room = this.room;
    const needsIntel = !Memory.rooms[room.name]?.[StationSources.stationName];
    if (room.name === target) {
        if (needsIntel) ManagerRooms.refreshRoom(room);
        // 撤退探头到场：用当前视野确认 Invader 是否已完全消失；只有在已有
        // 撤退状态时才回写，避免普通侦察任务无端创建外矿撤退标记。
        if (global.StationSources && StationSources.outerRetreatState
            && StationSources.outerRetreatState(room.name)
            && StationSources.outerRetreatCheck) {
            StationSources.outerRetreatCheck(room);
        }
        return this.suicide();
    }
    if (needsIntel) return ManagerRooms.refreshRoom(room);
    return this.goTo(new RoomPosition(25, 25, target));
};

/** 远距离占房通道：把移动/复核/占领交给 StrategyClaim.travelClaim。 */
Creep.prototype.claimRoute = function (this: any): any {
    return StrategyClaim.travelClaim(this);
};

// 不可修改的空 costMatrix（无视野房间的 roomCallback 返回值）。
const emptyCostMatrix = new PathFinder.CostMatrix();

/**
 * 占领房间：走到 controller 后 claim；失败（被别人占了）则 attack 掉再 claim，
 * 成功后写跨片援建配置并弹栈。
 */
Creep.prototype.claimRoom = function (this: any): void {
    const task = this.lastTask();
    let obj = task;
    const flagName = obj.id;
    if (!obj.roomName && !obj.pos) {
        obj = Game.flags[obj.id];
    }
    if (!this.pos.isNearTo(this.room.controller)) this.autoHeal(this);
    if (!obj) return;
    if (this.room.name === (obj.roomName || obj.pos.roomName)) {
        if (!this.room.my) {
            if (this.claimController(this.room.controller) !== OK) {
                this.goTo(this.room.controller);
                if (this.room.controller.pos.isNearTo(this)) {
                    if (this.attackController(this.room.controller) === OK) {
                        if (this.ticksToLive > 350 && this.mainRoom()) {
                            this.popTask();
                            this.addTask([UtilsTask.taskData("recycleCreep")]);
                        } else {
                            this.suicide();
                        }
                    }
                    if (!this.memory.signed && this.signController(this.room.controller, "I want this room") === OK) {
                        this.memory.signed = true;
                    }
                }
            }
        } else if (this.room.my) {
            // 先看到控制器确实属于自己，再持久化建设配置。claimController 的
            // OK 仅表示意图已提交，不能在同一 tick 提前结束占领流程。
            let bootstrap = task.bootstrap;
            if (!bootstrap && flagName && flagName.startsWith("claimCrossShard_")) {
                const parts = flagName.split("_");
                bootstrap = { originShard: parts[1], spawnRoom: parts[2], path: StrategyClaimCrossShard.getPath() };
            }
            if (bootstrap) {
                if (!global.StrategyBuildCrossShard || !StrategyBuildCrossShard.start(this.room.name, bootstrap)) return;
                // 持久化援建配置：RCL<3 期间配置若丢失可据此恢复（持续援建到 RCL3）。
                this.room.memory.crossShardBootstrap = JSON.parse(JSON.stringify(bootstrap));
                this.notifyClaimDone(flagName, task.claimFlagShard || bootstrap.originShard);
            }
            this.popTask();
        }
    } else {
        this.goTo(obj);
    }
};

/** 走到栈顶任务坐标上（到达即弹栈执行下一条）。 */
Creep.prototype.goToPop = function (this: any): void {
    const obj = this.memory.tasks.last();
    const position = new RoomPosition(obj.x, obj.y, obj.roomName);
    if (this.pos.isEqualTo(position)) {
        this.popTask();
        this.execLastTask();
    } else {
        this.goTo(position);
    }
};

/** 走到栈顶任务坐标附近（到达即弹栈执行下一条）。 */
Creep.prototype.goToNearPop = function (this: any): void {
    const obj = this.memory.tasks.last();
    const position = new RoomPosition(obj.x, obj.y, obj.roomName);
    if (this.pos.isNearTo(position)) {
        if (this.powers || typeof this.usePower === "function") {
            // PowerCreep 空任务停在 storage 旁路格会挡住 carrier 取能，不锁 dontPullMe 让别人推得动。
            if (this.memory.dontPullMe) this.memory.dontPullMe = false;
        } else {
            this.memory.dontPullMe = true;
        }
        this.popTask();
        this.execLastTask();
    }
    // A cached route to a crowded source can keep swapping workers two
    // tiles away. Resolve the last few steps against actual occupancy.
    else if (this.memory.role === "worker" && this.memory.tasks.at(-2)?.taskName === "harvestEnergy"
        && this.room.name === obj.roomName && this.pos.inRangeTo(position, 3) && this.originMoveTo) {
        if (!this.fatigue) this.originMoveTo(position, { range: 1, maxRooms: 1, ignoreCreeps: false, reusePath: 0 });
    }
    // reusePath 必须给：目标坐标是静态结构（storage/terminal/powerSpawn），
    // 不给就会每 tick 重新寻路（实测 5 只 PC 时 1.1 → 0.11 CPU/tick）。
    else {
        this.moveTo(position, { reusePath: 25, visualizePathStyle: { stroke: "#67ffed" } });
    }
};

/** 仓库是否为空。 */
Creep.prototype.storeEmpty = function (this: any): boolean {
    return this.store.getUsedCapacity() === 0;
};

/** 除了能量还有别的资源（空的也算没有）。 */
Creep.prototype.storeContainsEnergyOtherResType = function (this: any): boolean {
    const resLs = _.keys(this.store);
    if (resLs.length > 1) return true;
    if (resLs.length === 0) return false;
    return resLs[0] !== RESOURCE_ENERGY;
};

/**
 * 拆掉指定坐标上的结构（打通路径用）。进房后拆该坐标 1 格内的第一个
 * 非己方可损结构；目标消失（拆完/被拆）即弹任务回家回收。
 */
Creep.prototype.dismantleAtPos = function (this: any): void {
    const task = this.headTask();
    // 带 HEAL 部件的拆墙爬：自奶与拆墙是两类意图可同 tick 并行——
    // 在塔的射程内作业时，自奶是续航的关键（T3 tough 先减伤 + T3 heal 续）。
    if (this.hits < this.hitsMax && this.getActiveBodyparts(HEAL) > 0) this.heal(this);
    if (task.roomName !== this.room.name) {
        this.moveTo(new RoomPosition(task.x, task.y, task.roomName), { range: 1 });
        return;
    }
    const goal = new RoomPosition(task.x, task.y, task.roomName);
    const target = goal.lookFor(LOOK_STRUCTURES)
        .filter((e: any) => e.hits && !e.my && e.structureType !== STRUCTURE_CONTROLLER).head();
    if (!target) {
        return this.popTask()
            .addTask([UtilsTask.taskData("recycleCreep")])
            .execLastTask();
    }
    if (this.dismantle(target) === ERR_NOT_IN_RANGE) {
        // 目标格被结构本体占着（不可走）：以它为终点的寻路会失败，
        // 爬原地站桩。改走目标格旁边**可走**的相邻格里离自己最近的那格，
        // 到位后隔格拆；相邻格还要排除已被其它爬占用的。
        const adj = goal.nearPos(1)
            .filter((p: RoomPosition) => p.walkable() && !p.lookFor(LOOK_CREEPS).length)
            .sort((a: RoomPosition, b: RoomPosition) => a.getRangeTo(this.pos) - b.getRangeTo(this.pos)).head();
        if (adj) this.moveTo(adj, { range: 0, reusePath: 10 });
        else this.moveTo(goal, { range: 1, reusePath: 10 });
    }
};

/** 已用仓库容量（所有资源）。 */
Creep.prototype.storeUsed = function (this: any): number {
    return this.store.getUsedCapacity();
};

/** 能量仓是否已满。 */
Creep.prototype.storeFull = function (this: any): boolean {
    return this.store.getFreeCapacity(RESOURCE_ENERGY) <= 0;
};

/** 剩余可装能量容量。 */
Creep.prototype.freeCapacity = function (this: any): number {
    return this.store.getFreeCapacity(RESOURCE_ENERGY);
};

/** 主房（memory.roomName 对应的房间）。 */
Creep.prototype.mainRoom = function (this: any): Room {
    return Game.rooms[this.memory.roomName];
};

/** 登记“本 tick 该目标已被占用”（同房搬运动作去重）。 */
Creep.prototype.registerUsed = function (this: any): void {
    const room = Game.rooms[this.memory.roomName];
    room.used = room.used || {};
    room.used[this.headTask().id] = true;
};

/** 捡起脚下的掉落资源。 */
Creep.prototype.pickupRes = function (this: any): void {
    const target = this.lastTaskObj();
    if (!target) {
        this.popTask();
        return;
    }
    const code = this.pickup(target);
    if (code === ERR_NOT_IN_RANGE) {
        this.moveTo(target);
    } else {
        this.popTask();
        this.execLastTask();
    }
};

/** 读权威库存：官服手动给 store.energy 赋值会产生遮蔽属性，必须与 getUsedCapacity 一致。 */
function storeResCount(store: any, resType: string): number {
    if (!store) return 0;
    if (typeof store.getUsedCapacity === "function") return store.getUsedCapacity(resType) || 0;
    return store[resType] || 0;
}

/**
 * 取资源任务（resType / resCount）。
 *
 * 不手动改写 store 资源属性（官服手动赋值只会污染自有属性，getFreeCapacity/getUsedCapacity
 * 仍读引擎真实计数，两边对不上会导致背着满包能量继续 withdraw 撞 ERR_FULL 卡死）；
 * 动作成功即弹栈并等下一 tick 用引擎最新库存继续。
 */
Creep.prototype.carryRes = function (this: any): void {
    const task = this.lastTask();
    const obj: any = Game.getObjectById(task.id);
    if (!obj || !obj.store) {
        this.popTask();
        this.execLastTask();
        return;
    }
    if (storeResCount(obj.store, task.resType) === 0 || this.storeFull()) {
        this.popTask();
        this.execLastTask();
        return;
    }
    // Source-container carrier tasks should only start a trip with more than
    // a full creep load available. The strict comparison intentionally keeps
    // exactly-one-load energy as a keeper buffer.
    if (task.requireFullLoad && this.storeEmpty()
        && storeResCount(obj.store, task.resType) <= this.store.getCapacity(task.resType)) {
        // 容器能量不够装满我：hive 缺能时改从 storage 取，避免 carrier 空转。
        if (this.room && StationHive.HiveNeedToFill(this.room)) {
            const storageTasks = StationCarry.generatorCarryStorageEnergyTask(this.room);
            if (storageTasks.length) {
                this.popTask();
                this.addTask(storageTasks);
                this.execLastTask();
                return;
            }
        }
        this.popTask();
        this.execLastTask();
        return;
    }
    if (task.resType === undefined) throw new Error("resType no found:" + task);
    // Validate the source before routing, then stop after issuing movement.
    // Calling withdraw while out of range only returns ERR_NOT_IN_RANGE; the
    // old fall-through repeated that no-op for every travel tick.
    if (!this.pos.isNearTo(obj)) {
        this.moveTo(obj, { reusePath: 20, visualizePathStyle: { stroke: "#67ffed" } });
        return;
    }
    if (this._move_res_active) return;
    this._move_res_active = true;

    const amt = task.resCount
        ? Math.min(storeResCount(obj.store, task.resType), Math.max(0, this.store.getFreeCapacity(task.resType)), task.resCount)
        : Math.max(0, Math.min(storeResCount(obj.store, task.resType), this.store.getFreeCapacity(task.resType)));
    if (amt <= 0) {
        this.popTask();
        this.execLastTask();
        return;
    }
    const code = this.withdraw(obj, task.resType, amt);
    if (code === OK) {
        this._move_res_active_OK = true;
        this.popTask();
    } else if (code === ERR_NOT_ENOUGH_RESOURCES) {
        this.popTask();
    } else if (code === ERR_FULL) {
        this.popTask();
    }
};

/**
 * carrier 空手自动找能量：terminal 超出储备的优先，再源容器（够装满我），
 * 最后 storage（允许时）。不派容器任务，避免任务链过长。
 */
Creep.prototype.carryEnergyAuto = function (this: any): void {
    if (this.store[RESOURCE_ENERGY] > 0) {
        this.popTask();
        this.execLastTask();
        return;
    }
    // A degenerate carrier with no energy capacity cannot make progress.
    const load = this.store.getFreeCapacity(RESOURCE_ENERGY);
    if (load <= 0) {
        this.popTask();
        this.execLastTask();
        return;
    }
    const room = this.room;
    if (!room) { this.popTask(); this.execLastTask(); return; }
    room.used = room.used || {};
    const task = this.lastTask();
    let target: any = task.sourceId && Game.getObjectById(task.sourceId);
    // hive 缺能时（allowStorage）允许从 terminal 取到 0，否则保留 5 万市场储备。
    const terminalReserve = task.allowStorage ? 0 : 50000;
    let reserve = task.sourceType === "terminal" ? terminalReserve : task.sourceType === "storage" ? 2000 : 0;
    if (!target || !target.store || target.store[RESOURCE_ENERGY] <= reserve || room.used[target.id]) {
        delete task.sourceId;
        delete task.sourceType;
        const candidates: any[] = [];
        if (room.terminal && room.terminal.store[RESOURCE_ENERGY] > terminalReserve && !room.used[room.terminal.id]) {
            candidates.push({ object: room.terminal, available: room.terminal.store[RESOURCE_ENERGY] - terminalReserve, type: "terminal" });
        }
        // 房级 tick 缓存：源容器原始库存（与预约无关）。原来每只空车每 tick 对
        // 每个源重做 getObjectById + 建数组，同房多只车做完全相同的扫描。
        // 缓存对象只读共享，各车仍按自己的 room.used / terminalReserve 过滤排序。
        let scan = room._carryAutoScan;
        if (!scan || scan.tick !== Game.time) {
            const containers: any[] = [];
            if (room.memory[StationSources.stationName]) {
                _.values(room.memory[StationSources.stationName]).forEach((data: any) => {
                    const container = data && Game.getObjectById(data.container);
                    if (container) {
                        containers.push({ object: container, available: container.store[RESOURCE_ENERGY] || 0, type: "container" });
                    }
                });
            }
            scan = room._carryAutoScan = { tick: Game.time, containers };
        }
        scan.containers.forEach((item: any) => {
            if (!room.used[item.object.id]) candidates.push(item);
        });
        candidates.sort((a: any, b: any) => b.available - a.available);
        // Source containers retain one full carrier load as keeper buffer;
        // terminal excess may be drained partially down to its reserve.
        let selected = candidates.find((item: any) => item.type === "terminal" ? item.available > 0 : item.available > load);
        if (!selected && task.allowStorage && room.storage && room.storage.store[RESOURCE_ENERGY] > 2000) {
            selected = { object: room.storage, available: room.storage.store[RESOURCE_ENERGY] - 2000, type: "storage" };
        }
        // A depleted hive can consume every free carrier before the normal
        // link shuttle runs. Drain the central link first, then accept a
        // partial source load for critical refills only.
        if (!selected && room.my && room.storage && !room.storage.store[RESOURCE_ENERGY]
            && !(room.terminal?.store[RESOURCE_ENERGY] > 0) && !room._siege) {
            const parent = this.memory.tasks.at(-2);
            const tower = parent?.taskName === "fillRes" && parent.resType === RESOURCE_ENERGY
                && (Game.getObjectById(parent.id) as any)?.structureType === STRUCTURE_TOWER;
            if (tower || parent?.taskName === "fillHive") {
                const id = room.memory.stationCarry?.link;
                const link = id && !room.used[id] && Game.getObjectById(id);
                if (link?.store?.[RESOURCE_ENERGY] > 0)
                    selected = { object: link, available: link.store[RESOURCE_ENERGY], type: "link" };
                else selected = candidates.find((item: any) => item.type === "container" && item.available >= Math.min(load, 200));
            }
        }
        if (!selected || selected.available <= 0) return this.popTask().execLastTask();
        target = selected.object;
        task.sourceId = target.id;
        task.sourceType = selected.type;
        reserve = selected.type === "terminal" ? terminalReserve : selected.type === "storage" ? 2000 : 0;
    }
    room.used[target.id] = true;
    if (!this.pos.isNearTo(target)) {
        this.moveTo(target, { reusePath: 10, visualizePathStyle: { stroke: "#67ffed" } });
        return;
    }
    const amount = Math.min(target.store[RESOURCE_ENERGY] - reserve, load);
    if (amount <= 0 || this.withdraw(target, RESOURCE_ENERGY, amount) !== OK) {
        delete task.sourceId;
        delete task.sourceType;
        return;
    }
    // Game objects keep their start-of-tick Store values until the next tick.
    // Do not execute the fill task immediately: it would still see this creep
    // as empty and discard valid work. The next tick observes the withdrawal.
    this.popTask();
};

/**
 * 送资源任务（resType / resCount）：把身上资源 transfer 给目标。
 *
 * 空手时会先看主房 mass store 有没有资源可拿（fillRes ↔ carryRes 的联动），
 * 目标满了或自己没该资源就弹栈。
 */
Creep.prototype.fillRes = function (this: any): void {
    const task = this.lastTask();
    if (task.resType === undefined) throw new Error("resType no found:" + task);
    let obj: any = this.lastTaskObj();

    // A pre-upgrade outer-hauler stack can already be on its old Link
    // fillRes leaf. Keep the load and migrate the leaf to home Storage;
    // ordinary in-room Link tasks are deliberately unaffected.
    if (this.memory?.role === "outerHarvestEnergyCarrier" && task.resType === RESOURCE_ENERGY
        && (!obj || obj.structureType === STRUCTURE_LINK)) {
        const home = this.mainRoom();
        if (obj || task.roomName === home?.name) {
            const storage = home?.storage;
            if (!storage) return;
            obj = storage;
            Object.assign(task, { id: storage.id, roomName: storage.pos.roomName, x: storage.pos.x, y: storage.pos.y });
        }
    }

    if (this[task.id]) return this.popTask();
    if (!obj) {
        this[task.id] = true;
        if (this.room.name === task.roomName) return this.popTask().execLastTask();
        return;
    }
    const carryAbleCnt = task.resCount || this.store.getFreeCapacity(RESOURCE_ENERGY);
    if ((!this._move_res_active_OK) && this.storeEmpty() && this.room.my && this.room.storage && obj
        && !StationCarry.isRoomMassStore(this.room, obj)
        && StationCarry.roomMassStoreCnt(this.room, task.resType) >= carryAbleCnt
        && task.fromStorage !== false) {
        // 自己箱子有货：先去取，再回来送（避免空手跑远路）。
        const tasks = StationCarry.generatorMassStoreCarry(this.room, task.resType, carryAbleCnt);
        if (tasks.length) this.addTask(tasks).execLastTask();
        else this.popTask().execLastTask();
        return;
    }
    const objFreeCapacity = obj.store.getFreeCapacity(task.resType);
    if ((obj && objFreeCapacity <= 0) || storeResCount(this.store, task.resType) === 0) {
        this[task.id] = true;
        this.popTask().execLastTask();
        return;
    }

    if (this.room.name !== task.roomName || !this.pos.isNearTo(obj)) {
        const delivery = task.resType === RESOURCE_ENERGY && this.room.name === task.roomName
            && typeof StationUpgrade !== "undefined" && StationUpgrade.getDeliveryPosition?.(this.room, obj);
        if (delivery) this.moveTo(delivery, { range: 0, reusePath: 20, visualizePathStyle: { stroke: "#67ffed" } });
        else this.moveTo(obj, { reusePath: 20, visualizePathStyle: { stroke: "#67ffed" } });
        this._move_res_active = true;
    }
    if (this._move_res_active) return;
    if (this.room.name === task.roomName && this.pos.isNearTo(obj)) {
        const selfCnt = storeResCount(this.store, task.resType);
        let amount = Math.min(selfCnt, task.resCount ? task.resCount : 100000);
        amount = Math.min(objFreeCapacity, amount);
        if (amount <= 0) return this.popTask();
        const code = this.transfer(obj, task.resType, amount);
        if (code === OK) {
            this._move_res_active = true;
            if (task.resCount && task.resCount > amount) {
                task.resCount -= amount;
                return; // 下 tick 按引擎最新库存续送
            }
            return this.popTask(); // 不同步写假 store，下 tick 再执行后续任务
        }
        if (code === ERR_FULL || code === ERR_NOT_ENOUGH_RESOURCES) {
            this[task.id] = true;
            return this.popTask();
        }
    }
};

/**
 * 建造任务：目标消失必须先弹栈（否则异常被外层吞掉、死任务永远挂着），
 * 新 rampart 建成后立即转 repairFreshRampart 续修。
 */
Creep.prototype.buildConst = function (this: any): void {
    let obj: any = this.lastTaskObj();
    if (obj && global.StationWork?.deferredSite?.(this.room, obj)) return this.popTask();
    // Drop completed sites before recoveryRepair can keep a stale build task alive.
    if (!obj) return this.popTask().execLastTask();
    if (this.room.memory?.deferNukeRebuild && global.StationWork?.inNukeBlast?.(this.room, obj.pos))
        return this.popTask();
    if (this.memory?.role === "worker" && this.room?.name === this.memory.roomName
        && this.room?.memory?.safeRecovery && global.StationWork?.recoveryRepair?.(this)) return;
    // Priorities can change after the task was queued. Keep the old site
    // intact and replace only the current local construction task.
    if (this.memory?.role === "worker" && obj.pos?.roomName === this.room?.name) {
        const preferred = global.StationWork?.recoverySite?.(this.room);
        if (preferred && preferred.id !== obj.id) {
            this.popTask().addTask(UtilsTask.task(preferred, "buildConst", "registerStationBuild"));
            obj = preferred;
        }
    }
    const completesRampart = obj.structureType === STRUCTURE_RAMPART
        && obj.progress + this.getActiveBodyparts(WORK) * BUILD_POWER >= obj.progressTotal;
    const code = this.build(obj);
    if (code === ERR_NOT_IN_RANGE) {
        // 寻路忽略 creep：移动优化器默认 ignoreCreeps=true，这里显式写 false
        // 会让 builder 一撞到爬就重新寻路（撞一次算一次 PathFinder），既费 CPU
        // 又让爬在原地抖动 —— 外矿那种单格宽单行道上一堵就是一大片。
        this.moveTo(obj, { reusePath: 20, visualizePathStyle: { stroke: "#00f3ff" }, range: 3 });
    }
    if (completesRampart && code === OK) {
        // 新 rampart 建成时只有 1 hits。不要把 builder 释放给普通升级任务：
        // 下一 tick 继续对同一格 repair，避免它在维护扫描前就自然消失。
        this.popTask();
        this.addTask(UtilsTask.taskOutView(undefined, obj.pos.roomName, obj.pos.x, obj.pos.y,
            "repairFreshRampart", undefined, { expire: Game.time + 3 }));
        return this.execLastTask();
    }
    if (this.storeEmpty()) {
        this.popTask();
        this.execLastTask();
    }
};

/** 新建 rampart 的续修任务：目标未出现时给 3 tick 宽限，之后弹栈。 */
Creep.prototype.repairFreshRampart = function (this: any): void {
    const task = this.lastTask();
    const room = Game.rooms[task.roomName];
    const rampart = room && room.lookForAt(LOOK_STRUCTURES, task.x, task.y)
        .find((e: any) => e.structureType === STRUCTURE_RAMPART && e.my);
    // Structure intent becomes visible next tick. Keep this targeted task for
    // a short grace period, then yield normally if construction was cancelled.
    if (!rampart) {
        if (Game.time <= task.expire) return;
        return this.popTask().execLastTask();
    }
    if (this.store[RESOURCE_ENERGY] === 0) return this.popTask().execLastTask();
    const code = this.repair(rampart);
    if (code === ERR_NOT_IN_RANGE) this.moveTo(rampart, { range: 3, reusePath: 10 });
    // 新 rampart 必须优先吃完 builder 已携带的能量。若只 repair 一次就
    // 回到升级/搬运任务，低等级 rampart 会长期停在极低 hits，甚至衰减消失。
    if (rampart.hits >= rampart.hitsMax) this.popTask().execLastTask();
};

/** 把身上所有资源填给栈顶任务目标（storage 满时直接跳过）。 */
Creep.prototype.fillAllTask = function (this: any): void {
    const lastTaskObj: any = this.lastTaskObj();
    if (lastTaskObj && this.store.getResTypeList().length
        && (lastTaskObj.structureType !== STRUCTURE_STORAGE || lastTaskObj.store.getFreeCapacity(RESOURCE_ENERGY) > 0)) {
        this.fillAll(lastTaskObj);
    } else {
        this.popTask().execLastTask();
    }
};

/** 存资源：优先主房 storage，满了再 terminal。 */
Creep.prototype.fillAllMainRoomStorage = function (this: any): void {
    const storage = this.mainRoom().storage;
    if (storage && storage.store.getFreeCapacity() > 0) {
        this.fillAll(storage);
    } else {
        const terminal = this.mainRoom().terminal;
        if (terminal && terminal.store.getFreeCapacity() > 0) this.fillAll(terminal);
    }
};

/** 为身上每种资源生成一条 fillRes 任务并执行。 */
Creep.prototype.fillAll = function (this: any, target: any): void {
    const tasks = this.store.getResTypeList().map((e: string) =>
        UtilsTask.task(target, "fillRes", undefined, { resType: e }));
    if (tasks.length && target.store.getFreeCapacity(tasks.last().resType) > 0) {
        this.addTask(tasks);
        this.execLastTask();
    }
};

/** 取走目标上所有资源（按优先级排序），再执行下一条。 */
Creep.prototype.carryAllTask = function (this: any): void {
    const lastTaskObj: any = this.lastTaskObj();
    if (lastTaskObj && lastTaskObj.store.getResTypeList().length && !this.storeFull()) {
        this.carryAll(lastTaskObj, this.lastTask().regFun);
        this.execLastTask();
    } else {
        this.popTask().execLastTask();
    }
};

/** 按资源优先级为目标每种资源生成 carryRes 任务。 */
Creep.prototype.carryAll = function (this: any, target: any, register = "registerStationCarryDrop"): void {
    if (target) {
        this.addTask(target.store.getResTypeList().sort((a: string, b: string) => RES_PRIORITY_MAP[a] - RES_PRIORITY_MAP[b]).map((e: string) =>
            UtilsTask.task(target, "carryRes", register, { resType: e })));
    }
};

/** 挂一个自杀任务。 */
Creep.prototype.suicideTask = function (this: any): void {
    this.addTask([UtilsTask.taskData("suicide")]);
};

/** 身上带 boost 的部件数量（回收前需要先解除强化）。 */
Creep.prototype.needUnBoost = function (this: any): number {
    return this.body.filter((e: any) => e.boost).length;
};

/** 回收任务：先回主房，解除 boost 后进 spawn 回收。 */
Creep.prototype.recycleCreep = function (this: any): void {
    const task = this.headTask();
    // 回收赶路（尤其经 Keeper 房撤回主房）也要自奶：heal 在同 tick 伤害后结算且封顶 hitsMax，
    // 满血按下可覆盖本 tick 受到的伤害；不与 move/goTo 冲突。HEAL 部件全毁（活性 0）时不空放。
    if (typeof this.getActiveBodyparts === "function" && this.getActiveBodyparts(HEAL) > 0) this.heal(this);
    if (this.mainRoom().name !== this.room.name) {
        const home = this.mainRoom();
        const homeSpawn = home.spawn && typeof home.spawn.head === "function" ? home.spawn.head() : null;
        this.goTo(homeSpawn || home.storage || home.controller);
    } else {
        // directRecycle（如 20RA(XKHO2) SK Invader 专项防守）：
        // TTL >= 500 时直接 spawn.recycleCreep 按比例退矿+能量且 0 lab 冷却，
        // 避免单座 lab 被 5,700t unboost 冷却锁死（仅 TTL < 500 才考虑 unboost）。
        const unboostMaxTtl = this.memory.directRecycle ? 500 : 700;
        if (this.needUnBoost() && this.ticksToLive < unboostMaxTtl) {
            const taskUnboost = StationLab.generatorUnboostTask(this.mainRoom());
            if (taskUnboost.length) return this.addTask(taskUnboost).execLastTask();
        }
        let spawn = Game.getObjectById(task.id);
        if (!spawn || (spawn as any).structureType !== STRUCTURE_SPAWN) {
            spawn = this.mainRoom().spawn.head();
            if (spawn) task.id = spawn.id;
        }
        if (spawn) {
            this.say("recycle");
            if (!this.pos.isNearTo(spawn)) {
                this.moveTo(spawn);
            } else {
                (spawn as any).recycleCreep(this);
            }
        }
    }
};

// heal 包装：记录最近治疗的对象，autoHeal 下一 tick 优先继续奶它。
if (!(Creep.prototype as any).$heal) {
    (Creep.prototype as any).$heal = Creep.prototype.heal;
    (Creep.prototype as any).heal = function (this: any, creep: any): number {
        const code = (Creep.prototype as any).$heal.call(this, creep);
        if (code === OK && creep.id !== this.id) this.memory.healLastId = creep.id;
        return code;
    };
}

/** 自动治疗上个治疗目标；双方满血且无威胁时直接返回省 CPU。 */
Creep.prototype.autoHeal = function (this: any): void {
    const lastHealCreep: any = Game.getObjectById(this.memory.healLastId);
    if ((this.hits === this.hitsMax && (!lastHealCreep || lastHealCreep.hitsMax === lastHealCreep.hits)) && // 两个都满血
        (
            !this.pos.findInRange(FIND_HOSTILE_CREEPS, 4).length && // 附近没敌人
            (this.room.my || !this.room.find(FIND_STRUCTURES, { filter: (e: any) => e.structureType === STRUCTURE_TOWER }).length) // 没防御塔（除了自己房间
        )
    ) return;
    if (this.pos.isNearTo(lastHealCreep) && lastHealCreep.getRealDamage() >= this.getRealDamage()) {
        this.heal(lastHealCreep);
    } else {
        this.heal(this);
    }
};

/** 基础攻击力（部件类型 -> 单部件伤害）。 */
const BODY_POWER: { [part: string]: number } = {
    [WORK]: DISMANTLE_POWER,
    [RANGED_ATTACK]: RANGED_ATTACK_POWER,
    [ATTACK]: ATTACK_POWER,
    [HEAL]: HEAL_POWER,
};

/**
 * Boost 倍率表：**化合物名 → 倍率**。
 *
 * ⚠️ 引擎真实结构是 `BOOSTS[部件][化合物] = {动作: 倍率}` —— **化合物在第二层、
 * 动作在第三层**（实测 shard3：BOOSTS.work.UO = {harvest:3}、BOOSTS.tough.XGHO2 =
 * {damage:0.3}）。旧注释写成了 [部件][动作][化合物]，按那个顺序遍历建出来的表
 * 键是**动作名**（harvest/build/…），而所有消费端都拿 `part.boost`（化合物名，
 * 'XUHO2' 等）查询 ⇒ 永远 undefined ⇒ 强化爬伤害/承伤估算全是 NaN。
 *
 * 实测（2026-11-03，shard3）：同一化合物跨动作的倍率完全一致（30 个化合物零冲突：
 * UO:3、XLH2O:1.8、XGHO2:0.3…），所以按化合物建平面表是安全的。
 */
const BOOST_POWER: { [compound: string]: number } = {};
_.keys(BOOSTS).forEach((part: string) => _.keys((BOOSTS as any)[part]).forEach((compound: string) => {
    BOOST_POWER[compound] = _.values((BOOSTS as any)[part][compound]).head() || 1;
}));

/** 受到 damage 伤害后下一 tick 剩余血量（tough 强化按倍率折算）。 */
Creep.prototype.getHitsNextTick = function (this: any, damage: number): number {
    let healthy = this.hits;
    for (const item of this.body) {
        if (item.hits > 0) {
            const damageCarry = (item.type === TOUGH && item.boost) ? item.hits / BOOST_POWER[item.boost] : item.hits;
            damage -= damageCarry;
            healthy -= damageCarry - (damage < 0 ? damage : 0);
            if (damage <= 0) break;
        }
    }
    return healthy;
};

/** 当前真实受到的伤害（tough 强化按减伤折算；结果缓存在实例上）。 */
Creep.prototype.getRealDamage = function (this: any): number {
    if (this._realDamage) return this._realDamage;
    if (this.hits < this.hitsMax) {
        let getRealHealNumber = 0;
        for (const item of this.body) {
            if (item.hits < 100) {
                if (item.type === TOUGH && item.boost) {
                    const toughBoostType: { [compound: string]: number } = { GO: 0.7, GHO2: 0.5, XGHO2: 0.3 };
                    getRealHealNumber += ((100 - item.hits) / toughBoostType[item.boost]);
                } else {
                    getRealHealNumber += 100 - item.hits;
                }
            }
        }
        return (this._realDamage = getRealHealNumber);
    }
    return 0;
};

/**
 * 计算一个 creep 的范围伤害。
 *
 * @param bodyType ATTACK / RANGED_ATTACK / WORK / HEAL
 * @param dis 距离
 * @param massAttack 是否计入“威胁值”（攻击范围之外的 creep），默认 false
 * @param checkHits 是否按剩余血量折算，默认 false
 */
Creep.prototype.possiblePartTypeDamage = function (this: any, bodyType: string, dis = 1, massAttack = false, checkHits = false): number {
    let power = BODY_POWER[bodyType];
    if (massAttack && dis > 1 && dis <= 3 && bodyType === RANGED_ATTACK) power = dis === 2 ? 4 : 1; // mass 10:4:1
    else if (massAttack && dis > 1 && dis <= 3 && bodyType === HEAL) power = RANGED_HEAL_POWER;
    else if (dis > 1 && bodyType !== RANGED_ATTACK) power = 0; // 近战没效果
    else if (dis > 3) power = 0;

    /** 如果要确认生命值 每次调用都要重新算 这里没缓存 */
    if (checkHits) return power * _.sum(this.body, (part: any) => part.type === bodyType && (part.hits || !checkHits) ? (part.boost ? BOOST_POWER[part.boost] : 1) : 0);
    return power * _.sum(this.body, (part: any) => part.type === bodyType && (part.boost ? BOOST_POWER[part.boost] : 1));
};

/** 范围伤害（RANGED_ATTACK）。 */
Creep.prototype.possibleRangeDamage = function (this: any, dis = 1, massAttack = false, checkHits = false): number {
    return this.possiblePartTypeDamage(RANGED_ATTACK, dis, massAttack, checkHits);
};

/** 近战伤害（ATTACK）。 */
Creep.prototype.possibleAttackDamage = function (this: any, dis = 1, checkHits = false): number {
    return this.possiblePartTypeDamage(ATTACK, dis, false, checkHits);
};

/** 工作伤害（WORK，拆墙等）。 */
Creep.prototype.possibleWorkDamage = function (this: any, dis = 1, checkHits = false): number {
    return this.possiblePartTypeDamage(WORK, dis, false, checkHits);
};

/**
 * 治疗量估算。
 *
 * @param dis 距离
 * @param rangeHeal 是否计算范围治疗，默认 true
 * @param checkHits 是否按血量折算；传数字时按“虚拟血量”计算
 */
Creep.prototype.possibleHealDamage = function (this: any, dis = 1, rangeHeal = true, checkHits: any = false): number {
    if (checkHits > 0 && checkHits !== true) { // 进入虚拟血量环节
        let power = dis > 3 ? 0 : HEAL_POWER;
        if (dis > 1 && !rangeHeal) power = 0;
        if (rangeHeal && dis > 1 && dis <= 3) power = RANGED_HEAL_POWER;
        checkHits = Math.ceil(checkHits / 100);
        return power * _.sum(this.body.take(50).reverse().take(checkHits), (part: any) => part.type === HEAL && (part.boost ? BOOST_POWER[part.boost] : 1));
    }
    return this.possiblePartTypeDamage(HEAL, dis, rangeHeal, checkHits);
};

/** 计算一个 creep 的总伤害（用了 work 就不算近战）。 */
Creep.prototype.possibleDamage = function (this: any, usedWork = true, dis = 1, massAttack = false, checkHits = false): number {
    const work = usedWork ? this.possibleWorkDamage(dis, checkHits) : 0;
    const atk = work ? 0 : this.possibleAttackDamage(dis, checkHits);
    return this.possibleRangeDamage(dis, massAttack, checkHits) + work + atk;
};

/**
 * 在当前治疗量下最多能承受多少伤害（要打穿需要多少伤害）。
 *
 * @param healDamage 每 tick 治疗量
 * @param checkHits 是否按剩余血量计算
 */
Creep.prototype.possibleHealHoldRealDamage = function (this: any, healDamage: number, checkHits = false): number {
    if (healDamage <= 0) return 0;
    const bodyHits = this.body.map((e: any) => [e.type !== TOUGH ? (checkHits ? e.hits : 100) : (checkHits ? e.hits : 100) / (BOOST_POWER[e.boost] || 1), checkHits ? e.hits : 100, e]);
    let ToughDamageMax = 0;
    let DamageNow = 0;
    let hitsNow = 0;
    let lastIndex = 0;
    for (let i = 0; i < this.body.length; i++) {
        const e = bodyHits[i];
        const damageAble = e[0];
        const hits = e[1];
        const part = e[2];
        // 左边还是右边：哪边减伤多选哪边
        const selectIndex = part.type === TOUGH && (BOOST_POWER[part.boost] || 1) > (BOOST_POWER[bodyHits[lastIndex][2].boost] || 1) ? i : lastIndex;
        ToughDamageMax = Math.max(ToughDamageMax, DamageNow + bodyHits[selectIndex][0]);
        // 加上右边的 part
        hitsNow += hits;
        DamageNow += damageAble;
        // 减去左边的 part
        while (healDamage <= hitsNow) {
            DamageNow -= bodyHits[lastIndex][0];
            hitsNow -= bodyHits[lastIndex][1];
            lastIndex += 1;
        }
    }
    return ToughDamageMax;
};

/**
 * 受到伤害时需要多少治疗量才能奶满。
 *
 * @param damage 受到的伤害
 * @param checkHits 是否按剩余血量计算（传数字表示按该血量开始）
 */
Creep.prototype.possibleDamageHeedRealHeal = function (this: any, damage: number, checkHits: any = false): number {
    const toughBoostType: { [compound: string]: number } = { GO: 0.7, GHO2: 0.5, XGHO2: 0.3 };
    let needHeal = 0;
    let arr: number[] | null = null;
    if (checkHits && checkHits !== true) {
        arr = [];
        let bodyPartsLeft = this.body.length;
        while (bodyPartsLeft-- > 0) {
            if (checkHits > 100) {
                arr.push(100);
                checkHits -= 100;
            } else if (checkHits > 0) {
                arr.push(checkHits);
            } else {
                arr.push(0);
            }
        }
        arr.reverse();
    }

    for (let i = 0; i < this.body.length; i += 1) {
        const item = this.body[i];
        const boost = item.type === TOUGH && item.boost ? toughBoostType[item.boost] : 1;
        const currentHits = (checkHits === false ? 100 : (arr ? arr[i] : item.hits)) / boost;
        if (damage > currentHits) {
            damage -= currentHits;
            needHeal += 100;
        } else if (damage > 0) {
            needHeal += damage * boost;
            break;
        }
    }
    return needHeal;
};

/** 一体机（高血 tough + heal）能承受的伤害。 */
Creep.prototype.possibleHealWithToughDamage = function (this: any, checkHits = false): number {
    const healHits = this.possibleHealDamage(1, false, checkHits);
    return this.possibleHealHoldRealDamage(healHits, checkHits);
};

/** 站在房间边界时往房内挪一步（跨房赶路后防弹出）。 */
Creep.prototype.moveOuterBorder = function (this: any, nearPosOrObject?: any, retry?: boolean): void {
    if (nearPosOrObject && nearPosOrObject.pos) nearPosOrObject = nearPosOrObject.pos;
    if (this.pos.isBorder()) {
        let targetPos = this.pos.nearPos(1).find((e: RoomPosition) => e.walkable(true) && (!nearPosOrObject || nearPosOrObject.isNearTo(e)));
        if (targetPos) {
            this.moveTo(targetPos);
        } else if (retry) {
            targetPos = this.pos.nearPos(1).find((e: RoomPosition) => e.walkable(true));
            this.moveTo(targetPos);
        }
    }
};

/** 持续给 powerSpawn 填 power：先睡一 tick 回主房，再生成填充任务。 */
Creep.prototype.fillPowerSpawnContinuous = function (this: any): void {
    if (!this.memory.sleeped) {
        this.memory.sleeped = true;
        this.goTo(this.mainRoom().storage);
        return;
    }
    const tasks = StationCarry.generatorFillPowerSpawnTask(this.mainRoom(), true);
    this.memory.sleeped = false;
    if (tasks.length) {
        this.addTask(tasks).execLastTask();
    } else {
        this.popTask().execLastTask();
    }
};

/** 该坐标对该 creep 的 owner 是否可走（考虑 rampart 归属）。 */
Creep.prototype.posWalkAble = function (this: any, pos: RoomPosition, withCreep = false): boolean {
    return pos.walkable(withCreep, this.owner.username);
};

/**
 * 判断 tick 步内能否走到目标 range 内（小范围专用，同 tick 有 costMatrix 缓存）。
 *
 * @param objOrPos 目标
 * @param tick 允许的最大步数（<=100，性能限制）
 * @param range 目标范围
 * @param plainCost 平地代价（沼泽按 5 倍），用于模拟 fatigue
 */
Creep.prototype.touchAbleNTickInRange = function (this: any, objOrPos: any, tick: number, range = 1, plainCost = 1): boolean {
    if (objOrPos.pos) objOrPos = objOrPos.pos;
    if (tick > 100) throw new Error("range is too high (max:100) : " + range); // 性能限制
    if (tick === 0) return this.pos.inRangeTo(objOrPos, range);
    const username = this.owner.username;
    const gol = { pos: objOrPos, range };
    const pathData = PathFinder.search(this.pos, [gol], {
        maxCost: tick,
        plainCost,
        swampCost: plainCost * 5,
        heuristicWeight: 1.2,
        roomCallback(roomName: string): CostMatrix | boolean {
            if (!Game.rooms[roomName]) return emptyCostMatrix;
            const gameAny = Game as any;
            if (!gameAny._username_CostMatrix) gameAny._username_CostMatrix = {};
            if (!gameAny._username_CostMatrix[username + roomName]) {
                const cm = new PathFinder.CostMatrix();
                const structures = Game.rooms[roomName].find(FIND_STRUCTURES);
                structures.filter((e: any) => e.structureType === STRUCTURE_ROAD).forEach((struct: any) => {
                    cm.set(struct.pos.x, struct.pos.y, 1);
                });
                structures.filter((e: any) => e.structureType !== STRUCTURE_ROAD).forEach((struct: any) => {
                    if (struct.structureType !== STRUCTURE_CONTAINER && struct.structureType !== STRUCTURE_ROAD &&
                        (struct.structureType !== STRUCTURE_RAMPART ||
                            (username !== struct.owner.username || struct.isPublic))) {
                        cm.set(struct.pos.x, struct.pos.y, 255);
                    }
                });
                gameAny._username_CostMatrix[username + roomName] = cm;
            }
            return gameAny._username_CostMatrix[username + roomName];
        },
    });
    return !pathData.incomplete;
};
