/**
 * 战斗伤害计算工具（原 modules/war_damageCal.js，global.WarDamageCal）。
 *
 * 目前只保留两个活方法：破防所需伤害与塔伤害曲线；三个死方法已在 JS 版删除
 * （可能塔/破防计算各自有独立实现，见文件末尾说明）。
 */

/**
 * 打死一只敌人需要多高的**每 tick 伤害**：把它的血（含 TOUGH 额外血量）摊到
 * BREAK_TICKS 个 tick 上，再叠加它每 tick 能奶回来的量。
 *
 * BREAK_TICKS=12 是标定值：source keeper 约 5000 血 + 17 个 TOUGH（1700），
 * 算出来 559/tick，对应 19 个 ATTACK 部件；加上抗压部件后落在 50 部件上限内，
 * 与手工调好的 {ATTACK:22, HEAL:11, MOVE:17} 一致。
 */
const BREAK_TICKS = 12;

const pro = {
    /** 打死一只敌人所需的每 tick 伤害（见 BREAK_TICKS 说明）。 */
    possibleBreakDamage(creep: any, sumHeal?: number): number {
        const toughHits = ((creep.bodyCounts && creep.bodyCounts[TOUGH]) || 0) * 100;
        const hits = creep.hitsMax || creep.hits || 0;
        return Math.ceil((toughHits + hits) / BREAK_TICKS) + (sumHeal || 0);
    },

    /** 点到塔的距离 → 该点每 tick 承受的塔伤害（近距 600，20 格外 150）。 */
    calTowerDamage(dist: number): number {
        if (dist <= 5) return 600;
        else if (dist <= 20) return 600 - (dist - 5) * 30;
        else return 150;
    },
};

global.WarDamageCal = pro;

export { pro as warDamageCal };
