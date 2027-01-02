import { mineralRepairFuel, mineralTrip } from "./outerMineralCycle";
import { sourcesPro as pro, srcConst } from "./sources_shared";
import { sourceMethods1 } from "./sources_pro1";
import { sourceMethods2 } from "./sources_pro2";
import { sourceMethods3 } from "./sources_pro3";
import { sourceMethods4 } from "./sources_pro4";
import { sourceMethods5 } from "./sources_pro5";
import { sourceMethods6 } from "./sources_pro6";
import { sourceMethods7 } from "./sources_pro7";

/**
 * 外矿站（原 modules/station_sources.js，global.StationSources）。
 *
 * 本文件：外矿/主房矿点调参常量、Creep.prototype 采集与外矿任务方法、srcConst
 * 常量表与全局挂载；原 pro 对象的方法按 sources_pro1~7 分文件实现，经共享对象
 * sourcesPro 挂到 global.StationSources。
 */


/**
 * 外矿防守爬的轮换参数。
 *
 * REPLACE_TTL：最老的防守爬剩余寿命低于这个值时，派一只接替，保证防守不断档。
 * 需要覆盖「生成时间（50 部件约 150 tick）+ boost 搬运（约 50~100 tick）+ 行军到外矿房（约 50 tick）」，
 * 取 250 比较稳妥。
 * TARGET_CNT：中间九房（Source Keeper / invader 房）的常驻防守爬数量。轮换时会有两只同时在场。
 */
const OUTER_DEFENSE_REPLACE_TTL = 250;
const OUTER_DEFENSE_TARGET_CNT = 2;
/** 中九房守军最低满编容量：22A/3H/25M 实际造价 3760，按 4200 预算门槛（RCL7 容量 5600 起）。 */
const OUTER_KEEPER_DEFENSE_CAPACITY = 4200;
/**
 * 防守爬生成耗时（tick）：50 部件 × 3。
 * 接替兵的提前量至少要覆盖它 + 行军时间，见 outerDefenseReplaceLead。
 */
const OUTER_DEFENSE_SPAWN_TICKS = 150;
/** 接替兵提前量的缓冲（tick），见 outerDefenseReplaceLead */
const OUTER_DEFENSE_REPLACE_MARGIN = 10;
/**
 * spawn 排队等待峰值的半衰期（tick）：defSpawnQueueWait 记录实测峰值时按此衰减，
 * 避免一次 spawn 拥堵把后续几百 tick 的接替提前量永久抬高（只用旧值做保守估计）。
 */
const OUTER_DEFENSE_QUEUE_WAIT_HALF_LIFE = 1000;
/**
 * 接替兵「重叠期」（tick）：新兵要比老兵**早这么多**站到岗位上。
 *
 * 只按「生成 + 行军」派兵，新兵恰好赶在老兵死的那一刻到 —— 余量为零，
 * 出生队列排一下、或者路上比 1 格/tick 慢一点，就出现**防守空档**，
 * 而空档期正是 keeper 打死我们矿工的时候。
 *
 * 留出重叠期就得到一条硬保证：新兵到位后老兵才死，该组**任何时刻都有防守爬**。
 * 溢出期间同组两只 defenseGroup 会被分组逻辑摊到两组，等于两侧临时都有覆盖。
 */
const OUTER_DEFENSE_REPLACE_OVERLAP = 100;
/** 拿不到路线缓存时的行军时间保守估计（tick） */
const OUTER_DEFENSE_TRAVEL_FALLBACK = 150;
/** keeper 撤离触发距离：敌对爬进入该半径且无防守爬接战就撤（Overmind flee 语义） */
const OUTER_KEEPER_FLEE_RANGE = 4;
/** 已进入撤离状态后的脱离距离：Keeper 射程 3，留足余量并不因边界抖动立刻回矿。 */
const OUTER_KEEPER_FLEE_LATCH_RANGE = 6;
/**
 * 外矿撤退政策（用户 2026-11-26 / 2026-11-29）：
 *  · 任何 Invader 在场 ⇒ 所有采运爬撤到矿区房外等待，defenser 留场清理；
 *  · 有视野 ⇒ 直接按 Invader 数量判断，看到 0 立刻解除；
 *  · 无视野 ⇒ 按最后一次看到时 Invader 的剩余寿命（ticksToLive）推算自然
 *    死亡时间，超时自动解除；不打它们也会自然老死，不能无限停矿。
 */
const OUTER_INVADER_LIFE_FALLBACK = 1500;
const OUTER_INVADER_EXPIRE_MARGIN = 30;
const OUTER_INVADER_DUO_INTEL_TTL = 250;
/**
 * 矿区内撤退时优先沿缓存路回主房（例如 E48S29 → E48S30）。
 *
 * 旧逻辑按「离 hunter 最远的边界」选出口：E48S29 四个出口里北/西边界离
 * 怪更远，但那条路会把爬从东侧矿区带回怪物群，反而越走越近。缓存路是
 * 已知可走、且通向主房的路，只要前方这一段没有敌对爬就优先走它。
 */
const OUTER_RETREAT_ROUTE_LOOKAHEAD = 8;
const OUTER_RETREAT_ROUTE_DANGER = 4;
/** 外矿 container 异物巡检间隔（tick）：低频扫描，避免每 pass 扫全量容器。 */
const OUTER_CONTAINER_CLEAN_INTERVAL = 1000;
/**
 * 无威胁的普通矿房，防守爬安静多少 tick 后退役（回收成能量）。
 *
 * 实测（2026-11-21 shard2 E52S29）：`outerInvaderSeen={n:0}`、`outerLairCount=0`，
 * 却长期站着 2 只防守爬 —— 没有窝就没有岗位（outerDefensePosts 为空），
 * 它们只会原地站到 ttl 耗尽，还白占编制与 CPU。300 tick ≈ 16 分钟安静期。
 */
const OUTER_DEFENDER_IDLE_RECYCLE = 300;
/**
 * 「我方矿工站位」的寻路代价：**只有源旁的容器/容器工地那一格**（keeper 站桩位）。
 *
 * 为什么要抬高：矿点旁的 container 在代价矩阵里是最低代价 1（为了让寻路复用已有路），
 * 结果**外矿路线会特意从主房 keeper 的岗位上穿过去** —— 实测 W33N55 的路线压在
 * (3,24) 上，而主房 keeper 正是站在那儿挖 (4,25) 的。两者互相挤占，影响正常挖矿。
 *
 * 容器工作格取 40（OUTER_ROAD_SOURCE_CONTAINER_COST）：比空地、沼泽和已修道路都高，
 * 鼓励远程路线绕开；仍是软代价，必要时能穿过，绝不封死自己的必经起点。
 *
 * ⚠️ 只保护容器格本身（2026-11-18 用户定案）：原来的「矿点 3×3 整圈」会让路线
 * 无谓绕路（E41S29 的 road 全被抬到 8）。keeper 的工位是容器格，其余邻格不必让。
 */
/** 动态 upgrader 站位轻惩罚，不覆盖容器格上的高代价（见 outerRoadRoomCallback）。 */
const OUTER_ROAD_WORK_TILE_COST = 8;
const OUTER_ROAD_SOURCE_CONTAINER_COST = 40;
/**
 * 外矿路线的代价阶梯（用户 2026-12-02 定案）。
 *
 *   蓝图内的 road              **1**（最低，主房只认自己的路网）
 *   蓝图外的 road / road 工地   **2**
 *   空地                       **3**
 *   沼泽                       **10**
 *   主房 rampart               **2**（可走，与「可走建筑」同档）
 *   源/升级容器工作格          40（软惩罚，keeper/upgrader 站桩位）
 *   不可走建筑 / 墙            255
 *
 * 「road 比草地便宜」是复用已有路、不再铺平行线的**唯一机制**（E58S25/E58S26
 * 实测：把路抬到草地之上就会让重算绕草地，再沿新线铺一条平行路）。
 * 蓝图内 road 再低一档，效果是主房内部尽量收进规划路网；但偏离蓝图的格子
 * 仍有 2 的路可走，不会被判成墙（W33N55 的永久缺口就是这么来的）。
 */
const OUTER_ROAD_PLAN_ROAD_COST = 1;
const OUTER_ROAD_ROAD_COST = 2;
const OUTER_ROAD_PLAIN_COST = 3;
/** 沼泽底价：明显高于空地，避免为省几格去踩沼泽（用户 2026-12-02 定为 10）。 */
const OUTER_ROAD_SWAMP_COST = 10;
/**
 * 主房的 rampart 一律可走，按「可走建筑」计 2（用户 2026-12-02）。
 *
 * rampart 不再按「规划建筑 = 墙」处理：主房墙体/墙环上的 rampart 是我们自己
 * 的防护结构，路线必须能通过（原来蓝图里的 rampart 会被写成 255，把主房
 * 内部切成一堆不可走的格子）。**容器不在这里特判**：容器是工位，统一按
 * 源/升级容器工作格 40 处理（用户 2026-12-02 明确否掉「主房容器固定 2」）。
 */
const OUTER_ROAD_HOME_RAMPART_COST = 2;
/**
 * 巡逻时在每个 keeperLair 驻守点停留多久（tick）。
 *
 * lair 每 300 tick 出一只 keeper。4 个 lair 一圈 = 移动时间（W34N55 约 100 tick）+ 4×停留。
 * 停留 90 tick 时一圈 ≈ 460 tick，对每个 lair 的 300 tick 周期覆盖 ~30%——剩下的靠 keeper 主动来找我们的 miner，defenser 巡逻路上会撞见（findClosestByRange 会截住它们。
 *
 * 想提高覆盖率就调大这个值（一圈变长），或提高 OUTER_DEFENSE_TARGET_CNT 让多只错开巡逻。
 * 可用 Memory.marketSettings.outerDefensePatrolDwell 调。
 */
const OUTER_DEFENSE_PATROL_DWELL = 90;
/**
 * 每只外矿防守爬认领几个 keeperLair。
 *
 * 原来 1 只爬要在一圈里走完 4 个窝：W34N55 一圈约 103 格 + 4×90 停留 ≈ 463 tick，
 * 而 lair 每 300 tick 出一只 keeper —— 某个窝最长要等 460 tick 才有人来，而外矿
 * keeper 只有 17 部件（1700 血），被 source keeper 约 400/发打几下就没了。
 *
 * 改成对半分：组0 守西边两个窝（挨着源 (3,17)/(10,33)），组1 守东边两个窝
 * （挨着源 (32,32) 和矿物 (42,16)），覆盖率从 ~19% 提到 ~45%。
 */
const OUTER_DEFENSE_LAIRS_PER_CREEP = 2;
/**
 * 只打离自己这组窝多近的敌人。
 *
 * 原来是 `findClosestByPath(FIND_HOSTILE_CREEPS)` 全房找最近的一只：defenser
 * 会被另一头的 keeper 一路牵着走，自己该守的矿工反而没人管（W34N55 实测
 * defenser 出现在 (16,3)/(24,32)/(33,2)，离它该守的窝很远）。
 * 现在只在自己的窝附近接战，超出这个半径的交给另一只。
 */
const OUTER_DEFENSE_GUARD_RADIUS = 8;
/**
 * T3 强化的「invader 小队」防守爬在目标房**连续多少 tick** 没见过 Invader 爬之后
 * 回主房回收（见 squadDefenderShouldRecycle 与 Creep.prototype.outerDefense 的触发点）。
 *
 * 150 的理由：invader 小队是 3~5 只一起游荡的，清完一波不会再零散刷；而 invaderCore
 * 会持续刷（每 6/3/2/1 tick 一只），那种房里的 `invaders.length` 会一直刷新计数器，
 * 永远不会触发回收 —— 这是想要的行为（core 在场就不该撤）。150 tick 也短于一只防守爬
 * 的接替提前量，所以撤了以后补员来得及。
 */
const OUTER_DEFENSE_RECYCLE_QUIET = 150;
/**
 * 「友军遇袭」接战半径：敌人在任意己方爬这一距离内，就算威胁到我们的作业，
 * 由**距它最近**的那只防守爬出手（见 outerDefense 的选敌注释）。
 *
 * 来源：invader 小队（1000 血 × 3~4 只）会游荡到窝区守卫半径之外、正卡在我们的
 * 运输路线上（实测 W34N55 北缘 (11~16,3) 一队就贴着去 W35N55 的走廊），
 * 原规则下防守爬在旁边 3 格也不理 —— 矿工/搬运被逐个咬死。
 */
const OUTER_DEFENSE_HELP_RADIUS = 8;
/**
 * 同一只防守爬能兼顾的目标散布半径：已接战的防守爬对这一距离内的其它敌人
 * 仍然"负责"（range 3 对射下换目标只需一两 tick），不另派第二只；超过它
 * 才由空闲的次近者接手。
 */
const OUTER_DEFENSE_ENGAGE_SPREAD = 10;
/**
 * 主房**自己的**矿点在 storage 高于这个能量时暂停补员（外矿链永不停）。
 *
 * 实测（10-04，13 个 L8 房）：storage 合计 8.8M（单房 288k~1501k），13 个房
 * **全部 hive0**（spawn/extension 满），升级爬在 MIN_CPU 下被冻结 —— 挖出来的
 * 能量只是往 storage 里堆；而 26 只主房 keeper 实测 0.137 CPU/次 ≈ **3.6 CPU/tick**，
 * 是整个 bot 里单角色第三贵的开销（13 房 carrier 39 只里 23 只空转是另一笔）。
 *
 * 三个条件**同时**成立才暂停：storage 高于阈值、hive 不缺能、**没有工地**。
 * storage 掉回阈值以下 / hive 缺能 / 出现工地 → 下一次评估立刻恢复补员。
 * 只影响本房自己的矿点，外矿 keeper 是收入来源不受影响。
 * `Memory.marketSettings.homeMiningPauseEnergy = 0` 可整个关掉这个节流。
 */
const HOME_MINING_PAUSE_ENERGY = 200000;
/**
 * 在两个窝之间来回跑时，每个窝待多久。
 *
 * lair 每 300 tick 出一只 keeper。让「两个窝各待 D + 两趟路上 T」≈ 300，
 * 回到同一个窝时正好赶上它下一次出怪 —— 这就是「确保时间足够」。
 * T 用两窝之间的切比雪夫距离估（外矿还没修路时约 1 格/tick）。
 * W34N55 实测：西组两窝相距 21 格 → D=129；东组相距 16 格 → D=134。
 */
const OUTER_DEFENSE_LAIR_CYCLE = 300;
const OUTER_DEFENSE_MIN_DWELL = 60;
const OUTER_DEFENSE_MAX_DWELL = 240;
/** 每轮每个矿点最多立多少个外矿道路工地（避免一个 tick 里 createConstructionSite 刷爆 CPU） */
const OUTER_ROAD_SITE_BATCH = 20;
/** 两次铺路间隔（tick）。铺路是幂等的，只是别每 tick 都全路线扫一遍 */
const OUTER_ROAD_SITE_REFRESH = 100;
/**
 * 单个房间同时保留多少工地就停手。Screeps 每房上限 100 个工地，而多个外矿路线
 * 常常共用主房（W33N55 同时是 3 个矿点的主房），全速铺很容易撞上限，
 * `createConstructionSite` 会返回 ERR_FULL。留出余量给容器等其他工地。
 */
const OUTER_ROAD_SITE_ROOM_LIMIT = 85;
/**
 * 外矿路「掉到满血的这个比例以下」就算未完成，要派修路爬补回来。
 *
 * 原判据只看**有没有** road：有路 = 完成 → 不派修路爬 → 路面一直衰减到 0 消失，
 * 那时这一格才是"没有 road"，爬得走空地/沼泽，而且重建一格要 5000 进度
 * （≈5000 能量）。崩到 50% 就修回来的话：修 2500 血只花 250 能量
 * （REPAIR_COST=0.1：1 能量 = 10 血），比从 0 重建便宜一个数量级，
 * 而且用户永远看不到"这里没有路"的空窗（用户 10-04 报的 W34N55 (34,29) 就是
 * 一条刚刚从 0 重建起来的路，hits 4800 而两侧老路面只有 2100~2600）。
 *
 * 取 50% 是因为它给了 ~2500 tick 的余量（路衰减 1 血/tick）：修路爬排队、
 * 赶路、施工都来得及，也不会让修路爬长期占着 spawn。
 */
const OUTER_ROAD_KEEP_HITS = 0.5;
/**
 * 缓存路线「还走不走得通」的复检间隔（tick）。
 *
 * 主房里随时会盖起新建筑（实测 nuker 一盖好，缓存路线当场被堵死），而路线缓存
 * 原本要等 1000 tick 才重算 —— 期间所有外矿爬全卡在那一段。
 * 每 50 tick 复检一次：3 个矿点 × ~76 个路点 ≈ 4.6 次 lookForAt/tick，开销可接受。
 */
const OUTER_ROAD_VALIDATE_INTERVAL = 50;
/**
 * 路线缓存本身的有效期（tick）—— 超过就重算。
 */
const OUTER_ROAD_PATH_TTL = 1000;
/**
 * 外矿路点上连续卡住多久就改用移动优化器（而不是裸 creep.move）。
 * 单格宽单行道上一有互堵，裸 move 会被引擎静默取消；交给 BetterMove 的
 * 交通逻辑（对穿/让路）才解得开。见 moveToOuterRoadPoint 的说明。
 */
