#!/usr/bin/env node
/**
 * API 面审计：原 JS 模块在运行时挂载的 global、原型方法、各 pro/missionFunc 对象方法，
 * 在 TS 打包产物实际运行后是否全部存在。
 *
 * 为什么用运行时比对而不是正则搜产物：旧实现用 mentionsName 在 bundle 里搜同名文本，
 * 曾把「只出现在任务字符串里的 Creep.prototype.registerStationBuild」误判为已挂载。
 * 这里在共享 mock 沙箱中分别真实执行 JS（main_mount + main）和 TS（dist/main.js），
 * 直接读取挂载后的 global / prototype / pro 对象属性做集合与类型比对。
 *
 * 用法：
 *   node scripts/audit-api.cjs [原仓库路径或 modules 目录] [--verbose]
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const mockSandbox = require("./mock-sandbox.cjs");

const root = path.resolve(__dirname, "..");
const DEFAULT_JS_ROOT = path.resolve(root, "..", "Screeps-63bot");

/**
 * 刻意不挂载在 global 上的条目及原因（键为 global 名）。
 */
const INTENTIONAL_GLOBAL_GAPS = new Map();

/**
 * 全局 pro / API 对象上刻意省略的键及原因。
 * 全部条目均已核实：在 JS v0.78.811 活跃代码里无读取/调用点（仅声明、仅被注释掉的调用链引用），
 * 或已等价复用公共实现。若未来 JS 新增调用点导致此处漏报，应先恢复 TS 方法再考虑更新豁免。
 */
const INTENTIONAL_KEY_GAPS = {
    HelperVisual: {
        rnd: "与 Utils.rnd 相同的 LCG 公式；TS 直接复用 Utils.rnd，2500 组差分输出一致",
    },
    ManagerCreeps: {
        _time: "JS 中仅声明 _time: 0，无任何读写",
    },
    ManagerFlags: {
        globalFlags: "JS 中仅初始化/在 init 重置为空数组，无任何读取",
    },
    StationHive: {
        _time: "JS 中仅声明 _time: 0，无任何读写",
    },
    StationTower: {
        lastActiveMap: "JS 中仅声明 lastActiveMap: {}，无任何读写",
    },
    WarCache: {
        showPermitArea: "JS 中无调用点的旧调试可视化方法",
        showRampartArea: "JS 中无调用点的旧调试可视化方法",
    },
    WarAttackRoom: {
        getBoostWork: "仅服务于 JS 中已无活跃调用的 execSpawnWorkB4 旧编队链",
        getBoostAttack: "JS 活跃代码无调用点（仅注释块引用）",
        getBoostHeal: "仅服务于 JS 中已无活跃调用的旧编队链",
        getRangeAttack: "仅服务于 JS 中已无活跃调用的 execSpawnRA1 旧编队链",
        workB4Team: "仅被 JS 中无活跃调用的 execSpawnWorkB4 调用",
        range1Team: "仅被 JS 中无活跃调用的 execSpawnRA1 调用",
        execSpawnWorkB4: "JS 全仓仅剩注释掉的调用点",
        execSpawnRA1: "JS 全仓仅剩注释掉的调用点",
    },
    WarDefenseCore: {
        getBoostAttack: "JS 中无调用点的方法",
    },
    StrategyAtkl2: {
        attackBody_l6: "JS 中未使用的旧体型常量（现行 getAttackBody 固定取 attackBody_boost）",
        healBody_l6: "JS 中未使用的旧体型常量（现行 getHealBody 固定取 healBody_boost）",
        attackBody_l8: "JS 中未使用的旧体型常量",
        healBody_l8: "JS 中未使用的旧体型常量",
    },
};

const IGNORED_FUNC_KEYS = new Set([
    "length", "name", "caller", "callee", "arguments", "prototype", "__proto__",
]);

function ownKeysOf(obj) {
    return Object.getOwnPropertyNames(obj).filter(k => k !== "__proto__");
}

