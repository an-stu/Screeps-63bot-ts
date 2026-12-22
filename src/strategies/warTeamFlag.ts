/**
 * 纯旗标驱动的战斗系统（原 modules/war_teamFlag.js，global.WarTeamFlag）。
 *
 * 用固定旗标 r1/r4/a2/a4/w2 触发预设编队：
 *  · quickBodies/waves 定义各岗位体型与每波成员；
 *  · enqueue 在模板旗所在房创建控制旗（f2team_/f4team_）与孵化队列旗（spawnTeam_），
 *    写入 Memory.flags[queue].spawnList，由 SpawnTeam 逐只孵化；
 *  · runQuickTeam 负责编队旗的波次就绪、跟随目标、伤害/目标计算与清理；
 *  · team_{人数}_{id} 旗仍走 ManageTeam / WarTeamControl 原流程，超时（FLAG_TTL）删除。
 */

/** 编队旗标存活时长（tick），超时即删除。 */
const FLAG_TTL = 1500 * 2;
global.FLAG_TTL = FLAG_TTL;

// Quick flags share the same queue, preparation and combat lifecycle.
// Keep all TOUGH in front and HEAL behind MOVE. The persistent r4 template
// must not accumulate requests while an earlier wave is still spawning.
const quickBodies: any = {
    assault: () => ({ [TOUGH]: 10, [ATTACK]: 30, [MOVE]: 10 }),
    // A T3 pair must withstand a focus switch onto either member. With
    // 10 TOUGH, 3600 raw becomes 1267 HP, below a 30 HEAL direct heal.
    medic: () => ({ [TOUGH]: 10, [MOVE]: 10, [HEAL]: 30 }),
    breach: () => ({ [TOUGH]: 10, [WORK]: 30, [MOVE]: 10 }),
    ranger: () => ({ [TOUGH]: 10, [RANGED_ATTACK]: 15, [MOVE]: 10, [HEAL]: 15 }),
    solo: () => ({ [TOUGH]: 11, [RANGED_ATTACK]: 6, [MOVE]: 10, [HEAL]: 23 }),
};
const waves: any = {
    a4: ["assault", "medic", "breach", "medic"],
    a2: ["assault", "medic"],
    w2: ["breach", "medic"],
    r4: ["ranger", "ranger", "ranger", "ranger"],
    r1: ["solo"],
};

function enqueue(template: string): void {
    const source = Game.flags[template];
    if (!source?.room?.my || !Game.flags.targetRoom) return;
    const roles = waves[template];
    const suffix = Game.time + "_" + template;
    const queue = "spawnTeam_" + source.room.name + "_" + suffix;
    const control = (roles.length === 4 ? "f4team_" : "f2team_") + suffix;
    const spawnList = roles.map((role: string) => pro.getCreepSpawnUnit(control,
        ManagerCreeps.calcBodyPart(quickBodies[role]()), [], 2));
    if (source.pos.createFlag(control) !== control) return;
    Memory.flags[control] = { expectedSize: roles.length, createdAt: Game.time, requireFullT3: true };
    if (source.pos.createFlag(queue) !== queue) {
        Memory.flags[control].boostFailedAt = Game.time;
        return;
    }
    Memory.flags[queue] = { createdAt: Game.time, spawnList, requiredT3Flag: control };
    if (template !== "r4") source.remove();
}

function runQuickTeam(flag: any, size: number, targets: any[]): void {
    const mem = flag.memory;
    // Keep the failed control flag until every spawned member has seen
    // the cancellation, including teammates still queued at the lab.
    if (mem.boostFailedAt) {
        if (Game.time > mem.boostFailedAt + CREEP_LIFE_TIME) flag.remove();
        return;
    }
    if (mem.createdAt + FLAG_TTL < Game.time
        || (mem.creeps?.length >= (mem.expectedSize || size)
            && !mem.creeps.some((id: string) => Game.getObjectById(id)))) {
        flag.remove();
        return;
    }
    if (targets.length) flag._targets_select = targets;
    // New waves wait for every active Lab task to finish. A deployed wave
    // retains its orders on casualties. Old flags have no expectedSize.
    if (mem.expectedSize && !mem.fullT3Ready) {
        if (flag._creeps?.length !== mem.expectedSize) {
            if (mem.creeps?.some((id: string) => !Game.getObjectById(id))) mem.boostFailedAt = Game.time;
            return;
        }
        mem.fullT3Ready = true;
    }
    // Damage sets the same tick's avoidance and filters non-combat tasks.
    ManageTeam.execCalDamage(flag);
    const ready = flag._creeps?.length >= (mem.fullT3Ready ? 1 : 2);
    if (flag.room?.my && ready && Game.flags.targetRoom) {
        flag.setPosition(Game.flags.targetRoom.pos);
    }
    if (ready || !flag.room?.my) ManageTeam.execCalTarget(flag);
}

function runQuickFlags(targets: any[]): void {
    if (Game.time % 3 === 0) { enqueue("a4"); enqueue("w2"); }
    enqueue("a2");
    enqueue("r1");
    const r4 = Game.flags.r4;
    if (r4?.room && Game.time % 300 === 0 && !pro.hasPendingSpawnTeam(r4.room.name)) enqueue("r4");
    for (const flag of ManagerFlags.getFlagsByPrefix("f4team")) runQuickTeam(flag, 4, targets);
    for (const flag of ManagerFlags.getFlagsByPrefix("f2team")) runQuickTeam(flag, 2, targets);
}

