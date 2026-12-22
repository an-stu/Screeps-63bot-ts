#!/usr/bin/env node
/**
 * smoke.cjs 与 audit-api.cjs 共享的最小 Screeps 沙箱与运行时加载器。
 *
 * 游戏运行时用 CommonJS 函数壳包裹每个模块执行，这里保持一致，避免顶层函数声明
 * 泄漏到 global 上造成「伪 global」；lodash 在宿主 realm 里创建数组，统一把返回的
 * 数组重新挂到沙箱 Array.prototype 上，模拟游戏内扩展方法可用。
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");

const root = path.resolve(__dirname, "..");
const defaultJsRoot = path.resolve(root, "..", "Screeps-63bot");
const hostRequire = createRequire(path.join(root, "package.json"));

const PROTOTYPE_OWNERS = [
    "Creep", "PowerCreep", "Room", "RoomPosition", "Flag", "Store",
    "Structure", "StructureSpawn", "StructureTower", "StructureLab", "StructureTerminal",
    "Source", "Mineral", "Deposit", "Ruin", "Tombstone", "Nuke",
];

function runCommonJs(context, code, filename, requireFn) {
    const wrapped = `(function(require, module, exports, __filename, __dirname) {\n${code}\n})`;
    const fn = vm.runInContext(wrapped, context, { filename });
    const moduleObj = { exports: {} };
    fn(requireFn, moduleObj, moduleObj.exports, filename, path.dirname(filename));
    return moduleObj;
}

const DATA_TABLE_KEYS = new Set([
    "BOOSTS", "COMMODITIES", "REACTIONS", "REACTION_TIME", "BODYPART_COST",
    "CONTROLLER_STRUCTURES", "POWER_INFO", "RESOURCES_ALL", "CONSTRUCTION_COST",
    "OBSTACLE_OBJECT_TYPES", "BODYPARTS_ALL",
]);

function createSandbox({ otherShard = false, extraConstants = null } = {}) {
    const cpuState = { used: 1 };
    let bindArrayContext = null;
    const Game = {
        time: 1,
        cpu: { limit: otherShard ? 250 : 20, tickLimit: otherShard ? 250 : 20, bucket: 10000,
            getUsed: () => cpuState.used, unlock: () => 0, unlocked: false, unlockedTime: undefined },
        shard: { name: otherShard ? "shard2" : "shard3", ptr: false },
        rooms: {},
        creeps: {},
        powerCreeps: {},
        flags: {},
        spawns: {},
        structures: {},
        constructionSites: {},
        gcl: { level: 0, progress: 0, progressTotal: 1 },
        gpl: { level: 0, progress: 0, progressTotal: 1 },
        resources: {},
        market: { getHistory: () => [], orders: {}, myOrders: () => [], credits: 0, calcTransactionAmount: () => 0, deal: () => 0 },
        map: { visual: { text: () => {}, line: () => {}, circle: () => {} } },
        getObjectById: () => null,
    };
    const Memory = { cpuFeatures: { chat: false } };

    const sandbox = {
        Game,
        Memory,
        console: { log: () => {}, logUnsafe: undefined },
        _: (() => {
            const lodash = hostRequire("lodash");
            let smokeContext = null;
            const rehome = (v) => {
                if (Array.isArray(v) && smokeContext) {
                    Object.setPrototypeOf(v, vm.runInContext("Array.prototype", smokeContext));
                }
                return v;
            };
            bindArrayContext = (ctx) => { smokeContext = ctx; };
            return new Proxy(lodash, {
                get(target, key) {
                    const value = target[key];
                    if (typeof value !== "function") return value;
                    return (...args) => rehome(value.apply(target, args));
                },
            });
        })(),
        require: (name) => {
            if (name === "algo_wasm_priorityqueue") {
                return fs.readFileSync(path.join(root, "assets", "algo_wasm_priorityqueue.wasm"));
            }
            throw new Error(`沙箱不应 require ${name}`);
        },
        PathFinder: {
            CostMatrix: class CostMatrix {
                constructor() { this.cells = {}; }
                get() { return 0; }
                set() { }
                clone() { return this; }
            },
            search: () => ({ incomplete: false, path: [] }),
        },
        Room: class Room {},
        Creep: class Creep {},
        PowerCreep: class PowerCreep {},
        Flag: class Flag {},
        Store: class Store { getFreeCapacity() { return 0; } },
        StructureTower: class StructureTower {},
        StructureTerminal: class StructureTerminal {
            send() { return 0; }
        },
        RoomPosition: class RoomPosition {
            constructor(x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; }
        },
        RoomVisual: class RoomVisual {
            constructor(name) { this.name = name; this.calls = 0; }
            text() { this.calls++; }
            line() { this.calls++; }
            poly() { this.calls++; }
        },
        RawMemory: {
            segments: {},
            setActiveSegments: () => {},
            getActiveSegments: () => [],
        },
        module: { exports: {} },
        exports: undefined,
        setTimeout,
        BODYPART_COST: { move: 50, work: 100, carry: 50, attack: 80, ranged_attack: 150, heal: 250, claim: 600, tough: 10 },
        STRUCTURE_CONTAINER: "container",
        ERR_TIRED: -6,
        WORK: "work", CARRY: "carry", MOVE: "move", ATTACK: "attack",
        RANGED_ATTACK: "ranged_attack", HEAL: "heal", TOUGH: "tough", CLAIM: "claim",
        DISMANTLE_POWER: 50, ATTACK_POWER: 30, RANGED_ATTACK_POWER: 10,
        HEAL_POWER: 12, RANGED_HEAL_POWER: 4, BUILD_POWER: 5,
        UPGRADE_CONTROLLER_POWER: 1, REPAIR_POWER: 100,
        BOOSTS: {
            attack: { UH: { attack: 2 }, UH2O: { attack: 3 }, XUH2O: { attack: 4 } },
            heal: { LO: { heal: 2 }, LHO2: { heal: 3 }, XLHO2: { heal: 4 } },
            move: { ZO: { fatigue: 2 }, ZHO2: { fatigue: 3 }, XZHO2: { fatigue: 4 } },
            tough: { GO: { damage: 2 }, GHO2: { damage: 3 }, XGHO2: { damage: 4 } },
            work: { UO: { harvest: 3 }, UHO2: { harvest: 5 }, XUHO2: { harvest: 7 },
                LH: { build: 3 }, LH2O: { build: 4 }, XLH2O: { build: 5 },
                ZH: { dismantle: 2 }, ZH2O: { dismantle: 3 }, XZH2O: { dismantle: 4 },
                GH: { upgradeController: 2 }, GH2O: { upgradeController: 3 }, XGH2O: { upgradeController: 4 } },
            carry: { KH: { capacity: 2 }, KH2O: { capacity: 3 }, XKH2O: { capacity: 4 } },
            ranged_attack: { KO: { rangedAttack: 2 }, KHO2: { rangedAttack: 3 }, XKHO2: { rangedAttack: 4 } },
        },
        OBSTACLE_OBJECT_TYPES: [], COMMODITIES: {},
        REACTIONS: {},
        REACTION_TIME: {},
        POWER_INFO: { 4: { ops: 100 }, 1: { ops: 0 }, 2: { ops: 100 }, 3: { ops: 10 } },
        PWR_GENERATE_OPS: 1,
        PWR_OPERATE_SPAWN: 2,
        PWR_OPERATE_TOWER: 3,
        PWR_OPERATE_STORAGE: 4,
        PWR_OPERATE_LAB: 5,
        PWR_OPERATE_EXTENSION: 6,
        PWR_OPERATE_FACTORY: 7,
        PWR_OPERATE_POWER: 8,
        PWR_REGEN_SOURCE: 9,
        PWR_REGEN_MINERAL: 10,

        TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4,
        BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
        CONTROLLER_STRUCTURES: { 7: { extension: 28 }, 8: { extension: 28 } },
        RESOURCES_ALL: ["energy", "power", "ops", "U", "L", "K", "Z", "X", "O", "H", "G"],
        OK: 0,
        FIND_HOSTILE_CREEPS: 2,
        STRUCTURE_SPAWN: "spawn",
        STRUCTURE_EXTENSION: "extension",
        STRUCTURE_ROAD: "road",
        STRUCTURE_WALL: "constructedWall",
        STRUCTURE_RAMPART: "rampart",
        STRUCTURE_KEEPER_LAIR: "keeperLair",
        STRUCTURE_PORTAL: "portal",
        STRUCTURE_LINK: "link",
        STRUCTURE_TOWER: "tower",
        STRUCTURE_LAB: "lab",
        STRUCTURE_CONTAINER: "container",
        STRUCTURE_POWER_BANK: "powerBank",
        STRUCTURE_OBSERVER: "observer",
        STRUCTURE_POWER_SPAWN: "powerSpawn",
        STRUCTURE_EXTRACTOR: "extractor",
        STRUCTURE_NUKER: "nuker",
        STRUCTURE_FACTORY: "factory",
        STRUCTURE_INVADER_CORE: "invaderCore",
        STRUCTURE_TERMINAL: "terminal",
        STRUCTURE_STORAGE: "storage",
        LOOK_MINERALS: "mineral",
        LOOK_SOURCES: "source",
        LOOK_DEPOSITS: "deposit",
        LOOK_CONSTRUCTION_SITES: "constructionSite",
        FIND_STRUCTURES: 5,
        FIND_MINERALS: 6,
        FIND_CREEPS: 1,
        RESOURCE_ENERGY: "energy",
        RESOURCE_HYDROGEN: "H",
        RESOURCE_OXYGEN: "O",
        RESOURCE_UTRIUM: "U",
        RESOURCE_LEMERGIUM: "L",
        RESOURCE_KEANIUM: "K",
        RESOURCE_ZYNTHIUM: "Z",
        RESOURCE_CATALYST: "X",
        RESOURCE_GHODIUM: "G",
        RESOURCE_CPU_UNLOCK: "cpu_unlock",
        RESOURCE_COLORS: "color",
        RESOURCE_POWER: "power",
        RESOURCE_OPS: "ops",
        RESOURCE_BATTERY: "battery",
        RESOURCE_UTRIUM_BAR: "utrium_bar",
        RESOURCE_LEMERGIUM_BAR: "lemergium_bar",
        RESOURCE_KEANIUM_BAR: "keanium_bar",
        RESOURCE_ZYNTHIUM_BAR: "zynthium_bar",
        RESOURCE_PURIFIER: "purifier",
        RESOURCE_OXIDANT: "oxidant",
        RESOURCE_REDUCTANT: "reductant",
        RESOURCE_GHODIUM_MELT: "ghodium_melt",
        RESOURCE_COMPOSITE: "composite",
        RESOURCE_CRYSTAL: "crystal",
        RESOURCE_LIQUID: "liquid",
        RESOURCE_DEVICE: "device",
        RESOURCE_CIRCUIT: "circuit",
        RESOURCE_MICROCHIP: "microchip",
        RESOURCE_TRANSISTOR: "transistor",
        RESOURCE_SWITCH: "switch",
        RESOURCE_WIRE: "wire",
        RESOURCE_SILICON: "silicon",
        RESOURCE_MACHINE: "machine",
        RESOURCE_HYDRAULICS: "hydraulics",
        RESOURCE_FRAME: "frame",
        RESOURCE_FIXTURES: "fixtures",
        RESOURCE_TUBE: "tube",
        RESOURCE_ALLOY: "alloy",
        RESOURCE_METAL: "metal",
        RESOURCE_ESSENCE: "essence",
        RESOURCE_EMANATION: "emanation",
        RESOURCE_SPIRIT: "spirit",
        RESOURCE_EXTRACT: "extract",
        RESOURCE_CONCENTRATE: "concentrate",
        RESOURCE_CONDENSATE: "condensate",
        RESOURCE_MIST: "mist",
        RESOURCE_ORGANISM: "organism",
        RESOURCE_ORGANOID: "organoid",
        RESOURCE_MUSCLE: "muscle",
        RESOURCE_TISSUE: "tissue",
        RESOURCE_PHLEGM: "phlegm",
        RESOURCE_CELL: "cell",
        RESOURCE_BIOMASS: "biomass",
    };
    if (extraConstants) {
        for (const [key, value] of Object.entries(extraConstants)) {
            if (key.startsWith("RESOURCE_") || key.startsWith("STRUCTURE_") || key.startsWith("FIND_")
                || key.startsWith("LOOK_") || key.startsWith("ERR_") || key.startsWith("TERRAIN_MASK_")
                || key.startsWith("PWR_") || key.startsWith("POWER_") || key.startsWith("TOP") || key.startsWith("BOTTOM")
                || key.startsWith("LEFT") || key.startsWith("RIGHT") || key.startsWith("CREEP_") || key.startsWith("HARVEST_")
                || key.startsWith("BUILD_") || key.startsWith("REPAIR_") || key.startsWith("UPGRADE_")
                || key.startsWith("DISMANTLE_") || key.startsWith("ATTACK_") || key.startsWith("RANGED_")
                || key.startsWith("HEAL_") || key.startsWith("CARRY_") || key.startsWith("MAX_CREEP") || key.startsWith("MOVE_")
                || key.startsWith("FATIGUE_") || key.startsWith("ROAD_") || key.startsWith("SWAMP_") || key.startsWith("WALL_")
                || key.startsWith("RAMPART_") || key.startsWith("CONTAINER_") || key.startsWith("EXTENSION_")
                || key.startsWith("STORAGE_") || key.startsWith("LINK_") || key.startsWith("TOWER_") || key.startsWith("LAB_")
                || key.startsWith("TERMINAL_") || key.startsWith("OBSERVER_") || key.startsWith("NUKER_") || key.startsWith("NUKE_")
                || key.startsWith("FACTORY_") || key.startsWith("EXTRACTOR_") || key.startsWith("POWER_SPAWN_")
                || key.startsWith("POWER_BANK_") || key.startsWith("MARKET_") || key.startsWith("SOURCE_")
                || key.startsWith("MINERAL_") || key.startsWith("DEPOSIT_") || key.startsWith("INVADER_")
                || key.startsWith("CONTROLLER_") || key.startsWith("SAFE_MODE_") || key.startsWith("SIGNED_")
                || key.startsWith("STRONGHOLD_") || key.startsWith("PORTAL_") || key.startsWith("TOMBSTONE_")
                || key.startsWith("RUIN_") || key.startsWith("EFFECT_") || key.startsWith("OBSTACLE_")
                || DATA_TABLE_KEYS.has(key)) {
                sandbox[key] = value;
            }
        }
    }
    for (const name of PROTOTYPE_OWNERS) {
        if (!sandbox[name]) sandbox[name] = class {};
    }
    sandbox.global = sandbox;
    sandbox.Room.Terrain = class Terrain {
        get() { return 0; }
    };
    sandbox.exports = sandbox.module.exports;
    Object.defineProperty(sandbox, "Memory", {
        configurable: true,
        get() {
            cpuState.used += 2;
            Object.defineProperty(sandbox, "Memory", { configurable: true, writable: true, value: Memory });
            return Memory;
        },
    });
    const context = vm.createContext(sandbox);
    bindArrayContext(context);
    return { sandbox, context, Game, Memory, cpuState };
}

function loadTsBundle({ otherShard = false, extraConstants = null } = {}) {
    const env = createSandbox({ otherShard, extraConstants });
    const { sandbox, context } = env;
    const code = fs.readFileSync(path.join(root, "dist", "main.js"), "utf8");
    const moduleObj = runCommonJs(context, code, path.join(root, "dist", "main.js"), sandbox.require);
    sandbox.module = moduleObj;
    sandbox.exports = moduleObj.exports;
    return { ...env, sandbox, api: moduleObj.exports };
}

function loadJsRuntime({ otherShard = false, jsRoot = defaultJsRoot, extraConstants = null } = {}) {
    const env = createSandbox({ otherShard, extraConstants });
    const { sandbox, context } = env;
    const snapshotPath = path.join(jsRoot, ".screeps-code.json");
    const snapshot = fs.existsSync(snapshotPath)
        ? (JSON.parse(fs.readFileSync(snapshotPath, "utf8")).modules || {})
        : {};
    const wasmFallback = () => fs.readFileSync(path.join(root, "assets", "algo_wasm_priorityqueue.wasm"));
    const cache = {};

    function localRequire(name) {
        if (name === "algo_wasm_priorityqueue") {
            const entry = snapshot.algo_wasm_priorityqueue;
            return entry ? Buffer.from(entry.binary || entry, "base64") : wasmFallback();
        }
        if (name === "algo_wasm_PriorityQueue") name = "algo_wasm_PriorityQueue.case-conflict";
        if (cache[name]) return cache[name].exports;
        const file = path.join(jsRoot, "modules", name + ".js");
        if (!fs.existsSync(file)) return hostRequire(name);
        const code = fs.readFileSync(file, "utf8");
        const moduleObj = { exports: {} };
        cache[name] = moduleObj;
        if (code.trimStart().startsWith("{") && !code.trimStart().startsWith("({")) {
            try {
                moduleObj.exports = JSON.parse(code);
                return moduleObj.exports;
            } catch {
                // 不是纯 JSON 文件时按 JS 源码执行
            }
        }
        const wrapped = `(function(require, module, exports, __filename, __dirname) {\n${code}\n})`;
        const fn = vm.runInContext(wrapped, context, { filename: file });
        fn(localRequire, moduleObj, moduleObj.exports, file, path.dirname(file));
        return moduleObj.exports;
    }

    sandbox.require = localRequire;
    localRequire("main_mount");
    localRequire("main");
    return { ...env, sandbox };
}

/** 官方引擎 constants.js 的纯数据导出（供需要完整 BOOSTS/COMMODITIES/REACTIONS 表的差分审计使用）。 */
function loadOfficialConstants() {
    return JSON.parse(fs.readFileSync(path.join(root, "scripts", "fixtures", "screeps-constants.json"), "utf8"));
}

module.exports = { PROTOTYPE_OWNERS, createSandbox, loadTsBundle, loadJsRuntime, loadOfficialConstants };