function protoMethods(sandbox, context, owner) {
    if (owner === "Array") {
        return vm.runInContext("Object.getOwnPropertyNames(Array.prototype)", context)
            .filter(k => k !== "constructor" && k !== "__proto__");
    }
    const cls = sandbox[owner];
    if (!cls || !cls.prototype) return [];
    return ownKeysOf(cls.prototype).filter(k => k !== "constructor");
}

function resolveJsRoot() {
    const positional = process.argv.slice(2).find(a => !a.startsWith("--"));
    if (!positional) return DEFAULT_JS_ROOT;
    const abs = path.resolve(positional);
    return fs.existsSync(path.join(abs, "modules")) ? abs : path.dirname(abs);
}

function collectGlobalObjects(sandbox, baselineKeys) {
    const out = new Map();
    for (const key of ownKeysOf(sandbox)) {
        if (baselineKeys.has(key)) continue;
        const val = sandbox[key];
        if (val === null || (typeof val !== "object" && typeof val !== "function")) continue;
        out.set(key, val);
    }
    return out;
}

function main() {
    const verbose = process.argv.includes("--verbose");
    if (!fs.existsSync(path.join(root, "dist", "main.js"))) {
        console.error("缺少 dist/main.js：先跑 npm run build");
        process.exit(1);
    }
    const jsRoot = resolveJsRoot();
    const jsModulesDir = path.join(jsRoot, "modules");
    const jsFiles = fs.readdirSync(jsModulesDir).filter(f => f.endsWith(".js"));

    const extraConstants = mockSandbox.loadOfficialConstants();
    const baseline = mockSandbox.createSandbox({ extraConstants });
    const baselineKeys = new Set(ownKeysOf(baseline.sandbox));

    const js = mockSandbox.loadJsRuntime({ jsRoot, extraConstants });
    const ts = mockSandbox.loadTsBundle({ extraConstants });

    const missingGlobals = [];
    for (const g of ownKeysOf(js.sandbox)) {
        if (baselineKeys.has(g) || INTENTIONAL_GLOBAL_GAPS.has(g)) continue;
        if (!(g in ts.sandbox)) missingGlobals.push(g);
    }

    const owners = ["Array", ...mockSandbox.PROTOTYPE_OWNERS];
    const missingProtos = [];
    const protoStats = { jsTotal: 0, tsTotal: 0 };
    for (const owner of owners) {
        const jMethods = protoMethods(js.sandbox, js.context, owner);
        const tSet = new Set(protoMethods(ts.sandbox, ts.context, owner));
        protoStats.jsTotal += jMethods.length;
        protoStats.tsTotal += tSet.size;
        for (const name of jMethods) {
            if (!tSet.has(name)) missingProtos.push(`${owner}.prototype.${name}`);
        }
    }

    const jsObjects = collectGlobalObjects(js.sandbox, baselineKeys);
    const tsObjects = collectGlobalObjects(ts.sandbox, baselineKeys);
    const missingObjKeys = [];
    const wrongObjKeyTypes = [];
    let objectKeyChecks = 0;

    for (const [name, jv] of jsObjects) {
        if (INTENTIONAL_GLOBAL_GAPS.has(name)) continue;
        const tv = ts.sandbox[name];
        if (tv === undefined || tv === null || (typeof tv !== "object" && typeof tv !== "function")) continue;
        for (const key of ownKeysOf(jv)) {
            if (IGNORED_FUNC_KEYS.has(key)) continue;
            if (INTENTIONAL_KEY_GAPS[name] && Object.prototype.hasOwnProperty.call(INTENTIONAL_KEY_GAPS[name], key)) continue;
            objectKeyChecks++;
            if (!(key in Object(tv))) {
                missingObjKeys.push(`${name}.${key}`);
            } else if (typeof jv[key] === "function" && typeof tv[key] !== "function") {
                wrongObjKeyTypes.push(`${name}.${key} (JS function, TS ${typeof tv[key]})`);
            }
        }
    }

    // 统计仍未出现的豁免项，保证豁免清单本身不会悄悄腐烂成“隐藏真缺失”的掩体
    const staleGlobalExemptions = [...INTENTIONAL_GLOBAL_GAPS.keys()].filter(g => g in ts.sandbox);
    const staleKeyExemptions = [];
    for (const [objName, entries] of Object.entries(INTENTIONAL_KEY_GAPS)) {
        const tv = ts.sandbox[objName];
        for (const key of Object.keys(entries)) {
            if (tv && (key in Object(tv))) staleKeyExemptions.push(`${objName}.${key}`);
        }
    }

    console.log(`原 JS 模块 ${jsFiles.length} 个；运行时 global ${ownKeysOf(js.sandbox).filter(k => !baselineKeys.has(k)).length} 个；原型/数组方法 ${protoStats.jsTotal} 个`);
    console.log(`TS 产物：运行时 global ${ownKeysOf(ts.sandbox).filter(k => !baselineKeys.has(k)).length} 个；原型/数组方法 ${protoStats.tsTotal} 个；API 对象键逐项核对 ${objectKeyChecks} 个`);

    const failures = [
        ["缺失的 global", missingGlobals],
        ["缺失的原型/Array 方法", missingProtos],
        ["缺失的 API 对象键（pro/missionFunc 等）", missingObjKeys],
        ["API 对象键类型不符（JS 为函数而 TS 不是）", wrongObjKeyTypes],
    ].filter(([, list]) => list.length > 0);

    for (const [label, list] of failures) {
        console.log(`\n❌ ${label}（${list.length}）：`);
        for (const item of list) console.log("   " + item);
    }

    const totalGaps = INTENTIONAL_GLOBAL_GAPS.size
        + Object.values(INTENTIONAL_KEY_GAPS).reduce((n, o) => n + Object.keys(o).length, 0);
    if (totalGaps) {
        console.log(`\n刻意豁免（共 ${totalGaps} 项，均已核实 JS 活跃代码不依赖或已等价替代）：`);
        for (const [g, reason] of INTENTIONAL_GLOBAL_GAPS) console.log(`   ${g} — ${reason}`);
        for (const [objName, entries] of Object.entries(INTENTIONAL_KEY_GAPS)) {
            for (const [key, reason] of Object.entries(entries)) {
                console.log(`   ${objName}.${key} — ${reason}`);
            }
        }
    }

    if (staleGlobalExemptions.length || staleKeyExemptions.length) {
        console.log(`\n提示：以下豁免项在 TS 中已存在（JS 可能已删除对应死代码或 TS 已补回），可从豁免清单移除：`);
        for (const item of [...staleGlobalExemptions, ...staleKeyExemptions]) console.log("   " + item);
    }

    if (!failures.length) {
        console.log("\n✅ 运行时实测：原版所有 global、原型/Array 方法与 pro/missionFunc 等 API 对象键在 TS 中全部存在");
    }

    if (verbose) {
        const extraGlobals = ownKeysOf(ts.sandbox)
            .filter(k => !baselineKeys.has(k) && !(k in js.sandbox))
            .sort();
        console.log(`\nTS 额外挂载的 global（${extraGlobals.length}）：`);
        console.log("   " + extraGlobals.join(", "));

        const extraObjKeys = [];
        for (const [name, tv] of tsObjects) {
            const jv = js.sandbox[name];
            if (jv === undefined || jv === null || (typeof jv !== "object" && typeof jv !== "function")) continue;
            for (const key of ownKeysOf(tv)) {
                if (IGNORED_FUNC_KEYS.has(key) || key in Object(jv)) continue;
                extraObjKeys.push(`${name}.${key}`);
            }
        }
        console.log(`\nTS 额外挂载的 API 对象键（${extraObjKeys.length}）：`);
        console.log("   " + extraObjKeys.sort().join(", "));
    }

    const failCount = failures.reduce((n, [, list]) => n + list.length, 0);
    process.exit(failCount ? 1 : 0);
}

main();
