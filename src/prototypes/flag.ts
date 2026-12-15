/**
 * Flag 命名约定扩展（原 modules/prototype_flag.js）。
 *
 * 命名规则：前缀_房间_任务（没有房间时用 global 代替），
 * 例如 `deposit_W31N55_W31N60_22_33`、`crossShard&shard2_xxx`。
 */

/** 取名字按 "_" 切分后的第 index 段（默认第 1 段 = 房间名）。 */
Flag.prototype.getRoomName = function (this: Flag, index = 1): string | undefined {
    const strLs = this.name.split("_");
    return strLs.length >= 2 ? strLs[index] : undefined;
};

/** 取名字里对应的房间对象（无视野时 undefined）。 */
Flag.prototype.getRoom = function (this: Flag, index = 1): Room | undefined {
    return Game.rooms[this.getRoomName(index) as string];
};

/** 取前缀（第 0 段）。 */
Flag.prototype.getPrefix = function (this: Flag): string {
    const strLs = this.name.split("_");
    return strLs.length >= 1 ? strLs[0] : (strLs as any);
};

/** 解析 crossShard&<参数...> 形式的跨片参数。 */
Flag.prototype.getCrossShardParams = function (this: Flag): string[] {
    const strLs = this.name.split("_");
    const cs = strLs.find(e => e.startsWith("crossShard"));
    if (cs) return cs.split("&").slice(1);
    return [];
};

/** 名字的所有分段。 */
Flag.prototype.getNameSplit = function (this: Flag): string[] {
    return this.name.split("_");
};

/** 记录下一 tick 要移动到的位置（由 flag 管理器消费）。 */
Flag.prototype.setPositionNextTick = function (this: Flag, pos: any): void {
    this.memory.nextPos = pos;
};

/** 名字里是否包含某个字符串。 */
Flag.prototype.hasOps = function (this: Flag, ops: string): boolean {
    return this.name.indexOf(ops) !== -1;
};

/** 跨片旗帜的目标 shard 名。 */
Flag.prototype.toShard = function (this: Flag): string | undefined {
    return this.name.indexOf("crossShard") >= 0
        ? (this.name.split("_").find(e => e.indexOf("crossShard") >= 0) as string).split("&")[1]
        : undefined;
};
