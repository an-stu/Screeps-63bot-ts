/**
 * 原 modules/station_sources.js 的 pro 对象方法分片 2/7（共享 sourcesPro/srcConst）。
 * 含外矿路径缓存/寻路/局部绕行、铺路与清理、Invader 单位战力统计与攻击性判定方法。
 */
import { sourcesPro as pro, srcConst } from "./sources_shared";

export const sourceMethods2: any = {
    /** 路线经过其他矿点 container 工作格的格子算「穿越点」，本矿起点除外。 */
    outerRoadSourceContainerPassThroughs(path: any, data: any) {
        const ownContainer = data && data.container && data.container.pos ? data.container
            : (data && data.container && Game.getObjectById ? Game.getObjectById(data.container) : undefined);
        const ownPos = ownContainer && ownContainer.pos;
        const tilesByRoom: any = {};
        const crossings = new Set();
        for (let i = 0; i < path.length; i++) {
            const p = path[i];
            const room = Game.rooms[p.roomName];
            if (!room) continue;
            if (!tilesByRoom[p.roomName]) tilesByRoom[p.roomName] = pro.outerRoadSourceContainerTileSet(room);
            const key = p.x + ":" + p.y;
            if (!tilesByRoom[p.roomName].has(key)) continue;
            let isOwnStart = i === 0 && ownPos && (ownPos.roomName || data.roomName) === p.roomName
                && ownPos.x === p.x && ownPos.y === p.y;
            // 只有可见的 container 工地、还没登记 id 时，首点同样算本矿起点。
            if (!isOwnStart && !ownPos && i === 0 && data && p.roomName === data.roomName
                && Math.max(Math.abs(p.x - data.x), Math.abs(p.y - data.y)) <= 1) isOwnStart = true;
            if (!isOwnStart) crossings.add(p.roomName + ":" + key);
        }
        return Array.from(crossings).sort();
    },

    /**
     * 整条缓存路线是否仍走得通（OUTER_ROAD_VALIDATE_INTERVAL 内复用结果）。
     * 不可走就作废缓存并清掉穿越签名；没视野的房间保留上次观察到的穿越点，
     * 缺视野不等于穿越点消失。
     */
    outerRoadWalkable(path: any, data: any) {
        if (data.roadValidateTick && Game.time - data.roadValidateTick < srcConst.OUTER_ROAD_VALIDATE_INTERVAL) {
            return data.roadValidateOk !== false;
        }
        data.roadValidateTick = Game.time;
        for (const p of path) {
            const room = Game.rooms[p.roomName];
            if (!room) continue;
            const st = room.lookForAt(LOOK_STRUCTURES, p.x, p.y);
            if (!st.length) continue;
            if (!pro.outerRoadTileWalkable(st)) {
                data.roadValidateOk = false;
                data.roadSourceContainerCrossingSig = "";
                delete data.roadSourceContainerAttemptSig;
                return false;
            }
        }
        const crossings = pro.outerRoadSourceContainerPassThroughs(path, data);
        const visibleRooms = new Set(path.filter((p: any) => Game.rooms[p.roomName]).map((p: any) => p.roomName));
        const priorCrossings = (data.roadSourceContainerCrossingSig || "").split("|").filter(Boolean);
        const retained = priorCrossings.filter((key: any) => !visibleRooms.has(key.slice(0, key.indexOf(":"))));
        data.roadSourceContainerCrossingSig = Array.from(new Set(retained.concat(crossings))).sort().join("|");
        data.roadValidateOk = true;
        return true;
    },

    /** 房间蓝图里规划为 road/container 的格子集合，结果缓存在 room 上。 */
    blueprintWalkableSet(room: any) {
        if (!room._plannedRoadSet) {
            const set = new Set();
            const sm = room.memory && room.memory.structMap;
            if (sm) {
                ['road', 'container'].forEach((type: any) => {
                    if (!sm[type]) return;
                    pro.structMapPositions(sm[type]).forEach((p: any) => {
                        const x = p.x !== undefined ? p.x : p[0];
                        const y = p.y !== undefined ? p.y : p[1];
                        set.add(x + ":" + y);
                    });
                });
            }
            room._plannedRoadSet = set;
        }
        return room._plannedRoadSet;
    },

    /**
     * PathFinder 代价矩阵：地形底价（空地 3 / 沼泽 10 / 墙 255）+ 蓝图 + 已有建筑/工地 + 工位软惩罚。
     * 可走建筑一律压到 2（比空地便宜）才谈得上复用已有的路，蓝图内 road = 1；主房旧路也不例外
     * （抬到空地以上会在 E58S25/E58S26 实测铺出一条与旧路平行的新路）。
     */
    /** 外矿修路 PathFinder 规避判定：高核危险房整房不可走（起终点房除外，避免搜不出路）。 */
    outerRoadAvoidsRoom(roomName: any, homeRoom: any, mineRoom: any): boolean {
        if (!roomName || roomName === homeRoom || roomName === mineRoom) return false;
        const oh: any = global.StrategyOuterHarvest;
        if (!oh || typeof oh.outerRouteAvoidRooms !== "function") return false;
        return oh.outerRouteAvoidRooms().indexOf(roomName) >= 0;
    },

    /** 缓存路线的房间列表是否穿过了高核规避房（起终点自身除外）——命中则缓存作废重算。 */
    outerRoadCachedHitsAvoid(str: any, homeRoom: any, mineRoom: any): boolean {
        if (typeof str !== "string" || !str) return false;
        const sep = str.indexOf(";");
        if (sep <= 0) return false;
        const oh: any = global.StrategyOuterHarvest;
        if (!oh || typeof oh.outerRouteAvoidRooms !== "function") return false;
        const avoid: string[] = oh.outerRouteAvoidRooms();
        if (!avoid || !avoid.length) return false;
        const rlist = str.slice(0, sep).split(",");
        return rlist.some((rn: any) => rn !== homeRoom && rn !== mineRoom && avoid.indexOf(rn) >= 0);
    },

    outerRoadRoomCallback(roomName: any, useBlueprint: any, homeRoom: any, mergePaths: any) {
        const room = Game.rooms[roomName];
        const cm = new PathFinder.CostMatrix();
        const terrain = Game.map.getRoomTerrain(roomName);
        for (let y = 0; y < 50; y++) {
            for (let x = 0; x < 50; x++) {
                const t = terrain.get(x, y);
                // 地形底价（用户 2026-12-02）：空地 3、沼泽 10、墙 255。沼泽明显高于空地，
                // 宁可绕几格走草地，也别一大段踩沼泽。
                cm.set(x, y, t === TERRAIN_MASK_WALL ? 255
                    : (t === TERRAIN_MASK_SWAMP ? srcConst.OUTER_ROAD_SWAMP_COST : srcConst.OUTER_ROAD_PLAIN_COST));
            }
        }
        // **合并激励**（Overmind RoadPlanner.encourageRoadMerging）：重算某条矿点路线时，
        // 把兄弟矿点的缓存路线压到代价 1，多源矿在共享走廊里走同一条主干路。
        // 此折扣先写，下面「不可走建筑」的 255 会按格覆盖回来，不会把路开进墙里。
        if (mergePaths) {
            for (const mergePath of mergePaths) {
                for (const p of mergePath) {
                    if (p.roomName === roomName && cm.get(p.x, p.y) < 254) cm.set(p.x, p.y, srcConst.OUTER_ROAD_PLAN_ROAD_COST);
                }
            }
        }
        if (!room) return cm;
        // 「主房」= 这条路线的出兵房（终点 storage 所在房）。
        const isHomeRoom = !!homeRoom && homeRoom === roomName;
        if (useBlueprint) {
            const structMap = room.memory && room.memory.structMap;
            if (structMap) {
                for (const type in structMap) {
                    // 蓝图代价（用户 2026-12-02）：road → 1、container → 1（主房也一样，
                    // 工位靠 40 罚）、主房 rampart → 2，其他房 rampart 与其余规划建筑 → 255 当墙。
                    // 软代价 50 会让路线穿过规划中还没盖的建筑，nuker/塔一盖好缓存路线当场废掉。
                    let planned: number;
                    if (type === 'road') planned = srcConst.OUTER_ROAD_PLAN_ROAD_COST;
                    else if (type === 'container') planned = 1;
                    else if (type === 'rampart') planned = isHomeRoom ? srcConst.OUTER_ROAD_HOME_RAMPART_COST : 255;
                    else planned = 255;
                    pro.structMapPositions(structMap[type]).forEach((p: any) => {
                        const x = p.x !== undefined ? p.x : p[0];
                        const y = p.y !== undefined ? p.y : p[1];
                        if (planned >= 254) { cm.set(x, y, 255); return; }
                        if (cm.get(x, y) < 254) cm.set(x, y, planned);
                    });
                }
            }
        }
        // 已有建筑：可走的压到 2（蓝图内 road 保持 1），不可走的封死 255。
        // **分两遍写，按「格」而不是按「建筑」下结论**：一遍写到底会因遍历顺序出
        // 错——同格后写的可走建筑（rampart）会把先写的不可走建筑（nuker）覆盖回可走。
        room.getStructures().forEach((s: any) => {
            if (!pro.outerRoadStructureWalkable(s)) cm.set(s.pos.x, s.pos.y, 255);
        });
        room.getStructures().forEach((s: any) => {
            if (!pro.outerRoadStructureWalkable(s)) return;
            const current = cm.get(s.pos.x, s.pos.y);
            if (current >= 254) return;                        // 该格另有不可走建筑，保持封死
            if (current <= srcConst.OUTER_ROAD_ROAD_COST) return;       // 蓝图内 road(1)/已定档的 2 不再抬
            cm.set(s.pos.x, s.pos.y, srcConst.OUTER_ROAD_ROAD_COST);
        });
        // **修路工地按「已经修好的路」算代价**（用户 2026-10-27）：否则下次重算时代价矩阵里
        // 那些工地还是空地 3、沼泽 10，寻路会漂到旁边草地上再铺一条新路，工地与路线互相打架。
        (room.constructionSite || []).forEach((site: any) => {
            if (site.structureType !== STRUCTURE_ROAD) return;
            const current = cm.get(site.pos.x, site.pos.y);
            if (current >= 254) return;   // 该格有不可走建筑，保持封死
            if (current <= srcConst.OUTER_ROAD_ROAD_COST) return;
            cm.set(site.pos.x, site.pos.y, srcConst.OUTER_ROAD_ROAD_COST);
        });
        // 源/升级容器（含蓝图和工地）软惩罚 40，主房与矿区同一口径
        // （用户 2026-12-02 否掉「主房容器固定 2」）。仍可走，邻格道路继续复用。
        pro.outerRoadSourceContainerTileSet(room).forEach((key: any) => {
            const xy = key.split(":");
            const x = Number(xy[0]); const y = Number(xy[1]);
            if (cm.get(x, y) < srcConst.OUTER_ROAD_SOURCE_CONTAINER_COST) cm.set(x, y, srcConst.OUTER_ROAD_SOURCE_CONTAINER_COST);
        });
        // 动态 upgrader 站位另加轻惩罚，不覆盖容器格上的高代价；只保护专职 upgrader，
        // worker 的临时 upgradePosition（降级应急升级）不该把 road 抬价（用户 2026-11-18）。
        room.find(FIND_MY_CREEPS).forEach((creep: any) => {
            if (!creep.memory || creep.memory.role !== "upgrader") return;
            const pos = creep.memory.upgradePosition;
            if (!pos || !room.controller || pos.controllerId !== room.controller.id) return;
            if (cm.get(pos.x, pos.y) >= srcConst.OUTER_ROAD_WORK_TILE_COST) return;
            cm.set(pos.x, pos.y, srcConst.OUTER_ROAD_WORK_TILE_COST);
        });
        const mineral = pro.outerMineralExclusion(room);
        if (mineral) {
            const radius = srcConst.OUTER_KEEPER_FLEE_RANGE + 1;
            for (let x = Math.max(0, mineral.x - radius); x <= Math.min(49, mineral.x + radius); x++)
                for (let y = Math.max(0, mineral.y - radius); y <= Math.min(49, mineral.y + radius); y++)
                    if (cm.get(x, y) < 254) cm.set(x, y, 80);
        }
        return cm;
    },

    // Mineral Keepers are deliberately not hunted. Every tile next to
    // that mineral can host the Keeper, plus the civilian flee radius.
    outerMineralExclusion(room: any) {
        if (!(room?.memory?.outerLairCount > 0) || !room.mineral?.pos) return;
        const mineral = room.mineral.pos;
        if (!pro.defenseLairs(room).some((l: any) => l.pos.getRangeTo(mineral) <= 6)) return;
        if (!pro.outerMineralOff(room.name)) return;
        return mineral;
    },
    // Keep both exits and all other rooms intact. A failed patch must
    // never erase the working route or retry a full search every tick.
    patchMineralCrossing(path: any[], data: any) {
        if (data.nextMineralDetour > Game.time) return;
        for (const [name, segment] of pro.outerRoadIndex(path)) {
            if (segment.repeated || name === data.roomName) continue;
            const room = Game.rooms[name];
            const mineral = pro.outerMineralExclusion(room);
            if (!mineral) continue;
            const radius = srcConst.OUTER_KEEPER_FLEE_RANGE + 1;
            const risk = (p: any) => Math.max(Math.abs(p.x - mineral.x), Math.abs(p.y - mineral.y)) <= radius;
            const bad = segment.indices.filter((i: number) => risk(path[i]));
            if (!bad.length) continue;
            const first = bad[0]; const last = bad[bad.length - 1];
            const start = path[first - 1]; const end = path[last + 1];
            if (start?.roomName !== name || end?.roomName !== name) continue;
            const cache = (room as any)._mineralDetours ||= new Map();
            const key = [start.x, start.y, end.x, end.y].join(",");
            if (!cache.has(key)) {
                const matrix = pro.outerRoadRoomCallback(name, true, path[path.length - 1].roomName);
                for (let x = Math.max(0, mineral.x - radius); x <= Math.min(49, mineral.x + radius); x++)
                    for (let y = Math.max(0, mineral.y - radius); y <= Math.min(49, mineral.y + radius); y++)
                        matrix.set(x, y, 255);
                for (let i = 0; i < 50; i++) {
                    matrix.set(i, 0, 255); matrix.set(i, 49, 255);
                    matrix.set(0, i, 255); matrix.set(49, i, 255);
                }
                matrix.set(start.x, start.y, 1);
                matrix.set(end.x, end.y, 1);
                const result = PathFinder.search(start, {pos:end, range:0}, {
                    maxRooms:1, maxOps:1200, roomCallback: (rn: string) => rn === name ? matrix : false,
                });
                cache.set(key, result.incomplete ? null : result.path);
            }
            const steps = cache.get(key);
            if (!steps?.length || steps.length > last - first + 14 || !end.isEqualTo(steps[steps.length - 1])
                || steps.some((p: any) => p.roomName !== name || risk(p))) {
                data.nextMineralDetour = Game.time + 500;
                return;
            }
            const patched = path.slice(0, first).concat(steps, path.slice(last + 2));
            delete data.nextMineralDetour;
            return pro.saveOuterRoadPath(data, patched, pro.outerRoadSourceContainerPassThroughs(patched, data).join("|"));
        }
    },

    /** 两个未变的同房锚点之间只在冲突段周围 3 格内重算局部绕行；新路比被换掉的段长 5 格以上就放弃。
     *  beforeOverride 用于 first=0：路线首点之前没有 path 点，锚点取本矿自己的 container 位置。 */
    outerRoadLocalDetour(path: any, first: any, last: any, beforeOverride?: any) {
        const before = beforeOverride || path[first-1]; const after = path[last+1]; const conflict = path[first];
        const name = conflict.roomName; const room = Game.rooms[name];
        if (!room || before?.roomName !== name || after?.roomName !== name) return;
        const tile = (p: any) => p.x+50*p.y;
        const start = tile(before); const goal = tile(after);
        if (start === goal) return;
        const fixed = new Set(path.filter((p: any, i: any) => p.roomName === name && (i < first-1 || i > last+1)).map(tile));
        const work = pro.outerRoadSourceContainerTileSet(room);
        const terrain = Game.map.getRoomTerrain(name);
        const resources = new Set([room.controller, room.mineral,
            ...(room.source || (room.find ? room.find(FIND_SOURCES) || [] : []))]
            .filter((o: any) => o?.pos).map((o: any) => tile(o.pos)));
        const costs = new Map([[start,1],[goal,1]]);
        const weight = (t: any, x: any, y: any) => {
            if (costs.has(t)) return costs.get(t);
            let cost = 0;
            // 只在冲突点 3 格半径内改线，不允许换一个出口。
            if (x>0 && x<49 && y>0 && y<49 && Math.abs(x-conflict.x)<=3 && Math.abs(y-conflict.y)<=3
                && !fixed.has(t) && !resources.has(t) && !work.has(x+":"+y)
                && !(terrain.get(x,y) & TERRAIN_MASK_WALL)
                && !pro.roadBlockedByBlueprint({x,y,roomName:name})) {
                const structures = room.lookForAt(LOOK_STRUCTURES,x,y);
                const sites = room.lookForAt(LOOK_CONSTRUCTION_SITES,x,y);
                if (pro.outerRoadTileWalkable(structures) && pro.outerRoadTileWalkable(sites)) {
                    cost = structures.some((s: any) => s.structureType===STRUCTURE_ROAD) ? 1
                        : (terrain.get(x,y) & TERRAIN_MASK_SWAMP) ? 10 : 4;
                }
            }
            costs.set(t,cost);
            return cost;
        };
        const pending = new Map([[start,0]]); const previous = new Map(); const visited = new Set();
        while (pending.size) {
            let current: any; let best = Infinity;
            for (const [t,d] of pending) if (d < best) { current=t; best=d; }
            if (current === goal) {
                const detour: any[] = [];
                for (let t=previous.get(goal); t!==start; t=previous.get(t)) {
                    detour.push(new RoomPosition(t%50,Math.floor(t/50),name));
                }
                // 别为一个被占的格子换出一条长新路。
                if (detour.length <= last-first+5) return detour.reverse();
                return;
            }
            pending.delete(current);
            visited.add(current);
            const cx=current%50; const cy=Math.floor(current/50);
            for (let dy=-1;dy<=1;dy++) for (let dx=-1;dx<=1;dx++) {
                if ((!dx&&!dy)||cx+dx<0||cx+dx>49||cy+dy<0||cy+dy>49) continue;
                const t=current+dx+50*dy;
                if (visited.has(t)) continue;
                const cost=weight(t,cx+dx,cy+dy);
                if (!cost||best+cost>=(pending.get(t)??Infinity)) continue;
                pending.set(t,best+cost);
                previous.set(t,current);
            }
        }
        return undefined;
    },

    /** 路线首点之前没有 path 点：取本矿 container/预留位作为局部绕行的起点锚。 */
    outerRoadStartAnchor(path: any, data: any): any {
        if (!path || !path.length || !data) return undefined;
        const roomName = path[0].roomName;
        const id = data.container;
        const obj = id && typeof id === "string" && typeof Game.getObjectById === "function"
            ? Game.getObjectById(id) : (id && id.pos ? id : null);
        const anchor = obj && obj.pos ? obj.pos
            : (data.containerPos && data.containerPos.roomName ? data.containerPos
                : (data.containerPos ? {x:data.containerPos.x, y:data.containerPos.y, roomName:data.roomName} : null));
        return anchor && anchor.roomName === roomName && Number.isFinite(anchor.x) && Number.isFinite(anchor.y)
            ? anchor : undefined;
    },
    /** 把路线里连续的 container 穿越段逐段换成局部绕行，返回新路线与剩余穿越签名。
     *  从 first=0 开始：路线首点压在别的矿点 container 上时（E49S28 (14,24)）也要修。 */
    spliceOuterRoadWorkTiles(path: any, crossingSig: any, data?: any) {
        const remaining = new Set(crossingSig.split("|"));
        const key = (p: any) => p.roomName+":"+p.x+":"+p.y;
        let replacement: any;
        for (let first=0; first<path.length-1; first++) {
            if (!remaining.has(key(path[first]))) continue;
            let last=first;
            while (last+1<path.length-1 && path[last+1].roomName===path[first].roomName
                && remaining.has(key(path[last+1]))) last++;
            const before = first === 0 ? pro.outerRoadStartAnchor(path, data) : undefined;
            if (first === 0 && !before) { first=last; continue; }
            const detour = pro.outerRoadLocalDetour(path,first,last,before);
            if (!detour) { first=last; continue; }
            for (let i=first;i<=last;i++) remaining.delete(key(path[i]));
            replacement = path = path.slice(0,first).concat(detour,path.slice(last+1));
            if (detour.length) first += detour.length-1;
        }
        if (replacement) return {path:replacement,crossingSig:[...remaining].sort().join("|")};
        return undefined;
    },

    /** 保存序列化路线并清掉工地/完成标记（路线形状变了要立刻重铺与清理），最后回读一次。 */
    saveOuterRoadPath(data: any, path: any, crossingSig: any) {
        const serialized = pro.serializeOuterRoadPath(path);
        if (serialized !== data.roadPathStr) delete data.roadSiteBatch;
        if (serialized !== data.roadPathStr) delete data.nextMineralDetour;
        data.roadPathStr = serialized;
        data.roadPathTick = Game.time;
        data.roadSourceContainerCrossingSig = crossingSig;
        data.roadValidateTick = Game.time;
        data.roadValidateOk = true;
        delete data.roadCompleteTick;
        delete data.roadPath;
        delete data.roadPathError;
        // 路线形状变了：立即重铺/清理工地（尤其 source 旁被裁掉的 container 格）。
        delete data.roadSiteBuildTick;
        delete data.roadSiteCleanupTick;
        return pro.getOuterRoadPath(data);
    },

    /** 稳定的 FNV-1a 哈希：用于把不同矿点确定性地分散到 storage 周边多个卸货口。 */
    outerDockHash(key: any) {
        const text = String(key || "");
        let h = 2166136261;
        for (let i = 0; i < text.length; i++) {
            h ^= text.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return h >>> 0;
    },
    /**
     * 主房 storage 周边可站立的卸货格（最多 8 个邻格）。所有外矿路线都收敛到
     * 同一两个格会造成单格双向死锁，按矿点哈希分散到多个邻格可成倍增加进出通道。
     */
    outerStorageDocks(spawnRoom: any) {
        const storage = spawnRoom && spawnRoom.storage;
        const base = storage && storage.pos;
        if (!base || !spawnRoom.name || typeof spawnRoom.getTerrain !== "function"
            || typeof spawnRoom.lookForAt !== "function") return [];
        const cached = spawnRoom._outerStorageDocks;
        if (cached && cached.tick === Game.time) return cached.list;
        const terrain = spawnRoom.getTerrain();
        const list: any[] = [];
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = base.x + dx; const y = base.y + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                if (terrain && terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
                const structures = spawnRoom.lookForAt(LOOK_STRUCTURES, x, y) || [];
                if (!pro.outerRoadTileWalkable(structures)) continue;
                const sites = spawnRoom.lookForAt(LOOK_CONSTRUCTION_SITES, x, y) || [];
                if (sites.some((e: any) => e && e.structureType !== STRUCTURE_ROAD && e.structureType !== STRUCTURE_CONTAINER)) continue;
                if ((spawnRoom.lookForAt(LOOK_SOURCES, x, y) || []).length
                    || (spawnRoom.lookForAt(LOOK_MINERALS, x, y) || []).length) continue;
                list.push({ x, y, roomName: base.roomName });
            }
        }
        spawnRoom._outerStorageDocks = { tick: Game.time, list };
        return list;
    },
    /** 该矿点确定性地选一个 storage 邻格作为专属卸货口；主房无视野/无可用邻格时返回 undefined。 */
    outerPreferredDock(spawnRoom: any, data: any) {
        if (!data) return undefined;
        const docks = pro.outerStorageDocks(spawnRoom);
        if (!docks.length) return undefined;
        const h = pro.outerDockHash((data.roomName || "") + ":" + (data.id || ""));
        return docks[h % docks.length];
    },
    /**
     * 外矿修路路径主流程：从矿区容器到主房间 storage 一次寻路，主房间按蓝图路网走，
     * 结果紧凑序列化存储。缓存路线只要整条仍走得通就续期复用，绝不为了省几格换道
     * （TTL 到期重算会判给另一条平行线，新旧工地打架，路永远修不完）。
     */
    ensureOuterRoadPath(data: any, spawnRoom: any) {
        const to = spawnRoom.storage && spawnRoom.storage.pos;
        const dock = to ? pro.outerPreferredDock(spawnRoom, data) : undefined;
        const goal = dock || to;
        if (data.roadPathStr && data.roadPathStr.indexOf("undefined") < 0 && data.roadPathTick) {
            const cached = pro.getOuterRoadPath(data);
            const end = cached && cached.last();
            const checkMineral = !data.roadValidateTick || Game.time - data.roadValidateTick >= srcConst.OUTER_ROAD_VALIDATE_INTERVAL;
            // 起点也要校验：容器可能是在缓存路线**之后**才建成的（E33S29：旧缓存从 source
            // (34,22) 出发、首点 (35,21)，容器后来建在 (35,23)，keeper 多走两格）。
            const startObj = data.container && Game.getObjectById(data.container);
            const first = cached && cached[0];
            const startOk = !startObj || !startObj.pos || (first
                && first.roomName === startObj.pos.roomName
                && Math.max(Math.abs(first.x - startObj.pos.x), Math.abs(first.y - startObj.pos.y)) <= 1);
            // 端点对 + **整条路线当前仍走得通** 才复用缓存：只校验端点不够，主房随时会盖起
            // 新建筑把中段堵死（实测 nuker 盖好后外矿爬全卡住）。
            if (end && to && end.roomName === to.roomName
                && Math.max(Math.abs(end.x - to.x), Math.abs(end.y - to.y)) <= 1
                && startOk
                && !pro.outerRoadCachedHitsAvoid(data.roadPathStr, spawnRoom.name, data.roomName)
                && pro.outerRoadWalkable(cached, data)) {
                // 旧缓存可能是「road 直接压在 source 邻格」的年代：先把 source 相邻的首点裁掉，
                // road 终点退到 2 格外，那一格留给 container。
                if (checkMineral) {
                    const repaired = pro.patchMineralCrossing(cached, data);
                    if (repaired) return repaired;
                }
                const approach = pro.trimOuterRoadSourceApproach(cached, data);
                if (approach.containerPos && approach.path.length > 1
                    && approach.path.length !== cached.length) {
                    if (!data.container) data.containerPos = approach.containerPos;
                    return pro.saveOuterRoadPath(data, approach.path,
                        pro.outerRoadSourceContainerPassThroughs(approach.path, data).join("|"));
                }
                const crossingSig = data.roadSourceContainerCrossingSig || "";
                const attemptKey = crossingSig ? crossingSig + "|detour-v2" : "";
                if (crossingSig && data.roadSourceContainerAttemptSig !== attemptKey) {
                    // 软工位冲突只值得一个局部小补丁：保住出口与其他房已铺好的路。
                    data.roadSourceContainerAttemptSig = attemptKey;
                    const repaired = pro.spliceOuterRoadWorkTiles(cached,crossingSig,data);
                    if (repaired) {
                        if (repaired.crossingSig) data.roadSourceContainerAttemptSig = repaired.crossingSig + "|detour-v2";
                        else delete data.roadSourceContainerAttemptSig;
                        return pro.saveOuterRoadPath(data,repaired.path,repaired.crossingSig);
                    }
                }
                // 多卸货口迁移：旧缓存终点若仍挤在默认门洞，按哈希分 4 拍逐步重算到
                // 各自专属卸货口，避免 20+ 条路线同 tick 重搜 CPU 尖峰，也避免相邻格
                // 重建失败时每 tick 反复寻路（失败后 500 tick 冷却）。
                const endAtDock = !dock || (end && end.roomName === dock.roomName
                    && end.x === dock.x && end.y === dock.y);
                if (!endAtDock) {
                    const slot = pro.outerDockHash((data.roomName || "") + ":" + (data.id || "")) % 4;
                    const due = Game.time % 4 === slot
                        && (!data.outerDockRetryAt || Game.time >= data.outerDockRetryAt);
                    if (!due) {
                        if (Game.time - data.roadPathTick >= srcConst.OUTER_ROAD_PATH_TTL) data.roadPathTick = Game.time;
                        return cached;
                    }
                    delete data.roadPathStr;
                    delete data.roadPathTick;
                    delete data.roadSourceContainerCrossingSig;
                    delete data.roadSourceContainerAttemptSig;
                } else {
                    // **一条路走到底（用户 10-31）**：只要路线仍走得通就续期；走不通（被新建筑
                    // 封死）才走下面的 delete + 重算。
                    if (Game.time - data.roadPathTick >= srcConst.OUTER_ROAD_PATH_TTL) data.roadPathTick = Game.time;
                    return cached;
                }
            } else {
                delete data.roadPathStr;
                delete data.roadPathTick;
                delete data.roadSourceContainerCrossingSig;
                delete data.roadSourceContainerAttemptSig;
            }
        }
        let from: any = Game.getObjectById(data.container);
        from = from ? from.pos : new RoomPosition(data.x, data.y, data.roomName);
        if (!from || !to) {
            data.roadPathError = "no endpoints: from=" + (from || "none") + " to=" + (to || "none") + " tick=" + Game.time;
            return undefined;
        }
        let ret: any;
        // 合并激励的输入：兄弟矿点的缓存路线（重算只在缓存真失效时发生，成本可忽略）
        let mergePaths: any;
        const siblingMem = Memory.rooms[data.roomName] && Memory.rooms[data.roomName][pro.stationName];
        if (siblingMem) {
            mergePaths = [];
            _.values(siblingMem).forEach((s: any) => {
                if (s && s.id !== data.id && s.roadPathStr) {
                    const p = pro.getOuterRoadPath(s);
                    if (p && p.length) mergePaths.push(p);
                }
            });
            if (!mergePaths.length) mergePaths = undefined;
        }
        try {
            ret = PathFinder.search(from, { pos: goal, range: dock ? 0 : 1 }, {
                plainCost: 1,
                swampCost: 5,
                // E43S29 实测：maxRooms:8 会在 E42S29 西边界提前判 incomplete，放宽到 20 后
                // 154 格一次到 E41S29 storage。该搜索只在缓存失效时运行，不算常态 CPU 开销。
                maxRooms: 20,
                // 两房路线叠加主房蓝图代价时，默认 2,000 ops 会在刚进主房就提前结束。
                maxOps: 20000,
                roomCallback: (roomName: any) => pro.outerRoadAvoidsRoom(roomName, spawnRoom.name, data.roomName) ? false : pro.outerRoadRoomCallback(roomName, true, spawnRoom.name, mergePaths),
            });
        } catch (e: any) {
            data.roadPathError = "search threw: " + e.message + " tick=" + Game.time;
            return undefined;
        }
        // 蓝图约束可能把主房入口到 storage 的所有格子封死。首选确实无解时，退回
        // **不带蓝图但保留建筑代价**的搜索：一次完全没有 roomCallback 的搜索会解出直接穿过
        // extension / constructedWall 的路线（实测缓存 71 个路点里有 6 个压在自己建筑上，
        // carrier 走到那儿就卡死原地蹭，路也永远「修不完」）。
        if (!ret || ret.incomplete) {
            try {
                ret = PathFinder.search(from, { pos: goal, range: dock ? 0 : 1 }, {
                    plainCost: 1,
                    swampCost: 5,
                    maxRooms: 20,
                    maxOps: 20000,
                    roomCallback: (roomName: any) => pro.outerRoadAvoidsRoom(roomName, spawnRoom.name, data.roomName) ? false : pro.outerRoadRoomCallback(roomName, false, spawnRoom.name, mergePaths),
                });
            } catch (e: any) {
                data.roadPathError = "fallback search threw: " + e.message + " tick=" + Game.time;
                return undefined;
            }
        }
        const end = ret && ret.path && ret.path.last();
        // 判据只看「终点是否贴着 storage（≤1 格）」，**不能再用 `!ret.incomplete`**：
        // storage 本身是建筑、在代价矩阵里是 255，够不到目标格时 incomplete=true 但路径
        // 其实已经停在旁边（实测 inc=true、ops=2642、path.len=77、last=W33N55:(20,34)
        // 就在 storage 旁边），加这个条件等于永远缓存不了路线，三个矿点全判 no path。
        const reachesDestination = end && to && end.roomName === to.roomName
            && Math.max(Math.abs(end.x - to.x), Math.abs(end.y - to.y)) <= 1;
        if (ret && reachesDestination && ret.path.length > 1) {
            const endAtDock = !dock || (end && end.roomName === dock.roomName
                && end.x === dock.x && end.y === dock.y);
            if (dock && !endAtDock) data.outerDockRetryAt = Game.time + 500;
            else delete data.outerDockRetryAt;
            let roadPath = ret.path;
            // 剔除终点=storage 自身的位置：被建筑占位，爬永远走不上去会卡死。
            // PathFinder 会把被阻挡的 goal（range>0）也放进 path。
            if (end && end.roomName === to.roomName && end.x === to.x && end.y === to.y) {
                roadPath = ret.path.slice(0, -1);
            }
            if (roadPath.length > 1) {
                // road 不铺到 source 邻格：终点离 source ≥2，中间那格留给 container。
                const approach = pro.trimOuterRoadSourceApproach(roadPath, data);
                if (approach.containerPos && approach.path.length > 1
                    && approach.path.length !== roadPath.length) {
                    if (!data.container) data.containerPos = approach.containerPos;
                    roadPath = approach.path;
                }
                delete data.roadSourceContainerAttemptSig;
                return pro.saveOuterRoadPath(data,roadPath,pro.outerRoadSourceContainerPassThroughs(roadPath,data).join("|"));
            }
        }
        data.roadPathError = "no path: ret=" + (ret ? "pathLen=" + (ret.path || []).length + " incomplete=" + ret.incomplete + " ops=" + ret.ops : "undefined")
            + " from=" + from.roomName + ":" + from.x + "," + from.y + " to=" + to.roomName + ":" + to.x + "," + to.y + " tick=" + Game.time;
        return undefined;
    },

    /** 读取外矿路径：反序列化结果按路线字符串全局缓存；调用方只读，不修改返回数组。 */
    getOuterRoadPath(data: any) {
        let str = data.roadPathStr;
        if (str && str.indexOf("undefined") >= 0) {
            // 无效序列化（旧格式残留），清除待重算
            delete data.roadPathStr;
            delete data.roadPathTick;
            str = undefined;
        }
        if (!str && data.roadPath) {
            // 旧格式（对象数组）迁移为紧凑字符串
            try { str = data.roadPathStr = pro.serializeOuterRoadPath(data.roadPath); } catch { /* 旧格式损坏则按无路径处理 */ }
            delete data.roadPath;
        }
        if (!str) return undefined;
        const cache = global._outerRoadPathCache = global._outerRoadPathCache || {};
        const key = data.roomName + ":" + data.id;
        let c = cache[key];
        if (!c || c.str !== str) {
            const path: any[] = [];
            const sep = str.indexOf(";");
            if (sep < 0) return undefined;
            const rooms = str.slice(0, sep).split(",");
            const body = str.slice(sep + 1);
            for (let i = 0; i + 2 < body.length; i += 3) {
                path.push(new RoomPosition(pro.dc(body[i + 1]), pro.dc(body[i + 2]), rooms[pro.dc(body[i])]));
            }
            cache[key] = c = { str, path };
        }
        return c.path;
    },

    /**
     * source 旁预留格：拆掉占格的 road 工地后直接立 container 工地
     * （用户 2026-11-30：E48S29 (3,44)/(45,40) 不铺 road，直接放 container）。幂等，已建/已立/不可走就退。
     */
    ensureOuterRoadContainerSite(data: any, _spawnRoom: any) {
        if (!data || !data.containerPos) return;
        if (data.container && Game.getObjectById(data.container)) return;
        const room = Game.rooms[data.roomName];
        if (!room || !room.lookForAt) return;
        const x = data.containerPos.x; const y = data.containerPos.y;
        const structures = room.lookForAt(LOOK_STRUCTURES, x, y) || [];
        if (structures.some((s: any) => s.structureType === STRUCTURE_CONTAINER)) return;
        if (structures.some((s: any) => !pro.outerRoadStructureWalkable(s))) return;
        const sites = room.lookForAt(LOOK_CONSTRUCTION_SITES, x, y) || [];
        if (sites.some((s: any) => s.structureType === STRUCTURE_CONTAINER)) return;
        sites.filter((s: any) => s.structureType === STRUCTURE_ROAD).forEach((s: any) => s.remove());
        if (typeof room.createConstructionSite == "function")
            room.createConstructionSite(x, y, STRUCTURE_CONTAINER);
    },

    /** 主房已有路网旁边的平行捷径格不再铺路（v0.78.543 E51S26 回归：缓存路线自己的路不算理由）。 */
    outerRoadSkipsHomeShortcut(room: any, p: any, routeTiles: any) {
        if (pro.blueprintWalkableSet(room).has(p.x + ":" + p.y)) return false;
        // 摆放与完整性检查共用本 tick 快照：房间对象只活一 tick，不会跨主房共用格子。
        let roadTiles = room._outerShortcutRoadTiles;
        if (!roadTiles && room.getStructures) {
            roadTiles = room._outerShortcutRoadTiles = new Set();
            for (const s of room.getStructures() || []) {
                if (s.structureType === STRUCTURE_ROAD) roadTiles.add(s.pos.x + ":" + s.pos.y);
            }
            const sites = typeof FIND_MY_CONSTRUCTION_SITES !== "undefined" && room.find
                ? (room.find(FIND_MY_CONSTRUCTION_SITES) || []) : [];
            for (const s of sites) {
                if (s.structureType === STRUCTURE_ROAD) roadTiles.add(s.pos.x + ":" + s.pos.y);
            }
        }
        let nearOtherRoad = false;
        for (let dx=-1; dx<=1; dx++) for (let dy=-1; dy<=1; dy++) {
            if (dx===0&&dy===0) continue;
            const x=p.x+dx; const y=p.y+dy;
            const hasRoad = roadTiles
                ? roadTiles.has(x + ":" + y)
                : room.lookForAt(LOOK_STRUCTURES,x,y).some((s: any)=>s.structureType===STRUCTURE_ROAD)
                    || room.lookForAt(LOOK_CONSTRUCTION_SITES,x,y).some((s: any)=>s.structureType===STRUCTURE_ROAD);
            if (!hasRoad) continue;
            // 缓存路线自己的路/工地属于这条走廊，不能拿它否掉下一个格子。
            if (routeTiles.has(p.roomName+":"+x+":"+y)) return false;
            nearOtherRoad=true;
        }
        return nearOtherRoad;
    },

    /**
     * 按缓存路线**批量**把缺失的路点立成工地：每批 OUTER_ROAD_SITE_BATCH(20) 格，每房最多
     * OUTER_ROAD_SITE_ROOM_LIMIT(85) 个工地（超了 createConstructionSite 只会 ERR_FULL）。
     * 主房与矿区房用同一套通用判据（边界/已有建筑/已有工地/蓝图占位都跳过），重复调用无副作用。
     */
    placeOuterRoadSites(data: any, spawnRoom: any) {
        if (data.roadSiteBuildTick && Game.time - data.roadSiteBuildTick < srcConst.OUTER_ROAD_SITE_REFRESH) return;
        data.roadSiteBuildTick = Game.time;
        pro.ensureOuterRoadContainerSite(data, spawnRoom);
        const path = pro.getOuterRoadPath(data);
        if (!path || !path.length) return;
        if (data.roadSiteBatch) {
            // 房间失去视野不代表工地已完工；等重新见到它再确认。
            if (data.roadSiteBatch.some(([name,x,y]: any) => !Game.rooms[name]
                || Game.rooms[name].lookForAt(LOOK_CONSTRUCTION_SITES,x,y)
                    .some((s: any) => s.my && s.structureType === STRUCTURE_ROAD))) return;
            delete data.roadSiteBatch;
        }
        // 兼容旧版本遗留/其他矿点共用的工地，不拆也不叠加。
        if (pro.outerRoadSiteCount(data,true)>0) return;
        const created: any[] = [];
        const roomSites: any = {};
        const routeTiles = new Set(path.map((q: any) => q.roomName + ":" + q.x + ":" + q.y));
        for (const p of path) {
            if (created.length >= srcConst.OUTER_ROAD_SITE_BATCH) break;
            // 边界格不能盖路
            if (p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49) continue;
            const room = Game.rooms[p.roomName];
            if (!room) break; // 不确定更近路段的状态，不跳过它往远处铺
            // 容器格（已建成/已立工地/路书预留）不铺路：road 只到它外侧 2 格。
            if (pro.outerRoadContainerTile(room, p.x, p.y)) continue;
            // **这里不再要求主房必须是「蓝图内的路」**：路线本身不会 100% 落在蓝图路网上
            // （代价只是 1 vs 2 的偏好，不是硬约束），凡是偏离的格子就永远没有路 ——
            // 实测 W33N55 (1,25)/(2,25) 就是这么留下的两个永久缺口。「复用已有道路」由代价
            // 矩阵保证；冗余路要衰减就让它没有流量自然掉血，不能靠路线绕开它。
            // 每房工地余量（见 OUTER_ROAD_SITE_ROOM_LIMIT）
            if (roomSites[p.roomName] === undefined) {
                roomSites[p.roomName] = room.find(FIND_MY_CONSTRUCTION_SITES).length;
            }
            if (roomSites[p.roomName] >= srcConst.OUTER_ROAD_SITE_ROOM_LIMIT) break;
            // E41S29 现场：E43S29 的外矿路线在主房走了一条未铺的 (22,12)/(21,12) 捷径，
            // 而主房内部路网在相邻行已有完整道路。
            if (p.roomName === spawnRoom.name && pro.outerRoadSkipsHomeShortcut(room,p,routeTiles)) continue;
            const structures = room.lookForAt(LOOK_STRUCTURES,p.x,p.y);
            if (!pro.outerRoadCanShareTile(structures) || structures.some((s: any)=>s.structureType===STRUCTURE_ROAD)) continue;
            if (room.lookForAt(LOOK_CONSTRUCTION_SITES, p.x, p.y).length) continue;
            if (pro.roadBlockedByBlueprint({ roomName: p.roomName, x: p.x, y: p.y })) continue;
            const result=room.createConstructionSite(p.x,p.y,STRUCTURE_ROAD);
            if (result === ERR_FULL) break; // 全局工地额度耗尽，不逐点重复尝试
            if (result === OK) {
                room._outerShortcutRoadTiles?.add(p.x + ":" + p.y);
                created.push([p.roomName,p.x,p.y]);
                roomSites[p.roomName]++;
            }
        }
        if (created.length) data.roadSiteBatch = created;
        return created.length;
    },

    /**
     * 删掉不在任何矿点路线上的 road 工地：兄弟矿点与其他矿点共用走廊的工地要加白名单，
     * 否则按矿点逐个 cleanup 会互相拆；主房额外保护蓝图内的路。**精确匹配，不搞 ±1 容差**
     * （0.78.171 起路线只要走得通就续期、不再漂移，容差只会保护平行时代的残留，实测 W26N59
     * 的 4 个旧工地全贴着路线 1 格内被豁免、永远不删）。已建成但偏离路线的路不拆，任其自然衰减。
     */
    cleanupOuterRoadSites(data: any, spawnRoom: any) {
        if (data.roadSiteCleanupTick && Game.time - data.roadSiteCleanupTick < 250) return;
        data.roadSiteCleanupTick = Game.time;
        const path = pro.getOuterRoadPath(data);
        if (!path || !path.length) return;
        const route: any = {};
        const rooms: any = {};
        path.forEach((p: any) => {
            route[p.roomName + ":" + p.x + ":" + p.y] = true;
            rooms[p.roomName] = true;
        });
        // **兄弟矿点的路线也算「该在的路」**，不合并的话 src0 的清理会把 src1 的正规工地当垃圾拆掉。
        const siblingMem = Memory.rooms[data.roomName] && Memory.rooms[data.roomName][pro.stationName];
        if (siblingMem) {
            _.values(siblingMem).forEach((s: any) => {
                if (s && s.id !== data.id && s.roadPathStr) {
                    const p = pro.getOuterRoadPath(s);
                    if (p) p.forEach((q: any) => {
                        route[q.roomName + ":" + q.x + ":" + q.y] = true;
                        rooms[q.roomName] = true;
                    });
                }
            });
        }
        // 其他矿点可能共用这个主房或走廊，它们不是 Memory 里的兄弟：只在即将清理的房间上
        // 白名单它们的路线，不扩大清理本身的范围。
        for (const [mine, mem] of (Object.entries(Memory.rooms||{}) as any)) {
            if (mine===data.roomName || !mem?.[pro.stationName]) continue;
            for (const station of (Object.values(mem[pro.stationName]) as any)) {
                const str=station?.roadPathStr;
                const sep=typeof str==="string" ? str.indexOf(";") : -1;
                if (sep<0 || !str.slice(0,sep).split(",").some((name: any)=>rooms[name])) continue;
                for (const p of pro.getOuterRoadPath(station)||[]) {
                    if (rooms[p.roomName]) route[p.roomName+":"+p.x+":"+p.y]=true;
                }
            }
        }
        Object.keys(rooms).forEach((roomName: any) => {
            const room = Game.rooms[roomName];
            if (!room) return;
            // 主房不能「一律不清理」：工地会永远占着每房 100 个配额，所以只清
            // 「路线外 + 蓝图外」这种明确的垃圾工地。
            const isHome = roomName === spawnRoom.name;
            const planned = isHome ? pro.blueprintWalkableSet(room) : null;
            room.find(FIND_MY_CONSTRUCTION_SITES)
                .filter((site: any) => site.structureType === STRUCTURE_ROAD
                    && !route[roomName + ":" + site.pos.x + ":" + site.pos.y]
                    && (!isHome || !planned.has(site.pos.x + ":" + site.pos.y)))
                .forEach((site: any) => site.remove());
            // 偏离路线的**已建路**不拆也不修：矿区/过道房是无主中立房，路没有 owner，
            // destroy() 会 ERR_NOT_OWNER，修路爬只认路线格，离线路会自己烂完。
        });
    },

    /**
     * 路点按房间分桶的索引。解码后的路线不可变；替换数组会得到新索引，
     * 旧索引可随旧路线一起回收。
     */
    outerRoadIndex(roadPath: any) {
        const indexes = pro._outerRoadIndexes || (pro._outerRoadIndexes = new WeakMap());
        let rooms = indexes.get(roadPath);
        if (!rooms) {
            rooms = new Map();
            for (let i = 0; i < roadPath.length; i++) {
                const p = roadPath[i];
                let part = rooms.get(p.roomName);
                if (!part) rooms.set(p.roomName, part = { indices: [], first: new Map(), last: new Map() });
                // Every contiguous segment has one exit in each direction.
                if (i && roadPath[i - 1].roomName !== p.roomName) {
                    const previous = rooms.get(roadPath[i - 1].roomName);
                    previous.outboundHome = p.roomName;
                    part.outboundMine = roadPath[i - 1].roomName;
                    if (part.indices.length) part.repeated = true;
                }
                const key = p.x * 50 + p.y;
                part.indices.push(i);
                if (!part.first.has(key)) part.first.set(key, i);
                part.last.set(key, i);
            }
            indexes.set(roadPath, rooms);
        }
        return rooms;
    },
    outerRoadRoomIndex(roadPath: any, roomName: any) {
        return pro.outerRoadIndex(roadPath).get(roomName);
    },

    /** 路径上离当前位置最近的路点索引与距离（同房用切比雪夫距离，跨房记 999）；可排除指定索引。 */
    nextRoadPathIndex(roadPath: any, pos: any, excludeIndex?: any) {
        const part = pro.outerRoadRoomIndex(roadPath, pos.roomName);
        if (!part) return { index: 0, dist: roadPath.length ? 999 : Infinity };
        const exact = part.first.get(pos.x * 50 + pos.y);
        if (exact !== undefined && exact !== excludeIndex) return { index: exact, dist: 0 };
        let best = 0; let bestDist = Infinity;
        for (const i of part.indices) {
            if (i === excludeIndex) continue;
            const wp = roadPath[i];
            const dist = Math.max(Math.abs(wp.x - pos.x), Math.abs(wp.y - pos.y));
            if (dist < bestDist) {
                bestDist = dist;
                best = i;
                if (dist === 1) break;
            }
        }
        return { index: best, dist: bestDist };
    },

    /** 单位战斗数据：只算活体部件，按 boost 折算攻击/远程/治疗/硬度，并折算 TOUGH 的额外护甲。 */
    outerInvaderDuoStats(creep: any) {
        let attack = 0; let ranged = 0; let heal = 0; let toughness = 1; let extraArmor = 0;
        for (const part of creep.body || []) {
            if (part.hits <= 0) continue;
            const boost = global.BOOSTS?.[part.type]?.[part.boost];
            if (part.type === ATTACK) attack += 30 * (boost?.attack || 1);
            if (part.type === RANGED_ATTACK) ranged += 10 * (boost?.rangedAttack || 1);
            if (part.type === HEAL) heal += 12 * (boost?.heal || 1);
            if (part.type === TOUGH) {
                const multiplier = boost?.damage || 1;
                toughness = Math.min(toughness, multiplier);
                extraArmor += part.hits * (1 / multiplier - 1);
            }
        }
        return {id:creep.id, hits:creep.hits, attack, ranged, heal, toughness, extraArmor};
    },

    /** 有活体 ATTACK / RANGED_ATTACK 部件的 Invader 才算战斗威胁；拿不到 body 时保守按威胁处理。 */
    outerInvaderIsAggressive(creep: any) {
        if (!creep) return false;
        if (creep.owner && creep.owner.username !== "Invader") return false;
        if (typeof creep.getActiveBodyparts == "function") {
            return creep.getActiveBodyparts(ATTACK) > 0 || creep.getActiveBodyparts(RANGED_ATTACK) > 0;
        }
        // 拿不到 body 的情报不当作「无攻击性」，保守按威胁处理。
        if (!Array.isArray(creep.body)) return true;
        return creep.body.some((part: any) =>
            part && part.hits !== 0 && (part.type === ATTACK || part.type === RANGED_ATTACK));
    }
};
