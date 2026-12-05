/**
 * 控制台日志格式化（原 modules/helper_consoleLogger.js，global.Logger）。
 *
 * 每条日志渲染为 `[tick] [LEVEL] [Module] message`：
 * 固定宽度标签（&nbsp; 填充）保证多行对齐，等级/资源/数字着色，
 * 动态内容做 HTML 转义。格式化只在真正输出时执行，不占用常态 CPU。
 *
 * 显式 HTML 报表仍走 console.logUnsafe。
 */

const ORIGINAL_CONSOLE_LOG = console.log.bind(console);

type LogLevel = "info" | "warning" | "error";

const LOG_LEVELS: { [level: string]: { label: string; color: string } } = {
    info: { label: "INFO", color: "#34d399" },
    warning: { label: "WARNING", color: "#fbbf24" },
    error: { label: "ERROR", color: "#fb7185" },
};

// 「[WARNING]」= 9 字符；模块标签按 12 字符对齐（用 &nbsp; 填充，控制台不会折叠）
const LEVEL_WIDTH = 9;
const MODULE_WIDTH = 12;
const NUMBER_COLOR = "#7dd3fc";
const PRICE_COLOR = "#fbbf24";
const PRICE_HINT = /price|价格|价位|买价|卖价|成交|利润|margin|cost/i;

const RESOURCE_COLORS: { [resource: string]: string } = {
    energy: "#f7d51d", battery: "#f7d51d", power: "#ef4444", ops: "#c084fc",
    H: "#d1d5db", O: "#d1d5db", U: "#4da7e5", L: "#6cf0a9",
    K: "#da6bf5", Z: "#f7d492", X: "#f9a8d4", G: "#ffffff",
    // 基础商品（T1）
    silicon: "#a3e635", metal: "#94a3b8", biomass: "#22c55e", mist: "#38bdf8",
    // 中间品（T2）
    wire: "#f59e0b", alloy: "#cbd5e1", cell: "#10b981", condensate: "#0ea5e9",
    // 高阶与矿物精炼
    composite: "#8b5cf6", crystal: "#e879f9", liquid: "#06b6d4", ghodium: "#f8fafc",
    utrium_bar: "#60a5fa", lemergium_bar: "#4ade80", keanium_bar: "#e879f9",
    zynthium_bar: "#fcd34d", oxidant: "#fb7185", reductant: "#f472b6", purifier: "#fbbf24",
};

/** 资源名匹配正则的惰性缓存（避免每次输出都重建）。 */
let resourcePattern: RegExp | undefined;

