/**
 * 自动布局规划器（原 modules/manager_planner.js，global.ManagerPlanner）——第 1 部分。
 *
 * 用洪水填充 + 并查集把房间切成“区块”，再为每个区块评估可放置建筑的位置
 * （storage/lab/塔/extension 等），产出 structMap 蓝图。
 *
 * 这是全项目 CPU 最重的模块之一（原注释要求 bucket 与可用 CPU 充足），
 * 所以分三段移植：本文件先落「缓存结构 + init/dismiss + 区块可放置性评估」，
 * 其余算法随后追加，全部完成前不会挂载。
 */

import { RoomArray } from "../core/roomArray";
import { PriorityQueue } from "../core/priorityQueue";
import { UnionFind } from "../core/algorithm";

/** 内部布局最小面积：实测 140 是基本最低配置。 */
global.minPlaneCnt = 140;

/** 洪水填充的访问标记（50×50）。 */
let visited: RoomArray | null = new RoomArray();
/** 地形可走标记。 */
let roomWalkable: RoomArray | null = new RoomArray();
/** 每格到最近墙的距离。 */
let nearWall: RoomArray | null = new RoomArray();
/** 每格到最近出口的距离。 */
let routeDistance: RoomArray | null = new RoomArray();
/** 目标建筑（controller/mineral/source）预留位置。 */
let roomObjectCache: RoomArray | null = new RoomArray();
/** 近墙距离的拉普拉斯插值结果。 */
let nearWallWithInterpolation: RoomArray | null = new RoomArray();
/** 插值过程的中间结果。 */
let interpolation: RoomArray | null = new RoomArray();

/** 按优先级出队的两个最小堆 + 区块起点堆。 */
let queMin: PriorityQueue | null = new PriorityQueue(true);
let queMin2: PriorityQueue | null = new PriorityQueue(true);
let startPoint: PriorityQueue | null = new PriorityQueue(true);

/** 并查集：把连通的格子合并成同一区块。 */
let unionFind: UnionFind | null = new UnionFind(50 * 50);

/** controller / mineral / source 的坐标列表。 */
let objects: { x: number; y: number }[] = [];

