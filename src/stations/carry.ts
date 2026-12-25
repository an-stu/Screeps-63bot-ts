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
// shard3 节能：低于该 CPU bucket 时暂停 power 烧制（每次 processPower
// 对 powerSpawn 是一次结构 intent，且同 tick 还会被两条路径重复调用）。
const POWER_BURN_MIN_BUCKET = 6000;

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
    hasOpPowerPc(room: any): boolean {
        if (!room || !room.powerSpawn) return false;
        const gameAny = Game as any;
        if (gameAny._opPowerRoomMap && gameAny._opPowerRoomMap.tick === Game.time) {
            return !!gameAny._opPowerRoomMap.map[room.name];
        }
        const map: { [name: string]: boolean } = {};
        const powerId = typeof PWR_OPERATE_POWER !== "undefined" ? PWR_OPERATE_POWER : 16;
        for (const key in Game.powerCreeps) {
            const pc: any = Game.powerCreeps[key];
            if (!pc || !pc.ticksToLive || !pc.powers || !pc.powers[powerId]) continue;
            const here: string | undefined = pc.room?.name || pc.pos?.roomName;
            if (here) map[here] = true;
            const home: string | undefined = pc.memory?.roomName;
            if (home) map[home] = true;
        }
        gameAny._opPowerRoomMap = { tick: Game.time, map };
        return !!map[room.name];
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
     * 集中烧 power：`powerSpawn.processPower()`。
     *
     * 集中烧目标房 = 有 OpPower（PWR_OPERATE_POWER）PC 的房间（不再写死固定试点房 W32N56）。
     * 能量充足才烧，攒一批烧一批（滞回），不能见 power 就烧。
     * 旋钮（Memory.marketSettings，改完立刻生效）：
     *   powerSpawnHigh    开烧门槛（默认 500 power）
     *   powerSpawnLow     停烧水位（默认 100 power）
     *   powerSpawnEnergy  本房能量下限（默认 100000）
     *   powerBurning      运行时状态（代码自己写，别手改）
     */
    tryProcessPower(room: any): void {
        if (global.StationDefense?.conserving?.(room)) return;
        const ms = Memory.marketSettings || (Memory.marketSettings = {});
        const s = room.powerSpawn;
        if (!s || !s.store) return;
        if (Game.shard?.name === "shard3") {
            if (typeof MIN_CPU !== "undefined" && MIN_CPU) return;
            const bucket = Game.cpu && typeof Game.cpu.bucket === "number" ? Game.cpu.bucket : 10000;
            if (bucket < POWER_BURN_MIN_BUCKET) {
                if (!s.effects || !s.effects.some((e: any) => e.power === PWR_OPERATE_POWER)) {
                    ms.powerBurning = false;
                    ms.powerBurnCredit = 0;
                }
                return;
            }
        }
        const low = Number(ms.powerSpawnLow) >= 0 ? Number(ms.powerSpawnLow) : 100;
        const floor = Number(ms.powerSpawnEnergy) > 0 ? Number(ms.powerSpawnEnergy) : 100000;
        const power = pro.roomMassStoreCnt(room, RESOURCE_POWER);
        // 能量口径 = **storage 单口径**（2026-11-07，0.78.214）：terminal 是市场储备、
        // 不给可选消耗背书。旧的质量口径（storage+terminal）在市场房 terminal 堆货时
        // 会把 storage 见底的房也算成「可烧」。
        const energy = room.storage ? (room.storage.store[RESOURCE_ENERGY] || 0) : 0;
        const isTarget = pro.hasOpPowerPc(room);
        // 没有 OPERATE_POWER 效果的房间：正常烧（一次 1 power + 50 能量）。
        // 只受本房 power/能量下限约束；可用 powerSpawnOtherRooms=false 关掉。
        const fx0 = s.effects && s.effects.find((e: any) => e.power === PWR_OPERATE_POWER);
        if (!fx0) {
            // ★ 2026-11-11（0.78.238）：**没有效果窗口就不许留着窗口状态**。
            // powerBurning / powerBurnCredit 只在 fx 分支里写，效果一过期就从这个
            // return 溜走 ⇒ Memory 里长期挂着上一次窗口的残值。
            // 后果：补料闸吃这个 true 永远走「30k 就灌料」；下个窗口 credit 已够
            // ~32 发满速 ⇒ 配速在最需要时失效。改法只清状态，阈值/节奏一律不动。
            ms.powerBurning = false;
            ms.powerBurnCredit = 0;
            if (!isTarget && ms.powerSpawnOtherRooms === false) return;
            if (power <= low) return;
            // 非试点房开闸线 = 停烧线 + 5 万恢复带（滞回，与 strategy_highLevel 的
            // POWER_SPAWN_ENERGY_OPEN 同源同旋钮 powerSpawnOpenEnergy）。
            if (isTarget) {
                if (energy < floor) return;
            } else {
                const open = Number(ms.powerSpawnOpenEnergy) > 0 ? Number(ms.powerSpawnOpenEnergy) : floor + 50000;
                if (energy < open) return;
            }
            if ((room as any)._powerProcessedTick === Game.time) return;
            (room as any)._powerProcessedTick = Game.time;
            s.processPower();
            return;
        }
        // 烧制窗口 = OPERATE_POWER 生效期间：一次 processPower = 1+level 个 power。
        const fx = fx0;
        if (power <= low || energy <= floor) {
            ms.powerBurning = false;
            ms.powerBurnCredit = 0;
            return;
        }
        ms.powerBurning = true;

        // ★ 配速（用户 2026-10-21：剩下的部分不要作废，尽可能烧完整一个周期）：
        // 若剩余能量不足以把效果按满速烧完，就按「剩余能量 / 剩余 tick」摊薄 ——
        // 隔几个 tick 烧一次，把整段效果期均匀用掉。
        const perCall = 1 + (fx.level || 0);
        const need = perCall * 50;
        const remain = Math.max(1, fx.ticksRemaining || 1);
        const budgetPerTick = Math.max(0, energy - floor) / remain;
        ms.powerBurnCredit = (ms.powerBurnCredit || 0) + budgetPerTick;
        if (ms.powerBurnCredit < need) return;
        if ((room as any)._powerProcessedTick === Game.time) return;
        (room as any)._powerProcessedTick = Game.time;
        ms.powerBurnCredit -= need;
        // powerSpawn 自己的 store 里必须有 ≥50 能量 + ≥1 power；不够时返回 ERR。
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
        const burnRoom = pro.hasOpPowerPc(room) || hasFx;
        const highC = Number(msC.powerSpawnHigh) > 0 ? Number(msC.powerSpawnHigh) : 500;
        const floorC = Number(msC.powerSpawnEnergy) > 0 ? Number(msC.powerSpawnEnergy) : 100000;
        const wantBurn = burnRoom && (!!msC.powerBurning || (powerCnt >= highC && energyCnt >= floorC));
        // **灌料闸门必须与烧制闸门同源**（2026-11-10，0.78.229）：两道闸之间留着
        // 15~17 万的死区时，房间会「被授权烧制、却不给补料」——powerSpawn 缓冲烧完
        // 就归零，processPower 恒错，storage 卡在闸门下方再也翻不过去。修法只统一口径，
        // 不动任何阈值本身。
        const openC = Number(msC.powerSpawnOpenEnergy) > 0 ? Number(msC.powerSpawnOpenEnergy) : floorC + 50000;
        // ★ 2026-11-11（0.78.237）：powerCnt 的下限也必须与烧制侧同源 ——
        // 只统一能量口径时，power 口径仍留着「灌料要 > 1000、烧制只要 > 100」的叉子，
        // 于是 storage ≥ 15 万、全房 power 落在 1~1000 的房会「被烧、不给补」。
        // 改法只把 clause1 的 power 下限降到 0（有 power 就灌），能量闸一个没动。
        const fillGate = wantBurn
            ? (energyCnt > 30000 && powerCnt > 0)
            : (energyCnt >= openC && powerCnt > 0 || energyCnt > 100000 && powerCnt > 6000
                // fillGate 在下面 powerSpawn 存在性检查**之前**求值：RCL<8 或
                // powerSpawn 被拆时 room.powerSpawn 为 undefined，裸取 .effects
                // 会抛 TypeError 打断整个派发 pass。
                || (energyCnt > 100000 && powerCnt > 100 && !!room.powerSpawn && !!room.powerSpawn.effects && room.powerSpawn.effects.length > 0));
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
};

global.StationCarry = pro;

export { pro as stationCarry };
