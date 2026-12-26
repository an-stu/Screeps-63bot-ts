/**
 * 矿物站（原 modules/station_minetral.js，global.StationMineral）。
 *
 * 负责矿点记忆（mineral/container/resType/creeps）、矿爬补员与采集动作、
 * 矿物搬运任务，以及“能量不足时暂停矿物链”的经济闸门。
 */

/** REGEN_MINERAL 房间的默认采收门槛：攒到 1 万矿（约一只 40W 矿爬一生采集量）再派爬一次性采完。 */
const MINERAL_REGEN_DEFAULT_HARVEST_AMOUNT = 10000;
/** 释放 REGEN_MINERAL 前 PC 身上至少保留的 ops（Memory.marketSettings.mineralRegenOpsFloor 可覆盖）。 */
const MINERAL_REGEN_OPS_FLOOR = 200;

/** 登记矿爬（记录出生时间供错峰换代，并把 creep 加入名单）。 */
Creep.prototype.registerStationMineral = function (this: any): void {
    const rm = Memory.rooms[this.memory.roomName];
    if (rm && rm[pro.stationName]) {
        const mineral = rm[pro.stationName];
        if (this.spawning) {
            // 因为后面计算时会再减一遍，所以除以 2
            mineral.spawnTime = Game.time - Math.ceil(this.body.length * 3 / 2);
        }
        const rmHarList = mineral.creeps;
        if (!rmHarList.contains(this.id)) rmHarList.push(this.id);
    }
};

/** 登记“本 tick 该矿点容器已被搬运占用”。 */
Creep.prototype.registerStationMineralCarryInRoom = function (this: any): void {
    const room = Game.rooms[this.memory.roomName];
    room.used = room.used || {};
    room.used[this.headTask().id] = true;
};

/** 矿爬与容器接触：把出生时间校准成“上一只死亡前刚好接上”。 */
Creep.prototype.concatStationMineral = function (this: any): void {
    const rm = Memory.rooms[this.memory.roomName];
    if (rm && !this.concated) {
        this.concated = true;
        const data = rm[pro.stationName];
        // update() 会在 extractor 消失时整条删除 stationMineral 记忆，
        // data 缺失时跳过记账（concated 已置位不会重复进入）
        if (data && data.spawnTime) {
            // 出生时间 - 接触时间，这样下次走到那边就可以刚好前面那只死掉，再缓冲 10 tick
            data.spawnTime -= Game.time - data.spawnTime - 10;
        }
    }
    this.popTask();
    this.execLastTask();
};

/** 矿爬主逻辑：到点挖矿，矿采尽后回收/自杀。 */
Creep.prototype.harvestMineralKeeper = function (this: any): void {
    const task = this.headTask();
    if (task.roomName !== this.room.name) {
        this.goTo(task);
    } else {
        const mineral: any = Game.getObjectById(task.id);
        const station = this.room.memory[pro.stationName];
        // update() 删除 stationMineral 后仍存活的 keeper 会在这里拿不到
        // station：弹任务回家回收，否则每 tick TypeError、爬原地站到老死
        if (!station || !station.container) {
            this.popTask()
                .addTask([UtilsTask.taskData("recycleCreep")])
                .execLastTask();
            return;
        }
        const container: any = Game.getObjectById(station.container);
        if (container && !container.pos.isEqualTo(this)) {
            this.addTask(UtilsTask.task(container, "concatStationMineral"));
            this.addTaskAndExec(UtilsTask.task(container, "goToPop"));
            return;
        }
        if (this.ticksToLive % 6 === 0) {
            if (container && container.store.getFreeCapacity(station.resType) > 80) {
                // Mineral 的属性是 mineralAmount（amount 是 Deposit 的，
                // 原写法永为 undefined，采尽后的回收/自杀分支是死代码）
                if (mineral && mineral.mineralAmount === 0) {
                    if (station) delete station.regenHarvesting;
                    if (this.ticksToLive > 600) {
                        this.popTask()
                            .addTask([UtilsTask.taskData("recycleCreep")])
                            .execLastTask();
                    } else {
                        this.suicide();
                    }
                    return;
                }
                if (!pro.canMine(this.room, station)) return;
                // 能量储备过少 → 停止采集（用户 2026-11-29）。矿爬不打断移动，
                // 只暂停 harvest：房间回血后自动恢复，不然就站到老死退役。
                if (pro.energyTooLowToMine(this.room)) return;
                this.harvest(mineral);
            }
        }
    }
};

