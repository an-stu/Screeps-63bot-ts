/**
 * 冷启动期 CPU 采样与可选项节流（仅 SAVE_CPU_SHARD 生效）。
 *
 * 启动后的前 50 tick 记录各阶段 CPU 与寻路次数到 Memory.codeHealth.coldBoot，
 * 并限制可选项在冷启动窗口内的执行频率。
 */
import { SAVE_CPU_SHARD } from "../config/constants";

const WINDOW = 50;

// This module must be imported before the gameplay mount. The first reading
// includes engine work before user code; force the lazy Memory read separately.
const startTick = Game.time;
const bucketStart = Game.cpu.bucket;
const beforeMain = Game.shard.name === SAVE_CPU_SHARD ? Game.cpu.getUsed() : undefined;
let memory = 0;
if (beforeMain !== undefined) {
    // Access the getter, not RawMemory.get(): the latter does not parse Memory.
    const parsedMemory = Memory;
    memory = Game.cpu.getUsed() - beforeMain;
    void parsedMemory;
}

let optionalTick: number | undefined;
/** 冷启动窗口内是否允许执行可选项：距启动不足 minAge、本 tick 已跑过或 CPU 接近上限时返回 false。 */
export function canRunColdOptional(minAge: number): boolean {
    if (beforeMain === undefined || Game.time - startTick >= WINDOW) return true;
    if (Game.time - startTick < minAge || optionalTick === Game.time || Game.cpu.getUsed() >= Game.cpu.limit - 2) {
        return false;
    }
    optionalTick = Game.time;
    return true;
}

/** 包装主循环：冷启动 50 tick 内采样 CPU 与寻路次数并定期落盘，之后直接执行 main。 */
export function profileColdLoop(
    main: () => void,
    startSearchSample: () => void,
    finishSearchSample: () => number,
): () => void {
    if (beforeMain === undefined) return main;
    const data: Omit<ColdBootCpu, "average" | "bucketLast" | "bucketDelta" | "bucketTick" | "complete"> = {
        version: RUNTIME_PROFILE.version, startTick, window: WINDOW, beforeMain, memory,
        mount: Game.cpu.getUsed() - beforeMain - memory, bucketStart,
        samples: 0, total: 0, max: 0, betterMoveSearches: 0,
    };

    function publish(complete: boolean): void {
        const health = Memory.codeHealth = Memory.codeHealth || {};
        health.coldBoot = {
            ...data, average: data.samples ? data.total / data.samples : null, complete,
            bucketLast: Game.cpu.bucket, bucketTick: Game.time, bucketDelta: Game.cpu.bucket - bucketStart,
        };
    }

    let run = function coldLoop(): void {
        const age = Game.time - startTick;
        if (age >= WINDOW) {
            run = main;
            try {
                main();
            } finally {
                // This balance includes the final sampled tick.
                publish(data.samples === WINDOW);
            }
            return;
        }
        startSearchSample();
        try {
            main();
        } finally {
            const used = Game.cpu.getUsed();
            const searches = finishSearchSample();
            if (age === 0) data.firstTickCpu = used;
            if (used > data.max) {
                data.max = used;
                data.peakTick = Game.time;
                data.peakTickBetterMoveSearches = searches;
            }
            data.total += used;
            data.betterMoveSearches += searches;
            data.samples++;
            data.lastTick = Game.time;
            if (data.samples === 1 || age % 10 === 9) publish(false);
        }
    };
    return () => run();
}
