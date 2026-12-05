/**
 * Memory 的扩展字段。
 *
 * 原 JavaScript 版本大量直接写 `Memory.xxx`，这里先放开索引签名，
 * 再为已经被翻译的模块补充明确类型；新增字段时应优先写在这里。
 */
interface Memory {
    /** 兼容旧代码的动态写入（后续可逐步收紧）。 */
    [key: string]: any;

    /** 代码健康度：HelperError 与 CPU 遥测共用。 */
    codeHealth?: {
        lastErrorTick?: number;
        errorCount?: number;
        lastError?: string;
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
}
