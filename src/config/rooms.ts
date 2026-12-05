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

/**
 * 观测者需要回避的房间（这些房不进观测环）。
 *
 * 旧实现按 shard 在 station_observer 内部构造 Set，房间号散在代码里；
 * 这里集中维护，改观测回避范围只改本文件。
 */
export const OBSERVER_AVOID_ROOMS: { [shard: string]: string[] } = {
    shard2: [
        "E10N21", "E10N22", "E10N23", "E10N24", "E10N25", "E10N26", "E10N27", "E10N28",
        "E20N18", "E20N19", "E20N20",
        "E10N1", "E10N2", "E10N3", "E10N4",
        "E27S30", "E28S30", "E29S30",
        "E30S30", "E30S31", "E30S32", "E30S33", "E30S34",
    ],
    shard3: ["W14N20", "E0S45", "E0S46", "E0S47", "W0S46"], // nanachi
};

/** 当前 shard 的观测回避集合。 */
export function getObserverAvoidRooms(): Set<string> {
    return new Set(OBSERVER_AVOID_ROOMS[Game.shard.name] || []);
}

/** 默认的 power 烧制试点房（Memory.marketSettings.powerSpawnRoom 可覆盖，空串=关闭）。 */
export const POWER_BURN_ROOM = "W32N56";
