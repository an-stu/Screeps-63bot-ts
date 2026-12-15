/**
 * 可视化工具（原 modules/helper_visual.js，global.HelperVisual）。
 *
 * 封装 RoomVisual / MapVisual 的常用画法：结构蓝图、塔伤害热区、文字、
 * 连线、路径。所有入口都受 CPU 功能开关 `visual` 控制，关闭时直接返回。
 */
import { RoomArray } from "../core/roomArray";

/** 结构类型 -> 地图字符（部分键沿用旧版本的房间记忆键名）。 */
global.structuresShape = {
    spawn: "◎",
    extension: "ⓔ",
    link: "◈",
    road: "•",
    constructedWall: "▓",
    rampart: "⊙",
    storage: "▤",
    tower: "🔫",
    observer: "👀",
    powerSpawn: "❂",
    extractor: "☸",
    terminal: "✡",
    lab: "☢",
    container: "□",
    nuker: "▲",
    factory: "☭",
};

/** 结构类型 -> 颜色。 */
global.structuresColor = {
    spawn: "cyan",
    extension: "#0bb118",
    link: "yellow",
    road: "#fa6f6f",
    constructedWall: "#003fff",
    rampart: "#003fff",
    storage: "yellow",
    tower: "cyan",
    observer: "yellow",
    powerSpawn: "cyan",
    extractor: "cyan",
    terminal: "yellow",
    lab: "#d500ff",
    container: "yellow",
    nuker: "cyan",
    factory: "yellow",
};

/** 需要显示塔伤害的旗帜名（旧代码里的约定）。 */
const TOWER_DAMAGE_FLAG = "showRoomTowerDamage";

