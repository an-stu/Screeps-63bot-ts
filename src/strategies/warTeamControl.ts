/**
 * 战争小队移动模式控制（原 modules/war_teamControl.js，global.WarTeamControl）。
 *
 * 依据旗标记忆决定小队走位模式：
 *  · line：直线队列（房距 > 2 或已在自家 permit 区时启用）
 *  · move：直奔旗标；attack：搜敌歼灭；rash：激进不逃；flee：风筝保持距离
 * 旗标 `memory.forceStructs` 为 true 时专注拆建筑，false 时也打爬（工兵除外）。
 */

const pro = {
    /**
     * 房距 > 2，或房距 ≤ 2 且队首在自家 permit 区时，切到 line 队列模式。
     * 返回被写入的 mode 字符串（表示已切换），否则返回 undefined（留给 exec 决定 attack 等模式）。
     */
    checkMoveMode(flag: any): string | undefined {
        const creeps = flag._creeps;
        const currRoom = flag._creeps.head().room;
        const getDistinct = function (roomName1: string, roomName2: string): number {
            const avoidRooms = BetterMove.getAvoidRoomsMap();
            const ops = {
                routeCallback(roomName: string): number {
                    if (avoidRooms[roomName]) return Infinity; // 回避这个房间
                    return 1;
                },
            };
            let dist = Game.map.getRoomLinearDistance(roomName1, roomName2);
            if (dist < 2) dist = (Game.map.findRoute(roomName1, roomName2, ops) as any).length;
            return dist;
        };
        const dist = getDistinct(creeps.head().room.name, flag.pos.roomName);
        if (dist <= 2) {
            if (currRoom.my) {
                const permitArea = WarCache.getPermitArea(currRoom.name, true);
                if (permitArea.get(creeps[0].pos.x, creeps[0].pos.y)) return (flag.memory.mode = "line");
            }
        } else {
            return (flag.memory.mode = "line");
        }
        return undefined;
    },

    exec(flag: any): void {
        const creeps = flag._creeps;
        if (!creeps || !creeps.length) return;
        if (flag.memory.keepMode) return;
        if (pro.checkMoveMode(flag)) return;
        if (!flag.memory.forceStructs) {
            flag.memory.mode = "attack";
        }
    },
};

global.WarTeamControl = pro;

export { pro as warTeamControl };
