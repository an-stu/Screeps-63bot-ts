/**
 * 搬运站（原 modules/station_carry.js，global.StationCarry）。
 *
 * 职责：mass store 之间的搬运（storage/terminal）、掉落/墓碑/废墟拾取、
 * 中央 link 与矿点 link 的转运、nuker/terminal 补料，以及集中烧 power 的闸门。
 */


/** 目标容器的搬运意图状态。 */
global.STORE_IN = 0;
global.STORE_CACHE = 1;
global.STORE_OUT = 2; // 只存储能量
const BURN_POWER_KEEP = 3000;
/** 登记掉落物拾取占用。 */
Creep.prototype.registerStationCarryDrop = function (this: any): void {
    const room = Game.rooms[this.memory.roomName];
    room.dropUsed = room.dropUsed || {};
    const id = this.headTask().id;
    room.dropUsed[id] = true;
};

const pro = {
    stationName: "stationCarry",

    /** 目标是否是房间 mass store（storage/terminal）。 */
    isRoomMassStore(room: any, obj: any): boolean {
        if (room.storage && room.storage.id === obj.id) return true;
        if (room.terminal && room.terminal.id === obj.id) return true;
        return false;
    },

    /** storage+terminal 中某资源总量。 */
    roomMassStoreCnt(room: any, resType: string): number {
        let cnt = 0;
        if (room.storage) cnt += room.storage.store.getUsedCapacity(resType);
        if (room.terminal) cnt += room.terminal.store.getUsedCapacity(resType);
        return cnt;
    },

    /** 房间是否有具备 PWR_OPERATE_POWER（op power）的在线 PC（主房或当前驻留本房）。按 tick 缓存。 */
    /** shard3 主烧 power 房判据：shard3 上带 OpPower PC 的集中烧房（线上为 E49S31）。 */
    isShard3MainBurnRoom(room: any): boolean {
        return Game.shard?.name === "shard3" && pro.hasOpPowerPc(room);
    },

    hasOpPowerPc(room: any): boolean {
        if (!room || !room.powerSpawn) return false;
        const gameAny = Game as any;
        if (gameAny._opPowerRoomMap && gameAny._opPowerRoomMap.tick === Game.time) {
            return !!gameAny._opPowerRoomMap.map[room.name];
        }
        const map: { [name: string]: boolean } = {};
        const lvls: { [name: string]: number } = {};
        const powerId = typeof PWR_OPERATE_POWER !== "undefined" ? PWR_OPERATE_POWER : 16;
        for (const key in Game.powerCreeps) {
            const pc: any = Game.powerCreeps[key];
            if (!pc || !pc.ticksToLive || !pc.powers || !pc.powers[powerId]) continue;
            const lv = pc.powers[powerId].level || 1;
            const here: string | undefined = pc.room?.name || pc.pos?.roomName;
            if (here) { map[here] = true; lvls[here] = lv; }
            const home: string | undefined = pc.memory?.roomName;
            if (home) { map[home] = true; lvls[home] = lv; }
        }
        gameAny._opPowerRoomMap = { tick: Game.time, map, levels: lvls };
        return !!map[room.name];
    },

    /** 集中烧周期规格：perCall = 1 + OP_POWER 等级，一周期 power = perCall * duration。 */
    opPowerCycle(room: any): { level: number; perCall: number; duration: number; powerNeed: number; energyNeed: number } {
        const powerId = typeof PWR_OPERATE_POWER !== "undefined" ? PWR_OPERATE_POWER : 16;
        const s: any = room.powerSpawn;
        const fx = s && s.effects ? s.effects.find((e: any) => e.power === powerId) : undefined;
        let level = fx ? (fx.level || 1) : 0;
        if (!level) {
            pro.hasOpPowerPc(room);
            const gameAny = Game as any;
            const lvls = gameAny._opPowerRoomMap?.levels || {};
            level = lvls[room.name] || 1;
        }
        const duration = (typeof POWER_INFO !== "undefined" && POWER_INFO[powerId]?.duration) || 1000;
        const perCall = 1 + level;
        const powerNeed = perCall * duration;
        const ratio = typeof POWER_SPAWN_ENERGY_RATIO !== "undefined" ? POWER_SPAWN_ENERGY_RATIO : 50;
        return { level, perCall, duration, powerNeed, energyNeed: powerNeed * ratio };
    },

    /** 当前所有集中烧目标房（有 OpPower PC 的自有带 powerSpawn/storage/terminal 的房）。 */
    burnTargetRooms(): any[] {
        const gameAny = Game as any;
        if (gameAny._burnTargetRooms && gameAny._burnTargetRooms.tick === Game.time) return gameAny._burnTargetRooms.list;
        const list: any[] = [];
        for (const name in Game.rooms) {
            const r: any = Game.rooms[name];
            if (r && r.my && r.powerSpawn && r.storage && r.terminal && pro.hasOpPowerPc(r)) list.push(r);
        }
        gameAny._burnTargetRooms = { tick: Game.time, list };
        return list;
    },

    /** 跨房发料运费预算：复用 StrategyResourceBalance.freightBudget，缺失时保守夹能量。 */
    burnFreightBudget(fromRoom: any, toRoomName: string, resType: string, amount: number): number {
        const rb: any = global.StrategyResourceBalance;
        if (rb && typeof rb.freightBudget === "function") return rb.freightBudget(fromRoom, toRoomName, resType, amount);
        const e = fromRoom.terminal.store[RESOURCE_ENERGY] || 0;
        if (e < 5000) return 0;
        return Math.max(0, Math.min(amount, Math.floor((e - 3000) / (resType === RESOURCE_ENERGY ? 1.5 : 0.6))));
    },

    /**
     * 其余房间把富余 power 和能量转运给集中烧房（有 OpPower PC 的房间）：
     * 集中烧房 power > 本周期需求（cycle.powerNeed）时不转运 power；能量够本周期需求+底线时不转运能量。
     */
    supplyBurnRooms(room: any, cycle: { powerNeed: number; energyNeed: number }): void {
        if (!room.terminal || !room.storage) return;
        const targets = pro.burnTargetRooms().filter((t: any) => t.name !== room.name);
        const isSelfTarget = pro.hasOpPowerPc(room);
        const hash = typeof room.hashCode === "function" ? room.hashCode() : (parseInt(String(room.name).replace(/\D/g, ""), 10) || 0);
        if ((Game.time + hash) % 10 !== 0) return;
        if (isSelfTarget || !targets.length || room.terminal.cooldown > 0 || room.terminal._send) return;
        if (typeof room.terminal.isActive === "function" && !room.terminal.isActive()) return;

        targets.sort((a: any, b: any) => Game.map.getRoomLinearDistance(a.name, room.name) - Game.map.getRoomLinearDistance(b.name, room.name));
        const target = targets.find((t: any) => {
            if (t.terminal.store.getFreeCapacity() < 20000) return false;
            if (typeof Utils !== "undefined" && Utils.terminalLinked && !Utils.terminalLinked(room.name, t.name)) return false;
            return true;
        });
        if (!target) return;

        // 1) power：只有目标房 power <= 一个周期需求量时才转运缺口
        const targetPower = pro.roomMassStoreCnt(target, RESOURCE_POWER);
        if (targetPower <= cycle.powerNeed) {
            const gap = Math.min(20000, Math.ceil(cycle.powerNeed - targetPower));
            const totalPower = pro.roomMassStoreCnt(room, RESOURCE_POWER);
            const spare = totalPower - BURN_POWER_KEEP;
            const termP = room.terminal.store[RESOURCE_POWER] || 0;
            if (spare > 0 && termP < Math.min(gap, 2000)) {
                const freeTerm = room.terminal.store.getFreeCapacity();
                const needInTerm = Math.min(spare, gap, freeTerm);
                if (needInTerm >= 100 && !room._burnFeedCarry && typeof room.creeps === "function") {
                    const carrier = room.creeps("carrier").filter((c: any) => c && c.isFree?.() && c.storeEmpty?.() && c.ticksToLive > 40)[0];
                    const cap = carrier ? Math.floor(Math.min(2000, needInTerm, carrier.store.getCapacity() || 2000)) : 0;
                    if (carrier && cap >= 100) {
                        carrier.addTask([
                            UtilsTask.task(room.terminal, "fillRes", undefined, { resType: RESOURCE_POWER, resCount: cap }),
                            UtilsTask.task(room.storage, "carryRes", undefined, { resType: RESOURCE_POWER, resCount: cap }),
                        ]);
                        room._burnFeedCarry = true;
                    }
                }
            }
            let amount = Math.floor(Math.min(gap, spare, termP, target.terminal.store.getFreeCapacity()));
            amount = pro.burnFreightBudget(room, target.name, RESOURCE_POWER, amount);
            if (amount >= 100) {
                if (room.terminal.send(RESOURCE_POWER, amount, target.name) === OK) {
                    room.terminal._send = true;
                    return;
                }
            }
        }

        // 2) energy：集中烧房 storage 能量不够本周期需求+底线时才转本房富余能量
        const ms = Memory.marketSettings || {};
        const floorE = Number(ms.powerSpawnEnergy) > 0 ? Number(ms.powerSpawnEnergy) : 100000;
        const targetE = target.storage ? (target.storage.store[RESOURCE_ENERGY] || 0) : 0;
        const needE = cycle.energyNeed + floorE;
        const surplusLine = Number(ms.powerSpawnOpenEnergy) > 0 ? Number(ms.powerSpawnOpenEnergy) : 150000;
        const myStorageE = room.storage.store[RESOURCE_ENERGY] || 0;
        if (targetE < needE && myStorageE > surplusLine) {
            const spareE = myStorageE - surplusLine;
            const termE = room.terminal.store[RESOURCE_ENERGY] || 0;
            const amount0 = Math.floor(Math.min(needE - targetE, spareE, termE - 5000, target.terminal.store.getFreeCapacity(), 30000));
            const amount = pro.burnFreightBudget(room, target.name, RESOURCE_ENERGY, amount0);
            if (amount >= 100 && amount < Math.floor(termE)) {
                if (room.terminal.send(RESOURCE_ENERGY, amount, target.name) === OK) {
                    room.terminal._send = true;
                }
            }
        }
    },

    /** 生成从 storage/terminal 取 resCount 的搬运任务（按需拆分）。 */
    generatorMassStoreCarry(room: any, resType: string, resCount: number, regFun?: string): any[] {
        const tasks: any[] = [];
        for (const target of [room.storage, room.terminal]) {
            if (!target) continue;
            const currentCnt = Math.min(target.store[resType] || 0, resCount);
            resCount -= currentCnt;
            if (currentCnt) tasks.push(UtilsTask.task(target, "carryRes", regFun, { resType, resCount: currentCnt }));
            if (resCount <= 0) break;
        }
        return tasks;
    },

    /**
     * 正常补员固定按房间容量取满配；bodyBudget 只在 worker+carrier 双缺的
     * 救急分支生效。调用方用本 tick 预算判断「付不起就等」。
     */
    getCarrierBodyConfig(room: any, bodyBudget?: number): any[] {
        const totalEnergy = room.getEnergyCapacityAvailable();
        const body: BodyPartConstant[] = [CARRY, CARRY, MOVE];
        const bodyEnergy = Utils.getBodyEnergyNeed(body);
        let num = 0;
        // 仅当 worker 和 carrier 都缺失（房间挨饿/bootstrap 阶段）时，按实际可用能量
        // 定身体并保证最小 300 能量；正常运行用完整的按容量配置。
        const starving = room.creeps("worker", false).length === 0 && room.creeps("carrier", false).length === 0;
        let budget = starving ? Math.max(300, Math.min(totalEnergy, room.energyAvailable)) : totalEnergy;
        // 只有救急分支允许按本 tick 预算缩小；正常补员必须满配，付不起就等。
        if (starving && bodyBudget !== undefined) budget = Math.max(300, Math.min(budget, bodyBudget));
        for (let i = 1; i * bodyEnergy <= budget; i++) {
            if (num >= 17) break;
            num += 1;
        }
        if (starving) num = Math.max(2, num); // 最小 2 组 = 300 能量
        return ManagerCreeps.calcBodyPart({ [CARRY]: num < 17 ? num * 2 : num * 2 - 1, [MOVE]: num });
    },

    /** 从 storage 取能量（默认 6600，即一只满载 carrier）。 */
    generatorCarryStorageEnergyTask(room: any, energyCnt = 6600): any[] {
        if (room.storage && room.storage.store[RESOURCE_ENERGY] > 2000) {
            return [UtilsTask.task(room.storage, "carryRes", undefined, { resType: RESOURCE_ENERGY, resCount: energyCnt })];
        }
        const resCnt = pro.roomMassStoreCnt(room, RESOURCE_ENERGY);
        if (resCnt > Math.max(energyCnt, 2000)) {
            return pro.generatorMassStoreCarry(room, RESOURCE_ENERGY, Math.min(energyCnt, resCnt));
        }
        return [];
    },

    /** 拾取任务：墓碑/废墟（可选只捡能量）+ 地面掉落。返回任务数组的数组。 */
    generatorPickTask(room: any, onlyEnergy = false): any[][] {
        room.dropUsed = room.dropUsed || {};
        const tasks = room.find(FIND_TOMBSTONES).concat(room.find(FIND_RUINS))
            .filter((e: any) => !room.dropUsed[e.id])
            .map((drops: any) => {
                if (drops.store.getUsedCapacity(onlyEnergy ? RESOURCE_ENERGY : undefined)) {
                    if (onlyEnergy) {
                        return [UtilsTask.task(drops, "carryRes", "registerStationCarryDrop", { resType: RESOURCE_ENERGY })];
                    }
                    return _.keys(drops.store).map((e: string) =>
                        UtilsTask.task(drops, "carryRes", "registerStationCarryDrop", { resType: e }));
                }
                return null;
            }).filter((e: any) => e);
        return room.find(FIND_DROPPED_RESOURCES)
            .filter((e: any) => !room.dropUsed[e.id])
            .filter((e: any) => (e.resourceType !== RESOURCE_ENERGY || e.amount > 100) && (onlyEnergy ? e.resourceType === RESOURCE_ENERGY : true))
            .map((dropRes: any) => {
                return [UtilsTask.task(dropRes, "pickupRes", "registerStationCarryDrop", { resType: dropRes.resourceType })];
            }).concat(tasks);
    },

    /**
     * link 转运：中央 link 先从矿点 link 收能量，再把能量转给 upgrade link。
     *
     * 矿点 link 的发送必须**公平轮转**（2026-11-05 E55S39 实测）。「一次只能发一个
     * 矿点」是物理约束：hub link 容量 800，正好等于一个矿点 link 的存量。
     * `_.values()` 顺序固定 ⇒ 排前面的矿点永远先发，后面的矿点只能碰间隙。
     * 按「上次发送时刻」升序轮转（从没发过的视为 0 排最前），谁都不会被饿死；
     * 仍是「一个 pass 只发一个」，吞吐上限没变。
     */
    transformLink(room: any): void {
        if (!room.memory[StationUpgrade.stationName] || !room.memory[pro.stationName]) return;
        let upgradeLink: any = Game.getObjectById(room.memory[StationUpgrade.stationName][STRUCTURE_LINK]);
        let centerLink: any = Game.getObjectById(room.memory[pro.stationName][STRUCTURE_LINK]);

        // Most ticks both receivers are occupied. No source can send then.
        if ((!upgradeLink || upgradeLink.store[RESOURCE_ENERGY]) &&
            (!centerLink || centerLink.store[RESOURCE_ENERGY])) return;
        const mines: any[] = _.values(room.memory[StationSources.stationName])
            .filter((e: any) => e && typeof e == "object" && e.id);
        mines.sort((a: any, b: any) => (a.lastLinkSend || 0) - (b.lastLinkSend || 0));
        const ready = (l: any): boolean => l && !l.cooldown && l.store[RESOURCE_ENERGY] >= 700;
        for (const e of mines) {
            const primary: any = Game.getObjectById(e.link);
            const secondary: any = e.link2 && Game.getObjectById(e.link2);
            const link = ready(primary) ? primary : ready(secondary) ? secondary : null;
            if (!link) continue;
            if (upgradeLink && (upgradeLink.store[RESOURCE_ENERGY] || 0) === 0) {
                if (link.transferEnergy(upgradeLink) === 0) {
                    upgradeLink = null;
                    e.lastLinkSend = Game.time;
                }
                continue;
            }

            if (centerLink && (centerLink.store[RESOURCE_ENERGY] || 0) === 0) {
                const container: any = Game.getObjectById(e[STRUCTURE_CONTAINER]);
                const threshold = primary?.store[RESOURCE_ENERGY] >= 800
                    && secondary?.store[RESOURCE_ENERGY] >= 800 ? 0 : 800;
                // A hauler can drain the bin before it reaches 800 every
                // cycle. During a supply shortage, release a ready link anyway.
                const depleted = room.storage && (room.storage.store[RESOURCE_ENERGY] || 0)
                    + (room.terminal?.store[RESOURCE_ENERGY] || 0) < 2000;
                if ((depleted || (container && (container.store[RESOURCE_ENERGY] || 0) > threshold))
                    && link.transferEnergy(centerLink) === 0) {
                    centerLink = null;
                    e.lastLinkSend = Game.time;
                }
            }
        }

        if (upgradeLink && (upgradeLink.store[RESOURCE_ENERGY] || 0) === 0
            && centerLink && !centerLink.cooldown && (centerLink.store[RESOURCE_ENERGY] || 0) > 0) {
            centerLink.transferEnergy(upgradeLink);
        }
    },

    /** refreshRoom：记录中央 link（贴着 storage 的那个）。 */
    update(room: any): void {
        if (!room.my) {
            delete room.memory[pro.stationName];
            return;
        }
        const objs = room.memory[pro.stationName] || {};
        let centerLink: any = null;
        if (room.storage) {
            (room.link || []).forEach((e: any) => {
                if (e && e.pos.isNearTo(room.storage) && (!e.isActive || e.isActive())) centerLink = e;
            });
        }
        if (centerLink) {
            objs[STRUCTURE_LINK] = centerLink.id;
        } else {
            delete objs[STRUCTURE_LINK];
        }
        room.memory[pro.stationName] = objs;
    },

    /** nuker 补料：ghodium 优先，其次按冷却节奏补能量。 */
    generatorFillNukerTask(room: any): any[] {
        room.used = room.used || {};
        if (room.storage && room.nuker && !room.used[room.nuker.id]) {
            const gNeed = room.nuker.store.getFreeCapacity(RESOURCE_GHODIUM);
            if (gNeed > 0 && room.storage.store[RESOURCE_GHODIUM] >= 1650) {
                const ops = { resType: RESOURCE_GHODIUM, resCount: gNeed };
                return [UtilsTask.task(room.nuker, "fillRes", "registerUsed", ops),
                    UtilsTask.task(room.storage, "carryRes", "registerUsed", ops)];
            }
            const enNeed = room.nuker.store.getFreeCapacity(RESOURCE_ENERGY);
            if (enNeed) {
                const nukerRatio = ((room.nuker.cooldown || 0) - 3000) / NUKER_COOLDOWN;
                const enTotal = room.nuker.store.getCapacity(RESOURCE_ENERGY);
                if (room.storage.store[RESOURCE_ENERGY] > 50000 && nukerRatio < (enNeed / enTotal)) {
                    const ops = { resType: RESOURCE_ENERGY, resCount: enNeed };
                    return [UtilsTask.task(room.nuker, "fillRes", "registerUsed", ops),
                        UtilsTask.task(room.storage, "carryRes", "registerUsed", ops)];
                }
            }
        }
        return [];
    },

    /** terminal 补 OH（市场储备）。 */
    generatorFillTerminalTask(room: any): any[] {
        room.used = room.used || {};
        const ResType = "OH";
        const resCount = 50000;
        if (room.storage && room.terminal && !room.used[room.terminal.id] && room.terminal.store.getUsedCapacity(ResType) < resCount) {
            const need = room.terminal.store.getFreeCapacity(ResType);
            if (need > 0 && room.storage.store[ResType] >= resCount) {
                const ops = { resType: ResType, resCount };
                return [UtilsTask.task(room.terminal, "fillRes", "registerUsed", ops),
                    UtilsTask.task(room.storage, "carryRes", "registerUsed", ops)];
            }
        }
        return [];
    },

    /**
     * 非 shard3 本地直烧的 power/能量富余滞回闸（烧制与灌料必须同源，防止「授权烧但不给补」死区）：
     * - 启动：storage 能量 >= openE（默认 powerSpawnOpenEnergy 或 150000）且 storage+terminal power >= 5000
     *   （即扣掉 3000 底仓后至少 2000 富余 power）；
     * - 停烧：storage 能量 < closeE（默认 powerSpawnEnergy 或 100000）或 power 总量 <= 3000 底仓；
     * - 滞回区间内维持原状态，避免贴着阈值每 tick 反复开关；不看 CPU bucket，可 `Memory.marketSettings` 覆盖阈值。
     */
    localPowerBurnEnabled(room: any): boolean {
        if (!room || !room.powerSpawn) return false;
        const ms: any = Memory.marketSettings || {};
        const closeE = Number(ms.powerSpawnEnergy) > 0 ? Number(ms.powerSpawnEnergy) : 100000;
        const openE = Number(ms.powerSpawnOpenEnergy) > 0 ? Number(ms.powerSpawnOpenEnergy) : Math.max(closeE + 50000, 150000);
        const storageE = room.storage ? (room.storage.store[RESOURCE_ENERGY] || 0) : 0;
        const powerCnt = pro.roomMassStoreCnt(room, RESOURCE_POWER);
        const rm: any = room.memory || (room.memory = {});
        if (rm.localPowerBurn) {
            if (storageE < closeE || powerCnt <= BURN_POWER_KEEP) rm.localPowerBurn = false;
        } else if (storageE >= openE && powerCnt >= BURN_POWER_KEEP + 2000) {
            rm.localPowerBurn = true;
        }
        return !!rm.localPowerBurn;
    },

    /**
     * 烧 power 调度：
     * - 非 shard3（shard2 等，用户 2026-12-30）：不集中烧、不看 CPU bucket，各房 powerSpawn 在 power/能量富余
     *   （localPowerBurnEnabled 滞回闸）时本地直接 processPower（引擎按当前 OP_POWER 效果结算单次数量并校验库存），
     *   其余房间不跨房给烧 power 集中调货；
     * - shard3（省 CPU 集中烧，以 OP_POWER 周期为单位）：
     *   主烧房（有 OpPower PC）在 bucket > 3000 且 power/能量够本周期时建立 burnTask；
     *   OP_POWER 窗口存在期间 bucket > 3000 且 power/能量够就每 tick 连续 processPower，bucket <= 3000 暂停当 tick；
     *   窗口外不散烧，其余房由 supplyBurnRooms 按缺口转运 power/能量。
     */
    tryProcessPower(room: any): void {
        if (global.StationDefense?.conserving?.(room)) return;
        const s: any = room.powerSpawn;
        if (!s || !s.store) return;

        const ms: any = Memory.marketSettings || (Memory.marketSettings = {});
        const rm: any = room.memory || (room.memory = {});

        if (Game.shard?.name !== "shard3") {
            if (rm.burnTask) delete rm.burnTask;
            ms.powerBurnCredit = 0;
            const allowed = pro.localPowerBurnEnabled(room);
            ms.powerBurning = allowed;
            if (!allowed || room.my === false || (room as any)._powerProcessedTick === Game.time) return;
            (room as any)._powerProcessedTick = Game.time;
            s.processPower();
            return;
        }

        const cycle = pro.opPowerCycle(room);
        pro.supplyBurnRooms(room, cycle);
        const floor = Number(ms.powerSpawnEnergy) > 0 ? Number(ms.powerSpawnEnergy) : 100000;
        const powerId = typeof PWR_OPERATE_POWER !== "undefined" ? PWR_OPERATE_POWER : 16;
        const fx = s.effects ? s.effects.find((e: any) => e.power === powerId) : undefined;
        const bucket = Game.cpu && typeof Game.cpu.bucket === "number" ? Game.cpu.bucket : 10000;
        // shard3 主烧 power 房（有 OpPower PC 的集中烧房）bucket 闸统一调到 3000：
        // 既允许桶在 3000~6000 时开新周期，也在桶跌到 ≤3000 时提前停烧保 CPU 桶（其余烧 power 房仍 6000/2000 不变）。
        const mainBurn = pro.isShard3MainBurnRoom(room);

        if (!fx) {
            if (rm.burnTask && Game.time > rm.burnTask.end) delete rm.burnTask;
            ms.powerBurning = false;
            ms.powerBurnCredit = 0;
            const hasOp = pro.hasOpPowerPc(room);
            if (!hasOp || rm.burnTask) return;
            const storageE = room.storage ? (room.storage.store[RESOURCE_ENERGY] || 0) : 0;
            const power = pro.roomMassStoreCnt(room, RESOURCE_POWER);
            if (bucket > (mainBurn ? 3000 : 6000) && power >= cycle.powerNeed && storageE >= floor + cycle.energyNeed) {
                rm.burnTask = { start: Game.time, end: Game.time + cycle.duration, powerNeed: cycle.powerNeed };
            }
            return;
        }

        // 周期进行中：任务周期跟随 OP_POWER 窗口
        rm.burnTask = { start: rm.burnTask?.start ?? Game.time, end: Game.time + Math.max(0, fx.ticksRemaining || 0), powerNeed: cycle.powerNeed };
        ms.powerBurning = true;
        ms.powerBurnCredit = 0;
        if (bucket <= (mainBurn ? 3000 : 2000)) return;
        const perCall = 1 + (fx.level || 0);
        const ratio = typeof POWER_SPAWN_ENERGY_RATIO !== "undefined" ? POWER_SPAWN_ENERGY_RATIO : 50;
        const energy = room.storage ? (room.storage.store[RESOURCE_ENERGY] || 0) : 0;
        const power = pro.roomMassStoreCnt(room, RESOURCE_POWER);
        if (energy < floor || power < perCall) return;
        if ((s.store[RESOURCE_POWER] || 0) < perCall || (s.store[RESOURCE_ENERGY] || 0) < perCall * ratio) return;
        if ((room as any)._powerProcessedTick === Game.time) return;
        (room as any)._powerProcessedTick = Game.time;
        s.processPower();
    },

    /** 给 powerSpawn 灌料（含集中烧 power 的决策）。 */
    generatorFillPowerSpawnTask(room: any, continuous = false): any[] {
        if (global.StationDefense?.conserving?.(room)) return [];
        // 集中烧 power 的决策也挂在这里：这是每个房每轮都会走到的位置
        pro.tryProcessPower(room);
        room.used = room.used || {};
        let tasks: any[] = [];
        // 能量口径与 tryProcessPower 同步为 storage 单口径（2026-11-07，0.78.214）。
        const energyCnt = room.storage ? (room.storage.store[RESOURCE_ENERGY] || 0) : 0;
        const powerCnt = pro.roomMassStoreCnt(room, RESOURCE_POWER);
        // powerSpawn 只是喷嘴：power 容量 100、能量 5000，每 tick 吃 1 power + 50 能量。
        const msC = Memory.marketSettings || {};
        const hasFx = !!(room.powerSpawn && room.powerSpawn.effects
            && room.powerSpawn.effects.some((e: any) => e.power === PWR_OPERATE_POWER));
        const localBurn = Game.shard?.name !== "shard3";
        const localBurnOk = localBurn && pro.localPowerBurnEnabled(room);
        const burnRoom = pro.hasOpPowerPc(room) || hasFx;
        const highC = Number(msC.powerSpawnHigh) > 0 ? Number(msC.powerSpawnHigh) : 500;
        const floorC = Number(msC.powerSpawnEnergy) > 0 ? Number(msC.powerSpawnEnergy) : 100000;
        const inBurnTask = hasFx || !!(room.memory?.burnTask && Game.time <= room.memory.burnTask.end);
        const wantBurn = localBurn ? localBurnOk : (burnRoom && (inBurnTask || !!msC.powerBurning || (powerCnt >= highC && energyCnt >= floorC)));
        // **灌料闸门必须与烧制闸门同源**（2026-11-10，0.78.229）：两道闸之间留着
        // 15~17 万的死区时，房间会「被授权烧制、却不给补料」——powerSpawn 缓冲烧完
        // 就归零，processPower 恒错，storage 卡在闸门下方再也翻不过去。修法只统一口径，
        // 不动任何阈值本身。
        const openC = Number(msC.powerSpawnOpenEnergy) > 0 ? Number(msC.powerSpawnOpenEnergy) : floorC + 50000;
        // ★ 2026-11-11（0.78.237）：powerCnt 的下限也必须与烧制侧同源 ——
        // 只统一能量口径时，power 口径仍留着「灌料要 > 1000、烧制只要 > 100」的叉子，
        // 于是 storage ≥ 15 万、全房 power 落在 1~1000 的房会「被烧、不给补」。
        // 改法只把 clause1 的 power 下限降到 0（有 power 就灌），能量闸一个没动。
        let fillGate = wantBurn
            ? (energyCnt > 30000 && powerCnt > 0)
            : (energyCnt >= openC && powerCnt > 0 || energyCnt > 100000 && powerCnt > 6000
                // fillGate 在下面 powerSpawn 存在性检查**之前**求值：RCL<8 或
                // powerSpawn 被拆时 room.powerSpawn 为 undefined，裸取 .effects
                // 会抛 TypeError 打断整个派发 pass。
                || (energyCnt > 100000 && powerCnt > 100 && !!room.powerSpawn && !!room.powerSpawn.effects && room.powerSpawn.effects.length > 0));
        if (localBurn) fillGate = localBurnOk;
        if ((room.level as number) >= 8 && room.storage && room.terminal && room.powerSpawn
            && (!room.used[room.powerSpawn.id] || continuous) && fillGate) {
            const powerNeed = room.powerSpawn.store.getFreeCapacity(RESOURCE_POWER);

            const s = room.powerSpawn;
            let fastCarry = 70;
            if (s.effects && s.effects.length) fastCarry -= (s.effects.head().level - 1) * 10;
            const enNeed = room.powerSpawn.store.getFreeCapacity(RESOURCE_ENERGY);

            if ((StationCarry.roomMassStoreCnt(room, RESOURCE_POWER) > powerNeed && powerNeed >= fastCarry) || enNeed > 1650) {
                // **没有「去取货」任务时绝不要挂 fillAllTask**（2026-11-01 实测）：
                // 这个闸门用 powerNeed >= fastCarry，而取货那一行是 > fastCarry，松一格。
                // powerSpawn 缺 70 power、能量只缺 200 时闸门放行却生成不了取货任务，
                // 只剩一个 fillAllTask ⇒ 空手爬立刻 popTask，下一 tick 又生成 ⇒ 无限循环。
                // 判据：任务表里没有取货任务就等于没活干，让调用方 popTask 把爬放出去。
                let carries: any[] = [];
                if (enNeed > 800) carries = carries.concat(StationCarry.generatorMassStoreCarry(room, RESOURCE_ENERGY, enNeed, "registerUsed"));
                if (powerNeed > fastCarry) carries = carries.concat(StationCarry.generatorMassStoreCarry(room, RESOURCE_POWER, powerNeed));
                if (carries.length) {
                    tasks.unshift(UtilsTask.task(room.powerSpawn, "fillAllTask", "registerUsed"));
                    tasks = tasks.concat(carries);
                }
            }
        }
        return tasks;
    },

    /**
     * 搬运爬（外矿车 + 主房 carrier）每 tick 只搜**当前所在格**的墓碑与大掉落能量（range 0，不绕路）：
     * - 寿命不够把货送回主房 storage 的不捡，防止快死的车接力死在同一格再掉一地；
     * - 捡取成功（withdraw/pickup 返回 OK）后立刻回头填充：
     *   · 外矿车：只保留外矿主根任务 + 回程两件套（沿缓存路回主房 + fillRes 进 storage，送完自动回主根任务），
     *     不再留在原地等装满或继续往矿点跑；
     *   · 主房 carrier：栈顶补一条 home storage 的 fillRes（不在栈上重复叠 fillRes），卸完自动回原任务。
     */
    scavengeCurrentEnergy(creep: any): boolean {
        if (!creep || creep.spawning || !creep.store || creep.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) return false;
        const ttl = creep.ticksToLive || 0;
        if (ttl <= 0 || !creep.pos || !creep.room) return false;
        const home = creep.mainRoom && creep.mainRoom();
        const homeStorage = home && home.storage;
        if (!homeStorage || !homeStorage.pos) return false;
        const dx = creep.room.name === home.name ? Math.abs(creep.pos.x - homeStorage.pos.x) : 25;
        const dy = creep.room.name === home.name ? Math.abs(creep.pos.y - homeStorage.pos.y) : 25;
        const distHome = Game.map.getRoomLinearDistance(creep.room.name, home.name) * 50 + Math.max(dx, dy);
        if (ttl < distHome + 40) return false;

        const TOMB_MIN = 100;
        const DROP_MIN = 400;
        let tomb: any = null;
        let drop: any = null;
        const tombs = creep.pos.lookFor(LOOK_TOMBSTONES) || [];
        for (const t of tombs) {
            const e = t.store && (t.store[RESOURCE_ENERGY] || 0);
            if (e >= TOMB_MIN) { tomb = t; break; }
        }
        if (!tomb) {
            const drops = creep.pos.lookFor(LOOK_ENERGY) || [];
            for (const d of drops) {
                const amount = d.amount || (d.store && d.store[RESOURCE_ENERGY]) || 0;
                if (amount >= DROP_MIN) { drop = d; break; }
            }
        }

        let picked = false;
        if (tomb) picked = creep.withdraw(tomb, RESOURCE_ENERGY) === OK;
        else if (drop) picked = creep.pickup(drop) === OK;
        if (!picked) return false;

        const memory = creep.memory || (creep.memory = {});
        if (memory.role === "outerHarvestEnergyCarrier") {
            const rootTask = (memory.tasks || []).find((t: any) => t && t.taskName === "harvestEnergyOuterCarry") || (memory.tasks || [])[0];
            let dropOff = homeStorage;
            if (global.StationSources && typeof (global.StationSources as any).outerCarryDropOff === "function") {
                dropOff = (global.StationSources as any).outerCarryDropOff(home) || homeStorage;
            }
            const returnPair: any[] = [UtilsTask.task(homeStorage, "fillRes", undefined, { resType: RESOURCE_ENERGY })];
            if (dropOff && rootTask && rootTask.roomName && rootTask.id) {
                returnPair.push(UtilsTask.task(dropOff, "harvestEnergyOuterCarryRoadBuilder", undefined, {
                    mineRoom: rootTask.roomName, stationId: rootTask.id, roadDir: 1,
                }));
            }
            memory.tasks = (rootTask ? [rootTask] : []).concat(returnPair);
        } else {
            memory.tasks = memory.tasks || [];
            const lastIdx = memory.tasks.length - 1;
            const top = lastIdx >= 0 ? memory.tasks[lastIdx] : null;
            if (!top || top.taskName !== "fillRes" || top.id !== homeStorage.id) {
                memory.tasks.push(UtilsTask.task(homeStorage, "fillRes", undefined, { resType: RESOURCE_ENERGY }));
            }
        }
        return true;
    },
};

global.StationCarry = pro;

export { pro as stationCarry };
