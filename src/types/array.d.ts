/**
 * 旧代码对 Array.prototype 的方法扩展（原 modules/utils.js 顶部）。
 * 这里只做类型声明，实际挂载在 src/core/arrayExtensions.ts。
 *
 * 注意：不声明 `find`，因为 Array#find 是 ES6 原生方法，
 * 旧代码用 lodash 版本覆盖了它（运行时行为在 arrayExtensions 中处理）。
 */
interface Array<T> {
    /** 展开一层，等价于 _.flatten(this)。 */
    flat<U = any>(): U[];
    /** 与另一个数组两两配对，等价于 _.zip。 */
    zip(other: any[]): any[][];
    /** 是否包含某个值（_.includes）。 */
    contains(value: T): boolean;
    /** 取前 n 个（_.take）。 */
    take(n: number): T[];
    /** 第一个元素。 */
    head(): T;
    /** 最后一个元素。 */
    last(): T;
    /** 排除给定值后的新数组（_.without）。 */
    without(...values: T[]): T[];
    /** 求和（_.sum）。 */
    sum(): number;
    /** 转成 Set。 */
    toSet(): Set<T>;
    /** 键值对数组转成普通对象。 */
    toMap(): { [key: string]: any };
    /** 取回调返回值最大的元素。 */
    maxBy(fn: (value: T) => number): T;
    /** 取回调返回值最小的元素。 */
    minBy(fn: (value: T) => number): T;
    /** 以 JSON 打印到控制台，返回原数组。 */
    log(): T[];
    /** 随机取一个元素。 */
    randomGet(): T;
}
