#!/usr/bin/env node
/**
 * 可靠的一次性代码上传（替代 rollup-plugin-screeps 1.0.1 的一次性 writeBundle 上传）。
 *
 * 旧插件 writeBundle 不返回也不 await auth/upload Promise，Rollup 构建完进程立即退出，
 * 表现为退出码 0 但服务器代码没变；且它把 main.js.map 改名成 .map.js 后再按 .js 收集目录文件，
 * 会把 sourcemap 当成额外模块一起传。本脚本只上传 { main: dist/main.js } 单模块，并做 SHA-256
 * 回读校验；任一步失败（配置非法、鉴权失败、HTTP 非 2xx、ok!=1、回读不一致）均以非零码退出。
 *
 * 用法：node scripts/upload.cjs <screeps.json 中的目标名，如 pserver / main / sim>
 */
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");

function sha256(text) {
    return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function validateTarget(dest, cfg) {
    if (!cfg || typeof cfg !== "object") throw new Error(`screeps.json 中不存在目标 ${dest}`);
    if (cfg.protocol !== "http" && cfg.protocol !== "https") throw new Error(`${dest}.protocol 必须是 http 或 https`);
    if (typeof cfg.hostname !== "string" || !cfg.hostname) throw new Error(`${dest}.hostname 无效`);
    const port = Number(cfg.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${dest}.port 无效`);
    if (cfg.path !== undefined && (typeof cfg.path !== "string" || !cfg.path.startsWith("/"))) {
        throw new Error(`${dest}.path 必须是 / 开头的字符串`);
    }
    const branch = cfg.branch === "auto"
        ? execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root, encoding: "utf8" }).trim()
        : cfg.branch;
    if (typeof branch !== "string" || !branch) throw new Error(`${dest}.branch 无效`);

    const hasToken = typeof cfg.token === "string" && cfg.token.length > 0 && cfg.token !== "YOUR_TOKEN";
    const hasPassword = typeof cfg.email === "string" && cfg.email.length > 0 && cfg.email !== "username"
        && typeof cfg.password === "string" && cfg.password.length > 0 && cfg.password !== "YOUR_PASSWORD" && cfg.password !== "Password";
    if (!hasToken && !hasPassword) throw new Error(`${dest} 需要有效的 token 或 email/password（不能是模板占位值）`);
    if (cfg.hostname === "screeps.com" && !hasToken) {
        console.log("提示：官服上传建议使用 Access Token 而不是 email/password。");
    }
    const basePath = cfg.path === undefined || cfg.path === "/" ? "" : cfg.path.replace(/\/+$/, "");
    return { protocol: cfg.protocol, hostname: cfg.hostname, port, basePath, branch, token: cfg.token, hasToken, hasPassword };
}

function makeClient(cfg) {
    return function request(method, apiPath, body, token) {
        const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
        const headers = { "Content-Type": "application/json" };
        if (payload) headers["Content-Length"] = payload.length;
        if (token) headers["X-Token"] = token;
        const mod = cfg.protocol === "https" ? https : http;
        return new Promise((resolve, reject) => {
            const req = mod.request({
                protocol: `${cfg.protocol}:`,
                hostname: cfg.hostname,
                port: cfg.port,
                method,
                path: `${cfg.basePath}${apiPath}`,
                headers,
            }, res => {
                const chunks = [];
                res.on("data", c => chunks.push(c));
                res.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    let data = null;
                    if (text) {
                        try { data = JSON.parse(text); } catch (e) {
                            return reject(new Error(`${method} ${apiPath} 返回非 JSON（HTTP ${res.statusCode}）${text.slice(0, 120)}`));
                        }
                    }
                    if (res.statusCode < 200 || res.statusCode >= 300 || (data && (data.ok === 0 || data.error))) {
                        const detail = data ? (data.error || JSON.stringify(data).slice(0, 200)) : text.slice(0, 200);
                        return reject(new Error(`${method} ${apiPath} -> HTTP ${res.statusCode} ${detail}`));
                    }
                    resolve(data || {});
                });
            });
            req.setTimeout(120000, () => req.destroy(new Error(`${method} ${apiPath} 请求超时（120s）`)));
            req.on("error", reject);
            if (payload) req.write(payload);
            req.end();
        });
    };
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

async function main() {
    const dest = process.argv[2];
    if (!dest) throw new Error("用法: node scripts/upload.cjs <screeps.json 目标名>");
    const configPath = path.join(root, "screeps.json");
    if (!fs.existsSync(configPath)) throw new Error("缺少 screeps.json：请从 screeps.sample.json 复制并填写目标配置");
    const allCfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const cfg = validateTarget(dest, allCfg[dest]);
    const request = makeClient(cfg);

    const distFile = path.join(root, "dist", "main.js");
    if (!fs.existsSync(distFile)) throw new Error("缺少 dist/main.js：先运行 npm run build");
    const code = fs.readFileSync(distFile, "utf8");
    const modules = { main: code };
    const wantHash = sha256(code);

    let token = cfg.token;
    if (!cfg.hasToken) {
        const auth = await request("POST", "/api/auth/signin", { email: allCfg[dest].email, password: allCfg[dest].password });
        if (!auth.token) throw new Error("鉴权响应中没有 token");
        token = auth.token;
    }

    const branchesData = await request("GET", "/api/user/branches", undefined, token);
    const branches = (branchesData.list || []).map(b => (typeof b === "string" ? b : b.branch));
    if (!branches.includes(cfg.branch)) {
        const srcBranch = branches.includes("default") ? "default" : branches[0];
        if (!srcBranch) throw new Error("账号没有任何源分支可供 clone-branch 创建新分支");
        console.log(`目标分支 ${cfg.branch} 不存在，先从 ${srcBranch} 克隆创建（随后覆盖为单模块 main 并回读校验）`);
        await request("POST", "/api/user/clone-branch", { branch: srcBranch, newName: cfg.branch }, token);
    }

    const putRes = await request("POST", "/api/user/code", { branch: cfg.branch, modules }, token);

    let verified = false;
    let lastReadBackInfo = "";
    for (let attempt = 0; attempt < 5 && !verified; attempt++) {
        if (attempt > 0) await sleep(500);
        const back = await request("GET", `/api/user/code?branch=${encodeURIComponent(cfg.branch)}`, undefined, token);
        const backModules = back.modules || {};
        const backKeys = Object.keys(backModules);
        const backCode = backModules.main;
        const gotHash = typeof backCode === "string" ? sha256(backCode) : null;
        verified = backKeys.length === 1 && backKeys[0] === "main" && gotHash === wantHash;
        lastReadBackInfo = `branch=${back.branch}, modules=${backKeys.join(",")}, sha256=${gotHash ? gotHash.slice(0, 16) : "none"}`;
    }
    if (!verified) {
        throw new Error(`上传后回读校验失败：期望单模块 main 且 sha256=${wantHash.slice(0, 16)}，实际 ${lastReadBackInfo}`);
    }

    const afterBranches = await request("GET", "/api/user/branches", undefined, token).catch(() => null);
    const activeList = afterBranches && Array.isArray(afterBranches.list)
        ? afterBranches.list.filter(b => b && (b.activeWorld || b.activeSim)).map(b => `${b.branch}(${b.activeWorld ? "world" : ""}${b.activeWorld && b.activeSim ? "+" : ""}${b.activeSim ? "sim" : ""})`)
        : [];
    const hostLabel = `${cfg.protocol}://${cfg.hostname}:${cfg.port}${cfg.basePath}`;
    console.log(`上传并回读校验成功 -> ${hostLabel} branch=${cfg.branch} bytes=${code.length} sha256=${wantHash.slice(0, 16)} timestamp=${putRes.timestamp || "n/a"}`);
    if (activeList.length) console.log(`当前账号激活分支：${activeList.join(", ")}`);
}

main().catch(err => {
    console.error(`上传失败：${err && err.message ? err.message : String(err)}`);
    process.exit(1);
});
