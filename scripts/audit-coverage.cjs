/**
 * 覆盖率审计：逐个核对原 JS 模块在 TS 工程里是否已有对应实现。
 *
 * 用法：node scripts/audit-coverage.cjs [原仓库 modules 路径]
 * 目的：防止「某个模块忘了移植」这类静默遗漏（TS 版靠副作用挂 global，
 * 漏一个不会编译报错，只会在运行时表现为某个 global 恒为 undefined）。
 */
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const tsRoot = path.join(root, "src");
const jsDir = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(root, "../Screeps-63bot/modules");

const jsModules = fs.readdirSync(jsDir).filter(f => f.endsWith(".js")).sort();
const tsFiles = [];
(function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts")) tsFiles.push(p);
    }
})(tsRoot);
const tsBasenames = new Set(tsFiles.map(f => path.parse(f).name));

// 手工映射：原模块名 → TS 里应当出现的特征
const expect = {
    "algo_wasm_PriorityQueue": "priorityQueue", "algo_algorithm": "algorithm",
    "class_RoomArray": "roomArray", "helper_consoleLogger": "consoleLogger",
    "helper_cpuUsed": "cpuUsed", "helper_roomResource": "roomResource", "helper_error": "error",
    "helper_visual": "visual", "helper_consoleDashboard": "consoleDashboard",
    "helper_telemetrySegment": "telemetrySegment", "utils": "utils", "utils_task": "utilsTask",
    "超级移动优化hotfix 0.9.4": "betterMove", "极致建筑缓存 v1.4.3": "structureCache",
    "prototype_creep": "prototypes/creep", "prototype_powerCreep": "prototypes/powerCreep",
    "prototype_room": "prototypes/room", "prototype_roomPostiton": "prototypes/roomPosition",
    "prototype_store": "prototypes/store", "prototype_flag": "prototypes/flag",
    "manager_rooms": "managers/rooms", "manager_creeps": "managers/creeps",
    "manager_flags": "managers/flags", "manager_planner": "managers/planner",
    "manager_autoPlanner": "managers/autoPlanner", "manager_missions": "managers/missions",
    "manager_crossShard": "managers/crossShard", "main": "main.ts", "main_mount": "mount.ts",
    "war_damageCal": "warDamageCal", "war_cache": "warCache", "war_teamCore": "warTeamCore",
    "war_teamControl": "warTeamControl", "war_teamFlag": "warTeamFlag",
    "war_attackRoom": "warAttackRoom", "war_defenseCore": "warDefenseCore",
    "war_powerCreepOperator": "warPowerCreepOperator", "teamL2": "teamL2",
    "station_defense": "stations/defense", "station_sources": "stations/sources",
    "station_minetral": "stations/mineral", "station_hive": "stations/hive",
    "station_carry": "stations/carry", "station_upgrade": "stations/upgrade",
    "station_work": "stations/work", "station_tower": "stations/tower",
    "station_lab": "stations/lab", "station_factory": "stations/factory",
    "station_observer": "stations/observer", "strategy_npcConvoy": "npcConvoy",
    "strategy_lowLevel": "lowLevel", "strategy_highLevel": "highLevel",
    "strategy_minSizeRoom": "minSizeRoom", "strategy_factoryPowerCreep": "factoryPowerCreep",
    "strategy_resourceBalance": "resourceBalance", "strategy_outerHarvest": "outerHarvest",
    "strategy_outerInvaderPlan": "outerInvaderPlan", "strategy_outerInvaderDefense": "outerInvaderDefense",
    "strategy_scouter": "scouter", "strategy_marketPrice": "marketPrice",
    "strategy_market": "strategies/market", "strategy_claim": "strategies/claim",
    "strategy_tradeCrossShard": "tradeCrossShard", "strategy_claimCrossShard": "claimCrossShard",
    "strategy_buildCrossShard": "buildCrossShard", "strategy_crossShardHaul": "crossShardHaul",
    "strategy_crossShardSupply": "crossShardSupply", "strategy_cleanBuild": "cleanBuild",
    "strategy_blockRoom": "blockRoom", "strategy_pillage": "pillage",
    "strategy_deposits": "deposits", "strategy_powerBank": "powerBank",
    "strategy_GCLRoom": "gclRoom", "strategy_atkL2": "atkL2",
    "strategy_defenserHighWay": "defenserHighWay", "strategy_raLCombat": "raLCombat",
    "team_raL1": "teamRaL1", "strategy_raL6": "raL6", "strategy_raL1Watch": "raL1Watch",
    "strategy_raL1Siege": "raL1Siege", "strategy_meleeDefense": "meleeDefense",
    "strategy_meleeDefenseLegacy": "meleeDefenseLegacy", "station_siege": "stations/siege",
    "闲聊 v1.0": "strategies/chat",
    "闲聊语料自定义": "chatCorpus",
    // 原 repo 里的备用实现，main_mount.js 从未 require，属死代码，刻意不移植
    "algo_wasm_PriorityQueue.case-conflict": null,
};
const missing = [];
for (const m of jsModules) {
    const key = m.replace(/\.js$/, "");
    const marker = expect[key];
    if (marker === null) continue;              // 明确标记为「刻意不移植」
    if (!marker) { missing.push(`${key} (未登记映射)`); continue; }
    const ok = marker.includes("/") || marker.endsWith(".ts")
        ? fs.existsSync(path.join(tsRoot, marker.endsWith(".ts") ? marker : marker + ".ts"))
        : tsBasenames.has(marker);
    if (!ok) missing.push(`${key} → 期望 ${marker}`);
}
console.log(`原 JS 模块 ${jsModules.length} 个，TS 源文件 ${tsFiles.length} 个`);
console.log(missing.length ? `缺失/未映射:\n  ${missing.join("\n  ")}` : "全部模块均有对应实现 ✓");
if (missing.length) process.exitCode = 1;
