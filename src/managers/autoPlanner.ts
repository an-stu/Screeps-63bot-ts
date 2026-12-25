/**
 * 自动建造（原 modules/manager_autoPlanner.js，global.ManagerAutoPlanner）。
 *
 * 职责：把 structMap 蓝图按 RCL 分级逐步落成工地；把蓝图里的 rampart/wall/road
 * 按“围墙完整、道路连通”的规则补全后写回 Memory.rooms[x].structMap。
 *
 * 控制台操作：
 *   saveBlueprint 旗子：把当前房间的实际建筑保存成蓝图
 *   showBlueprint 旗子：显示房间蓝图
 *   autoBlueprint + pa/pb/pc/pm 旗子：按旗子位置自动规划蓝图
 *   storagePos 旗子：指定 storage 位置（布局规划器使用）
 *   block_范围_后缀 旗子：屏蔽一块区域
 */
import { RoomArray } from "../core/roomArray";
import { PriorityQueue } from "../core/priorityQueue";
import { isBorderBand, syncWebBuildFlag } from "./planner";

/** “保存蓝图”触发旗标名。 */
const SAVE_BLUEPRINT_FLAG = "saveBlueprint";

/** 房间工地上限（游戏硬上限 10 个/房）。 */
const SITE_LIMIT = 10;

/**
 * 分层蓝图判 complete 之后的复查周期（tick）。nuke/拆除会在之后抹掉已建结构，
 * 不复查就永远没人补（实测 shard2 W31N51 被炸掉 6 extension + 1 link）。
 */
