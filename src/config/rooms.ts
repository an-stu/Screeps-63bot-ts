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

/**
 * 特殊防守房配置（原 station_defense.js 顶部）。
 *
 * 按 shard -> 房间名索引；只有列出的房间启用 safeZone / 核弹保护等特殊逻辑。
 */
export interface SpecialDefenseConfig {
    /** rampart/墙的维护目标 hits。 */
    minWallHits: number;
    /** 修墙的能量地板（低于它不派修墙工）。 */
    repairEnergyFloor: number;
    /** 修墙工是否允许 boost。 */
    repairWorkerBoost: boolean;
    /** 警戒时平民必须待的区域。 */
    safeZone: { minX: number; maxX: number; minY: number; maxY: number };
}

export const SPECIAL_DEFENSE: { [shard: string]: { [roomName: string]: SpecialDefenseConfig } } = {
    shard2: {
        W31N51: {
            minWallHits: 29000000,
            // 用户 2026-12-01：持续被打，修墙提速。storage 会随修复消耗下降，
            // 不能再用 5 万当硬闸；同时允许 worker boost。
            // 用户 2026-12-03：不再给 W31N51 特殊编制 —— 修墙/worker/upgrader
            // 数量全部走普通公式（只保留 29M 维护目标、能量地板、safeZone 与 boost）。
            repairEnergyFloor: 30000,
            repairWorkerBoost: true,
            // rampart/核心区：北侧 y=31 一排 rampart、东侧 (45,28)，
            // 存储/终端/塔/控制器都在矩形内。入侵时 worker/carrier 等
            // 不离开这个区域，worker 只修区内 rampart。
            safeZone: { minX: 31, maxX: 45, minY: 28, maxY: 39 },
        },
    },
};

/** 取某房间的特殊防守配置（房间名或 Room 对象）。 */
export function specialDefenseConfig(room: any): SpecialDefenseConfig | undefined {
    const roomName = typeof room === "string" ? room : room && room.name;
    return roomName && SPECIAL_DEFENSE[Game.shard.name] && SPECIAL_DEFENSE[Game.shard.name][roomName];
}
