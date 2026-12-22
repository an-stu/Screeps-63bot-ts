#!/usr/bin/env node
/**
 * 私服指标采样：登录 pserver，导出「可用于原版/TS 版对拍」的一组指标。
 *
 * 用法：
 *   node scripts/pserver-metrics.cjs                # 采样一次
 *   node scripts/pserver-metrics.cjs --watch 30     # 每 30 秒采样一次，共 5 次
 *
 * 凭据来源（不进仓库）：环境变量 PSERVER_EMAIL / PSERVER_PASSWORD，或本地
 * gitignored 的 screeps.json 的 pserver 段（缺省回退 screeps.sample.json 模板）；
 * 主机默认 http://127.0.0.1:21025（通过 `ssh -N vlab` 的 LocalForward 21025 打通）。
 */
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const zlib = require("node:zlib");

const root = path.resolve(__dirname, "..");

function loadConfig() {
    if (process.env.PSERVER_EMAIL && process.env.PSERVER_PASSWORD) {
        return {
            email: process.env.PSERVER_EMAIL,
            password: process.env.PSERVER_PASSWORD,
            host: process.env.PSERVER_HOST || "127.0.0.1",
            port: Number(process.env.PSERVER_PORT || 21025),
        };
    }
    const localPath = path.join(root, "screeps.json");
    const cfgFile = fs.existsSync(localPath) ? localPath : path.join(root, "screeps.sample.json");
    const p = (JSON.parse(fs.readFileSync(cfgFile, "utf8")).pserver) || {};
    return {
        email: p.email,
        password: p.password,
        host: p.hostname || "127.0.0.1",
        port: Number(p.port || 21025),
    };
}

function request(cfg, method, pathName, body, token) {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { "Content-Type": "application/json" };
    if (data) headers["Content-Length"] = data.length;
    if (token) headers["X-Token"] = token;
    return new Promise((resolve, reject) => {
        const req = http.request({ host: cfg.host, port: cfg.port, method, path: pathName, headers }, res => {
            const chunks = [];
            res.on("data", c => chunks.push(c));
            res.on("end", () => {
                const text = Buffer.concat(chunks).toString("utf8");
                if (res.statusCode >= 400) return reject(new Error(`${pathName} -> ${res.statusCode} ${text.slice(0, 200)}`));
                try { resolve(text ? JSON.parse(text) : null); } catch (e) { reject(e); }
            });
        });
        req.on("error", reject);
        if (data) req.write(data);
        req.end();
    });
}

/** Memory 接口返回 gz:base64，这里解压成对象。 */
function decodeMemory(payload) {
    const data = payload && payload.data;
    if (typeof data !== "string") return {};
    if (!data.startsWith("gz:")) return JSON.parse(Buffer.from(data, "base64").toString("utf8"));
    const buf = Buffer.from(data.slice(3), "base64");
    return JSON.parse(zlib.gunzipSync(buf).toString("utf8"));
}

async function sample(cfg, token) {
    const [time, memoryRaw] = await Promise.all([
        request(cfg, "GET", "/api/game/time"),
        request(cfg, "GET", "/api/user/memory", undefined, token),
    ]);
    const memory = decodeMemory(memoryRaw) || {};
    const health = memory.codeHealth || {};
    const stats = memory.stats || {};
    const creeps = memory.creeps || {};
    const roles = {};
    const tasks = {};
    for (const name of Object.keys(creeps)) {
        const c = creeps[name] || {};
        roles[c.role || "?"] = (roles[c.role || "?"] || 0) + 1;
        const task = (c.tasks && c.tasks.length) ? c.tasks[c.tasks.length - 1].taskName : "idle";
        tasks[task || "?"] = (tasks[task || "?"] || 0) + 1;
    }
    return {
        worldTime: time && time.time,
        codeTime: health.time,
        version: health.version,
        creeps: Object.keys(creeps).length,
        roles,
        tasks,
        rcl: stats.RCL,
        bucket: health.bucket,
        cpu: health.cpu,
        lastErrorTick: health.lastErrorTick,
        errorCount: health.errorCount,
        lastError: health.lastError ? String(health.lastError).split("\n").slice(0, 2).join(" | ") : null,
        missingTaskHandlers: health.missingTaskHandlers,
    };
}

async function main() {
    const cfg = loadConfig();
    const auth = await request(cfg, "POST", "/api/auth/signin", { email: cfg.email, password: cfg.password });
    const token = auth && auth.token;
    if (!token) throw new Error("登录失败：没有拿到 token");

    const watchIdx = process.argv.indexOf("--watch");
    const interval = watchIdx >= 0 ? Number(process.argv[watchIdx + 1] || 30) : 0;
    const rounds = interval ? 5 : 1;
    for (let i = 0; i < rounds; i++) {
        const metrics = await sample(cfg, token);
        console.log(JSON.stringify(metrics, null, 2));
        if (i + 1 < rounds) await new Promise(r => setTimeout(r, interval * 1000));
    }
}

main().catch(e => { console.error(e.message); process.exit(1); });