function escapeHtml(value: any): string {
    return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** 把任意日志参数转成文本；Error 保留堆栈。 */
function stringify(value: any): string {
    if (value instanceof Error) return value.stack || String(value);
    if (typeof value == "string") return value;
    if (value === undefined) return "undefined";
    try {
        return typeof value == "object" ? JSON.stringify(value) : String(value);
    } catch (error) {
        return String(value);
    }
}

/** 资源名按长度降序拼成正则，避免 `U` 抢先匹配 `utrium_bar`。 */
function getResourcePattern(): RegExp {
    if (resourcePattern) return resourcePattern;
    const resources = typeof RESOURCES_ALL == "undefined" ? Object.keys(RESOURCE_COLORS) : RESOURCES_ALL.slice();
    resources.sort((a, b) => b.length - a.length);
    resourcePattern = new RegExp("(^|[^A-Za-z0-9_])(" + resources.join("|") + ")(?=$|[^A-Za-z0-9_])", "g");
    return resourcePattern;
}

/**
 * 数字统一着色（固定青色；行情/价格语境用金色）。
 * 边界要求两侧不是字母/数字，避免把房间名（E41S29）拆成三段。
 */
function colorizeNumbers(escapedText: string, priceContext: boolean): string {
    const color = priceContext ? PRICE_COLOR : NUMBER_COLOR;
    return escapedText.replace(/(^|[^A-Za-z0-9_])(-?\d+(?:\.\d+)?)(?=$|[^A-Za-z0-9_])/g,
        (match, prefix, number) => `${prefix}<span style="color:${color};font-weight:600">${number}</span>`);
}

/** 给已知资源名着色（RES_COLOR_MAP 可由业务模块覆盖）。 */
function colorizeResources(escapedText: string): string {
    return escapedText.replace(getResourcePattern(), (match, prefix, resourceType) => {
        const colorMap: { [resource: string]: string } = global.RES_COLOR_MAP || RESOURCE_COLORS;
        const color = colorMap[resourceType] || RESOURCE_COLORS[resourceType] || "#22d3ee";
        return `${prefix}<span style="color:${color};font-weight:600">${resourceType}</span>`;
    });
}

/** 根据文本关键词猜测日志等级（兼容历史 console.log 调用）。 */
function inferLevel(text: string): LogLevel {
    const normalized = text.toLowerCase();
    if (/\b(error|exception|failed?|invalid)\b/.test(normalized) || /报错|错误|失败/.test(text)) return "error";
    if (/\b(warn(?:ing)?|cannot|disabled|full)\b/.test(normalized) || /警告|不足|不是你|满了/.test(text)) return "warning";
    return "info";
}

/** 用 &nbsp; 把标签补到固定可见宽度，控制台里多行日志的正文才能对齐。 */
function padHtml(html: string, width: number): string {
    const visible = html.replace(/<[^>]*>/g, "").length;
    return html + "&nbsp;".repeat(Math.max(0, width - visible));
}

function emit(level: LogLevel, tag: string, args: any[]): void {
    const text = args.map(stringify).join(" ");
    const definition = LOG_LEVELS[level] || LOG_LEVELS.info;
    // 控制台不支持 HTML 时退化为纯文本，避免输出标签。
    if (typeof console.logUnsafe != "function") {
        ORIGINAL_CONSOLE_LOG(`[${definition.label}]`, tag, text);
        return;
    }
    const priceContext = PRICE_HINT.test(text) || tag == "Market" || tag == "Price";
    const body = colorizeResources(colorizeNumbers(escapeHtml(text), priceContext)).replace(/\n/g, "<br>");
    const levelTag = padHtml(`[${definition.label}]`, LEVEL_WIDTH);
    const moduleTag = padHtml(`[${tag}]`, MODULE_WIDTH);
    console.logUnsafe(`<span style="color:#64748b">[${Game.time}]</span> `
        + `<b style="color:${definition.color}">${levelTag}</b> `
        + `<span style="color:#93c5fd;font-weight:600">${moduleTag}</span> `
        + `<span style="color:#e5e7eb">${body}</span>`);
}

const LoggerApi = {
    info(tag: string, ...args: any[]): void { emit("info", tag, args); },
    warning(tag: string, ...args: any[]): void { emit("warning", tag, args); },
    warn(tag: string, ...args: any[]): void { emit("warning", tag, args); },
    error(tag: string, ...args: any[]): void { emit("error", tag, args); },
    /** 自动判定级别：用于把历史 console.log 原样接管的场景。 */
    log(tag: string, ...args: any[]): void { emit(inferLevel(args.map(stringify).join(" ")), tag, args); },
    /** 直接输出 HTML（报表/图表）。 */
    rawHtml(html: string): void {
        if (typeof console.logUnsafe == "function") console.logUnsafe(html);
        else ORIGINAL_CONSOLE_LOG(String(html).replace(/<[^>]*>/g, " ").replace(/\s+/g, " "));
    },
    originalLog: ORIGINAL_CONSOLE_LOG,
};

global.Logger = LoggerApi;

// 接管控制台：游戏里所有 console.log 都走统一格式。
console.log = (...args: any[]) => emit(inferLevel(args.map(stringify).join(" ")), "General", args);

export { LoggerApi };
