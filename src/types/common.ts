/**
 * 跨模块共享的基础类型。
 */

/** 房间内坐标。 */
export interface XY {
    x: number;
    y: number;
}

/** 任何带坐标的对象（RoomObject、房间、旗帜、建筑工地…）。 */
export interface PositionLike {
    x: number;
    y: number;
}

/** 带 id 与坐标的通用对象，用于 UtilsTask 构造任务。 */
export interface TaskTarget {
    id?: string;
    pos: PositionLike;
}