const OUTER_ROAD_STUCK_FALLBACK = 3;
/** 卡到这么久才认定路线真的不可达、去重算（原来也是 10，但它同时会删整条缓存） */
const OUTER_ROAD_STUCK_INVALIDATE = 25;
/**
 * 沿缓存外矿路线走不通时，容忍多少 tick 才认定「路线真被堵死」并作废重算。
 *
 * 这份缓存是**同一个矿点所有爬共用的一份**（keeper、carrier、修路爬都读它）。
 * 原来一遇到 ERR_NO_PATH / ERR_NO_BODYPART 就 delete roadPathStr：任何一只爬
 * 在某一 tick 被 keeper 挡了一下、踩到工地或沼泽，整条路线就对所有爬一起消失。
 * 而重建路线的唯一入口 ensureOuterRoadPath 挂在 trySpawnOuterHarCarrier 里，
 * 那个函数开头就被 spawnFailure 挡住 —— 主房 spawn 忙时根本进不去。于是路线
 * 长时间缺失，路点就一直铺不下去（W34N55 实测：3 个矿点 roadPathStr 全空，
 * 路停在 34 条 / 约需 90 条）。
 *
 * 现在单次失败只回退到原生 moveTo（照样走得动），连续失败超过这个 tick 数才作废。
 */
const OUTER_ROAD_FAIL_TOLERANCE = 100;
/**
 * 矿区干涸时，搬运爬最多在容器边等多少个 tick 再带着「不满半仓」的货回主房。
 *
 * 外矿 keeper 死后（或矿点没在采）容器里可能只剩几十能量，如果「取到就走」，
 * carrier 会在主房和矿区之间来回搬碎货（实测一只一直往返挂机，store 10/1700）。
 * 等够这个数就说明真的没得等了，带走总比空转强。
 */
const OUTER_CARRY_DRY_WAIT = 60;
/**
 * 矿区还在出货时，搬运爬最多在容器边等多少个 tick **装满**再回主房。
 *
 * 原来只要求「半仓」就出发，于是「容器里当时有 1300」就变成「这一趟只运 1300」
 * —— 一趟的固定成本（来回 ~150 tick + 主房卸货）完全一样，少运的 400 能量是
 * 纯损失。矿区单源产出 13.3~20/tick，而搬运爬的均摊运力只有 5~11/tick，
 * 所以**多等一会永远划算**；这个上限只用来兜住「keeper 还活着但一直不出货」
 * （被打跑 / 卡住 / 容器被拆）的情况，到点就带着手上的货走，绝不楔死。
 *
 * 取值 150 > 从空仓装满 1700 所需的 85~128 tick，正常情况都能等满。
 */
const OUTER_CARRY_FILL_WAIT = 150;
/**
 * terminal 里留给市场的能量储备（`carryEnergyAuto` 的 terminalReserve 同值）：
 * 低于这个数的 terminal 能量不算「可支配」，不能被外矿补员当成资本。
 */
const OUTER_TERMINAL_RESERVE = 50000;
/**
 * 一只满编外矿搬运爬的 spawn 成本：33 CARRY × 50 + 17 MOVE × 50 = 2500。
 *
 * 用途见 outerCarrierBacklogQuota —— 外矿堆着的货「够喂饱几只搬运爬」是按这个
 * 数折算的：一只一趟能运 1650，所以存货超过 2500 就意味着出这一只立刻回本。
 * 体型见 getOuterHarCarrierBodyConfig，两者必须一起改。
 */
const OUTER_CARRIER_COST = 2500;
/**
 * 一只普通外矿搬运爬**一趟大约能运多少能量**：满编 50 部件 = 1,650（33 CARRY）。
 *
 * 配额（outerCarrierBacklogQuota）要按它折算「这批存货需要几只车」——
 * 用 `OUTER_CARRIER_COST`（造车价 2,500）当分母是单位错配：那是**成本**，
 * 不是**运力**，会把「4,000 货」算成 1 只（实际要 4 只），车队被封死在 1。
 */
const OUTER_CARRIER_TRIP = 1650;

/**
 * 外矿车换代缓冲（Overmind Overlord.ts 的 `prespawn` 项）。
 *
 * 换代判定 = `ttl > 生成时间(3×body) + 行军(pathTime) + PRESPAWN`。PRESPAWN
 * 覆盖「接替请求发出时 spawn 正忙」的排队等待——守卫车换代已有实测校准机制
 * （defSpawnQueueWait，封顶 600），搬运车先给固定 100：略早出发好过断档。
 */
const OUTER_CARRIER_PRESPAWN = 100;

/**
 * 按需体型（v0.78.500 `targetCarry`）的**最小 CARRY 下限** = 10 个部件。
 *
 * 现场 2026-12-08 shard2：`shard2_78644333_3` 只有 `2C+1M`（150 能量、100 容量），
 * 而它跑的 E54S21 矿点 `pathTime` 是 79~86 tick ⇒ 单趟 160+ tick 只带 100 能量
 * （≈0.6/tick），源产出却是 10/tick。它还把车队的 `carryAssigned` 记满，
 * 让下一次补员认为「运力已够」不再派车。
 *
 * 成因：`carrierTargetCarry = ceil(min(share, gap) * 1.1)`，`gap` 是**残余缺口**。
 * 当车队只差 1~2 个 CARRY 部件时，`gap=1` 会算成 `targetCarry=2` ⇒ 直接产出
 * 2C1M。而当容器积压（`backlog`）已经成立时，真正缺的是吞吐，不是这 1 个部件。
 *
 * 10 来自 sim/RESULTS.md 实测的**最小能跟上产出的体型**（10C/5M，600 能量）；
 * 预算吃不下时由 `getOuterHarCarrierBodyConfig` 照旧按可负担上限收缩。
 */
const OUTER_CARRIER_MIN_CARRY = 10;

/**
 * 装货前的最低回程 TTL 余量（用户 2026-11-29）。
 *
 * 回程时间取实测 `pathTime`（keeper 走完整条路的时间；缺失时退回路线长度）。
 * `ttl < pathTime + 这个余量` 的外矿车不再从容器装货：能量留在容器里给下一只
 * 车，空车自然老死也不带走一车能量 —— 现场 E52S29 (5,27) 路面上 845 能量的
 * tombstone 就是满载车半路老死留下的。
 */
const OUTER_CARRIER_LOAD_RETURN_MARGIN = 50;

/**
 * 外矿搬运爬改绑冷（tick）。用户 2026-11-17："远的车多近的少、反复横跳浪费
 * 时间"——空车每 tick 按容器瞬时存量决定改绑，会在两矿点之间来回掉头。改绑后
 * 至少稳定服务这么久才允许再次改绑：远矿点往返约 2×pathTime≈200 tick，400 约
 * 两趟，足以让分配稳定下来。
 */
const OUTER_REBIND_COOLDOWN = 400;

/**
 * 源的平均产能 = energyCapacity / ENERGY_REGEN_TIME。
 * 普通已占领/保留矿为 3000 / 300 = 10/tick；未保留矿为 5/tick。
 * `ticksToRegeneration` 只是 300→0 的倒计时，**不是**分母。
 */
const SOURCE_REGEN_TICKS = 300;


/** 登记采集爬（只在实际内容变化时写回 Memory，避免每 tick 序列化抖动）。 */
Creep.prototype.registerStationSources = function (this: any): void {
    const head = this.headTask();
    const rm = Memory.rooms[head.roomName];
    if (rm && rm[pro.stationName] && rm[pro.stationName][head.id]) {
        const source = rm[pro.stationName][head.id];
        if (this.spawning) source.spawnTime = Game.time;
        // 只在实际内容变化时写回 Memory：清理死爬、首次注册自己。
        const rmHarList: string[] = source.creeps || [];
        let changed = false;
        const alive: string[] = [];
        for (const id of rmHarList) {
            if (Game.getObjectById(id as any)) alive.push(id);
            else changed = true;
        }
        if (!alive.includes(this.id)) {
            alive.push(this.id);
            changed = true;
        }
        if (changed) source.creeps = alive;
    }
};

/** 登记“本 tick 该矿点搬运目标已被占用”（并用 room.used 取代旧的持久认领表）。 */
Creep.prototype.registerStationSourcesCarryInRoom = function (this: any): void {
    const room = Game.rooms[this.memory.roomName];
    if (!room) return;
    room.used = room.used || {};
    room.used[this.headTask().id] = true;
    // 活跃任务会在每 tick 注册到 room.used；无需把认领关系持久化到 Memory。
    // 顺便清除早期版本遗留的两种认领表。
    if (room.memory._carryClaim) delete room.memory._carryClaim;
    if (room.memory[pro.stationName] && room.memory[pro.stationName]._carryClaim) {
        delete room.memory[pro.stationName]._carryClaim;
    }
};

/**
 * keeper 接班的**额外余量**（tick），可用
 * `Memory.marketSettings.keeperSuccessionMargin` 覆盖。
 *
 * 提前量 = 移动时间（spawn→source）+ 孵化时间（体型×3）+ 本余量；判据写成
 * 「在岗那只的 ticksToLive ≤ 提前量就派」，接班人会在老那只死前余量 tick 到位。
 * 用户 10-16 定案：6 → 16（所有 energykeeper 的接力再加 10 tick）。
 */
const KEEPER_SUCCESSION_MARGIN = 16;
const KEEPER_TRAVEL_CAP = 600;

/**
 * keeper 首次到岗：实测移动时间并重锚 spawnTime（接班提前量的基准）。
 *
 * 关键修复：
 *  1) 移动时间用**爬自己的存活时长**量（1500 - ticksToLive），不能用
 *     `Game.time - spawnTime`（spawnTime 本身被倒推过，第二代起量到的是间隔）；
 *  2) pathTime 要留**上界**（路线长度×1.2 或 300），否则「堵路 → pathTime 变大 →
 *     派更多 carrier → 更堵」的正反馈（W33N55 实测 pathTime 843、一次堆 8 只）；
 *  3) spawnTime 必须**赋值**而不是 `-=`，累减会让每一代越派越早，最后被钳成 0。
 */
Creep.prototype.concatStationSources = function (this: any): void {
    const rm = Memory.rooms[this.headTask().roomName];
    if (rm) {
        // 取不到登记表就跳过记账，但必须把任务弹掉再往下走。
        //
        // 任务 id 取的是**根任务**（headTask）的 id，而这个任务既可能挂在 source 上，
        // 也可能挂在 container 上（harvestEnergyOuterKeeper / harvestMineralOuterKeeper
        // 都往栈里推过它）。外矿矿物爬的根任务是**矿物**，登记在 stationMineral 而不是
        // stationSources —— 于是原来那句 rm[stationName][id]["spawnTime"] 必然抛
        // TypeError；而 execLastTask 只执行栈顶不 pop，抛错的栈顶会一直留着、
        // 爬卡在容器上一动不动直到老死（Memory.codeHealth 里 errorCount 4187）。
        const data = rm[pro.stationName] && rm[pro.stationName][this.headTask().id];
        if (!data) {
            this.popTask();
            this.execLastTask();
            return;
        }
        // 移动时间：用爬自己的存活时长量（孵化期间 ticksToLive 为 undefined）
        const travel = Math.max(1, 1500 - (this.ticksToLive || 1500));
        // 运力需求仍要留个有上界的值，避免「堵 → pathTime 变大 → 派更多车 → 更堵」。
        const path = pro.getOuterRoadPath(data);
        const cap = path && path.length ? Math.round(path.length * 1.2) : 300;
        data.pathTime = Math.min(travel, cap);
        // 提前量 = 移动时间 + 孵化时间 + 余量；赋值而不是累减。
        data.spawnTime = Game.time - (travel + this.body.length * 3 + KEEPER_SUCCESSION_MARGIN);
    }
    this.popTask();
    this.execLastTask();
};

/**
 * 外矿能量 keeper：去程沿缓存路行军，到岗后站容器上挖矿。
 * 撤离由 execLastTask 在任务派发前统一执行（outerHostileSafetyFlee）。
 */
Creep.prototype.harvestEnergyOuterKeeper = function (this: any): void {
    const task = this.headTask();
    if (task && global.StrategyOuterHarvest?.hasStopRemoteFlag?.(task.roomName)) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    if (task && pro.outerRetreatCheck(task.roomName)) return pro.outerRetreatMove(this, true);
    if (task.roomName !== this.room.name) {
        // 去程沿缓存路径走（路径方向 source→storage，去程是反向 -1），不脱离路线
        const data = Memory.rooms[task.roomName] && Memory.rooms[task.roomName][pro.stationName]
            && Memory.rooms[task.roomName][pro.stationName][task.id];
        if (!pro.moveOuterCarrierOnRoad(this, task, data, -1)
            && !pro.outerTransitHold(this, task.roomName)) this.goTo(task);
        return;
    }
    // 撤离由 execLastTask 在任务派发前统一执行（outerHostileSafetyFlee），
    // 这样 goToNearPop/goToPop 赶路途中被 Keeper 盯上也会立刻掉头，而不是
    // 埋头走到矿点再送命。
    const source: any = Game.getObjectById(task.id);
    const station = Memory.rooms[task.roomName]?.[pro.stationName]?.[task.id];
    if (!station) return; // 可见矿房的站点刚初始化时，等待登记再工作。
    const container: any = Game.getObjectById(station.container);
    // 中九矿工带 1 HEAL：被出窝 Keeper 咬伤后先回血（同时朝工位走），
    // 满血再采；否则残血/掉 WORK 会一路带到自然老死。
    if (this.hits < this.hitsMax && this.getActiveBodyparts(HEAL) > 0) {
        this.heal(this);
        if (container && !container.pos.isEqualTo(this)) this.moveTo(container, { range: 0, reusePath: 15 });
        else if (source && !source.pos.isNearTo(this)) this.moveTo(source, { range: 1, reusePath: 15 });
        return;
    }
    if (container && !container.pos.isEqualTo(this)) {
        // Do not issue an exact-tile task when the outgoing keeper still
        // occupies the container. The successor can approach the source
        // normally so cleanup can hand over once it is in working range.
        const occupied = container.pos.lookFor(LOOK_CREEPS).length > 0;
        if (!occupied) {
            this.addTask(UtilsTask.task(container, "concatStationSources"));
            this.addTaskAndExec(UtilsTask.task(container, "goToPop"));
            return;
        }
        if (source && !source.pos.isNearTo(this)) {
            this.moveTo(source, { range: 1, reusePath: 15 });
            return;
        }
    } else if (source && !source.pos.isNearTo(this)) {
        this.addTask(UtilsTask.task(source, "concatStationSources"));
        this.addTaskAndExec(UtilsTask.task(source, "goToNearPop"));
        return;
    }
    if (task.keeperArrivalPending && source) pro.recordKeeperArrival(this, task, station);

    // **容器满了就别挖**（2026-11-12，与主房 harvestEnergyKeeper 的
    // harvestSinkFree 同源 —— 那条闸 0.78.234 只加在主房，外矿这条漏了）。
    //
    // 外矿 keeper 站在矿点容器上挖矿，产出先落进脚下容器；容器顶满之后每一 tick
    // 的产量直接掉在地上按 0.5%/tick 衰减。实测 W26N59 (29,5)：容器 2000/2000
    // 期间，源 (29,4) 仍以 10.3/tick 下降，同格地面堆 2,728→2,840 上涨 ——
    // 这段产量是纯损失。判据只看「这一 tick 的溢出有没有地方去」：自己身上有余量、
    // 或脚下容器还有余量，任一成立就照常挖（能量被接住，不是浪费）。外矿不判 link：
    // 外矿房没有 stationUpgrade 记忆，link 永不转出，把「link 没满」算成 sink 等于恒真。
    const harvestSinkFree = this.store.getFreeCapacity(RESOURCE_ENERGY) > 0
        || !!(container && container.store.getFreeCapacity(RESOURCE_ENERGY) > 0);
    // Reservation can double capacity mid-cycle without adding energy.
    // A miner constructing its own container needs that energy immediately.
    const site = !container && pro.ensureOuterKeeperContainerSite(this, source);
    if (source && harvestSinkFree && source.energy
        && (site || (source.energy + 100) / source.energyCapacity > (source.ticksToRegeneration || 300) / 300)) {
        this.harvest(source);
    }
    // 站在容器上挖矿：store 满后的溢出能量自动进入脚下容器，无需 transfer；
    // 容器也满时溢出直接掉地（所以上面那道闸必须存在）。若容器被占只能站旁边，
    // 则仍手动 transfer 兜底，避免能量滞留 keeper 身上/掉地上。
    if (container && this.store[RESOURCE_ENERGY] > 0) {
        if (container.hits < container.hitsMax * 0.95 && this.ticksToLive % 3 === 0) {
            this.repair(container);
        }
        if (!this.pos.isEqualTo(container)) {
            this.transfer(container, RESOURCE_ENERGY);
        }
    }
    if (this.store.getFreeCapacity(RESOURCE_ENERGY) < this.getPartCnt(WORK) * 2) {
        const target = site || this.room.constructionSite?.find((e: any) => e.pos.isNearTo(this));
        if (target) this.build(target);
    }

    if (container && (global.taskDispatchThrottle === false || this.ticksToLive % 7 < 2)) {
        // 捡起掉落的能量 / 尸体能量，再转进容器
        const dropEnergy = this.pos.lookFor(LOOK_ENERGY).head();
        if (dropEnergy) {
            this.pickup(dropEnergy);
            this.transfer(container, RESOURCE_ENERGY);
        }
        const tombstone = this.pos.lookFor(LOOK_TOMBSTONES).head();
        if (tombstone) {
            this.withdraw(tombstone, RESOURCE_ENERGY);
            this.transfer(container, RESOURCE_ENERGY);
        }
    }
};

