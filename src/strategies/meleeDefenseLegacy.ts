/**
 * 旧版 W31N51 哨兵迁移（原 modules/strategy_meleeDefenseLegacy.js，global.MeleeDefenseLegacy）。
 *
 * 只做迁移：把旧 w31LocalDefense 配置翻译成通用 meleeDefense 配置，
 * 并把旧的 holdW31Sentry 任务/角色改写成 holdMeleeSentry/meleeSentry；
 * 哨兵巡逻、孵化与塔集成都走通用 MeleeDefense。
 */

const ROOM = "W31N51";
const LEGACY_TASK = "holdW31Sentry";
const LEGACY_ROLE = "w31Sentry";
const SECTORS = ["north", "west"];

function matchingRoom(room: any): boolean {
    return Game.shard.name === "shard2" && room?.name === ROOM && room.controller?.my;
}

function convertTask(creep: any, task: any): boolean {
    if (Game.shard.name !== "shard2" || task?.taskName !== LEGACY_TASK
        || creep.memory.roomName !== ROOM || (task.slot !== 0 && task.slot !== 1)) return false;
    task.roomName = ROOM;
    task.sector = SECTORS[task.slot];
    task.taskName = "holdMeleeSentry";
    delete task.slot;
    creep.memory.role = "meleeSentry";
    return true;
}

function migrate(room: any): boolean {
    if (!matchingRoom(room)) return false;
    const old = room.memory?.w31LocalDefense;
    if (!old || typeof old !== "object" || Array.isArray(old) || old.migrated === true
        || old.enabled !== true && room.memory.meleeDefense === undefined) return false;
    // Respect any prepared generic config, including an explicit disable.
    if (room.memory.meleeDefense === undefined) {
        const translate = (data: any): any => {
            const out: any = {};
            for (let i = 0; i < SECTORS.length; i++) {
                const value = data?.[i];
                if (value !== undefined) out[SECTORS[i]] = value;
            }
            return out;
        };
        room.memory.meleeDefense = {
            enabled: old.enabled === true,
            safeZone: { minX: 31, maxX: 45, minY: 28, maxY: 39 },
            retreat: [39, 36],
            sectors: {
                north: { post: [36, 31], tiles: [[35, 31], [36, 31], [37, 31]] },
                west: { post: [31, 31], tiles: [[31, 31]] },
            },
            roster: translate(old.roster),
        };
    }
    // Existing sentries must occupy their slots before the generic spawn pass.
    for (const creep of room.creeps(LEGACY_ROLE, false)) {
        const task = creep.memory.tasks?.find((t: any) => t?.taskName === LEGACY_TASK);
        if (task) convertTask(creep, task);
    }
    old.migrated = true;
    return true;
}

(Creep.prototype as any).holdW31Sentry = function (this: any): void {
    migrate(Game.rooms[ROOM]);
    const task = this.lastTask();
    if (task?.taskName === "holdMeleeSentry" || convertTask(this, task)) MeleeDefense.hold(this, task);
    else this.popTask().addTask(UtilsTask.taskData("recycleCreep"));
};

const pro = { migrate };

global.MeleeDefenseLegacy = pro;

export { pro as meleeDefenseLegacy };
