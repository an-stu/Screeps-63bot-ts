/**
 * 旗帜管理器（原 modules/manager_flags.js，global.ManagerFlags）。
 *
 * 每 tick：处理“旗标下一 tick 才可见”的延迟写入（spawn 队列/powerBank 任务），
 * 清理孤立 Memory.flags，建立按前缀/房间的索引，并把 flag 注入 Room。
 */

const managerFlags = {
    /** 每 tick 刷新 Memory.flags 延迟接管、孤立清理与索引，并把 flag 注入所在 Room。 */
    init(): void {
        Memory.flags = Memory.flags || {};
        const memoryAny = Memory as any;

        // `createFlag` can become visible one tick after its Memory entry is
        // written. Keep short-lived spawn queues outside `Memory.flags` until
        // the game exposes the flag, otherwise the generic orphan cleanup
        // below deletes a valid newly-created Power Bank queue.
        const pendingSpawnTeams = memoryAny.pendingSpawnTeams;
        if (pendingSpawnTeams) {
            for (const name in pendingSpawnTeams) {
                const data = pendingSpawnTeams[name];
                if (Game.flags[name]) {
                    Memory.flags[name] = data;
                    delete pendingSpawnTeams[name];
                } else if (!data || Game.time - (data.createdAt || 0) > 10) {
                    delete pendingSpawnTeams[name];
                }
            }
            if (!Object.keys(pendingSpawnTeams).length) delete memoryAny.pendingSpawnTeams;
        }

        // `RoomPosition.createFlag` may return its name one tick before the
        // Flag is available through `Game.flags`. PB missions used to write
        // straight into Memory.flags and were then erased by the orphan pass
        // below. Promote their short pending record only after the Flag is
        // visible, matching the spawn-team handoff above.
        const pendingPowerBanks = memoryAny.pendingPowerBanks;
        if (pendingPowerBanks) {
            for (const name in pendingPowerBanks) {
                const data = pendingPowerBanks[name];
                if (Game.flags[name]) {
                    delete data.createdAt;
                    Memory.flags[name] = data;
                    delete pendingPowerBanks[name];
                } else if (!data || Game.time - (data.createdAt || 0) > 10) {
                    delete pendingPowerBanks[name];
                }
            }
            if (!Object.keys(pendingPowerBanks).length) delete memoryAny.pendingPowerBanks;
        }

        for (const name in Memory.flags) {
            const flagMemory = Memory.flags[name];
            if (Game.flags[name]) {
                // Drop the transient handoff marker as soon as the engine
                // exposes the Flag normally.
                if (flagMemory?.depositCreatedAt != null) delete flagMemory.depositCreatedAt;
                if (flagMemory && flagMemory._flagPendingAt !== undefined) delete flagMemory._flagPendingAt;
                continue;
            }
            // createFlag can be visible a tick later on this shard. Keep all
            // newly written Flag Memory briefly, so Deposit and dynamic combat
            // flags get the same protection as PB queues before orphan cleanup.
            if (flagMemory && !flagMemory._flagPendingAt) {
                flagMemory._flagPendingAt = Game.time;
                continue;
            }
            if (!flagMemory || Game.time - flagMemory._flagPendingAt > 10) {
                delete Memory.flags[name];
            }
        }

        const flagRoomMap: { [roomName: string]: Flag[] } = {};
        const gameAny = Game as any;
        const prefixMap: { [prefix: string]: Flag[] } = gameAny._flagPerfixMap = {};
        const prefixRoomMap: { [key: string]: Flag[] } = gameAny._flagPrefixRoomMap = {};

        for (const name in Game.flags) {
            const flag = Game.flags[name];
            // 前缀与任务房就是名字的前两段，一次 split 取代两次 getPrefix/getRoomName。
            const nameParts = flag.name.split("_");
            const prefix: any = nameParts.length >= 1 ? nameParts[0] : nameParts;
            const roomName = flag.pos.roomName;
            const room = Game.rooms[roomName];
            // nextPos 很少见，直接读 Memory 条目，避免每面旗都走 flag.memory getter。
            const flagMemory = Memory.flags[name];
            if (flagMemory && flagMemory.nextPos) {
                const nextPos = flagMemory.nextPos;
                const rp = new RoomPosition(nextPos.x, nextPos.y, nextPos.roomName);
                if (flag.pos.isEqualTo(rp)) delete flagMemory.nextPos;
                else flag.setPosition(rp);
            }

            if (prefixMap[prefix]) prefixMap[prefix].push(flag);
            else prefixMap[prefix] = [flag];

            const missionRoomName = nameParts.length >= 2 ? nameParts[1] : undefined;
            if (missionRoomName) {
                const roomKey = prefix + ":" + missionRoomName;
                if (prefixRoomMap[roomKey]) prefixRoomMap[roomKey].push(flag);
                else prefixRoomMap[roomKey] = [flag];
            }

            if (room) {
                flagRoomMap[roomName] = flagRoomMap[roomName] || [];
                flagRoomMap[roomName].push(flag);
            }
        }

        for (const name in flagRoomMap) {
            Game.rooms[name].setFlagList(flagRoomMap[name]);
        }
    },

    /** 按前缀取旗帜（同 tick 索引）。 */
    getFlagsByPrefix(prefix: string): Flag[] {
        return (Game as any)._flagPerfixMap[prefix] || [];
    },

    /** 按前缀 + 任务房间取旗帜。 */
    getFlagsByPrefixAndRoom(prefix: string, roomName: string): Flag[] {
        return (Game as any)._flagPrefixRoomMap[prefix + ":" + roomName] || [];
    },

    /** 是否存在该前缀的旗帜。 */
    hasPrefix(prefix: string): boolean {
        const flags = (Game as any)._flagPerfixMap[prefix];
        return !!(flags && flags.length);
    },

    /** 是否存在任一前缀的旗帜。 */
    hasAnyPrefix(prefixes: string[]): boolean {
        for (const prefix of prefixes) {
            if (managerFlags.hasPrefix(prefix)) return true;
        }
        return false;
    },
};