const pro = {
    stationName: "stationMineral",

    /**
     * 本房能量储备低于这条线时暂停矿物链（用户 2026-11-29）。
     *
     * 矿物是**纯消耗项**：矿爬、矿物搬运、矿点容器工地花掉的都是本房 spawn 的
     * 能量，产出要挂牌卖掉才回本。storage 能量不够时把 spawn 预算留给 keeper /
     * worker / carrier / 防守，别让矿物链继续抽血。
     *
     * 口径与 WORKER_ENERGY_FLOOR 一致：只看 storage（terminal 是市场储备，不给
     * 可选消耗背书）。Memory.marketSettings.mineralEnergyFloor 可覆盖。
     *
     * 闸门只控**生产**（补员）与**采集动作**，不打断在役矿爬的移动/回家逻辑。
     */
    MINERAL_ENERGY_FLOOR: 10000,

    /** 放 REGEN_MINERAL 需要的 PC ops 保底（ops 不足时不放，等产/买 ops）。 */
    mineralRegenOpsFloor(): number {
        const v = Number(Memory.marketSettings && Memory.marketSettings.mineralRegenOpsFloor);
        return v > 0 ? v : MINERAL_REGEN_OPS_FLOOR;
    },

    /** 带 REGEN_MINERAL 的房间攒到多少矿才允许派矿爬开采（房间/marketSettings 可覆盖）。 */
    mineralRegenHarvestAmount(room: any): number {
        const roomV = room && room.memory && Number(room.memory.mineralRegenHarvestAmount);
        if (roomV > 0) return roomV;
        const v = Number(Memory.marketSettings && Memory.marketSettings.mineralRegenHarvestAmount);
        return v > 0 ? v : MINERAL_REGEN_DEFAULT_HARVEST_AMOUNT;
    },

    /** 本房拥有 REGEN_MINERAL 的 PC（按主房/所在房匹配；未出生的新 PC 以 memory.roomName 为准）。 */
    regenMineralPc(room: any): any {
        if (!room || !Game.powerCreeps) return undefined;
        for (const name in Game.powerCreeps) {
            const pc: any = Game.powerCreeps[name];
            if (!pc || !pc.powers || !pc.powers[PWR_REGEN_MINERAL]) continue;
            if ((pc.memory && pc.memory.roomName === room.name)
                || (pc.room && pc.room.name === room.name)) return pc;
        }
        return undefined;
    },

    /** 本房 storage 能量是否低于矿物链启动线。 */
    energyTooLowToMine(room: any): boolean {
        if (!room) return true;
        // 没 storage 的房间（低级房）还没有 extractor，判据不适用
        if (!room.storage) return false;
        const floor = Number(Memory.marketSettings && Memory.marketSettings.mineralEnergyFloor)
            || pro.MINERAL_ENERGY_FLOOR;
        return (room.storage.store[RESOURCE_ENERGY] || 0) < floor;
    },

    /**
     * 采集判据（用户 2026-11-07）：**单价 > 能量单价一半** 的矿就采，有矿就采。
     *
     * · 价格源与市场模块同源（StrategyMarketPrice.getResTypeHistory，14 天成交均价，
     *   缺价退 DEFAULT_PRICE）；能量单价一半 = 采矿 spawn 能量成本的经济红线。
     * · 取消静态 U/K/Z 黑名单与 20k 存量停采线。采集侧默认不设存量上限
     *   （stop 默认 Infinity）：多余矿物由 StrategyMarket.autoSellMineral 挂卖单。
     * · Memory.mineralSettings[resType].stop 仍可显式设上限应急。
     */
    getMiningPolicy(resType: string): { mine: boolean; stop: number } {
        const energyPrice = Number(StrategyMarketPrice
            && StrategyMarketPrice.getResTypeHistory(RESOURCE_ENERGY)) || 0;
        // ⚠️ 价格口径：getResTypeHistory 的价格地图会**过滤掉 stddev>avg 的波动日**，
        // 波动大的矿（如 H）会掉回 DEFAULT_PRICE，与真实行情严重脱节 ⇒ 政策误判。
        // 这里用**原始** 14 天历史做成交量加权均价兜底取 max——只有所有信号都说
        // 「便宜」时才停采（缺价默认采，有矿就采）。
        let mineralPrice = Number(StrategyMarketPrice
            && StrategyMarketPrice.getResTypeHistory(resType)) || 0;
        const hist: any = (StrategyMarketPrice && StrategyMarketPrice.getHistory
            ? StrategyMarketPrice.getHistory(resType) : []) || [];
        let tw = 0;
        let tv = 0;
        if (Array.isArray(hist)) {
            hist.forEach((e: any) => {
                if (!e || !(e.avgPrice > 0)) return;
                const v = Math.max(1, e.volume || 0);
                tw += e.avgPrice * v;
                tv += v;
            });
        }
        mineralPrice = Math.max(mineralPrice, tv > 0 ? tw / tv : 0);
        const mine = energyPrice <= 0 || mineralPrice > energyPrice / 2;
        const custom = Memory.mineralSettings && Memory.mineralSettings[resType];
        const configuredStop = custom && custom.stop;
        let stop = typeof configuredStop == "number" || (typeof configuredStop == "string" && configuredStop.trim())
            ? Number(configuredStop) : Infinity;
        if (!Number.isFinite(stop) || stop < 0) stop = Infinity;
        return { mine, stop };
    },

    /** 当前政策下该矿点是否值得采；带 REGEN_MINERAL 的房间攒够批量后允许采（否则低价矿永远采不完）。 */
    canMine(room: any, data: any): boolean {
        if (room?.memory?.pauseMineral) return false;
        const policy = pro.getMiningPolicy(data.resType);
        const allowed = policy.mine || !!pro.regenMineralPc(room);
        return allowed && (policy.stop === Infinity || pro.getMineralStock(room, data) < policy.stop);
    },

    /** 该矿的现存库存（mass store + 矿点容器）。 */
    getMineralStock(room: any, data: any): number {
        if (!data || !data.resType) return 0;
        let stock = StationCarry.roomMassStoreCnt(room, data.resType);
        const container: any = Game.getObjectById(data.container);
        if (container) stock += container.store[data.resType] || 0;
        return stock;
    },

    /** 矿爬体型：4 WORK : 1 MOVE，按可用能量叠（挖矿不需要 CARRY）。 */
    getHarvesterBodyConfig(energy: number): any[] {
        let current = 0;
        const cost = BODYPART_COST[WORK] * 4 + BODYPART_COST[MOVE];
        let num = 0;
        while (current + cost <= energy) { // 体型越大越好，最多 10 组
            num += 1;
            current += cost;
            if (num >= 10) break;
        }
        return ManagerCreeps.calcBodyPart({ [MOVE]: num, [WORK]: num * 4 });
    },

    /** 生成矿爬的采集任务。 */
    generatorHarTask(data: any): any[] {
        return [
            UtilsTask.taskOutView(data.id, data.roomName, data.x, data.y, "harvestMineralKeeper", "registerStationMineral"),
        ];
    },

    /**
     * 矿物搬运任务：矿点容器快满时（或矿快再生、余量 < 2000）派搬运。
     * 返回 [tasks]（保持旧接口的嵌套数组形态）。
     */
    generatorCarryMineralTask(roomName: any): any[][] {
        const sm = Memory.rooms[roomName.name || roomName][pro.stationName];
        const room: any = Game.rooms[roomName.name || roomName];
        room.used = room.used || {};
        const task: any[] = [];
        if (sm) {
            const container: any = Game.getObjectById(sm.container);
            if (container
                && (container.store.getFreeCapacity(sm.resType) < 400
                    || (container.store.getFreeCapacity(sm.resType) < 2000 && room.mineral.ticksToRegeneration > 0))
                && !room.used[container.id]) {
                _.keys(container.store).forEach((e: string) => {
                    task.push(UtilsTask.task(container, "carryRes", "registerStationMineralCarryInRoom", { resType: e }));
                });
            }
        }
        return [task];
    },

    /** 补矿爬：能量够、矿可采、容器与 extractor 就绪时孵化（每次只留一只）。 */
    trySpawnHarKeeper(room: any): any {
        if (room.memory?.pauseMineral) return null;
        if (room.spawnFailure) return null;
        // 能量储备过少 → 暂停矿物链补员（用户 2026-11-29）
        if (pro.energyTooLowToMine(room)) return null;
        const data = room.memory[StationMineral.stationName];
        const mineral = room.mineral;
        if (!mineral || !(mineral.mineralAmount > 0)) {
            if (data) delete data.regenHarvesting;
            return; // 矿已采尽：不补矿爬（有 REGEN_MINERAL 时下一轮会重新攒）
        }
        if (!data || !data.creeps) return; // update 尚未执行时（新占领房间）直接返回
        // 多只矿爬连在一起时死掉一只
        const allCreeps = data.creeps.map((e: string) => Game.getObjectById(e)).filter((e: any) => e && e.ticksToLive);
        allCreeps.forEach((a: any) => {
            allCreeps.forEach((b: any) => {
                if (a.id !== b.id && a.pos.isNearTo(b)) {
                    if (a.ticksToLive < b.ticksToLive) a.suicide(); else b.suicide();
                }
            });
        });

        data.creeps = data.creeps.filter((e: string) => Game.getObjectById(e));
        // REGEN_MINERAL 房间：先攒矿，达标且最后一次 REGEN 效果自然到期后才派矿爬，
        // 一次性采到 0（中途补员允许），避免采空后又被脉冲补矿、挡住 50k 自然再生。
        if (pro.regenMineralPc(room) && !data.regenHarvesting) {
            if (data.creeps.length) data.regenHarvesting = true;
            else {
                if (mineral.mineralAmount < pro.mineralRegenHarvestAmount(room)) return;
                if ((mineral as any).effects && (mineral as any).effects.length) return;
                data.regenHarvesting = true;
            }
        }
        const container: any = Game.getObjectById(data.container);
        if (container && room.extractor && (Game.time - data.spawnTime > 1500 || data.creeps.length === 0)
            && pro.canMine(room, data)) {
            const harBody = StationMineral.getHarvesterBodyConfig(room.getEnergyCapacityAvailable());
            const tasks = StationMineral.generatorHarTask(data);
            StationHive.trySpawn(room, room.name, harBody, "harvestMineralKeeper", tasks);
        }
    },

    /** refreshRoom 时更新矿点记忆（无 extractor / 无矿 / 非己方且无 har 旗则清理）。 */
    update(room: any): void {
        // 清理条件演进：
        //  1) 最早是 `!room.my && !room.extractor`：己方房没有 extractor 时不会清理，
        //     会为「采不到矿」的房间写下记忆，trySpawnHarKeeper 再误派矿爬。
        //  2) 改成 `!room.my || !room.extractor` 又会把**外矿房**的矿物记忆删掉 ——
        //     外矿矿物采集依赖这份数据定位 mineral 与 container。
        // 现在：没有 extractor / 没有 mineral 就清理；外矿房必须挂了 har 旗才记录
        // （否则 observer 扫到的敌房 extractor 也会留一条永远用不上的记忆）。
        const mineral = room.mineral;
        const flagged = !room.my && room.flags && room.flags("har").length > 0;
        if (!room.extractor || !mineral || (!room.my && !flagged)) {
            const rm = Memory.rooms[room.name];
            if (rm) delete rm[pro.stationName];
            return;
        }
        const usedContainer: { [id: string]: boolean } = {};
        const tmp = room.memory[pro.stationName] = room.memory[pro.stationName] || {};

        const container: any = room[STRUCTURE_CONTAINER].filter((c: any) => c.pos.isNearTo(mineral) && !usedContainer[c.id]).head();
        // 单矿房只有一个矿，去重写不写无实际差别；写入保持与 station_sources 一致
        if (container) usedContainer[container.id] = true;
        tmp.roomName = room.name;
        tmp.id = mineral.id;
        tmp.resType = mineral.mineralType;
        tmp.x = mineral.pos.x;
        tmp.y = mineral.pos.y;
        tmp.creeps = tmp.creeps || [];
        tmp.spawnTime = tmp.spawnTime || 0;
        tmp.container = container ? container.id : undefined;
        if (mineral.mineralAmount <= 0 && tmp.regenHarvesting) delete tmp.regenHarvesting;
    },
};

global.StationMineral = pro;

export { pro as stationMineral };
