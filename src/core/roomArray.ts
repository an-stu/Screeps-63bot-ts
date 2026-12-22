/**
 * 50x50 房间数组容器（原 modules/class_RoomArray.js，global.RoomArray）。
 *
 * 用一维数组按 y*50+x 存储整房的逐格数据（地形、通行度、资源等），
 * 比对象/Map 更省内存和 CPU。旧实现通过 `__proto__` 注入方法，
 * 这里改成普通类方法，语义等价、可读性更好。
 */
export class RoomArray<T = any> {
    /** 2500 格的扁平数组；init() 前为 undefined。 */
    public arr?: T[];

    /** 写入新值并返回旧值（常用于“取出并清空”）。 */
    public exec(x: number, y: number, val: T): T {
        const tmp = this.arr![x * 50 + y];
        this.set(x, y, val);
        return tmp;
    }

    /** 读取一格。 */
    public get(x: number, y: number): T {
        return this.arr![x * 50 + y];
    }

    /** 写入一格。 */
    public set(x: number, y: number, value: T): void {
        this.arr![x * 50 + y] = value;
    }

    /** 初始化为 0 并返回自身（便于链式调用）。重复调用会清空数据。 */
    public init(): this {
        if (!this.arr) this.arr = new Array(50 * 50);
        for (let i = 0; i < 2500; i++) {
            this.arr[i] = 0 as any;
        }
        return this;
    }

    /** 遍历整房（逐行 y，再逐列 x）。 */
    public forEach(func: (x: number, y: number, value: T) => void): void {
        for (let y = 0; y < 50; y++) {
            for (let x = 0; x < 50; x++) {
                func(x, y, this.get(x, y));
            }
        }
    }

    /** 遍历四邻（不含自身），越界跳过。 */
    public for4Direction(func: (x: number, y: number, value: T) => void, x: number, y: number): void {
        for (const e of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const xt = x + e[0];
            const yt = y + e[1];
            if (xt >= 0 && yt >= 0 && xt <= 49 && yt <= 49) func(xt, yt, this.get(xt, yt));
        }
    }

    /** 遍历以 (x,y) 为中心、半径 range 的方形区域（不含中心）。 */
    public forNear(func: (x: number, y: number, value: T) => void, x: number, y: number, range = 1): void {
        for (let i = -range; i <= range; i++) {
            for (let j = -range; j <= range; j++) {
                const xt = x + i;
                const yt = y + j;
                if ((i || j) && xt >= 0 && yt >= 0 && xt <= 49 && yt <= 49) func(xt, yt, this.get(xt, yt));
            }
        }
    }

    /** 遍历房间边界一圈（左右两列 + 上下两行）。 */
    public forBorder(func: (x: number, y: number, value: T) => void): void {
        for (let y = 0; y < 50; y++) {
            func(0, y, this.get(0, y));
            func(49, y, this.get(49, y));
        }
        for (let x = 1; x < 49; x++) {
            func(x, 0, this.get(x, 0));
            func(x, 49, this.get(x, 49));
        }
    }

    /**
     * 用房间地形初始化通行度：墙=0（不可走）、平地=1、沼泽=2。
     * （Room.Terrain.get：0 平地、1 墙、2 沼泽。）
     */
    public initRoomTerrainWalkAble(roomName: string): void {
        const terrain = new Room.Terrain(roomName);
        this.forEach((x, y) => this.set(x, y, (terrain.get(x, y) === 1 ? 0 : terrain.get(x, y) === 0 ? 1 : 2) as any));
    }
}

global.RoomArray = RoomArray;
