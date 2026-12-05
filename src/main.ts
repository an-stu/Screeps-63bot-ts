/**
 * 入口模块（原 modules/main.js）。
 *
 * Screeps 会执行本模块并每 tick 调用导出的 loop()。
 * 目前仅完成基础设施移植，业务逻辑会按 docs/PORTING.md 的顺序逐步接入。
 */
import "./mount";

/**
 * 每 tick 的主循环。
 *
 * TODO(移植中)：恢复 init / exec / 收尾（CPU 遥测、codeHealth、Memory.stats）。
 */
export function loop(): void {
    HelperError.catchError(() => {
        Memory.stats = Memory.stats || {};
        Memory.stats.time = Game.time;
    });
}
