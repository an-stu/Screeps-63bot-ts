/**
 * 控制台看板（原 modules/helper_consoleDashboard.js，global.ConsoleDashboard）。
 *
 * 只在手动调用时执行，不进入 tick 循环：
 *   dash()          // 自有房总览
 *   dash("E49S31")  // 单房：资源、角色、任务
 *
 * 输出 HTML（依赖 logUnsafe）；不支持时退化为纯文本。
 */
/** 调色板。 */
const COLORS: { [tone: string]: string } = {
    bg: "#111827", panel: "#182235", line: "#334155", text: "#e5e7eb",
    dim: "#94a3b8", good: "#34d399", warn: "#fbbf24", bad: "#fb7185",
    blue: "#60a5fa", purple: "#c084fc", cyan: "#22d3ee",
};

/** 表格/单元格内联样式。 */
const style = {
    table: `border-collapse:collapse;background:${COLORS.bg};color:${COLORS.text};font:12px/1.35 monospace;min-width:980px`,
    th: `padding:5px 8px;border:1px solid ${COLORS.line};background:${COLORS.panel};color:${COLORS.cyan};text-align:right`,
    td: `padding:4px 8px;border:1px solid ${COLORS.line};text-align:right;white-space:nowrap`,
    left: `padding:4px 8px;border:1px solid ${COLORS.line};text-align:left;white-space:nowrap`,
};

