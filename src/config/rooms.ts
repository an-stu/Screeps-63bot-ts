/**
 * 房间相关配置常量（原 JS 模块里散落的房间名单/黑名单集中在这里）。
 *
 * v0.78.806 起要塞防守改用动态配置：`fortress_<room>` flag 或
 * `Memory.fortresses[room]`（safeZone / perimeterTiles / enabled），不再有
 * 硬编码的房间号表；相关逻辑在 stations/defense.ts 的 specialDefense()。
 */

/**
 * 观测者需要回避的房间（这些房不进观测环）。
 *
 * 原实现在 station_observer 内按 shard 构造 Set，房间号散在代码里；
 * 这里集中维护，改观测回避范围只改本文件。
 */
const OBSERVER_AVOID_ROOMS: { [shard: string]: string[] } = {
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
