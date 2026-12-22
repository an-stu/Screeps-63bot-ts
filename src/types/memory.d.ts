/** PowerCreep 记忆：动态写入 role/tasks/opSource* 等键。 */
interface PowerCreepMemory {
    [key: string]: any;
}

/** flag 记忆：动态写入 nextPos 等键。 */
interface FlagMemory {
    [key: string]: any;
}

/** creep 记忆：动态写入 role/tasks/roomName 等键。 */
interface CreepMemory {
    [key: string]: any;
}

/** 房间记忆：动态写入 structMap/stationUpgrade 等键。 */
interface RoomMemory {
    [key: string]: any;
}

/**
 * Memory 的扩展字段。
 *
 * 保留索引签名兼容各模块的动态写入；常用字段在这里补充明确类型，
 * 新增字段时优先写在这里。
 */
interface Memory {
    /** 动态键兜底。 */
    [key: string]: any;

    /** 代码健康度：HelperError、main 快照与 CPU 遥测共用。 */
    codeHealth?: {
        time?: number;
        version?: string;
        lastErrorTick?: number;
        errorCount?: number;
        lastError?: string;
        /** main 写入的每 tick 汇总（遥测段使用）。 */
        cpu?: number;
        averageCpu?: number;
        bucket?: number;
        cpuMode?: { save: boolean; dispatchThrottle: boolean; minCpu: boolean };
        creeps?: number;
        powerCreeps?: number;
        upgraderInterval?: number;
        fullSourceContainers?: number;
        totalSourceContainers?: number;
        /** 每 100 tick 扫描到的缺失任务处理器计数。 */
        missingTaskHandlers?: { [taskName: string]: number };
        phases?: any;
        coldBoot?: ColdBootCpu;
    };

    /** 低 CPU 模式的手动开关（shard3）。 */
    mincpu?: boolean;
    /** 任务派发节流开关。 */
    taskDispatchThrottle?: boolean;
    /** 功能开关覆盖，例如 Memory.cpuFeatures.market = false。 */
    cpuFeatures?: { [name: string]: boolean };
    /** 自动续订 CPU unlock。 */
    autoCpuUnlock?: boolean;
    /** main.js 写入的统计快照。 */
    stats?: any;

    /** 长期 CPU 遥测（HelperCpuUsed.recordLongTerm 维护）。 */
    cpuTelemetry?: CpuTelemetry;
    /** 模块级 CPU 遥测（HelperCpuUsed.recordProfile 维护）。 */
    cpuModuleTelemetry?: CpuModuleTelemetry;
    /** CPU unlock 续订诊断。 */
    cpuUnlockRenewal?: CpuUnlockRenewal;
}

/** 最近一次 shard3 冷启动（全局重置）的汇总，只保留一份有界快照。 */
interface ColdBootCpu {
    version: string;
    startTick: number;
    window: number;
    beforeMain: number;
    memory: number;
    mount: number;
    bucketStart: number;
    samples: number;
    total: number;
    max: number;
    betterMoveSearches: number;
    firstTickCpu?: number;
    peakTick?: number;
    peakTickBetterMoveSearches?: number;
    lastTick?: number;
    average: number | null;
    bucketLast: number;
    bucketTick: number;
    bucketDelta: number;
    complete: boolean;
}

/** 单个 CPU 长周期统计桶（按 longTermBucketTicks 聚合）。 */
interface CpuBucket {
    id: number;
    samples: number;
    sum: number;
    max: number;
    overLimit: number;
}

/** Memory.cpuTelemetry：逐 tick 采样 + 分桶的长期 CPU 遥测。 */
interface CpuTelemetry {
    version: number;
    startTick: number;
    lastTick: number;
    samples: number;
    sum: number;
    min: number;
    max: number;
    overLimit: number;
    bucketStart: number;
    bucketEnd: number;
    buckets: CpuBucket[];
}

/** 单项统计（阶段/角色/房间的 CPU 耗时）。 */
interface CpuStat {
    sum: number;
    max: number;
    samples: number;
    last?: number;
}

/** Memory.cpuModuleTelemetry：按阶段/角色/房间拆分的模块级 CPU 遥测。 */
interface CpuModuleTelemetry {
    version: number;
    startTick: number;
    lastTick: number;
    samples: number;
    lastRoomPrune: number;
    phases: { [key: string]: CpuStat };
    roles: { [key: string]: CpuStat };
    rooms: { [key: string]: CpuStat };
}

/** CPU unlock 自动续订的状态机取值。 */
type CpuUnlockState = "idle" | "disabled" | "wrong_shard" | "unsupported" | "pending"
    | "subscription" | "not_due" | "no_stock" | "cooldown" | "retry_wait" | "failed" | "renewed";

/** Memory.cpuUnlockRenewal：账户级 CPU unlock 续订诊断（只放原始类型）。 */
interface CpuUnlockRenewal {
    checkedAt: number | null;
    expiresAt: number | null;
    stock: number;
    state: CpuUnlockState;
    lastAttemptAt: number | null;
    lastSuccessAt: number | null;
    result: number | "exception" | "unknown" | null;
}