const pro: any = {
    /** 该房是否还有未消费完的孵化请求（避免重复排同一队）。 */
    hasPendingSpawnTeam(roomName: string): boolean {
        return ManagerFlags.getFlagsByPrefix("spawnTeam").some((flag: any) =>
            flag.pos.roomName === roomName
            && Array.isArray(flag.memory && flag.memory.spawnList)
            && flag.memory.spawnList.length > 0);
    },

    /**
     * 构造单只孵化单元。
     * @param backTasks 孵化后追加的任务
     * @param boost false 表示不强化；0/1/2 为强化等级
     * @param boostOptions 传给 generatorBoostFightBodyTask 的选项（如 requireFullT3）
     */
    getCreepSpawnUnit(flagName: string, body: any[], backTasks: any[] = [], boost: any = false,
        boostOptions?: any): any {
        const out: any = {
            body,
            tasks: [UtilsTask.taskData("doNothing", "registerFlag1t", { id: flagName })].concat(backTasks),
        };
        if (boost !== false) {
            out.tasks.push(StationLab.generatorBoostFightBodyTask(body, boost, undefined, boostOptions).head());
        }
        return out;
    },

    /**
     * 在我方房间随机位置新建 `spawnTeam_*` 旗并写入孵化请求。
     * @param memory {{ spawnList: any[], roomName: string }} 孵化队列配置
     * @returns 是否成功创建
     */
    createSpawnFlag(memory: any): boolean {
        const targetRoomName = memory.roomName;
        const room = Game.rooms[targetRoomName];
        if (!room || !room.my) {
            Logger.log("WarFlag", targetRoomName + " is not your room");
            return false;
        }
        const name = "spawnTeam_" + targetRoomName + "_" + randomId();
        room.randomPosition().createFlag(name);
        memory.createdAt = Game.time;
        Memory.flags[name] = memory;
        return true;
    },

    exec(): void {
        ManagerFlags.getFlagsByPrefix("spawnTeam").forEach((flag: any) => {
            SpawnTeam.exec(flag);
        });

        const targets: any[] = [];
        ManagerFlags.getFlagsByPrefix("target").forEach((flag: any) => {
            if (flag.room) targets.push(...flag.pos.lookFor(LOOK_STRUCTURES));
        });

        runQuickFlags(targets);

        // team_{小队人数}_{id}
        ManagerFlags.getFlagsByPrefix("team").forEach((flag: any) => {
            let targetss: any[] = (flag.room) ? flag.pos.lookFor(LOOK_STRUCTURES) : [];
            if (flag._creeps && flag._creeps.head()) {
                if (!targetss.length) {
                    targetss = targets.filter((e: any) => e.room.name === flag._creeps.head().room.name
                        && flag.room && flag.room.name === e.room.name);
                }
            }
            if (targetss.length) flag._targets_select = targetss;
            const split = flag.getNameSplit();
            const teamNum = parseInt(split[1], 10); // 小队里有多少人

            if (!flag.memory.ttl) flag.memory.ttl = Game.time + FLAG_TTL;
            if (flag.memory.ttl < Game.time) flag.remove(); // 超时删除

            if (flag.memory.setPos) {
                const p = flag.memory.setPos;
                flag.memory.setPos = undefined;
                flag.setPosition(new RoomPosition(p.x, p.y, p.roomName));
            }

            if (flag.memory.requireFullT3 && !flag.memory.fullT3Ready) {
                if (flag.memory.boostFailedAt || flag._creeps?.length !== teamNum) return;
                flag.memory.fullT3Ready = true;
            }
            if (flag.memory.creeps) {
                ManageTeam.execCalDamage(flag);
                if (flag.memory.creeps.length >= teamNum) flag._exec_cal_damage = true;
            }
        });

        // 汇总各房里队伍要避开的对象，只保留 rampart 距离 > 3 的（避免挤墙角）
        const roomMap: any = {};
        ManagerFlags.getFlagsByPrefix("team").forEach((flag: any) => {
            if (flag._creeps && flag._exec_cal_damage && flag._avoidObj) {
                if (!roomMap[flag.pos.roomName]) roomMap[flag.pos.roomName] = [];
                roomMap[flag.pos.roomName].push(...flag._avoidObj);
            }
        });

        _.keys(roomMap).forEach((k: string) => {
            const rampartArea = WarCache.getRampartArea(k);
            roomMap[k] = _.uniq(roomMap[k]).filter((e: any) => rampartArea.get(e.pos.x, e.pos.y) > 3);
        });

        ManagerFlags.getFlagsByPrefix("team").forEach((flag: any) => {
            WarTeamControl.exec(flag);
            if (flag._creeps && flag._exec_cal_damage) {
                flag._support_hostile = roomMap[flag.pos.roomName];
                ManageTeam.execCalTarget(flag);
            }
        });
    },
};

global.WarTeamFlag = pro;

export { pro as warTeamFlag };
