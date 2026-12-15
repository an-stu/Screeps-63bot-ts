/**
 * 防御核心（原 modules/war_defenseCore.js，global.WarDefenseCore）。
 *
 * `checkNeedDefense` 按 RCL 与敌方 XLHO2 治疗部件数决定是否插 `defense_<room>` 旗
 * （7 级 ≥6 个、8 级 ≥12 个）；`exec` 据此插 `defenseAH` 两人小队旗，
 * 再由 `reserveDefender` 按名预留孵化槽位并负责补员/解散。
 * 移动防御与固定哨塔共用 StationTower 的决策：孵化成功后按槽位名预约，
 * 注册任务再补上 creep id；第二个 spawn 不可用时不得拖住配对。
 */

/** 按名预留一个防御手槽位（attacker/healer），孵化成功后直到注册前都算存活。 */
function reserveDefender(flag: any, slot: string, makeBody: () => any, register: string, task: string): void {
    const room = flag.room;
    const mem = flag.memory;
    const id = mem[slot];
    const current = id && Game.getObjectById(id);
    if (current && current.memory.tasks?.some((t: any) => t.regFun === register && t.flagName === flag.name)) return;
    if (id) delete mem[slot];
    const key = slot + "Pending";
    const pending = mem[key];
    if (pending) {
        if (pending.tick === Game.time || Game.creeps[pending.name] ||
            room.spawn.some((s: any) => s.spawning?.name === pending.name)) return;
        delete mem[key];
    }
    if (room.spawnFailure || !room.spawn.some((s: any) => !s.spawning && !room.spawnedMap?.[s.id] && s.isActive())) return;
    const body = makeBody();
    if ((room.currentEnergyAvailable ?? room.energyAvailable) < Utils.getBodyEnergyNeed(body)) return;
    const boost = StationLab.getFightBodyResMap(body, 2);
    if (!StationLab.boostAble(room, boost)) return;
    const tasks = [
        UtilsTask.taskData("doNothing", register, { flagName: flag.name }),
        UtilsTask.taskData(task, "registerFlag1t", { flagName: flag.name }),
        ...StationLab.generatorBoostResTask(boost, undefined, { requireFullT3: true }),
    ];
    const name = StationHive.trySpawn(room, room.name, body, "team", tasks);
    if (name) {
        mem[key] = { name, tick: Game.time };
        (room._boost_need ||= []).unshift(boost);
    }
}

/** 登记防御手：孵化后的 doNothing 任务把 creep.id 写进旗标 attacker 槽位。 */
(Creep.prototype as any).registerDefenseAttacker = function (this: any): void {
    const headTask = this.headTask();
    const flag = Game.flags[headTask.flagName];
    if (flag) {
        flag.memory.attacker = this.id;
        delete flag.memory.attackerPending;
    }
};

/** 登记治疗手：孵化后的 doNothing 任务把 creep.id 写进旗标 healer 槽位。 */
(Creep.prototype as any).registerDefenseHealer = function (this: any): void {
    const headTask = this.headTask();
    const flag = Game.flags[headTask.flagName];
    if (flag) {
        flag.memory.healer = this.id;
        delete flag.memory.healerPending;
    }
};

/**
 * 防御手主循环：贴身集火 1 格内最虚弱的敌人、跟旗，并在 10 tick 冷却后用
 * 7 格内最近敌人刷新旗位（旗位跟随，300 tick 一次，边界格不落旗）。
 */
(Creep.prototype as any).defenseAttacker = function (this: any): void {
    const task = this.headTask();
    const flag = Game.flags[task.flagName];
    if (flag && (flag.memory.changeTime || 0) + 300 < Game.time && !this.pos.isEqualTo(flag.pos)) {
        flag.setPosition(this.pos);
        flag.memory.changeTime = Game.time;
    }
    // 1 格内按血量升序的第一个敌人。
    const target = this.pos.findInRange(FIND_HOSTILE_CREEPS, 1).sort((a: any, b: any) => a.hits - b.hits).head();
    if (target && this.room.my) {
        // Creep tasks run after StationTower. Never replace a sentry heal with this legacy volley.
        if (this.room._towerCombatTick !== Game.time && !this.room._meleeDefenseFocus && !this.room.controller?.safeMode
            && this.room._meleeDefenseHealTick !== Game.time) this.room.tower.forEach((e: any) => e.attack(target));
        this.moveTo(target);
        // 旗可能已被 exec 删除（房间不可见 / 敌情消失 200 tick），必须守卫 flag。
        const healer: any = flag && Game.getObjectById(flag.memory.healer);
        if (healer) healer.moveTo(this);
    }
    if (flag && (flag.memory.changeTime || 0) + 10 < Game.time && this.pos.findInRange(FIND_HOSTILE_CREEPS, 7).length) {
        const targetPos = this.pos.findClosestByRange(FIND_HOSTILE_CREEPS).pos;
        if (!targetPos.isBorder()) flag.setPosition(targetPos);
        flag.memory.changeTime = Game.time;
    }
};

/** 治疗手主循环：治疗由 ManageTeam 的共享预测统一分配，保留以维持任务名派发。 */
(Creep.prototype as any).defenseHealer = function (this: any): void {
    // The pair's shared forecast in ManageTeam assigns its heal and move.
};

