/**
 * station_sources 的共享状态容器。
 *
 * 超大模块按片段并行移植时，各片段（sources_pro1/2/…）与主文件 sources.ts
 * 必须指向**同一个** pro 对象，否则 `pro.xxx()` 跨片段调用会拿到 undefined。
 * 这里只放一个可变对象，真正的成员由 sources.ts 与各片段 Object.assign 上去。
 */
export const sourcesPro: any = {};

/** 片段共享的模块级常量（不是 Screeps 全局），由 sources.ts 初始化。 */
export const srcConst: any = {};
