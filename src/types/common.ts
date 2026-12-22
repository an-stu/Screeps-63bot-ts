/**
 * 跨模块共享的基础类型。
 */

/** 房间内坐标。 */
export interface XY {
    x: number;
    y: number;
}

/** 优先队列节点：优先级 + 可选坐标/负载，额外字段由业务代码自行追加。 */
export interface PQNode {
    /** 优先级（可负）。 */
    k: number;
    x?: number;
    y?: number;
    v?: any;
    [key: string]: any;
}
