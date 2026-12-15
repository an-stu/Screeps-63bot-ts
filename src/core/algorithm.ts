/**
 * 基础算法（原 modules/algo_algorithm.js）。
 *
 * - UnionFind：并查集，用于房间/任务分组；
 * - bipartiteGraphMatching：二分图最大匹配（匈牙利算法），
 *   用于把 creep 和任务按边的可行性配对。
 */

/** 并查集。注意：必须先调用 init() 才能使用 find/union。 */
export class UnionFind {
    public size: number;
    /** 父节点数组，init() 后填充。 */
    public parent?: number[];

    public constructor(size: number) {
        this.size = size;
    }

    /** 初始化父节点为自身。 */
    public init(): void {
        if (!this.parent) this.parent = new Array(this.size);
        for (let i = 0; i < this.size; i++) {
            this.parent[i] = i;
        }
    }

    /** 查找根节点，同时做路径压缩（迭代版，避免深递归）。 */
    public find(x: number): number {
        const parent = this.parent as number[];
        let root = x;
        while (parent[root] !== root) root = parent[root];
        while (parent[x] !== x) {
            const next = parent[x];
            parent[x] = root;
            x = next;
        }
        return x;
    }

    /** 合并两个集合（总是把较大的根指向较小的根，与旧实现一致）。 */
    public union(a: number, b: number): void {
        const parent = this.parent as number[];
        a = this.find(a);
        b = this.find(b);
        if (a > b) parent[a] = b;
        else if (a !== b) parent[b] = a;
    }

    /** 是否属于同一集合。 */
    public same(a: number, b: number): boolean {
        return this.find(a) === this.find(b);
    }
}

/**
 * 二分图最大匹配（匈牙利算法）。
 *
 * @param arrA 实体 A 列表（会被匹配的一方）
 * @param arrB 实体 B 列表
 * @param lineFunc (a, b) => a 到 b 是否存在边
 * @returns 匹配结果数组 [[A, B], ...]
 */
export function bipartiteGraphMatching<A, B>(arrA: A[], arrB: B[], lineFunc: (a: A, b: B) => boolean): [A, B][] {
    const alen = arrA.length;
    const blen = arrB.length;
    let used: { [index: number]: number } = {};
    /** B 侧下标 -> 匹配到的 A 侧下标。 */
    const b2a: { [index: number]: number } = {};

    const dfs = (x: number): number => {
        for (let i = 0; i < blen; i++) {
            if (!used[i] && lineFunc(arrA[x], arrB[i])) {
                used[i] = 1;
                if (b2a[i] === undefined || dfs(b2a[i])) {
                    b2a[i] = x;
                    return 1;
                }
            }
        }
        return 0;
    };

    for (let i = 0; i < alen; i++) {
        used = {};
        dfs(i);
    }

    return Object.entries(b2a).map(e => [arrA[e[1]], arrB[Number(e[0])]] as [A, B]);
}

global.UnionFind = UnionFind;
global.bipartiteGraphMatching = bipartiteGraphMatching;
