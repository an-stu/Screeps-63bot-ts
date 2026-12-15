/* eslint-disable max-classes-per-file -- BaseQueue 与 PriorityQueue 共享 wasm 实例，拆文件无收益 */
/**
 * wasm 优先队列（原 modules/algo_wasm_PriorityQueue.case-conflict.js，global.PriorityQueue）。
 *
 * 原始实现来自 Scorpior（v1.1.0），本仓库有改动：
 * 队列元素是带优先级 `k` 的节点对象，数据留在 JS 侧 cache 里，
 * wasm 只维护优先级、下标与堆结构。节点对象复用（NodeCache）以减少 GC。
 *
 * 二进制以 base64 内联在 `src/assets/priorityQueueWasm.ts`（由 scripts/gen-wasm-asset.cjs
 * 生成）：单文件打包不能依赖独立的 Screeps 二进制模块 —— 新分支上没有那个模块，
 * 运行时 require 会在每 tick 抛 `Unknown module`（vlab 实测）。
 */
import { PQNode } from "../types/common";
import { PRIORITY_QUEUE_WASM_BASE64 } from "../assets/priorityQueueWasm";

/** 可复用的节点对象池上限。 */
const NODE_CACHE_MAX = 10000;
const nodeCache: PQNode[] = [];

/** 新建（或复用）一个队列节点。 */
export function NewNode(k: number, x?: number, y?: number, v?: any): PQNode {
    let node: PQNode;
    if (nodeCache.length) {
        node = nodeCache.pop() as PQNode;
    } else {
        node = {} as PQNode;
    }
    node.k = k;
    node.x = x;
    node.y = y;
    node.v = v;
    return node;
}

/** 归还节点到对象池（超过上限直接丢弃）。 */
export function ReclaimNode(node: PQNode): void {
    if (nodeCache.length < NODE_CACHE_MAX) nodeCache.push(node);
}

/** wasm 导出的 C++ 队列接口。 */
interface WasmQueue {
    memory: { buffer: ArrayBuffer };
    init(isMin: number): void;
    push(priority: number, id: number): void;
    pop(): void;
    top(): number;
    get_identifier(pointer: number): number;
    size(): number;
    clear(): void;
    is_empty(): number;
}

/**
 * base64 → 字节数组（Screeps 里没有 Buffer/atob，手写解析）。
 * 每 4 个字符还原 3 字节，忽略 `=` 填充。
 */
function base64ToBytes(base64: string): Uint8Array {
    const table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const clean = base64.replace(/=+$/, "");
    const bytes = new Uint8Array(Math.floor(clean.length * 3 / 4));
    let out = 0;
    let buffer = 0;
    let bits = 0;
    for (let i = 0; i < clean.length; i++) {
        buffer = (buffer << 6) | table.indexOf(clean.charAt(i));
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            bytes[out++] = (buffer >> bits) & 0xff;
        }
    }
    return bytes;
}

// 解析内联二进制并编译成 wasm 模块（全局只做一次）
const wasmModule = new WebAssembly.Module(base64ToBytes(PRIORITY_QUEUE_WASM_BASE64) as any);

/** 队列公共部分：大小 / 清空 / 判空。 */
class BaseQueue {
    protected instance!: WasmQueue;

    /** 队列元素个数。 */
    public size(): number {
        return this.instance.size();
    }

    /** 清空整个队列。 */
    public clear(): void {
        this.instance.clear();
    }

    /** 队列是否为空。 */
    public isEmpty(): boolean {
        return !this.instance.is_empty();
    }
}

/**
 * C++ 优先队列。
 *
 * 最大容量 131072 个元素（2^17）；连续 pop 10 万个元素时比 JS 实现快 80% 以上。
 */
export class PriorityQueue extends BaseQueue {
    /** 节点下标的实际存储（wasm 侧只存下标）。 */
    private cache: (PQNode | undefined)[] = [];

    /**
     * @param isMinRoot true 则 pop() 得到优先级最小的节点，否则最大。
     */
    public constructor(isMinRoot = false) {
        super();
        const imports = {
            env: {
                emscripten_notify_memory_growth() {
                    // wasm 内存增长回调：这里不需要处理。
                },
            },
            wasi_snapshot_preview1: {
                proc_exit: () => { /* 不处理 */ },
            },
        };
        const instance = new WebAssembly.Instance(wasmModule, imports as any).exports as unknown as WasmQueue;
        instance.init(+isMinRoot);

        // 用闭包捕获 instance/cache，避免每次 push/pop 都走属性查找。
        this.instance = instance;

        // 用 defineProperty 隐藏 instance，避免被 for-in / JSON 枚举到。
        Object.defineProperty(this, "instance", { value: instance });
    }

    /** 插入节点（至少包含优先级 k）。 */
    public push(node: PQNode): void {
        try {
            this.instance.push(node.k, this.cache.length);
            this.cache.push(node);
        } catch (e) {
            if (e instanceof TypeError) throw e;
            throw Error(`priorityQueue is full.\n\t Current size is ${this.instance.size()},`
                + ` buffer length is ${this.instance.memory.buffer.byteLength * 2 / 1024}KB.`);
        }
    }

    /** 取出顶端节点，空队列返回 undefined。 */
    public pop(): PQNode | undefined {
        if (this.instance.size() > 0) {
            const pointer = this.instance.top();
            const id = this.instance.get_identifier(pointer);
            const node = this.cache[id];
            this.instance.pop();
            this.cache[id] = undefined;
            return node;
        }
        return undefined;
    }

    /** 查看顶端节点，空队列返回 undefined。 */
    public top(): PQNode | undefined {
        if (this.instance.size() > 0) {
            const pointer = this.instance.top();
            return this.cache[this.instance.get_identifier(pointer)];
        }
        return undefined;
    }

    /** 依次弹出所有节点交给回调，并归还节点到对象池。 */
    public whileNoEmpty(func: (node: PQNode | undefined) => void): void {
        while (!this.isEmpty()) {
            const node = this.pop();
            func(node);
            ReclaimNode(node as PQNode);
        }
    }
}

global.PriorityQueue = PriorityQueue;
global.NewNode = NewNode;
global.ReclaimNode = ReclaimNode;
