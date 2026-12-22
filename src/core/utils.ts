/**
 * 通用工具集合（原 modules/utils.js，运行时通过 global.Utils 暴露）。
 *
 * 这里的函数被各模块广泛使用：位置编码、container 工作位计算、
 * 体型能量估算等。保持与旧实现逐行等价。
 */
import "./arrayExtensions";
import { XY } from "../types/common";

/** 生成随机 id 用的进制基数（36^10）。 */
const BASE36 = Math.pow(36, 10);

/** 坐标 -> 字符：0..24 映射 a..y，25..49 映射 A..Y。 */
const posCodeNumberMap: { [code: number]: string } = {};
/** 字符 -> 坐标，encodePosArray 的逆映射。 */
const posCodeCharMap: { [code: string]: number } = {};

(function buildPosCodeMaps() {
    const lowerA = "a".charCodeAt(0);
    const upperA = "A".charCodeAt(0);
    for (let i = 0; i < 25; i++) {
        const lower = String.fromCharCode(lowerA + i);
        const upper = String.fromCharCode(upperA + i);
        const upperCode = 25 + i;
        posCodeNumberMap[i] = lower;
        posCodeCharMap[lower] = i;
        posCodeNumberMap[upperCode] = upper;
        posCodeCharMap[upper] = upperCode;
    }
}());