const BLUEPRINT_TIER_AUDIT_INTERVAL = 600;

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
            if (roomWalkable.get(x, y) && val === 1) {
                let nd: any;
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
                if (k === STRUCTURE_RAMPART && roomWalkable.get(e.x, e.y)) return;
                roomWalkable.set(e.x, e.y, k as any);
            });
        }
        for (const k in structMap) {
            structMap[k].forEach((e: any) => {
                if (k === STRUCTURE_RAMPART || k === STRUCTURE_WALL || k === STRUCTURE_LINK
                    || k === STRUCTURE_CONTAINER || k === STRUCTURE_EXTRACTOR) return;
                costRoad.forNear((x: number, y: number) => {
                    costRoad.set(x, y, 1);
                    costRoad2.set(x, y, 1);
                }, e.x, e.y);
            });
        }
        // 把“建筑近邻”周围 1 格也标上（除了空白处）
        costRoad2.forEach((x: number, y: number, val: number) => {
            if (val === 0) {
                costRoad.forNear((x1: number, y1: number) => costRoad.set(x1, y1, 0), x, y);
            }
        });

        // 3) BFS：从中心出发算到每格的距离（rampart 可走）
        visited.init();
        queMin.whileNoEmpty((nd: any) => {
            roomWalkable.forNear((x: number, y: number, val: number) => {
                if (!visited.exec(x, y, 1) && (val > 0 || (val as any) === STRUCTURE_RAMPART)) {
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

        structMap.road = [];
        roomWalkable.forEach((x: number, y: number, val: number) => {
            if ((val as any) === STRUCTURE_ROAD) structMap.road.push({ x, y });
        });

        // 5) costMatrix：边界更贵（防止绕到房外），给每个 container 连最短外矿路
        const costs = new PathFinder.CostMatrix();
        const terrain = new Room.Terrain(room.name);
        for (let i = 0; i < 50; i++) {
            for (let j = 0; j < 50; j++) {
                const te = terrain.get(i, j);
                if (i >= 40 || i < 10 || j >= 40 || j < 10) {
                    costs.set(i, j, te === TERRAIN_MASK_WALL ? 255 : (te === TERRAIN_MASK_SWAMP ? 5 : 3));
                } else {
                    costs.set(i, j, te === TERRAIN_MASK_WALL ? 255 : (te === TERRAIN_MASK_SWAMP ? 4 : 2));
                }
            }
        }
        for (const struct of OBSTACLE_OBJECT_TYPES as unknown as string[]) {
            if (structMap[struct] && struct !== STRUCTURE_RAMPART && struct !== STRUCTURE_CONTAINER && struct !== STRUCTURE_ROAD) {
                structMap[struct].forEach((e: any) => costs.set(e.x, e.y, 255));
            }
        }
        for (const o of [room.controller, room.mineral, ...(room.source || [])] as any[]) {
            if (o?.pos) costs.set(o.pos.x, o.pos.y, 255);
        }
        const workTiles = Utils.roomContainerWorkTiles(room, { planned: structMap.container || [] });
        structMap.road = structMap.road.filter(({ x, y }: any) => !workTiles.has(y * 50 + x));
        structMap.road.forEach((e: any) => {
            if (costs.get(e.x, e.y) < 255) costs.set(e.x, e.y, 1);
        });
        Utils.preferOffSourceContainers(costs, workTiles);

        const containers = (structMap.container || []).slice()
            .sort((a: any, b: any) => Math.hypot(a.x - storageX, a.y - storageY) - Math.hypot(b.x - storageX, b.y - storageY));
        containers.forEach((e: any) => {
            const ret = PathFinder.search(
                new RoomPosition(storageX, storageY, room.name),
                { pos: new RoomPosition(e.x, e.y, room.name), range: 1 },
                { roomCallback: () => costs, maxRooms: 1 },
            );
            if (ret.incomplete) return;
            ret.path.forEach(pos => {
                if (!workTiles.has(pos.y * 50 + pos.x) && costs.get(pos.x, pos.y) !== 1) {
                    structMap.road.push({ x: pos.x, y: pos.y });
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
                if (k === STRUCTURE_ROAD && roomWalkable.get(e.x, e.y)) return;
                roomStructures.set(e.x, e.y, k as any);
                if (k !== STRUCTURE_RAMPART && k !== STRUCTURE_WALL && k !== STRUCTURE_CONTAINER
                    && k !== STRUCTURE_LINK && k !== STRUCTURE_EXTRACTOR) {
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
            if (struct === STRUCTURE_WALL || struct === STRUCTURE_RAMPART) return;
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
                    if ((struct === STRUCTURE_RAMPART || struct === STRUCTURE_WALL)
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
            filter: (e: any) => (e.my || e.structureType === STRUCTURE_CONTAINER || e.structureType === STRUCTURE_WALL)
                && e.structureType !== STRUCTURE_ROAD && e.structureType !== STRUCTURE_CONTROLLER,
        });

        const structMap: any = {};
        structs.forEach((e: any) => {
            if (!structMap[e.structureType]) structMap[e.structureType] = [];
            structMap[e.structureType].push(e.pos);
        });

        // 检查蓝图是否用满了该等级的建筑上限（只告警，不阻塞）
        _.keys(CONTROLLER_STRUCTURES).forEach((struct: string) => {
            let len = (CONTROLLER_STRUCTURES as any)[struct][8];
            if (struct === STRUCTURE_RAMPART || struct === STRUCTURE_WALL || struct === STRUCTURE_ROAD) return;
            if (struct === STRUCTURE_LINK) len = 3;
            if (struct === STRUCTURE_CONTAINER) len = 4;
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

    /** 安全重建期该格位于要塞外围且尚未有 rampart 时返回 true。 */
    needsPerimeterCover(room: Room, pos: RoomPosition, structures: any[]): boolean {
        return room.memory?.safeRecovery
            && global.StationDefense?.specialConfig?.(room)?.perimeterTiles?.has(pos.x + "," + pos.y)
            && !structures.some((s: any) => s.structureType === STRUCTURE_RAMPART);
    },

    /** 在指定坐标建一个工地（带同 tick 意图去重与全局上限保护）。 */
    tryCreateCons(pos: RoomPosition, struct: string): boolean {
        const room = Game.rooms[pos.roomName];
        if (room.memory?.deferNukeRebuild && global.StationWork?.inNukeBlast?.(room, pos)) return false;
        if (room.memory?.safeRecovery && struct === STRUCTURE_CONTAINER
            && managerAutoPlanner.needsPerimeterCover(room, pos, pos.lookFor(LOOK_STRUCTURES))) struct = STRUCTURE_RAMPART;
        const roomAny = room as any;
        const intentKey = pos.x + ":" + pos.y;
        if (roomAny._constructIntents && roomAny._constructIntents[intentKey]) return false;
        if ((roomAny._construct_builed || 0) >= (roomAny._blueprintTierSiteCeiling ?? Infinity)) return false;
        if (struct === STRUCTURE_ROAD && managerAutoPlanner.roadWorkTiles(room).has(pos.y * 50 + pos.x)) return false;
        if ((room.constructionSite as any).length + (roomAny._construct_builed || 0) < SITE_LIMIT || roomAny._recoveryPlacement
            || (struct === STRUCTURE_ROAD && roomAny._recoveryRoadPlacement)) {
            const head = pos.lookFor(LOOK_STRUCTURES).filter((e: any) => e.structureType === struct).head();
            const site = pos.lookFor(LOOK_CONSTRUCTION_SITES).filter((e: any) => e.structureType === struct).head();
            if ((head || site) && isBorderBand(pos.x, pos.y)) {
                syncWebBuildFlag(room.name, pos.x, pos.y, struct, false);
            }
            if (!head && !site) {
                const code = pos.createConstructionSite(struct as BuildableStructureConstant);
                if (code === OK) {
                    if (isBorderBand(pos.x, pos.y)) syncWebBuildFlag(room.name, pos.x, pos.y, struct, false);
                    roomAny._construct_builed = (roomAny._construct_builed || 0) + 1;
                    roomAny._constructIntents = roomAny._constructIntents || {};
                    roomAny._constructIntents[intentKey] = true;
                    return true;
                }
                if (code === ERR_INVALID_TARGET && isBorderBand(pos.x, pos.y)
                    && syncWebBuildFlag(room.name, pos.x, pos.y, struct, true)) {
                    Logger.warning("Planner",
                        `${room.name} (${pos.x},${pos.y}) ${struct} 位于边界两格被 runtime 拦截(-7)，已插旗，请在网页端手动建造`);
                }
                // Construction failures were previously silent, which made a
                // global site cap indistinguishable from a broken blueprint.
                // Keep only the latest compact result for console/dashboard
                // diagnosis; no growing error log in Memory.
                if (struct === STRUCTURE_EXTENSION) {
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
            const queued = (room.constructionSite as any).filter((e: any) => e.structureType === struct).length;
            let missing = structCnt - built - queued;
            if (missing > 0) {
                // RCL 分级蓝图是有序的：只能使用当前等级的前 N 个槽位，不能
                // 为了补数量提前占用后续 RCL 的 extension 位置。
                const str2Pos = Utils.decodePosArray(structMap[struct]);
                str2Pos.take(structCnt).forEach((e: any) => {
                    if (["tower", "spawn", "extension", "terminal"].includes(struct)
                        && global.StationWork?.inNukeBlast?.(room, e)) return;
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
            .filter((site: any) => site.structureType === STRUCTURE_EXTENSION
                && !allowed[site.pos.x + ":" + site.pos.y])
            .forEach((site: any) => site.remove());
    },

    /** 可视化蓝图（手动调用，开销大）。 */
    showRoomStructures(roomName: string, structMap: any): void {
        const roomStructs = new RoomArray<string>().init();
        const visual = new RoomVisual(roomName);
        if (structMap.road) structMap.road.forEach((e: any) => roomStructs.set(e.x, e.y, "road"));
        _.keys(CONTROLLER_STRUCTURES).forEach((struct: string) => {
            if (!structMap[struct]) return;
            if (struct === "road") {
                structMap[struct].forEach((e: any) => {
                    roomStructs.forNear((x: number, y: number, val: string) => {
                        if (val === "road" && ((e.x >= x && e.y >= y) || (e.x > x && e.y < y))) {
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
            && (global.taskDispatchThrottle === false || (Game.time + room.hashCode()) % 150 === 0)) {
            managerAutoPlanner.tryCreateStructs(room, room.memory.structMap, STRUCTURE_SPAWN);
            managerAutoPlanner.tryCreateStructs(room, room.memory.structMap, STRUCTURE_EXTENSION);
        }
    },

    /**
     * 低级房（RCL<6）优先建 source/controller 旁边的 container。
     *
     * 用蓝图位置与现有 container/工地进行匹配：先 source，后 controller；
     * 允许一次超过 10 工地上限，但会登记意图，防止本 tick 的通用规划重复建。
     */
    ensureSourceContainers(room: Room, structMap?: any): void {
        structMap = structMap || room.memory.structMap;
        const roomAny = room as any;
        if (!room.my || !structMap || !structMap[STRUCTURE_CONTAINER]
            || roomAny._priorityContainerIntentTick === Game.time) return undefined;
        const sources = room.source || [];
        const planned = Utils.decodePosArray(structMap[STRUCTURE_CONTAINER]);
        const near = (a: any, b: any): boolean => !!a && !!b && Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= 1;
        const containers = roomAny[STRUCTURE_CONTAINER] || [];
        const sites = (room.constructionSite as any) || [];
        const covered = (target: any): boolean => containers.some((c: any) => near(c.pos, target))
            || sites.some((s: any) => s.structureType === STRUCTURE_CONTAINER && near(s.pos, target));
        const tryBlueprintContainerNear = (target: any): boolean => {
            if (!target || covered(target)) return false;
            for (const spot of planned) {
                if (!near(spot, target)) continue;
                const structures = room.lookForAt(LOOK_STRUCTURES, spot.x, spot.y);
                if (room.memory?.safeRecovery && managerAutoPlanner.needsPerimeterCover(room, spot, structures)) {
                    managerAutoPlanner.tryCreateCons(room.getPositionAt(spot.x, spot.y) as RoomPosition, STRUCTURE_RAMPART);
                    continue;
                }
                // Containers may legally share a tile with a road or rampart.
                // Other built structures and any existing site make this slot unusable.
                if (structures.some((s: any) => s.structureType !== STRUCTURE_ROAD
                    && s.structureType !== STRUCTURE_RAMPART)) continue;
                if (room.lookForAt(LOOK_CONSTRUCTION_SITES, spot.x, spot.y).length) continue;
                const intentKey = spot.x + ":" + spot.y;
                if (roomAny._constructIntents && roomAny._constructIntents[intentKey]) continue;
                const pos = room.getPositionAt(spot.x, spot.y);
                if (pos && pos.createConstructionSite(STRUCTURE_CONTAINER) === OK) {
                    roomAny._priorityContainerIntentTick = Game.time;
                    roomAny._construct_builed = (roomAny._construct_builed || 0) + 1;
                    roomAny._constructIntents = roomAny._constructIntents || {};
                    roomAny._constructIntents[intentKey] = true;
                    return true;
                }
            }
            return false;
        };
        for (const source of sources) {
            if (tryBlueprintContainerNear(source.pos)) return undefined;
        }
        // A source with no usable planned tile must not strand the controller
        // forever; after exhausting source candidates, fall through to its own
        // adjacent blueprint slot.
        if (room.controller) tryBlueprintContainerNear(room.controller.pos);
        return undefined;
    },

    /** 低级房例行建造（每 ~150 tick）：extension/container/tower/storage/road。 */
    tryAutoBuildLowLevel800(room: Room): void {
        // Refill a small road queue independently of the general site cap.
        if (room.my && room.memory.safeRecovery && room.memory.structMap?.road
            && room.spawn?.length && room.extension?.length >= 20
            && Game.time >= (room.memory.nextBlueprintRoadCheck || 0)) {
            room.memory.nextBlueprintRoadCheck = Game.time + 25 + (room.hashCode() & 7);
            managerAutoPlanner.tryCreateRoads(room, room.memory.structMap);
        }
        if (room.memory.structMap && (global.isSaveCpu === false || Game.cpu.bucket > 50)
            && (global.taskDispatchThrottle === false || (Game.time + room.hashCode()) % 150 === 0)) {
            // Source/controller containers precede other sites. Only RCL6+
            // rooms may also queue the other blueprint slots (e.g. mineral).
            managerAutoPlanner.ensureSourceContainers(room);
            managerAutoPlanner.tryCreateStructs(room, room.memory.structMap, STRUCTURE_EXTENSION);
            if ((room.level as number) >= 6) managerAutoPlanner.tryCreateStructs(room, room.memory.structMap, STRUCTURE_CONTAINER);
            managerAutoPlanner.tryCreateStructs(room, room.memory.structMap, STRUCTURE_TOWER);
            if (room.extension && room.extension.length >= 20) {
                managerAutoPlanner.tryCreateStructs(room, room.memory.structMap, STRUCTURE_STORAGE);
            }
            managerAutoPlanner.tryCreateStructs(room, room.memory.structMap, STRUCTURE_ROAD);
        }
    },

    /** 只给显式开启 autoBuildLabs 的房间补 lab 工地（17 tick 错峰）。 */
    tryAutoBuildPinnedLabs(room: Room): void {
        // An explicitly approved room may build existing lab blueprint
        // points without turning on the shard-wide planner. 17 is coprime
        // with the economy pass (7/14 ticks).
        if (!room.my || room.memory.autoBuildLabs !== true || (room.level as number) < 6
            || MIN_CPU || (global.isSaveCpu !== false && Game.cpu.bucket <= 500)
            || (global.taskDispatchThrottle !== false && (Game.time + room.hashCode()) % 17)) return;
        const structMap = room.memory.structMap;
        if (structMap?.[STRUCTURE_LAB]) managerAutoPlanner.tryCreateStructs(room, structMap, STRUCTURE_LAB);
    },

    /**
     * 本 RCL 蓝图分层是否还有缺口（只读判定，供低频复查使用）。
     *
     * 分层一旦判 complete 就不再复查，而 nuke/拆除会在之后把已建结构抹掉 ——
     * 实测 shard2 W31N51 被核弹炸掉 6 个 extension 和 1 个 link，房间 0 工地、
     * 永远没人补（shard2 的 autoPlanner 关着，只有蓝图路另有维护）。
     */
    blueprintTierHasGap(room: Room): boolean {
        const map = room.memory?.structMap;
        if (!room.my || !map) return false;
        const sites = (room as any).constructionSite || [];
        const types = ["spawn", "extension", "tower", "storage", "container", "link",
            "terminal", "extractor", "lab", "factory", "observer", "powerSpawn", "nuker"];
        for (const type of types) {
            if (!map[type] || (type === "lab" && room.memory.autoBuildLabs === false)) continue;
            const limit = ((CONTROLLER_STRUCTURES as any)[type] || {})[(room.level as number)] || 0;
            if (!limit) continue;
            const planned = Utils.decodeLayoutPositions(map[type]);
            const owned = (room as any)[type];
            const structures = Array.isArray(owned) ? owned : (owned ? [owned] : []);
            const existing = structures.length + sites.filter((s: any) => s.structureType === type).length;
            if (Math.min(limit, planned.length) - existing > 0) return true;
        }
        return false;
    },

    /**
     * RCL7/8 仅缺一座 extension 且边缘格不可建时，按道路邻接
     * 选最近候选格补建。不动已建结构、不复用其它蓝图位，工地成功后才写回。
     */
    restoreLastExtension(room: Room): boolean | undefined {
        const roomAny = room as any;
        const layout = room.memory.structMap;
        if (!room.my || (room.level !== 7 && room.level !== 8) || !room.storage?.my || room.memory.safeRecovery) return;
        const limit = CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION][room.level];
        if (room.extension?.length !== limit - 1 || typeof layout?.extension !== "string"
            || !layout.road || room.constructionSite.length || roomAny._construct_builed
            || Game.time < (room.memory.nextExtensionCheck || 0)) return;
        room.memory.nextExtensionCheck = Game.time + 300;
        const key = (p: any): number => p.x + 50 * p.y;
        const planned: any[] = Utils.decodeLayoutPositions(layout.extension);
        const built = new Set<number>(room.extension.map((s: any) => key(s.pos)));
        // The suffix belongs to future levels. Reserve it in occupied below,
        // but never treat those slots as missing or move them forward.
        const missing = planned.slice(0, limit).filter((p: any) => !built.has(key(p)));
        const failure = room.memory.autoBuild?.extensionFailure;
        const old = missing[0];
        if (planned.length >= limit && planned.length <= CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION][8]) {
            if (missing.length !== 1 || !failure || failure.code !== ERR_INVALID_TARGET
                || !Number.isFinite(failure.tick) || failure.tick > Game.time
                || failure.x !== old.x || failure.y !== old.y || Game.time - failure.tick > 600
                || Math.min(old.x, old.y, 49 - old.x, 49 - old.y) !== 1) return;
        } else if (room.level !== 8 || planned.length !== limit - 1 || missing.length) return;
        if (new Set(planned.map(key)).size !== planned.length || room.find(FIND_MY_CONSTRUCTION_SITES).length
            || room.find(FIND_NUKES).length || room.getHostileCreeps().length) return;
        const occupied = new Set<any>();
        for (const v of Object.values(layout) as any[])
            for (const p of Utils.decodeLayoutPositions(v)) occupied.add(key(p));
        const roads = new Set<number>();
        const terrain = room.getTerrain();
        const candidates = new Set<number>();
        const around = [-51, -50, -49, -1, 1, 49, 50, 51];
        for (const s of room.find(FIND_STRUCTURES)) {
            const t = key(s.pos);
            occupied.add(t);
            if (s.structureType === STRUCTURE_ROAD) roads.add(t);
        }
        for (const s of [...room.source, room.mineral, room.controller, room.storage, ...room.spawn]) {
            if (!s?.pos) continue;
            const t = key(s.pos);
            occupied.add(t);
            for (const d of around) occupied.add(t + d);
        }
        for (const t of built) for (const d of around) {
            const k = t + d;
            const x = k % 50;
            const y = Math.floor(k / 50);
            if (x < 3 || y < 3 || x > 46 || y > 46 || occupied.has(k) || terrain.get(x, y) !== 0) continue;
            if (around.filter((a: number) => roads.has(k + a)).length >= 2) candidates.add(k);
        }
        const range = (t: number): number => Math.max(Math.abs(t % 50 - room.storage!.pos.x),
            Math.abs(Math.floor(t / 50) - room.storage!.pos.y));
        for (const k of [...candidates].sort((a: number, b: number) => range(a) - range(b) || a - b).slice(0, 3)) {
            const pos = new RoomPosition(k % 50, Math.floor(k / 50), room.name);
            if (pos.lookFor(LOOK_CREEPS).length || pos.lookFor(LOOK_FLAGS).length) continue;
            if (!managerAutoPlanner.tryCreateCons(pos, STRUCTURE_EXTENSION)) {
                if (old && room.memory.autoBuild) room.memory.autoBuild.extensionFailure = failure;
                continue;
            }
            const index = old ? planned.indexOf(old) : planned.length;
            planned[index] = { x: pos.x, y: pos.y };
            layout.extension = Utils.encodePosArray(planned);
            room.memory.extensionCorrection = { tick: Game.time, index, old, slot: planned[index] };
            if (old) syncWebBuildFlag(room.name, old.x, old.y, STRUCTURE_EXTENSION, false);
            if (room.memory.autoBuild) delete room.memory.autoBuild.extensionFailure;
            return true;
        }
        return undefined;
    },

    /** RCL 变化时打开新蓝图槽位（不重算布局）。 */
    tryBuildOnRclChange(room: Room): any {
        if (!room.my || !room.memory?.structMap || !room.level) return;
        const roomAny = room as any;
        const last = roomAny.memory.blueprintTierBuild;
        const tier = room.level;
        if (!last || last.rcl !== tier) {
            // Spread the first rollout over a few ticks; real upgrades run immediately.
            room.memory.blueprintTierBuild = { rcl: tier, nextTick: Game.time + (last ? 0 : (room.hashCode() & 3)) };
        }
        const check = room.memory.blueprintTierBuild;
        if (MIN_CPU || (global.isSaveCpu !== false && Game.cpu.bucket <= 500)) return;
        if (check.nextTick == null) {
            // 上一次判 complete 之后 nextTick 被删掉，于是**永远不再复查**：
            // 之后被 nuke 炸掉的 in-tier 结构没有任何补建路径。改成低频复查
            // （按房间错峰），真有缺口才继续走分层补建，没缺口就零成本返回。
            if (Game.time < (room.memory.nextBlueprintTierAudit || 0)) return;
            room.memory.nextBlueprintTierAudit = Game.time
                + BLUEPRINT_TIER_AUDIT_INTERVAL + (Math.abs(room.hashCode()) % 300);
            if (tier >= 7 && managerAutoPlanner.restoreLastExtension?.(room)) return;
            if (!managerAutoPlanner.blueprintTierHasGap(room)) return;
        } else if (Game.time < check.nextTick) return;
        // If an individual damaged blueprint throws, do not repeat it every tick.
        check.nextTick = Game.time + 61;
        if (tier >= 7 && managerAutoPlanner.restoreLastExtension?.(room)) return;
        const result = managerAutoPlanner.tryCurrentBlueprintTier(room);
        check.state = result.state;
        if (result.state === "complete") delete check.nextTick;
        else check.nextTick = Game.time + (result.state === "blocked" ? 61 : 5);
        return result;
    },

    /** 按当前 RCL 只排队“已批准”的位置，保留首个 spawn 与防御优先级。 */
    tryCurrentBlueprintTier(room: Room): { placed: number; state: string } {
        const roomAny = room as any;
        const map = room.memory?.structMap;
        if (!room.my || !map) return { state: "complete", placed: 0 };
        const sites = room.constructionSite as any[];
        const start = roomAny._construct_builed || 0;
        const gameAny = Game as any;
        const used = gameAny._blueprintTierSiteCount ?? (gameAny._blueprintTierSiteCount = Object.keys(Game.constructionSites || {}).length);
        const recovery = (room.level as number) >= 6 && (!room.spawn?.length || !room.storage || !room.terminal);
        // Roads queued at RCL1 can still occupy every room slot after upgrade.
        // Admit the first hive extensions without expanding the road budget.
        const bootstrap = (room.level as number) >= 2 && (room.level as number) < 6 && room.spawn?.length
            && sites.length + start >= 10 && map.extension && sites.some((s: any) => s.structureType === "road")
            && (room.extension?.length || 0) + sites.filter((s: any) => s.structureType === "extension").length < 5;
        const backlog = (recovery || bootstrap) && sites.length + start >= 10;
        // A full queue of extensions must never exclude the first storage
        // or terminal. Only missing core sites can exceed this room's quota.
        const budget = Math.min((global.MAX_CONSTRUCTION_SITES || 100) - used,
            backlog ? 3 : 10 - sites.length - start);
        if (budget <= 0) return { state: "queued", placed: 0 };
        // 用户 2026-12-17（W31N51）：safeRecovery 房按核弹阶段选序 —— 落地前先补齐
        // road/container/link/extractor/lab 等外围与基础设施（爆区里的核心由
        // deferNukeRebuild 挡住，不占队头）；落地后立刻 terminal → storage，再补其余。
        const safeRecovery = recovery && room.memory?.safeRecovery === true && room.spawn?.length > 0;
        const nukePending = safeRecovery && (global.StationWork?.nukesInRoom?.(room) || []).length > 0;
        const priority = bootstrap ? ["tower", "extension"]
            : nukePending ? ["container", "link", "extractor", "lab", "tower", "spawn", "extension", "terminal", "storage"]
            : safeRecovery ? ["terminal", "storage", "tower", "spawn", "extension", "container", "link", "extractor", "lab"]
            : backlog ? ["tower", "spawn", "extension", "terminal", "storage"]
            : recovery ? ["tower", "spawn", "extension", "terminal", "storage", "container", "link",
                "extractor", "lab", "factory", "observer", "powerSpawn", "nuker", "road"]
            : ["spawn", "extension", "tower", "storage", "container", "link", "terminal", "extractor",
                "lab", "factory", "observer", "powerSpawn", "nuker", "road"];
        let pending = false;
        let queued = false;
        if (backlog) roomAny._recoveryPlacement = true;
        roomAny._blueprintTierSiteCeiling = start + budget;
        try {
            for (const type of priority) {
                if (recovery && type !== "tower" && type !== "spawn" && !room.find(FIND_MY_SPAWNS).length) {
                    queued = true;
                    break;
                }
                // Keep low-RCL bootstrap focus on the first spawn until it has been built.
                if (type === "extension" && !room.find(FIND_MY_SPAWNS).length) {
                    queued = !!map.spawn;
                    break;
                }
                if (!map[type] || (type === "lab" && room.memory.autoBuildLabs === false)) continue;
                const limit = (CONTROLLER_STRUCTURES as any)[type]?.[room.level as number] || 0;
                if (!limit) continue;
                const planned = Utils.decodeLayoutPositions(map[type]);
                const structures = Array.isArray(roomAny[type]) ? roomAny[type] : (roomAny[type] ? [roomAny[type]] : []);
                const existing = structures.concat(sites.filter((s: any) => s.structureType === type));
                let missing: number;
                if (type === "road") {
                    const key = (p: any): number => p.x + 50 * p.y;
                    const occupied = new Set(existing.map((s: any) => key(s.pos)));
                    const work = managerAutoPlanner.roadWorkTiles(room);
                    missing = planned.filter((p: any) => !occupied.has(key(p)) && !work.has(key(p))).length;
                } else if (type === "container" && (room.level as number) < 6) {
                    const near = (a: any, b: any): boolean => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= 1;
                    const targets = [...(room.source || []), room.controller].filter((s: any) => s?.pos);
                    missing = targets.filter((t: any) => planned.some((p: any) => near(p, t.pos))
                        && !existing.some((s: any) => near(s.pos, t.pos))).length;
                } else {
                    missing = Math.min(limit, planned.length) - existing.length;
                }
                if (missing <= 0) continue;
                const before = roomAny._construct_builed || 0;
                if (before - start >= budget) { queued = true; break; }
                const cap = backlog && type === "extension" ? Math.min(limit, (room.extension?.length || 0) + 5)
                    : backlog && type === "tower" && !room.memory.disableTowerRepair ? 1 : limit;
                if (backlog && existing.length >= cap) continue;
                managerAutoPlanner.tryCreateStructs(room, map, type, cap);
                const added = (roomAny._construct_builed || 0) - before;
                if (added < missing) {
                    if (added || (roomAny._construct_builed || 0) - start >= budget) queued = true;
                    else pending = true;
                }
            }
        } finally {
            delete roomAny._blueprintTierSiteCeiling;
            if (backlog) delete roomAny._recoveryPlacement;
            gameAny._blueprintTierSiteCount += (roomAny._construct_builed || 0) - start;
        }
        const placed = (roomAny._construct_builed || 0) - start;
        return { placed, state: queued || backlog ? "queued" : pending ? "blocked" : "complete" };
    },

    /** 高等级房例行扩建：extension 缺口优先，其次道路检查与其余建筑。 */
    tryAutoBuildHighLevel(room: Room): void {
        // min-CPU 模式下 worker（ROLE_PRIORITY -5）不执行，规划出的工地没人
        // 建：跳过 prune/例行扩建/道路补建，省下每个经济 pass 的扫描。
        // 唯一例外：extension 覆盖率 <60% 会直接卡死房间发展（spawn 无法
        // 产大爬），这个逃生门保留 bucket>300 的低门槛。
        if (MIN_CPU) {
            const emergencyLimit = (CONTROLLER_STRUCTURES as any)[STRUCTURE_EXTENSION][room.level as number];
            if (room.memory.structMap && room.extension.length < emergencyLimit * 0.6
                && Game.cpu.bucket > 300) {
                managerAutoPlanner.tryCreateStructs(room, room.memory.structMap, STRUCTURE_EXTENSION);
            }
            return;
        }
        // Extension 是 Spawn 能力的一部分。只要有缺口，每次经济调度（5 tick）
        // 都立即尝试；满额后才退回零成本的 150-tick 检查。
        if (room.memory.structMap) managerAutoPlanner.pruneOutOfTierExtensionSites(room);
        const extensionLimit = (CONTROLLER_STRUCTURES as any)[STRUCTURE_EXTENSION][room.level as number];
        const extensionQueued = (room.constructionSite as any).filter((e: any) => e.structureType === STRUCTURE_EXTENSION).length;
        const extensionMissing = room.extension.length + extensionQueued < extensionLimit;
        const hasReserve = global.isSaveCpu === false || Game.cpu.bucket > 500;
        if (hasReserve && room.memory.structMap && (extensionMissing
            || (global.taskDispatchThrottle !== false && (Game.time + room.hashCode()) % 150 === 0))) {
            managerAutoPlanner.tryCreateStructs(room, room.memory.structMap, STRUCTURE_EXTENSION);
        }
        // Old off-plan roads must not hide missing bypasses. Spread exact
        // position checks across economy passes instead of decoding every pass.
        if (hasReserve && room.memory.structMap?.[STRUCTURE_ROAD]
            && Game.time >= (room.memory.nextBlueprintRoadCheck || 0)) {
            room.memory.nextBlueprintRoadCheck = Game.time + 25 + (room.hashCode() & 7);
            managerAutoPlanner.tryCreateRoads(room, room.memory.structMap);
        }
        if (hasReserve && room.memory.structMap
            && (global.taskDispatchThrottle === false || (Game.time + room.hashCode()) % 600 === 0)) {
            _.keys(CONTROLLER_STRUCTURES).forEach((struct: string) => {
                if (struct === STRUCTURE_RAMPART || struct === STRUCTURE_WALL || struct === STRUCTURE_EXTENSION || struct === STRUCTURE_ROAD) return;
                managerAutoPlanner.tryCreateStructs(room, room.memory.structMap, struct);
            });
        }
    },

    /** 道路必须避让的 container 工作位（房级 tick 缓存）。 */
    roadWorkTiles(room: Room): Set<number> {
        const roomAny = room as any;
        return roomAny._roadContainerWorkTiles || (roomAny._roadContainerWorkTiles = Utils.roomContainerWorkTiles(room));
    },

    /** 按蓝图补道路工地（避让工作位与已存在道路）。 */
    tryCreateRoads(room: Room, structMap: any): void {
        if (!structMap?.[STRUCTURE_ROAD]) return;
        const roomAny = room as any;
        const gameAny = Game as any;
        const recovery = room.my && room.memory?.safeRecovery && room.spawn?.length && room.extension?.length >= 20;
        const sites = recovery ? room.find(FIND_CONSTRUCTION_SITES) : (room.constructionSite as any) || [];
        const start = roomAny._construct_builed || 0;
        let budget = 10 - sites.length - start;
        if (recovery) {
            const used = Object.keys(Game.constructionSites || {}).length;
            budget = Math.min(6, 20 - sites.filter((s: any) => s.structureType === STRUCTURE_ROAD).length - start,
                (global.MAX_CONSTRUCTION_SITES || 100) - 10 - used - (gameAny._recoveryRoadIntents || 0));
        }
        if (budget <= 0) return;
        const protectedTiles = managerAutoPlanner.roadWorkTiles(room);
        const occupied = new Set([...(roomAny[STRUCTURE_ROAD] || []), ...sites].map((o: any) => o.pos.y * 50 + o.pos.x));
        if (recovery) roomAny._recoveryRoadPlacement = true;
        try {
            for (const p of Utils.decodeLayoutPositions(structMap[STRUCTURE_ROAD])) {
                const count = roomAny._construct_builed || 0;
                if (count - start >= budget || count >= (roomAny._blueprintTierSiteCeiling ?? Infinity)) break;
                const tile = p.y * 50 + p.x;
                if (protectedTiles.has(tile) || occupied.has(tile)) continue;
                if (recovery && (global.StationWork?.inNukeBlast?.(room, p)
                    || room.getTerrain().get(p.x, p.y) === TERRAIN_MASK_WALL)) continue;
                if (managerAutoPlanner.tryCreateCons(new RoomPosition(p.x, p.y, room.name), STRUCTURE_ROAD) && recovery)
                    gameAny._recoveryRoadIntents = (gameAny._recoveryRoadIntents || 0) + 1;
            }
        } finally {
            if (recovery) delete roomAny._recoveryRoadPlacement;
        }
    },

    /**
     * 只修“被占用的工作位”附近的道路节点：把冲突格改道到旁路，
     * 失败则整条路口保持原样（事务式）。
     */
    planWorkTileRoads(room: Room): { roads: any; added: number[]; removed: number[]; retained: number[] } {
        const layout = room.memory?.structMap;
        const encoded = layout?.[STRUCTURE_ROAD];
        const result = { roads: encoded, added: [] as number[], removed: [] as number[], retained: [] as number[] };
        if (!encoded) return result;
        const protectedTiles = managerAutoPlanner.roadWorkTiles(room);
        const code = (p: any): number => { const q = p?.pos || p; return q?.y * 50 + q?.x; };
        const roads = new Set<number>(Utils.decodeLayoutPositions(encoded).map(code));
        const sites = (room.constructionSite as any) || [];
        const builtRoads = new Set<number>((room[STRUCTURE_ROAD] || []).map(code));
        const roadSites = new Set<number>(sites.filter((s: any) => s.my !== false && s.structureType === STRUCTURE_ROAD).map(code));
        const conflicts = [...protectedTiles].filter(t => roads.has(t) || builtRoads.has(t) || roadSites.has(t)).sort((a, b) => a - b);
        if (!conflicts.length) return result;
        const blockers = new Set<number>([code(room.controller), code(room.mineral), ...(room.source || []).map(code)]);
        for (const [type, positions] of Object.entries(layout)) {
            if (!(OBSTACLE_OBJECT_TYPES as unknown as string[]).includes(type)) continue;
            for (const p of Utils.decodeLayoutPositions(positions)) blockers.add(code(p));
        }
        const actual = (room as any).getStructures ? (room as any).getStructures() : room.find(FIND_STRUCTURES);
        for (const s of actual.concat(sites)) {
            if ((OBSTACLE_OBJECT_TYPES as unknown as string[]).includes(s.structureType)
                || (s.structureType === STRUCTURE_RAMPART && !s.my && !s.isPublic)) blockers.add(code(s));
        }
        const terrain = room.getTerrain();
        let changed = false;
        for (const tile of conflicts) {
            const detour = managerAutoPlanner.findWorkTileRoadBypass(tile, roads, builtRoads, protectedTiles, blockers, terrain);
            if (!detour) { result.retained.push(tile); continue; }
            changed = roads.delete(tile) || changed;
            result.removed.push(tile);
            for (const t of detour) {
                if (!roads.has(t)) { roads.add(t); result.added.push(t); }
            }
        }
        if (result.added.length || changed) {
            result.roads = Utils.encodePosArray([...roads].map(t => ({ x: t % 50, y: Math.floor(t / 50) })));
        }
        return result;
    },

    /** 在冲突格 3 格半径内找一条能连通两端现有道路的旁路（Dijkstra）。 */
    findWorkTileRoadBypass(tile: number, roads: Set<number>, builtRoads: Set<number>, protectedTiles: Set<number>,
        blockers: Set<number>, terrain: RoomTerrain): number[] | undefined {
        const cx = tile % 50;
        const cy = Math.floor(tile / 50);
        const radius = 3;
        const local = new Map<number, number>();
        for (let y = Math.max(1, cy - radius); y <= Math.min(48, cy + radius); y++) {
            for (let x = Math.max(1, cx - radius); x <= Math.min(48, cx + radius); x++) {
                const t = y * 50 + x;
                if (protectedTiles.has(t) || blockers.has(t)) continue;
                const ground = terrain.get(x, y);
                if (ground & TERRAIN_MASK_WALL) continue;
                local.set(t, roads.has(t) || builtRoads.has(t) ? 1 : (ground & TERRAIN_MASK_SWAMP) ? 10 : 4);
            }
        }
        const neighbors = (t: number): number[] => {
            const out: number[] = [];
            const x = t % 50;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if ((!dx && !dy) || x + dx < 1 || x + dx > 48) continue;
                    const n = t + dy * 50 + dx;
                    if (local.has(n)) out.push(n);
                }
            }
            return out;
        };
        // Two occupied road tiles may be one shared bottleneck. Never delete
        // them one at a time based on incomplete local connectivity evidence.
        for (const t of protectedTiles) {
            if (t !== tile && roads.has(t)
                && Math.max(Math.abs(t % 50 - cx), Math.abs(Math.floor(t / 50) - cy)) === 1) return undefined;
        }
        const endpoints = neighbors(tile).filter(t => roads.has(t));
        if (endpoints.length < 2) return [];
        const joined = new Set<number>();
        const addRoads = new Set<number>();
        const flood = (start: number): void => {
            const queue = [start];
            joined.add(start);
            for (const q of queue) {
                for (const n of neighbors(q)) {
                    if (!joined.has(n) && (roads.has(n) || addRoads.has(n))) {
                        joined.add(n);
                        queue.push(n);
                    }
                }
            }
        };
        flood(endpoints[0]);
        while (endpoints.some(t => !joined.has(t))) {
            const pending = new Map<number, number>([...joined].map(t => [t, 0]));
            const previous = new Map<number, number>();
            const visited = new Set<number>();
            const goals = new Set(endpoints.filter(t => !joined.has(t)));
            let found: number | undefined;
            while (pending.size) {
                let current = 0;
                let best = Infinity;
                for (const [t, d] of pending) {
                    if (d < best) { current = t; best = d; }
                }
                pending.delete(current);
                visited.add(current);
                if (goals.has(current)) { found = current; break; }
                for (const n of neighbors(current)) {
                    const d = best + (local.get(n) as number);
                    if (visited.has(n) || d >= (pending.get(n) ?? Infinity)) continue;
                    pending.set(n, d);
                    previous.set(n, current);
                }
            }
            if (found === undefined) return undefined;
            let t = found;
            while (!joined.has(t)) {
                if (!roads.has(t)) addRoads.add(t);
                t = previous.get(t) as number;
            }
            flood(t);
        }
        return [...addRoads];
    },

    /** 每 3000 tick 选一个房间重算工作位旁路。 */
    updateWorkTileRoads(rooms: Room[]): void {
        const due = rooms.filter(r => r.my && r.memory.structMap?.[STRUCTURE_ROAD]
            && (r.memory.workTileRoads?.version !== 1 || r.memory.workTileRoads.next <= Game.time));
        const room = due.find(r => r.memory.workTileRoads?.version !== 1) || due[0];
        if (!room) return;
        const start = Game.cpu.getUsed();
        const result = managerAutoPlanner.planWorkTileRoads(room);
        if (result.roads !== room.memory.structMap[STRUCTURE_ROAD]) {
            room.memory.structMap[STRUCTURE_ROAD] = result.roads;
            delete (room as any)._plannedRoadSet;
            delete room.memory.nextBlueprintRoadCheck;
        }
        room.memory.workTileRoads = {
            version: 1, tick: Game.time, next: Game.time + 3000,
            added: result.added, removed: result.removed, retained: result.retained,
            cpu: Math.round((Game.cpu.getUsed() - start) * 1000) / 1000,
        };
    },

    /** 每 tick 入口（main 的 optional 阶段调用）。 */
    exec(): void {
        managerAutoPlanner.computeAnyRoom();
        managerAutoPlanner.saveStructMap();
        managerAutoPlanner.showRoom();
    },

    /** showBlueprint 旗子：在旗子所在房间显示蓝图。 */
    showRoom(): void {
        const show = Game.flags.showBlueprint;
        if (show) {
            // showBlueprint 可以插在无视野房间；TTL 清扫会删掉不可见房间的
            // Memory.rooms 条目，之后裸取 .structMap 每 tick 抛 TypeError
            if (Memory.rooms[show.pos.roomName] && Memory.rooms[show.pos.roomName].structMap) {
                HelperVisual.showRoomStructures(show.pos.roomName, Memory.rooms[show.pos.roomName].structMap);
            }
        }
    },

    /** 解析 block_范围_后缀 旗子，得到屏蔽区域（TERRAIN_MASK_WALL）。 */
    getBlocked(): RoomArray | null {
        let roomArray: RoomArray<number> | null = null;
        if (ManagerFlags.getFlagsByPrefix("block").length) {
            roomArray = new RoomArray<number>().init();
            ManagerFlags.getFlagsByPrefix("block").forEach((f: Flag) => {
                const size = parseInt(f.getNameSplit()[1] || "1", 10);
                roomArray!.set(f.pos.x, f.pos.y, TERRAIN_MASK_WALL as any);
                roomArray!.forNear((x: number, y: number) => {
                    roomArray!.set(x, y, TERRAIN_MASK_WALL as any);
                }, f.pos.x, f.pos.y, size);
            });
            roomArray.forEach((x: number, y: number, val: number) => {
                // pa 是可选的布局锚点：只放了 block_ 旗而没有 pa 旗时
                // Game.flags.pa 为 undefined，裸取 .pos 每 tick 抛 TypeError
                if (val && Game.flags.pa) HelperVisual.showText(Game.flags.pa.pos.roomName, "*", { x, y });
            });
        }
        return roomArray;
    },

    /** 选用 loose 边界规划时，为所有 x<=1/x>=48/y<=1/y>=48 格插旗并告警。 */
    reportManualBorderSites(roomName: string, roomStructsData: any): void {
        const sites = roomStructsData?.manualBorderSites;
        if (!Array.isArray(sites) || !sites.length) return;
        for (const site of sites) {
            syncWebBuildFlag(roomName, site.x, site.y, site.structureType, true);
        }
        const reason = roomStructsData.borderPlanReason === "rampart_diff"
            ? `避开边界比旧规划多 ${roomStructsData.borderRamDiff} 个 rampart(>5)`
            : "避开边界两格后无法完成有效规划";
        const preview = sites.slice(0, 10).map((s: any) => `${s.structureType}@(${s.x},${s.y})`).join(", ");
        Logger.warning("Planner",
            `${roomName} ${reason}，已保留边界规划并在 ${sites.length} 处插旗，请在网页端手动建立对应工地: ${preview}${sites.length > 10 ? " ..." : ""}`);
    },

    /** autoBlueprint 旗子：为旗子所在房间计算并保存蓝图。 */
    computeAnyRoom(): void {
        const p = Game.flags.autoBlueprint;
        if (!p) return;
        const minBucket = Game.shard?.name === "shard3" ? 600 : 300;
        if (global.isSaveCpu !== false && Game.cpu.bucket < minBucket) return;
        const blocked = managerAutoPlanner.getBlocked();
        const pa = Game.flags.pa;
        const pb = Game.flags.pb;
        const pc = Game.flags.pc;
        const pm = Game.flags.pm;
        if (pa && pc && pm) {
            const roomStructsData = ManagerPlanner.computeManor(p.pos.roomName, [pc, pm, pa, pb], blocked);
            if (roomStructsData) {
                managerAutoPlanner.reportManualBorderSites(roomStructsData.roomName, roomStructsData);
                Memory.rooms[roomStructsData.roomName] = Memory.rooms[roomStructsData.roomName] || {};
                _.keys(roomStructsData.structMap).forEach((e: string) => {
                    roomStructsData.structMap[e] = Utils.encodePosArray(roomStructsData.structMap[e].map((t: any) => ({ x: t[0], y: t[1] })));
                });
                Memory.rooms[roomStructsData.roomName].structMap = roomStructsData.structMap;
            } else {
                Logger.log("Planner", "storagePos 位置不合适");
            }
            p.remove();
        } else if (Game.rooms[p.pos.roomName] && Game.rooms[p.pos.roomName].controller) {
            const result = managerAutoPlanner.computeRoom(p);
            if (!result.ok) Logger.warning("Planner", p.pos.roomName, result.reason);
            p.remove();
        }
    },

    /** 用房间自身数据（controller/mineral/source）自动规划并写入记忆。 */
    computeRoom(roomObject: any): { ok: boolean; reason?: string } {
        const minBucket = Game.shard?.name === "shard3" ? 600 : 300;
        if (global.isSaveCpu !== false && Game.cpu.bucket < minBucket) return { ok: false, reason: "insufficient_cpu" };
        const room = roomObject?.room;
        const name = roomObject?.pos?.roomName || room?.name;
        if (!room?.controller?.pos || !room.mineral?.pos || !room.source?.length || !name) {
            return { ok: false, reason: "missing_room_data" };
        }
        let points = [room.controller.pos, room.mineral.pos, ...room.source.map((e: any) => e.pos)];
        points = points.map((e: any) => ({ pos: new RoomPosition(e.x, e.y, name) }));
        const roomStructsData = ManagerPlanner.computeManor(name, points);
        if (!roomStructsData?.structMap) return { ok: false, reason: "no_valid_layout" };
        if (!roomStructsData.structMap[STRUCTURE_SPAWN]?.some(([x, y]: number[]) =>
            Number.isInteger(x) && Number.isInteger(y) && x > 0 && x < 49 && y > 0 && y < 49)) {
            return { ok: false, reason: "missing_spawn_slot" };
        }
        managerAutoPlanner.reportManualBorderSites(name, roomStructsData);
        _.keys(roomStructsData.structMap).forEach((e: string) => {
            roomStructsData.structMap[e] = Utils.encodePosArray(roomStructsData.structMap[e].map((t: any) => ({ x: t[0], y: t[1] })));
        });
        const rooms = Memory.rooms || (Memory.rooms = {});
        const memory = room.memory || (rooms[name] = rooms[name] || {});
        memory.structMap = roomStructsData.structMap;
        return { ok: true };
    },
};

global.ManagerAutoPlanner = managerAutoPlanner;

export { managerAutoPlanner };
