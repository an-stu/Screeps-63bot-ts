#!/usr/bin/env node
/**
 * 把 assets/*.wasm 转成可被单文件打包内联的 TS 模块（base64 字符串）。
 *
 * 为什么需要：原 JS 版把 wasm 作为独立 Screeps 模块 `algo_wasm_priorityqueue`
 * 部署，靠运行时 `require()` 取二进制。TS 版是单文件打包，独立模块在新分支上
 * 并不存在（vlab 实测：`Error: Unknown module 'algo_wasm_priorityqueue'` 每 tick 抛错）。
 * 内联成 base64 后包里自包含，不再依赖多模块部署。
 */
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const wasmPath = path.join(root, "assets", "algo_wasm_priorityqueue.wasm");
const outPath = path.join(root, "src", "assets", "priorityQueueWasm.ts");

const buf = fs.readFileSync(wasmPath);
const b64 = buf.toString("base64");
const content = `/**
 * 内联的 wasm 优先队列二进制（由 scripts/gen-wasm-asset.cjs 从
 * assets/algo_wasm_priorityqueue.wasm 生成，请勿手改）。
 *
 * 内联的原因见生成脚本：单文件打包不能依赖独立的 Screeps 二进制模块。
 */
export const PRIORITY_QUEUE_WASM_BASE64 = "${b64}";
export const PRIORITY_QUEUE_WASM_BYTES = ${buf.length};
`;
fs.writeFileSync(outPath, content);
console.log(`wrote ${path.relative(root, outPath)} (${buf.length} bytes wasm, ${b64.length} chars base64)`);
