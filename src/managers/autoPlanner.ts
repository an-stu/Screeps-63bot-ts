/**
 * 自动建造（原 modules/manager_autoPlanner.js，global.ManagerAutoPlanner）——第 1 部分。
 *
 * 职责：把 structMap 蓝图按 RCL 分级逐步落成工地；把蓝图里的 rampart/wall/road
 * 按“围墙完整、道路连通”的规则补全后写回 Memory.rooms[x].structMap。
 *
 * 手动操作（控制台）：
 *   saveBlueprint 旗子：把当前房间的实际建筑保存成蓝图
 *   storagePos 旗子：指定 storage 位置
 *   block_范围_后缀 旗子：屏蔽一块区域
 *
 * 本文件先落 createRoads/updateWall/saveStructMap/建工地这些主体，剩余
 * tryAutoBuild* 分轮追加，全部完成前不挂载。
 */
import { RoomArray } from "../core/roomArray";
import { PriorityQueue } from "../core/priorityQueue";

/** “保存蓝图”触发旗标名。 */
const SAVE_BLUEPRINT_FLAG = "saveBlueprint";

/** 房间工地上限（游戏硬上限 10 个/房）。 */
const SITE_LIMIT = 10;

const managerAutoPlanner = {
    /**
     * 根据已有建筑与蓝图重算道路。
     *
     * 过程：以围墙内可走格为起点 BFS 求距离 -> 用“建筑近邻”作为必连点 ->
     * 再以城市街区模型补路 -> 最后用 costMatrix 给每个 container 连一条外矿路。
     */
    createRoads(room: Room, roomManor: any, structMap: any): void {
        const storageX = (room.storage as StructureStorage).pos.x + 1;
        const storageY = (room.storage as StructureStorage).pos.y;
        const visited = new RoomArray();
        const costRoad = new RoomArray<number>().init();
        const costRoad2 = new RoomArray<number>().init();
        const roomWalkable = new RoomArray<number>();
        roomWalkable.init();
        roomWalkable.initRoomTerrainWalkAble(room.name);

        const queMin = new PriorityQueue(true);
        const queMax = new PriorityQueue(false);

        // 1) 从“可走且是 roomManor 边缘”的格子出发，算到各格的距离
        visited.init();
        roomManor.forEach((x: number, y: number, val: number) => {
            if (roomWalkable.get(x, y) && val == 1) {
                let nd: any = undefined;
                roomManor.forNear((x1: number, y1: number, val1: number) => {
                    if (roomWalkable.get(x1, y1) && !val1 && !nd) nd = NewNode(1, x, y);
                }, x, y);
                if (nd) {
                    queMin.push(nd);
                    visited.exec(nd.x, nd.y, 1);
                }
            }
        });
        queMin.whileNoEmpty((nd: any) => {
            roomManor.forNear((x: number, y: number, val: number) => {
                if (!visited.exec(x, y, 1) && val > 0) queMin.push(NewNode(nd.k + 1, x, y));
            }, nd.x, nd.y);
            roomManor.set(nd.x, nd.y, nd.k);
        });
        roomManor.forEach((x: number, y: number) => {
            HelperVisual.showText(room.name, roomManor.get(x, y), { x, y }, "blue");
        });

        queMin.push(NewNode(1, storageX, storageY));

        // 2) 把建筑写进可走图（rampart 不挡路），并标记建筑近邻需要修路
        for (const k in structMap) {
            structMap[k].forEach((e: any) => {
                if (k == STRUCTURE_RAMPART && roomWalkable.get(e.x, e.y)) return;
                roomWalkable.set(e.x, e.y, k as any);
            });
        }
        for (const k in structMap) {
            structMap[k].forEach((e: any) => {
                if (k == STRUCTURE_RAMPART || k == STRUCTURE_WALL || k == STRUCTURE_LINK
                    || k == STRUCTURE_CONTAINER || k == STRUCTURE_EXTRACTOR) return;
                costRoad.forNear((x: number, y: number) => {
                    costRoad.set(x, y, 1);
                    costRoad2.set(x, y, 1);
                }, e.x, e.y);
            });
        }
        // 把“建筑近邻”周围 1 格也标上（除了空白处）
        costRoad2.forEach((x: number, y: number, val: number) => {
            if (val == 0) {
                costRoad.forNear((x1: number, y1: number) => costRoad.set(x1, y1, 0), x, y);
            }
        });

        // 3) BFS：从中心出发算到每格的距离（rampart 可走）
        visited.init();
        queMin.whileNoEmpty((nd: any) => {
            roomWalkable.forNear((x: number, y: number, val: number) => {
                if (!visited.exec(x, y, 1) && (val > 0 || (val as any) == STRUCTURE_RAMPART)) {
                    queMin.push(NewNode(nd.k + 1, x, y));
                }
            }, nd.x, nd.y);
            roomWalkable.set(nd.x, nd.y, nd.k);
        });

        // 4) 用最大堆从远到近，把必须连的点接成路
        costRoad.forEach((x: number, y: number, val: number) => {
            if (val && roomWalkable.get(x, y) > 0) queMax.push(NewNode(roomWalkable.get(x, y), x, y));
        });
        queMax.whileNoEmpty((nd: any) => {
            roomWalkable.forNear((x: number, y: number, val: number) => {
                if (val < nd.k && roomWalkable.get(x, y) > 0) {
                    costRoad.set(x, y, 1);
                    if (roomManor.get(x, y) > 3) queMax.push(NewNode(val, x, y));
                }
            }, nd.x, nd.y);
            roomWalkable.set(nd.x, nd.y, STRUCTURE_ROAD as any);
        });

        structMap["road"] = [];
        roomWalkable.forEach((x: number, y: number, val: number) => {
            if ((val as any) == STRUCTURE_ROAD) structMap["road"].push({ x, y });
        });

        // 5) costMatrix：边界更贵（防止绕到房外），给每个 container 连最短外矿路
        const costs = new PathFinder.CostMatrix();
        const terrain = new Room.Terrain(room.name);
        for (let i = 0; i < 50; i++) {
            for (let j = 0; j < 50; j++) {
                const te = terrain.get(i, j);
                if (i >= 40 || i < 10 || j >= 40 || j < 10) {
                    costs.set(i, j, te == TERRAIN_MASK_WALL ? 255 : (te == TERRAIN_MASK_SWAMP ? 5 : 3));
                } else {
                    costs.set(i, j, te == TERRAIN_MASK_WALL ? 255 : (te == TERRAIN_MASK_SWAMP ? 4 : 2));
                }
            }
        }
        for (const struct of OBSTACLE_OBJECT_TYPES as unknown as string[]) {
            if (structMap[struct] && struct != STRUCTURE_RAMPART && struct != STRUCTURE_CONTAINER && struct != STRUCTURE_ROAD) {
                structMap[struct].forEach((e: any) => costs.set(e.x, e.y, 255));
            }
        }
        for (const o of [room.controller, room.mineral, ...(room.source || [])] as any[]) {
            if (o?.pos) costs.set(o.pos.x, o.pos.y, 255);
        }
        const workTiles = Utils.roomContainerWorkTiles(room, { planned: structMap["container"] || [] });
        structMap["road"] = structMap["road"].filter(({ x, y }: any) => !workTiles.has(y * 50 + x));
        structMap["road"].forEach((e: any) => {
            if (costs.get(e.x, e.y) < 255) costs.set(e.x, e.y, 1);
        });
        Utils.preferOffSourceContainers(costs, workTiles);

        const containers = (structMap["container"] || []).slice()
            .sort((a: any, b: any) => Math.hypot(a.x - storageX, a.y - storageY) - Math.hypot(b.x - storageX, b.y - storageY));
        containers.forEach((e: any) => {
            const ret = PathFinder.search(
                new RoomPosition(storageX, storageY, room.name),
                { pos: new RoomPosition(e.x, e.y, room.name), range: 1 },
                { roomCallback: () => costs, maxRooms: 1 },
            );
            if (ret.incomplete) return;
            ret.path.forEach(pos => {
                if (!workTiles.has(pos.y * 50 + pos.x) && costs.get(pos.x, pos.y) != 1) {
                    structMap["road"].push({ x: pos.x, y: pos.y });
                    costs.set(pos.x, pos.y, 1);
                }
            });
        });
    },

    /**
     * 补全围墙/rampart：从建筑外扩 3 格开始 BFS，沿不可走边界圈出墙，
     * 再在墙内侧一格补 rampart。围墙不完整（碰到房间边界）时返回 undefined。
     */
    updateWall(room: Room, structMap: any): any {
        const roomStructures = new RoomArray();
        const roomManor = new RoomArray<number>().init();
        const roomWalkable = new RoomArray<number>();
        const visited = new RoomArray();
        roomStructures.init();
        visited.init();
        roomWalkable.init();
        roomWalkable.initRoomTerrainWalkAble(room.name);
        const queMin = new PriorityQueue(true);

        for (const k in structMap) {
            structMap[k].forEach((e: any) => {
                if (k == STRUCTURE_ROAD && roomWalkable.get(e.x, e.y)) return;
                roomStructures.set(e.x, e.y, k as any);
                if (k != STRUCTURE_RAMPART && k != STRUCTURE_WALL && k != STRUCTURE_CONTAINER
                    && k != STRUCTURE_LINK && k != STRUCTURE_EXTRACTOR) {
                    roomWalkable.forNear((x: number, y: number) => {
                        if (roomWalkable.get(x, y) && !visited.exec(x, y, 1)) {
                            queMin.push(NewNode(0, x, y));
                        }
                    }, e.x, e.y, 3);
                }
            });
        }

        let WallError = false;
        structMap[STRUCTURE_WALL] = [];
        structMap[STRUCTURE_RAMPART] = [];
        queMin.whileNoEmpty((nd: any) => {
            const struct = roomStructures.get(nd.x, nd.y);
            roomManor.set(nd.x, nd.y, 1);
            if (struct == STRUCTURE_WALL || struct == STRUCTURE_RAMPART) return;
            if (!roomWalkable.get(nd.x, nd.y)) return;
            const isBorder = (e: any): boolean => !(e.x > 0 && e.y > 0 && e.x < 49 && e.y < 49);
            if (isBorder(nd)) WallError = true;
            roomWalkable.forNear((x: number, y: number) => {
                if (roomWalkable.get(x, y) && !visited.exec(x, y, 1)) {
                    queMin.push(NewNode(0, x, y));
                }
            }, nd.x, nd.y);
        });

        if (WallError) {
            Logger.log("Planner", "围墙没维好，建筑会被打到");
            return undefined;
        }
        visited.init();
        roomManor.forEach((x: number, y: number, val: number) => {
            if (!val && roomWalkable.get(x, y)) {
                roomManor.forNear((x1: number, y1: number) => {
                    const struct = roomStructures.get(x1, y1) as any;
                    if ((struct == STRUCTURE_RAMPART || struct == STRUCTURE_WALL)
                        && !visited.exec(x1, y1, 1) && roomManor.get(x1, y1)) {
                        structMap[struct].push({ x: x1, y: y1 });
                    }
                }, x, y);
            }
        });
        return roomManor;
    },

    /** 把当前实际建筑保存成蓝图（内存编码），并移除保存旗标。 */
    saveStructMap(): void {
        const s = Game.flags[SAVE_BLUEPRINT_FLAG];
        if (!s) return;
        const room = Game.rooms[s.pos.roomName];
        if (!room || !room.my) {
            Logger.log("Planner", "房间不是我的，禁止保存");
            return;
        }
        const structs = room.find(FIND_STRUCTURES, {
            filter: (e: any) => (e.my || e.structureType == STRUCTURE_CONTAINER || e.structureType == STRUCTURE_WALL)
                && e.structureType != STRUCTURE_ROAD && e.structureType != STRUCTURE_CONTROLLER,
        });

        const structMap: any = {};
        structs.forEach((e: any) => {
            if (!structMap[e.structureType]) structMap[e.structureType] = [];
            structMap[e.structureType].push(e.pos);
        });

        // 检查蓝图是否用满了该等级的建筑上限（只告警，不阻塞）
        _.keys(CONTROLLER_STRUCTURES).forEach((struct: string) => {
            let len = (CONTROLLER_STRUCTURES as any)[struct][8];
            if (struct == STRUCTURE_RAMPART || struct == STRUCTURE_WALL || struct == STRUCTURE_ROAD) return;
            if (struct == STRUCTURE_LINK) len = 3;
            if (struct == STRUCTURE_CONTAINER) len = 4;
            if (!structMap[struct] || structMap[struct].length < len) {
                const currentLen = structMap[struct] ? structMap[struct].length : 0;
                Logger.log("Planner", struct + " 未使用完:现有" + currentLen + ",最少" + len);
            }
        });

        const roomManor = managerAutoPlanner.updateWall(room, structMap);
        // updateWall 在墙体圈不完整时返回 undefined：继续跑 createRoads 会
        // 对 undefined.forEach 抛错，跳过 s.remove()，旗子卡死并每 tick 报错。
        if (!roomManor) {
            Logger.log("Planner", "saveBlueprint: 围墙不完整，放弃保存并移除旗标");
            s.remove();
            return;
        }
        managerAutoPlanner.createRoads(room, roomManor, structMap);

        _.keys(structMap).forEach((e: string) => {
            structMap[e] = Utils.encodePosArray(structMap[e].map((t: any) => ({ x: t.x, y: t.y })));
        });
        Memory.rooms[s.pos.roomName].structMap = structMap;
        s.remove();
    },

    /** 在指定坐标建一个工地（带同 tick 意图去重与全局上限保护）。 */
    tryCreateCons(pos: RoomPosition, struct: string): boolean {
        const room = Game.rooms[pos.roomName];
        const roomAny = room as any;
        const intentKey = pos.x + ":" + pos.y;
        if (roomAny._constructIntents && roomAny._constructIntents[intentKey]) return false;
        if ((roomAny._construct_builed || 0) >= (roomAny._blueprintTierSiteCeiling ?? Infinity)) return false;
        if (struct === STRUCTURE_ROAD && managerAutoPlanner.roadWorkTiles(room).has(pos.y * 50 + pos.x)) return false;
        if ((room.constructionSite as any).length + (roomAny._construct_builed || 0) < SITE_LIMIT) {
            const head = pos.lookFor(LOOK_STRUCTURES).filter((e: any) => e.structureType == struct).head();
            const site = pos.lookFor(LOOK_CONSTRUCTION_SITES).filter((e: any) => e.structureType == struct).head();
            if (!head && !site) {
                const code = pos.createConstructionSite(struct as BuildableStructureConstant);
                if (code == OK) {
                    roomAny._construct_builed = (roomAny._construct_builed || 0) + 1;
                    roomAny._constructIntents = roomAny._constructIntents || {};
                    roomAny._constructIntents[intentKey] = true;
                    return true;
                }
                // Construction failures were previously silent, which made a
                // global site cap indistinguishable from a broken blueprint.
                // Keep only the latest compact result for console/dashboard
                // diagnosis; no growing error log in Memory.
                if (struct == STRUCTURE_EXTENSION) {
                    room.memory.autoBuild = room.memory.autoBuild || {};
                    room.memory.autoBuild.extensionFailure = {
                        tick: Game.time, code, x: pos.x, y: pos.y,
                        globalSites: Object.keys(Game.constructionSites || {}).length,
                    };
                }
            }
        }
        return false;
    },

    /** 按当前 RCL 的可建数量补该类型工地（道路/container 走特殊逻辑）。 */
    tryCreateStructs(room: Room, structMap: any, struct: string, structCnt = 2500): void {
        if (struct === STRUCTURE_ROAD) {
            if (structMap?.[struct]) managerAutoPlanner.tryCreateRoads(room, structMap);
            return;
        }
        // Below RCL6 only containers serving an energy source or controller qualify.
        if (struct === STRUCTURE_CONTAINER && (room.level as number) < 6) {
            managerAutoPlanner.ensureSourceContainers(room, structMap);
            return;
        }
        structCnt = Math.min(structCnt, (CONTROLLER_STRUCTURES as any)[struct][room.level as number]);
        if (structMap[struct]) {
            const roomAny = room as any;
            const built = roomAny[struct] && roomAny[struct].length > -1 ? roomAny[struct].length : (roomAny[struct] ? 1 : 0);
            const queued = (room.constructionSite as any).filter((e: any) => e.structureType == struct).length;
            let missing = structCnt - built - queued;
            if (missing > 0) {
                // RCL 分级蓝图是有序的：只能使用当前等级的前 N 个槽位，不能
                // 为了补数量提前占用后续 RCL 的 extension 位置。
                const str2Pos = Utils.decodePosArray(structMap[struct]);
                str2Pos.take(structCnt).forEach((e: any) => {
                    if (missing > 0 && managerAutoPlanner.tryCreateCons(new RoomPosition(e.x, e.y, room.name), struct)) missing--;
                });
            }
        }
    },

    /** 删除当前 RCL 之外的 extension 工地，保持严格的分级蓝图。 */
    pruneOutOfTierExtensionSites(room: Room): void {
        const encoded = room.memory.structMap && room.memory.structMap[STRUCTURE_EXTENSION];
        if (!encoded) return;
        const limit = (CONTROLLER_STRUCTURES as any)[STRUCTURE_EXTENSION][room.level as number];
        const allowed: { [key: string]: boolean } = {};
        Utils.decodePosArray(encoded).take(limit).forEach((pos: any) => {
            allowed[pos.x + ":" + pos.y] = true;
        });
        (room.constructionSite as any)
            .filter((site: any) => site.structureType == STRUCTURE_EXTENSION
                && !allowed[site.pos.x + ":" + site.pos.y])
            .forEach((site: any) => site.remove());
    },

    /** 可视化蓝图（手动调用，开销大）。 */
    showRoomStructures(roomName: string, structMap: any): void {
        const roomStructs = new RoomArray<string>().init();
        const visual = new RoomVisual(roomName);
        if (structMap["road"]) structMap["road"].forEach((e: any) => roomStructs.set(e.x, e.y, "road"));
        _.keys(CONTROLLER_STRUCTURES).forEach((struct: string) => {
            if (!structMap[struct]) return;
            if (struct == "road") {
                structMap[struct].forEach((e: any) => {
                    roomStructs.forNear((x: number, y: number, val: string) => {
                        if (val == "road" && ((e.x >= x && e.y >= y) || (e.x > x && e.y < y))) {
                            visual.line(x, y, e.x, e.y, { color: structuresColor[struct] });
                        }
                    }, e.x, e.y);
                    visual.text(structuresShape[struct], e.x, e.y + 0.25, { color: structuresColor[struct], opacity: 0.75, font: 1 });
                });
            } else {
                structMap[struct].forEach((e: any) => visual.text(structuresShape[struct], e.x, e.y + 0.25, { color: structuresColor[struct], opacity: 0.75, font: 1 }));
            }
        });
    },

    /** 低级房自动造 spawn/extension（节流：每 ~150 tick 一次）。 */
    tryAutoBuildLowLevel0(room: Room): void {
        if (room.memory.structMap && (global.isSaveCpu === false || Game.cpu.bucket > 50)
            && (global.taskDispatchThrottle === false || (Game.time + room.hashCode()) % 150 == 0)) {
            managerAutoPlanner.tryCreateStructs(room, room.memory.structMap, STRUCTURE_SPAWN);
            managerAutoPlanner.tryCreateStructs(room, room.memory.structMap, STRUCTURE_EXTENSION);
        }
    },

    // ---- 第 2 部分占位（下一轮实现，当前仅供类型检查通过） ----
    /** TODO(part2)：按 structMap["road"] 补道路工地。 */
    tryCreateRoads(room: Room, structMap: any): boolean {
        void room; void structMap;
        return false;
    },
    /** TODO(part2)：container 工作位（避让采能格）。 */
    roadWorkTiles(room: Room): Set<number> {
        void room;
        return new Set();
    },
    /** TODO(part2)：低级房 source/controller container 优先建造。 */
    ensureSourceContainers(room: Room, structMap?: any): boolean {
        void room; void structMap;
        return false;
    },
};

// 这些方法在后续分片中追加（tryCreateRoads / roadWorkTiles / ensureSourceContainers 等）。
global.ManagerAutoPlanner = managerAutoPlanner;

export { managerAutoPlanner };
