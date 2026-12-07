#!/usr/bin/env node
/**
 * API 面审计：原 JS 模块对外暴露的 global / 原型方法，TS 打包产物里是否都有。
 *
 * 为什么需要：TS 版靠副作用把东西挂到 global 上，漏挂一个不会编译报错，
 * 只会在运行期表现为「某个功能静默不跑」（历史上 `StrategyLowLevel`、
 * `TalkAll` 都出过这种事）。审计脚本把两边的**赋值面**取出来做集合比对。
 *
 * 用法：
 *   node scripts/audit-api.cjs            # 比对 dist/main.js
 *   node scripts/audit-api.cjs --verbose  # 同时列出「TS 多出来的」条目
 */
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const jsDir = path.resolve(root, "..", "Screeps-63bot", "modules");
const bundlePath = path.join(root, "dist", "main.js");

const PROTOTYPE_OWNERS = [
    "Creep", "PowerCreep", "Room", "RoomPosition", "Flag", "Store",
    "Structure", "StructureSpawn", "StructureTower", "StructureLab", "StructureTerminal",
    "Source", "Mineral", "Deposit", "Ruin", "Tombstone", "Nuke",
];

/**
 * 去掉注释再扫描：原仓库里存在大量「注释掉的旧 API」
 * （如 `// Creep.prototype.$move=...`、`// global.MAX_PIXEL_PRICE=...`），
 * 不去注释会把它们误判成缺失。
 */
function stripComments(code) {
    return code
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/[ \t]+\/\/.*$/gm, "");
}

/**
 * 已知且**刻意**不存在的条目（各带原因）。
 * 判定时跳过，但仍会在 --verbose 里列出，避免「静默豁免」。
 */
const INTENTIONAL_GAPS = new Map([
    ["Talk", "v0.78.579 起闲聊语料改为懒加载，TS 用 src/assets/chatCorpus.ts + global.TalkCustom，不再挂 global.Talk"],
    ["_warMatrixCache", "TS 用模块内 staticMatrixCache 取代 global 缓存（语义等价，且不污染 global；无其它模块读取它）"],
]);

/** 名字是否出现在产物里（$ 开头的方法名不能用 \b 边界）。 */
function mentionsName(code, name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^\\w$])${escaped}(?![\\w$])`).test(code);
}

/** 从一段代码里抽出所有「赋值面」：global.NAME / Xxx.prototype.NAME / missionFunc.NAME。 */
function collectSurface(rawCode) {
    const code = stripComments(rawCode);
    const globals = new Set();
    const prototypes = new Set();
    let m;

    // global.NAME = / global.NAME= / global["NAME"] =
    const globalRe = /global\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*["']([^"']+)["']\s*\])\s*=(?!=)/g;
    while ((m = globalRe.exec(code))) globals.add(m[1] || m[2]);

    // missionFunc.NAME = / missionCallBack.NAME =
    const hookRe = /\b(?:global\s*\.\s*)?(missionFunc|missionCallBack)\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*["']([^"']+)["']\s*\])\s*=(?!=)/g;
    while ((m = hookRe.exec(code))) globals.add(`${m[1]}.${m[2] || m[3]}`);

    // Xxx.prototype.NAME =
    const protoRe = new RegExp(`\\b(${PROTOTYPE_OWNERS.join("|")})\\s*\\.\\s*prototype\\s*\\.\\s*([A-Za-z_$][\\w$]*)\\s*=(?!=)`, "g");
    while ((m = protoRe.exec(code))) prototypes.add(`${m[1]}.prototype.${m[2]}`);

    return { globals, prototypes };
}

function readJsModules() {
    const diff = require("node:child_process").execSync(
        "git rev-list --max-parents=0 HEAD >/dev/null 2>&1; echo ok", { cwd: jsDir });
    void diff;
    const files = fs.readdirSync(jsDir).filter((f) => f.endsWith(".js"));
    const globals = new Set();
    const prototypes = new Set();
    const perFile = [];
    for (const file of files) {
        const code = fs.readFileSync(path.join(jsDir, file), "utf8");
        const surface = collectSurface(code);
        surface.globals.forEach((g) => globals.add(g));
        surface.prototypes.forEach((p) => prototypes.add(p));
        if (surface.globals.size || surface.prototypes.size) {
            perFile.push({ file, globals: surface.globals.size, prototypes: surface.prototypes.size });
        }
    }
    return { files, globals, prototypes, perFile };
}

function main() {
    const verbose = process.argv.includes("--verbose");
    if (!fs.existsSync(bundlePath)) {
        console.error(`缺少 ${path.relative(root, bundlePath)}：先跑 npm run build`);
        process.exit(1);
    }
    const { files, globals: jsGlobals, prototypes: jsProtos } = readJsModules();
    const bundle = fs.readFileSync(bundlePath, "utf8");
    const ts = collectSurface(bundle);

    const missingGlobals = [...jsGlobals].filter((g) => !INTENTIONAL_GAPS.has(g)).filter((g) => {
        if (g.includes(".")) {
            // missionFunc.NAME 这类：退化成「名字在产物里出现过」
            return !bundle.includes(g.split(".")[1]);
        }
        return !ts.globals.has(g) && !mentionsName(bundle, g);
    });
    const missingProtos = [...jsProtos].filter((p) => !INTENTIONAL_GAPS.has(p)).filter((p) => {
        const name = p.split(".").pop();
        if (!ts.prototypes.has(p)) {
            // 原型方法可能被包在 defineProperty / 对象字面量里，退化成名字检索
            return !mentionsName(bundle, name);
        }
        return false;
    });

    console.log(`原 JS 模块 ${files.length} 个；global 赋值点 ${jsGlobals.size} 个；原型方法 ${jsProtos.size} 个`);
    console.log(`TS 产物：global 赋值点 ${ts.globals.size} 个；原型方法 ${ts.prototypes.size} 个`);

    if (missingGlobals.length) {
        console.log(`\n❌ 缺失的 global（${missingGlobals.length}）：`);
        missingGlobals.forEach((g) => console.log("   " + g));
    }
    if (missingProtos.length) {
        console.log(`\n❌ 缺失的原型方法（${missingProtos.length}）：`);
        missingProtos.forEach((p) => console.log("   " + p));
    }
    if (!missingGlobals.length && !missingProtos.length) {
        console.log("\n✅ 原版所有 global 与原型方法在 TS 产物里都存在");
    }

    if (INTENTIONAL_GAPS.size) {
        console.log(`\n刻意豁免（${INTENTIONAL_GAPS.size}）：`);
        INTENTIONAL_GAPS.forEach((reason, name) => console.log(`   ${name} — ${reason}`));
    }

    if (verbose) {
        const extra = [...ts.globals].filter((g) => !jsGlobals.has(g)).sort();
        console.log(`\nTS 额外挂载（${extra.length}，正常，多为移植期新增的辅助对象）：`);
        console.log("   " + extra.join(", "));
    }
    process.exit(missingGlobals.length + missingProtos.length ? 1 : 0);
}

main();
