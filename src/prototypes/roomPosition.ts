/**
 * RoomPosition 扩展（原 modules/prototype_roomPostiton.js）。
 *
 * 跨房距离/相邻判定、边界弹出（borderNextPos）、可通行判定、
 * 房间坐标换算与方向位移。这些是跨 shard/跨房逻辑的基础。
 */

/** 范围内的坐标（不含自身，越界跳过）。 */
RoomPosition.prototype.nearPos = function (this: RoomPosition, range = 1): RoomPosition[] {
    const arr: RoomPosition[] = [];
    for (let i = -range; i <= range; i++) {
        for (let j = -range; j <= range; j++) {
            if ((i || j) && this.x + i >= 0 && this.y + j >= 0 && this.x + i <= 49 && this.y + j <= 49) {
                arr.push(new RoomPosition(this.x + i, this.y + j, this.roomName));
            }
        }
    }
    return arr;
};

/** 在边界上时，返回下一 tick 弹入相邻房间后的真实坐标。 */
RoomPosition.prototype.borderNextPos = function (this: RoomPosition): RoomPosition {
    if (this.isBorder()) return this.getDirectPos(this.getBorderDirect());
    return this;
};

/** 位于哪条边界（TOP/BOTTOM/LEFT/RIGHT），不在边界返回 -1。 */
RoomPosition.prototype.getBorderDirect = function (this: RoomPosition): number {
    let direct = -1;
    if (this.y === 0) direct = TOP;
    else if (this.y === 49) direct = BOTTOM;
    else if (this.x === 0) direct = LEFT;
    else if (this.x === 49) direct = RIGHT;
    return direct;
};

/** 坐标是否在房间边界上。 */
RoomPosition.prototype.isBorder = function (this: RoomPosition): boolean {
    return !(this.x > 0 && this.y > 0 && this.x < 49 && this.y < 49);
};

/**
 * 是否可通行。
 *
 * 有视野时看建筑（container/road/自己的或公开的 rampart 可通行），
 * 没视野只能看地形。withCreep 为 true 时还要求该格没有 creep。
 * rampartOwnerUserName 用于把某玩家的 rampart 视为可通行。
 */
RoomPosition.prototype.walkable = function (this: RoomPosition, withCreep = false, rampartOwnerUserName: string | null = null): boolean {
    if (Game.rooms[this.roomName]) {
        const structure = this.lookFor(LOOK_STRUCTURES).every((struct: any) => {
            return !(struct.structureType !== STRUCTURE_CONTAINER && struct.structureType !== STRUCTURE_ROAD &&
                (struct.structureType !== STRUCTURE_RAMPART ||
                    (rampartOwnerUserName ? rampartOwnerUserName !== (struct.owner && struct.owner.username) : !struct.my) || struct.isPublic));
        }) && !(this.lookFor(LOOK_TERRAIN).find(o => o === "wall")
            && this.lookFor(LOOK_STRUCTURES).every((struct: any) => struct === STRUCTURE_ROAD));
        if (withCreep) {
            const creepFree = this.lookFor(LOOK_CREEPS).length === 0;
            return structure && creepFree;
        }
        return structure;
    }
    return new Room.Terrain(this.roomName).get(this.x, this.y) !== 1; // 1 是 wall
};

/** 地形上是否是墙。 */
RoomPosition.prototype.isTerrainWall = function (this: RoomPosition): boolean {
    return new Room.Terrain(this.roomName).get(this.x, this.y) === 1; // 1 是 wall
};

/** 周围 8 格中可通行的数量。 */
RoomPosition.prototype.walkableAroundCnt = function (this: RoomPosition, withCreep = false): number {
    return this.nearPos(1).reduce((all, pos) => all + (pos.walkable(withCreep) ? 1 : 0), 0);
};

const CHAR_0 = "0".charCodeAt(0);
/** 东西南北的坐标方向（用于把房间名换算成大地图坐标）。 */
const MAP_DIRECT: { [dir: string]: number } = { E: 1, N: -1, W: -1, S: 1 };
const MAP_OFFSET: { [dir: string]: number } = { E: 0, N: -1, W: -1, S: 0 };

/** 把房间名（如 W5N8）换算成大地图房间坐标。 */
function getRoomCoordinate(roomName: string): { x: number; y: number } {
    const tmp = { x: 0, y: 0 };
    let sh = 0;
    let pow = 1;
    for (let i = roomName.length - 1; i >= 0; i--) {
        const cc = roomName.charCodeAt(i) - CHAR_0;
        if (cc >= 0 && cc <= 9) {
            if (sh === 0) tmp.y += cc * pow;
            else tmp.x += cc * pow;
            pow *= 10;
        } else {
            const c = roomName[i];
            if (sh === 0) {
                tmp.y *= MAP_DIRECT[c];
                tmp.y += MAP_OFFSET[c];
            } else {
                tmp.x *= MAP_DIRECT[c];
                tmp.x += MAP_OFFSET[c];
            }
            pow = 1;
            sh += 1;
        }
    }
    return tmp;
}

