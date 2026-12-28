/**
 * creep / powerCreep 管理器（原 modules/manager_creeps.js，global.ManagerCreeps）。
 *
 * 每 tick：清理死亡 PC 记忆、自动开房间 power、自动产 ops、按房间归组 creep
 * 列表并注入 Room（room.setCreepsList），顺带标记受伤房给药塔。
 */

/** 角色优先级：负值表示 MIN_CPU 紧急模式下要冻结。 */
global.ROLE_PRIORITY = {
    team: 50,
    raL1: 50,
    atk2: 50,
    heal2: 50,
    // ⚠️ 负值 = bucket 低于 MIN_CPU 阈值时**也冻掉**（见 ROLE_PRIORITY_ALLOWED）。
    //
    // shard3 资源爬由主循环单独放行，低桶仅收紧派遣。
    PBer: -1,
    PBCarrier: -1,
    defenser: 10,
    // dismantleST 专用掠夺任务：CPU 不足（含 bucket<=40 极限分支）仍持续执行拆/运，不在半路冻结。
    dismantleST: 15,
    dismantleSTHaul: 12,
    harDeposits: -1,
    carrierDeposits: -1,
    depositDefender: 10,
    depositRangedGuard: 10,
    carrier: 1,
    harvestEnergyKeeper: 1,
    worker: -5,
    upgrader: -10,
};

/**
 * MIN_CPU 紧急模式下该角色是否继续执行。
 *
 * 语义：**只有被显式写成负数的角色才停**。未列出的角色（reserver、
 * harvestMineralKeeper、outerHarvestEnergyCarrier、minRoomWorker、pillager 等
 * 经济命脉）照常运行。旧实现用 `ROLE_PRIORITY[role] > 0` 判断，未列出的角色是
 * `undefined > 0 === false`，会被静默冻死且没有任何日志。
 */
global.ROLE_PRIORITY_ALLOWED = (role: string, creep?: Creep): boolean => {
    // RCL8 upgraders are spawned below 80k downgrade ticks on shard3.
    // Let the entire renewal task stack run, including boost, travel and
    // withdrawal. Freezing again at 80k strands the creep on its work tile.
    if (role === "upgrader" && Game.shard.name === "shard3" && Game.cpu.bucket > 40) {
        const home = creep?.memory?.roomName;
        const controller = home && Game.rooms[home]?.controller;
        if (controller && controller.my && controller.level === 8) return true;
    }
    const priority = (ROLE_PRIORITY as any)[role];
    return priority === undefined || priority > 0;
};

