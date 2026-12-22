/**
 * 过道防御（原 modules/strategy_defenserHighWay.js，global.StrategyDefenserHighWay）。
 *
 * 旗名 `defenserHighWay_*`：在走廊/要道插旗，按敌人火力动态算 RANGED_ATTACK/TOUGH/HEAL
 * 编制（超过 50 部件时改用 boost 压缩），够不够打用 `WarDamageCal.possibleBreakDamage`
 * 估算。旗记忆里缓存 {task, body}，孵化成功后才清空并进入 1200 tick 冷却。
 */

/** 登记过道防守爬：记录出生时间与 creep id。 */
Creep.prototype.registerDefenseHighWay = function (this: any): void {
    if (this.spawning) {
        const flag = this.headTaskFlag();
        // 旗被删后 headTaskFlag 无 head：裸取 flag.memory 每 tick 抛 TypeError
        if (flag) {
            flag.memory.spawnTime = Game.time;
            flag.memory.creep = this.id;
        }
    }
};

/** 过道防守主循环：见敌先拉开距离对射，再按威胁优先级选目标。 */
Creep.prototype.defenseHighWay = function (this: any): void {
    const flag = this.headTaskFlag();
    this.autoHeal();
    if (!flag) return;
    const hostiles = this.room.getHostileCreeps();
    let em: any = this.pos.findClosestByRange(hostiles.filter((e: any) => e.getActiveBodyparts(ATTACK) > 0)); // 遇到 attack 拉开距离
    if (em && this.pos.inRangeTo(em, 2)) {
        const path = PathFinder.search(this.pos, { pos: em.pos, range: 4 }, { flee: true }).path;
        this.moveByPath(path);
        this.rangedAttack(em);
        return;
    }
    if (!em) em = this.pos.findClosestByRange(hostiles.filter((e: any) => !e.getActiveBodyparts(HEAL) && !e.getActiveBodyparts(RANGED_ATTACK)));
    if (!this.memory.myDamage) this.memory.myDamage = this.possibleRangeDamage();
    if (!em) em = this.pos.findClosestByRange(hostiles.filter((e: any) => e.possibleHealWithToughDamage() < this.memory.myDamage));
    if (!em) em = this.pos.findClosestByRange(hostiles);
    if (!em) em = this.pos.findClosestByRange(FIND_HOSTILE_POWER_CREEPS);

    if (em) {
        this.moveTo(em);
        if (!this.pos.isNearTo(em)) this.rangedAttack(em);
        else this.rangedMassAttack();
    }
    if (!em && (!this.pos.inRangeTo(flag, 4) || this.pos.isBorder())) {
        this.moveTo(flag);
    }
};