const HelperVisualApi = {
    /** seed 的随机颜色（复用 Utils.rnd，避免重复实现线性同余）。 */
    randomColor(seed: number | string): string {
        let seedValue = parseInt(String(seed), 10);
        const str = "12334567890ABCDEF";
        let out = "#";
        for (let i = 0; i < 6; i++) {
            seedValue = Utils.rnd(seedValue + Game.time % 100);
            out += str[parseInt(String(seedValue), 10) % str.length];
        }
        return out;
    },

    /** 按 tick 缓存的 RoomVisual。 */
    roomMap: {} as { [roomName: string]: RoomVisual },
    roomMapTick: -1,

    /**
     * 取房间的 RoomVisual。
     *
     * RoomVisual 只在创建当 tick 有效，跨 tick 复用旧实例画什么都不渲染，
     * 所以按 tick 缓存：同 tick 内复用（省 CPU），跨 tick 重建。
     */
    getRoomVisual(roomNameOrObj: string | Room): RoomVisual {
        const roomName: string = (roomNameOrObj as Room).name || (roomNameOrObj as string);
        if (HelperVisualApi.roomMapTick !== Game.time) {
            HelperVisualApi.roomMapTick = Game.time;
            HelperVisualApi.roomMap = {};
        }
        if (!HelperVisualApi.roomMap[roomName]) {
            HelperVisualApi.roomMap[roomName] = new RoomVisual(roomName);
        }
        return HelperVisualApi.roomMap[roomName];
    },

    /** 按 Memory 蓝图画出整房结构（大约消耗 1 CPU，慎用）。 */
    showRoomStructures(roomName: string, structMap?: any): void {
        if (!isCpuFeatureEnabled("visual")) return;
        const roomStructs = new RoomArray<string>();
        roomStructs.init();
        const visual = new RoomVisual(roomName);
        if (!structMap) structMap = Memory.rooms[roomName].structMap;
        if (structMap.road) {
            Utils.decodePosArray(structMap.road).forEach((e: { x: number; y: number }) => roomStructs.set(e.x, e.y, "road"));
        }
        _.keys(CONTROLLER_STRUCTURES).forEach((struct: string) => {
            // 低等级蓝图只保存实际存在的结构类型键，link/lab/nuker 等键可能缺失。
            if (!structMap[struct]) return;
            if (struct === "road") {
                Utils.decodePosArray(structMap[struct]).forEach((e: { x: number; y: number }) => {
                    roomStructs.forNear((x, y, val) => {
                        if (val === "road" && ((e.x >= x && e.y >= y) || (e.x > x && e.y < y))) {
                            visual.line(x, y, e.x, e.y, { color: (global as any).structuresColor[struct] });
                        }
                    }, e.x, e.y);
                    visual.text((global as any).structuresShape[struct], e.x, e.y + 0.25,
                        { color: (global as any).structuresColor[struct], opacity: 0.75, font: 1 });
                });
            } else {
                Utils.decodePosArray(structMap[struct]).forEach((e: { x: number; y: number }) => {
                    visual.text((global as any).structuresShape[struct], e.x, e.y + 0.25,
                        { color: (global as any).structuresColor[struct], opacity: 0.75, font: 1 });
                });
            }
        });
    },

    /** 每 tick 入口（目前只画塔伤害热区）。 */
    exec(): void {
        HelperVisualApi.showRoomTowerDamage();
    },

    /** 旗帜 showRoomTowerDamage 处显示各格塔伤害估算。 */
    showRoomTowerDamage(): void {
        if (!isCpuFeatureEnabled("visual")) return;
        const flag = Game.flags[TOWER_DAMAGE_FLAG];
        if (!flag) return;
        if (!global.WarCache) return;
        const visual = HelperVisualApi.getRoomVisual(flag.pos.roomName);
        const t = Game.cpu.getUsed();
        const font = 0.25;
        WarCache.getTowerDamageRoomArray(flag.pos.roomName).forEach((x: number, y: number, val: number) => {
            if (val >= 3000) visual.text(String(val), x, y + 0.35, { color: "cyan", opacity: 0.25, font });
            else if (val >= 2400) visual.text(String(val), x, y + 0.35, { color: "pink", opacity: 0.25, font });
            else if (val >= 1800) visual.text(String(val), x, y + 0.35, { color: "red", opacity: 0.25, font });
            else if (val >= 1200) visual.text(String(val), x, y + 0.35, { color: "BlueViolet", opacity: 0.25, font });
        });
        Logger.log("Visual", "showRoomTowerDamage : cpuUsed  " + (Game.cpu.getUsed() - t));
    },

    /**
     * 在房间/坐标上写文字。
     * 第一个参数可以是房间名、房间对象或带坐标的对象。
     */
    showText(roomNameOrObj: any, text: any, objOrPos: any, color = "red", font = 1): void {
        if (!isCpuFeatureEnabled("visual")) return;
        if (roomNameOrObj.pos || roomNameOrObj.x !== undefined) {
            if (roomNameOrObj.x === undefined) objOrPos = roomNameOrObj.pos;
            else objOrPos = roomNameOrObj;
            roomNameOrObj = objOrPos.roomName;
        }
        const visual = HelperVisualApi.getRoomVisual(roomNameOrObj);
        const pos = objOrPos.pos || objOrPos;
        visual.text(text, pos.x, pos.y + 0.35, { color, opacity: 0.75, font });
    },

    /** 画一条线（可整体偏移 offset）。 */
    showLine(posA: any, posB: any, color = "red", offset?: { x: number; y: number }): void {
        if (!isCpuFeatureEnabled("visual")) return;
        const visual = HelperVisualApi.getRoomVisual(posA.pos ? posA.pos.roomName : posA.roomName);
        posA = posA.pos || posA;
        posB = posB.pos || posB;
        if (offset) visual.line(posA.x + offset.x, posA.y + offset.y, posB.x + offset.x, posB.y + offset.y, { color });
        else visual.line(posA, posB, { color });
    },

    /** 在地图（MapVisual）上写文字。 */
    mapShowText(roomNameOrObj: any, text: any, objOrPos: any, color = "red", font = 1): void {
        if (!isCpuFeatureEnabled("visual")) return;
        if (roomNameOrObj.pos) {
            objOrPos = roomNameOrObj.pos;
            roomNameOrObj = objOrPos.roomName;
        }
        const pos = objOrPos.pos || objOrPos;
        Game.map.visual.text(text, pos, { color, opacity: 0.75, font } as any);
    },

    /** 按房间分组画路径折线。 */
    showPath(posArray: RoomPosition[], color = "red"): void {
        if (!isCpuFeatureEnabled("visual")) return;
        const roomNameMap: { [roomName: string]: RoomPosition[] } = {};
        posArray.forEach(e => {
            if (!roomNameMap[e.roomName]) roomNameMap[e.roomName] = [];
            roomNameMap[e.roomName].push(e);
        });
        _.keys(roomNameMap).forEach((k: string) => {
            HelperVisualApi.getRoomVisual(k).poly(roomNameMap[k], { stroke: color });
        });
    },
};

global.HelperVisual = HelperVisualApi;

export { HelperVisualApi };
