/**
 * 全局错误收集与限流输出（原 modules/helper_error.js，global.HelperError）。
 *
 * 设计要点：单个 creep / 房间出错不应该中断整 tick 的其它逻辑，
 * 所以所有入口循环都用 catchError / runEach 包一层，错误累积到
 * errList，由 main 在 tick 末尾统一 throwAllError 落盘 + 限流打印。
 */

/** 错误条目在 errList 里的存储格式（与旧实现一致）。 */
function formatError(error: any, message?: string): string {
    let data = (error && error.stack) || String(error);
    if (message) data = "\n" + message + "\n" + data;
    return data + "\n\n**************\n";
}

const HelperErrorApi = {
    /** 本 tick 尚未落盘的错误（跨模块写入）。 */
    errList: [] as string[],
    /** 打印限流计数器：每 10 次错误才真正输出一次。 */
    print: 0,

    /** 记录一个错误，不抛出。 */
    capture(error: any, message?: string): void {
        HelperErrorApi.errList.push(formatError(error, message));
    },

    /** 执行 func，异常时记录并返回 undefined（不让上层中断）。 */
    catchError<T>(func: () => T, message?: string): T | undefined {
        try {
            return func();
        } catch (e) {
            HelperErrorApi.capture(e, message);
            return undefined;
        }
    },

    /** 遍历执行，单个元素异常不影响其它元素；getMessage 用于定位出错对象。 */
    runEach<T>(list: Iterable<T>, func: (value: T) => void, getMessage: (value: T) => any = value => (value as any) && (value as any).name): void {
        for (const value of list) {
            try {
                func(value);
            } catch (error) {
                HelperErrorApi.capture(error, getMessage(value));
            }
        }
    },

    /** 带 CPU 计时的 runEach：把每个 key 的耗时累加到 output。 */
    runEachProfiled<T>(list: Iterable<T>, func: (value: T) => void, getKey: (value: T) => string, output: { [key: string]: number }): void {
        for (const value of list) {
            const start = Game.cpu.getUsed();
            try {
                func(value);
            } catch (error) {
                HelperErrorApi.capture(error, (value as any) && (value as any).name);
            }
            const key = getKey(value);
            output[key] = (output[key] || 0) + Game.cpu.getUsed() - start;
        }
    },

    /**
     * 落盘错误并限流打印。
     *
     * 原实现在 pro_err.print === 0 时 `throw new Error(tmp)`，而调用点位于
     * CPU 遥测与 stats 收尾之前——一抛就会让这些逻辑整 tick 跳过。
     * 现在统一为「记录 + 限流 console.log」，不再抛出。
     */
    throwAllError(): void {
        if (!HelperErrorApi.errList.length) return;
        const tmp = HelperErrorApi.errList;
        HelperErrorApi.errList = [];
        Memory.codeHealth = Memory.codeHealth || {};
        Memory.codeHealth.lastErrorTick = Game.time;
        Memory.codeHealth.errorCount = (Memory.codeHealth.errorCount || 0) + tmp.length;
        Memory.codeHealth.lastError = String(tmp[0]).slice(0, 800);
        // 限流：每 10 次错误打印一次，避免刷屏
        HelperErrorApi.print += 1;
        if (HelperErrorApi.print > 10) HelperErrorApi.print = 1;
        if (HelperErrorApi.print === 1) Logger.log("Error", tmp);
    },
};

global.HelperError = HelperErrorApi;

export { HelperErrorApi };