const pro: any = {
    /**
     * 按房内敌人火力计算过道防守编制（range/tough/heal 部件数）。
     * 未强化需求超过 25 部件时依次启用「奶 → 远程 → 腿」boost（boosted 部件需求按 1/4 折算），
     * 折算后仍超 40 就放弃出兵。返回 {task, body} 或 undefined。
     */
    getDefenseHighWayData(flagName: string, room: any, spawnRoom: any): any {
        const flag = Game.flags[flagName];
        if (!flag) return undefined;
        const hostiles = room.getHostileCreeps();
        const sumDamage = hostiles.map((e: any) => e.possibleDamage(false, 2)).sum(); // ra 的全部伤害
        const sumHeal = hostiles.map((e: any) => e.possibleHealDamage(1, false)).sum(); // 全部奶量
        // 此前调用不存在的 e.possibleToughBeHitsDamage(sumHeal) 会抛 TypeError；
        // 改用 WarDamageCal.possibleBreakDamage 估算每 tick 破防伤害。
        const maxToughDamage = hostiles.map((e: any) => WarDamageCal.possibleBreakDamage(e, sumHeal)).maxBy((e: any) => e);
        let rangeNeedCnt = Math.ceil(maxToughDamage / 10 + 5);
        const toughNeedCnt = Math.ceil(sumDamage * 0.3 / 100);
        let healNeedCnt = Math.ceil(sumDamage * 0.3 / 12) || 1;
        let canSpawn = true;

        const boostRes: any = {};
        let boostHeal = false;
        let boostRangedAttack = false;
        let boostFatigue = false;
        if (rangeNeedCnt + toughNeedCnt + healNeedCnt <= 25) { // 不用 boost
        } else if (rangeNeedCnt + toughNeedCnt + Math.ceil(healNeedCnt / 4) <= 25) { // 要 boost 奶
            boostHeal = true;
        } else if (Math.ceil(rangeNeedCnt / 4) + toughNeedCnt + Math.ceil(healNeedCnt / 4) <= 25) { // 奶+RA
            boostRangedAttack = boostHeal = true;
        } else if (Math.ceil(rangeNeedCnt / 4) + toughNeedCnt + Math.ceil(healNeedCnt / 4) <= 40) { // 奶+RA+腿
            boostFatigue = boostRangedAttack = boostHeal = true;
        } else {
            canSpawn = false;
        }
        if (canSpawn) {
            if (toughNeedCnt) boostRes[BOOST_RES.damage[2]] = toughNeedCnt * 30;
            if (boostHeal) healNeedCnt = Math.ceil(healNeedCnt / 4);
            if (boostHeal) boostRes[BOOST_RES.heal[2]] = healNeedCnt * 30;
            if (boostRangedAttack) rangeNeedCnt = Math.ceil(rangeNeedCnt / 4);
            if (boostRangedAttack) boostRes[BOOST_RES.rangedAttack[2]] = rangeNeedCnt * 30;
            let MoveNeedCnt = rangeNeedCnt + toughNeedCnt + healNeedCnt;
            if (boostFatigue) MoveNeedCnt = Math.ceil(MoveNeedCnt / 4);
            if (boostFatigue) boostRes[BOOST_RES.fatigue[2]] = MoveNeedCnt * 30;
            if (StationLab.boostAble(spawnRoom, boostRes)) {
                const task: any[] = [
                    UtilsTask.taskFlag(flag, "defenseHighWay", "registerDefenseHighWay"),
                ];
                if (_.keys(boostRes).length) task.push(StationLab.generatorBoostResTask(boostRes).head());
                const body = ManagerCreeps.calcBodyPart([
                    [TOUGH, toughNeedCnt], [MOVE, MoveNeedCnt - 1],
                    [RANGED_ATTACK, rangeNeedCnt], [HEAL, healNeedCnt], [MOVE, 1],
                ]);
                return { task, body };
            }
        } else {
            Logger.log("DefHighway", room.name + " damage too high to spawn defenseHighWay");
        }
        return undefined;
    },

    /** 预生成编制并缓存到旗记忆（避免每 tick 重算）。 */
    checkDefense(flagName: string, room: any, spawnRoom: any): void {
        if (!Memory.flags[flagName]) Memory.flags[flagName] = {};
        if (!Memory.flags[flagName].spawnData && (Memory.flags[flagName].spawnDefenseTime || 0) < Game.time) {
            const data = pro.getDefenseHighWayData(flagName, room, spawnRoom);
            if (data) Memory.flags[flagName].spawnData = data;
        }
    },

    /** 遍历本房 `defenserHighWay` 旗，有缓存的 {task, body} 就孵化并进入 1200 tick 冷却。 */
    exec(room: any): void {
        if (!room.storage) return;
        room.flags("defenserHighWay").forEach((flag: any) => {
            if (flag.memory.spawnData) {
                // 孵化任务在 spawnData.task 里（checkDefense 写入 {task, body}）。
                if (StationHive.trySpawn(room, room.name, flag.memory.spawnData.body, "raL1", flag.memory.spawnData.task)) {
                    delete flag.memory.spawnData;
                    flag.memory.spawnDefenseTime = Game.time + 1200;
                }
            }
        });
    },
};

global.StrategyDefenserHighWay = pro;

export { pro as strategyDefenserHighWay };
