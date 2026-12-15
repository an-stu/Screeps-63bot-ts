/**
 * CPU 遥测与账户级 CPU unlock 续订（原 modules/helper_cpuUsed.js）。
 *
 * 三块职责：
 *  1. 逐 tick 环形采样（cpu/bucket），供 `show()` 画曲线；
 *  2. 长期统计：逐 tick 汇总到 Memory.cpuTelemetry（内存里每 tick 都要序列化，
 *     所以桶数有上限，见 longTermMaxBuckets 的注释）；
 *  3. 模块级 profile：按阶段/角色/房间拆分，由 recordProfile 记录。
 *
 * 另有 renewAccountUnlock：在 shard3 自动消耗账户 CPU unlock 资源续订，
 * 用 Memory.cpuUnlockRenewal 做状态机与“先落锁再调用”的防重复扣费。
 */

/**
 * CPU 曲线 HTML 报表。
 *
 * 输出的是可在游戏控制台渲染的 HTML（依赖 logUnsafe 与页面上的 echarts），
 * 只在用户手动调用 `HelperCpuUsed.show()` 时生成。
 */
const cpuEcharts = (divName: string, data: number[], data2: number[]): string => {
    return `
<div id="${divName}" style="height: 400px;width:1200px;color:#000"/>
<script>
eval($.ajax({url:"https://fastly.jsdelivr.net/npm/echarts@5/dist/echarts.min.js",async:false}).responseText);
function showCpuUsed(divName,data,data2){
var chartDom = document.getElementById(divName);
var myChart = echarts.init(chartDom, 'dark');

data = data.map(e=>e>0?e:0);
if(data[0]>data[data.length-1]*1.3){
    data = data.slice(1);
    data2 = data2.slice(1);
}

var option = {
  xAxis: {
    type: 'category'
  },
  yAxis: {
    type: 'value'
  },
  tooltip: {
    trigger: 'axis',
    axisPointer: {
      type: 'cross',
      animation: false
    }
  },
  yAxis: [
    {
      name: 'cpuUsed',
      type: 'value'
    },
    {
      name: 'bucket',
      max: 10000,
      min:0,
      type: 'value'
    }
  ],
  dataZoom: [
    {
      show: true
    }
  ],
  animation:false,
  series: [
    {
      data: data,
      type: 'line'
    },
    {
      data: data2,
      yAxisIndex: 1,
      type: 'line'
    }
  ]
};

option.backgroundColor= '#2b2b2b';
myChart.setOption(option);
};
var data = ${JSON.stringify(data)};
var data2 = ${JSON.stringify(data2)};
showCpuUsed('${divName}',data,data2)
</script>
`.replace(/[\r\n]/g, "");
};

/** HelperCpuUsed 的对外接口。 */
interface HelperCpuUsedApi {
    /** 采样间隔（tick）。 */
    sampleInterval: number;
    /** 环形缓冲容量。 */
    maxSamples: number;
    /** 长期统计的桶宽（tick）。 */
    longTermBucketTicks: number;
    /** 长期统计保留的桶数上限。 */
    longTermMaxBuckets: number;
    cpu: number[];
    bucket: number[];
    cursor: number;
    size: number;

    /** 是否到采样 tick（可用 offset 错峰）。 */
    shouldRun(interval: number, offset?: number): boolean;
    /** 按时间顺序展开环形缓冲。 */
    series(data: number[]): number[];
    /** 最近 count 个采样的均值。 */
    average(data: number[], count?: number): number;
    /** 记录一个 tick 的 CPU 到长期统计。 */
    recordLongTerm(cpu: number): void;
    /** 长期统计摘要（含最近 1000/10000 tick）。 */
    longTermSummary(): {
        startTick?: number;
        samples?: number;
        average?: number;
        min?: number;
        max?: number;
        overLimit?: number;
        bucketDelta?: number;
        last1000?: { samples: number; average: number; max: number; overLimit: number };
        last10000?: { samples: number; average: number; max: number; overLimit: number };
    };
    /** 记录模块级 profile（阶段/角色/房间耗时）。 */
    recordProfile(profile: any): void;
    /** 模块级 profile 摘要。 */
    profileSummary(): any;
    /** 账户 CPU unlock 续订状态机。 */
    renewAccountUnlock(): CpuUnlockRenewal;
    /** 输出 CPU 曲线（HTML）或在控制台打印简要统计。 */
    show(): void;
    /** 每 tick 采样。 */
    exec(): void;
}

