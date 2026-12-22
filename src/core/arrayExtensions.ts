/**
 * Array.prototype 扩展（原 modules/utils.js 顶部）。
 *
 * 旧代码全局依赖这些方法（`[...].sum()`、`[...].flat()` 等），
 * 为保证运行行为不变，这里按旧版语义逐条复刻（多数方法委托 lodash 3.x，
 * 其余如 maxBy/minBy/toMap/log/randomGet 保持旧代码写法）。
 * 类型声明见 src/types/array.d.ts。
 */

// 用 any 绕过“给原生原型加方法”的类型检查，运行时行为与旧代码一致。
const proto = Array.prototype as any;

proto.flat = function (this: any[]) {
    return _.flatten(this);
};

proto.zip = function (this: any[], another: any[]) {
    return _.zip(this, another);
};

proto.contains = function (this: any[], value: any) {
    return _.includes(this, value);
};

proto.take = function (this: any[], n: number) {
    return _.take(this, n);
};

proto.head = function (this: any[]) {
    return this[0];
};

proto.last = function (this: any[]) {
    return this[this.length - 1];
};

proto.without = function (this: any[], ...values: any[]) {
    return _.without(this, ...values);
};

proto.sum = function (this: any[], ...args: any[]) {
    return _.sum(this, ...args);
};

proto.toSet = function (this: any[]) {
    return new Set(this);
};

// [[k, v], ...] -> { k: v }，保持旧实现的“后者覆盖前者”。
proto.toMap = function (this: any[][]) {
    return this.reduce((map: { [key: string]: any }, entry: any[]) => {
        map[entry[0]] = entry[1];
        return map;
    }, {});
};

// 旧代码用 lodash 的 find 覆盖原生实现（允许额外参数）。
// 保持覆盖，避免改造调用点；类型上仍按原生 Array#find 使用。
proto.find = function (this: any[], ...args: any[]) {
    return _.find(this, ...args);
};

proto.maxBy = function (this: any[], func: (value: any) => number) {
    return this.reduce((ori: any, another: any) => (func(ori) >= func(another) ? ori : another), this[0]);
};

proto.minBy = function (this: any[], func: (value: any) => number) {
    return this.reduce((ori: any, another: any) => (func(ori) < func(another) ? ori : another), this[0]);
};

proto.log = function (this: any[]) {
    Logger.log("Utils", JSON.stringify(this));
    return this;
};

proto.randomGet = function (this: any[]) {
    return this[Math.floor(this.length * Math.random())];
};

export {};
