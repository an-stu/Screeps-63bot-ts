/**
 * 原 modules/station_sources.js 的 pro 对象方法分片 5/7（共享 sourcesPro/srcConst）。
 * 含 keeper 清理与补员、外矿矿物链、外矿搬运补员/配额/改绑、占矿爬补员方法。
 */
import { sourcesPro as pro, srcConst } from "./sources_shared";
import { mineralTrip, rebuildLead } from "./outerMineralCycle";

export const sourceMethods5: any = {
    /**
     * 重复 keeper 清理：正常只留 1 只；换班途中暂留 incumbent + 已接受的接班人，
     * 接班人真正抵达矿点后再退役 incumbent。避免新爬刚孵出/还在路上就把在岗爬杀掉。
     */
    cleanupDuplicateKeepers(roomName: any) {
        const targetRoomName = roomName.name || roomName;
        const harMemory = Memory.rooms[targetRoomName] && Memory.rooms[targetRoomName][StationSources.stationName];
        if (!harMemory) return;
        _.values(harMemory).forEach((data: any) => {
            // 跳过认领表等辅助字段，只处理真正的挖矿点
            if (!data || typeof data != "object" || !data.id) return;
            const ids = data.creeps || [];
            if (!ids.length) return;
            const alive: any[] = [];
            for (const id of ids) {
                const creep: any = Game.getObjectById(id);
                if (creep && creep.ticksToLive) alive.push(creep);
            }
            if (alive.length > 1) {
                // succession 标记在老 keeper 身上；successorName 精确指向成功孵化请求。
                // 旧版只有 successorSpawned 时，退回到同矿点另一只爬作为接班人候选。
                const incumbent = alive.find((e: any) => e.memory && e.memory.successorSpawned);
                let successor: any;
                if (incumbent) {
                    const successorName = incumbent.memory.successorName;
                    successor = successorName
                        ? alive.find((e: any) => e !== incumbent && (e.name === successorName || e.id === successorName))
                        : alive.filter((e: any) => e !== incumbent).sort((a: any, b: any) => b.ticksToLive - a.ticksToLive)[0];
                }
                if (incumbent && successor) {
                    // 任意 source 邻格都是可工作的矿位。若 incumbent 正站在 container 上，
                    // successor 会先落在另一个 source 邻格；仍应交接，否则两只会永久互相挡位。
                    const source: any = Game.getObjectById(data.id);
                    const pos = successor.pos;
                    const sourcePos = source && source.pos;
                    const range = pos && sourcePos
                        ? (pos.getRangeTo ? pos.getRangeTo(sourcePos)
                            : Math.max(Math.abs(pos.x - sourcePos.x), Math.abs(pos.y - sourcePos.y)))
                        : Infinity;
                    const successorInRoom = !successor.spawning && successor.ticksToLive > 0
                        && pos && pos.roomName === targetRoomName
                        && sourcePos && sourcePos.roomName === targetRoomName;
                    let successorAtPost = successorInRoom && range <= 1;
                    if (successorInRoom && !successorAtPost && !successor.fatigue && data.container
                        && (successor.getActiveBodyparts?.(MOVE) ?? 1) > 0) {
                        // 窄矿可能没有别的 source 邻格：接班人只差一步、而被 incumbent
                        // 占着的 container 是唯一可用矿位时，也算到位可以交接。
                        const post: any = (Game.getObjectById(data.container) as any)?.pos;
                        const old = incumbent.pos;
                        successorAtPost = !!(post && old && post.roomName === targetRoomName
                            && old.roomName === targetRoomName && old.x === post.x && old.y === post.y
                            && pos.getRangeTo(post) === 1 && sourcePos.getRangeTo(post) === 1);
                    }
                    const keep = successorAtPost ? [successor] : [incumbent, successor];
                    alive.filter((e: any) => !keep.includes(e)).forEach((e: any) => e.suicide());
                    data.creeps = keep.map((e: any) => e.id);
                    return;
                }
                if (incumbent) {
                    // 接班请求仍在路上、尚未注册到矿点时，保护原岗位；只清掉其它真重复。
                    alive.filter((e: any) => e !== incumbent).forEach((e: any) => e.suicide());
                    data.creeps = [incumbent.id];
                    return;
                }
                // 非接班场景保持原规则：真正的重复只留寿命最长（通常是最新）的那只。
                alive.sort((a: any, b: any) => b.ticksToLive - a.ticksToLive);
                alive.slice(1).forEach((e: any) => e.suicide());
            }
            // 只在确实清出死爬时才写回，减少 Memory 抖动
            if (alive.length !== ids.length) data.creeps = alive.map((e: any) => e.id);
        });
    },
    /** 主房 keeper 补员入口：清理动作收敛在 trySpawnOuterHarKeeper 内部，避免同一 pass 跑两次清理。 */
    trySpawnHarKeeper(room: any) {
        pro.trySpawnOuterHarKeeper(room.name, room);
    },
    /**
     * 主房矿点补员暂停机制已于 2026-10-25 按用户指令永久关闭（能量富余靠烧 power / 市场出货）。
     * 历史机制：storage ≥ 20 万暂停、回落到 15 万恢复；实测副作用是房间卡在滞回带里长期无
     * keeper（W31N55 等 6 房挖矿收入归零）。此函数恒 false。
     */
    homeMiningPaused(room: any) {
        // 恒 false；顺带清掉历史滞回标记（不影响行为，只清内存）。
        if (room && room.memory) delete room.memory.miningPaused;
        return false;
    },
    /**
     * 外矿/主房 keeper 补员主入口。
     *
     * 2026-10-30 实测教训：早期用 `spawnRoom.spawnFailure` 早返回，导致 W26N59「5 只搬运、
     * 0 只 keeper」的自锁，现交给 trySpawn 自己判空闲 spawn；接班人用 successorSpawned /
     * successorName 显式标记，避免重复派（实测 E41S32 曾同时 3 只在孵）。
     */
    trySpawnOuterHarKeeper(roomName: any, spawnRoom: any) {
        // 外矿策略已先判主房经济与矿点安全，这里只保护真正的 spawn 预算。
        if (roomName !== spawnRoom.name && pro.outerRetreatCheck?.(roomName)) return;
        pro.cleanupDuplicateKeepers(roomName);
        // 特殊防守房被武装敌人入侵时，暂停 keeper 补员；在岗的按 safeZone 回撤。
        if (global.StationDefense?.civilianSpawnPaused?.(spawnRoom)) return;
        const isOutRoom = roomName !== spawnRoom.name;
        // 主房已有长大 keeper 却没有任何搬运（含在孵的，见 W34N52 实测）时，先不开新矿点。
        const waitingForCarrier = !isOutRoom
            && spawnRoom.creeps("harvestEnergyKeeper").filter((e: any) => e.ticksToLive > 300).length
            && spawnRoom.creeps("carrier").filter((e: any) => e.ticksToLive > 300).length === 0
            && spawnRoom.creeps("carrier", false).filter((e: any) => e.spawning).length === 0;
        // 外矿房刚拿视野、还没跑过 StationSources.update 时没有矿点记忆（旧代码会抛 TypeError）。
        if (!Memory.rooms[roomName] || !Memory.rooms[roomName][StationSources.stationName]) return;
        delete Memory.rooms[roomName][StationSources.stationName].undefined;

        for (const k in Memory.rooms[roomName][StationSources.stationName])
            if (!Memory.rooms[roomName][StationSources.stationName][k]) delete Memory.rooms[roomName][StationSources.stationName][k];

        // 主房节流（见 HOME_MINING_PAUSE_ENERGY）：本房自己的矿点暂停补员，外矿不受影响。
        if (roomName === spawnRoom.name && pro.homeMiningPaused(spawnRoom)) return;
        // 缺岗矿点先拿到本房这一轮的孵化机会，之后再按旧矿工的剩余寿命。
        const keepersBySource = new Map<string, any>();
        for (const creep of spawnRoom.creeps("harvestEnergyKeeper", false)) {
            const task = creep.headTask?.();
            if (!task?.id || task.roomName && task.roomName !== roomName
                || creep.lastTask?.()?.taskName === "recycleCreep") continue;
            if (!keepersBySource.has(task.id)) keepersBySource.set(task.id, []);
            keepersBySource.get(task.id).push(creep);
        }
        const urgency = (data: any) => !keepersBySource.has(data.id) ? -1
            : Math.min(...keepersBySource.get(data.id).map((c: any) => c.ticksToLive ?? Infinity));
        const mines = _.values(Memory.rooms[roomName][StationSources.stationName])
            .filter((data: any) => data?.id)
            .sort((a: any, b: any) => urgency(a) - urgency(b));
        mines.forEach((data: any) => {
            if (!data || typeof data != "object" || !data.id) return;
            // 净化被污染的 spawnTime（重复 concat 造成的极端负数会让生爬条件恒真）
            if (!data.spawnTime || data.spawnTime < -1000 || data.spawnTime > Game.time) data.spawnTime = Game.time;
            // 按目标 source id 计数，避免同一矿点一次生 2~3 只 keeper。守卫只挡真正的重复。
            const mine = keepersBySource.get(data.id) || [];
            // ① 已经有接班人在孵化 ⇒ 别重复派。
            if (mine.some((e: any) => e.spawning)) return;
            // ② 在岗那只已被标记（接班人在路上）⇒ 也别重复派；接班人不在了则下方解标记。
            const markedIncumbents = mine.filter((e: any) => e.memory && e.memory.successorSpawned);
            const successorPending = markedIncumbents.some((incumbent: any) => {
                const successorName = incumbent.memory.successorName;
                if (successorName) {
                    // Game.creeps[name] 是 O(1) 查表，且包含正在孵化的爬。
                    return !!(Game.creeps && Game.creeps[successorName]);
                }
                // 兼容旧版只有 boolean 标记的 creep。
                return mine.some((e: any) => e !== incumbent);
            });
            if (successorPending) return;
            // 被接受的接班人已消失（死亡/丢失任务），解除标记以便 incumbent 仍在时重派。
            markedIncumbents.forEach((e: any) => {
                delete e.memory.successorSpawned;
                delete e.memory.successorName;
            });
            // 缺搬运可以先不开新矿点，但不能推迟在岗 keeper 的换班。
            const inc = mine[0]; // 上面的在孵守卫已经 return。
            if (!inc && waitingForCarrier) return;
            const capacity = spawnRoom.getEnergyCapacityAvailable();
            const capacityBody = StationSources.getHarvesterBodyConfig(capacity, isOutRoom, spawnRoom.level, data);
            if (!capacityBody?.length) return;
            // 提前量按「即将出生的体型」算，而不是将死那只的体型。
            const due = inc && inc.ticksToLive <= pro.keeperSuccessionLead(spawnRoom, roomName, data, capacityBody);
            // 体型升级换班（2026-11-18）：在岗 keeper 的 WORK 数低于容量满配就立即换
            // （E51S29 曾被 4/tick 的收入锁 20+ 分钟）。
            const undersized = !isOutRoom && inc && !due && !waitingForCarrier
                && inc.body.filter((p: any) => p.type === WORK).length < capacityBody.filter((p: any) => p === WORK).length;
            if (due || !inc || undersized) {
                let budgetLeft = spawnRoom.currentEnergyAvailable;
                if (budgetLeft === undefined) budgetLeft = spawnRoom.getEnergyAvailable
                    ? spawnRoom.getEnergyAvailable() : (spawnRoom.energyAvailable || 0);
                // 接班（在岗 keeper 还在）或还有 worker/carrier 时按房间容量定体型；
                // 只有 worker + carrier 同时为零（收入与搬运全断）才缩成救急体型（用户 2026-11-26）。
                const depleted = !spawnRoom.creeps("worker", false).length
                    && !spawnRoom.creeps("carrier", false).length;
                let energyBudget;
                if (inc || !depleted) {
                    energyBudget = capacity;
                } else if (!isOutRoom) {
                    energyBudget = Math.min(capacity, budgetLeft);
                } else {
                    energyBudget = Math.min(capacity, Math.max(budgetLeft, 550));
                }
                const harBody = energyBudget === capacity ? capacityBody
                    : StationSources.getHarvesterBodyConfig(energyBudget, isOutRoom, spawnRoom.level, data);
                // 连 1 组（300）都付不起时 getHarvesterBodyConfig 返回空体型，spawnCreep([])
                // 是 ERR_INVALID_ARGS；这一轮干脆不试，等 hive 攒够。
                if (!harBody || !harBody.length) return;
                // 沙盒测试里可能没有 BODYPART_COST（真引擎一定有），缺了就跳过这道判据。
                if (typeof BODYPART_COST != "undefined") {
                    let bodyCost = 0;
                    for (const p of harBody) bodyCost += ((BODYPART_COST as any)[p] || 0);
                    if (bodyCost > budgetLeft) return;
                }
                const tasks = (roomName === spawnRoom.name) ? StationSources.generatorHarTask(data) : StationSources.generatorOuterHarTask(data);
                // trySpawn 第一行就是 `if (room.spawnFailure) return null`，这里只解粘滞标记。
                // 绝不清 currentEnergyAvailable（2026-11-10：清了会让同 pass 后续角色按虚高预算定体型）。
                spawnRoom.spawnFailure = false;
                const successorName = StationHive.trySpawn(spawnRoom, spawnRoom.name, harBody, "harvestEnergyKeeper", tasks);
                if (successorName) {
                    if (isOutRoom) (spawnRoom._outerKeepersQueued ||= new Set()).add(data.id);
                    // 派成功了才打标记：接班人在路上，其余的在岗爬不用再补
                    mine.forEach((e: any) => {
                        if (e.memory && !e.spawning) {
                            e.memory.successorSpawned = true;
                            if (typeof successorName == "string") e.memory.successorName = successorName;
                        }
                    });
                }
            }
        });
    },
    /**
     * 外矿矿物：容器工地只放一个，并派一只带 WORK 的爬去修。
     *
     * 原实现给 mineral 周围每格都立工地（W34N55 实测一次 3 个），且派出的 worker 任务是空数组、
     * 永远修不到外矿房 —— 容器停在 0/5000，全服 0 只 harvestMineralOuterKeeper。
     */
    trySpawnOuterMineralKeeper(roomName: any, spawnRoom: any) {
        const targetRoom = roomName && roomName.name ? roomName.name : roomName;
        // 停用外矿矿物链（含所有 SK 巢穴房）时直接早退：不建容器、不派矿爬/矿车，有视野顺手清遗留工地。
        if (pro.outerMineralOff(targetRoom)) {
            const hr: any = Game.rooms[targetRoom];
            const memData = Memory.rooms[targetRoom] && Memory.rooms[targetRoom][StationMineral.stationName];
            const minObj: any = memData && memData.id && Game.getObjectById(memData.id);
            if (hr && minObj) pro.removeOuterMineralContainerSites(hr, minObj, memData);
            return null;
        }
        if (pro.outerRetreatCheck?.(roomName)) return;
        if (global.StationDefense?.civilianSpawnPaused?.(spawnRoom)) return null;
        if (spawnRoom.spawnFailure) return null;
        // 出兵主房能量储备过少 → 整条外矿矿物链暂停（用户 2026-11-29）：
        // 容器工地/建造爬/矿爬/矿物搬运全都不派。
        if (global.StationMineral && global.StationMineral.energyTooLowToMine
            && global.StationMineral.energyTooLowToMine(spawnRoom)) return null;
        const harRoom = Game.rooms[targetRoom];
        if (!harRoom) return;
        const data = Memory.rooms[targetRoom]?.[StationMineral.stationName];
        if (!data || !data.id) return;
        const mineral: any = Game.getObjectById(data.id);
        if (!mineral) return;
        const container: any = data.container && Game.getObjectById(data.container);
        const mining = mineral.mineralAmount > 0;
        if (!container) {
            delete data.container;
            const pending: any = data.containerSite && Game.getObjectById(data.containerSite);
            if (!mining) {
                if (!Number.isFinite(mineral.ticksToRegeneration)) return;
                const lead = rebuildLead(mineralTrip(targetRoom, spawnRoom.name),
                    pro.outerMineralBuilderBody(spawnRoom),
                    pending ? pending.progressTotal - pending.progress : CONSTRUCTION_COST[STRUCTURE_CONTAINER]);
                if (mineral.ticksToRegeneration > lead) return;
            }
            const site = pro.ensureOuterMineralContainerSite(harRoom, mineral, data);
            if (site) pro.trySpawnOuterMineralContainerBuilder(targetRoom, spawnRoom, site);
            return;
        }
        delete data.containerSite;
        if (mining) {
            // 原写法 e.headTask().roomName 在爬还在出生时 headTask() 可能为 undefined
            const harCreeps = spawnRoom.creeps("harvestMineralOuterKeeper", false).filter((e: any) => {
                const t = e.headTask && e.headTask();
                return t && t.roomName === harRoom.name;
            });
            if (harCreeps.length === 0) {
                const harBody = pro.getMineralHarvesterBodyConfig(
                    spawnRoom.getEnergyCapacityAvailable(),
                    pro.isKeeperRoom(harRoom, harRoom.name));
                const tasks = pro.generatorOuterMineTask(data);
                StationHive.trySpawn(spawnRoom, spawnRoom.name, harBody, "harvestMineralOuterKeeper", tasks);
            }
            // 采集爬之外还得有搬运，否则 H 只是从矿物搬进了外矿的容器
            pro.trySpawnOuterMineralCarrier(targetRoom, spawnRoom, data);
        } else if (container.store?.[data.resType] > 0) {
            pro.trySpawnOuterMineralCarrier(targetRoom, spawnRoom, data, true);
        }
        return undefined;
    },
    /**
     * 外矿矿物搬运爬。体型纯 CARRY/MOVE：一趟 1250，来回约 160 tick，约 7.8 H/tick ——
     * 35000 的矿点 28 趟搬完，比让 {CARRY:4} 的采集爬自己往返（200/趟，1.25 H/tick）快 6 倍。
     */
    trySpawnOuterMineralCarrier(roomName: any, spawnRoom: any, data: any, draining = false) {
        const role = "outerMineralCarrier";
        const targetName = roomName.name || roomName;
        if (pro.outerMineralOff(targetName)) return;
        const carriers = spawnRoom.creeps(role, false).filter((e: any) => {
            const t = e.headTask && e.headTask();
            return t && t.roomName === targetName;
        });
        const trip = mineralTrip(targetName, spawnRoom.name);
        const cap = spawnRoom.getEnergyCapacityAvailable() >= 2500 ? 1250 : 750;
        const box: any = Game.getObjectById(data.container);
        const stock = box?.store?.[data.resType] || 0;
        if (draining && (!stock || carriers.length)) return;
        // A second vehicle is justified only when the route cannot keep up
        // with a 30-WORK extractor and a full load is already waiting.
        if (carriers.length && (carriers.length >= 2 || stock < cap
            || 2 * trip * 30 * HARVEST_MINERAL_POWER <= cap * (EXTRACTOR_COOLDOWN + 1))) return;
        if (!spawnRoom.storage) return;    // 没有 storage 就没有卸货点
        if (!draining && spawnRoom.creeps("harvestMineralOuterKeeper", false).filter((e: any) => {
            const t = e.headTask && e.headTask();
            return t && t.roomName === targetName;
        }).length === 0) return;            // 采集爬不在就先别派搬运，免得空转
        let body = ManagerCreeps.calcBodyPart({ [CARRY]: 25, [MOVE]: 25 });
        if (Utils.getBodyEnergyNeed(body) > spawnRoom.getEnergyCapacityAvailable()) {
            body = ManagerCreeps.calcBodyPart({ [CARRY]: 15, [MOVE]: 15 });
        }
        if (draining) {
            const pairs = Math.min(cap / CARRY_CAPACITY, Math.ceil(stock / CARRY_CAPACITY));
            if (Number.isFinite(box.hits) && (Math.ceil(box.hits / CONTAINER_DECAY) - 1) * CONTAINER_DECAY_TIME
                + (box.ticksToDecay ?? CONTAINER_DECAY_TIME) <= pairs * 2 * CREEP_SPAWN_TIME + trip) return;
            body = ManagerCreeps.calcBodyPart({ [CARRY]: pairs, [MOVE]: pairs });
        }
        const tasks = [UtilsTask.taskOutView(data.id, targetName, data.x, data.y,
            "harvestMineralOuterCarry", undefined, { homeRoom: spawnRoom.name })];
        StationHive.trySpawn(spawnRoom, spawnRoom.name, body, role, tasks);
    },
    /**
     * 外矿矿物链是否已停用：一键暂停开关 `Memory.stopOuterMineral`，或这个房不值得采矿（价值过滤 H/X/L）。
     *
     * 判据必须与 `strategy_outerHarvest` 派发矿物爬的那道闸同源，否则会出现
     * 「矿物爬不派、但容器工地照立」的错配。
     */
    outerMineralOff(roomName: any) {
        if (Memory.stopOuterMineral) return true;
        const rn = typeof roomName === "string" ? roomName : roomName && roomName.name;
        // 用户 2026-12-28：关闭所有 Source Keeper 巢穴房的外矿矿物采集（SK 房容器/矿链长期执行不了）。
        // isKeeperRoom 只认巢穴，不会误伤普通外矿或己方主房自身的矿物采集。
        if (rn && pro.isKeeperRoom(Game.rooms?.[rn], rn)) return true;
        const S = global.StrategyOuterHarvest;
        if (S && typeof S.shouldHarvestRemoteMineral == "function") {
            return !S.shouldHarvestRemoteMineral(roomName);
        }
        return false;
    },
    /** 清掉 mineral 旁边遗留的容器工地与记录（链停用时用，用户 10-10 指示） */
    removeOuterMineralContainerSites(harRoom: any, mineral: any, data: any) {
        if (!harRoom || !mineral) return;
        harRoom.find(FIND_MY_CONSTRUCTION_SITES)
            .filter((e: any) => e.structureType === STRUCTURE_CONTAINER && e.pos.isNearTo(mineral.pos))
            .forEach((e: any) => e.remove());
        if (data) delete data.containerSite;
    },
    /**
     * 外矿矿物容器：整房只保留一个工地，id 写进 data["containerSite"]。
     *
     * 选格规则（固定顺序，多只爬同时进来也只会选中同一格）：必须是 mineral 相邻格、
     * 排除墙与 mineral 自己那格，候选里挑周围可走格子最多的一格；已有 container 记 id
     * 返回 undefined，已有工地则复用并清掉多余的。
     */
    ensureOuterMineralContainerSite(harRoom: any, mineral: any, data: any) {
        const nearMineral = (e: any) => e.pos.isNearTo(mineral.pos);
        const container = harRoom.find(FIND_STRUCTURES)
            .find((e: any) => e.structureType === STRUCTURE_CONTAINER && nearMineral(e));
        if (container) {
            data.container = container.id;
            delete data.containerSite;
            return undefined;
        }
        const sites = harRoom.find(FIND_MY_CONSTRUCTION_SITES)
            .filter((e: any) => e.structureType === STRUCTURE_CONTAINER && nearMineral(e));
        if (sites.length) {
            // 历史遗留的多工地只留一个（留进度最高的），其余清掉
            sites.sort((a: any, b: any) => b.progress - a.progress);
            sites.slice(1).forEach((e: any) => e.remove());
            data.containerSite = sites[0].id;
            return sites[0];
        }
        const terrain = new Room.Terrain(harRoom.name);
        const candidates: any[] = [];
        for (let x = mineral.pos.x - 1; x <= mineral.pos.x + 1; x++) {
            for (let y = mineral.pos.y - 1; y <= mineral.pos.y + 1; y++) {
                if (x === mineral.pos.x && y === mineral.pos.y) continue;   // mineral 自己那格不能盖
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
                let open = 0;
                for (let dx = -1; dx <= 1; dx++) {
                    for (let dy = -1; dy <= 1; dy++) {
                        if (!dx && !dy) continue;
                        if (terrain.get(x + dx, y + dy) !== TERRAIN_MASK_WALL) open++;
                    }
                }
                candidates.push({ x, y, open });
            }
        }
        if (!candidates.length) return undefined;
        candidates.sort((a: any, b: any) => b.open - a.open || (a.x - b.x) || (a.y - b.y));
        const pick = candidates[0];
        if (harRoom.createConstructionSite(pick.x, pick.y, STRUCTURE_CONTAINER) !== OK) return undefined;
        const site = harRoom.find(FIND_MY_CONSTRUCTION_SITES)
            .find((e: any) => e.structureType === STRUCTURE_CONTAINER && e.pos.x === pick.x && e.pos.y === pick.y);
        if (site) data.containerSite = site.id;
        return site;
    },
    /**
     * 派一只带 WORK 的爬去修外矿矿物容器。
     *
     * 任务是一条自循环（见 Creep.prototype.buildOuterMineralContainer）：先到工地，能量空了只从
     * 本房最近的矿点容器取 → 回工地修 → 空了再取 …（不回主房 storage）；容器建成后走 recycleCreep 回收。
     * 体型 WORK/CARRY 各半、MOVE 补齐。
     */
    outerMineralBuilderBody(spawnRoom: any) {
        const body = ManagerCreeps.calcBodyPart({ [WORK]: 16, [CARRY]: 17, [MOVE]: 17 });
        return Utils.getBodyEnergyNeed(body) > spawnRoom.getEnergyCapacityAvailable()
            ? StationWork.getMiddleLevelWorkerBodyConfig(spawnRoom) : body;
    },
    trySpawnOuterMineralContainerBuilder(roomName: any, spawnRoom: any, site: any) {
        const role = "outerMineralContainerBuilder";
        const targetName = roomName.name || roomName;
        if (pro.outerMineralOff(targetName)) return;
        const builders = spawnRoom.creeps(role, false).filter((e: any) => {
            const t = e.headTask && e.headTask();
            return t && t.roomName === targetName;
        });
        if (builders.length) return;
        if (!spawnRoom.storage) return;   // 没有 storage 就没有取能量的地方
        const body = pro.outerMineralBuilderBody(spawnRoom);
        const tasks = [UtilsTask.taskOutView(site.id, site.pos.roomName, site.pos.x, site.pos.y,
            "buildOuterMineralContainer", undefined, { homeRoom: spawnRoom.name })];
        StationHive.trySpawn(spawnRoom, spawnRoom.name, body, role, tasks);
    },
    /**
     * 外矿搬运爬的全局上限：`Memory.marketSettings.outerCarrierMax` 给了正数就听它的，
     * 否则按本房供几个矿点算（每点 3 只，下限 4；W33N55 供 6 个矿点 → 18）。
     *
     * 3 是「防跑飞的兜底」而非需求公式：10-04 实测 6 个矿点需求合计 ≈ 408 CARRY 部件
     * （≈12~13 只），稳态 16 只；缺省 8 则会真饿死矿点（实测 W35N55 两个矿点 0 车、容器堆满）。
     */
    outerCarrierFleetCap(spawnRoom: any) {
        const knob = Number(Memory.marketSettings && Memory.marketSettings.outerCarrierMax);
        if (knob > 0) return knob;
        if (spawnRoom._outerCarrierFleetCap !== undefined) return spawnRoom._outerCarrierFleetCap;
        let stations = 0;
        for (const roomName in Memory.rooms) {
            if (roomName === spawnRoom.name) continue;
            const stationsMem = Memory.rooms[roomName][pro.stationName];
            if (!stationsMem) continue;
            _.values(stationsMem).forEach((data: any) => {
                if (!data || !data.id || !data.roadPathStr) return;
                // 已废弃/失联矿点不应继续占编：E58S26 有 3 个 E56S26 旧矿点
                // container=null 且 carryNeedAt 停在 8 万 tick 前，仍在 fleetCap 里
                // 多算 9 个名额。保留容器或近期 containerSeen 的才算有效矿点。
                if (!data.container) {
                    const seen = Number(data.containerSeen);
                    if (!Number.isFinite(seen) || Game.time - seen > 5000) return;
                }
                const sep = data.roadPathStr.indexOf(";");
                if (sep < 0) return;
                if (data.roadPathStr.slice(0, sep).split(",").indexOf(spawnRoom.name) < 0) return;
                stations++;
            });
        }
        const cap = Math.max(4, stations * 3);
        spawnRoom._outerCarrierFleetCap = cap;      // room 对象每 tick 重建，不需要清
        return cap;
    },
    /**
     * 外矿房里堆着等运的能量总量（按 `roomFilter` 分房统计，缺省为全部外矿房）。
     *
     * 必须能按房分开算：2026-10-08 实测 W34N55 3070/5 只 而 W35N55 6000 容器 + 7105 地面/2 只，
     * 只看全局总量会判成「够了」。地面掉落只在容器存量已不足说明问题时才扫。
     */
    outerMineEnergyWaiting(spawnRoom: any, roomFilter: any) {
        const cacheKey = roomFilter || "*";
        let cache = spawnRoom._outerMineWaiting;
        if (!cache) cache = spawnRoom._outerMineWaiting = {};   // room 对象每 tick 重建
        if (cache[cacheKey] !== undefined) return cache[cacheKey];
        let total = 0;
        const outerRooms: any = {};
        for (const roomName in Memory.rooms) {
            if (roomName === spawnRoom.name) continue;
            if (roomFilter && roomName !== roomFilter) continue;
            const stations = Memory.rooms[roomName][pro.stationName];
            if (!stations) continue;
            _.values(stations).forEach((data: any) => {
                if (!data || !data.id || !data.roadPathStr) return;
                const sep = data.roadPathStr.indexOf(";");
                if (sep < 0) return;
                if (data.roadPathStr.slice(0, sep).split(",").indexOf(spawnRoom.name) < 0) return;
                outerRooms[roomName] = true;
                const container: any = data[STRUCTURE_CONTAINER] && Game.getObjectById(data[STRUCTURE_CONTAINER]);
                if (container && container.store) total += container.store[RESOURCE_ENERGY] || 0;
            });
        }
        if (total < srcConst.OUTER_CARRIER_COST) {
            for (const roomName in outerRooms) {
                const room = Game.rooms[roomName];
                if (!room) continue;
                room.find(FIND_DROPPED_RESOURCES, { filter: (e: any) => e.resourceType === RESOURCE_ENERGY })
                    .forEach((e: any) => { total += e.amount || 0; });
            }
        }
        cache[cacheKey] = total;
        return total;
    },
    /**
     * 单个矿点堆着等运的能量（容器 + 容器那一格的掉落）。
     *
     * 补员闸原来用房间口径，一个外矿房两个矿点时会互相「借」车：2026-11-01 实测 W26N59
     * (29,4) 容器 0~16 却有 2 只车、(27,29) 容器 2000/2000 + 地面 2249 却 0 只车。
     * 掉落只认容器那一格（全房掉落归属不了具体矿点），容器不可见时退回读 Memory 的坐标。
     */
    outerMineWaitingByMine(spawnRoom: any, roomName: any, data: any) {
        let cache = spawnRoom._outerMineWaitingByMine;
        if (!cache) cache = spawnRoom._outerMineWaitingByMine = {};   // room 对象每 tick 重建
        if (cache[data.id] !== undefined) return cache[data.id];
        let total = 0;
        const container: any = data[STRUCTURE_CONTAINER] && Game.getObjectById(data[STRUCTURE_CONTAINER]);
        if (container && container.store) total += container.store[RESOURCE_ENERGY] || 0;
        const room = Game.rooms[roomName];
        const x = container ? container.pos.x : data.x;
        const y = container ? container.pos.y : data.y;
        if (room && room.lookForAtArea && x !== undefined && y !== undefined) {
            // 容器满了以后，keeper 采出来的那部分就掉在自己脚下（= 容器那一格），
            // 不把它算进存货，光看容器存量永远等于「刚好一趟」，补员永远停在 1 只。
            room.lookForAtArea(LOOK_RESOURCES, y, x, y, x, true).forEach((e: any) => {
                if (e.resource && e.resource.resourceType === RESOURCE_ENERGY) total += e.resource.amount || 0;
            });
        }
        cache[data.id] = total;
        return total;
    },
    /**
     * 孵化与 backlog 配额共用同一套体型预算：正常房间用满 hive 容量，只有 worker 与
     * 主房搬运同时为零时才用封顶的半 hive 救急预算（与真实孵化策略一致）。
     */
    outerCarrierSpawnBudget(spawnRoom: any, spawnAvail: any) {
        const hiveCap = typeof spawnRoom.getEnergyCapacityAvailable == "function"
            ? spawnRoom.getEnergyCapacityAvailable()
            : (typeof spawnRoom.energyCapacityAvailable == "number" ? spawnRoom.energyCapacityAvailable : 0);
        if (!hiveCap) return 0;
        const depleted = typeof spawnRoom.creeps == "function"
            && !spawnRoom.creeps("worker", false).length
            && !spawnRoom.creeps("carrier", false).length;
        if (!depleted) return hiveCap;
        if (spawnAvail === undefined) {
            const high = global.StrategyHighLevel;
            spawnAvail = high && typeof high.spawnTickBudget == "function"
                ? high.spawnTickBudget(spawnRoom)
                : (spawnRoom.getEnergyAvailable
                    ? spawnRoom.getEnergyAvailable() : (spawnRoom.energyAvailable || 0));
        }
        return Math.min(Math.floor(hiveCap * 0.5), Math.max(spawnAvail, 550));
    },
    /**
     * 本房当前体型的名义单趟运力。普通上限 1,650（33 CARRY）；带路/带 WORK 的体型更少。
     */
    outerCarrierTripCapacity(spawnRoom: any) {
        if (spawnRoom._outerCarrierTripCap !== undefined) return spawnRoom._outerCarrierTripCap;
        const budget = pro.outerCarrierSpawnBudget(spawnRoom);
        // 容量未知（VM stub / 极早期房）时保留满编常数兜底。
        if (!budget) { spawnRoom._outerCarrierTripCap = srcConst.OUTER_CARRIER_TRIP; return srcConst.OUTER_CARRIER_TRIP; }
        const maxPart = 50;
        const plain = pro.getOuterHarCarrierBodyConfig(budget, maxPart);
        const build = pro.getOuterHarCarrierBuildBodyConfig(budget, maxPart);
        spawnRoom._outerPureCarryParts = plain.filter((p: any) => p === CARRY).length;
        const carryParts = Math.min(
            spawnRoom._outerPureCarryParts,
            build.filter((p: any) => p === CARRY).length);
        // 一个 CARRY 部件 = CARRY_CAPACITY(50) 能量。
        const cap = Math.min(srcConst.OUTER_CARRIER_TRIP, Math.max(1, carryParts * 50));
        spawnRoom._outerCarrierTripCap = cap;
        return cap;
    },
    /**
     * 本房当前能孵出的搬运体型有多少个 CARRY 部件（用户 2026-11-29）。用于按「实际一只车
     * 能带多少」折算单矿点最多几只 —— 原来写死 /12，RCL5 的 1,800 容量房实际 20~24 CARRY。
     */
    outerCarrierCarryParts(spawnRoom: any, pureOnly: any = false) {
        const trip = pro.outerCarrierTripCapacity(spawnRoom);
        if (pureOnly && spawnRoom._outerPureCarryParts > 0) return spawnRoom._outerPureCarryParts;
        return Math.max(1, Math.round(trip / 50));
    },
    /** 已被标记退役（recycleCreep）的搬运爬：不再计入运力/编制，避免重复退役。 */
    outerCarrierRetiring(creep: any) {
        return !!(creep && creep.memory && Array.isArray(creep.memory.tasks)
            && creep.memory.tasks.some((t: any) => t && t.taskName === "recycleCreep"));
    },
    /** 这只爬（在孵或寿命未知也算）还能覆盖到下一趟。 */
    outerCarrierCovers(c: any, pathTime: any) {
        const home = (typeof c.mainRoom === "function" ? c.mainRoom() : null)
            || Game.rooms?.[c.memory?.roomName];
        const bodyParts = c.body?.length || 0;
        const spawnTicks = typeof pro.effectiveSpawnTicks === "function"
            ? pro.effectiveSpawnTicks(home, bodyParts) : bodyParts * 3;
        return c.spawning || !Number.isFinite(c.ticksToLive)
            || c.ticksToLive > spawnTicks + pathTime + srcConst.OUTER_CARRIER_PRESPAWN;
    },
    /** 矿点需求数据是否新鲜：pathTime/carryNeed 都是有限正数，且 carryNeedAt 在 300 tick 内。 */
    outerCarrierNeedKnown(data: any) {
        return Number.isFinite(data?.pathTime) && data.pathTime > 0 && Number.isFinite(data.carryNeed)
            && data.carryNeed > 0 && (!Number.isFinite(data.carryNeedAt) || Game.time - data.carryNeedAt <= 300);
    },
    /** 单矿点 CARRY 需求：按实测满载往返时间 × 采集/再生速率的较小值折算。 */
    outerCarrierDemand(home: any, data: any) {
        const body = pro.getHarvesterBodyConfig(home.getEnergyCapacityAvailable(), true, home.level, data);
        const harvestRate = body.filter((p: any) => p === WORK).length * HARVEST_POWER;
        const source: any = Game.getObjectById(data.id);
        if (source && source.energyCapacity > 0) data.sourceCap = source.energyCapacity;
        const fallbackCap = Number.isFinite(data.sourceCap) && data.sourceCap > 0
            ? data.sourceCap : (data.keeperSource ? 4000 : 3000);
        const regenRate = (source ? source.energyCapacity : fallbackCap) / srcConst.SOURCE_REGEN_TICKS;
        const lootBonus = data.keeperSource ? 1.5 : 0;
        const rate = Math.max(1, Math.min(harvestRate, regenRate) || 10) + lootBonus;
        // 用实测的满载往返时间，另加一点装卸周转余量。
        const pathTime = Math.max(10, Math.min(data.pathTime || 300, 400));
        return { carryParts: Math.ceil((pathTime * 2 + 4) * rate / 50), pathTime };
    },
    /**
     * 只有「看得见的普通矿点 + 容器确实是空 + 没有任何在岗/在途 keeper」才算真的无货可运；
     * 无视野的路线或 Keeper 房都不算干涸情报。
     */
    outerCarrierMineHasNoSupply(home: any, targetName: any, data: any) {
        if (targetName === home.name || !Game.rooms[targetName]?.controller) return false;
        const container: any = data.container && Game.getObjectById(data.container);
        if (!container?.store || container.store[RESOURCE_ENERGY] > 0) return false;
        if (home._outerKeepersQueued?.has(data.id)) return false;
        const assigned = (c: any) => {
            const task = c?.headTask?.();
            return task?.id === data.id && task.roomName === targetName
                && c.lastTask?.()?.taskName !== "recycleCreep"
                && (c.spawning || (c.getActiveBodyparts?.(WORK) ?? c.getPartCnt?.(WORK)) > 0);
        };
        if (home.creeps("harvestEnergyKeeper", false).some(assigned)
            || data.creeps?.some((id: any) => assigned(Game.getObjectById(id)))) return false;
        return pro.outerMineWaitingByMine(home, targetName, data) === 0;
    },
    /** 统计当前 head 任务挂在这个矿点上的 CARRY 部件数（含本 pass 已排队的），不按容器登记计数。 */
    outerCarrierBoundParts(home: any, data: any, except: any, includeQueued: any = true) {
        let parts = includeQueued ? home?._outerCarrierQueuedParts?.[data.id] || 0 : 0;
        const seen = new Set<any>();
        for (const c of home?.creeps?.("outerHarvestEnergyCarrier", false) || []) {
            const key = c.id || c.name || c; const task = c.headTask?.();
            if (c === except || (except?.id && c.id === except.id) || seen.has(key) || !task
                || task.roomName !== data.roomName || task.id !== data.id
                || pro.outerCarrierRetiring(c) || !pro.outerCarrierCovers(c, data.pathTime)) continue;
            seen.add(key);
            parts += c.getActiveBodyparts?.(CARRY) ?? c.getPartCnt(CARRY);
        }
        return parts;
    },
    /** 记下本 pass 为该矿点排队的搬运体型，供后续配额与去重使用。 */
    noteOuterCarrierQueued(home: any, data: any, body: any) {
        home._outerCarriersQueued = (home._outerCarriersQueued || 0) + 1;
        const parts = (home._outerCarrierQueuedParts ||= (Object.create(null) as any));
        parts[data.id] = (parts[data.id] || 0) + body.filter((p: any) => p === CARRY).length;
    },
    /** 能否把一只闲置主房搬运爬从 from 改绑到 to（需求新鲜、同主房、寿命够，to 缺运力而 from 有余）。 */
    canRebindOuterCarrier(home: any, creep: any, from: any, to: any) {
        if (!home || !pro.outerCarrierNeedKnown(from) || !pro.outerCarrierNeedKnown(to)
            || (from.pathOriginRoom && from.pathOriginRoom !== home.name)
            || (to.pathOriginRoom && to.pathOriginRoom !== home.name)
            || !(creep.ticksToLive > 2 * to.pathTime + 30)) return false;
        // 满容器可能已在等自己的车：不要为临时货差挪车。
        return pro.outerCarrierBoundParts(home, to) < to.carryNeed
            && pro.outerCarrierBoundParts(home, from, creep, false) >= from.carryNeed;
    },
    /** 在开新编制坑之前，先只重绑一只闲置的主房搬运爬。 */
    rebalanceOuterCarriers(home: any, eligibleRooms: any) {
        const mines = new Map<string, any>(); const surplus: any[] = [];
        const key = (name: any, id: any) => name + ":" + id;
        for (const name of new Set<any>(eligibleRooms)) {
            if (!Game.rooms[name]) continue; // 无视野的房间绝不猜货量/安全
            for (const data of Object.values(Memory.rooms[name]?.[pro.stationName] || {}) as any[]) {
                if (!data?.id || !data.container || !(data.pathTime > 0) || !data.roadPathStr
                    || data.pathOriginRoom && data.pathOriginRoom !== home.name) continue;
                const container: any = Game.getObjectById(data.container);
                if (!container?.store) continue;
                const queued = home._outerCarrierQueuedParts?.[data.id] || 0;
                const need = pro.outerCarrierNeedKnown(data) ? data.carryNeed : 0;
                mines.set(key(name, data.id), { data, need, parts: 0, queued, waiting: container.store[RESOURCE_ENERGY] || 0 });
            }
        }
        if (mines.size < 2) return;
        for (const creep of home.creeps("outerHarvestEnergyCarrier", false)) {
            const task = creep.headTask?.();
            const mine = mines.get(key(task?.roomName, task?.id));
            if (!mine || pro.outerCarrierRetiring(creep)) continue;
            const parts = creep.getActiveBodyparts?.(CARRY) ?? creep.getPartCnt(CARRY);
            const work = (creep.getActiveBodyparts?.(WORK) ?? creep.getPartCnt(WORK)) > 0;
            const counted = pro.outerCarrierCovers(creep, mine.data.pathTime) ? parts : 0;
            mine.parts += counted;
            if (counted && work) mine.hasBuilder = true;
            if (!parts || creep.spawning || creep.room?.name !== home.name
                || !creep.storeEmpty?.() || creep.lastTask?.() !== task
                || Game.time - (task.rebindAt ?? -Infinity) < 400) continue;
            surplus.push({ creep, mine, parts, counted, work });
        }
        if (!surplus.length) return;
        const donors = surplus.filter(({ mine, parts, counted }: any) => mine.need && mine.parts - counted >= mine.need
            && mine.waiting < parts * 50);
        if (!donors.length) return;
        const workDonors = donors.filter(({ work, mine }: any) => work
            && (mine.canDonateBuilder ??= (pro.outerRoadSiteCount(mine.data) === 0 && pro.outerRoadComplete(mine.data))));
        const targets = [...mines.values()].filter((m: any) => {
            if (!m.waiting) return false;
            m.needsBuilder = !m.queued && workDonors.some((d: any) => d.mine !== m && m.waiting >= d.parts * 50 * 0.75)
                && !m.hasBuilder && pro.outerRoadSiteCount(m.data, true) > 0;
            if (m.needsBuilder && !m.need) m.need = pro.outerCarrierDemand(home, m.data).carryParts;
            return m.parts + m.queued < m.need;
        }).sort((a: any, b: any) => Number(b.needsBuilder) - Number(a.needsBuilder)
            || Number(!b.parts) - Number(!a.parts) || (b.need - b.parts) - (a.need - a.parts) || b.waiting - a.waiting);
        for (const to of targets) {
            const reaches = ({ creep, mine, parts }: any) => mine !== to
                && to.waiting >= parts * 50 * 0.75
                && creep.ticksToLive > 2 * to.data.pathTime + 30;
            const from = (to.needsBuilder && workDonors.find(reaches))
                || (pro.outerCarrierNeedKnown(to.data) && donors.find((d: any) => !d.work && reaches(d)));
            if (!from) continue;
            const tasks = pro.generatorOuterHarCarryTask(to.data);
            tasks[0].rebindAt = Game.time;
            pro.migrateOuterCarrierRegistration(from.mine.data, to.data, from.creep.id);
            from.creep.memory.tasks = tasks;
            from.creep.memory.carryWait = 0;
            return from.creep.name;
        }
    },
    /**
     * 外矿有货等着运时按存货算「该有几只搬运爬」，不看主房穷不穷 —— 用来破
     * outerMineStarvesSpawnRoom 的自锁（车没了 → 货回不来 → 主房穷 → 闸门恒真 → 永不出车）。
     *
     * 2026-10-04：W33N55 storage 被抽到 0 而 terminal 躺着 9.8 万，闸门只看 storage，锁了几千 tick；
     * 2026-10-07：W33N55 storage 4242/terminal 48350，两侧约 1.8 万能量滞留。分母是一趟运力
     * 而不是造车成本 OUTER_CARRIER_COST（2026-10-27 W26N59 容器 2000 + 地面 6800 却封在 1 只）。
     */
    outerCarrierBacklogQuota(spawnRoom: any, roomFilter: any) {
        const cacheKey = roomFilter || "*";
        let cache = spawnRoom._outerCarrierBacklogQuota;
        if (!cache) cache = spawnRoom._outerCarrierBacklogQuota = {};
        if (cache[cacheKey] !== undefined) return cache[cacheKey];
        // 货清完就归零，天然收敛，不会把闸门永久架空。
        const quota = Math.floor(pro.outerMineEnergyWaiting(spawnRoom, roomFilter) / pro.outerCarrierTripCapacity(spawnRoom));
        cache[cacheKey] = quota;
        return quota;
    },
    /** 占矿目标房当前是否「被别人占着」（记忆由 trySpawnOuterOccupier 在有视野时刷新）。 */
    outerContested(roomName: any) {
        const occ = Memory.rooms?.[roomName]?.outerOccupied;
        return !!occ && Game.time - occ.at <= 500;
    },
    /**
     * 占矿爬体型（用户 2026-12-03）：对方无武装时小 A:M 1:1（2~6 对）够杀掉 reserver/矿工；
     * 对方带 ATTACK/RANGED 时用 AMH 近战（A:M 1:1、HEAL≈A/4），按出兵房容量与 50 部件上限收缩。
     */
    occupierBody(capacity: any, armed: any) {
        capacity = capacity || 0;
        const pairCost = (BODYPART_COST as any)[ATTACK] + (BODYPART_COST as any)[MOVE];
        if (!armed) {
            const pairs = Math.max(2, Math.min(6, Math.floor(capacity / pairCost)));
            return ManagerCreeps.calcBodyPart({ [MOVE]: pairs, [ATTACK]: pairs });
        }
        let atk = Math.max(2, Math.floor(capacity / pairCost));
        const healOf = (n: any) => Math.max(1, Math.ceil(n / 4));
        while (atk > 2 && (atk + healOf(atk) + atk > 50
            || atk * (BODYPART_COST as any)[ATTACK] + healOf(atk) * (BODYPART_COST as any)[HEAL]
                + atk * (BODYPART_COST as any)[MOVE] > capacity)) atk--;
        return ManagerCreeps.calcBodyPart({ [ATTACK]: atk, [HEAL]: healOf(atk), [MOVE]: atk });
    },
    /**
     * 占矿（用户 2026-12-03）：`Memory.contestRooms[room]` 显式开启的矿房，若被别人 reserved
     * 或有他方采集爬，派一只小 ATTACK 驻守清场，随后由 reserver 接管控制器；占矿期间
     * strategy 暂停该矿的 keeper/carrier，避免替对方喂容器。
     */
    trySpawnOuterOccupier(targetRoomName: any, spawnRoom: any) {
        if (!Memory.contestRooms || !Memory.contestRooms[targetRoomName]) return;
        const room = Game.rooms[targetRoomName];
        const mem = Memory.rooms[targetRoomName] || (Memory.rooms[targetRoomName] = {});
        if (room && room.controller && !room.controller.my) {
            const foreignRes = !!room.controller.reservation
                && room.controller.reservation.username !== WHO_AM_I;
            const foreignCreeps = room.find(FIND_HOSTILE_CREEPS).filter((c: any) => c.owner
                && c.owner.username !== "Invader" && c.owner.username !== "Source Keeper");
            const armed = foreignCreeps.filter((c: any) => typeof c.getActiveBodyparts === "function"
                ? (c.getActiveBodyparts(ATTACK) > 0 || c.getActiveBodyparts(RANGED_ATTACK) > 0)
                : true).length;
            if (foreignRes || foreignCreeps.length) mem.outerOccupied = { at: Game.time, resv: foreignRes, armed };
            else delete mem.outerOccupied;
        }
        const occ = mem.outerOccupied;
        if (!occ || Game.time - occ.at > 500) return;
        if (spawnRoom.creeps("outerOccupier", false).some((e: any) => {
            const t = e.headTask && e.headTask();
            return t && t.roomName === targetRoomName;
        })) return;
        if (mem.occupierRetryAt && Game.time < mem.occupierRetryAt) return;
        const capacity = spawnRoom.getEnergyCapacityAvailable
            ? spawnRoom.getEnergyCapacityAvailable() : spawnRoom.energyCapacityAvailable;
        const body = pro.occupierBody(capacity, occ.armed > 0);
        const tasks = [UtilsTask.taskOutView(undefined, targetRoomName, 25, 25, "outerOccupy")];
        spawnRoom.spawnFailure = false;
        const name = StationHive.trySpawn(spawnRoom, spawnRoom.name, body, "outerOccupier", tasks);
        if (!name) mem.occupierRetryAt = Game.time + (occ.armed > 0 ? 100 : 50);
        return name;
    },
};
