/**
 * 任务构造工具（原 modules/utils_task.js，运行时通过 global.UtilsTask 暴露）。
 *
 * Screeps 的任务对象最终都会写进 creep.memory.task，所以这里只是
 * 统一任务字段的构造函数，不做任何校验以外的加工。
 */
import { XY } from "../types/common";

/** 任务对象的公共字段；具体任务会追加各自的业务字段。 */
export interface Task {
    taskName: string;
    /** 注册函数名（creep 执行任务时按此找到处理函数）。 */
    regFun: string;
    id?: string;
    roomName?: string;
    x?: number;
    y?: number;
    [key: string]: any;
}

/** 目标对象只需要有 id 和坐标，creep/建筑/旗帜都可以。 */
interface TaskTargetLike {
    id?: string;
    pos: XY & { roomName?: string };
    name?: string;
}

const UtilsTaskApi = {
    /** 浅拷贝一个任务，可顺带改名（旧逻辑保留）。 */
    cloneTask(task: Task, taskName?: string): Task {
        const newTask: Task = {} as Task;
        for (const i in task) {
            (newTask as any)[i] = task[i];
        }
        if (taskName) newTask.taskName = taskName;
        return newTask;
    },

    /** 以游戏对象为目标构造任务；没有 pos 的目标直接报错。 */
    task(obj: TaskTargetLike | null | undefined, taskName: string, registerFuncName: string, ops: Record<string, any> = {}): Task {
        if (!obj || !obj.pos) {
            throw new TypeError("UtilsTask.task: invalid target for " + taskName);
        }
        const newTask: Task = {
            taskName,
            id: obj.id,
            roomName: obj.pos.roomName,
            x: obj.pos.x,
            y: obj.pos.y,
            regFun: registerFuncName,
        };
        for (const i in ops) {
            (newTask as any)[i] = ops[i];
        }
        return newTask;
    },

    /** 以“视野外坐标”构造任务（房间外目标没有对象引用）。 */
    taskOutView(id: string | undefined, roomName: string, x: number, y: number, taskName: string, registerFuncName: string, ops: Record<string, any> = {}): Task {
        const newTask: Task = {
            taskName,
            id,
            roomName,
            x,
            y,
            regFun: registerFuncName,
        };
        for (const i in ops) {
            (newTask as any)[i] = ops[i];
        }
        return newTask;
    },

    /** 以旗帜为目标构造任务（flag 没有 id，用 name 作为 id 字段）。 */
    taskFlag(flag: { name: string }, taskName: string, registerFuncName: string, ops: Record<string, any> = {}): Task {
        const newTask: Task = {
            taskName,
            id: flag.name,
            regFun: registerFuncName,
        };
        for (const i in ops) {
            (newTask as any)[i] = ops[i];
        }
        return newTask;
    },

    /** 只有任务名与注册函数、完全由调用方补充数据的任务。 */
    taskData(taskName: string, registerFuncName: string, ops: Record<string, any> = {}): Task {
        const newTask: Task = {
            taskName,
            regFun: registerFuncName,
        };
        for (const i in ops) {
            (newTask as any)[i] = ops[i];
        }
        return newTask;
    },
};

global.UtilsTask = UtilsTaskApi;

export { UtilsTaskApi };
