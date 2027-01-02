/**
 * RawMemory 段遥测镜像（原 modules/helper_telemetrySegment.js）。
 *
 * 背景：/api/user/memory 返回的是 gz: 压缩串，Grafana Infinity 无法解压；
 * 而 /api/user/memory-segment 返回原始字符串。因此每 10 tick 把运行遥测
 * 写进段 90，云端直接按 JSON 查询。
 *
 * 成本控制：rows 上限 600 行（6000 tick 历史），整段约 30-40KB；
 * 资源汇总只扫 storage / terminal / factory / labs；写段失败绝不影响主循环。
 */
const SEGMENT_ID = 90;
const INTERVAL = 10;
/** shard3 低桶时把段写频降到 30t，减少 JSON.stringify/资源汇总的周期性开销。 */
const LOW_BUCKET_INTERVAL = 30;
const MAX_ROWS = 600;
const RING_COLS = ["t", "cpu", "avg", "bucket", "creeps", "pc", "err"];

/** 段内容的内存镜像（避免每 10 tick 都解析一次段）。 */
let state: { rows: any[][] } | null = null;

/** 保留 d 位小数；非有限数返回 null（JSON 里就是 null）。 */
function round(v: any, d: number): number | null {
    if (typeof v != "number" || !isFinite(v)) return null;
    const p = Math.pow(10, d);
    return Math.round(v * p) / p;
}

/** 把 { key: number } 转成按数值降序的 [{k,v}]，用于看板展示。 */
function pairs(obj: any): { k: string; v: number | null }[] {
    const out: { k: string; v: number | null }[] = [];
    if (!obj) return out;
    for (const k in obj) {
        const v = obj[k];
        if (typeof v == "number" && isFinite(v)) out.push({ k, v: round(v, 3) });
    }
    out.sort((a, b) => (b.v as number) - (a.v as number));
    return out;
}

/** 汇总自有房的资源存量（不扫 creep/container，成本可控）。 */
function collectResources(): { [resource: string]: number } {
    const totals: { [resource: string]: number } = {};
    const add = (store: any) => {
        if (!store) return;
        for (const k in store) {
            const v = store[k];
            if (typeof v == "number" && v > 0) totals[k] = (totals[k] || 0) + v;
        }
    };
    for (const name in Game.rooms) {
        const room = Game.rooms[name];
        if (!room || !room.my) continue;
        add(room.storage && room.storage.store);
        add(room.terminal && room.terminal.store);
        add(room.factory && room.factory.store);
        if (room.labs) for (const lab of room.labs) add(lab.store);
    }
    return totals;
}

/** 首次读取时从段里恢复历史 rows；段内容损坏则从头开始。 */
function loadState(): { rows: any[][] } {
    if (state) return state;
    state = { rows: [] };
    try {
        const text = RawMemory.segments[SEGMENT_ID];
        if (typeof text == "string" && text) {
            const parsed = JSON.parse(text);
            if (parsed && Array.isArray(parsed.rows)) state.rows = parsed.rows.slice(-MAX_ROWS);
        }
    } catch (e) {
        // 段内容损坏时从头开始，不阻塞主循环
    }
    return state;
}

/** 段遥测入口：由 main 每 tick 调用，内部自己按 INTERVAL 节流。 */
function exec(): void {
    try {
        // 首个 tick 先激活段（激活下一 tick 生效），避免首个写周期丢写
        if (!global.__telSegmentOn) {
            RawMemory.setActiveSegments([SEGMENT_ID]);
            global.__telSegmentOn = Game.time;
        }
        const interval = Game.shard?.name === "shard3" && (Game.cpu?.bucket ?? 10000) < 4000
            ? LOW_BUCKET_INTERVAL : INTERVAL;
        if (Game.time % interval !== 0) return;
        const st: any = loadState();
        const h = Memory.codeHealth || ({} as any);
        const s = Memory.stats || {};
        // codeHealth.phases 来自 main 的 CPU profile（阶段/角色/房间拆分）。
        const phases = h.phases || {};
        // Health snapshots arrive every 20 ticks, the segment every 10.
        // Sample the current balance directly. A full or empty bucket clips
        // the measured delta, so omit the estimate across either boundary.
        const bucket = Game.cpu?.bucket ?? h.bucket;
        const limit = Game.cpu?.limit;
        let netCpu100: number | null = null;
        if (Game.shard?.name === "shard3" && Number.isFinite(limit)) {
            if (!st.window || st.window.limit !== limit || st.window.tick !== Game.time - interval
                || !(bucket > 0 && bucket < 10000)) st.window = { limit, values: [] };
            st.window.tick = Game.time;
            const values = st.window.values;
            if (bucket > 0 && bucket < 10000) values.push(bucket);
            const maxSamples = Math.max(2, Math.round(100 / interval));
            if (values.length > maxSamples) {
                netCpu100 = round(limit + (values.shift() - bucket) / (maxSamples * interval), 2);
            }
            // Includes work after recordLongTerm and engine accounting.
            if (netCpu100 !== null) Memory.resourceCpuWindow = { tick: Game.time, net: netCpu100, limit };
        }
        const latest = {
            t: Game.time,
            ver: RUNTIME_PROFILE.version,
            cpu: round(Game.cpu?.getUsed?.() ?? h.cpu, 2), avg: round(h.averageCpu, 2),
            bucket, netCpu100, creeps: h.creeps, pc: h.powerCreeps,
            err: h.errorCount || 0,
            gcl: round(s.gcl, 2),
            gclL: s.gclLevel,
            gpl: round(s.gpl, 2),
            gplL: s.gplLevel,
            phases: pairs(phases),
            roles: pairs(phases.unitRoles),
            rooms: pairs(phases.roomDetails),
            res: pairs(collectResources()),
            srcFull: h.fullSourceContainers,
            srcTotal: h.totalSourceContainers,
        };
        st.rows.push([Game.time, latest.cpu, latest.avg, latest.bucket, latest.creeps, latest.pc, latest.err]);
        if (st.rows.length > MAX_ROWS) st.rows.splice(0, st.rows.length - MAX_ROWS);
        RawMemory.segments[SEGMENT_ID] = JSON.stringify({ v: 1, latest, cols: RING_COLS, rows: st.rows });
    } catch (e) {
        // 遥测写入失败不能影响主循环
    }
}

const HelperTelemetrySegmentApi = { exec, SEGMENT_ID };
global.HelperTelemetrySegment = HelperTelemetrySegmentApi;

export {};