const UtilsApi = {
    /** 随机取数组中的一个元素（空数组返回 undefined）。 */
    randomGet(array: any[]): any {
        return array[Math.floor(array.length * Math.random())];
    },

    /** 计算 body 所需能量（未知部件按 0 计，与原实现一致）。 */
    getBodyEnergyNeed(body: BodyPartConstant[]): number {
        let need = 0;
        body.forEach(e => {
            if (BODYPART_COST[e]) need += BODYPART_COST[e];
        });
        return need;
    },

    /** 把坐标数组压成字符串（每个坐标 2 个字符），用于 Memory 省空间。 */
    encodePosArray(posArray: XY[]): string {
        return posArray.map(e => posCodeNumberMap[e.x] + posCodeNumberMap[e.y]).reduce((a, b) => a + b, "");
    },

    /** encodePosArray 的逆运算。 */
    decodePosArray(encoded: string): XY[] {
        const out: XY[] = [];
        for (let i = 0; i < encoded.length; i += 2) {
            out.push({ x: posCodeCharMap[encoded[i]], y: posCodeCharMap[encoded[i + 1]] });
        }
        return out;
    },

    /**
     * 只有与能量源相邻（周围一格，切比雪夫距离 1）的 container 才是 keeper 工作位，
     * 不是蓝图里所有 container。返回 tile 编号集合（y*50+x）。
     */
    sourceContainerTiles(containers: any[], sources: any[]): Set<number> {
        const tiles = new Set<number>();
        const sourcePositions = (sources || []).filter(Boolean).map(source => source.pos || source);
        for (const item of containers || []) {
            if (!item) continue;
            const pos = item.pos || item;
            const x = Array.isArray(pos) ? pos[0] : pos.x;
            const y = Array.isArray(pos) ? pos[1] : pos.y;
            if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < 50 && y >= 0 && y < 50
                && sourcePositions.some(source => Math.max(Math.abs(source.x - x), Math.abs(source.y - y)) === 1)) {
                tiles.add(y * 50 + x);
            }
        }
        return tiles;
    },

    /** 解码蓝图里的布局坐标：兼容编码字符串与 [x,y] 数组两种历史格式。 */
    decodeLayoutPositions(value: any): XY[] {
        if (typeof value === "string") return UtilsApi.decodePosArray(value);
        return Array.isArray(value) ? value.map(p => (Array.isArray(p) ? { x: p[0], y: p[1] } : p)) : [];
    },

    /** 固定 container 工作位（不含 mineral/lab 这类非采能 container）。 */
    containerWorkTiles(containers: any[], sources: any[], controller: any, upgradeContainer: any): Set<number> {
        const origin = controller?.pos || controller;
        const tiles = UtilsApi.sourceContainerTiles(containers, origin ? [...(sources || []), origin] : sources);
        const up = upgradeContainer?.pos || upgradeContainer;
        if (up && Number.isInteger(up.x) && up.x >= 0 && up.x < 50
            && Number.isInteger(up.y) && up.y >= 0 && up.y < 50) tiles.add(up.y * 50 + up.x);
        return tiles;
    },

    /**
     * 房间内所有 container 的工作位：已建成 + 蓝图规划 + 施工中的。
     * upgrade container 只认“本房自己的 controller”登记的那一个。
     */
    roomContainerWorkTiles(room: any, options?: any): Set<number> {
        const built = options?.containers || room[STRUCTURE_CONTAINER] || [];
        const sites = options?.sites || room.constructionSite || [];
        const planned = options?.planned ?? UtilsApi.decodeLayoutPositions(room.memory?.structMap?.[STRUCTURE_CONTAINER]);
        const candidates = built.concat(planned, sites.filter((s: any) => s.structureType === STRUCTURE_CONTAINER && s.my !== false));
        const ownController = room.controller?.my || room.my ? room.controller : undefined;
        const upgradeId = ownController && room.memory?.stationUpgrade?.container;
        const registered = upgradeId && Game.getObjectById(upgradeId);
        const upgrade = registered?.structureType === STRUCTURE_CONTAINER && (registered as any)?.pos?.roomName === room.name
            ? registered : undefined;
        return UtilsApi.containerWorkTiles(candidates, options?.sources || room.source, ownController, upgrade);
    },

    /**
     * 让寻路对“采能工作位”收一点过路费：keeper 自己仍可进入，
     * 但其它 creep 宁可绕路也不跨过它。
     */
    preferOffSourceContainers(matrix: CostMatrix, sourceTiles: Iterable<number>): void {
        for (const tile of sourceTiles) {
            const x = tile % 50;
            const y = Math.floor(tile / 50);
            const cost = matrix.get(x, y);
            if (cost < 40) matrix.set(x, y, 40);
        }
    },

    /** djb2 变体字符串哈希（用于按房间名做伪随机）。 */
    hashCode(str: string): number {
        let hash = 5381;
        for (let i = 0; i < str.length; i++) {
            const char = str.charCodeAt(i);
            hash = ((hash << 5) + hash) + char; /* hash * 33 + c */
        }
        return hash;
    },

    /** 线性同余随机数（deterministic，旧注释保留：参数为何是这三个数未知）。 */
    rnd(seed: number): number {
        return (seed * 9301 + 49297) % 233280;
    },

    /**
     * Terminal Node 连通性（2026-12-16 游戏更新）：非相邻房的 terminal.send /
     * Game.market.deal 需要一条活跃节点链，断了引擎返回 ERR_NO_PATH。
     * 连通性整 tick 固定，按房间对缓存；没有该 API 的旧引擎/私服视为全连通。
     */
    terminalLinked(roomName1: any, roomName2: any): boolean {
        if (typeof Game === "undefined" || !Game.map
            || typeof (Game.map as any).hasTerminalConnection !== "function") return true;
        if (!roomName1 || !roomName2) return false;
        const gameAny = Game as any;
        if (!gameAny._terminalLinkedCache || gameAny._terminalLinkedCache.tick !== Game.time)
            gameAny._terminalLinkedCache = { tick: Game.time, pairs: {} };
        const pairs = gameAny._terminalLinkedCache.pairs;
        const key = roomName1 < roomName2 ? roomName1 + ">" + roomName2 : roomName2 + ">" + roomName1;
        let linked = pairs[key];
        if (linked === undefined) linked = pairs[key] = (Game.map as any).hasTerminalConnection(roomName1, roomName2);
        return linked;
    },

    /** 取 [start,end) 的随机整数；只传一个参数时视为 [0,start)。 */
    randomInt(start: number, end?: number): number {
        if (end === undefined) {
            end = start;
            start = 0;
        }
        const range = end - start;
        return start + Math.floor(Math.random() * range);
    },
};

/** 生成 10 位大写 base36 随机 id。 */
const randomId = (): string =>
    _.padLeft(Math.ceil(Math.random() * BASE36).toString(36).toLocaleUpperCase(), 10, "0");

/** 控制台快捷输出（旧代码里的两个全局函数）。 */
const clog = (...args: any[]): void => Logger.log("Utils", ...args);
const log = (...args: any[]): void => Logger.log("Utils", JSON.stringify(args));

// 旧代码以无前缀赋值的方式定义这些全局，这里显式挂到 global 上。
// 全局变量的类型声明统一放在 src/types/runtime.d.ts，避免重复声明冲突。
global.Utils = UtilsApi;
global.clog = clog;
global.log = log;
global.randomId = randomId;
