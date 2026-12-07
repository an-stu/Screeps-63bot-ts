#!/usr/bin/env node
/**
 * 从原 JS 模块抽取闲聊语料，生成 `src/assets/chatCorpus.ts`。
 *
 * 为什么用脚本而不是手抄：语料是 7000+ 行纯数据（9 万多字符），手抄既容易出错
 * 又毫无意义。脚本用 Node 的 require 直接读原模块（它只赋值 global.Talk），
 * 再把数组 JSON 化 —— 结果确定、可重跑、可与原版逐条对齐。
 *
 * 用法：node scripts/gen-chat-corpus.cjs [原仓库 modules 路径]
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const defaultModules = path.resolve(root, "..", "Screeps-63bot", "modules");
const modulesDir = process.argv[2] ? path.resolve(process.argv[2]) : defaultModules;

/** 在沙箱里执行原模块，取出它挂到 global 上的语料数组。 */
function loadCorpus(file) {
    // 原模块还会给 Creep.prototype 挂方法、赋值 global.TalkAll；这里只为取语料，
    // 用最小桩把这些副作用接住（不执行、不影响语料内容）。
    const sandbox = {
        global: {},
        _: { filter: (arr, fn) => arr.filter(fn), values: (o) => Object.values(o), keys: (o) => Object.keys(o) },
        Creep: { prototype: {} },
        Game: { creeps: {}, time: 0 },
        Memory: {},
        Math,
        Number,
        Array,
        Object,
        JSON,
    };
    sandbox.global.global = sandbox.global;
    const code = fs.readFileSync(file, "utf8");
    vm.runInNewContext(code, sandbox, { filename: file, timeout: 10000 });
    // 基础语料挂 global.Talk（一维），自定义语料挂 global.TalkCustom（每首一个子数组）
    const talks = sandbox.global.Talk || sandbox.global.TalkCustom;
    if (!Array.isArray(talks) || !talks.length) throw new Error(`${file} 没有产出 Talk/TalkCustom 数组`);
    return talks;
}

const baseFile = path.join(modulesDir, "闲聊 v1.0.js");
const customFile = path.join(modulesDir, "闲聊语料自定义.js");
/** 一维语料 → 一首；二维语料 → 原样保留每首。 */
function asSongs(lines) {
    return Array.isArray(lines[0]) ? lines : [lines];
}

const base = asSongs(loadCorpus(baseFile).filter((line) => typeof line === "string"));
const custom = fs.existsSync(customFile) ? asSongs(loadCorpus(customFile)) : [];

const outPath = path.join(root, "src", "assets", "chatCorpus.ts");
const content = `/**
 * 闲聊语料（由 scripts/gen-chat-corpus.cjs 从原仓库 modules/闲聊 v1.0.js 与
 * modules/闲聊语料自定义.js 生成，请勿手改）。
 *
 * 结构：每首一个子数组，保留歌曲边界；两个工厂按需分配数组，不在挂载时建表。
 * 想换语料不必重编译：控制台里改 \`global.TalkCustom\`（一维数组会被当成一首）。
 */
export function loadBaseChatSongs(): string[][] {
    return ${JSON.stringify(base)};
}

export function loadDefaultChatSongs(): string[][] {
    return ${JSON.stringify(custom)};
}
`;
fs.writeFileSync(outPath, content);
const count = (songs) => songs.reduce((n, song) => n + song.length, 0);
console.log(`wrote ${path.relative(root, outPath)}: ${base.length + custom.length} song(s), ` +
    `${count(base) + count(custom)} lines (base ${base.length}/${count(base)}, custom ${custom.length}/${count(custom)})`);
