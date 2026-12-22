/**
 * Store 便捷方法 + terminal.send 幂等包装（原 modules/prototype_store.js）。
 *
 * 说明：`Object.keys(store)` 只含真实资源键，原型上的辅助方法不会出现在里面，
 * 所以这里都直接遍历 own keys。
 */

/** 资源键列表（store 自身键，值大于 0）。 */
function positiveKeys(store: StoreDefinition): string[] {
    return Object.keys(store).filter(k => (store as any)[k] > 0);
}

/** 是否为空（所有资源总量为 0）。 */
Store.prototype.isEmpty = function (this: StoreDefinition): boolean {
    return this.getAllResTypeCount() === 0;
};

/** 是否已满（按 energy 的空余容量判断）。 */
Store.prototype.isFull = function (this: StoreDefinition): boolean {
    return this.getFreeCapacity(RESOURCE_ENERGY) <= 0;
};

/** lab 中除 energy 外的反应物/产物是否为 0。 */
Store.prototype.getLabReactionEmpty = function (this: StoreDefinition): boolean {
    return this.getLabReactionCnt() === 0;
};

/** 除 energy 外的资源总量（lab 反应物/产物的判定用）。 */
Store.prototype.getLabReactionCnt = function (this: StoreDefinition): number {
    let cnt = 0;
    for (const k of Object.keys(this)) {
        if ((this as any)[k] > 0 && k !== RESOURCE_ENERGY) cnt += (this as any)[k];
    }
    return cnt;
};

/** 除 energy 外的第一种资源类型。 */
Store.prototype.getLabReactionResType = function (this: StoreDefinition): string | undefined {
    for (const k of Object.keys(this)) {
        if ((this as any)[k] > 0 && k !== RESOURCE_ENERGY) return k;
    }
    return undefined;
};

/** 所有大于 0 的资源类型。 */
Store.prototype.getResTypeList = function (this: StoreDefinition): string[] {
    return positiveKeys(this);
};

/** 所有资源总量。 */
Store.prototype.getAllResTypeCount = function (this: StoreDefinition): number {
    let sum = 0;
    for (const k of Object.keys(this)) {
        if ((this as any)[k] > 0) sum += (this as any)[k];
    }
    return sum;
};

/** 按数量升序的资源类型（先取用少的）。 */
Store.prototype.getLessResTypes = function (this: StoreDefinition): string[] {
    return this.getResTypeList().sort((a: string, b: string) => (this as any)[a] - (this as any)[b]);
};

/** 按数量升序、排除 energy 的资源类型。 */
Store.prototype.getLessResTypesExceptEnergy = function (this: StoreDefinition): string[] {
    return this.getResTypeList().filter((e: string) => e !== RESOURCE_ENERGY)
        .sort((a: string, b: string) => (this as any)[a] - (this as any)[b]);
};

// 幂等闸：任何原因导致本模块被再次执行（并行会话的同名重载、未来热修拼装），
// 都不能把 `$send` 指回包装器自身 —— 否则 `send` → `$send` → `send` 无限递归
// （2026-12-03 线上 RangeError: Maximum call stack size exceeded，crossShardSupply
// 每 tick 崩一次，见 codeHealth.lastError）。
if (!(StructureTerminal.prototype as any).$send) {
    (StructureTerminal.prototype as any).$send = StructureTerminal.prototype.send;
    (StructureTerminal.prototype as any).send = function (this: StructureTerminal, ...args: any[]): number {
        if ((this as any)._send) return ERR_TIRED;
        // Terminal Nodes（2026-12-16）：断链时引擎返回 ERR_NO_PATH。先按同口径拦下，
        // 让所有调用方的 code==OK 判断照常生效（连通性整 tick 固定）。
        if (typeof Utils !== "undefined" && Utils.terminalLinked && typeof args[2] === "string"
            && !Utils.terminalLinked(this.pos.roomName, args[2])) return ERR_NO_PATH;
        const code = (this as any).$send(...args);
        if (code === OK) (this as any)._send = true;
        return code;
    };
}