/** HTML 转义；undefined 显示为 "-"。 */
function escapeHtml(value: any): string {
    return String(value === undefined ? "-" : value)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** 大数字缩写：1.2M / 34.5k / 原值。 */
function formatNumber(value: any): string {
    value = Number(value || 0);
    if (Math.abs(value) >= 1000000) return (value / 1000000).toFixed(2) + "M";
    if (Math.abs(value) >= 1000) return (value / 1000).toFixed(1) + "k";
    return String(Math.round(value * 100) / 100);
}

/** 着色文本。 */
function color(value: any, tone: string): string {
    return `<span style="color:${COLORS[tone] || tone}">${escapeHtml(value)}</span>`;
}

// Screeps 控制台 HTML 走 innerHTML，内嵌 <script> 不会执行；详情统一用原生
// <details>/<summary> 展开，不依赖任何 JS。
function disclosure(summaryHtml: string, titleText: string, contentHtml: string, width = 420): string {
    return `<details style="display:inline-block;vertical-align:top;max-width:100%">`
        + `<summary style="cursor:pointer" title="${escapeHtml(titleText)}">${summaryHtml}</summary>`
        + `<div style="padding:4px 0;white-space:normal;max-width:${width}px">${contentHtml}</div></details>`;
}

/** 10 格进度条。 */
function bar(value: number, max: number, tone = "good"): string {
    const ratio = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
    const width = Math.round(ratio * 10);
    return `<span style="color:${COLORS[tone]}">${"█".repeat(width)}</span><span style="color:${COLORS.line}">${"░".repeat(10 - width)}</span>`;
}

/** storage/terminal/factory 中某资源的总量。 */
function sumStore(room: Room, resourceType: string): number {
    let total = 0;
    for (const object of [room.storage, room.terminal, room.factory]) {
        if (object) total += (object.store as any).getUsedCapacity(resourceType) || 0;
    }
    return total;
}

/** 归属某房间的 creep。 */
function unitsForRoom(roomName: string): Creep[] {
    return Object.values(Game.creeps).filter(creep => creep.memory.roomName === roomName);
}

/** 按 keyFn 分组计数。 */
function aggregate(units: Creep[], keyFn: (unit: Creep) => string | undefined): { [key: string]: number } {
    const output: { [key: string]: number } = {};
    for (const unit of units) {
        const key = keyFn(unit) || "idle";
        output[key] = (output[key] || 0) + 1;
    }
    return output;
}

/** 计数 map -> 带颜色的 “k v” 列表。 */
function pairs(map: { [key: string]: number }): string {
    return Object.keys(map).sort((a, b) => map[b] - map[a] || a.localeCompare(b))
        .map(key => `${escapeHtml(key)} ${color(map[key], "blue")}`).join(" &nbsp; ");
}

/** 计数 map -> “k:v” 纯文本列表。 */
function plainPairs(map: { [key: string]: number }): string {
    return Object.keys(map).sort((a, b) => map[b] - map[a] || a.localeCompare(b))
        .map(key => `${key}:${map[key]}`).join(", ");
}

/** 取 creep 当前任务的 taskName。 */
function taskName(unit: Creep): string {
    const tasks = unit.memory.tasks || [];
    const task = tasks[tasks.length - 1];
    return (task && task.taskName) || "idle";
}

/** storage/terminal/factory 的资源合并（按 store 的自身键）。 */
function roomResources(room: Room): { [resource: string]: number } {
    const resources: { [resource: string]: number } = {};
    for (const object of [room.storage, room.terminal, room.factory]) {
        if (!object) continue;
        // Store 原型带有可枚举的辅助方法，own keys 才是真实资源类型。
        for (const resourceType of Object.keys(object.store)) {
            resources[resourceType] = (resources[resourceType] || 0) + (object.store as any)[resourceType];
        }
    }
    return resources;
}

/** 看板页头：tick/CPU/长期均值/bucket/creep 数/错误数。 */
function header(title: string): string {
    const health = Memory.codeHealth || {};
    const average = Number(health.averageCpu || 0);
    // 按需计算，不再依赖 Memory.codeHealth.cpuLongTerm 的持久副本
    const longTerm: any = HelperCpuUsed.longTermSummary() || {};
    const avgTone = average <= Game.cpu.limit ? "good" : average <= Game.cpu.limit * 1.2 ? "warn" : "bad";
    return `<div style="background:${COLORS.bg};color:${COLORS.text};padding:8px 10px;border:1px solid ${COLORS.line};font:12px/1.5 monospace">`
        + `<b style="color:${COLORS.cyan};font-size:14px">▣ ${escapeHtml(title)}</b> &nbsp; tick ${Game.time}`
        + ` &nbsp; CPU ${color(Game.cpu.getUsed().toFixed(2), "blue")}/${Game.cpu.limit}`
        + ` &nbsp; avg ${color(average.toFixed(2), avgTone)}`
        + (longTerm.last1000 ? ` &nbsp; ~1k ${color(Number(longTerm.last1000.average).toFixed(2), longTerm.last1000.average <= Game.cpu.limit ? "good" : "warn")}` : "")
        + (longTerm.last10000 ? ` &nbsp; ~10k ${color(Number(longTerm.last10000.average).toFixed(2), longTerm.last10000.average <= Game.cpu.limit ? "good" : "warn")}` : "")
        + ` &nbsp; bucket ${color(Game.cpu.bucket, Game.cpu.bucket >= 6000 ? "good" : "warn")}`
        + ` &nbsp; creeps ${Object.keys(Game.creeps).length}`
        + ` &nbsp; PC ${Object.values(Game.powerCreeps).filter(pc => pc.ticksToLive).length}`
        + ` &nbsp; errors <span title="last error tick: ${escapeHtml(health.lastErrorTick || "none")}">${color(health.errorCount || 0, health.lastErrorTick && health.lastErrorTick > Game.time - 20 ? "bad" : "good")}</span></div>`;
}

/** 模块/功能开关状态（悬浮显示）。 */
function moduleStatus(): string {
    const profile: any = global.RUNTIME_PROFILE || {};
    const features = Object.keys(global.CPU_FEATURES || {});
    const enabled = features.filter(name => isCpuFeatureEnabled(name));
    const dormant = features.filter(name => !isCpuFeatureEnabled(name));
    const content = `<div>uploaded ${color(profile.uploadedModules || "-", "blue")} · restored snapshot ${color(profile.restoredSnapshotModules || "-", "good")}</div>`
        + `<div>enabled: ${escapeHtml(enabled.join(", ") || "none")}</div>`
        + `<div style="color:${COLORS.dim}">dormant: ${escapeHtml(dormant.join(", ") || "none")}</div>`
        + `<div style="color:${COLORS.warn}">excluded: ${escapeHtml((profile.intentionallyExcluded || []).join(", ") || "none")}</div>`;
    return `<details style="background:${COLORS.panel};color:${COLORS.text};border:1px solid ${COLORS.line};padding:5px 8px;font:12px/1.5 monospace;max-width:900px">`
        + `<summary style="cursor:pointer;color:${COLORS.cyan}">Modules &amp; feature gates</summary><div style="padding-top:4px">${content}</div></details>`;
}

/** 自有房总览表。 */
function overview(): string {
    // 旧实现只取过 97-tick 快照，容易撞上寻路尖峰；这里用持久化聚合的均值。
    const profile = (HelperCpuUsed.profileSummary() || {}).rooms || {};
    const rooms = Object.values(Game.rooms).filter(room => room.controller && room.controller.my)
        .sort((a, b) => a.name.localeCompare(b.name));
    const rows = rooms.map(room => {
        const units = unitsForRoom(room.name);
        const hostiles = room.find(FIND_HOSTILE_CREEPS).length;
        const controller = room.controller as StructureController;
        const rclProgress = controller.level === 8 ? 100 : controller.progress / controller.progressTotal * 100;
        const storageUsed = room.storage ? room.storage.store.getUsedCapacity() : 0;
        const storageCap = room.storage ? room.storage.store.getCapacity() : 0;
        const tone = hostiles ? "bad" : room.energyAvailable < room.energyCapacityAvailable * 0.25 ? "warn" : "good";
        const roles = aggregate(units, unit => unit.memory.role || "unknown");
        const tasks = aggregate(units, taskName);
        const hover = `Terminal ${formatNumber(room.terminal && room.terminal.store.getUsedCapacity())} | Power ${formatNumber(sumStore(room, RESOURCE_POWER))} | OPS ${formatNumber(sumStore(room, RESOURCE_OPS))} | Roles ${plainPairs(roles)} | Tasks ${plainPairs(tasks)}`;
        return `<tr>`
            + `<td style="${style.left};color:${COLORS[tone]}">${disclosure(`<b>${escapeHtml(room.name)}</b>`, hover, `<div style="color:${COLORS.dim}">${escapeHtml(hover)}</div>`, 420)}</td>`
            + `<td style="${style.td}">${controller.level} ${bar(rclProgress, 100, "purple")}</td>`
            + `<td style="${style.td}">${formatNumber(room.energyAvailable)}/${formatNumber(room.energyCapacityAvailable)}</td>`
            + `<td style="${style.td}">${formatNumber(sumStore(room, RESOURCE_ENERGY))}</td>`
            + `<td style="${style.td}">${formatNumber(storageUsed)}/${formatNumber(storageCap)}</td>`
            + `<td style="${style.td}">${units.length} <span style="color:${COLORS.dim}">(+${units.filter(unit => unit.spawning).length})</span></td>`
            + `<td style="${style.td};color:${hostiles ? COLORS.bad : COLORS.good}">${hostiles}</td>`
            + `<td style="${style.td}">${profile[room.name] === undefined ? "-" : Number(profile[room.name].average).toFixed(3)}</td>`
            + `</tr>`;
    }).join("");
    const table = `<table style="${style.table};min-width:760px"><thead><tr>`
        + ["Room", "RCL", "Hive energy", "Total energy", "Storage", "Creeps (+spawn)", "Hostiles", "avg profile CPU"]
            .map((name, index) => `<th style="${index ? style.th : style.th + ";text-align:left"}">${name}</th>`).join("")
        + `</tr></thead><tbody>${rows}</tbody></table>`;
    return header("Screeps Room Dashboard") + table + moduleStatus()
        + `<div style="color:${COLORS.dim};font:11px monospace">click a room name or Modules for details · detail: dash("ROOM") · profile CPU is the persisted sampled average</div>`;
}

/** 单房详情：资源表 + creep 任务表。 */
function roomDetail(roomName: string): string {
    const room = Game.rooms[roomName];
    if (!room) return header("Room Detail") + `<div style="color:${COLORS.bad}">No vision for ${escapeHtml(roomName)}</div>`;
    const units = unitsForRoom(roomName);
    const roles = aggregate(units, unit => unit.memory.role || "unknown");
    const tasks = aggregate(units, taskName);
    const resources = roomResources(room);
    const resourceRows = Object.keys(resources).sort((a, b) => resources[b] - resources[a])
        .map(resourceType => `<tr><td style="${style.left}">${escapeHtml(resourceType)}</td><td style="${style.td};color:${COLORS.good}">${formatNumber(resources[resourceType])}</td></tr>`).join("");
    const unitRows = units.sort((a, b) => (a.memory.role || "").localeCompare(b.memory.role || "") || a.name.localeCompare(b.name))
        .map(unit => {
            const current: any = (unit.memory.tasks || []).slice(-1)[0] || {};
            const ttlTone = unit.spawning || (unit.ticksToLive as number) > 250 ? "good" : (unit.ticksToLive as number) > 80 ? "warn" : "bad";
            const target = current.roomName || current.flagName || current.id || "-";
            const shortTarget = target.length > 16 ? target.slice(0, 13) + "…" : target;
            const taskDetail = `room ${current.roomName || "-"} · id ${current.id || "-"} · pos ${current.x === undefined ? "-" : current.x + "," + current.y} · register ${current.regFun || "-"}`;
            return `<tr><td style="${style.left}">${escapeHtml(unit.name)}</td>`
                + `<td style="${style.left}">${escapeHtml(unit.memory.role || "unknown")}</td>`
                + `<td style="${style.td}">${color(unit.spawning ? "spawn" : unit.ticksToLive, ttlTone)}</td>`
                + `<td style="${style.left}">${disclosure(escapeHtml(current.taskName || "idle"), taskDetail, `<div style="color:${COLORS.dim}">${escapeHtml(taskDetail)}</div>`, 460)}</td>`
                + `<td style="${style.left}">${escapeHtml(shortTarget)}</td>`
                + `<td style="${style.td}">${formatNumber(unit.store.getUsedCapacity())}/${formatNumber(unit.store.getCapacity())}</td></tr>`;
        }).join("");
    const controller = room.controller;
    const summary = `<table style="${style.table};min-width:760px"><tbody>`
        + `<tr><th style="${style.th};text-align:left">Room</th><td style="${style.left}">${room.name}</td><th style="${style.th}">RCL</th><td style="${style.td}">${controller ? controller.level : "-"}</td><th style="${style.th}">Hostiles</th><td style="${style.td}">${room.find(FIND_HOSTILE_CREEPS).length}</td></tr>`
        + `<tr><th style="${style.th};text-align:left">Roles</th><td style="${style.left}" colspan="5">${pairs(roles) || "-"}</td></tr>`
        + `<tr><th style="${style.th};text-align:left">Current tasks</th><td style="${style.left}" colspan="5">${pairs(tasks) || "-"}</td></tr>`
        + `</tbody></table>`;
    const resourceTable = `<table style="${style.table};min-width:420px"><thead><tr><th style="${style.th};text-align:left">Resource</th><th style="${style.th}">Amount</th></tr></thead><tbody>${resourceRows || `<tr><td style="${style.left}">empty</td><td style="${style.td}">0</td></tr>`}</tbody></table>`;
    const unitTable = `<table style="${style.table};min-width:880px"><thead><tr>`
        + ["Creep", "Role", "TTL", "Current task", "Target", "Store"].map((name, index) => `<th style="${index < 2 || index === 3 || index === 4 ? style.th + ";text-align:left" : style.th}">${name}</th>`).join("")
        + `</tr></thead><tbody>${unitRows || `<tr><td style="${style.left}" colspan="6">no creeps assigned to this room</td></tr>`}</tbody></table>`;
    const sectionStyle = `background:${COLORS.panel};color:${COLORS.cyan};border:1px solid ${COLORS.line};padding:5px 8px;font:12px monospace;max-width:880px`;
    const collapsibleTasks = `<details style="${sectionStyle}"><summary style="cursor:pointer">Creep task details (${units.length})</summary>${unitTable}</details>`;
    const collapsibleResources = `<details style="${sectionStyle}"><summary style="cursor:pointer">Resource details (${Object.keys(resources).length} types)</summary>${resourceTable}</details>`;
    return header(`Room ${roomName}`) + summary + collapsibleTasks + collapsibleResources
        + `<div style="color:${COLORS.dim};font:11px monospace">click a task or section to expand · overview: dash()</div>`;
}

const dashboard = {
    /** 渲染看板：无参=总览，带房间名=单房详情。 */
    show(roomName?: string): string {
        const output = roomName ? roomDetail(roomName) : overview();
        // 自从 Screeps 控制台安全更新后 console.log 会转义 HTML，
        // 所有动态内容都已在上面转义，这里走显式 rich output API。
        if (typeof console.logUnsafe == "function") console.logUnsafe(output);
        else Logger.log("Console", output.replace(/<[^>]*>/g, " ").replace(/\s+/g, " "));
        return `dashboard rendered${roomName ? ": " + roomName : ""}`;
    },
};

global.ConsoleDashboard = dashboard;

/** 控制台入口：dash() / dash("W1N1")。 */
const dash = (roomName?: string): string => dashboard.show(roomName);
(dash as any).help = 'Use dash() for overview or dash("W31N55") for one room; square brackets do not call the function.';
global.dash = dash;

export {};