/** 本坐标所在房间的大地图坐标。 */
RoomPosition.prototype.getRoomCoordinate = function (this: RoomPosition): { x: number; y: number } {
    return getRoomCoordinate(this.roomName);
};

/** 跨房间的 isNearTo。 */
RoomPosition.prototype.isCrossRoomNearTo = function (this: RoomPosition, other: any): boolean {
    if (other.pos) other = other.pos;
    if (this.roomName === other.roomName) return this.isNearTo(other);
    return this.crossRoomGetRangeTo(other) <= 1;
};

/** 跨房间的 getRangeTo（切比雪夫距离）。 */
RoomPosition.prototype.crossRoomGetRangeTo = function (this: RoomPosition, other: any): number {
    if (other.pos) other = other.pos;
    if (this.roomName === other.roomName) return this.getRangeTo(other);
    const det = this.crossRoomSubPos(other);
    return Math.max(Math.abs(det.x), Math.abs(det.y));
};

/**
 * 跨房相对坐标：把两点投影到同一张连续坐标上。
 * 跨房间时边界视为相邻（49→0 / 0→49 的换算由 change 完成）。
 */
RoomPosition.prototype.crossRoomSubPos = function (this: RoomPosition, other: any): { x: number; y: number } {
    if (other.pos) other = other.pos;
    const sameRoom = this.roomName === other.roomName;
    const change = (e: number): number => sameRoom ? e : (e === 49 ? 50 : (e === 0 ? -1 : e));
    const a = other.getRoomCoordinate();
    const b = this.getRoomCoordinate();
    const x = b.x - a.x;
    const y = b.y - a.y;
    return {
        x: change(this.y) + y * 50 - change(other.y),
        y: change(this.x) + x * 50 - change(other.x),
    };
};

/** 八个方向对应的坐标增量。 */
const DIRECTION_MAP: { [direction: number]: [number, number] } = {
    [TOP]: [0, -1],
    [TOP_RIGHT]: [1, -1],
    [RIGHT]: [1, 0],
    [BOTTOM_RIGHT]: [1, 1],
    [BOTTOM]: [0, 1],
    [BOTTOM_LEFT]: [-1, 1],
    [LEFT]: [-1, 0],
    [TOP_LEFT]: [-1, -1],
};

/** 大地图房间坐标 -> 房间名。 */
function getRoomNameByXY(x: number, y: number): string {
    return `${x >= 0 ? "E" : "W"}${x >= 0 ? x : -1 - x}${y >= 0 ? "S" : "N"}${y >= 0 ? y : -1 - y}`;
}

/** 朝某方向移动一格；越界时自动换到相邻房间（1000 次约 0.8 CPU）。 */
RoomPosition.prototype.getDirectPos = function (this: RoomPosition, direction: number): RoomPosition {
    const x = this.x + DIRECTION_MAP[direction][0];
    const y = this.y + DIRECTION_MAP[direction][1];
    let offsetX = 0;
    let offsetY = 0;
    if (x < 0) offsetX -= 1;
    else if (x > 49) offsetX += 1;
    if (y < 0) offsetY -= 1;
    else if (y > 49) offsetY += 1;
    if (offsetX === 0 && offsetY === 0) return new RoomPosition(x, y, this.roomName);
    const co = getRoomCoordinate(this.roomName);
    return new RoomPosition((x + 50) % 50, (y + 50) % 50, getRoomNameByXY(co.x + offsetX, co.y + offsetY));
};

// 覆盖 createFlag：官方语义是返回旗名或错误码，原实现丢弃返回值，
// 新调用方按官方语义消费返回值才不会踩坑（随机色保留原有行为）。
(RoomPosition.prototype as any).$createFlag = RoomPosition.prototype.createFlag;
(RoomPosition.prototype as any).createFlag = function (this: RoomPosition, name?: string, color1?: string, color2?: string): any {
    return ({ name: this.roomName, createFlag: (Room.prototype as any).createFlag } as any).createFlag(
        this.x, this.y, name, color1 ? color1 : Utils.randomInt(1, 11), color2 ? color2 : Utils.randomInt(1, 11));
};

/** 该格上的 rampart（无视野返回 undefined）。 */
RoomPosition.prototype.coverRampart = function (this: RoomPosition): StructureRampart | undefined {
    if (!Game.rooms[this.roomName]) return undefined;
    return this.lookFor(LOOK_STRUCTURES).find((e: any) => e.structureType === STRUCTURE_RAMPART) as any;
};

/**
 * 坐标哈希（跨房唯一）。
 *
 * 旧写法 `(x<<18)+(x<<12)+(x<<6)+y` 里房号 y 从未参与、x 用了两次，
 * 同一列房间 + 相同房内坐标会得到同一个哈希，被 war_teamCore / strategy_GCLRoom
 * 当作 Set 键时会误判为同一点。这里修正为 x/y 都参与。
 */
RoomPosition.prototype.hashCode = function (this: RoomPosition): number {
    const roomCoordinate = this.getRoomCoordinate();
    return (roomCoordinate.x << 18) + (roomCoordinate.y << 12) + (this.x << 6) + this.y;
};
