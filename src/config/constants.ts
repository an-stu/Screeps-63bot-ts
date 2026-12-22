/**
 * 运行时配置常量。
 *
 * 旧代码里 shard 名等字面量散落在业务逻辑中；这里集中管理，改配置只改这一处。
 */

/** 开启省 CPU 模式的 shard：shard3 是 20 CPU 的成熟基地。 */
export const SAVE_CPU_SHARD = "shard3";
