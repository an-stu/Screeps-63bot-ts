/**
 * Creep 扩展（原 modules/prototype_creep.js）——第 1 部分：任务栈与通用动作。
 *
 * 任务栈约定：`creep.memory.tasks` 是一个“任务对象数组”，数组最后一个元素是
 * 当前正在执行的任务；每个任务带 `taskName`（对应 Creep.prototype 上的处理函数）
 * 与 `regFun`（初始化时批量注册的处理函数名）。popTask 只弹栈，execLastTask 执行
 * 新的栈顶。
 *
 * 移植说明：本文件分两段提交，全部完成后才会在 mount.ts 中挂载。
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
// 原模块（prototype.Whitelist）通过覆盖这些方法，让所有敌对查找自动排除缅军。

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
    for (const task of this.memory.tasks) {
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

Creep.prototype.lastTask = function (this: any): any {
    const tasks = this.memory.tasks;
    return tasks[tasks.length - 1];
};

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
 * 正常任务链一次 tick 最多展开两三层，10 层足够宽裕；撞上限就停下并记一条
 * 错误（HelperError 会写进 codeHealth），避免整个 tick 崩在栈溢出上。
 */
const TASK_EXEC_MAX_DEPTH = 10;

/** 执行当前（栈顶）任务；带递归深度保护与断环。 */
Creep.prototype.execLastTask = function (this: any): any {
    const depth = (this._taskExecDepth || 0) + 1;
    if (depth > TASK_EXEC_MAX_DEPTH) {
        this._taskExecDepth = 0;
        // 先记录现场再做全局节流：过去这里是每只爬每次溢出都打一行，
        // 一个卡死的循环能把控制台刷满；现在每 100 tick 最多一条，同时把
        // role/任务链写进 Memory._taskChainDeep 供定位。
        const tasks = this.memory.tasks || [];
        const chain = tasks.map((t: any) => t.taskName).join(">");
        let rec = Memory._taskChainDeep;
        if (!rec || !rec.samples) rec = Memory._taskChainDeep = { samples: {} };
        if (rec.tick !== Game.time) { rec.tick = Game.time; rec.tickCount = 0; }
        rec.count = (rec.count || 0) + 1;
        if (rec.tickCount++ < 50) {
            const role = this.memory.role || "?";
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
            if (global.log) log("task chain too deep", this.name, this.memory.role, chain);
        }
        // 通用断环：能在一 tick 里递归超过 10 层的任务链已经是病态循环，
        // 直接弹掉栈顶打断它；连续 3 tick 还在超深说明每次都会重新长出来，
        // 清空该爬的任务链，交给 station/strategy 下个 pass 重新派活。
        const prev = this.memory._taskDeep;
        const streak = prev && prev.tick === Game.time - 1 ? (prev.streak || 0) + 1 : 1;
        if (streak >= 3) {
            this.memory.tasks = [];
            this.memory._taskDeep = { tick: Game.time, streak: 0, cleared: chain.slice(0, 200) };
        } else {
            if (this.memory.tasks && this.memory.tasks.length) this.memory.tasks.pop();
            this.memory._taskDeep = { tick: Game.time, streak };
        }
        return this;
    }
    this._taskExecDepth = depth;
    try {
        // 核弹落地前全员撤离（W31 等特殊房）：优先于一切任务。
        if (depth === 1 && global.StationDefense
            && StationDefense.nukeEvacTick && StationDefense.nukeEvacTick(this)) return this;
        // Special-defense rooms (shard2/W31N51): during an armed incursion,
        // keep civilian creeps inside the rampart core and let workers repair
        // the ramparts there instead of walking into the attackers.
        if (depth === 1 && global.StationDefense
            && StationDefense.safeZoneTick && StationDefense.safeZoneTick(this)) return this;
        // One nearby creep re-signs each owned controller after a sign-set update.
        // StationUpgrade caches the selected signer per room, so the other creeps
        // only pay for a couple of property checks after the room is signed.
        if (global.StationUpgrade && this.room.my && this.room.controller
            && StationUpgrade.trySignController(this)) return this;
        if (this.memory.tasks.length) {
            const taskName = this.memory.tasks.last().taskName;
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
            // the W31 civilian lock after the whole task chain, before another
            // creep's BetterMove pass can try to push/pull this one.
            if (global.StationDefense && StationDefense.safeZoneForCreep) {
                StationDefense.safeZoneForCreep(this);
            }
            const idle = this.memory.tasks.length === 0;
            if ((idle || this.memory.dontPullMe)
                && (this.memory.role === "carrier" || this.memory.role === "outerHarvestEnergyCarrier")
                && global.StationUpgrade) StationUpgrade.clearCarrierTraffic?.(this);
            if (idle && this.memory.dontPullMe) this.memory.dontPullMe = false;
        }
    } finally {
        this._taskExecDepth = depth - 1;
    }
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
        if (this.memory[name] == undefined) {
            this.memory[name] = this.body.filter((e: any) => e.type == bodyPart).length;
        }
        return this.memory[name];
    }
    const name = bodyPart + "+";
    if (this[name] == undefined) {
        this[name] = this.body.filter((e: any) => e.type == bodyPart).length;
    }
    return this[name];
};

/** 未强化的某部件数量。 */
Creep.prototype.getUnBoostPartCnt = function (this: any, bodyPart: string): number {
    return this.body.filter((e: any) => e.type == bodyPart && !e.boost).length;
};

/** 走到目标（默认走栈顶任务目标），支持纯坐标任务。 */
Creep.prototype.goTo = function (this: any, obj?: any, opts?: any): void {
    if (!obj) obj = this.lastTask();
    if (!obj) return;
    if (obj.pos) {
        this.moveTo(obj.pos, { visualizePathStyle: { stroke: "#ff0374" } });
    } else if (Number.isInteger(obj.x) && Number.isInteger(obj.y)) {
        this.moveTo(new RoomPosition(obj.x, obj.y, obj.roomName), { visualizePathStyle: { stroke: "#ff0374" } });
    }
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
