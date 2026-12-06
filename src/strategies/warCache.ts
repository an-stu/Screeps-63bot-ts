/**
 * 战争寻路缓存（原 modules/war_cache.js，global.WarCache）。
 *
 * 提供四类数据，都带「看得见就刷新 / 看不见就退回记忆」的缓存策略：
 *  · 塔伤图（每房一张 RoomArray，按塔的 energy/OP 效果折算）；
 *  · permit 区（离出口的加权距离，被墙/厚 rampart 封死的地方会被剪掉）；
 *  · rampart 距离场；
 *  · 战斗用 CostMatrix（地形 + 建筑静态层缓存 20 tick，再叠加动态威胁层）。
 */

/** 静态 CostMatrix 缓存（地形+建筑），键为 room:swampCost:forceSpawn。 */
const staticMatrixCache: { [key: string]: { tick: number; cm: CostMatrix } } = {};

const pro: any = {
    /** 按塔列表生成房内塔伤图（每格承受的塔伤总和）。 */
    createTowerDamageMap(posList: any[]): any {
        const arr = new RoomArray().init();
        const work = posList.filter((e: any) => e.work);
        arr.forEach((x: number, y: number) => {
            arr.set(x, y, _.sum(work.map((e: any) =>
                e.effect * WarDamageCal.calTowerDamage(Math.max(Math.abs(e.x - x), Math.abs(e.y - y))))));
        });
        return arr;
    },

    /** 取房内塔伤图（房可见则按塔的实际状态刷新，不可见则用记忆里的塔列表）。 */
    getTowerDamageRoomArray(roomName: string): any {
        if (pro._towerArr[roomName] && pro._towerArr[roomName + "_time"] == Game.time) {
            return pro._towerArr[roomName];
        } else if (Game.rooms[roomName]) {
            pro._towerArr[roomName + "_time"] = Game.time;
            const towers = Game.rooms[roomName].getStructures().filter((e: any) => e.structureType == STRUCTURE_TOWER);
            if (towers.length == 0) {
                // 塔全灭后清掉记忆与缓存：否则旧 list 永不清洗，房间失明后寻路继续按
                // 「满编塔」回避，直到 TTL 或新塔出现才恢复。
                if (Memory.rooms[roomName]) delete Memory.rooms[roomName].tower;
                delete pro._towerArr[roomName];
                return pro._emptyRoomArray;
            }
            const processed = towers.map((e: any) => {
                let effect = 1;
                if (e.effects) {
                    const opTower = e.effects.find((f: any) => f.power == PWR_OPERATE_TOWER);
                    const disrupt = e.effects.find((f: any) => f.power == PWR_DISRUPT_TOWER);
                    effect *= 1 + 0.1 * ((opTower && opTower.level) || 0);
                    effect *= 1 - 0.1 * ((disrupt && disrupt.level) || 0);
                }
                return { id: e.id, x: e.pos.x, y: e.pos.y, work: e.store.energy >= 10, effect };
            });
            Memory.rooms[roomName] = Memory.rooms[roomName] || {};
            if (!Memory.rooms[roomName].tower) Memory.rooms[roomName].tower = towers.map((e: any) => e.id);
            if (Memory.rooms[roomName].tower && Memory.rooms[roomName].tower.list) {
                // 变更判定逐元素比较：contains 只收单参，spread 只传第一个 —— 数量不变
                // 但替换（拆一建一）时会漏报，塔伤图不重建。
                const ids = processed.map((e: any) => e.id + e.work + e.effect);
                const oldIds = Memory.rooms[roomName].tower.list.map((e: any) => e.id + e.work + e.effect);
                if (ids.length != oldIds.length || oldIds.some((o: any) => !ids.includes(o))) {
                    pro._towerArr[roomName] = pro.createTowerDamageMap(processed);
                }
            }
            Memory.rooms[roomName].tower = {};
            Memory.rooms[roomName].tower.list = processed;
            if (!pro._towerArr[roomName]) pro._towerArr[roomName] = pro.createTowerDamageMap(processed);
            return pro._towerArr[roomName];
        } else {
            Memory.rooms[roomName] = Memory.rooms[roomName] || {};
            if (Memory.rooms[roomName].tower && Memory.rooms[roomName].tower.list) {
                // 房间不可见：用记忆里的塔列表重建（一次即可，之后走缓存）
                if (!pro._towerArr[roomName]) {
                    pro._towerArr[roomName] = pro.createTowerDamageMap(Memory.rooms[roomName].tower.list);
                }
                return pro._towerArr[roomName];
            }
            return pro._emptyRoomArray; // 什么信息都没有默认返回空的
        }
    },

    /** 可视化 permit 区（调试用）。 */
    showPermitArea(roomName: string, isFourTeam?: boolean): void {
        pro.getPermitArea(roomName, !!isFourTeam).forEach((x: number, y: number, val: any) => {
            if (val > 0) HelperVisual.showText(roomName, val, { x, y: y - 0.25 }, "cyan", 0.5);
        });
    },

    /**
     * permit 区：从房边界向内做加权 BFS，得到每格「离出口的可达代价」。
     * 墙与厚 rampart（>30000 hits）会被剪掉（置 -1），四人小队模式先做 2×2 最小池化。
     */
    getPermitArea(roomName: string, isFourTeam?: boolean): any {
        const key = roomName + isFourTeam;
        const cached = pro._permitArr[key];
        if (cached && ((pro._permitArr[key + "_time"] + 17 > Game.time && Game.rooms[roomName]
            && Game.rooms[roomName].find(FIND_RUINS).length) || pro._permitArr[key + "_time"] + 173 > Game.time)) {
            return cached;
        } else if (Game.rooms[roomName]) {
            pro._permitArr[key + "_time"] = Game.time;
            const arr = new RoomArray().init();
            const visited = new RoomArray();
            const queMin = new PriorityQueue(true);

            arr.initRoomTerrainWalkAble(roomName);

            const structures = Game.rooms[roomName].getStructures();
            const ramparts = structures.filter((e: any) => e.structureType == STRUCTURE_RAMPART);
            const walls = structures.filter((e: any) => e.structureType == STRUCTURE_WALL);

            ramparts.filter((e: any) => e.hits > 30000).forEach((e: any) => arr.set(e.pos.x, e.pos.y, STRUCTURE_RAMPART));
            walls.filter((e: any) => e.hits > 30000).forEach((e: any) => arr.set(e.pos.x, e.pos.y, STRUCTURE_WALL));

            visited.init();
            queMin.clear();
            const cal = function (a: number, b: number, c: number, d: number): number {
                if ([a, b, c, d].every(e => e == 1 || e == 2)) return Math.max(a, b, c, d);
                return Math.min(a, b, c, d);
            };
            if (isFourTeam) { // 四人小队：2×2 池化，避免单格缝隙
                for (let x = 0; x < 49; x++) {
                    for (let y = 0; y < 49; y++) {
                        const c = cal(arr.get(x, y), arr.get(x + 1, y), arr.get(x, y + 1), arr.get(x + 1, y + 1));
                        arr.set(x, y, c);
                    }
                }
            }
            arr.forBorder((x: number, y: number, val: any) => {
                if (val) {
                    queMin.push(NewNode(1, x, y));
                    visited.set(x, y, 1);
                }
            });

            queMin.whileNoEmpty((nd: any) => {
                arr.forNear((x: number, y: number, val: any) => {
                    if (val > 0 && !visited.exec(x, y, 1)) {
                        // 沼泽（2）额外加 30，让路径优先走平地
                        queMin.push(NewNode(nd.k + (val === 2 ? 30 : 1), x, y));
                    }
                }, nd.x, nd.y);
                arr.set(nd.x, nd.y, nd.k);
            });
            // 到不了的格子置 -1
            visited.forEach((x: number, y: number, val: any) => {
                if (!val) arr.set(x, y, -1);
            });

            pro._permitArr[key] = arr;
            return pro._permitArr[key];
        }
        return pro._permitArr[key] || pro._emptyRoomArray;
    },

    showRampartArea(roomName: string): void {
        pro.getRampartArea(roomName).forEach((x: number, y: number, val: any) => {
            if (val >= 0) HelperVisual.showText(roomName, val, { x, y: y - 0.25 }, "cyan", 0.5);
        });
    },

    /** rampart 距离场：从厚 rampart 出发做 BFS，得到每格到最近墙的距离。 */
    getRampartArea(roomName: string): any {
        const cached = pro._rampartArr[roomName];
        if (cached && ((pro._rampartArr[roomName + "_time"] + 17 > Game.time && Game.rooms[roomName]
            && Game.rooms[roomName].find(FIND_RUINS).length) || pro._rampartArr[roomName + "_time"] + 173 > Game.time)) {
            return cached;
        } else if (Game.rooms[roomName]) {
            pro._rampartArr[roomName + "_time"] = Game.time;
            const arr = new RoomArray().init();
            const visited = new RoomArray();
            const queMin = new PriorityQueue(true);

            arr.initRoomTerrainWalkAble(roomName);

            const structures = Game.rooms[roomName].getStructures();
            const ramparts = structures.filter((e: any) => e.structureType == STRUCTURE_RAMPART);
            const walls = structures.filter((e: any) => e.structureType == STRUCTURE_WALL);

            ramparts.filter((e: any) => e.hits > 30000).forEach((e: any) => arr.set(e.pos.x, e.pos.y, 1));
            walls.filter((e: any) => e.hits > 30000).forEach((e: any) => arr.set(e.pos.x, e.pos.y, 0));

            visited.init();
            queMin.clear();
            ramparts.filter((e: any) => e.hits > 30000).forEach((e: any) => {
                queMin.push(NewNode(0, e.pos.x, e.pos.y));
                visited.set(e.pos.x, e.pos.y, 1);
            });

            queMin.whileNoEmpty((nd: any) => {
                arr.forNear((x: number, y: number, val: any) => {
                    if (val > 0 && !visited.exec(x, y, 1)) {
                        queMin.push(NewNode(nd.k + 1, x, y));
                    }
                }, nd.x, nd.y);
                arr.set(nd.x, nd.y, nd.k);
            });
            visited.forEach((x: number, y: number, val: any) => {
                if (!val) arr.set(x, y, -1);
            });

            pro._rampartArr[roomName] = arr;
            return pro._rampartArr[roomName];
        }
        return pro._rampartArr[roomName] || pro._emptyRoomArray;
    },

    /** 房内全部建筑（按 tick 缓存，只保留战斗需要的字段）。 */
    getRoomStructures(roomName: string): any[] {
        const room = Game.rooms[roomName];
        if (room && pro._structsTime[roomName] != Game.time) {
            pro._structsTime[roomName] = Game.time;
            pro._structs[roomName] = room.getStructures().map((e: any) =>
                ({ pos: e.pos, my: e.my, owner: e.owner, structureType: e.structureType }));
        }
        return pro._structs[roomName] || [];
    },

    /**
     * 战斗用 CostMatrix：地形 + 建筑（静态层缓存 20 tick，clone 后叠加动态威胁层）。
     *
     * @param damageLimit  最大可承受伤害（超过即视为几乎不可走）
     * @param avoidObjects 这些目标的 range 内禁行
     * @param damageRangePlus 威胁半径加成
     * @param avoidHostile 非小队友方爬也禁行
     * @param isFourTeam 四人小队模式（2×2 池化 + 边界抬高）
     * @param forceSpawn 是否启用「清 spawn」模式（把 spawn 变成高代价而非不可走）
     * @param swampCost 沼泽代价
     */
    getMoveAbleCostMatrix(roomName: string, myCreeps: any[], damageLimit = 0, avoidObjects?: any[],
        damageRangePlus = 0, avoidHostile = false, isFourTeam = false, forceSpawn = true, swampCost = 5): CostMatrix {
        const room = Game.rooms[roomName];
        // 静态层缓存：地形+建筑（结构变化不频繁，20 tick 内复用，clone 后叠加动态层）
        const staticKey = roomName + ":" + swampCost + ":" + (forceSpawn ? 1 : 0);
        let stat = staticMatrixCache[staticKey];
        if (!stat || Game.time - stat.tick > 20) {
            const base = new PathFinder.CostMatrix();
            const terrain = new Room.Terrain(roomName);
            for (let y = 0; y < 50; y++) {
                for (let x = 0; x < 50; x++) {
                    const t = terrain.get(x, y);
                    base.set(x, y, t == TERRAIN_MASK_WALL ? 255 : (t == TERRAIN_MASK_SWAMP ? swampCost : 1));
                }
            }
            const myName = myCreeps[0].owner.username;
            const structs = pro.getRoomStructures(roomName).filter((e: any) => e && e.structureType != STRUCTURE_ROAD);
            let hasSpawn = false;
            // 不是我的房间时启用「清 spawn」模式：spawn 变成高代价而非不可走
            if (forceSpawn && room && room.controller && room.controller.owner && !room.my
                && structs.find((e: any) => e.structureType == STRUCTURE_SPAWN)) hasSpawn = true;
            structs.forEach((e: any) => {
                if (e.structureType == "container" || (e.structureType == "rampart" && e.owner.username == myName)) {
                    // container 与自家 rampart 可走
                } else {
                    if (hasSpawn && e.hits > 100000) base.set(e.pos.x, e.pos.y, Math.ceil(e.hits / 2000000) + 100);
                    else if (hasSpawn && e.hits) base.set(e.pos.x, e.pos.y, 10);
                    else base.set(e.pos.x, e.pos.y, 255);
                }
            });
            staticMatrixCache[staticKey] = { tick: Game.time, cm: base };
            stat = staticMatrixCache[staticKey];
        }
        const cm = stat.cm.clone();

        const towerDamage = (damageLimit > 0 && (!room || !room.my))
            ? pro.getTowerDamageRoomArray(roomName) : undefined;
        if (towerDamage) {
            for (let y = 0; y < 50; y++) {
                for (let x = 0; x < 50; x++) {
                    if (towerDamage.get(x, y) > damageLimit) cm.set(x, y, 255);
                }
            }
        }

        let inited = false;
        const myCreepsIdSet = (myCreeps || []).map((e: any) => e.id).toSet();
        if (room) {
            (room.find(FIND_CREEPS) as any[]).concat(room.find(FIND_POWER_CREEPS) as any[]).forEach((e: any) => {
                // 躲避房间里不属于小队的友方爬（以及可选的敌对爬）
                if (!myCreepsIdSet.has(e.id) && ((!e.my && avoidHostile)
                    || (e.my && (!e.body || e.body.find((p: any) => p.type != MOVE || p.type != CARRY))))) {
                    cm.set(e.pos.x, e.pos.y, 255);
                }
                if (!e.my) {
                    const atk = e.possibleAttackDamage();
                    const ra = e.possibleRangeDamage();
                    if (atk + ra > 0 && !inited) {
                        pro._tmpRoomArray.init();
                        inited = true;
                    }
                    if (atk > 0) {
                        pro._tmpRoomArray.forNear((x: number, y: number, val: any) => {
                            pro._tmpRoomArray.set(x, y, val + atk);
                        }, e.pos.x, e.pos.y, 1 + damageRangePlus);
                    }
                    if (ra > 0) {
                        pro._tmpRoomArray.forNear((x: number, y: number, val: any) => {
                            pro._tmpRoomArray.set(x, y, val + ra);
                        }, e.pos.x, e.pos.y, 4 + damageRangePlus);
                    }
                    if (ra > 0) {
                        pro._tmpRoomArray.forNear((x: number, y: number, val: any) => {
                            pro._tmpRoomArray.set(x, y, val + 1.8 * ra);
                        }, e.pos.x, e.pos.y, 1 + damageRangePlus);
                    }
                }
            });
        }
        if (inited) {
            pro._tmpRoomArray.forEach((x: number, y: number, val: any) => {
                const damage = (towerDamage ? towerDamage.get(x, y) : 0) + val;
                if (damage > damageLimit && cm.get(x, y) < 254) cm.set(x, y, 254);
            });
        }

        if (avoidObjects) {
            avoidObjects.forEach((e: any) => {
                if (e.pos.roomName == roomName) {
                    pro._tmpRoomArray.forNear((x: number, y: number) => {
                        if (cm.get(x, y) < 254) cm.set(x, y, 254);
                    }, e.pos.x, e.pos.y, e.range);
                }
            });
        }

        if (isFourTeam) { // 四人小队：2×2 取最大代价，边界抬高便于沿边行进
            for (let x = 0; x < 49; x++) {
                for (let y = 0; y < 49; y++) {
                    if (x == 0 || y == 0 || y == 48 || x == 48) cm.set(x, y, 50);
                    const c = Math.max(cm.get(x, y), cm.get(x + 1, y), cm.get(x, y + 1), cm.get(x + 1, y + 1));
                    cm.set(x, y, c);
                }
            }
        }

        return cm;
    },
};

// 模块级缓存容器与共享只读实例（不能修改）
pro._towerArr = {} as any;
pro._permitArr = {} as any;
pro._rampartArr = {} as any;
pro._structs = {} as any;
pro._structsTime = {} as any;
pro._emptyRoomArray = new RoomArray().init();
pro._tmpRoomArray = new RoomArray();

global.WarCache = pro;

export { pro as warCache };