const HelperCpuUsedApi: HelperCpuUsedApi = {
    sampleInterval: 5,
    maxSamples: 600,
    longTermBucketTicks: 100,
    // 50 桶 = 最近 5000 tick 的趋势足以判断收支方向；100 桶会让
    // Memory.cpuTelemetry 多占 ~5KB，而整份 Memory 每 tick 都要序列化。
    longTermMaxBuckets: 50,
    cpu: new Array(600),
    bucket: new Array(600),
    cursor: 0,
    size: 0,

    shouldRun(interval: number, offset = 0): boolean {
        return (Game.time + offset) % interval === 0;
    },

    series(data: number[]): number[] {
        if (this.size < this.maxSamples) return data.slice(0, this.size);
        return data.slice(this.cursor).concat(data.slice(0, this.cursor));
    },

    average(data: number[], count = 20): number {
        const samples = Math.min(count, this.size);
        if (!samples) return 0;
        let total = 0;
        for (let i = 0; i < samples; i++) {
            const index = (this.cursor - 1 - i + this.maxSamples) % this.maxSamples;
            total += data[index] || 0;
        }
        return total / samples;
    },

    recordLongTerm(cpu: number): void {
        let telemetry = Memory.cpuTelemetry;
        if (!telemetry || telemetry.version !== 1) {
            telemetry = Memory.cpuTelemetry = {
                version: 1,
                startTick: Game.time,
                lastTick: 0,
                samples: 0,
                sum: 0,
                min: cpu,
                max: cpu,
                overLimit: 0,
                bucketStart: Game.cpu.bucket,
                bucketEnd: Game.cpu.bucket,
                buckets: [],
            };
        }
        if (telemetry.lastTick === Game.time) return;
        telemetry.lastTick = Game.time;
        telemetry.samples++;
        telemetry.sum += cpu;
        telemetry.min = Math.min(telemetry.min, cpu);
        telemetry.max = Math.max(telemetry.max, cpu);
        if (cpu > Game.cpu.limit) telemetry.overLimit++;
        telemetry.bucketEnd = Game.cpu.bucket;

        const id = Math.floor(Game.time / this.longTermBucketTicks);
        let bucket: CpuBucket | undefined = telemetry.buckets[telemetry.buckets.length - 1];
        if (!bucket || bucket.id !== id) {
            bucket = { id, samples: 0, sum: 0, max: 0, overLimit: 0 };
            telemetry.buckets.push(bucket);
            // 一次裁到位：只 shift 一个永远收敛不回上限（历史遗留数据曾卡在 100 桶）。
            if (telemetry.buckets.length > this.longTermMaxBuckets) {
                telemetry.buckets.splice(0, telemetry.buckets.length - this.longTermMaxBuckets);
            }
        }
        bucket.samples++;
        bucket.sum += cpu;
        bucket.max = Math.max(bucket.max, cpu);
        if (cpu > Game.cpu.limit) bucket.overLimit++;
    },

    longTermSummary() {
        const telemetry = Memory.cpuTelemetry;
        if (!telemetry || !telemetry.samples) return {};
        const aggregate = (count: number) => {
            let samples = 0;
            let sum = 0;
            let max = 0;
            let overLimit = 0;
            for (let index = telemetry.buckets.length - 1; index >= 0 && samples < count; index--) {
                const bucket = telemetry.buckets[index];
                samples += bucket.samples;
                sum += bucket.sum;
                max = Math.max(max, bucket.max);
                overLimit += bucket.overLimit;
            }
            return { samples, average: samples ? sum / samples : 0, max, overLimit };
        };
        return {
            startTick: telemetry.startTick,
            samples: telemetry.samples,
            average: telemetry.sum / telemetry.samples,
            min: telemetry.min,
            max: telemetry.max,
            overLimit: telemetry.overLimit,
            bucketDelta: telemetry.bucketEnd - telemetry.bucketStart,
            last1000: aggregate(1000),
            last10000: aggregate(10000),
        };
    },

    recordProfile(profile: any): void {
        if (!profile) return;
        let telemetry = Memory.cpuModuleTelemetry;
        if (!telemetry || telemetry.version !== 1) {
            telemetry = Memory.cpuModuleTelemetry = {
                version: 1, startTick: Game.time, lastTick: 0, samples: 0,
                lastRoomPrune: 0, phases: {}, roles: {}, rooms: {},
            };
        }
        if (telemetry.lastTick === Game.time) return;
        telemetry.lastTick = Game.time;
        telemetry.samples++;
        const add = (target: { [key: string]: CpuStat }, key: string, value: any): void => {
            if (typeof value != "number" || !Number.isFinite(value)) return;
            const item = (target[key] = target[key] || { sum: 0, max: 0, samples: 0 });
            item.sum += value;
            item.max = Math.max(item.max, value);
            item.samples++;
            item.last = value;
        };
        for (const key of ["init", "registration", "commands", "rooms", "flagStrategies", "unitTasks", "optional", "afterWork"]) {
            add(telemetry.phases, key, profile[key]);
        }
        for (const key in profile.unitRoles || {}) add(telemetry.roles, key, profile.unitRoles[key]);

        // Observer 视野会让不同 high-way 房间每 tick 轮换可见；把这些一次性计时
        // 全存进 Memory 只会让看板更乱。自有房才长期可见，也才有可优化的管理 CPU。
        for (const key in profile.roomDetails || {}) {
            const room = Game.rooms && Game.rooms[key];
            if (room && room.my) add(telemetry.rooms, key, profile.roomDetails[key]);
        }
        if (Game.time - (telemetry.lastRoomPrune || 0) >= 1000) {
            for (const key in telemetry.rooms) {
                const room = Game.rooms && Game.rooms[key];
                if (!room || !room.my) delete telemetry.rooms[key];
            }
            telemetry.lastRoomPrune = Game.time;
        }
    },

    profileSummary() {
        const telemetry = Memory.cpuModuleTelemetry;
        if (!telemetry || !telemetry.samples) return {};
        const summarize = (source: { [key: string]: CpuStat }) => {
            const output: { [key: string]: { average: number; max: number; last: number | undefined; samples: number } } = {};
            for (const key in source) {
                const item = source[key];
                output[key] = { average: item.sum / item.samples, max: item.max, last: item.last, samples: item.samples };
            }
            return output;
        };
        return {
            startTick: telemetry.startTick,
            lastTick: telemetry.lastTick,
            samples: telemetry.samples,
            phases: summarize(telemetry.phases),
            roles: summarize(telemetry.roles),
            rooms: summarize(telemetry.rooms),
        };
    },

    /**
     * 账户 CPU unlock 自动续订。
     *
     * 只在 shard3 生效（那是唯一需要长期付 CPU 的片）。状态机与“先落锁再调用”
     * 的顺序用于防止进程在 API 成功后、结果落盘前被重启导致重复扣费。
     */
    renewAccountUnlock(): CpuUnlockRenewal {
        const hour = 60 * 60 * 1000;
        const day = 24 * hour;
        const threeDays = 3 * day;

        let diagnostic = Memory.cpuUnlockRenewal;
        if (!diagnostic || typeof diagnostic !== "object" || Array.isArray(diagnostic)) {
            diagnostic = Memory.cpuUnlockRenewal = {
                checkedAt: null,
                expiresAt: null,
                stock: 0,
                state: "idle",
                lastAttemptAt: null,
                lastSuccessAt: null,
                result: null,
            };
        } else {
            // 只保留原始类型字段：这个诊断对象绝不能携带凭据之类的任意值。
            for (const key in diagnostic) {
                if (key !== "checkedAt" && key !== "expiresAt" && key !== "stock" && key !== "state"
                    && key !== "lastAttemptAt" && key !== "lastSuccessAt" && key !== "result") {
                    delete (diagnostic as any)[key];
                }
            }
            if (!Number.isFinite(diagnostic.checkedAt)) diagnostic.checkedAt = null;
            if (!Number.isFinite(diagnostic.expiresAt)) diagnostic.expiresAt = null;
            if (!Number.isFinite(diagnostic.stock) || diagnostic.stock < 0) diagnostic.stock = 0;
            if (!Number.isFinite(diagnostic.lastAttemptAt)) diagnostic.lastAttemptAt = null;
            if (!Number.isFinite(diagnostic.lastSuccessAt)) diagnostic.lastSuccessAt = null;
            if (!Number.isFinite(diagnostic.result) && diagnostic.result !== "exception" && diagnostic.result !== "unknown") {
                diagnostic.result = null;
            }
            const state = diagnostic.state;
            if (state !== "idle" && state !== "disabled" && state !== "wrong_shard" && state !== "unsupported"
                && state !== "pending" && state !== "subscription" && state !== "not_due" && state !== "no_stock"
                && state !== "cooldown" && state !== "retry_wait" && state !== "failed" && state !== "renewed") {
                diagnostic.state = "idle";
            }
        }

        if (!Game.shard || Game.shard.name !== "shard3" || Game.shard.ptr) {
            diagnostic.state = "wrong_shard";
            return diagnostic;
        }
        if (Memory.autoCpuUnlock === false) {
            if (diagnostic.state !== "pending") diagnostic.state = "disabled";
            return diagnostic;
        }

        const now = Date.now();
        if (!Number.isFinite(now)) {
            diagnostic.state = "unsupported";
            return diagnostic;
        }
        if (diagnostic.checkedAt !== null && now - diagnostic.checkedAt < hour) return diagnostic;

        // 上次调用可能已成功但结果未落盘：此时绝不能再冒重复扣费的风险。
        if (diagnostic.state === "pending") return diagnostic;

        diagnostic.checkedAt = now;
        const cpu = Game.cpu;
        if (!cpu || typeof cpu.unlock !== "function" || typeof cpu.unlocked !== "boolean") {
            diagnostic.state = "unsupported";
            return diagnostic;
        }

        const resourceKey = typeof RESOURCE_CPU_UNLOCK !== "undefined" ? RESOURCE_CPU_UNLOCK : "cpuUnlock";
        const rawStock = Game.resources && Game.resources[resourceKey];
        const stock = typeof rawStock === "number" && Number.isFinite(rawStock) ? rawStock : 0;
        diagnostic.stock = Math.max(0, stock);

        const unlockTime = cpu.unlockedTime;
        const hasExpiry = typeof unlockTime === "number" && Number.isFinite(unlockTime);
        diagnostic.expiresAt = hasExpiry ? (unlockTime as number) : null;
        if (cpu.unlocked === true && !hasExpiry) {
            diagnostic.state = "subscription";
            return diagnostic;
        }

        const expired = cpu.unlocked === false && !hasExpiry;
        if (!expired && (!hasExpiry || (unlockTime as number) >= now + threeDays)) {
            diagnostic.state = "not_due";
            return diagnostic;
        }

        if (stock < 1) {
            diagnostic.state = "no_stock";
            return diagnostic;
        }

        if (diagnostic.lastSuccessAt !== null
            && (now < diagnostic.lastSuccessAt || now - diagnostic.lastSuccessAt < day)) {
            diagnostic.state = "cooldown";
            return diagnostic;
        }
        const retryDelay = diagnostic.result === "exception" || diagnostic.result === "unknown" ? day : hour;
        if (diagnostic.lastAttemptAt !== null
            && (now < diagnostic.lastAttemptAt || now - diagnostic.lastAttemptAt < retryDelay)) {
            diagnostic.state = "retry_wait";
            return diagnostic;
        }

        // 先落锁再调用可消费资源的 API：即使中途重启，也只会留下保守的 pending 记录。
        diagnostic.lastAttemptAt = now;
        diagnostic.state = "pending";
        diagnostic.result = null;

        let result: any;
        try {
            result = cpu.unlock();
        } catch (error) {
            diagnostic.state = "failed";
            diagnostic.result = "exception";
            return diagnostic;
        }

        const ok = typeof OK !== "undefined" ? OK : 0;
        diagnostic.result = typeof result === "number" && Number.isFinite(result) ? result : "unknown";
        if (result === ok) {
            diagnostic.lastSuccessAt = now;
            diagnostic.state = "renewed";
        } else {
            diagnostic.state = "failed";
        }
        return diagnostic;
    },

    show(): void {
        const output = cpuEcharts(String(Game.time), this.series(this.cpu), this.series(this.bucket));
        if (typeof console.logUnsafe == "function") console.logUnsafe(output);
        else Logger.log("CPU", "CPU samples: " + this.size + ", average: " + this.average(this.cpu, this.size).toFixed(2));
    },

    exec(): void {
        if (!this.shouldRun(this.sampleInterval)) return;
        this.cpu[this.cursor] = Game.cpu.getUsed();
        this.bucket[this.cursor] = Game.cpu.bucket;
        this.cursor = (this.cursor + 1) % this.maxSamples;
        this.size = Math.min(this.size + 1, this.maxSamples);
    },
};

global.cpuEcharts = cpuEcharts;
global.HelperCpuUsed = HelperCpuUsedApi;

export { HelperCpuUsedApi, cpuEcharts };
