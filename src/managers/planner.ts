/**
 * 自动布局规划器（原 modules/manager_planner.js，global.ManagerPlanner）。
 *
 * 用洪水填充 + 并查集把房间切成“区块”，再为每个区块评估可放置建筑的位置
 * （storage/lab/塔/extension 等），产出 structMap 蓝图。
 *
 * 这是全项目 CPU 最重的模块之一：调用前须保证 bucket 与可用 CPU 充足；
 * 模块级缓存由 init() 创建、dismiss() 释放。
 */

import { RoomArray } from "../core/roomArray";
import { PriorityQueue } from "../core/priorityQueue";
import { UnionFind } from "../core/algorithm";

/** 内部布局最小面积：实测 140 是基本最低配置。 */
global.minPlaneCnt = 140;

/** 避开边界两格后多出的 rampart 超过该阈值时，保留旧边界规划并插旗提示网页端补建。 */
const RAM_BORDER_DIFF_THRESHOLD = 5;

/** 手动指定 storage 位置的旗帜名（放旗后规划器会按它落位）。 */
const STORAGE_POS_FLAG = "storagePos";

/** 是否处于官服 runtime 可能返回 ERR_INVALID_TARGET 的边界两格环带。 */
export function isBorderBand(x: number, y: number): boolean {
    return x <= 1 || x >= 48 || y <= 1 || y >= 48;
}

/** 生成网页端手动建工地提示旗帜名。 */
export function webBuildFlagName(roomName: string, structureType: string, x: number, y: number): string {
    return `WB_${roomName}_${structureType}_${x}_${y}`;
}

/**
 * 同步网页端手动建造提示旗帜：
 * - needed=true：若尚未插旗则在目标格插橙黄旗，新建返回 true（便于单次告警不刷屏）；
 * - needed=false：若已存在提示旗帜则自动移除。
 */
export function syncWebBuildFlag(
    roomName: string,
    x: number,
    y: number,
    structureType: string,
    needed: boolean,
): boolean {
    const name = webBuildFlagName(roomName, structureType, x, y);
    const existing = Game.flags?.[name];
    if (!needed) {
        if (existing && typeof existing.remove === "function") {
            existing.remove();
            return true;
        }
        return false;
    }
    if (existing || typeof RoomPosition !== "function") return false;
    const pos = new RoomPosition(x, y, roomName);
    if (typeof pos.createFlag !== "function") return false;
    return pos.createFlag(name, COLOR_ORANGE, COLOR_YELLOW) === name;
}

