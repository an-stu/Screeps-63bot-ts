/**
 * 防御核心（原 modules/war_defenseCore.js，global.WarDefenseCore）。
 *
 * `checkNeedDefense` 按 RCL 与敌方 XLHO2 治疗部件数决定是否插 `defense_<room>` 旗
 * （7 级 ≥6 个、8 级 ≥12 个）；`exec` 据此派“ATTACK 手 + HEAL 手”两人小队
 * （满 spawn 房 ≥9300 容量），并负责补员、解散与目标/伤害计算。
 *
 * 实测：50 部件约 150 tick 孵化，补员冷却必须 ≥200 tick，否则孵化期内会重复排队，
 * 每旗多烧 2 份全额小队能量。
 */

/** 登记防御手：孵化后的 doNothing 任务把 creep.id 写进旗标 attacker 槽位。 */
(Creep.prototype as any).registerDefenseAttacker = function (this: any): void {
    const headTask = this.headTask();
    const flag = Game.flags[headTask.flagName];
    if (flag) {
        flag.memory.attacker = this.id;
    }
};

/** 登记治疗手：孵化后的 doNothing 任务把 creep.id 写进旗标 healer 槽位。 */
(Creep.prototype as any).registerDefenseHealer = function (this: any): void {
    const headTask = this.headTask();
    const flag = Game.flags[headTask.flagName];
    if (flag) {
        flag.memory.healer = this.id;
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
        this.room.tower.forEach((e: any) => e.attack(target));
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

/** 治疗手主循环：源文件即为空实现（治疗交给通用逻辑），保留以维持任务名派发。 */
(Creep.prototype as any).defenseHealer = function (this: any): void {};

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

    /** 强化攻击体型：30 ATTACK（6+24 两段）+ 10 TOUGH + 10 MOVE。 */
    getFullBoostAttack(): any[] {
        return ManagerCreeps.calcBodyPart([[ATTACK, 6], [TOUGH, 10], [MOVE, 9], [ATTACK, 24], [MOVE, 1]]);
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
        if (room.level < 7) return;
        hostiles = hostiles || room.getHostileCreeps();
        let healCnt = 0;
        for (const hostile of hostiles) {
            if (hostile.owner.username == "Invader") continue;
            for (const part of hostile.body) {
                if (part.type == HEAL && part.boost == "XLHO2") healCnt++;
            }
        }
        const flag = Game.flags["defense_" + room.name];
        if ((room.level == 8 && healCnt >= 12) || (room.level == 7 && healCnt >= 6)) {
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
            if (!room) {
                flag.remove();
                return;
            }
            if (global.taskDispatchThrottle !== false && (Game.time + room.hashCode()) % 3 != 0) return;

            // 新旗把 lastSpawnTime 预置成 Game.time-290，配合下面的 300 tick 冷却 = 先等 10 tick。
            if (!flag.memory.lastSpawnTime) flag.memory.lastSpawnTime = Game.time - 290;

            // 无敌情且上次敌情在 200 tick 内 → 自动旗收摊；超过 200 tick 没敌人则视为常驻防点。
            if (!room.find(FIND_HOSTILE_CREEPS).length && (flag.memory.lastHostileTime || 0) + 200 > Game.time) {
                flag.remove();
                return;
            }
            flag.memory.lastHostileTime = Game.time;

            if ((flag.memory.lastSpawnTime || 0) + 300 > Game.time) return;

            // 未满 9300 的 7 级房暂不派兵（火力靠塔与既有队伍）。
            if (pro.isFullSpawn(room)) {
                // 先出两人小队；RA 队由其它模块负责。
                if (room.flags("defenseAH").length < 2) {
                    room.randomPosition().createFlag("defenseAH_" + room.name + "_" + Game.time);
                    flag.memory.lastSpawnTime = Game.time;
                }
            }
        });

        ManagerFlags.getFlagsByPrefix("defenseAH").forEach((flag: any) => {
            // 孵化中的爬按“存活”算（Spawn.spawning 队列里有名字），否则 150 tick 孵化期内会重复排队。
            const aliveOrSpawning = (n: any): any => Game.getObjectById(n)
                || _.values(Game.spawns).some((s: any) => s.spawning && s.spawning.name == n);
            // 只存不删会让死掉的那一半永远补不回来；只死一个还会留下僵死旗，占住 <2 的名额。
            if (flag.memory.attacker && !aliveOrSpawning(flag.memory.attacker)) delete flag.memory.attacker;
            if (flag.memory.healer && !aliveOrSpawning(flag.memory.healer)) delete flag.memory.healer;

            const room = flag.room;
            if (!room) {
                flag.remove();
                return;
            }
            // 威胁消失 300 tick 后收旗，否则一开补员就会无限重生。
            if (!room.getHostileCreeps().length) {
                flag.memory.noHostileSince = flag.memory.noHostileSince || Game.time;
                if (Game.time - flag.memory.noHostileSince > 300) {
                    flag.remove();
                    return;
                }
            } else {
                delete flag.memory.noHostileSince;
            }

            // 补员冷却 200 tick 必须覆盖孵化时长（50 部件约 150 tick）：原 10 tick 冷却过期时
            // 孵化中的爬还查不到，会重复排队，3 个 spawn 各排一只，每旗多烧 2 份全额小队能量。
            // 注意不能在这里 return，否则下面的伤害/目标计算会被一起跳过。
            const canSpawn = (flag.memory.lastSpawnTime || 0) + 200 <= Game.time;
            let spawned = false;
            if (canSpawn && !flag.memory.attacker) {
                const body = pro.getFullBoostAttack();
                const tasks = [
                    UtilsTask.taskData("doNothing", "registerDefenseAttacker", { flagName: flag.name }),
                    UtilsTask.taskData("defenseAttacker", "registerFlag1t", { flagName: flag.name }),
                    StationLab.generatorBoostFightBodyTask(body, 2).head(),
                ];
                spawned = !!StationHive.trySpawn(room, room.name, body, "team", tasks) || spawned;
            }
            if (canSpawn && !flag.memory.healer) {
                const body = pro.getFullBoostHeal();
                const tasks = [
                    UtilsTask.taskData("doNothing", "registerDefenseHealer", { flagName: flag.name }),
                    // 源文件这里传的是 { id: flag.name }（不是 flagName），保持原样。
                    UtilsTask.taskData("defenseHealer", "registerFlag1t", { id: flag.name }),
                    StationLab.generatorBoostFightBodyTask(body, 2).head(),
                ];
                spawned = !!StationHive.trySpawn(room, room.name, body, "team", tasks) || spawned;
            }
            if (spawned) flag.memory.lastSpawnTime = Game.time;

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
