/**
 * 特殊房间名单。
 *
 * 旧代码把房间名直接写在逻辑里（如 `room.name === "W31N51"`），
 * 修改测试房/特殊防守房要全局搜替换。这里集中成常量，业务代码只引用本文件。
 */

/** shard2 的特殊防守房（塔要持续消耗对手，不做常规停火）。 */
export const HARDENED_DEFENSE_ROOM = "W31N51";

/** 这些房间所在的 shard（与房间名一起判断，避免同名房误判）。 */
export const HARDENED_DEFENSE_SHARDS = ["shard2"];

/** 当前是否是“特殊防守房 + 指定 shard”。 */
export function isHardenedDefenseRoom(room: { name: string }): boolean {
    return room.name === HARDENED_DEFENSE_ROOM
        && HARDENED_DEFENSE_SHARDS.includes(Game.shard.name);
}
