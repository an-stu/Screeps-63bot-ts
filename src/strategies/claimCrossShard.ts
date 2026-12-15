/**
 * 跨 shard 占领策略（原 modules/strategy_claimCrossShard.js，220 行，global.StrategyClaimCrossShard）。
 *
 * 旗名 `claimCrossShard_<出发分片>_<出兵房>_<序号>`，可带 `withAttack` 字样换强攻体型；
 * 在源分片看旗，向 ManagerCrossShard 递一条 spawnCreepCressShard，让出兵房跨片派 claimer。
 *  · 路径每一项都是**出发侧虫洞格**，最后一项 destination 即目标分片；不要追加落地侧坐标
 *    （旧版 handler 每 tick 回扫房间名会把 index 拉回去，形成 1↔2 死循环），默认
 *    shard3 E40S30(14,8) 虫洞直达 shard2，可用 `Memory.claimCrossShardPath` 覆盖。
 *  · claim 任务**自带目标坐标**：旗只存在于源分片，目标分片上 Game.flags 为空（实测
 *    shard2 claimer 卡死在虫洞格），故 claimRoom 直接带 roomName/x/y。
 *  · 重发窗口 600 tick（2026-11-29 实测 300 tick 会在行军途中再派，一次占领出现多只
 *    claimer）；补 worker 同样 600 tick，且在役上限 MAX_CLAIM_WORKERS。
 *  · RCL3 起停止一切派发（用户 2026-11-29）：实测 shard2/E48S19、E53S21 累计 6~9 只
 *    50 部件大爬空手站桩，故 RCL3 摘旗并把空手大爬转回收（>=48 部件才算跨片补派爬）。
 */

/**
 * 缺省跨 shard 路径：shard3 E40S30(14,8) 虫洞直达 shard2（落地 E40S30(30,37)），
 * 跨过后步行到目标房 claim。E51S29 旧建设配置已冻结 E50S30 路径，不受此默认影响。
 */
const DEFAULT_CLAIM_PATH: any = {
    path: [
        { shard: "shard3", roomName: "E40S30", x: 14, y: 8 },
    ],
};
/** claimer 重发窗口（tick）：要留够跨 shard 行军时间，同时仍能在 claimer 早死时重试。 */
const CLAIMER_RETRY_TICKS = 600;
/** 占领后补派 worker 的窗口（tick）：300 tick 会在行军途中反复叠加。 */
const WORKER_RETRY_TICKS = 600;
/** 目标房在途/在役的补派 worker 上限（含已跨 shard 到达的）。 */
const MAX_CLAIM_WORKERS = 2;
/** 空手站桩判定：跨片补派 worker / builder 至少 48 部件（本地 worker 最高 45）。 */
const BIG_CREEP_BODY_CNT = 48;
/** RCL3 起停止派发（用户 2026-11-29）。 */
const STOP_CLAIM_LEVEL = 3;

/** 当前生效路径（Memory.claimCrossShardPath 可覆盖，调整路线不必重传代码）。 */
const getClaimPath = function (): any {
    const p: any = Memory.claimCrossShardPath;
    if (p && Array.isArray(p.path) && p.path.length) return p;
    return DEFAULT_CLAIM_PATH;
};

/** 构造 claimer 的 claimRoom 任务：自带目标坐标 + bootstrap 路径（深拷贝，避免共享内存对象）。 */
const claimTaskFlag = function (flag: any): any {
    const parts: string[] = flag.name.split("_");
    return {
        taskName: "claimRoom", id: flag.name, roomName: flag.pos.roomName, x: flag.pos.x, y: flag.pos.y,
        claimFlagShard: Game.shard.name,
        bootstrap: {
            originShard: parts[1], spawnRoom: parts[2], builders: flag.memory.builders || 2,
            path: JSON.parse(JSON.stringify(getClaimPath())),
        },
    };
};

