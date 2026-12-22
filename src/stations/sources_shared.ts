/**
 * station_sources 的共享状态：sources.ts 与 sources_pro1~7 共用同一个 pro 对象
 * （最终挂到 global.StationSources）和模块级常量表 srcConst。
 */
export const sourcesPro: any = {};

/** sources.ts 定义的模块级常量，供 sources_pro1~7 以 `srcConst.xxx` 读取。 */
export const srcConst: any = {};