const pro = {
    /** 非满 spawn 房的攻击体型：按可用能量堆「4 ATTACK + 1 MOVE」的组，最多 10 组。 */
    getBoostAttack(room: any): any[] {
        const totalEnergy = room.getEnergyCapacityAvailable();
        const body = [ATTACK, ATTACK, ATTACK, ATTACK, MOVE];
        const bodyEnergy = Utils.getBodyEnergyNeed(body);
        let num = 0;
        for (let i = 1; i * bodyEnergy <= totalEnergy; i++) {
            if (num >= 10) break;
            num += 1;
        }
        return ManagerCreeps.calcBodyPart([[ATTACK, 4 * num], [MOVE, num]]);
    },

    /** 是否满 spawn 房（可用能量 ≥9300），满仓才派强化小队。 */
    isFullSpawn(room: any): boolean {
        return room.getEnergyCapacityAvailable() >= 9300;
    },

    /** 强化攻击体型：30 ATTACK + 10 TOUGH + 10 MOVE。 */
    getFullBoostAttack(): any[] {
        return ManagerCreeps.calcBodyPart([[TOUGH, 10], [ATTACK, 30], [MOVE, 10]]);
    },

    /** 强化治疗体型：30 HEAL + 10 TOUGH + 10 MOVE。 */
    getFullBoostHeal(): any[] {
        return ManagerCreeps.calcBodyPart([[TOUGH, 10], [MOVE, 9], [HEAL, 30], [MOVE, 1]]);
    },

    /**
     * 7/8 级房按敌方 XLHO2 治疗部件数（Invader 不计）决定插 `defense_<room>` 旗：
     * 8 级 ≥12 个、7 级 ≥6 个；插旗后写 2000 tick 的 lastCheck，过期删旗。
     */
    checkNeedDefense(room: any, hostiles?: any): void {
        if (room.level < 7 || room.controller?.safeMode) return;
        hostiles = hostiles || room.getHostileCreeps();
        let healCnt = 0;
        for (const hostile of hostiles) {
            if (hostile.spawning || hostile.owner?.username === "Invader"
                || hostile.owner?.username === "Source Keeper") continue;
            for (const part of hostile.body) {
                if (part.hits > 0 && part.type === HEAL && part.boost === "XLHO2") healCnt++;
            }
        }
        const flag = Game.flags["defense_" + room.name];
        if ((room.level === 8 && healCnt >= 12) || (room.level === 7 && healCnt >= 6)) {
            // 本 tick 新建的旗在局部变量里仍是 undefined，故这一 tick 不写 lastCheck（同源）。
            if (!flag) room.randomPosition().createFlag("defense_" + room.name);
            if (flag) flag.memory.lastCheck = Game.time + 2000;
        }
        if (flag && flag.memory.lastCheck < Game.time) flag.remove();
    },

    /**
     * 每 tick 主流程：`defense` 旗按威胁插删两人小队旗，`defenseAH` 旗负责补员与解散，
     * `defenseRA` 旗只清理已阵亡成员的记忆。
     */
    exec(): void {
        ManagerFlags.getFlagsByPrefix("defense").forEach((flag: any) => {
            const room = flag.room;
            // 房间不可见时 flag.room 是 undefined：不守卫会抛 TypeError，被 catchError
            // 吞掉后其余防御旗本 tick 全部不处理，且这个旗永远清不掉。
            if (!room?.my) {
                flag.remove();
                return;
            }
            if (global.taskDispatchThrottle !== false && (Game.time + room.hashCode()) % 3 !== 0) return;

            if (!room.getHostileCreeps().length) {
                if ((flag.memory.lastHostileTime || 0) + 200 <= Game.time) flag.remove();
                return;
            }
            flag.memory.lastHostileTime = Game.time;

            if (room.controller?.safeMode || !pro.isFullSpawn(room)) return;
            // Ranged pressure on a defended wall needs repair capacity, not
            // a second automatic pair competing for the same labs and spawns.
            if ((global as any).MeleeDefense?.enabled?.(room)
                && (global as any).StationSiege?.get(room)?.targets.length
                && room.getHostileCreeps().every((c: any) => !c.getActiveBodyparts(ATTACK) && !c.getActiveBodyparts(WORK))) return;
            if ((flag.memory.lastSpawnTime ?? -Infinity) + 300 > Game.time || room.flags("defenseAH").length >= 2) return;
            const name = "defenseAH_" + room.name + "_" + Game.time;
            if (room.randomPosition().createFlag(name) === name) flag.memory.lastSpawnTime = Game.time;
        });

        ManagerFlags.getFlagsByPrefix("defenseAH").forEach((flag: any) => {
            const room = flag.room;
            if (!room?.my) {
                flag.remove();
                return;
            }
            // 威胁消失（或安全模式）300 tick 后收旗，否则一开补员就会无限重生。
            if (!room.getHostileCreeps().length || room.controller?.safeMode) {
                flag.memory.noHostileSince ??= Game.time;
                if (Game.time - flag.memory.noHostileSince > 300) {
                    flag.remove();
                    return;
                }
            } else {
                delete flag.memory.noHostileSince;
                reserveDefender(flag, "attacker", pro.getFullBoostAttack, "registerDefenseAttacker", "defenseAttacker");
                reserveDefender(flag, "healer", pro.getFullBoostHeal, "registerDefenseHealer", "defenseHealer");
            }

            if (flag._creeps && flag._creeps.length) {
                ManageTeam.execCalDamage(flag);
                ManageTeam.execCalTarget(flag);
            }
        });

        ManagerFlags.getFlagsByPrefix("defenseRA").forEach((flag: any) => {
            // 只做记忆清理：把已阵亡的 id 从旗标 creeps 列表里剔除。
            if (!flag.memory.creeps) flag.memory.creeps = [];
            const creeps = flag.memory.creeps.map((e: any) => Game.getObjectById(e)).filter((e: any) => e);
            flag.memory.creeps = creeps.map((e: any) => e.id);
        });
    },
};

global.WarDefenseCore = pro;

export { pro as warDefenseCore };