const managerCreeps = {
    otherCreeps: [] as Creep[],

    /** 有 controller 但没开 power 的房，让空闲 PC 去开。 */
    checkPowerCreepRoomPowered(): void {
        managerCreeps.getAllAlivePowerCreeps().filter(pc => pc.isFree()).forEach(pc => {
            const room = pc.mainRoom();
            if (room && room.my && !(room.controller as StructureController).isPowerEnabled) {
                const tasks = [UtilsTask.task(room.controller, "roomPowerEnable")];
                pc.addTask(tasks);
            }
        });
    },

    /** 所有非满 PC 自动产 ops（PWR_GENERATE_OPS 每只 PC 自带）。 */
    powerCreepsGenerateOps(): void {
        managerCreeps.getAllAlivePowerCreeps().forEach(pc => {
            const pcPower = pc.powers[PWR_GENERATE_OPS];
            if (pcPower && !pcPower.cooldown) {
                // effect 数组与 level 平行（0~4）：[1,2,4,6,8]，cooldown 固定 50。
                // 两次踩坑记录：
                //   · 原始 `effect[level-1]`：level 0 取 effect[-1] = undefined ⇒ 该 PC 永不产 ops；
                //   · 10-24 的审查修复改成 `effect[level]`：**level 5 取 effect[5] = undefined**，
                //     恰好杀死了所有 5 级 PC。
                // 正确写法：按数组长度夹住下标，任何等级都能取到当档产量。
                const opsCnt = POWER_INFO[PWR_GENERATE_OPS]
                    .effect[Math.min(pcPower.level, POWER_INFO[PWR_GENERATE_OPS].effect.length - 1)];
                const freeCap = pc.store.getFreeCapacity(RESOURCE_OPS);
                // 随身「够用就行」（用户 2026-12-18）：到 OPS_MAX_CARRY_CNT 就停，
                // 不再把 PC 灌到容量满（P0 容量 1900 时 freeCap=0 → 永不产 ops）；
                // 多余部分由 OPF 的 needSaveOps/saveRoomOps 存回 storage。
                const storeOps = pc.store[RESOURCE_OPS] || 0;
                if (freeCap >= opsCnt && storeOps < OPS_MAX_CARRY_CNT) {
                    pc.usePower(PWR_GENERATE_OPS);
                }
            }
        });
    },

    /** 本 shard 上活着的 PC（含 shard 过滤，兼容私服没有 pc.shard 的情况）。 */
    getAllAlivePowerCreeps(): PowerCreep[] {
        const gameAny = Game as any;
        if (!gameAny._alivePowerCreeps) {
            const powerCreeps: PowerCreep[] = gameAny._coreObjects ? gameAny._coreObjects.powerCreeps : Object.values(Game.powerCreeps);
            gameAny._alivePowerCreeps = powerCreeps.filter(pc =>
                pc.ticksToLive && LOCAL_SHARD_NAME === ((pc as any).shard || LOCAL_SHARD_NAME));
        }
        return gameAny._alivePowerCreeps;
    },

    /** 每 tick 入口。 */
    init(): void {
        // Memory 被整体清空（手动 reset / 新号首次运行）时这些容器可能不存在。
        // 原 JS 版直接 `Memory.creeps[name]` 会抛 TypeError，而 init 抛错后本 tick
        // 既补不了记忆也不建容器，房间会卡在「每 tick 报错」的坏状态里。
        Memory.creeps = Memory.creeps || {};
        Memory.powerCreeps = Memory.powerCreeps || {};
        const gameAny = Game as any;
        const powerCreeps: PowerCreep[] = gameAny._coreObjects ? gameAny._coreObjects.powerCreeps : Object.values(Game.powerCreeps);
        // 清理已死 / 跨 shard 的 PC 记忆（私服没有 pc.shard，按本地 shard 处理）。
        for (const pc of powerCreeps) {
            if (!pc.ticksToLive || LOCAL_SHARD_NAME !== ((pc as any).shard || LOCAL_SHARD_NAME)) {
                delete Memory.powerCreeps[pc.name];
            }
        }
        for (const pcName in Memory.powerCreeps) {
            if (!Game.powerCreeps[pcName]) delete Memory.powerCreeps[pcName];
        }
        // 本地存活 PowerCreep 同样必须保证 memory.tasks 是数组：官方 PowerCreep.memory getter
        // 在条目缺失时只创建 {}（不建 tasks），而 isFree/execLastTask/addTask 直接读写 tasks，
        // 导致每 tick 抛 TypeError（shard2 实测 P0/P8/P12/P13/P14 共 5 只 PC 因此空 {} 卡死刷屏，
        // 并让 %10 的 checkPowerCreepRoomPowered 在 init 内中断、跳过后续按房归组）。
        // 只补 tasks 后这些 PC 仍会因缺 memory.roomName/role 被 opfContext（要求 pc.mainRoom() 等于旗子房）
        // 拒绝派活而继续挂机；缺失主房/角色时按同名标准 OPF_<名> 旗所在自有房恢复（与 spawnPowerCreep 一致）。
        // 必须在下方 checkPowerCreepRoomPowered 之前补齐；跨 shard PC 不建本地记忆。
        let opfFlagByPc: { [name: string]: any } | null = null;
        for (const pc of powerCreeps) {
            if (!pc || !pc.ticksToLive || LOCAL_SHARD_NAME !== ((pc as any).shard || LOCAL_SHARD_NAME)) continue;
            const m = pc.memory;
            if (!m) continue;
            if (!Array.isArray(m.tasks)) m.tasks = [];
            if (!m.roomName || !m.role) {
                if (!opfFlagByPc) {
                    opfFlagByPc = {};
                    for (const fname in Game.flags) {
                        const f: any = Game.flags[fname];
                        if (!f || typeof f.getNameSplit !== "function") continue;
                        const parts = f.getNameSplit();
                        if (Array.isArray(parts) && parts[0] === "OPF" && parts[1]
                            && (fname === "OPF" + parts[1] || fname === "OPF_" + parts[1])) {
                            opfFlagByPc[parts[1]] = f;
                        }
                    }
                }
                const flag = opfFlagByPc[pc.name];
                const flagRoomName = flag && flag.pos && flag.pos.roomName;
                if (!m.roomName && flagRoomName) {
                    const flagRoom = Game.rooms[flagRoomName];
                    if (flagRoom && flagRoom.my) m.roomName = flagRoomName;
                }
                if (!m.role && m.roomName) m.role = "OPF";
            }
        }

        // 电源开启与 GENERATE_OPS 都是分钟级状态，没必要每 tick 扫全部 PC。
        if (Game.time % 10 === 0) managerCreeps.checkPowerCreepRoomPowered();
        if (Game.time % 5 === 0) managerCreeps.powerCreepsGenerateOps();

        managerCreeps.otherCreeps = [];
        const creeps: { [groupName: string]: Creep[] } = {};
        // 死爬内存只有本管理器读取，按 5 tick 清理可省掉每 tick 的逐条查找。
        if (Game.time % 5 === 0) {
            for (const name in Memory.creeps) {
                if (!Game.creeps[name]) delete Memory.creeps[name];
            }
        }
        for (const name in Game.creeps) {
            const creep = Game.creeps[name];
            let creepMemory = Memory.creeps[name];
            if (!creepMemory || !creepMemory.tasks) {
                // 跨分片到达的爬由 shard manager 负责写入真正的任务。旧实现是
                // `delete Game.creeps[name]; continue;`，三个问题：
                //   1. getTickObjects() 已生成本 tick 的 Game._coreObjects 快照，
                //      删除对后面的执行阶段毫无影响；
                //   2. memory.tasks 仍是 undefined，execRegFun（for...of undefined）
                //      与 execLastTask（.length）每 tick 抛 TypeError，白烧 CPU 并污染
                //      codeHealth.errorCount；
                //   3. delete 引擎提供的 Game.creeps 对象属未定义行为。
                // 改成补齐最小内存让它安全空转，真正的任务仍由 shard manager 写入。
                if (!creepMemory) creepMemory = Memory.creeps[name] = {} as CreepMemory;
                creepMemory.tasks = creepMemory.tasks || [];
                creepMemory.role = creepMemory.role || "crossShardPending";
            }
            const roomName = creepMemory.roomName;
            const groupName = !name.startsWith("!") && roomName ? roomName : "global";
            (creeps[groupName] || (creeps[groupName] = [])).push(creep);
            // 受伤标记：StationTower 的「受伤扫描」只在**本房**最近见过敌人时才跑，
            // 但外矿战斗全部发生在外矿房 —— 带伤回城的 keeper / 防守爬 / 搬运爬
            // 一只都奶不到。这里在「每 tick 本来就要遍历全部 Game.creeps」的循环里
            // 顺手记一下哪个房间有己方受伤爬，塔按这个标记决定扫不扫：成本只有一次
            // hits 比较，而且对伤害来源完全免疫。
            if (creep.hits < creep.hitsMax) {
                const p = creep.pos;
                if (p && Game.rooms[p.roomName]) {
                    (gameAny._injuredRoomTick || (gameAny._injuredRoomTick = {}))[p.roomName] = Game.time;
                }
            }
        }
        for (const groupName in creeps) {
            if (groupName === "global") managerCreeps.otherCreeps = creeps[groupName];
            else if (Game.rooms[groupName]) Game.rooms[groupName].setCreepsList(creeps[groupName]);
        }
    },

    /**
     * 展开身体配置。
     *
     * 支持两种输入：
     *   { [MOVE]: 8, [WORK]: 15 }             -> [MOVE×8, WORK×15]
     *   [[MOVE, 8], [WORK, 9], [[WORK, 2], 3]] -> 递归展开
     */
    calcBodyPart(bodySet: any): any[] {
        if (bodySet.length) {
            const ls: any[] = [];
            bodySet.forEach((e: any[]) => {
                for (let i = 0; i < e[1]; i++) {
                    if (e[0] instanceof Array) {
                        ls.push(...managerCreeps.calcBodyPart(e[0]));
                    } else {
                        ls.push(e[0]);
                    }
                }
            });
            return ls;
        }
        // 把身体配置项拓展成二维数组再展平：[[TOUGH], [WORK,WORK], [MOVE...]]
        const bodys = Object.keys(bodySet).map((type: string) => Array(bodySet[type]).fill(type));
        return ([] as any[]).concat(...bodys);
    },

    /** 计算 body 所需能量。 */
    getBodyEnergyNeed(body: BodyPartConstant[]): number {
        let need = 0;
        body.forEach(e => {
            if (BODYPART_COST[e]) need += BODYPART_COST[e];
        });
        return need;
    },
};

global.ManagerCreeps = managerCreeps;

export { managerCreeps };
