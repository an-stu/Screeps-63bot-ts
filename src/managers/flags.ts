/**
 * 旗帜管理器（原 modules/manager_flags.js，global.ManagerFlags）。
 *
 * 每 tick：处理“旗标下一 tick 才可见”的延迟写入（spawn 队列/powerBank 任务），
 * 清理孤立 Memory.flags，建立按前缀/房间的索引，并把 flag 注入 Room。
 */

const managerFlags = {
    globalFlags: [] as Flag[],

    init(): void {
        managerFlags.globalFlags = [];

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
            const prefix = flag.getPrefix();
            const roomName = flag.pos.roomName;
            const room = Game.rooms[roomName];
            // nextPos is rare; avoid the memory getter on almost every flag.
            if (flag.memory && flag.memory.nextPos) {
                const nextPos = flag.memory.nextPos;
                const rp = new RoomPosition(nextPos.x, nextPos.y, nextPos.roomName);
                if (flag.pos.isEqualTo(rp)) delete flag.memory.nextPos;
                else flag.setPosition(rp);
            }

            if (prefixMap[prefix]) prefixMap[prefix].push(flag);
            else prefixMap[prefix] = [flag];

            const missionRoomName = flag.getRoomName();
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

export { managerFlags };