global.ManagerFlags = managerFlags;

// One accepted flag owns one slot until it disappears. Bucket changes
// affect admission only, including when the current count exceeds the limit.
const levels = [0, 5000, 6500, 8000];
const quotas: { [kind: string]: number[] } = { deposit: [0, 1, 2, 4], powerBank: [0, 0, 1, 2] };
const RESOURCE_CPU_MARGIN: { [kind: string]: number } = { deposit: 1, powerBank: 4 };
/** 按 CPU bucket 计算资源任务配额档位（带 ±300 回差与 tick 内缓存）。 */
function resourceTier(): number {
    const gameAny = Game as any;
    if (gameAny._resourceTier !== undefined) return gameAny._resourceTier;
    const bucket = Game.cpu.bucket;
    let tier: any = Memory.resourceDispatchTier;
    if (!Number.isInteger(tier) || tier < 0 || tier >= levels.length)
        tier = levels.filter((n: number) => bucket >= n).length - 1;
    while (tier && bucket < levels[tier]) tier--;
    while (tier < levels.length - 1 && bucket >= levels[tier + 1] + 300) tier++;
    if (global.MIN_CPU) tier = 0;
    if (Memory.resourceDispatchTier !== tier) Memory.resourceDispatchTier = tier;
    return gameAny._resourceTier = tier;
}
/** 当前 CPU bucket 档位下某类资源任务允许的名额（仅 shard3 限流，MIN_CPU 为 0）。 */
function dispatchLimit(kind: string): number {
    if (Game.shard?.name !== "shard3") return Infinity;
    if (global.MIN_CPU) return 0;
    const bucket = Game.cpu.bucket;
    // New power banks are only admitted once the bucket is back in the 5000
    // band; the old >3000 bonus opened two slots while CPU was still fragile.
    if (kind === "powerBank" && bucket < 5000) return 0;
    const bonus = kind === "deposit" ? (bucket > 5000 ? 1 : 0) : (bucket >= 5000 ? 1 : 0);
    return quotas[kind][resourceTier()] + bonus;
}

// Delay only new sightings until every observer has reported. Keep accepted
// names across the short interval before Game.flags exposes a new flag.
function offer(kind: string, name: string, home: string, data: any, create: () => any): any {
    if (Game.shard?.name !== "shard3" || Game.flags[name]) return create();
    if (!dispatchLimit(kind)) return;
    // Only gate discovery. Existing flags, replacement waves and cargo
    // returns never consult this window.
    const sample = Memory.resourceCpuWindow;
    const margin = RESOURCE_CPU_MARGIN[kind] ?? 1;
    if (sample && sample.tick <= Game.time && Game.time - sample.tick <= 30 &&
        (sample.net > sample.limit - margin ||
            Game.time - (Memory.lastResourceAdmission ?? -Infinity) < 150)) return;
    const gameAny = Game as any;
    const candidates: any = gameAny._resourceCandidates ||= { deposit: new Map(), powerBank: new Map() };
    const distance = data.pathTime || 50 * Game.map.getRoomLinearDistance(home, data.roomName);
    if (data.disappearTime - Game.time <= distance + 200 || data.competitorUntil > Game.time) return;
    const value = Math.max(1, global.StrategyMarketPrice?._depoMaxProfit?.[data.depositType] || 1);
    const score = kind === "powerBank" ? data.power / (150 + distance + (data.observedHits ?? 2000000) / 1800)
        : value / ((10 + (data.lastCooldown || 0)) * (100 + distance));
    candidates[kind].set(name, { name, id: data.id, score, create });
}

/** 清空候选池，按分数为每类资源任务补足当前名额。 */
function admitSightings(): void {
    const gameAny = Game as any;
    const candidates = gameAny._resourceCandidates;
    if (!candidates) return;
    delete gameAny._resourceCandidates;
    for (const kind of ["powerBank", "deposit"]) {
        if (!candidates[kind].size) continue;
        const names = new Set<string>();
        const ids = new Set<string>();
        const count = (name: string, m: any): void => {
            names.add(name);
            if (m?.id) ids.add(m.id);
        };
        for (const flag of managerFlags.getFlagsByPrefix(kind)) count(flag.name, flag.memory);
        if (kind === "powerBank") {
            for (const [name, m] of Object.entries(Memory.pendingPowerBanks || {}) as [string, any][])
                if (Game.time - m?.createdAt <= 10) count(name, m);
        } else {
            for (const [name, m] of Object.entries(Memory.flags || {}))
                if (name.startsWith("deposit_") && Game.time - m?.depositCreatedAt <= 10 && !Game.flags[name])
                    count(name, m);
        }
        const limit = dispatchLimit(kind);
        const ranked: any[] = [...candidates[kind].values()].sort((a: any, b: any) =>
            b.score - a.score || a.name.localeCompare(b.name));
        for (const item of ranked) {
            if (names.size >= limit) break;
            if (names.has(item.name) || ids.has(item.id)) continue;
            if (item.create()) {
                count(item.name, item);
                if (Game.shard?.name === "shard3" && Memory.resourceCpuWindow &&
                    Game.time - Memory.resourceCpuWindow.tick <= 30) {
                    Memory.lastResourceAdmission = Game.time;
                    return;
                }
            }
        }
    }
}
global.ResourceDispatch = { limit: dispatchLimit, offer, admitSightings };

export { managerFlags };