/**
 * 外矿矿物 keeper：把矿采进旁边的容器。
 *
 * 矿物记录挂在 StationMineral.stationName（一房一条、不按 id 分桶），不是本模块的
 * "stationSources" —— 原来按 [pro.stationName][task.id] 取到 undefined，下一行
 * station["container"] 必定抛 TypeError（外矿矿物爬一旦出生每 tick 报错）。
 * mineral/container 必须声明在 if/else 之外：收尾的「捡尸体/捡掉落物」块也要用，
 * 原来它们在 else 块里是 let，收尾块执行必然 ReferenceError（Memory.codeHealth
 * errorCount 4198 那条）。
 */
Creep.prototype.harvestMineralOuterKeeper = function (this: any): void {
    const task = this.headTask();
    if (task && (global.StrategyOuterHarvest?.hasStopRemoteFlag?.(task.roomName) || Memory.stopOuterMineral || pro.isKeeperRoom?.(Game.rooms?.[task.roomName], task.roomName))) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    if (task && pro.outerRetreatCheck(task.roomName)) return pro.outerRetreatMove(this, false);
    const mineral: any = Game.getObjectById(task.id);
    const station = Memory.rooms[task.roomName] && Memory.rooms[task.roomName][StationMineral.stationName];
    const container: any = station && Game.getObjectById(station.container);
    if (task.roomName !== this.room.name) {
        if (!pro.outerTransitHold(this, task.roomName)) this.goTo(task);
        return;
    }
    const mineralType = mineral?.mineralType || station?.resType;
    const cFree = container?.store?.getFreeCapacity?.() || 0;
    if (!container || !mineral || mineral.mineralAmount === 0) {
        // Deliver the last batch even when the container expired mid-trip.
        if (this.store[mineralType] > 0) {
            const dest = container && cFree > 0 ? container : this.mainRoom()?.storage;
            if (dest) {
                if (this.transfer(dest, mineralType) === ERR_NOT_IN_RANGE) this.moveTo(dest);
                return;
            }
        }
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    const home = this.mainRoom?.();
    const work = this.getActiveBodyparts?.(WORK) || 30;
    const repairFuel = container.hits && home && mineralRepairFuel(mineral, container,
        mineralTrip(task.roomName, home.name), work);
    if (repairFuel && this.pos.isNearTo(container)) {
        if (this.store.energy > 0 && (this.room.extractor?.cooldown || !cFree || container.hits <= CONTAINER_DECAY * 2)) {
            this.repair(container);
            return;
        }
        const take = Math.min(repairFuel, work, container.store.energy || 0, this.store.getFreeCapacity());
        if (!this.store.energy && take > 0 && (this.room.extractor?.cooldown || !cFree)) {
            this.withdraw(container, RESOURCE_ENERGY, take);
            return;
        }
    }
    let plannedUnload = 0;
    if (container && this.pos.isNearTo(container) && cFree > 0 && this.store) {
        const carryM = mineralType ? (this.store[mineralType] || 0) : 0;
        if (carryM > 0) {
            this.transfer(container, mineralType);
            plannedUnload = Math.min(carryM, cFree);
        } else if (!repairFuel && (this.store[RESOURCE_ENERGY] || 0) > 0) {
            this.transfer(container, RESOURCE_ENERGY);
        }
    }
    if (container && !container.pos.isEqualTo(this)) {
        this.addTask(UtilsTask.task(container, "concatStationSources"));
        this.addTaskAndExec(UtilsTask.task(container, "goToPop"));
        return;
    }
    if (mineral && mineral.mineralAmount > 0) {
        // 出兵主房能量储备过少 → 暂停采集（用户 2026-11-29）。外矿房没有 storage，
        // 真正出能量的是主房；挖出来的矿还要占 spawn 预算去换矿爬/搬运。
        if (home && global.StationMineral && global.StationMineral.energyTooLowToMine
            && global.StationMineral.energyTooLowToMine(home)) return;
        const freeCap = mineralType && this.store.getFreeCapacity
            ? this.store.getFreeCapacity(mineralType) : 0;
        if (freeCap + plannedUnload <= 0) return;
        this.harvest(mineral);
    }
    if (!repairFuel && this.ticksToLive % 17 === 0 && this.ticksToLive > 40 && container
        && container.store.getFreeCapacity() > 50) {
        // 容器没空位就不捡（捡了卸不下，200 容量的爬会被自己拿的东西塞死，
        // harvest ERR_FULL + repair 空操作 = 卡到老死）。搬运爬会来清出空间。
        const tombstone = this.pos.findInRange(FIND_TOMBSTONES, 3).head();
        if (tombstone && mineral && tombstone.store[RESOURCE_ENERGY] > 0) {
            this.transfer(container, mineral.mineralType);
            this.withdraw(tombstone, RESOURCE_ENERGY);
        }
        const dropEnergy = this.pos.findInRange(FIND_DROPPED_RESOURCES, 3).head();
        if (dropEnergy && mineral) {
            this.transfer(container, mineral.mineralType);
            this.pickup(dropEnergy);
        }
        // 顺手捡到的能量必须当 tick 卸进容器，不能在身上过夜。
        //
        // 体型是 {MOVE:15, WORK:30, CARRY:4} —— 只有 200 容量。能量留在身上就占满
        // store，之后每一 tick 的 harvest(mineral) 都返回 ERR_FULL；而兜底的
        // repair(container) 在容器满血时是空操作，能量永远倒不掉 —— 整只采集爬卡到
        // 老死，而 trySpawnOuterMineralKeeper 看到「有采集爬」就不会补员，链断一轮。
        if (this.store.getUsedCapacity(RESOURCE_ENERGY) > 0) {
            this.transfer(container, RESOURCE_ENERGY);
        }
    }
};

/**
 * 外矿矿物搬运：矿物容器 → 主房 storage，来回跑。
 *
 * 外矿的矿物没有任何搬运链：harvestMineralOuterKeeper 是固定采集爬，只会把 H 塞进
 * 旁边的容器；trySpawnOuterHarCarrier 只遍历 stationSources，不认 stationMineral。
 * 也就是说容器满了之后矿物就永远堆在外矿。这里补上搬运那一环。
 *
 * 不复用 harvestEnergyOuterCarry 是因为它整条链路把 RESOURCE_ENERGY 写死
 * （fillRes / 路点缓存 / 修路任务），改成通用资源要动十几处，风险大得多。
 */
Creep.prototype.harvestMineralOuterCarry = function (this: any): void {
    const task = this.headTask();
    if (task && (global.StrategyOuterHarvest?.hasStopRemoteFlag?.(task.roomName) || Memory.stopOuterMineral || pro.isKeeperRoom?.(Game.rooms?.[task.roomName], task.roomName))) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    const home = Game.rooms[task.homeRoom] || this.mainRoom();
    const storage = home?.storage;
    const data = Memory.rooms[task.roomName]?.[StationMineral.stationName];
    const resType = data?.resType;
    const container: any = data?.container && Game.getObjectById(data.container);
    const mineral: any = data?.id && Game.getObjectById(data.id);
    const loaded = this.store.getUsedCapacity() > 0;
    const fuelTrip = loaded && task.repairDelivery && this.store.energy > 0;
    if (loaded && (!fuelTrip || !mineral?.mineralAmount || !container)) {
        delete task.repairDelivery;
        if (this.room.name === task.roomName && pro.outerRetreatCheck(task.roomName))
            return pro.outerRetreatMove(this, false);
        if (!storage || pro.outerTransitHold(this, home.name)) return;
        if (!this.pos.isNearTo(storage)) return this.moveTo(storage, {reusePath:20});
        for (const res in this.store) {
            if (this.store[res as ResourceConstant] > 0) this.transfer(storage, res as ResourceConstant);
        }
        return;
    }
    if (pro.outerRetreatCheck(task.roomName)) return pro.outerRetreatMove(this, false);
    if (pro.outerTransitHold(this, task.roomName)) return;
    if (!container || !resType || (mineral?.mineralAmount === 0 && !container.store[resType])) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    if (fuelTrip && this.pos.isNearTo(container)) {
        if (task.deliveryStarted === undefined) task.deliveryStarted = Game.time;
        if (Game.time - task.deliveryStarted > 5) {
            delete task.repairDelivery;
            delete task.deliveryStarted;
            return;
        }
        // Make space by collecting minerals first if the box is full.
        if ((container.store.getFreeCapacity() || 0) >= this.store.energy) {
            if (this.transfer(container, RESOURCE_ENERGY) === OK) {
                delete task.repairDelivery;
                delete task.deliveryStarted;
            }
        } else if (container.store[resType] && this.store.getFreeCapacity() > 0) {
            this.withdraw(container, resType);
        } else delete task.repairDelivery;
        return;
    }
    if (!loaded && storage && this.room.name === home.name && this.pos.isNearTo(storage)
        && mineral?.mineralAmount && container.hits && !StationMineral.energyTooLowToMine(home)) {
        const trip = mineralTrip(task.roomName, home.name);
        const needed = mineralRepairFuel(mineral, container, trip, 30);
        const amount = Math.min(needed - (container.store.energy || 0), 500, Math.floor(this.store.getCapacity() / 2));
        if (amount > 0 && this.ticksToLive > trip * 2 + 50 && !(data.fuelUntil > Game.time)
            && this.withdraw(storage, RESOURCE_ENERGY, amount) === OK) {
            delete task.deliveryStarted;
            task.repairDelivery = true;
            data.fuelUntil = Game.time + trip + 30;
            return;
        }
    }
    if (!this.pos.isNearTo(container)) {
        this.moveTo(container, { reusePath: 20, visualizePathStyle: { stroke: "#fffa00" } });
        return;
    }
    const cap = this.store.getCapacity(resType) || this.store.getCapacity();
    const storedH = container.store[resType] || 0;
    const mining = mineral && mineral.mineralAmount > 0;
    // 拉矿批次线封顶 500（约半车）：旧线 0.8*cap（1250 车 = 1000）高于清能量线（2000/2 = 1000），
    // 结果容器里能量先到 1000、矿在 1000 以下徘徊时车一直搬能量不搬矿。先把 K 拉回合理阈值。
    const minBatch = Math.max(100, Math.min(500, Math.floor(cap * 0.4)));
    if (storedH > 0 && (storedH >= minBatch || !mining)) {
        this.withdraw(container, resType);
        return;
    }
    // 矿不够一趟时，清能量防堵：超过容器 35% 或容器快满（自由空间 <200）就清回家。
    const energyStored = container.store[RESOURCE_ENERGY] || 0;
    const containerCap = container.store.getCapacity();
    const containerFree = typeof container.store.getFreeCapacity === "function"
        ? container.store.getFreeCapacity() : containerCap - container.store.getUsedCapacity();
    if (energyStored > 0 && !(mining && container.hits && mineralRepairFuel(mineral, container, mineralTrip(task.roomName, home.name), 30))
        && (energyStored > containerCap * 0.35 || containerFree < 200)) {
        this.withdraw(container, RESOURCE_ENERGY);
        return;
    }
};

/**
 * 修外矿矿物容器（自循环，不写死任务栈）。
 *
 * 容器 5000 进度，build 是 1 能量换 1 进度，而爬身上只有几百容量，所以必须来回运。
 * 每 tick 看状态自己补一步：先到工地，能量空了只从**本房最近的矿点容器**取能量
 * （不返回主房 storage，外矿往返太远），装满/取完回来继续修。
 * 容器建成后（data["container"] 由 StationMineral.update 写上）回收，不留闲爬。
 */
Creep.prototype.buildOuterMineralContainer = function (this: any): void {
    const task = this.headTask();
    if (task && (global.StrategyOuterHarvest?.hasStopRemoteFlag?.(task.roomName) || Memory.stopOuterMineral || pro.isKeeperRoom?.(Game.rooms?.[task.roomName], task.roomName))) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    if (task && pro.outerRetreatCheck(task.roomName)) return pro.outerRetreatMove(this, false);
    const rm = Memory.rooms[task.roomName];
    const data = rm && rm[StationMineral.stationName];
    const container: any = data && Game.getObjectById(data.container);
    if (!data || container) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    const site: any = (data.containerSite && Game.getObjectById(data.containerSite))
        || Game.getObjectById(task.id);
    if (!site) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    const empty = this.store[RESOURCE_ENERGY] === 0;
    let energyBox: any = null;
    let nearestBox: any = null;
    if (empty) {
        const containers = (this.room.find(FIND_STRUCTURES) || [])
            .filter((e: any) => e && e.structureType === STRUCTURE_CONTAINER && e.store);
        let targetRange = Infinity;
        let nearestRange = Infinity;
        for (const box of containers) {
            const d = this.pos.getRangeTo(box.pos);
            if (d < nearestRange) { nearestRange = d; nearestBox = box; }
            if (!(box.store[RESOURCE_ENERGY] > 0)) continue;
            if (d < targetRange) { targetRange = d; energyBox = box; }
        }
    }
    // 空能量时先去有能量的矿点容器取能，即使当前已在工地 3 格内：
    // 否则会「进 3 格圈→出门找能量→出圈立刻回头」在两格之间永久乒乓（E55S25 实测）。
    if (empty && energyBox) {
        if (this.pos.isNearTo(energyBox)) {
            this.withdraw(energyBox, RESOURCE_ENERGY);
            return;
        }
        this.moveTo(energyBox, { range: 1, reusePath: 15 });
        return;
    }
    if (!this.pos.inRangeTo(site, 3)) {
        if (pro.outerTransitHold(this, task.roomName)) return;
        this.moveTo(site, { range: 3, visualizePathStyle: { stroke: "#fffa00" } });
        return;
    }
    if (empty) {
        // 都没有能量就靠到最近的容器旁等 keeper 产能量
        if (!nearestBox || this.pos.isNearTo(nearestBox)) return;
        this.moveTo(nearestBox, { range: 1, reusePath: 15 });
        return;
    }
    this.build(site);
};

// 同房间同一 tick 的 keeper 可能都没看到工地。把「空房」结果只保留到当前 tick，
// 避免每只爬都重新读取/扫描空列表；下一 tick 必定重查，不在 Memory 留负缓存。
let keeperEmptyConstructionRoomsTick = -1;
let keeperEmptyConstructionRooms: any = Object.create(null);

function getKeeperConstructionSites(room: any): any[] | undefined {
    if (keeperEmptyConstructionRoomsTick !== Game.time) {
        keeperEmptyConstructionRoomsTick = Game.time;
        keeperEmptyConstructionRooms = Object.create(null);
    }
    if (keeperEmptyConstructionRooms[room.name]) return undefined;
    const sites = room.constructionSite;
    if (!sites || sites.length === 0) {
        keeperEmptyConstructionRooms[room.name] = true;
        return undefined;
    }
    return sites;
}

// 每房每 tick「tile → 最早列表序号工地」索引。旧实现在没有邻接工地时
// keeperCsId 恒 undefined，导致每 tick 对全房工地 .find(isNearTo)；改为 O(9)
// 邻格查表。必须保留 .find 语义：多个邻接工地取列表序号最早者（同格多个工地也
// 取最早），房间边缘外无工地、不得越界。
let keeperSiteIndexTick = -1;
let keeperSiteIndexRooms: any = Object.create(null);

function getKeeperSiteTileIndex(room: any): any {
    if (keeperSiteIndexTick !== Game.time) {
        keeperSiteIndexTick = Game.time;
        keeperSiteIndexRooms = Object.create(null);
    }
    if (room.name in keeperSiteIndexRooms) return keeperSiteIndexRooms[room.name];
    const sites = getKeeperConstructionSites(room);
    if (!sites) return (keeperSiteIndexRooms[room.name] = null);
    const index: any = Object.create(null);
    for (let i = 0; i < sites.length; i++) {
        const p = sites[i].pos;
        const key = p.x * 50 + p.y;
        if (index[key] === undefined) index[key] = i;
    }
    return (keeperSiteIndexRooms[room.name] = { sites, index });
}

/** 取 8 邻格内最早的工地（没有则 undefined）。 */
function keeperNearestSite(room: any, pos: any): any {
    const entry = getKeeperSiteTileIndex(room);
    if (!entry) return undefined;
    let best: number | undefined;
    for (let dx = -1; dx <= 1; dx++) {
        const x = pos.x + dx;
        if (x < 0 || x > 49) continue;
        for (let dy = -1; dy <= 1; dy++) {
            const y = pos.y + dy;
            if (y < 0 || y > 49) continue;
            const i = entry.index[x * 50 + y];
            if (i !== undefined && (best === undefined || i < best)) best = i;
        }
    }
    return best === undefined ? undefined : entry.sites[best];
}

/**
 * 主房矿点 keeper：站矿点容器上采矿，优先向矿点 link 转能量。
 *
 * 关键取舍（都有现场依据）：
 *  · 自身/容器/link 满时**不能停止 harvest**：引擎满载时会把溢出 drop 到脚下，
 *    站容器上就是落进容器；反之源里的能量永远采不完（用户 2026-11-30）。
 *  · repair/build 的引擎优先级高于 harvest，同 tick 会顶掉采集 —— 所以维护只在
 *    「本 tick 没有可采能量」时做（E41S29 复现：每 3 tick 修容器让源少采一轮）。
 *  · 只往 link 倒；link 满不倒，原地产出由引擎落脚下。容器积压仍可 withdraw 给 link。
 */
Creep.prototype.harvestEnergyKeeper = function (this: any): void {
    const task = this.headTask();
    if (task.roomName !== this.room.name) {
        this.goTo(task);
        return;
    }
    const station = Memory.rooms[task.roomName]?.[pro.stationName]?.[task.id];
    if (!station) return;
    const container: any = Game.getObjectById(station.container);
    if (container && !container.pos.isEqualTo(this)) {
        const occupied = container.pos.lookFor(LOOK_CREEPS).length > 0
            || container.pos.lookFor(LOOK_POWER_CREEPS).length > 0;
        if (!occupied) {
            // 站到容器上：creep 站在 container 上挖矿时，store 满后的溢出能量自动
            // 进入脚下的容器（Screeps 机制），无需每 tick transfer。
            const opts: MoveToOpts = { range: 0, reusePath: 15 };
            if (Game.shard?.name !== "shard3" || Game.cpu.bucket >= 8000) opts.visualizePathStyle = { stroke: "#67ffed" };
            this.moveTo(container, opts);
            return;
        }
    }
    // 容器被占或不在采矿范围时，仍按矿点位置决定站位。
    const source: any = Game.getObjectById(task.id);
    if (!source) return;
    if (!source.pos.isNearTo(this)) {
        const opts: MoveToOpts = { range: 1, reusePath: 15 };
        if (Game.shard?.name !== "shard3" || Game.cpu.bucket >= 8000) opts.visualizePathStyle = { stroke: "#67ffed" };
        this.moveTo(source, opts);
        return;
    }
    if (task.keeperArrivalPending) pro.recordKeeperArrival(this, task, station);
    const ttl = this.ticksToLive || 0;
    const freeEnergyCapacity = this.store.getFreeCapacity(RESOURCE_ENERGY);
    // 引擎 harvest 满载时仍会先把产量加进 store，再把超出容量那部分 drop 到爬脚下；
    // keeper 站在 container 上，落点就是容器格。所以不能因为自身/容器/link 满就
    // 停止 harvest，否则源里的能量永远采不完（用户 2026-11-30）。
    const canHarvest = !!((source.energy + 300) / source.energyCapacity
        > (source.ticksToRegeneration || 300) / 300 && source.energy);
    const skipHarvest = canHarvest && pro.skipKeeperHarvestForCpu(this, source, station);
    const maintenanceDue = ttl % 3 === 0 || freeEnergyCapacity <= 0;
    const dropDue = !!container && (global.taskDispatchThrottle === false || ttl % 6 <= 1);
    if (skipHarvest && !maintenanceDue && !dropDue) {
        const dontPullMe = ttl % 40 !== 0;
        if (this.memory.dontPullMe !== dontPullMe) this.memory.dontPullMe = dontPullMe;
        return;
    }
    // 搬到作业位前不需要 link 状态；把这些对象查询挪到抵达分支之后，避免每 tick
    // 行进时都解析 link/link2（双 link 房尤其多一次 getObjectById）。
    let link: any = station.link ? Game.getObjectById(station.link) : undefined;
    // link2 只有双 link 房才有。只在两种情况需要：主 link 缺失，或主 link 满（==800）
    // 且比 link2 多 —— 主 link 不满时查了也是白查。
    let link2: any;
    if (!link || link.store[RESOURCE_ENERGY] === 800) {
        link2 = station.link2 ? Game.getObjectById(station.link2) : undefined;
    }
    if (!link && link2) link = link2;
    if (link && link2 && (link.store.getUsedCapacity(RESOURCE_ENERGY) > link2.store.getUsedCapacity(RESOURCE_ENERGY))
        && link.store[RESOURCE_ENERGY] === 800) link = link2;
    const notLinkFull = link && link.store[RESOURCE_ENERGY] !== 800;
    let harvested = false;
    if (canHarvest && !skipHarvest) {
        this.harvest(source);
        harvested = true;
    }
    if (maintenanceDue) {
        const nearFull = freeEnergyCapacity < this.getPartCnt(WORK) * 2;
        // 让采集优先，维护留到本 tick 没有可采能量时再做。
        if (nearFull && !harvested) {
            // 工地扫描按 9 tick 节流（附近工地几乎不变），避免每 tick filter 全房工地
            if (ttl % 9 === 0 || !this.memory.keeperCsId) {
                const cs = keeperNearestSite(this.room, this.pos);
                const csId = cs ? cs.id : undefined;
                if (this.memory.keeperCsId !== csId) this.memory.keeperCsId = csId;
            }
            const constructionSite: any = this.memory.keeperCsId ? Game.getObjectById(this.memory.keeperCsId) : undefined;
            if (constructionSite) {
                this.build(constructionSite);
            } else if (container && container.hits / container.hitsMax < 0.9) {
                this.repair(container);
            } else if (link && link.hits / link.hitsMax < 0.9) {
                this.repair(link);
            }
        }
        // 只往 link 倒；link 满就不倒，原地产出的多余能量由引擎落脚下。
        if (notLinkFull && container && nearFull) {
            this.transfer(link, RESOURCE_ENERGY);
            if (container.store.getUsedCapacity(RESOURCE_ENERGY) > this.getPartCnt(CARRY) * 50) {
                this.withdraw(container, RESOURCE_ENERGY);
            }
        }
    }

    if (dropDue) {
        // 捡起掉落的能量 / 尸体能量，link 未满时倒进容器
        const dropEnergy = this.pos.lookFor(LOOK_ENERGY).head();
        if (dropEnergy) {
            this.pickup(dropEnergy);
            if (!notLinkFull) this.transfer(container, RESOURCE_ENERGY);
        }
        const tombstone = this.pos.lookFor(LOOK_TOMBSTONES).head();
        if (tombstone) {
            this.withdraw(tombstone, RESOURCE_ENERGY);
            if (!notLinkFull) this.transfer(container, RESOURCE_ENERGY);
        }
    }
    const dontPullMe = ttl % 40 !== 0;
    if (this.memory.dontPullMe !== dontPullMe) this.memory.dontPullMe = dontPullMe;
};

/**
 * worker 兼职采矿（主房矿点）。
 *
 * 空手时优先取能量而不是挖源：先取源旁容器，storage 健康（>1 万）再取 storage，
 * 只有仓库真的没能量才挖源兜底；满载时不进容器直接弹任务，
 * 让策略给 worker 派 fillHive —— 低级房 hive 永远第一优先级（用户 2026-11-18）。
 */
Creep.prototype.harvestEnergy = function (this: any): void {
    const task = this.lastTask();
    const station = this.room.memory[pro.stationName] && this.room.memory[pro.stationName][task.id];
    // 主房有 storage（高等级）：该源已有活 keeper 时 worker 顶替挖矿结束，
    // 交还任务让出容器格，否则 worker 占容器格会卡死 keeper（E53S21 复现）。
    if (this.mainRoom().storage
        && station && station.creeps && station.creeps.some((id: string) => {
            const c = Game.getObjectById(id as any);
            return c && (c as any).ticksToLive;
        })) {
        this.popTask();
        return;
    }
    // 空手：优先取能量，不随便挖源 —— 先取源旁容器，storage 健康再取 storage；
    // 只有仓库确实没能量才挖源（最后兜底）。
    if (this.store[RESOURCE_ENERGY] === 0) {
        const container: any = station && Game.getObjectById(station.container);
        if (container && container.store[RESOURCE_ENERGY] > 0) {
            if (this.pos.isNearTo(container)) {
                const amount = Math.min(container.store[RESOURCE_ENERGY], this.store.getFreeCapacity(RESOURCE_ENERGY));
                if (this.withdraw(container, RESOURCE_ENERGY, amount) === OK) this.popTask();
            } else {
                this.moveTo(container, { reusePath: 15 });
            }
            return;
        }
        const storage = this.mainRoom().storage;
        if (storage && storage.store[RESOURCE_ENERGY] > 10000) { // storage 健康才取，避免抽干
            if (this.pos.isNearTo(storage)) {
                const amount = Math.min(storage.store[RESOURCE_ENERGY], this.store.getFreeCapacity(RESOURCE_ENERGY));
                if (this.withdraw(storage, RESOURCE_ENERGY, amount) === OK) this.popTask();
            } else {
                this.moveTo(storage, { reusePath: 15 });
            }
            return;
        }
    }
    // 满载：有 carrier 且源旁有 container 时先放进 container 让 carrier 搬运，
    // 否则自己带回去（worker 自给自足路径，避免 carrier 挂机）。
    // **hive 缺能时不进容器**：直接弹任务，让策略给 worker 派 fillHive ——
    // 低级房 hive 永远是第一优先级（用户 2026-11-18），绕一次容器转手会多花几十 tick。
    if (this.store.getFreeCapacity(RESOURCE_ENERGY) <= this.getActiveBodyparts(WORK) * 2) {
        const container: any = station && Game.getObjectById(station.container);
        if (container && this.pos.isNearTo(container) && this.room.creeps("carrier", false).length > 0
            && !(global.StationHive && StationHive.HiveNeedToFill(this.room))) {
            const code = this.transfer(container, RESOURCE_ENERGY);
            if (code === ERR_FULL || this.store[RESOURCE_ENERGY] === 0) this.popTask();
            return;
        }
        this.popTask();
    }
    if (task.roomName !== this.room.name) {
        this.goTo(task);
    } else {
        const source: any = Game.getObjectById(task.id);
        if (source && !source.pos.isNearTo(this)) {
            this.addTaskAndExec(UtilsTask.task(source, "goToNearPop"));
            return;
        }
        if (!source || source.energy === 0) {
            this.popTask();
            return;
        }
        this.harvest(source);
    }
    // 满载且相邻主房 storage/terminal（或矿区 container）：直接填充，不依赖 fillRes
    // 任务链 —— 路径终点若未紧贴 storage，任务链可能永不触发填充。
    if (this.store[RESOURCE_ENERGY] > 0 && this.room.my) {
        const storage = this.mainRoom().storage;
        if (storage && this.pos.isNearTo(storage)) {
            this.transfer(storage, RESOURCE_ENERGY);
        }
    }
    if (this.ticksToLive % 4 === 0) {
        const dropEnergy = this.pos.lookFor(LOOK_ENERGY).head();
        if (dropEnergy) this.pickup(dropEnergy);
        const tombstone = this.pos.lookFor(LOOK_TOMBSTONES).head();
        if (tombstone) this.withdraw(tombstone, RESOURCE_ENERGY);
    }
};

/**
 * 占矿：Memory.contestRooms[room] 显式开启后，对「别人 reserved / 别人在采」的外矿房
 * 派一只小 ATTACK 驻守。
 *   · 目标优先级：带 CLAIM 的 reserver > 最近的其它他方爬；Invader / Source Keeper
 *     不归它管（现有 outer defense 负责）。
 *   · 清场后驻守控制器；reservation 仍是别人的时由我方 reserver 磨（本爬无 CLAIM）。
 *   · 清场且 reservation 归我方/为空满 120 tick → 回收，经济补员恢复。
 * 经济（keeper/carrier）在占矿期间由 strategy 跳过，避免替对方喂容器。
 */
Creep.prototype.outerOccupy = function (this: any): void {
    const task = this.headTask();
    if (!task) return;
    // 占矿开关撤销（用户 2026-12-03）：立即回收，不再继续交战。
    if (!Memory.contestRooms || !Memory.contestRooms[task.roomName]) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    if (task.roomName !== this.room.name) {
        this.moveTo(new RoomPosition(25, 25, task.roomName), { range: 18 });
        return;
    }
    const targets = this.room.find(FIND_HOSTILE_CREEPS).filter((c: any) => c.owner
        && c.owner.username !== "Invader" && c.owner.username !== "Source Keeper");
    if (targets.length) {
        delete this.memory.occupyClearSince;
        // 对方带武装时先清武装：防守爬会在我们打 reserver/矿工时反杀。
        const armed = targets.filter((c: any) => typeof c.getActiveBodyparts === "function"
            && (c.getActiveBodyparts(ATTACK) > 0 || c.getActiveBodyparts(RANGED_ATTACK) > 0));
        const reserver = targets.find((c: any) => c.getActiveBodyparts(CLAIM) > 0);
        const target = armed.length ? this.pos.findClosestByRange(armed)
            : (reserver || this.pos.findClosestByRange(targets));
        const code = this.attack(target);
        if (code === ERR_NOT_IN_RANGE) this.moveTo(target, { range: 1 });
        else if (code !== OK && code !== ERR_NO_BODYPART && this.hits < this.hitsMax && this.getActiveBodyparts(HEAL)) this.heal(this);
        return;
    }
    const controller = this.room.controller;
    if (controller && controller.reservation && controller.reservation.username !== WHO_AM_I) {
        // 没有 CLAIM 帮不上忙，驻守等 reserver 磨掉。
        delete this.memory.occupyClearSince;
        return this.moveTo(controller, { range: 3 });
    }
    this.memory.occupyClearSince = this.memory.occupyClearSince || Game.time;
    if (!Memory.contestRooms || !Memory.contestRooms[task.roomName]
        || Game.time - this.memory.occupyClearSince > 120) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    if (controller) this.moveTo(controller, { range: 3 });
};

/** 外矿 reserver：磨掉别人的 reservation 或维持我方 reservation。 */
Creep.prototype.reserveOuterHar = function (this: any): void {
    const task = this.headTask();
    if (task && global.StrategyOuterHarvest?.hasStopRemoteFlag?.(task.roomName)) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    if (task) {
        // 用房间对象时 outerRetreatCheck 会**就地观测**并写入威胁记忆；原来传字符串
        // 只读旧记忆 —— 经济被占矿闸停掉后没人观测，reserver 会带着过期状态直接
        // 走进有武装防守爬的房间。
        const probe = this.room && this.room.name === task.roomName ? this.room : task.roomName;
        if (pro.outerRetreatCheck(probe)) return pro.outerRetreatMove(this, false);
        // 占矿期对方武装未清：在房外等待，由 occupier 先打。
        const occ = Memory.rooms && Memory.rooms[task.roomName] && Memory.rooms[task.roomName].outerOccupied;
        if (occ && occ.armed && Game.time - occ.at <= 500) return pro.outerRetreatMove(this, false);
    }
    if (task && task.roomName !== this.room.name) {
        if (!pro.outerTransitHold(this, task.roomName)) this.goTo(task); // reserver 目标是控制器，不走矿区道路
    } else {
        const controller: any = this.headTaskObj();
        const stand = controller && pro.reserveOuterHarStandPos(this, controller);
        if (controller && controller.reservation && controller.reservation.username !== WHO_AM_I) {
            const code = this.attackController(controller);
            if (code === ERR_NOT_IN_RANGE) {
                if (stand) this.moveTo(stand, { range: 0, reusePath: 10 });
                else this.moveTo(controller);
            } else if (stand && !this.pos.isEqualTo(stand)) {
                this.moveTo(stand, { range: 0, reusePath: 10 });
            }
        } else if (controller) {
            const code = this.reserveController(controller);
            if (code === ERR_NOT_IN_RANGE) {
                if (stand) this.moveTo(stand, { range: 0, reusePath: 10 });
                else this.moveTo(controller);
            } else if (stand && !this.pos.isEqualTo(stand)) {
                // 已经能 reserve，但当前格可能压在外矿路上；先挪到旁侧站位。
                this.moveTo(stand, { range: 0, reusePath: 10 });
            }
        }
    }
    this.memory.dontPullMe = this.ticksToLive % 3 !== 0; // 给爬让路
};

/** 登记外矿搬运爬（只在内容变化时写回，避免 Memory 每 tick 全量序列化）。 */
Creep.prototype.registerStationSourcesCarryOutRoom = function (this: any): void {
    const headTask = this.headTask();
    const rm = Memory.rooms[headTask.roomName];
    if (rm && rm[pro.stationName] && rm[pro.stationName][headTask.id]) {
        const source = rm[pro.stationName][headTask.id];
        const rmHarList: string[] = source.carryCreeps || [];
        // 原来每 tick 无条件重写整个数组，满编 carrier 会让 Memory 持续脏，
        // 而整份 Memory 每 tick 都要序列化一次；与 registerStationSources 对齐。
        let changed = false;
        const alive: string[] = [];
        for (const id of rmHarList) {
            if (Game.getObjectById(id as any)) alive.push(id);
            else changed = true;
        }
        if (!alive.includes(this.id)) {
            alive.push(this.id);
            changed = true;
        }
        if (changed) source.carryCreeps = alive;
    }
};

/**
 * 拆 invaderCore 的专队（任务处理器）。
 *
 * 关键：core 上面压着 rampart 时直接打 core 打不动 —— rampart 会挡住对其下方结构的
 * 伤害，所以先拆掉压在上面的 rampart 再打 core。规模由
 * StrategyOuterHarvest.coreBusterPlan 按 core 等级决定（一级单只；二级起带 HEAL）。
 */
Creep.prototype.coreBuster = function (this: any): void {
    const task = this.headTask();
    if (!task) return;
    // 行军段与攻击段必须用两个不同的移动缓存目标：若都指向 core 坐标，跨房路径缓存在
    // 跨过房间边界后会被攻击段的同目标 moveTo 复用，边界上 idx 错位导致爬原地不动，
    // 再被过路爬的对穿来回搬运（实测 W33N55(0,24)↔W34N55(49,24) 边界上每 15 tick
    // 振荡一次，40 分钟没前进一格）。行军只负责进房间，目标取房间中心。
    if (task.roomName !== this.room.name) {
        this.moveTo(new RoomPosition(25, 25, task.roomName), { range: 20 });
        return;
    }
    // 取目标必须在进房之后：行军途中目标房无视野，Game.getObjectById 恒 null，
    // 旧顺序会把它当成「core 没了」直接回收 —— 跨房拆核队永远到不了。
    let core: any = task.id ? Game.getObjectById(task.id) : undefined;
    if (!core) {
        core = this.room.find(FIND_STRUCTURES).find((e: any) => e.structureType === STRUCTURE_INVADER_CORE);
        if (core) task.id = core.id;
    }
    if (!core) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    // 压在 core 上的外方 rampart（core 自带护盾）必须先拆。
    const barrier = core.pos.lookFor(LOOK_STRUCTURES)
        .filter((e: any) => e.structureType === STRUCTURE_RAMPART && !e.my).head();
    const target: any = (barrier && barrier.hits > 0) ? barrier : core;
    // 引擎意图优先级：attack 的冲突表包含 heal/rangedHeal，同 tick 有 heal 时 attack
    // 不会执行；只有 RANGED_ATTACK 与 heal 不冲突。近战体型必须先 attack，自愈只能
    // 放在「这一 tick 打不到」的分支里（纯输出体型没有 HEAL，调用只返回 -12）。
    const ranged = this.getActiveBodyparts(RANGED_ATTACK) > 0;
    if (ranged && this.hits < this.hitsMax && this.getActiveBodyparts(HEAL) > 0) this.heal(this);
    // ranged 体型在 range 3 就能输出；跨房边界时 attack/rangedAttack 返回的是
    // -7 (ERR_INVALID_TARGET) 而不是 -2，所以只要攻击没真正生效就继续向 core 移动。
    const ret = ranged ? this.rangedAttack(target) : this.attack(target);
    if (ret === ERR_INVALID_TARGET && !barrier && core.ticksToDeploy > 0) {
        // core 还在无敌期（未部署，攻击恒 -7）：与其站到 ttl 耗尽，不如现在回收，
        // spawnCoreBuster 会在破防临近时重新派队。
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    if (!ranged && ret !== OK && ret !== ERR_NO_BODYPART
        && this.hits < this.hitsMax && this.getActiveBodyparts(HEAL) > 0) this.heal(this);
    if (ret !== OK && ret !== ERR_NO_BODYPART) this.moveTo(target, { range: ranged ? 3 : 1 });
};

/**
 * 外矿防守爬主循环：优先接战（含 T3 强化小队与 invader 双人组），其次救人，
 * 最后回自己认领的窝贴守。
 *
 * 核心纪律（都有实测依据）：
 *  · 只打**活体敌人**，不啃 invaderCore（拆核是 coreBuster 专队，core 10 万血拆不动，
 *    旧逻辑让防守爬离岗几十格去敲，窝区失守丢了 13 只爬）；
 *  · 威胁判定**全房统一**（任一 lair 半径内，或贴近任何己方爬），但按组分工：
 *    别组只有「比本组最近者还近 ≥20 格」才许接手；
 *  · 只有**距目标最近**的防守爬出手；已接战者不参与竞争，但邻近目标
 *    （ENGAGE_SPREAD 内）由同一只兼顾；
 *  · 治疗每 tick 都做（旧写法在有目标时 return，导致矿工被咬死）；
 *  · 近战打 Source Keeper 走 1v1 专规（绕无路沼泽、安全区预奶、贴身只砍不退）；非 Keeper 近战直接贴脸对拼；
 *  · 行军沿外矿路线（方向 -1），拿不到路线也**只朝房中心走、不 goTo(task)**。
 */
Creep.prototype.outerDefense = function (this: any): void {
    const task = this.headTask();
    const raid = global.OuterInvaderDefense;
    if (task?.outerInvaderOrder && raid) return raid.run(this, task);
    if (task && task.keeperInvaderRa) return pro.outerDefenseKeeperInvaderRa(this, task);
    const retreat = task && pro.outerRetreatCheck(task.roomName);
    const atMine = task && this.room.name === task.roomName;
    if (task && raid && (retreat || task.rangedKiter || task.invaderDuoSpawn)) {
        if (raid.guardLegacy(task.roomName, Game.rooms[task.roomName])) {
            if (this.hits < this.hitsMax && this.getActiveBodyparts(HEAL)) this.heal(this);
            return raid.retireLegacy(this, task, true);
        }
        if (task.rangedKiter || task.invaderDuoSpawn) {
            if (atMine && !retreat && pro.healOuterAfterInvader(this)) return;
            return raid.retireLegacy(this, task, false);
        }
    }
    if (task && task.rangedKiter) return pro.outerDefenseRangedKiter(this, task);
    if (retreat && atMine) this.memory.outerHealAfterInvader = true;
    if (!retreat && atMine && this.memory.outerHealAfterInvader
        && !pro.defenseHostiles(this.room).some((h: any) => pro.outerHostileIsThreat(h))) {
        if (pro.healOuterAfterInvader(this)) return;
        delete this.memory.outerHealAfterInvader;
    }
    // SK 巡逻只接可承受的小波次，重火力、混编和专项队已接手的波次先撤。
    const keeperRoomInvaderFight = retreat && retreat.invadersOnly && retreat.count <= 2
        && pro.isKeeperRoom(undefined, task.roomName)
        && this.getActiveBodyparts(ATTACK) >= 15
        && pro.keeperPatrolCanEngage(this, task.roomName);
    if (retreat?.npc && !keeperRoomInvaderFight && pro.isKeeperRoom(undefined, task.roomName)) {
        if (this.hits < this.hitsMax && this.getActiveBodyparts(HEAL)) this.heal(this);
        return pro.outerRetreatMove(this, false);
    }
    if (retreat && !keeperRoomInvaderFight && (retreat.count >= 2 || task.invaderDuoKey)) {
        if (task.invaderDuoKey && task.invaderDuoAbandoned === task.invaderDuoKey) {
            return pro.outerRetreatMove(this, false);
        }
        if (retreat.count >= 2) {
            if (pro.outerInvaderDuoFighter(task.roomName, retreat) !== this) {
                if (this.hits < this.hitsMax) this.heal(this);
                return pro.outerRetreatMove(this, false);
            }
            task.invaderDuoKey = retreat.duo.key;
        }
        if (this.room.name === task.roomName) return pro.fightOuterInvaderDuo(this, task, retreat);
        if (this.hits < this.hitsMax) this.heal(this);
    } else if (task?.invaderDuoSpawn) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    } else if (task?.invaderDuoKey) {
        delete task.invaderDuoKey;
        delete task.invaderDuoContact;
    }
    // T3 强化的小队防守爬：目标房 invader 清干净一段时间 → 回主房贴 spawn 回收。
    // 放在最前面：回收期间不再接战、不再巡逻，直接走人。
    if (pro.squadDefenderShouldRecycle(this, task)) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    // 普通矿房清干净之后没有岗位可守（没窝 ⇒ outerDefensePosts 为空），
    // 不退役就会一直站到 ttl 耗尽（实测 shard2 E52S29 站了 2 只）。
    if (pro.outerDefenderIdleShouldRetire(this, this.room)) {
        delete this.memory.targetId;
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    if (task.roomName !== this.room.name) {
        // 行军：沿**外矿路线**一格一格走到矿区。不能把「目标房里的坐标」直接交给
        // moveTo —— 引擎判定跨房目标的距离只用房内格差，实测 W33N55(8,37) 到
        // (25,25,W34N55) 的 getRangeTo 返回 17，于是 moveTo(...,{range:20}) 让出兵房
        // 大半张图都算「已到达」⇒ 防守爬一出生就原地站死（3 只分别卡 287/1319/1469
        // tick，出行率 0）；而 outerDefendersFull 只要一个威胁房编制不满就把整条外矿
        // 生产挡住 ⇒ 不进矿区 ⇒ 拿不回视野 ⇒ 自我锁死几千 tick。
        //
        // 路线点集方向：index 0 = 矿区容器旁，最后一点 = 主房，所以「去矿区」= index
        // 递减 = direction -1，与搬运爬出行方向一致。拿不到路线时退回「朝房中心走」
        // 且**不带 range**；绝不能退回 goTo(task)（那正是历史上把防守爬钉死在边境
        // 门格、ttl 耗尽在门口的做法）。
        const defenseData = Memory.rooms[task.roomName]
            && Memory.rooms[task.roomName][pro.stationName]
            && Memory.rooms[task.roomName][pro.stationName][task.id];
        if (!defenseData || !pro.moveOuterCarrierOnRoad(this, task, defenseData, -1)) {
            this.moveTo(new RoomPosition(25, 25, task.roomName));
        }
        return;
    }

    const posts = pro.outerDefensePosts(this);
    // 防守爬只打**活体敌人**，不再去啃 invaderCore（拆 core 是 coreBuster 专队的活）。
    let target: any = Game.getObjectById(this.memory.targetId);
    if (this.memory.targetId && (!target || !target.body)) {
        // 目标没了；或还钉在 invaderCore 这类**结构**上（老 memory 遗留）→ 一律丢弃。
        delete this.memory.targetId;
        target = undefined;
    }
    // 活体敌人每 tick 重查，优先级高于一切静态目标。
    //  1) 守卫半径内的窝区敌人（keeper 出窝）；
    //  2) 友军遇袭：敌人贴近任何己方爬（OUTER_DEFENSE_HELP_RADIUS）。
    // 威胁判定全房统一，但按分组纪律过滤（见下）。
    let defenseThreats = pro.defenseHostiles(this.room).filter((e: any) => pro.outerHostileIsThreat(e));
    const activeEnergyLairs = pro.defenseLairsForWork(this.room);
    const allLairsNow = allLairsCached(this);
    if (pro.outerMineralOff(this.room.name) && activeEnergyLairs.length < allLairsNow.length) {
        // 用户 2026-12-29：不采矿物时不去打 mineral 的 Source Keeper。
        // 旧 keeperOnly 过滤有「距任意友军≤8 格」OR 分支，搬运车路过 mineral 巢附近就会把 mineral keeper
        // 拉进目标列表，单只防守爬被调去杀 mineral keeper 导致能量源 keeper 循环清不干净。
        // 按 Keeper<lairId> 巢 ID 精确剔除非活跃巢来源的 keeper（其余 owner 不是 SK 的不动）。
        const workIds = new Set(activeEnergyLairs.map((l: any) => l.id));
        const allIds = new Set(allLairsNow.map((l: any) => l.id));
        defenseThreats = defenseThreats.filter((e: any) => {
            if (!e.owner || e.owner.username !== "Source Keeper") return true;
            const lid = typeof e.name === "string" && e.name.indexOf("Keeper") === 0 ? e.name.slice(6) : "";
            if (lid && workIds.has(lid)) return true;
            if (lid && allIds.has(lid)) return false;
            return activeEnergyLairs.some((l: any) => e.pos.getRangeTo(l.pos) <= OUTER_DEFENSE_GUARD_RADIUS);
        });
    }
    // 中九房只有 Source Keeper（没有 Invader 突袭）：全房 Keeper 视为同一场战斗，
    // 不按窝区半径裁剪，也不走普通外矿的 Invader 分组纪律；两只守军成对集火。
    const keeperOnly = defenseThreats.length > 0
        && defenseThreats.every((e: any) => e.owner && e.owner.username === "Source Keeper");
    const activeLairs = keeperOnly ? activeEnergyLairs : allLairsNow;
    let hostileCreeps = keeperOnly
        ? defenseThreats.filter((e: any) => activeLairs.some((l: any) => e.pos.getRangeTo(l.pos) <= OUTER_DEFENSE_GUARD_RADIUS)
            || alliesCached(this).some((c: any) => c.pos.getRangeTo(e.pos) <= OUTER_DEFENSE_HELP_RADIUS))
        : defenseThreats.filter((e: any) => {
            // 带攻击部件的 Invader 全房可打；只剩 heal-only Invader 视为安全，
            // 不追着奶妈打（用户 2026-11-29）。
            if (e.owner && e.owner.username === "Invader") return true;
            return allLairsCached(this).some((l: any) => e.pos.getRangeTo(l.pos) <= OUTER_DEFENSE_GUARD_RADIUS)
                || alliesCached(this).some((c: any) => c.pos.getRangeTo(e.pos) <= OUTER_DEFENSE_HELP_RADIUS);
        });
    if (hostileCreeps.length && !keeperOnly) {
        // 分组纪律：窝区威胁归它所在组的防守爬；别组只有「比本组最近者还近 ≥20 格」
        // 才许接手，否则两组会互相跑去对方那半边。本组没人时直接放行。
        const myGroup = this.memory.defenseGroup;
        hostileCreeps = hostileCreeps.filter((h: any) => {
            if (myGroup === undefined) return true;
            const hg = pro.hostileDefenseGroup(this.room, allLairsCached(this), h);
            if (hg === undefined || hg === myGroup) return true;
            let ownerNear = Infinity;
            alliesCached(this).forEach((c: any) => {
                if (c === this || c.memory.role !== "outerHarvestDefenser") return;
                if (c.memory.defenseGroup !== hg) return;
                const r = c.pos.getRangeTo(h.pos);
                if (r < ownerNear) ownerNear = r;
            });
            if (ownerNear === Infinity) return true; // 本组无人 → 我来
            return this.pos.getRangeTo(h.pos) + 20 <= ownerNear; // 必须近 ≥20 格
        });
    }
    if (hostileCreeps.length) {
        // 只有距目标最近的防守爬出手；已接战者不参与竞争，但邻近目标由同一只兼顾。
        hostileCreeps = hostileCreeps.filter((h: any) => {
            const d = this.pos.getRangeTo(h.pos);
            return alliesCached(this).every((c: any) => c === this || c.memory.role !== "outerHarvestDefenser"
                || (c.memory.targetId && c.memory.targetId !== h.id
                    && c.pos.getRangeTo(h.pos) > OUTER_DEFENSE_ENGAGE_SPREAD)
                // 有人重伤退守/回血时，他锁定的 Keeper 不再归他专享，健康守军可接手收尾
                || c.memory.keeperHealing || c.hits < c.hitsMax * 0.7
                || c.pos.getRangeTo(h.pos) >= d);
        });
    }
    if (hostileCreeps.length) {
        // 目标取舍：优先打已经在流血的那只（Overmind 的 hitsMax-hits 打分），但只在
        // 接战半径内比较 —— 无界追残血会为几十格外的一只 keeper 走开，把正在被咬的
        // 矿工丢在原地。同分（都没掉血）退回「最近」。
        const wounded = hostileCreeps.filter((h: any) => this.pos.getRangeTo(h.pos) <= OUTER_DEFENSE_ENGAGE_SPREAD
            && h.hits < h.hitsMax);
        let pick: any;
        if (keeperOnly) {
            // 血量最低优先（先把已掉血的收掉，避免拖到 lair 300t 刷新替换成满血）；
            // 血量相同（都是满血）时选**离自己最近**的那只，避免按 id 字典序跨半张图舍近求远。
            pick = hostileCreeps.slice().sort((a: any, b: any) => (a.hits - b.hits)
                || this.pos.getRangeTo(a.pos) - this.pos.getRangeTo(b.pos)
                || String(a.id).localeCompare(String(b.id)))[0];
        } else if (wounded.length) {
            wounded.sort((a: any, b: any) => (b.hitsMax - b.hits) - (a.hitsMax - a.hits)
                || this.pos.getRangeTo(a.pos) - this.pos.getRangeTo(b.pos));
            pick = wounded.head();
        } else {
            pick = this.pos.findClosestByRange(hostileCreeps);
        }
        if (pick && (!target || target.id !== pick.id)) {
            target = pick;
            this.memory.targetId = pick.id;
        }
    } else if (target) {
        // 本 tick 没有活体 → 目标作废，回岗位贴窝。
        delete this.memory.targetId;
        target = undefined;
    }

    const em: any = Game.getObjectById(this.memory.targetId);
    const ranged = this.getActiveBodyparts(RANGED_ATTACK) > 0;
    // 引擎意图优先级：attack 的冲突表含 heal/rangedHeal，同 tick 有 heal 时 attack 不会
    // 执行；只有 RANGED_ATTACK 与 heal 不冲突。近战贴脸那一 tick 必须先 attack，否则
    // 就是「一直奶、一刀不砍」（实测 15A/1H 打 1A+1RA invader 只自愈不输出）。
    const meleeStrike = !!em && !ranged && this.getActiveBodyparts(ATTACK) > 0
        && this.pos.getRangeTo(em.pos) <= 1;
    // 治疗每 tick 都要做，不能放进「没有敌人」的分支里（旧写法只要有目标就 return，
    // 而那个目标经常是打不动的 invaderCore ⇒ 治疗分支永远执行不到，矿工被磨死）。
    // 先救 3 格内掉血比例最高的己方爬（贴身用 heal 效率更高），没有伤员才自愈。
    // 排除自己（e !== this）：否则守军打完 Keeper 自己掉血后会被当成「伤员」，
    // 触发下面 `if (healingAlly || hurt.length) return;` 原地罚站 60~80t 回满血，
    // 错过提前赶往最低冷却 keeperLair 蹲守（shard2 E56S26 t=78867408 实测）。
    const hurt = this.pos.findInRange(FIND_MY_CREEPS, 3, { filter: (e: any) => e !== this && e.hits < e.hitsMax });
    let healingAlly = false;
    if (!meleeStrike) {
        if (hurt.length) {
            hurt.sort((a: any, b: any) => a.hits / a.hitsMax - b.hits / b.hitsMax);
            const ally = hurt[0];
            const code = this.pos.getRangeTo(ally) <= 1 ? this.heal(ally) : this.rangedHeal(ally);
            if (code === ERR_NOT_IN_RANGE) pro.defenseStep(this, ally, 1);
            healingAlly = true;
        } else if (this.hits < this.hitsMax) {
            this.heal(this);
        }
    }
    this.memory.dontPullMe = false;

    if (em) {
        // 攻击手段跟着实际体型走：远程体型在 range 3 对射，近战体型贴身 attack。
        // 原来只调 attack(em)：远程体型 attack 恒返回 ERR_NO_BODYPART(-12) ≠
        // ERR_NOT_IN_RANGE(-9)，moveTo 永远不会被调用 ⇒ 锁定目标后一步不走，站到 ttl 耗尽。
        if (!ranged) {
            const keeper = !!(em.owner && em.owner.username === "Source Keeper");
            if (keeper) {
                // 用户 2026-12-28 硬规格：不考虑多只 SK 挤一起，只看 1 只近战独立打 1 只 Source Keeper，打得过就行。
                // 旧实现「一直撤退、SK 永远满血像无敌」根因（shard2 E56S25 creep shard2_79057093_20 实测 + 引擎逐字仿真复现）：
                //   · betterMove 默认 swampCost=10，而 preferOffSourceContainers 给源容器工作位 costMatrix 成本 40；
                //     E56S25 (34,4) 就是容器工作位（成本 40），A* 为绕开 40 反而挑 10 的无路沼泽 (34,5)；
                //   · 25 个非 MOVE 部件踩无路沼泽产生 250 疲劳罚站 ~5t，正卡在 SK range 2（rangedAttack 无距离衰减 100/t，
                //     4 HEAL 自奶仅 48/t，净亏 ~52/t），还没摸到 range 1 就跌破 hits<4800 触发 keeperHealing；
                //   · 旧 keeperHealing 磁滞必须精确奶到 hitsMax 才解除，于是一路退到 range 6 奶满 5000 再回来踩沼泽，
                //     21 tick 一周期无限空转，SK 从未掉一滴血（仿真 400 tick maxDmg=0）。
                // 新规则（stateless 按当 tick 血量/目标血量直接判定，无磁滞死锁）：
                //   · 贴身 range 1 有活跃 ATTACK：只 attack（meleeStrike 已跳过 heal，不会被 heal 顶掉），不退不奶；
                //   · range 2~3 非贴身且（SK 未伤满血且自己血量 <80%，或血量 <20% 且未收尾）：退到 range≥4 安全区原地自奶；
                //   · 安全距离 range≥4 且 SK 尚未掉血：血量 <95% 先原地自奶到 95%（range≥4 SK 远程 0 伤害，必能奶到）；
                //   · 寻路统一 ignoreSwamps + plainCost 2 + swampCost 50（高于容器工作位 40），绝不主动踩无路沼泽。
                delete this.memory.keeperHealing;
                const avoidSwamp = { ignoreSwamps: true, plainCost: 2, swampCost: 50 };
                const activeA = this.getActiveBodyparts(ATTACK);
                const rangeToEm = this.pos.getRangeTo(em.pos);
                const hpRatio = this.hits / this.hitsMax;
                const skFull = em.hits >= em.hitsMax;
                const finishing = em.hits <= 30 * activeA * 4;
                if (rangeToEm <= 1 && activeA > 0) {
                    this.attack(em);
                    return;
                }
                const backOff = activeA <= 0
                    || (rangeToEm >= 2 && ((skFull && hpRatio < 0.8) || (hpRatio < 0.2 && !finishing)));
                if (backOff) {
                    if (this.hits < this.hitsMax && this.getActiveBodyparts(HEAL) > 0) this.heal(this);
                    if (rangeToEm < 4) {
                        const away = pro.keeperMeleeRetreatStep(this, em);
                        if (away) pro.defenseStep(this, away, 0, avoidSwamp);
                    }
                    return;
                }
                if (rangeToEm >= 4 && hpRatio < 0.95 && skFull) {
                    if (this.hits < this.hitsMax && this.getActiveBodyparts(HEAL) > 0) this.heal(this);
                    return;
                }
                pro.defenseStep(this, em, 1, avoidSwamp);
                return;
            }
            // 非 Keeper 近战（invader / 玩家爬会追人）保持原有贴脸对拼逻辑不变。
            const ret = this.attack(em);
            // 贴身命中后原地攻击、不再朝目标格移动（否则双方一起迈步会互换位置，
            // 命中节奏被打断，用户 2026-11-26）。
            if (ret === OK) return;
            if (ret !== ERR_NO_BODYPART) pro.defenseStep(this, em, 1);
            return;
        }
        const ret = this.rangedAttack(em);
        const keeperFight = keeperOnly && em.owner && em.owner.username === "Source Keeper";
        if (keeperFight) {
            // Keeper 近战 300+远程100，贴脸就死。射程 3 打完立即后撤到 4 格，
            // 4 格外的回血 tick (120) 足以盖过下一发远程 (100/只)；
            // 距离 <3 时更要先把距离拉回 3+，不能原地站桩。
            const dist = this.pos.getRangeTo(em.pos);
            if (dist < 3 || (dist === 3 && ret === OK)) {
                const away = pro.outerKeeperFleeStep(this, em);
                if (away) pro.defenseStep(this, away, 0);
            } else if (ret !== OK && ret !== ERR_NO_BODYPART) {
                pro.defenseStep(this, em, 3);
            }
        } else if (ret !== OK && ret !== ERR_NO_BODYPART) {
            pro.defenseStep(this, em, 3);
        }
        // Overmind hydralisk 语义：血 <90% 就风筝后撤一格（保持 3~4 格对射）；
        // 单 keeper 时贴近近战队友当奶妈（rangedHeal 接战中的队友）。
        // Keeper-only 房间：远程体型 15RA/10H 对 1~2 只 Keeper；90% 就撤会
        // 原地抖永远打不出输出，因此 1~2 只时低于 40% 才撤，3 只贴到 4 格内
        // 则 90% 提前撤。
        // 3 只以上 Keeper 同时贴到 4 格内：300/发 vs 120 自疗，13t 内会打光 MOVE 缓冲，
        // 必须 90% 血就提前后撤（此时 MOVE 还够 0.5 速甩开 0.25 速的 Keeper）。
        const nearKeeperCnt = keeperFight ? pro.defenseHostiles(this.room).filter((h: any) =>
            h && h.owner && h.owner.username === "Source Keeper" && pro.outerHostileIsThreat(h)
            && this.pos.getRangeTo(h.pos) <= 4).length : 0;
        const keeperFleeRatio = keeperFight ? (nearKeeperCnt >= 3 ? 0.9 : 0.4) : 0.9;
        if (this.hits < this.hitsMax * keeperFleeRatio) {
            // 风筝后撤：PathFinder 绝不能每 tick 跑（实测交战期单项 13.72 CPU/tick，
            // 热点就是每 tick 重算 flee 搜索）。只缓存选到的单步，到达或 4 tick 后再算。
            let fs = this.memory.fleeStep;
            if (!fs || Game.time - fs.t >= 4 || (this.pos.x === fs.x && this.pos.y === fs.y)) {
                const step = PathFinder.search(this.pos, { pos: em.pos, range: 5 }, { flee: true, maxRooms: 1 }).path[0];
                if (step) {
                    fs = this.memory.fleeStep = { x: step.x, y: step.y, t: Game.time };
                } else {
                    delete this.memory.fleeStep;
                    fs = null;
                }
            }
            if (fs) this.moveTo(new RoomPosition(fs.x, fs.y, this.room.name));
        } else if (!keeperFight && pro.defenseHostiles(this.room).filter((h: any) => pro.outerHostileIsThreat(h)).length === 1) {
            const reaper = pro.defenseAllies(this.room).filter((c: any) =>
                c.memory.role === "outerHarvestDefenser" && c !== this && c.memory.targetId)[0];
            if (reaper && reaper.hits < reaper.hitsMax && this.pos.getRangeTo(reaper) <= 3) {
                this.rangedHeal(reaper);
            } else if (reaper && this.pos.getRangeTo(reaper) > 3) {
                pro.defenseStep(this, reaper, 3);
            }
        }
        // 自愈/救人都已在上面做过；这里只在还在掉血且没救别人时补一次自愈。
        if (!healingAlly && this.hits < this.hitsMax) this.heal(this);
        return;
    }
    // 有伤员在场（且自己不是那个伤员）就专心救人，先别去巡逻/贴窝。
    if (healingAlly || hurt.length) return;

    // 没有敌人也没有伤员 → 回到自己认领的窝旁边贴守。
    // 分工（2026-10-20 重写）：有活体 keeper 的窝优先，其次出怪倒计时小的；
    // 同组人够就按同伴名字序取自己的槽位，一人守一个窝；人比窝少时钉住有 keeper 的窝。
    if (posts.length) {
        const wp = pro.outerDefensePatrolTarget(this, posts);
        // 贴着窝站（range 1）：隔三格打不到刚出窝的 keeper，也只有贴着才会成为
        // 「最近的爬」把它钉住。同组多只按名字序错开驻守距离（1/2/3），避免对穿。
        let standRange = 1;
        const mates = pro.defenseAllies(this.room)
            .filter((c: any) => c.memory.role === "outerHarvestDefenser"
                && c.memory.defenseGroup === this.memory.defenseGroup)
            .map((c: any) => c.name).sort();
        if (mates.length >= 2) {
            const slot = mates.indexOf(this.name);
            if (slot >= 0) standRange = 1 + (slot % 3);
        }
        if (this.hits < this.hitsMax && this.getActiveBodyparts(HEAL) > 0) this.heal(this);
        if (wp && !this.pos.inRangeTo(wp.pos, standRange)) {
            this.moveTo(wp.pos, { range: standRange });
        }
        return;
    }

    // 用户 2026-12-06（shard2 E52S26）：没有活体威胁、也没有窝可守时，
    // 看到**已部署的 1 级以下** invader core 直接拆（1 级不刷怪、无塔；
    // 2 级起交给 coreBuster 专队）。之前这里只 park/回收，core 就在旁边
    // 干等专队走完 150+ tick 的行军。
    const idleCore: any = pro.defenderCoreTarget(this.room);
    const coreMelee = this.getActiveBodyparts(ATTACK) > 0;
    const coreRanged = this.getActiveBodyparts(RANGED_ATTACK) > 0;
    if (idleCore && (coreMelee || coreRanged)) {
        const coreDist = this.pos.getRangeTo(idleCore.pos);
        if (coreMelee && coreDist <= 1) {
            // 近战命中 tick：heal 会顶掉 attack（引擎冲突表），这一 tick 不奶。
            this.attack(idleCore);
            return;
        }
        if (coreRanged && coreDist <= 3) this.rangedAttack(idleCore);
        const keepRange = coreRanged && !coreMelee ? 3 : 1;
        if (coreDist > keepRange) pro.defenseStep(this, idleCore, keepRange);
        if (this.hits < this.hitsMax) this.heal(this);
        return;
    }

    // **没有窝可守时不许再朝任务目标（能量矿的容器）走**：普通矿房 lair=0 ⇒ posts
    // 为空，两只防守爬都朝同一个 station 容器走、每 tick 互相挤开，就是对穿/堵路。
    // 只有任务目标是矿物/存款（有 mineralType）时才需要贴上去守；纯能量矿房原地待命。
    const obj: any = this.headTaskObj();
    const mineralTarget = obj && obj.mineralType !== undefined;
    if (mineralTarget) {
        if (!this.pos.inRangeTo(obj, 3)) this.moveTo(obj);
    } else if (!pro.parkOuterDefender(this)) {
        // 2026-12-06：驻守不堵路——附近没有能站的空位就回收，绝不站在原地堵门/堵路。
        this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
};

/** 同 tick 复用的己方爬/窝列表（避免同一函数里重复扫描）。 */
function alliesCached(creep: any): any[] {
    const room = creep.room;
    if (room._stationAlliesTick === Game.time) return room._stationAllies;
    room._stationAlliesTick = Game.time;
    room._stationAllies = pro.defenseAllies(room);
    return room._stationAllies;
}

function allLairsCached(creep: any): any[] {
    const room = creep.room;
    if (room._stationLairsTick === Game.time) return room._stationLairs;
    room._stationLairsTick = Game.time;
    room._stationLairs = pro.defenseLairs(room);
    return room._stationLairs;
}

/** 登记外矿防守爬（内容变化才写回）。 */
Creep.prototype.registerStationSourcesDefenseOutRoom = function (this: any): void {
    const head = this.headTask();
    const rm = Memory.rooms[head.roomName];
    if (rm && rm[pro.stationName] && rm[pro.stationName][head.id]) {
        const source = rm[pro.stationName][head.id];
        const rmHarList: string[] = source.defenseCreeps || [];
        let changed = false;
        const alive: string[] = [];
        for (const id of rmHarList) {
            if (Game.getObjectById(id as any)) alive.push(id);
            else changed = true;
        }
        if (!alive.includes(this.id)) {
            alive.push(this.id);
            changed = true;
        }
        if (changed) source.defenseCreeps = alive;
    }
};

/**
 * 外矿搬运修路爬：沿固定路线来回走，顺路铺/修路，到端点就把能量卸给 storage。
 *
 * 设计要点：
 *  · 路线点集由 source → storage（direction 1 = 回主房，-1 = 进矿）；
 *  · 端点不可见时不是「到达」，用保存的坐标继续行军，可见后消失则 pop 交还父任务；
 *  · 空载且需要继续修 → 掉头回矿点容器补能（roadDir=-1 放行，避免每 tick 重建）；
 *  · 纯 CARRY/MOVE 的历史爬无法修路，立即恢复普通送货任务；
 *  · 路点被占（keeper 站容器格很常见）导致 moveTo 静默失效 → 沿路线跳 1~3 格；
 *  · 行走中的爬不许把「脚下」当路点（否则整 tick 不发 moveTo，单格路死锁）；
 *  · 只在缓存路线的当前/邻格铺路与修路，本格健康时向前扫 3 格救危急路（<25%）。
 */
Creep.prototype.harvestEnergyOuterCarryRoadBuilder = function (this: any): void {
    const task = this.lastTask();
    // 路线维修爬同样在矿房里干活 → 撤退政策一视同仁（任务里矿房叫 mineRoom）。
    // 例外：已在矿房外、正在回主房（roadDir=1）的只是路过安全区，不能拦着它卸货。
    // 旧任务可能没有 mineRoom（实测 carrier 只有 roomName，在矿房被打到 190 血也不撤）。
    let retreatRoom = task && task.mineRoom;
    if (!retreatRoom && task && this.room && this.memory.roomName
        && this.room.name !== this.memory.roomName
        && pro.outerRetreatCheck(this.room.name)) retreatRoom = this.room.name;
    if (retreatRoom && pro.outerRetreatCheck(retreatRoom)
        && !pro.outerCarrierReturningDuringRetreat(this, task)) {
        return pro.outerRetreatMove(this, false);
    }
    let target: any = this.lastTaskObj();
    // Migrate an active legacy edge-link task in place. Preserve its task stack,
    // payload, and cached-path index; only restore the source-to-storage endpoint.
    if ((target && target.structureType === STRUCTURE_LINK)
        || (!target && task && task.roadDir !== -1 && task.roomName === this.memory?.roomName)) {
        const home = this.mainRoom();
        if (!home || !home.storage) return;
        target = home.storage;
        task.id = target.id;
        task.roomName = target.pos.roomName;
        task.x = target.pos.x;
        task.y = target.pos.y;
        task.roadDir = 1;
        delete task.edgeLinkWait;
    }
    const data = task && task.mineRoom && Memory.rooms[task.mineRoom]
        && Memory.rooms[task.mineRoom][pro.stationName]
        && Memory.rooms[task.mineRoom][pro.stationName][task.stationId];
    if (!target) {
        // An out-of-view endpoint is not an arrival. Travel with the saved
        // coordinates; if the endpoint is gone in sight, yield after popping
        // so the parent cannot rebuild and execute this child in the same tick.
        if (task.roomName && this.room.name !== task.roomName
            && Number.isInteger(task.x) && Number.isInteger(task.y)
            && task.x >= 0 && task.x < 50 && task.y >= 0 && task.y < 50) {
            const dir = task.roadDir === -1 ? -1 : 1;
            if (!data || !pro.moveOuterCarrierOnRoad(this, task, data, dir)) {
                if (!pro.outerTransitHold(this, task.roomName)) {
                    this.moveTo(new RoomPosition(task.x, task.y, task.roomName), { reusePath: 20 });
                }
            }
        } else {
            this.popTask();
        }
        return;
    }
    // Builders can have a visible endpoint while still several rooms away.
    // Check before work, border steps, and the uncached fallback alike.
    const roadPath = data && pro.getOuterRoadPath(data);
    const travelDir = task.roadDir === -1 ? -1 : 1;
    const destination = travelDir === 1 ? (this.memory?.roomName || task.roomName) : (task.mineRoom || task.roomName);
    if (pro.outerTransitHold(this, destination, roadPath, travelDir, task.pathIndex)) return;
    let complete = !data || pro.outerRoadComplete(data);
    if (data && complete) {
        const root = this.headTask?.();
        if (root?.roadBootstrap) delete root.roadBootstrap;
    }
    const canBuild = this.getPartCnt(WORK) > 0 && this.getActiveBodyparts(WORK) > 0;
    // 修路把能量修光时不能空手往主房走：掉头回该矿点容器补能，补到后再回程继续修。
    // 只有已经在回矿方向的任务（roadDir=-1）才放行，避免每 tick 重建任务。
    if (task.keepBuilding && data && this.store[RESOURCE_ENERGY] === 0 && task.roadDir !== -1) {
        const nextTarget = pro.getOuterMineTarget(data);
        if (nextTarget) {
            this.popTask();
            const ops = { mineRoom: task.mineRoom, stationId: task.stationId, keepBuilding: true, roadDir: -1 };
            if (nextTarget.pos) {
                this.addTask(UtilsTask.task(nextTarget, "harvestEnergyOuterCarryRoadBuilder", undefined, ops));
            } else {
                this.addTask(UtilsTask.taskOutView(data.container, nextTarget.roomName,
                    nextTarget.x, nextTarget.y, "harvestEnergyOuterCarryRoadBuilder", undefined, ops));
            }
            this.execLastTask();
            return;
        }
    }
    // Older deployments put every carrier (including pure CARRY/MOVE haulers)
    // into the keepBuilding loop. They can never make progress there, so they
    // kept returning to the source instead of delivering to Storage. Let such
    // legacy haulers immediately resume the normal delivery task, still on the
    // cached road (the builder task moves along it even without WORK parts).
    if (task.keepBuilding && !canBuild && this.store[RESOURCE_ENERGY] > 0) {
        this.popTask();
        const dropHome = this.mainRoom();
        const dropOff = pro.outerCarryDropOff(dropHome);
        if (!dropOff) return;
        this.addTask([
            UtilsTask.task(dropHome.storage, "fillRes", undefined, { resType: RESOURCE_ENERGY }),
            UtilsTask.task(dropOff, "harvestEnergyOuterCarryRoadBuilder", undefined, {
                mineRoom: task.mineRoom, stationId: task.stationId, roadDir: 1,
            }),
        ]);
        return this.execLastTask();
    }
    // Once the final road site has become a road, do not keep a WORK carrier
    // shuttling empty-handed. Deliver its remaining load before returning to
    // the source container, still walking the cached road.
    if (task.keepBuilding && complete && this.store[RESOURCE_ENERGY] > 0) {
        this.popTask();
        const doneHome = this.mainRoom();
        const doneDropOff = pro.outerCarryDropOff(doneHome);
        if (!doneDropOff) return;
        this.addTask([
            UtilsTask.task(doneHome.storage, "fillRes", undefined, { resType: RESOURCE_ENERGY }),
            UtilsTask.task(doneDropOff, "harvestEnergyOuterCarryRoadBuilder", undefined, {
                mineRoom: task.mineRoom, stationId: task.stationId, roadDir: 1,
            }),
        ]);
        return this.execLastTask();
    }
    // 到达端点：先把能量卸给 storage（道路没修完也要先送货），再决定掉头还是返回。
    // 原判据多了 `|| store[RESOURCE_ENERGY] == 0`：空载时不论人在哪都会 popTask，
    // 而全代码库没有任何地方给空任务栈的爬补任务 —— W33N55 实测 6 只空载 carrier
    // 就这样趴在 storage 附近不动，看起来像堵车。只有拿不到矿区信息时才允许清任务。
    const noRoute = !data;
    if ((this.room.name === (target.pos?.roomName || task.roomName) && this.pos.isNearTo(target))
        || (this.store[RESOURCE_ENERGY] === 0 && noRoute)) {
        if (target && target.store && this.store[RESOURCE_ENERGY] > 0) this.transfer(target, RESOURCE_ENERGY);
        // 空手到达矿区容器：先补能再生成回程任务。withdraw 的 store 更新可能在本
        // tick 末才体现，所以用 refilled 记住本次成功。
        let refilled = false;
        if (data && data.container && target && target.id === data.container
            && this.store[RESOURCE_ENERGY] <= 0 && target.store && target.store[RESOURCE_ENERGY] > 0) {
            if (this.withdraw(target, RESOURCE_ENERGY) === OK) refilled = true;
        }
        this.popTask();
        if (task.keepBuilding && (this.store[RESOURCE_ENERGY] > 0 || refilled) && data) {
            // 确定完成后再退出：端点强制刷新完成度检查
            complete = pro.outerRoadComplete(data, true);
            if (!complete) {
                const backHome = this.mainRoom();
                const nextTarget = task.roadDir === 1 ? pro.getOuterMineTarget(data)
                    : pro.outerCarryDropOff(backHome);
                const ops = {
                    mineRoom: task.mineRoom, stationId: task.stationId, keepBuilding: true,
                    roadDir: task.roadDir === 1 ? -1 : 1,
                };
                if (nextTarget && nextTarget.pos) {
                    this.addTask(UtilsTask.task(nextTarget, "harvestEnergyOuterCarryRoadBuilder", undefined, ops));
                } else if (nextTarget) {
                    // getOuterMineTarget 在看不到容器时返回的是 RoomPosition（没有 .pos），
                    // 直接喂 UtilsTask.task 会抛「invalid target」并卡死修路爬，
                    // 所以用 taskOutView 显式写坐标 + 容器 id。
                    this.addTask(UtilsTask.taskOutView(data && data.container, nextTarget.roomName,
                        nextTarget.x, nextTarget.y, "harvestEnergyOuterCarryRoadBuilder", undefined, ops));
                }
            }
        }
        // Transfer/withdraw are intents; store still reflects the old load.
        // Execute the next task next tick instead of immediately reversing it.
        return;
    }
    // 旧任务没有 roadDir 时曾使 pathIndex += undefined 变成 NaN。外矿路径由
    // source 指向 storage，默认正向即可兼容历史任务并保持路线唯一。
    const roadDir = travelDir;
    task.roadDir = roadDir;
    // 规划路径：固定路线修路，路点索引增量推进（O(1)，不每 tick 全路径扫描）
    if (roadPath && roadPath.length) {
        // Exit tiles are special: a creep may arrive on a cached border point
        // while its task index still names that same point. Force one exact
        // cached step immediately, otherwise it can repeatedly select the
        // border as its own movement target and never enter the next tile.
        const borderIndex = this.pos.isBorder() ? pro.nextRoadPathIndex(roadPath, this.pos) : undefined;
        if (this.pos.isBorder() && borderIndex.dist === 0) {
            const nextIndex = borderIndex.index + roadDir;
            if (nextIndex >= 0 && nextIndex < roadPath.length) task.pathIndex = nextIndex;
            const borderCode = pro.stepFromOuterRoadPoint(this, roadPath, borderIndex.index, roadDir);
            if (borderCode !== ERR_NO_PATH) return;
        }
        // A road builder must finish the nearest existing road site before
        // continuing along the route. This prevents a single carrier from
        // walking past several sites, spreading a tiny amount of progress
        // across all of them, and then starving Storage indefinitely.
        const pendingSite = canBuild && this.store[RESOURCE_ENERGY] > 0
            ? pro.nearestOuterRoadSite(roadPath, this.pos) : undefined;
        if (pendingSite) {
            task.pathIndex = pendingSite.index;
            if (!this.pos.inRangeTo(pendingSite.site, 3)) {
                this.moveTo(pendingSite.site, { range: 3, reusePath: 10, visualizePathStyle: { stroke: "#fffa00" } });
            } else {
                this.build(pendingSite.site);
            }
            return;
        }
        // 路线上低于 50% 的烂路没有工地（placeOuterRoadSites 只给无路的格立 site），
        // 必须主动 repair 补到阈值以上，否则 outerRoadComplete 永远 false 且 sc=0。
        const pendingRepair = canBuild && this.store[RESOURCE_ENERGY] > 0
            && pro.nearestOuterRoadRepair ? pro.nearestOuterRoadRepair(roadPath, this.pos) : undefined;
        if (pendingRepair) {
            const road = pendingRepair.road;
            if (!this.pos.inRangeTo(road, 3)) {
                this.moveTo(road, { range: 3, reusePath: 10, visualizePathStyle: { stroke: "#fffa00" } });
            } else if (this.$repair) {
                this.$repair(road);
            } else {
                this.repair(road);
            }
            return;
        }
        let pathIndex = task.pathIndex;
        if (pathIndex === undefined) pathIndex = roadDir === 1 ? 0 : roadPath.length - 1;
        let wp = roadPath[Math.max(0, Math.min(pathIndex, roadPath.length - 1))];
        const dist = wp.roomName === this.pos.roomName
            ? Math.max(Math.abs(wp.x - this.pos.x), Math.abs(wp.y - this.pos.y)) : 999;
        if (dist > 1) {
            // 偏离路径（或路径刚重算）：重新定位到最近路点
            pathIndex = pro.nextRoadPathIndex(roadPath, this.pos).index;
        } else if (dist === 0) {
            pathIndex += roadDir; // 到达当前路点，前进
        } else if (pro.outerRoadPointOccupied(this, wp)) {
            // 站在路点旁边、而路点被别的爬长期占着（keeper 站容器格是常态，容器格又
            // 常是 path[0]）：旧代码 dist==1 时既不前进也不跳过，每 tick moveTo 到那一格
            // 被引擎静默取消（报 OK 却一格没走），直到 outerRoadStuck 攒到 25 才脱困。
            // 路点只是路由提示 ⇒ 沿路线跳一格（最多 3 格，防连环占位）。
            const skip = pro.skipOccupiedRoadPoint(roadPath, pathIndex, roadDir, this, 3);
            if (skip >= 0) pathIndex = skip;
        }
        pathIndex = Math.max(0, Math.min(pathIndex, roadPath.length - 1));
        task.pathIndex = pathIndex;
        wp = roadPath[pathIndex];
        // 同房边界路点若下一路点仍在本房（说明它是身后的入口边界），从内侧再走过去
        // 一踩上边界就会被引擎弹到相邻房，形成反复横跳，沿行进方向跳过去。
        // 若下一路点在相邻房，当前边界点就是本方向的出口格，必须保留以按路书列跨房。
        let borderSkip = 0;
        const isBorderWp = (q: any) => !!(q && (q.x === 0 || q.x === 49 || q.y === 0 || q.y === 49));
        while (wp && wp.roomName === this.room.name && isBorderWp(wp)
            && !(wp.x === this.pos.x && wp.y === this.pos.y) && borderSkip++ < 4) {
            const nextIdx = pathIndex + roadDir;
            if (nextIdx < 0 || nextIdx >= roadPath.length) break;
            const nextWp = roadPath[nextIdx];
            // 下一路点在相邻房：这个边界点就是正确出口格（按路书列跨房），不能跳过；
            // 跳过会改瞄准对面房边界点，BetterMove 跨房寻路可能从旁边列过去，落到
            // 没有对应内侧通路的边界格而被引擎弹回。
            if (nextWp.roomName !== wp.roomName) break;
            pathIndex = nextIdx;
            task.pathIndex = pathIndex;
            wp = roadPath[pathIndex];
        }
        // 走路的爬不许被派到「自己脚下」当路点：moveToOuterRoadPoint 见到 range 0
        // 会直接 return OK（那是给终点用的），一旦落在行进中段，这一 tick 一次
        // moveTo 都不发 ⇒ 从交通系统消失，单格宽的路直接死锁（E57S29 实测 13+ tick）。
        if (wp.roomName === this.pos.roomName && wp.x === this.pos.x && wp.y === this.pos.y) {
            const ahead = pathIndex + roadDir;
            if (ahead >= 0 && ahead < roadPath.length) {
                pathIndex = ahead;
                task.pathIndex = pathIndex;
                wp = roadPath[pathIndex];
            } else {
                return this.moveTo(target, { reusePath: 5, visualizePathStyle: { stroke: "#fffa00" } });
            }
        }
        // 只操作缓存路线的当前/相邻路点：被挤开或跨房转向时不能顺手在偏离路线的
        // 格子铺路，否则会消耗全局 construction site 配额。
        const onRoadPath = [pathIndex - 1, pathIndex, pathIndex + 1].some(i => {
            const p = roadPath[i];
            return p && p.roomName === this.pos.roomName && p.x === this.pos.x && p.y === this.pos.y;
        });
        if (canBuild && onRoadPath && !this.pos.isBorder()
            && !pro.outerRoadContainerTile(this.room, this.pos.x, this.pos.y)) {
            const structures = this.pos.lookFor(LOOK_STRUCTURES);
            if (pro.outerRoadCanShareTile(structures)) {
                const road: any = structures.find((e: any) => e.structureType === STRUCTURE_ROAD);
                if (road) {
                    if (road.hits < road.hitsMax / 10 * 9) {
                        this.$repair(road);
                    } else {
                        // 本格健康时向前扫 3 个路点修烂路（repair 合法 range 3）：
                        // 阈值与 outerRoadComplete 对齐到 OUTER_ROAD_KEEP_HITS（50%），
                        // 原先 25% 会漏掉 25%~50% 这一段，让路一直「未完成」。
                        for (let i = pathIndex + 1; i <= pathIndex + 3; i++) {
                            const wpAhead = roadPath[i];
                            if (!wpAhead || wpAhead.roomName !== this.room.name) break;
                            // 容器格不需要路（用户 2026-11-29）：旧路不修，任其衰减。
                            if (pro.outerRoadContainerTile(this.room, wpAhead.x, wpAhead.y)) continue;
                            const roadAhead: any = this.room.lookForAt(LOOK_STRUCTURES, wpAhead.x, wpAhead.y)
                                .filter((s: any) => s.structureType === STRUCTURE_ROAD).head();
                            if (roadAhead && roadAhead.hits < roadAhead.hitsMax * srcConst.OUTER_ROAD_KEEP_HITS) {
                                this.$repair(roadAhead);
                                break;
                            }
                        }
                    }
                } else {
                    const cs: any = this.pos.lookFor(LOOK_CONSTRUCTION_SITES)
                        .filter((e: any) => e.structureType === STRUCTURE_ROAD).head();
                    if (cs) {
                        this.$build(cs);
                    } else if (this.ticksToLive > 300 && !pro.roadBlockedByBlueprint(this.pos)
                        && !this.pos.lookFor(LOOK_CONSTRUCTION_SITES).length) {
                        this.pos.createConstructionSite(STRUCTURE_ROAD);
                    }
                }
            }
        }
        const code = pro.moveToOuterRoadPoint(this, task, wp);
        if (code === ERR_NO_PATH || code === ERR_NO_BODYPART) {
            // 走不通：本 tick 先退回原生 moveTo（照样走得动），只有连续失败才作废缓存
            pro.invalidateOuterRoadPath(data);
            this.moveTo(target, { visualizePathStyle: { stroke: "#fffa00" } });
        } else {
            pro.clearOuterRoadPathFail(data);
        }
        return;
    }
    // 还没有可用缓存时只移动，不临时铺一条随机路线；下一次路径计算会生成唯一的
    // source → storage 路径后再开始建设。
    this.moveTo(target, { visualizePathStyle: { stroke: "#fffa00" } });
};

/**
 * 外矿搬运主循环：矿区容器 ⇄ 主房 storage。
 *
 * 要点：
 *  · 载货 TTL 闸：回程 pathTime + 余量都付不起就不再装货，能量留容器给下一只车；
 *  · 动态改绑（双向）：自己这边 <400 找 ≥800 的邻居，或**别人顶格**（≥95% 容器、
 *    比本侧多 200 以上）时换边，自带 400 tick 冷却防来回掉头；
 *  · 矿区干涸时空车退到路线外待命，不许守在卸货口把 keeper 钉住（自锁）；
 *  · 装货优先捡容器格周围的掉落（keeper 溢出会掉在容器格上，搬运爬站旁边也能捡），
 *    再 withdraw；有空位就补，不要求「完全空手」；
 *  · 攒批回程：矿区还在出货就等装满，确实干涸则等较短上限后带货走，两个上限只为
 *    「绝不楔死」；
 *  · 道路没修完时只让带 WORK 的专职 carrier 走修路任务，普通搬运爬仍按缓存路线送货。
 */
Creep.prototype.harvestEnergyOuterCarry = function (this: any): void {
    const task = this.headTask();
    if (task && global.StrategyOuterHarvest?.hasStopRemoteFlag?.(task.roomName)) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    if (task && pro.outerRetreatCheck(task.roomName)) return pro.outerRetreatMove(this, false);
    const rm = Memory.rooms[this.headTask().roomName];
    // 载货 TTL 闸（用户 2026-11-29）：回程 pathTime + 余量都付不起的爬不再装货。
    const boundStation = task && rm && rm[pro.stationName] && rm[pro.stationName][task.id];
    const lowForReturn = !!(this.ticksToLive && boundStation
        && this.ticksToLive < pro.outerCarryReturnTicks(boundStation) + OUTER_CARRIER_LOAD_RETURN_MARGIN);
    // Decide before rebinding, parking or approaching the dock. A carrier
    // filled away from its container must be able to leave immediately.
    const keeperMine = boundStation && this.room.name === task.roomName && rm.outerLairCount > 0;
    // A loaded builder must not switch back to the dock after each step
    // toward a shared site. Keep the work order until it finishes or expires.
    const cargo = this.store[RESOURCE_ENERGY] > 0;
    const returning = cargo && (lowForReturn || this.store.getFreeCapacity(RESOURCE_ENERGY) === 0);
    if (task.sharedRoadSite) {
        const site: any = Game.getObjectById(task.sharedRoadSite);
        if (cargo && !lowForReturn && site?.structureType === STRUCTURE_ROAD && site.my
            && site.pos.roomName === this.room.name && Game.time < task.sharedRoadUntil
            && this.getActiveBodyparts(WORK) > 0 && !pro.outerRetreatCheck(this.room.name)) {
            if (this.pos.inRangeTo(site, 3)) this.build(site);
            else if (this.moveTo(site, {range: 3, maxRooms: 1, reusePath: 10}) === ERR_NO_PATH)
                task.sharedRoadUntil = Game.time;
            return;
        }
        delete task.sharedRoadSite;
        delete task.sharedRoadUntil;
        if (cargo) task.sharedRoadDone = true;
    }
    if (!cargo) delete task.sharedRoadDone;
    // 空背包且寿命已不够回程（lowForReturn）时：下面的装货/捡漏/载货回程分支全部跳过，
    // 旧实现会让空车站在容器旁原地空转到老死（shard2 E55S25 shard2_79094602_3 实测 pathTime 194+50=244t
    // 窗口内空转到 TTL=0，钩子追踪确认每 tick 进函数后直接 return、无任何 move/withdraw/goTo）。
    // 直接弹出搬运任务挂原生回收，腾出容器边车位并尽早回收残值，让满寿命新车接替矿站编制。
    if (!cargo && lowForReturn) {
        return this.popTask().addTask([UtilsTask.taskData("recycleCreep")]).execLastTask();
    }
    if (keeperMine && !returning && !task.sharedRoadDone && !lowForReturn && pro.outerCarryKeeperLoot(this)) return;
    let sm: any;
    if (boundStation && !returning && !task.sharedRoadDone) {
        // 动态平衡（用户 2026-11-08）：车与源静态绑死时会出现「一个容器顶满压着
        // keeper 停采、另一个空仓养着闲车」的错位。改绑条件必须是**双向**的：
        // 自己空、邻居有货，或邻居顶格（≥1900 且比本侧多 200）。只在矿区房里、
        // 且距上次改绑超过冷却期才做；改写是就地换 id/x/y/stationId，保留栈位。
        if (this.storeEmpty() && this.pos.roomName === task.roomName && !this.getPartCnt?.(WORK)
            && !(task.rebindAt && Game.time - task.rebindAt < OUTER_REBIND_COOLDOWN)) {
            const pinnedId = task.id; // 先捕获：carry 任务就地改写后 task.id 会变
            const myData = rm[pro.stationName][pinnedId];
            const myCt: any = myData && myData[STRUCTURE_CONTAINER] ? Game.getObjectById(myData[STRUCTURE_CONTAINER]) : null;
            const myE = myCt ? (myCt.store[RESOURCE_ENERGY] || 0) : 0;
            const lowMine = !myCt || myE < 400;
            let best: any = null;
            let bestE = lowMine ? 800 : 1900;
            const homeRoom = Game.rooms[this.memory.roomName];
            for (const sid in rm[pro.stationName]) {
                if (sid === pinnedId) continue;
                const d = rm[pro.stationName][sid];
                if (!d || !d[STRUCTURE_CONTAINER] || d.roomName !== task.roomName) continue;
                const c2: any = Game.getObjectById(d[STRUCTURE_CONTAINER]);
                const e2 = c2 ? (c2.store[RESOURCE_ENERGY] || 0) : 0;
                if (e2 >= bestE && (lowMine || e2 >= myE + 200)
                    && pro.canRebindOuterCarrier(homeRoom, this, myData, d)) {
                    best = d;
                    bestE = e2;
                }
            }
            if (best) {
                (this.memory.tasks || []).forEach((t: any) => {
                    if ((t.taskName === "harvestEnergyOuterCarry" && t.id === pinnedId)
                        || (t.taskName === "harvestEnergyOuterCarryRoadBuilder" && t.stationId === pinnedId)) {
                        t.id = best.id;
                        t.x = best.x;
                        t.y = best.y;
                        if (t.stationId !== undefined) t.stationId = best.id;
                        delete t.returnPathIndex;
                        delete t.outerRoadMovePos;
                        delete t.outerRoadMoveTarget;
                        delete t.outerRoadStuck;
                        delete t.outerRoadStuckTick;
                    }
                });
                // The registration is the source of truth for replacement demand:
                // move it with the task now, remove stale copies, keep exactly one.
                pro.migrateOuterCarrierRegistration(myData, best, this.id);
                task.rebindAt = Game.time;
                this.memory.carryWait = 0;
                this.memory.holdWait = 0;
                return this.execLastTask();
            }
        }
        if (task.roomName !== this.room.name) {
            const data = rm[pro.stationName][task.id];
            // Return trips use the same cached road in reverse. Apart from keeping
            // roads unique, this avoids a fresh cross-room PathFinder search.
            if (!pro.moveOuterCarrierOnRoad(this, task, data, -1)
                && !pro.outerTransitHold(this, task.roomName)) this.goTo(task);
        } else {
            sm = rm[pro.stationName][this.headTask().id];
            const container: any = Game.getObjectById(sm[STRUCTURE_CONTAINER]);
            if (!container && this.storeEmpty() && !lowForReturn) {
                // A reopened mine can lose its container while carriers are
                // already en route. Get off the exit and wait off the road.
                const site = pro.outerSourceContainerSite(this.room, Game.getObjectById(task.id));
                if (site && pro.outerCarryHoldOffRoad(this, sm, site)) return;
            }
            if (container) {
                // 干涸矿点：空车不许守在卸货口/矿区路线上（实测两只空车每 tick
                // 对穿，把 keeper 钉在三格之外 ⇒ 「容器空 ⇒ 没人采 ⇒ 更空」自锁）。
                // 待命位从库存推出、每 tick 重算，一有能量下一 tick 就回来装。
                // 不要给这里加时长上限：空车没有回程任务，到点只会被赶回卸货口。
                if (pro.outerCarryShouldHold(this, container)
                    && pro.outerCarryHoldOffRoad(this, sm, container)) {
                    this.memory.holdWait = (this.memory.holdWait || 0) + 1;
                    return;
                }
                // 容器能量不足以喂饱优先级更高的同源搬运爬时，退到路线外待命格让路，
                // 避免两只搬运爬在干/低容器旁来回换位（且不占路、不挡矿工进出）。
                if (pro.outerCarryYieldToLoader(this, container, task)
                    && pro.outerCarryHoldOffRoad(this, sm, container)) {
                    this.memory.holdWait = (this.memory.holdWait || 0) + 1;
                    if (this.store[RESOURCE_ENERGY] > 0) {
                        this.memory.carryWait = (this.memory.carryWait || 0) + 1;
                        const keeperAlive = sm && sm.creeps && Game.getObjectById(sm.creeps[0]);
                        const limit = (keeperAlive || container.store[RESOURCE_ENERGY] > 0) ? OUTER_CARRY_FILL_WAIT : OUTER_CARRY_DRY_WAIT;
                        if (this.memory.carryWait < limit) return;
                    } else {
                        return;
                    }
                }
                if (this.memory.holdPos) delete this.memory.holdPos;
                if (this.memory.holdWait) this.memory.holdWait = 0;
                // 等货结束：把上一轮的等待计数归零（旧版本写死 150，空车会被赶回主房）。
                if (!(this.store[RESOURCE_ENERGY] > 0) && this.memory.carryWait) this.memory.carryWait = 0;
                if (!this.pos.isNearTo(container)) {
                    // 矿区内部也沿缓存路径反向走到 container，避免走出一条新路线
                    const data = rm[pro.stationName][task.id];
                    if (!pro.moveOuterCarrierOnRoad(this, task, data, -1)) this.goTo(container);
                    return;
                }
                // 只要身上有空位就补货（原来要求完全空手，"身上已经有几十能量"的车
                // 永远补不上，在容器边干等到老死）。寿命不够回程时一点都不装。
                if (this.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
                    if (!lowForReturn) {
                        // 优先捡掉落（keeper 溢出会落在**容器那一格**），必须按范围找：
                        // 容器格被 keeper 占着，搬运爬只能站在旁边，脚下 lookFor 看不到。
                        // 引擎 pickup 判定是 |dx|<=1 && |dy|<=1，站旁边就能捡。
                        // Keeper salvage already has one assigned vehicle per tile.
                        const drop = keeperMine ? null : pro.outerCarryNearbyDrop(this);
                        if (drop) this.pickup(drop);
                        if (this.store.getFreeCapacity(RESOURCE_ENERGY) > 0 && container.store[RESOURCE_ENERGY] > 0) {
                            const code = this.withdraw(container, RESOURCE_ENERGY);
                            if (code === ERR_NOT_IN_RANGE) this.moveTo(container);
                        }
                    }
                    // 注意：不要在这里重置 carryWait —— 引擎还没把 withdraw 结果写进
                    // store，判断不出有没有进展；计数器只在真正出发回程时清零。
                } else if (container.store[RESOURCE_ENERGY] !== container.store.getUsedCapacity()) {
                    // 满载但容器里混了别的资源：顺手清走（add by an_w）
                    const ResType = Object.keys(container.store).filter(e => e !== RESOURCE_ENERGY).head();
                    if (ResType) {
                        const code = this.withdraw(container, ResType as ResourceConstant);
                        if (code === ERR_NOT_IN_RANGE) this.moveTo(container);
                    }
                }
            }
        }
    }

    // 只查脚下这一格（每 tick，单格 lookFor 便宜），不做 8 格扫描；踩到掉落/尸体
    // 那一格就捡，周围几格留给下一只路过的空车。寿命不够回程时也不捡。
    if (!keeperMine && !lowForReturn && this.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
        const dropEnergy = this.pos.lookFor(LOOK_ENERGY).head();
        if (dropEnergy) this.pickup(dropEnergy);
        if (this.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            const tombstone = this.pos.lookFor(LOOK_TOMBSTONES).head();
            if (tombstone && tombstone.store && tombstone.store[RESOURCE_ENERGY] > 0) {
                this.withdraw(tombstone, RESOURCE_ENERGY);
            }
        }
    }
    if (this.store[RESOURCE_ENERGY] > 0) {
        const home = this.mainRoom();
        if (!home || !home.storage) return; // 主房/storage 拿不到：本 tick 跳过
        const isRoadBuilder = this.getPartCnt(WORK) > 0 && this.getActiveBodyparts(WORK) > 0;
        // 同一出兵主房的共用走廊上若有其它矿站的路工地就在附近（如 E55S25 路线落在 E56S25/E57S25
        // 的工地），手上有能量的 WORK 车立刻顺路帮修（不必先在容器旁等攒批装满），
        // 避免本车任务绑在已完工矿点而共用工地长期 0 进度。
        if (isRoadBuilder && !returning && !task.sharedRoadDone && home.name && !pro.outerRetreatCheck(this.room.name)
            && pro.nearestOuterSharedRoadSite) {
            const shared = pro.nearestOuterSharedRoadSite(home.name, this.pos, 25);
            if (shared) {
                task.sharedRoadSite = shared.site.id;
                task.sharedRoadUntil = Game.time + 80;
                if (!this.pos.inRangeTo(shared.site, 3)) {
                    this.moveTo(shared.site, { range: 3, reusePath: 10, visualizePathStyle: { stroke: "#fffa00" } });
                } else {
                    this.build(shared.site);
                }
                return;
            }
        }
        // 只要有能量就准备回程。
        const sm2 = rm && rm[pro.stationName] && rm[pro.stationName][task.id];
        const keeperAlive = sm2 && sm2.creeps && Game.getObjectById(sm2.creeps[0]);
        // 攒批回程：矿区还在出货（容器有货或 keeper 活着）就等到装满（FILL_WAIT），
        // 确实干涸则等 DRY_WAIT 后带货走。两个上限只为「绝不楔死」。
        // 只在**已到矿区**后才计等待（出库途中顺路捡能量不该累积 carryWait）。
        if (!returning && !task.sharedRoadDone && task.roomName === this.room.name && this.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            const cont: any = sm2 && Game.getObjectById(sm2[STRUCTURE_CONTAINER]);
            const dry = !cont || !(cont.store[RESOURCE_ENERGY] > 0);
            this.memory.carryWait = (this.memory.carryWait || 0) + 1;
            const limit = (keeperAlive || !dry) ? OUTER_CARRY_FILL_WAIT : OUTER_CARRY_DRY_WAIT;
            if (this.memory.carryWait < limit) return;
        }
        this.memory.carryWait = 0;
        const data = task.roomName && task.id
            ? (Memory.rooms[task.roomName] && Memory.rooms[task.roomName][pro.stationName]
                && Memory.rooms[task.roomName][pro.stationName][task.id]) : undefined;
        const dropOff = pro.outerCarryDropOff(home);
        if (data && !pro.outerRoadComplete(data) && isRoadBuilder) {
            // 道路未修好时只让带 WORK 的专职 carrier 修路；普通搬运爬仍走缓存路线送货。
            this.addTask(UtilsTask.task(dropOff, "harvestEnergyOuterCarryRoadBuilder", undefined, {
                mineRoom: task.roomName, stationId: task.id, keepBuilding: true, roadDir: 1,
            }));
        } else {
            this.addTask([
                UtilsTask.task(home.storage, "fillRes", undefined, { resType: RESOURCE_ENERGY }),
                // 栈顶：沿缓存路线走回主房，到场后卸到 storage。
                UtilsTask.task(dropOff, "harvestEnergyOuterCarryRoadBuilder", undefined, {
                    mineRoom: task.roomName, stationId: task.id, roadDir: 1,
                }),
            ]);
        }
    }
};

/**
 * Large keeper groups are only for shard3's CPU-saving mode. Elsewhere
 * standard energy keepers cap at 6 WORK (12 energy/tick before repairs).
 */
const LARGE_OUTER_KEEPER_GROUPS = 5;
// 14 组 = 28 WORK + 14 MOVE + 8 CARRY = 50 部件：单次采集 56 能量/tick，
// 足以在 PWR_REGEN_SOURCE 等级 5（26.67/tick）下隔 tick 采集仍覆盖再生。
const LARGE_HOME_KEEPER_GROUPS = 14;

// ==== pro 方法表挂载与 srcConst 常量表 ====
Object.assign(pro, sourceMethods1, sourceMethods2, sourceMethods3, sourceMethods4, sourceMethods5, sourceMethods6, sourceMethods7);

global.StationSources = pro;

/** 供 sources_pro1~7 共享的模块级常量表（它们不是 Screeps 全局）。 */
Object.assign(srcConst, {
    HOME_MINING_PAUSE_ENERGY,
    KEEPER_SUCCESSION_MARGIN,
    KEEPER_TRAVEL_CAP,
    LARGE_HOME_KEEPER_GROUPS,
    LARGE_OUTER_KEEPER_GROUPS,
    OUTER_CARRIER_COST,
    OUTER_CARRIER_LOAD_RETURN_MARGIN,
    OUTER_CARRIER_MIN_CARRY,
    OUTER_CARRIER_PRESPAWN,
    OUTER_CARRIER_TRIP,
    OUTER_CARRY_DRY_WAIT,
    OUTER_CARRY_FILL_WAIT,
    OUTER_CONTAINER_CLEAN_INTERVAL,
    OUTER_DEFENDER_IDLE_RECYCLE,
    OUTER_DEFENSE_ENGAGE_SPREAD,
    OUTER_DEFENSE_GUARD_RADIUS,
    OUTER_DEFENSE_HELP_RADIUS,
    OUTER_DEFENSE_LAIRS_PER_CREEP,
    OUTER_DEFENSE_LAIR_CYCLE,
    OUTER_DEFENSE_MAX_DWELL,
    OUTER_DEFENSE_MIN_DWELL,
    OUTER_DEFENSE_PATROL_DWELL,
    OUTER_DEFENSE_QUEUE_WAIT_HALF_LIFE,
    OUTER_DEFENSE_RECYCLE_QUIET,
    OUTER_DEFENSE_REPLACE_MARGIN,
    OUTER_DEFENSE_REPLACE_OVERLAP,
    OUTER_DEFENSE_REPLACE_TTL,
    OUTER_DEFENSE_SPAWN_TICKS,
    OUTER_DEFENSE_TARGET_CNT,
    OUTER_DEFENSE_TRAVEL_FALLBACK,
    OUTER_INVADER_DUO_INTEL_TTL,
    OUTER_INVADER_EXPIRE_MARGIN,
    OUTER_INVADER_LIFE_FALLBACK,
    OUTER_KEEPER_DEFENSE_CAPACITY,
    OUTER_KEEPER_FLEE_LATCH_RANGE,
    OUTER_KEEPER_FLEE_RANGE,
    OUTER_REBIND_COOLDOWN,
    OUTER_RETREAT_ROUTE_DANGER,
    OUTER_RETREAT_ROUTE_LOOKAHEAD,
    OUTER_ROAD_FAIL_TOLERANCE,
    OUTER_ROAD_HOME_RAMPART_COST,
    OUTER_ROAD_KEEP_HITS,
    OUTER_ROAD_PATH_TTL,
    OUTER_ROAD_PLAIN_COST,
    OUTER_ROAD_PLAN_ROAD_COST,
    OUTER_ROAD_ROAD_COST,
    OUTER_ROAD_SITE_BATCH,
    OUTER_ROAD_SITE_REFRESH,
    OUTER_ROAD_SITE_ROOM_LIMIT,
    OUTER_ROAD_SOURCE_CONTAINER_COST,
    OUTER_ROAD_STUCK_FALLBACK,
    OUTER_ROAD_STUCK_INVALIDATE,
    OUTER_ROAD_SWAMP_COST,
    OUTER_ROAD_VALIDATE_INTERVAL,
    OUTER_ROAD_WORK_TILE_COST,
    OUTER_TERMINAL_RESERVE,
    SOURCE_REGEN_TICKS,
});