const pro: any = {
    /** 供其它跨 shard 策略复用同一份路径（含 Memory.claimCrossShardPath 覆盖）。 */
    getPath(): any {
        return getClaimPath();
    },

    /** claimer 体型：默认 15 甲 16 脚 1 claim；withAttack 走 34 脚 16 claim 的抢房型。 */
    getClaimerBody(withAttack: any): any {
        if (!withAttack) return ManagerCreeps.calcBodyPart({ [TOUGH]: 15, [MOVE]: 16, [CLAIM]: 1 });
        return ManagerCreeps.calcBodyPart({ [MOVE]: 34, [CLAIM]: 16 });
    },

    /** 每 3 tick 扫一遍 claimCrossShard 旗：摘旗 / 停派 / 派 claimer / 立工地补 worker。 */
    exec(): void {
        if (global.taskDispatchThrottle !== false && Game.time % 3 !== 0) return;
        if (!ManagerFlags.hasPrefix("claimCrossShard")) return;
        ManagerFlags.getFlagsByPrefix("claimCrossShard").forEach((flag: any) => {
            // 房已是我们的（且 storage 也在）→ 目标达成，摘旗
            const room: any = Game.rooms[flag.pos.roomName];
            if (room && room.my && room.storage && room.storage.my) {
                flag.remove();
                return;
            }
            // RCL3 起停止 claimCrossShard 的一切派发：不论房是不是我们的（别人已养到
            // RCL3 的房不再派 claimer 去争），也不再补 worker/立工地。
            const level: number = room && room.controller ? (room.controller.level || 0) : 0;
            if (room && level >= STOP_CLAIM_LEVEL) {
                // 本房 + 有 spawn 时，把空手站桩的跨 shard 大爬转去回收：RCL3 房排不出
                // 它们的活，回收能把部件能量还给本房 spawn。正在干活或身上有货的保留。
                if (room.my && room.find(FIND_MY_SPAWNS).length
                    && typeof room.creeps == "function" && global.UtilsTask) {
                    room.creeps("worker", false).forEach((creep: any) => {
                        if (!creep || !creep.body || creep.body.length < BIG_CREEP_BODY_CNT) return;
                        if (creep.store && creep.store.getUsedCapacity
                            && creep.store.getUsedCapacity() > 0) return;
                        if (creep.memory && Array.isArray(creep.memory.tasks)
                            && creep.memory.tasks.length) return;
                        creep.addTask([UtilsTask.taskData("recycleCreep")]);
                    });
                }
                flag.remove();
                return;
            }
            if (!flag.memory.spawnTime) flag.memory.spawnTime = 0;
            const withAttack: boolean = flag.name.indexOf("withAttack") >= 0;
            if (!room || !room.my) {
                // 目标房还没拿到：按窗口派 claimer（withAttack 用 1000 tick 的窗口）
                if (Game.time - flag.memory.spawnTime > (withAttack ? 1000 : CLAIMER_RETRY_TICKS)) {
                    const split: string[] = flag.name.split("_");
                    const mission: any = {
                        func: "spawnCreepCressShard",
                        data: {
                            spawnRoom: split[2],
                            targetRoomName: flag.pos.roomName,
                            body: pro.getClaimerBody(withAttack),
                            role: "claimer",
                            tasks: [
                                claimTaskFlag(flag),
                                UtilsTask.taskData("moveCrossShardByPath", undefined, getClaimPath()),
                            ],
                        },
                    };
                    flag.memory.spawnTime = Game.time;
                    ManagerCrossShard.addCrossShardRequest(split[1], mission);
                }
            } else {
                if (!room.memory.structMap?.[STRUCTURE_SPAWN]?.length && flag.room) {
                    // 还没立工地：让 claim 蓝图在本房铺 spawn
                    const planned: any = StrategyClaim.ensureClaimBlueprint(room, 6000);
                    if (planned.state) StrategyClaim.recordOperation(flag, planned.state, planned);
                } else {
                    if (Game.time - flag.memory.spawnTime > WORKER_RETRY_TICKS) {
                        // 补员不是定期投喂：目标房已有 2 只（含行军途中/已到达，按
                        // memory.roomName 统计）就不再叠加，否则行军慢时会堆出一群同样体型的 worker。
                        if (typeof room.creeps == "function"
                            && room.creeps("worker", false).length >= MAX_CLAIM_WORKERS) return;
                        const split: string[] = flag.name.split("_");
                        const mission: any = {
                            func: "spawnCreepCressShard",
                            data: {
                                spawnRoom: split[2],
                                targetRoomName: flag.pos.roomName,
                                // 体型写死：16W/18C/16M
                                body: ManagerCreeps.calcBodyPart({ [WORK]: 16, [CARRY]: 18, [MOVE]: 16 }),
                                role: "worker",
                                tasks: [
                                    UtilsTask.taskData("moveCrossShardByPath", undefined, getClaimPath()),
                                ],
                            },
                        };
                        flag.memory.spawnTime = Game.time;
                        ManagerCrossShard.addCrossShardRequest(split[1], mission);
                    }
                }
            }
        });
    },
};

global.StrategyClaimCrossShard = pro;

export { pro as strategyClaimCrossShard };