function collectManualBorderSites(structMap: any): { x: number; y: number; structureType: string }[] {
    const seen = new Set<string>();
    const out: { x: number; y: number; structureType: string }[] = [];
    for (const structureType of Object.keys(structMap || {})) {
        const list = structMap[structureType];
        if (!Array.isArray(list)) continue;
        for (const pt of list) {
            const x = Array.isArray(pt) ? pt[0] : pt?.x;
            const y = Array.isArray(pt) ? pt[1] : pt?.y;
            if (!Number.isInteger(x) || !Number.isInteger(y) || !isBorderBand(x, y)) continue;
            const key = `${structureType}:${x},${y}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ x, y, structureType });
        }
    }
    return out;
}

function rampartCount(plan: any): number {
    return (plan?.structMap?.rampart?.length || 0) + (plan?.structMap?.wall?.length || 0);
}

function isValidPlan(plan: any): boolean {
    return !!plan?.structMap?.[STRUCTURE_SPAWN]?.length;
}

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
    /** 重置全部模块级缓存（每次规划前调用，避免跨次残留）。 */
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
     * AllCacheList（全部位置）。这是性能大头。
     *
     * @param tarRoot 区块根节点（并查集 id）
     * @param putAbleCacheMap 区块 -> 内部可放置列表
     * @param AllCacheMap 区块 -> 全部可放置列表
     */
    getBlockPutAbleCnt(roomWalkable: any, visited: any, queMin: any, unionFind: any,
        tarRoot: number, putAbleCacheMap: { [root: number]: any[] }, AllCacheMap: { [root: number]: any[] },
        strictInnerBorder = true): [any[], any[]] {
        if (putAbleCacheMap[tarRoot]) return [putAbleCacheMap[tarRoot], AllCacheMap[tarRoot]];
        const roomManor = routeDistance as any;
        roomManor.init();
        roomManor.forEach((x: number, y: number) => {
            if (tarRoot === unionFind.find(x * 50 + y)) roomManor.set(x, y, 1);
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
                if (manorCnt === 1 && wallCnt === 0) roomManor.set(x, y, 0);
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
                if (manorCnt >= 2 || (manorCnt === 1 && wallCnt >= 2)) {
                    roomManor.set(x, y, 1);
                    roomManor.for4Direction((x1: number, y1: number, val1: number) => {
                        dfsMoreManor(x1, y1, val1);
                    }, x, y);
                }
            }
        };
        roomManor.forEach((x: number, y: number, val: number) => { dfsMoreManor(x, y, val); });

        // strictInnerBorder=true：无论出口还是自然墙边界，全部清空 x<=1/x>=48/y<=1/y>=48 的 roomManor，
        // 避免官服 runtime Room.createConstructionSite 返回 ERR_INVALID_TARGET(-7)；
        // false：仅清空出口周围，用于对比墙体数量或兜底无解地形。
        roomWalkable.forBorder((x: number, y: number, val: number) => {
            if (strictInnerBorder || val) {
                roomManor.forNear((x1: number, y1: number) => { roomManor.set(x1, y1, 0); }, x, y);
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

    /**
     * 预处理整房：地形可走性、近墙距离、出口距离、区块切分与合并。
     *
     * 步骤：
     *   1. 地形 -> roomWalkable；
     *   2. 从墙 BFS 得到 nearWall（到最近墙的距离）；
     *   3. 边界 1 格内标记为墙（不能封口）；
     *   4. 为 controller/mineral/source 预留 container/link/extractor 位置；
     *   5. 拉普拉斯插值得到 nearWallWithInterpolation（用于评估“靠墙程度”）；
     *   6. 从出口 BFS 得到 routeDistance，作为区块切分的起点顺序；
     *   7. 以“沿插值下降”为规则 DFS 切块，再按可放置指标合并小块。
     *
     * @returns [unionFind, sizeMap, roomWalkable, nearWall, putAbleCacheMap, allCacheMap]
     */
    computeBlock(roomName: string, blocked?: any, strictInnerBorder = true): any[] {
        const walkable: any = roomWalkable;
        const visitedA: any = visited;
        const nearWallA: any = nearWall;
        const routeDistanceA: any = routeDistance;
        const roomObjectCacheA: any = roomObjectCache;
        const nearWallWI: any = nearWallWithInterpolation;
        const interpolationA: any = interpolation;
        const queMinA: any = queMin;
        const queMin2A: any = queMin2;
        const startPointA: any = startPoint;
        const unionFindA: any = unionFind;
        const objectsA = objects;
        const visual = new RoomVisual(roomName);

        walkable.initRoomTerrainWalkAble(roomName);

        // 计算距离山体要多远
        walkable.forEach((x: number, y: number, val: number) => {
            if (!val) { queMinA.push(NewNode(0, x, y)); visitedA.set(x, y, 1); }
        });
        queMinA.whileNoEmpty((nd: any) => {
            walkable.for4Direction((x: number, y: number, val: number) => {
                if (!visitedA.exec(x, y, 1) && val) {
                    queMinA.push(NewNode(nd.k + 1, x, y));
                }
            }, nd.x, nd.y);
            nearWallA.exec(nd.x, nd.y, nd.k);
        });

        // 距离出口一格不能放墙
        walkable.forBorder((x: number, y: number, val: number) => {
            if (val) {
                walkable.forNear((x1: number, y1: number, val1: number) => {
                    if (val1) {
                        nearWallA.set(x1, y1, 50);
                        queMinA.push(NewNode(0, x1, y1));
                    }
                }, x, y);
                queMinA.push(NewNode(0, x, y));
                nearWallA.set(x, y, 50);
            }
        });

        const roomPutAble: any = routeDistanceA;
        roomPutAble.initRoomTerrainWalkAble(roomName);
        walkable.forBorder((x: number, y: number, val: number) => {
            if (strictInnerBorder || val) {
                walkable.forNear((x1: number, y1: number, val1: number) => {
                    if (val1) roomPutAble.set(x1, y1, 0);
                }, x, y);
                roomPutAble.set(x, y, 0);
            }
        });

        // 计算 controller/mineral/source 附近可以放 container/link 的格子
        const getObjectPos = function (x: number, y: number, struct: string): [number, number] {
            let put = false;
            let finalX = 0;
            let finalY = 0;
            roomPutAble.for4Direction((x1: number, y1: number, val: number) => {
                if (val && !put && !roomObjectCacheA.get(x1, y1)) {
                    finalX = x1; finalY = y1; put = true;
                }
            }, x, y);
            roomPutAble.forNear((x1: number, y1: number, val: number) => {
                if (val && !put && !roomObjectCacheA.get(x1, y1)) {
                    finalX = x1; finalY = y1; put = true;
                }
            }, x, y);
            roomObjectCacheA.set(finalX, finalY, struct);
            return [finalX, finalY];
        };
        for (let i = 0; i < objectsA.length; i++) {
            const pos = objectsA[i];
            // container 位置
            const p = getObjectPos(pos.x, pos.y, "container");
            // link 位置（mineral 不配 link，改记 extractor）
            if (i !== 1) {
                const linkPos = getObjectPos(p[0], p[1], "link");
                roomObjectCacheA.link = roomObjectCacheA.link || [];
                roomObjectCacheA.link.push(linkPos);
            } else {
                roomObjectCacheA.extractor = [[pos.x, pos.y]];
            }
            roomObjectCacheA.container = roomObjectCacheA.container || [];
            if (i !== 1) roomObjectCacheA.container.unshift(p);
            else roomObjectCacheA.container.push(p);
        }

        // 拉普拉斯插值：把 nearWall 平滑成 nearWallWithInterpolation
        nearWallA.forEach((x: number, y: number, val: number) => {
            let value = -4 * val;
            nearWallA.for4Direction((x1: number, y1: number, val1: number) => { value += val1; }, x, y);
            interpolationA.set(x, y, value);
            if (value > 0) value = 0;
            if (val && walkable.get(x, y)) nearWallWI.set(x, y, val + value * 0.1);
        });

        if (blocked) {
            blocked.forEach((x: number, y: number, val: number) => {
                if (val) nearWallWI.set(x, y, 0);
            });
        }

        // 计算距离出口多远
        visitedA.init();
        routeDistanceA.init();
        queMinA.whileNoEmpty((nd: any) => {
            walkable.forNear((x: number, y: number, val: number) => {
                if (!visitedA.exec(x, y, 1) && val) {
                    queMinA.push(NewNode(nd.k + 1, x, y));
                }
            }, nd.x, nd.y);
            routeDistanceA.set(nd.x, nd.y, nd.k);
        });

        // 按到出口的距离排序，作为分块起点
        routeDistanceA.forEach((x: number, y: number, val: number) => {
            if (!walkable.get(x, y)) return;
            if (val) startPointA.push(NewNode(-val, x, y));
        });

        const sizeMap: { [root: number]: number } = {};
        const posSeqMap: { [root: number]: number[] } = {};

        // 分块
        visitedA.init();
        for (let i = 0; i < 2500; i++) {
            if (startPointA.isEmpty()) break;
            let cnt = 0;
            const nd = startPointA.pop();
            const currentPos = nd.x * 50 + nd.y;
            if (blocked && blocked.get(nd.x, nd.y)) {
                unionFindA.union(currentPos, 0);
                continue;
            }
            const posSeq: number[] = [];

            // 沿插值下降方向 DFS（同列/同行）
            const dfsFindDown = function (roomArray: any, x: number, y: number): void {
                const currentValue = roomArray.get(x, y);
                if (!visitedA.exec(x, y, 1)) {
                    roomArray.for4Direction((x1: number, y1: number, val: number) => {
                        if (val && (x1 === x || y1 === y) && val < currentValue) {
                            dfsFindDown(roomArray, x1, y1);
                        }
                    }, x, y);
                    const pos = x * 50 + y;
                    if (unionFindA.find(pos) && unionFindA.find(currentPos) && (!blocked || !blocked.get(x, y))) {
                        unionFindA.union(currentPos, pos);
                        posSeq.push(pos);
                        cnt++;
                    } else if (blocked) unionFindA.union(pos, 0);
                }
            };

            // 先往高点爬，再下降到低点
            const dfsFindUp = function (roomArray: any, x: number, y: number): void {
                const currentValue = roomArray.get(x, y);
                if (!visitedA.exec(x, y, 1)) {
                    roomArray.forNear((x1: number, y1: number, val: number) => {
                        if (val > currentValue && currentValue < 6) {
                            dfsFindUp(roomArray, x1, y1);
                        } else if (val && val < currentValue) {
                            dfsFindDown(roomArray, x1, y1);
                        }
                    }, x, y);
                    const pos = x * 50 + y;
                    if (unionFindA.find(pos) && unionFindA.find(currentPos) && (!blocked || !blocked.get(x, y))) {
                        unionFindA.union(currentPos, pos);
                        posSeq.push(pos);
                        cnt++;
                    } else if (blocked) unionFindA.union(pos, 0);
                }
            };

            dfsFindUp(nearWallWI, nd.x, nd.y);

            // 记录每一块的位置和大小，以并查集根节点作为记录点
            if (cnt > 0) {
                const pos = unionFindA.find(currentPos);
                queMinA.push(NewNode(cnt, 0, 0, pos));
                sizeMap[pos] = cnt;
                posSeqMap[pos] = posSeq;
            }
        }

        // 将出口附近的块删掉（出口区不能放核心建筑）
        walkable.forBorder((x: number, y: number, val: number) => {
            if (val) {
                walkable.forNear((x1: number, y1: number, val1: number) => {
                    if (val1) {
                        const pos = unionFindA.find(x1 * 50 + y1);
                        if (sizeMap[pos]) delete sizeMap[pos];
                    }
                }, x, y);
                const pos = unionFindA.find(x * 50 + y);
                if (sizeMap[pos]) delete sizeMap[pos];
            }
        });
        delete sizeMap[0];

        const putAbleCacheMap: { [root: number]: any[] } = {};
        const allCacheMap: { [root: number]: any[] } = {};

        // 合并小块成大块
        queMinA.whileNoEmpty((nd: any) => {
            const pos = nd.v;
            if (nd.k !== sizeMap[pos]) return; // 已经被合并了

            visitedA.init();
            const nearCntMap: { [root: number]: number } = {};

            // 搜索附近的块
            posSeqMap[pos].forEach((e: number) => {
                const y = e % 50;
                const x = ((e - y) / 50);
                walkable.forNear((x1: number, y1: number, val: number) => {
                    if (val && !visitedA.exec(x1, y1, 1)) {
                        const currentPos = unionFindA.find(x1 * 50 + y1);
                        if (currentPos === pos) return;
                        const currentSize = sizeMap[currentPos];
                        if (currentSize < 300) {
                            nearCntMap[currentPos] = (nearCntMap[currentPos] || 0) + 1;
                        }
                    }
                }, x, y);
            });

            let targetPos: any;
            let nearCnt = 0;
            let maxRatio = 0;

            // 找出合并附近最优的块（按 邻接数 / sqrt(较小块) 的比值）
            _.keys(nearCntMap).forEach((currentPos: string) => {
                const currentRatio = nearCntMap[currentPos as any] / Math.sqrt(Math.min(sizeMap[currentPos as any], nd.k));
                if (currentRatio === maxRatio ? sizeMap[currentPos as any] < sizeMap[targetPos] : currentRatio > maxRatio) {
                    targetPos = currentPos;
                    maxRatio = currentRatio;
                    nearCnt = nearCntMap[currentPos as any];
                }
            });
            _.keys(nearCntMap).forEach((currentPos: string) => {
                if (nearCnt < nearCntMap[currentPos as any]) {
                    targetPos = currentPos;
                    nearCnt = nearCntMap[currentPos as any];
                }
            });
            const minSize = sizeMap[targetPos];
            const cnt = nd.k + minSize;

            let targetBlockPutAbleCnt = 0;
            let ndkBlockPutAbleCnt = 0;
            if (minSize > minPlaneCnt) {
                targetBlockPutAbleCnt = (managerPlanner.getBlockPutAbleCnt(walkable, visitedA, queMin2A, unionFindA, targetPos, putAbleCacheMap, allCacheMap, strictInnerBorder) as any)[0].length;
            }
            if (nd.k > minPlaneCnt) {
                ndkBlockPutAbleCnt = (managerPlanner.getBlockPutAbleCnt(walkable, visitedA, queMin2A, unionFindA, nd.v, putAbleCacheMap, allCacheMap, strictInnerBorder) as any)[0].length;
            }

            // 合并：两个块都还不够放核心建筑时合并，直到够大
            if (targetPos && Math.max(targetBlockPutAbleCnt, ndkBlockPutAbleCnt) < minPlaneCnt) {
                unionFindA.union(pos, targetPos);
                nd.v = unionFindA.find(pos);

                if (pos !== nd.v) delete sizeMap[pos];
                else delete sizeMap[targetPos];

                nd.k = cnt;
                sizeMap[nd.v] = cnt;
                posSeqMap[nd.v] = posSeqMap[targetPos].concat(posSeqMap[pos]);
                delete putAbleCacheMap[nd.v];
                delete putAbleCacheMap[targetPos];
                if (pos !== nd.v) delete posSeqMap[pos];
                else delete posSeqMap[targetPos];
                queMinA.push(NewNode(nd.k, nd.x, nd.y, nd.v));
            }
        });

        // 调试可视化：每个区块一种颜色
        walkable.forEach((x: number, y: number, val: number) => {
            if (val > 0 && sizeMap[unionFindA.find(x * 50 + y)] > 0) {
                visual.circle(x, y, { fill: HelperVisual.randomColor(unionFindA.find(x * 50 + y)), radius: 0.5, opacity: 0.15 });
            }
        });

        return [unionFindA, sizeMap, walkable, nearWallA, putAbleCacheMap, allCacheMap];
    },

    /**
     * 计算整房布局：storage/lab 选址、塔与 extension 分配、道路连通、rampart。
     *
     * @param roomName 房间名
     * @param points [flagController, flagMineral, flagSourceA, flagSourceB]（按此顺序）
     * @param blocked 可选屏蔽位（如已有建筑）
     * @returns { roomName, structMap }
     */
    /**
     * 对比“避开边界两格（safe）”与“仅避开出口（loose）”两种规划：
     * - safe 规划失败（无有效布局/无 spawn）或比 loose 多出超过 5 个 rampart 时，
     *   选用 loose 规划并在需要网页端手动建造的边界格清单中标注出来；
     * - 否则优先选用全自动可建的 safe 规划。
     */
    computeManor(roomName: string, points: any[], blocked?: any): any {
        const safePlan = managerPlanner.computeManorWithMode(roomName, points, blocked, true);
        const loosePlan = managerPlanner.computeManorWithMode(roomName, points, blocked, false);
        const safeOk = isValidPlan(safePlan);
        const looseOk = isValidPlan(loosePlan);
        if (!safeOk && !looseOk) return undefined;
        const safeRam = rampartCount(safePlan);
        const looseRam = rampartCount(loosePlan);
        const useLoose = looseOk && (!safeOk || (safeRam - looseRam) > RAM_BORDER_DIFF_THRESHOLD);
        if (!useLoose) {
            safePlan.borderPlanMode = "safe";
            safePlan.manualBorderSites = [];
            return safePlan;
        }
        loosePlan.borderPlanMode = "loose";
        loosePlan.manualBorderSites = collectManualBorderSites(loosePlan.structMap);
        loosePlan.borderPlanReason = safeOk ? "rampart_diff" : "safe_failed";
        if (safeOk) loosePlan.borderRamDiff = safeRam - looseRam;
        return loosePlan;
    },

    /** 按指定边界策略计算单次整房布局。 */
    computeManorWithMode(roomName: string, points: any[], blocked?: any, strictInnerBorder = true): any {
        managerPlanner.init();
        for (const p of points) {
            if (p.pos && p.pos.roomName === roomName) objects.push(p.pos);
        }
        const blockArray = managerPlanner.computeBlock(roomName, blocked, strictInnerBorder) as any[];
        const unionFindA: any = blockArray[0];
        const sizeMap: any = blockArray[1];
        const walkable: any = blockArray[2];
        const nearWallA: any = blockArray[3];
        const putAbleCacheMap: any = blockArray[4];
        const allCacheMap: any = blockArray[5];
        const wallMap: { [root: number]: any[] } = {};
        const roomManor: any = interpolation;
        const roomStructs: any = nearWallWithInterpolation;
        const visitedA: any = visited;
        const queMinA: any = queMin;
        const roomObjectCacheA: any = roomObjectCache;
        const routeDistanceA: any = routeDistance;

        roomStructs.init();
        nearWallA.init();
        queMinA.clear();

        let finalPos: any;
        let wallCnt = 1e9;
        let innerPutAbleList: any[] = [];
        let centerX: any;
        let centerY: any;

        // 选中心区块：可放面积够大、墙最少、内部空间足够开阔
        _.keys(sizeMap).forEach((pos: string) => {
            const key = Number(pos);
            managerPlanner.getBlockPutAbleCnt(walkable, visitedA, queMinA, unionFindA, key, putAbleCacheMap, allCacheMap, strictInnerBorder);
            const currentPutAbleList = putAbleCacheMap[key];
            const allList = allCacheMap[key];
            if (currentPutAbleList.length < minPlaneCnt) return;
            const storageFlag = Game.flags[STORAGE_POS_FLAG];
            if (storageFlag && !currentPutAbleList.find((e: any) => e.x === storageFlag.pos.x && e.y === storageFlag.pos.y)) return;

            wallMap[key] = [];
            visitedA.init();
            walkable.forBorder((x: number, y: number, val: number) => {
                if (val) { queMinA.push(NewNode(0, x, y)); visitedA.set(x, y, 1); }
            });

            const roomManorLocal = routeDistanceA;
            roomManorLocal.init();
            allList.forEach((e: any) => roomManorLocal.set(e.x, e.y, 1));

            queMinA.whileNoEmpty((nd: any) => {
                if (!roomManorLocal.get(nd.x, nd.y)) {
                    walkable.forNear((x: number, y: number, val: number) => {
                        if (!visitedA.exec(x, y, 1) && val) {
                            if (!roomManorLocal.get(x, y)) queMinA.push(NewNode(nd.k + 1, x, y));
                            else wallMap[key].push(NewNode(0, x, y));
                        }
                    }, nd.x, nd.y);
                }
            });

            const currentInnerPutAbleList = currentPutAbleList;
            let maxDist = 0;
            const filter2 = currentInnerPutAbleList.filter((e: any) => e.k > 2);
            if (filter2.length < 30) {
                filter2.forEach((a: any) => {
                    filter2.forEach((b: any) => {
                        maxDist = Math.max(maxDist, Math.abs(a.x - b.x) + Math.abs(a.y - b.y));
                    });
                });
            }

            const currentWallCnt = wallMap[key].length;
            if (minPlaneCnt < currentPutAbleList.length && wallCnt > currentWallCnt
                && (currentInnerPutAbleList.filter((e: any) => e.k > 1).length > 30 || maxDist > 5)) {
                innerPutAbleList = currentInnerPutAbleList;
                wallCnt = currentWallCnt;
                finalPos = key;
                if (Game.flags[STORAGE_POS_FLAG]) {
                    centerX = Game.flags[STORAGE_POS_FLAG].pos.x;
                    centerY = Game.flags[STORAGE_POS_FLAG].pos.y;
                } else {
                    centerX = currentPutAbleList.map((e: any) => e.x).reduce((a: number, b: number) => a + b) / currentPutAbleList.length;
                    centerY = currentPutAbleList.map((e: any) => e.y).reduce((a: number, b: number) => a + b) / currentPutAbleList.length;
                }
            }
        });

        if (!putAbleCacheMap[finalPos]) return;

        const walls = wallMap[finalPos];

        roomManor.init();
        allCacheMap[finalPos].forEach((e: any) => roomManor.set(e.x, e.y, -1));
        innerPutAbleList.forEach((e: any) => roomManor.set(e.x, e.y, e.k));

        // storage：离中心最近的“内部可放置”格
        let storageX = 0;
        let storageY = 0;
        let storageDistance = 100;
        innerPutAbleList.filter((e: any) => e.k > 2).forEach((e: any) => {
            const x = e.x;
            const y = e.y;
            const detX = centerX - x;
            const detY = centerY - y;
            const distance = Math.sqrt(detX * detX + detY * detY);
            if (storageDistance > distance) {
                storageDistance = distance;
                storageX = x;
                storageY = y;
            }
        });
        if (Game.flags[STORAGE_POS_FLAG]) {
            storageX = Game.flags[STORAGE_POS_FLAG].pos.x;
            storageY = Game.flags[STORAGE_POS_FLAG].pos.y;
        }

        // lab：找 4×4 的完整“内部可放置”广场，找不到就不规划（避免把 lab 铺到角落）
        let labX = 0;
        let labY = 0;
        let labDistance = 1e5;
        let labFound = false;
        roomManor.forEach((x: number, y: number, val: number) => {
            if (val >= 2) {
                const distance = Math.sqrt(Math.pow(storageX - x - 1.5, 2) + Math.pow(storageY - y - 1.5, 2));
                if (labDistance <= distance) return;
                let checkCnt = 0;
                const check = function (x1: number, y1: number): void {
                    if (roomManor.get(x1, y1) > 0 && Math.abs(x1 - storageX) + Math.abs(y1 - storageY) > 2) checkCnt += 1;
                };
                for (let i = 0; i < 4; i++) {
                    for (let j = 0; j < 4; j++) check(x + i, y + j);
                }
                if (checkCnt === 16) {
                    labDistance = distance;
                    labX = x;
                    labY = y;
                    labFound = true;
                }
            }
        });
        labX += 1;
        labY += 1;

        // 布局结果：CONTROLLER_STRUCTURES 的每个键都要有数组（建造顺序 = 离 storage 的距离）
        const structMap: { [struct: string]: any[] } = {};
        _.keys(CONTROLLER_STRUCTURES).forEach((e: string) => structMap[e] = []);

        // 资源点布局
        structMap.link = roomObjectCacheA.link;
        structMap.container = roomObjectCacheA.container;
        structMap.extractor = roomObjectCacheA.extractor;
        // 中心布局：storage 周边一圈（storage/factory/terminal/link + 斜向 road）
        structMap.storage.push([storageX - 1, storageY]);
        structMap.terminal.push([storageX, storageY + 1]);
        structMap.factory.push([storageX + 1, storageY]);
        structMap.link.push([storageX, storageY - 1]);
        for (let i = -1; i <= 1; i++) {
            for (let j = -1; j <= 1; j++) {
                structMap.road.push([storageX + i + j, storageY + i - j]); // 仿射变换 [sin,cos,cos,-sin]
            }
        }

        // lab 广场：4×4 的“☢”掩码决定 lab/road，并按 storage 方位翻转
        if (labFound) {
            const labs = [
                "☢☢-☢",
                "☢-☢-",
                "-☢-☢",
                "☢-☢☢",
            ];
            const labChangeDirection = (storageX - labX) * (storageY - labY) < 0;
            const vis: { [key: string]: number } = {};
            for (let i = 0; i < 2; i++) {
                for (let j = 0; j < 2; j++) {
                    vis[i + "_" + j] = 1; // 优先放置中间的 lab
                    const jj = labChangeDirection ? j : 1 - j;
                    const structs = labs[i + 1].charAt(j + 1);
                    if (structs === "☢") structMap.lab.push([labX + i, labY + jj]);
                    else structMap.road.push([labX + i, labY + jj]);
                }
            }
            for (let i = -1; i < 3; i++) {
                for (let j = -1; j < 3; j++) {
                    if (vis[i + "_" + j]) continue;
                    const jj = labChangeDirection ? j : 1 - j;
                    const structs = labs[i + 1].charAt(j + 1);
                    if (structs === "☢") structMap.lab.push([labX + i, labY + jj]);
                    else structMap.road.push([labX + i, labY + jj]);
                }
            }
        }

        walls.forEach((e: any) => structMap.rampart.push([e.x, e.y]));

        _.keys(CONTROLLER_STRUCTURES).forEach((struct: string) => structMap[struct].forEach((e: any) => roomStructs.set(e[0], e[1], struct)));
        structMap.road.forEach((e: any) => roomStructs.set(e[0], e[1], 1));

        // 权值模型：中心格权重 12（spawn 位），斜向 1（road），正交 8（extension），供 BFS 求距离
        const minCoord = strictInnerBorder ? 2 : 0;
        const maxCoord = strictInnerBorder ? 47 : 49;
        const setModel = function (xx: number, yy: number): void {
            const checkAble = (x: number, y: number): boolean =>
                (x >= minCoord && y >= minCoord && x <= maxCoord && y <= maxCoord) && roomManor.get(x, y) > 0 && !roomStructs.get(x, y);
            for (let i = -1; i <= 1; i++) {
                for (let j = -1; j <= 1; j++) {
                    const x = xx + i + j;
                    const y = yy + i - j;
                    if (checkAble(x, y)) {
                        if (i || j) roomStructs.set(x, y, 1);
                        else roomStructs.set(x, y, 12);
                    }
                }
            }
            for (const e of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                const x = xx + e[0];
                const y = yy + e[1];
                if (checkAble(x, y)) roomStructs.set(x, y, 8);
            }
        };

        for (let i = 0; i < 50; i += 4) {
            for (let j = 0; j < 50; j += 4) {
                setModel(storageX % 4 + i, storageY % 4 + j);
                setModel(storageX % 4 + i + 2, storageY % 4 + j + 2);
            }
        }

        visitedA.init();
        visitedA.set(storageX, storageY, 1);
        queMinA.push(NewNode(1, storageX, storageY));
        const costRoad: any = routeDistanceA; // 重复使用
        costRoad.init();
        queMinA.whileNoEmpty((nd: any) => {
            roomStructs.forNear((x: number, y: number, val: number) => {
                if (!visitedA.exec(x, y, 1) && val > 0) queMinA.push(NewNode(nd.k + val, x, y));
            }, nd.x, nd.y);
            costRoad.set(nd.x, nd.y, nd.k);
        });

        structMap.road.forEach((e: any) => roomStructs.set(e[0], e[1], "road")); // 覆盖，防止 road 被当成建筑

        // 以“最近建筑”的反向补路（方案 2：不密集）
        costRoad.forEach((x: number, y: number, val: number) => {
            if (!val) return;
            let minVal = 50;
            costRoad.forNear((x1: number, y1: number, val1: number) => {
                if (minVal > val1 && val1 > 0) minVal = val1;
            }, x, y);
            costRoad.forNear((x1: number, y1: number, val1: number) => {
                if (minVal === val1 && val1 > 0) roomStructs.set(x1, y1, "road");
            }, x, y);
        });

        // 统计所有候选建筑位（12=spawn 位，其余=extension 位），按到 road 的距离排序
        const spawnPos: any[] = [];
        let extensionPos: any[] = [];
        roomStructs.forEach((x: number, y: number, val: number) => {
            if (val > 0) {
                let dist = 100;
                costRoad.forNear((x1: number, y1: number, val1: number) => {
                    if (val1) dist = Math.min(dist, val1);
                }, x, y);
                if (val === 12) spawnPos.push([x, y, dist]);
                else extensionPos.push([x, y, dist]);
            }
        });
        const cmpFunc = (a: any, b: any): number =>
            a[2] === b[2] ? (a[1] === b[1] ? a[0] - b[0] : a[1] - b[1]) : a[2] - b[2];
        const sortedSpawnPos = spawnPos.sort(cmpFunc);
        extensionPos = extensionPos.sort(cmpFunc);

        // 特殊建筑（spawn/nuker/powerSpawn/tower/observer）优先占 spawn 位，再占 extension 位
        const oriStruct: string[] = [];
        const putList: any[] = [];
        ["spawn", "nuker", "powerSpawn", "tower", "observer"].forEach((struct: string) => {
            for (let i = 0; i < (CONTROLLER_STRUCTURES as any)[struct][8]; i++) oriStruct.push(struct);
        });
        oriStruct.forEach((struct: string) => {
            let e = sortedSpawnPos.shift();
            if (!e) e = extensionPos.shift();
            // 畸形地形（中心可放位置极少）时两个队列可能同时耗尽
            if (!e) return;
            structMap[struct].push([e[0], e[1]]);
            putList.push([e[0], e[1], struct]);
        });
        extensionPos.push(...sortedSpawnPos);
        extensionPos = extensionPos.sort(cmpFunc);
        let extCnt = 60;
        extensionPos.forEach((e: any) => {
            if (extCnt > 0) {
                structMap.extension.push([e[0], e[1]]);
                putList.push([e[0], e[1], "extension"]);
                extCnt -= 1;
            }
        });

        // 更新 roads：先把最终 structMap 铺回 roomStructs，再给每个建筑补最近的路
        roomStructs.init();
        _.keys(CONTROLLER_STRUCTURES).forEach((struct: string) => structMap[struct].forEach((e: any) => roomStructs.set(e[0], e[1], struct)));
        visitedA.init();
        structMap.road.forEach((e: any) => visitedA.set(e[0], e[1], 1));

        putList.forEach((e: any) => {
            const x = e[0];
            const y = e[1];
            let minVal = 50;
            costRoad.forNear((x1: number, y1: number, val: number) => {
                if (minVal > val && val > 0) minVal = val;
            }, x, y);
            costRoad.forNear((x1: number, y1: number, val: number) => {
                if (minVal === val && val > 0) roomStructs.set(x1, y1, "road");
            }, x, y);
        });

        // 在道路基础上补全残缺：把与主路不连通的格子接回去
        roomStructs.forEach((x: number, y: number, val: any) => {
            if (val === "link" || val === "container") return; // 资源点不放路
            if (typeof val !== "string" || val !== "road") return;
            let minVal = 50;
            costRoad.forNear((x1: number, y1: number, val1: number) => {
                if (minVal > val1 && val1 > 0) minVal = val1;
            }, x, y);
            costRoad.forNear((x1: number, y1: number, val1: number) => {
                if (minVal === val1 && val1 > 0) {
                    if (!visitedA.exec(x1, y1, 1)) structMap.road.push([x1, y1]);
                }
            }, x, y);
        });

        // 连接外矿：以地形 + 障碍建 costMatrix，从中心给每个 container 连一条最短道路
        const costs = new PathFinder.CostMatrix();
        const terrain = new Room.Terrain(roomName);
        for (let i = 0; i < 50; i++) {
            for (let j = 0; j < 50; j++) {
                const te = terrain.get(i, j);
                costs.set(i, j, te === TERRAIN_MASK_WALL ? 255 : (te === TERRAIN_MASK_SWAMP ? 4 : 2));
            }
        }
        for (const struct of OBSTACLE_OBJECT_TYPES) {
            if (structMap[struct]) {
                structMap[struct].forEach((e: any) => costs.set(e[0], e[1], 255));
            }
        }
        for (const p of objects) costs.set(p.x, p.y, 255);
        const workTiles = Utils.containerWorkTiles(structMap.container, objects.slice(2), objects[0]);
        structMap.road = structMap.road.filter((xy: any[]) => !workTiles.has(xy[1] * 50 + xy[0]));
        structMap.road.forEach((e: any) => {
            if (costs.get(e[0], e[1]) < 255) costs.set(e[0], e[1], 1);
        });
        Utils.preferOffSourceContainers(costs, workTiles);

        structMap.container.sort((a: any, b: any) =>
            Math.sqrt((a[0] - storageX) * (a[0] - storageX) + (a[1] - storageY) * (a[1] - storageY))
            - Math.sqrt((b[0] - storageX) * (b[0] - storageX) + (b[1] - storageY) * (b[1] - storageY)));
        structMap.container.forEach((e: any) => {
            const ret = PathFinder.search(
                new RoomPosition(centerX, centerY, roomName),
                { pos: new RoomPosition(e[0], e[1], roomName), range: 1 },
                { roomCallback: () => costs, maxRooms: 1 },
            );
            if (ret.incomplete) return;
            ret.path.forEach(pos => {
                if (!workTiles.has(pos.y * 50 + pos.x) && costs.get(pos.x, pos.y) !== 1) {
                    structMap.road.push([pos.x, pos.y]);
                    costs.set(pos.x, pos.y, 1);
                }
            });
        });

        managerPlanner.dismiss();

        return { roomName, structMap };
    },
};

global.ManagerPlanner = managerPlanner;

export { managerPlanner };