const managerPlanner = {
    /**
     * 重置全部缓存。
     *
     * 原注释：闭包太多改不动了，靠 init/dismiss 显式释放防内存泄漏。
     */
    init(): void {
        objects = [];
        visited = new RoomArray();
        roomWalkable = new RoomArray();
        nearWall = new RoomArray();
        routeDistance = new RoomArray();
        nearWallWithInterpolation = new RoomArray();
        interpolation = new RoomArray();
        roomObjectCache = new RoomArray();

        queMin = new PriorityQueue(true);
        queMin2 = new PriorityQueue(true);
        startPoint = new PriorityQueue(true);

        unionFind = new UnionFind(50 * 50);

        (visited as any).init();
        (nearWall as any).init();
        (routeDistance as any).init();
        (roomWalkable as any).init();
        (nearWallWithInterpolation as any).init();
        (interpolation as any).init();
        (roomObjectCache as any).init();
        (unionFind as any).init();

        (queMin as any).clear();
        (queMin2 as any).clear();
        (startPoint as any).clear();
    },

    /** 释放缓存引用（规划完成后调用，避免长期占用内存）。 */
    dismiss(): void {
        visited = null;
        roomWalkable = null;
        nearWall = null;
        routeDistance = null;
        roomObjectCache = null;
        nearWallWithInterpolation = null;
        interpolation = null;
        queMin = null;
        queMin2 = null;
        startPoint = null;
        unionFind = null;
        objects = [];
    },

    /**
     * 计算区块的最大可放置指标。
     *
     * 对每个区块先做一次“边缘侵蚀”（去掉单格宽的边），再用 BFS 把可放置格
     * 按到墙的距离排序，输出 innerPutAbleList（离墙 >= 1 的位置）与
     * AllCacheList（全部位置）。这是性能大头，原实现已多次优化。
     *
     * @param tarRoot 区块根节点（并查集 id）
     * @param putAbleCacheMap 区块 -> 内部可放置列表
     * @param AllCacheMap 区块 -> 全部可放置列表
     */
    getBlockPutAbleCnt(roomWalkable: any, visited: any, queMin: any, unionFind: any,
        tarRoot: number, putAbleCacheMap: { [root: number]: any[] }, AllCacheMap: { [root: number]: any[] }): [any[], any[]] {
        if (putAbleCacheMap[tarRoot]) return [putAbleCacheMap[tarRoot], AllCacheMap[tarRoot]];
        const roomManor = routeDistance as any;
        roomManor.init();
        roomManor.forEach((x: number, y: number) => {
            if (tarRoot == unionFind.find(x * 50 + y)) roomManor.set(x, y, 1);
        });
        // 侵蚀：只有一侧相连且旁边没有墙的格子去掉（避免把走廊当房间）。
        roomManor.forEach((x: number, y: number, val: number) => {
            if (val) {
                let manorCnt = 0;
                let wallCnt = 0;
                roomManor.for4Direction((x1: number, y1: number, val1: number) => {
                    if (val1) manorCnt += 1;
                    if (!roomWalkable.get(x1, y1)) wallCnt += 1;
                }, x, y);
                if (manorCnt == 1 && wallCnt == 0) roomManor.set(x, y, 0);
            }
        });
        // 再从“两侧相连 / 一侧相连且两侧有墙”的格子向外扩张，补齐房间主体。
        const dfsMoreManor = function (x: number, y: number, val: number): void {
            if (!val && roomWalkable.get(x, y)) {
                let manorCnt = 0;
                let wallCnt = 0;
                roomManor.for4Direction((x1: number, y1: number, val1: number) => {
                    if (val1) manorCnt += 1;
                    if (!roomWalkable.get(x1, y1)) wallCnt += 1;
                }, x, y);
                if (manorCnt >= 2 || (manorCnt == 1 && wallCnt >= 2)) {
                    roomManor.set(x, y, 1);
                    roomManor.for4Direction((x1: number, y1: number, val1: number) => {
                        dfsMoreManor(x1, y1, val1);
                    }, x, y);
                }
            }
        };
        roomManor.forEach((x: number, y: number, val: number) => { dfsMoreManor(x, y, val); });

        // 贴着边界的格子不能放墙（会把房间封死）。
        roomWalkable.forBorder((x: number, y: number, val: number) => {
            if (val) {
                roomManor.forNear((x: number, y: number) => { roomManor.set(x, y, 0); }, x, y);
                roomManor.set(x, y, 0);
            }
        });

        const innerPutAbleList: any[] = [];
        const AllCacheList: any[] = [];

        visited.init();
        roomWalkable.forEach((x: number, y: number, val: number) => {
            if (!roomManor.get(x, y)) {
                // -4 与 -1 的优先级差保证 rangeAttack 的覆盖关系正确。
                queMin.push(NewNode(val ? -4 : -1, x, y));
            }
        });

        queMin.whileNoEmpty((nd: any) => {
            const func = function (x: number, y: number, val: number): void {
                const item = NewNode(nd.k + 2, x, y);
                if (!visited.exec(x, y, 1)) {
                    queMin.push(NewNode(nd.k + 1, x, y));
                    if (roomManor.get(x, y)) {
                        if (nd.k + 1 >= 0 && val) innerPutAbleList.push(item);
                        if (val) AllCacheList.push(item);
                    }
                }
            };
            visited.set(nd.x, nd.y, 1);
            if (nd.k >= -1) roomWalkable.for4Direction(func, nd.x, nd.y);
            else roomWalkable.forNear(func, nd.x, nd.y);
        });

        putAbleCacheMap[tarRoot] = innerPutAbleList;
        AllCacheMap[tarRoot] = AllCacheList;
        return [putAbleCacheMap[tarRoot], AllCacheMap[tarRoot]];
    },
};

global.ManagerPlanner = managerPlanner;

export { managerPlanner, objects as plannerObjects };
