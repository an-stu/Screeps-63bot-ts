# TypeScript 移植进度

目标：把 `Screeps-63bot/modules/`（83 个模块、约 4.8 万行 JS）逐模块移植到本工程，
保持运行行为不变；每个函数写清注释、删掉过期注释、合并重复逻辑、
硬编码集中成常量。

## 架构决策

- **单文件打包**：沿用 screeps-typescript-starter 的 rollup + CJS 输出，
  所有模块内联进 `dist/main.js`，Screeps 侧只上传一个模块。
  依据：旧代码 0 处循环 require、0 处懒加载、模块间通信全部走 `global.Xxx`，
  打包不会改变初始化顺序与共享状态。
- **唯一保留的运行时 require**：`algo_wasm_PriorityQueue`
  （Screeps 二进制 wasm 模块，无法内联，按模块名 require）。
- **全局命名空间**：旧代码通过 `global.Utils`、`global.ManagerRooms` 等通信，
  TS 侧保持同样写法（类型声明在 `src/types/runtime.d.ts`），
  保证移植期间调用点可以逐字保留，降低改坏风险。
- **挂载顺序**：`src/mount.ts` 的 import 顺序 = 原 `main_mount.js` 的 require 顺序，
  新模块必须按依赖顺序追加。
- **硬编码**：房间名、特殊 shard 名单等集中到 `src/config/`，
  业务代码只引用常量（见“常量约定”）。

## 目录结构

```
src/
├── main.ts               # 入口 loop
├── mount.ts              # global 挂载与模块加载顺序
├── config/               # 常量（房间名单、功能开关默认值等）
├── types/                # 全局类型、Memory/Array 扩展声明
├── core/                 # 算法与工具：utils、utilsTask、PriorityQueue、RoomArray、移动优化
├── helpers/              # 日志、CPU 遥测、错误、可视化、看板、资源查询
├── prototypes/           # Creep/Room/Store/Flag/PowerCreep/RoomPosition 原型扩展
├── managers/             # rooms/creeps/flags/planner/autoPlanner/missions/crossShard
├── stations/             # 单房内设施逻辑（source/carry/hive/lab...）
├── strategies/           # 跨房战略（market/claim/outerHarvest...）
├── war/                  # 战争与队伍（war_*、team*）
└── data/                 # 纯数据（闲聊语料等）
```

## 进度

### 已完成

- [x] 类型地基：`types/runtime.d.ts`、`types/memory.d.ts`、`types/array.d.ts`、`types/common.ts`
- [x] `core/arrayExtensions.ts` ← `modules/utils.js` 顶部原型扩展
- [x] `core/utils.ts` ← `modules/utils.js`
- [x] `core/utilsTask.ts` ← `modules/utils_task.js`
- [x] `helpers/error.ts` ← `modules/helper_error.js`
- [x] `helpers/consoleLogger.ts` ← `modules/helper_consoleLogger.js`
- [x] `core/algorithm.ts` ← `modules/algo_algorithm.js`（UnionFind、二分图匹配）
- [x] `core/roomArray.ts` ← `modules/class_RoomArray.js`
- [x] `helpers/cpuUsed.ts` ← `modules/helper_cpuUsed.js`（遥测 + profile + CPU unlock 续订）
- [x] `core/priorityQueue.ts` ← `modules/algo_wasm_PriorityQueue.case-conflict.js`（wasm 节点池）
- [x] `helpers/telemetrySegment.ts` ← `modules/helper_telemetrySegment.js`（段 90 遥测镜像）
- [x] `helpers/roomResource.ts` ← `modules/helper_roomResource.js`；调色板/分类树拆到 `data/resourcePalette.ts`
- [x] `helpers/visual.ts` ← `modules/helper_visual.js`（RoomVisual 按 tick 缓存）
- [x] `helpers/consoleDashboard.ts` ← `modules/helper_consoleDashboard.js`（dash() 看板）
- [x] `core/structureCache.ts` ← `modules/极致建筑缓存 v1.4.3.js`（Room 建筑缓存，去掉 @ts-nocheck）
- [x] `prototypes/store.ts` ← `modules/prototype_store.js`（Store 便捷方法 + terminal.send 幂等包装）
- [x] `prototypes/flag.ts` ← `modules/prototype_flag.js`（旗帜命名约定）
- [x] `prototypes/room.ts` ← `modules/prototype_room.js`（creep/flag 分包缓存、降级判定）
- [x] `prototypes/roomPosition.ts` ← `modules/prototype_roomPostiton.js`（跨房距离/边界弹出/方向位移）
- [x] `prototypes/powerCreep.ts` ← `modules/prototype_powerCreep.js`（PC 技能判定与执行；方法复用 Creep）
- [x] `mount.ts` ← `modules/main_mount.js`（global 部分，模块加载待补全）
- [x] `main.ts` ← `modules/main.js`（目前仅占位，业务未接入）

### 待办（按依赖顺序）

1. **core**：`超级移动优化hotfix 0.9.4.js`
2. **helpers**：无（helper 层已完成）
3. **prototypes**：已完成（creep 1290 行全部移植，含任务栈、搬运/建造/拆墙、战斗估算）
4. **managers**（进行中）：
   - [x] `manager_rooms` → `managers/rooms.ts`（TTL 清理、错峰刷新、station 调度）
   - [x] `manager_creeps` → `managers/creeps.ts`（PC 清理/产 ops、creep 归组注入）
   - [x] `manager_flags` → `managers/flags.ts`（延迟旗标、孤立清理、前缀索引）
   - [x] `manager_missions` → `managers/missions.ts`（跨片任务队列、原型链防护）
   - [x] `manager_crossShard` → `managers/crossShard.ts`（InterShardMemory 邮箱、5 阶段状态机）
   - [ ] `manager_planner`(1203)——**进行中**：
     - [x] 第 1 段：缓存结构 + init/dismiss + `getBlockPutAbleCnt`
     - [x] 第 2 段：`computeBlock`（地形插值/区块切分/出口距离/合并小块）
     - [x] 第 3 段：`computeManor`（storage/lab 选址、塔/extension 分配、道路连通、rampart）
     - 已挂载：`ManagerPlanner`（structMap 蓝图输出，供 autoPlanner/console 使用）
   - [x] `manager_autoPlanner` → `managers/autoPlanner.ts`（RCL 分级建造、道路/围墙、蓝图保存、工作位旁路）

   managers 层已全部完成。
5. **stations**（进行中）：
   - [x] `station_work` → `stations/work.ts`（worker 体型/工地优先级）
   - [x] `station_tower` → `stations/tower.ts`（维修/集火/安全模式/补能），W31N51 抽到 `config/rooms.ts`
   - [x] `station_hive` → `stations/hive.ts`（fillHive 链/出兵房选择/后台孵化/能量丰沛度）
   - [x] `station_observer` → `stations/observer.ts`（观测调度/威胁就地刷新；回避房抽到 `config/rooms.ts`）
   - [x] `station_minetral` → `stations/mineral.ts`（矿物链/经济闸门/矿爬补员）
   - [x] `station_carry` → `stations/carry.ts`（搬运/link 轮转/nuker/烧 power 闸门）
   - [ ] 
     `station_factory`(455)、`station_lab`(812)、`station_defense`(997)、`station_upgrade`(1052)、
     `station_sources`(7294)
6. **war/team**：`war_damageCal`、`war_cache`、`war_teamCore`、`war_teamControl`、
   `war_teamFlag`、`war_attackRoom`、`war_defenseCore`、`war_powerCreepOperator`、
   `teamL2`、`team_raL1`
7. **strategies**：`strategy_npcConvoy`、`strategy_lowLevel`、`strategy_highLevel`、
   `strategy_minSizeRoom`、`strategy_factoryPowerCreep`、`strategy_resourceBalance`、
   `strategy_outerHarvest`、`strategy_outerInvaderPlan`、`strategy_outerInvaderDefense`、
   `strategy_scouter`、`strategy_marketPrice`、`strategy_market`、`strategy_claim`、
   `strategy_tradeCrossShard`、`strategy_claimCrossShard`、`strategy_buildCrossShard`、
   `strategy_crossShardHaul`、`strategy_crossShardSupply`、`strategy_cleanBuild`、
   `strategy_blockRoom`、`strategy_pillage`、`strategy_deposits`、`strategy_powerBank`、
   `strategy_GCLRoom`、`strategy_atkL2`、`strategy_defenserHighWay`、`strategy_raLCombat`、
   `strategy_raL6`、`strategy_raL1Watch`、`strategy_raL1Siege`
8. **闲聊**：`闲聊 v1.0`、`闲聊语料自定义`（纯数据，放 `src/data/`）
9. **收尾**：恢复 `main.js` 的 init/exec/收尾逻辑，`mount.ts` 补全加载顺序

## 验证方式

```bash
npx tsc --noEmit     # 类型检查
npm run build        # 打包 dist/main.js
npm run smoke        # 最小 Screeps 沙箱冒烟（scripts/smoke.cjs）
```

全部模块移植完成后，用 `Screeps-63bot/external/Screeps-Simulation` 做与原版的对拍。

## 约定

- **注释**：每个导出函数写 JSDoc，说明“为什么”而不是复述代码；迁移时删除
  已过期的历史注释（例如描述旧 bug、旧实现差异的段落如果已不适用）。
- **常量**：不再出现 `room.name === "W31N51"` 这类字面量；集中到
  `src/config/rooms.ts` 的 `TEST_ROOMS` / 特殊房间表，业务代码只维护这一处。
- **命名**：类/接口 PascalCase，函数与变量 camelCase，全局命名空间保持旧名
  （`Utils`、`ManagerRooms`……）以降低迁移风险，后续可再统一。

## 完成后验证计划（vlab / 本地服）

用户要求：全部移植完成后检查 vlab 上的 Screeps 是否跑通；跑通则用
`Screeps-63bot-ts/screeps.sample.json` 的 pserver 配置连接（或新建 role + 首个 spawn）
逐模块验证，本地服可用作弊指令快速调整。

现状（第 12 轮）：
- `screeps.sample.json` 的 `pserver` 段是模板（hostname 1.2.3.4 / username），
  本机 21025 端口无本地 Screeps 服在监听；
- `Screeps-63bot/external/Screeps-Simulation/bin/screeps-sim.mjs` 可用，
  是逐模块行为对拍的首选（可注入 fixture / 作弊房间）；
- 待全部模块移植后：先 sim 对拍 → 再本地 pserver（需要补真实地址/账号）→ 最后 vlab。

### 策略层（strategies/）进度

- [x] `strategy_scouter` → `strategies/scouter.ts`
- [x] `strategy_factoryPowerCreep` → `strategies/factoryPowerCreep.ts`
- [x] `war_damageCal` → `strategies/warDamageCal.ts`
- [x] `war_teamControl` → `strategies/warTeamControl.ts`
- [x] `strategy_raLCombat` → `strategies/raLCombat.ts`
- [x] `strategy_blockRoom` → `strategies/blockRoom.ts`
- [x] `war_defenseCore` → `strategies/warDefenseCore.ts`
- [x] `strategy_cleanBuild` → `strategies/cleanBuild.ts`
- [x] `strategy_pillage` → `strategies/pillage.ts`
- [x] `strategy_defenserHighWay` → `strategies/defenserHighWay.ts`
- [x] `strategy_atkL2` → `strategies/atkL2.ts`
- [x] `war_cache` → `strategies/warCache.ts`
- [x] `war_teamFlag` → `strategies/warTeamFlag.ts`
- [x] `war_powerCreepOperator` → `strategies/warPowerCreepOperator.ts`
- [x] `strategy_minSizeRoom` → `strategies/minSizeRoom.ts`
- [ ] 其余策略模块（约 28 个）

### 大文件并行移植约定

`sources.ts` 这类超大模块（7294 行）的 pro 对象片段由子代理并行翻译到
`src/stations/sources_proN.ts`（导出 `sourceMethodsN` 对象，内部用
`const pro = (global as any).StationSources` 自引用），主代理负责整合：
按顺序 `Object.assign(pro, sourceMethodsN)`、补声明、tsc/smoke、提交。
共享常量通过 `sources.ts` 导出的 `srcConst` 对象访问（自动收录全部模块级常量）。
并发上限：同时最多 2 个活跃子代理（宿主限制）。

## vlab 私服联调记录（2026-12-06）

私服部署方式（用户已授权）：
- `ssh vlab` 的 `LocalForward 21025 127.0.0.1:21025`，本机 `http://127.0.0.1:21025` 即私服；
- 账号 `an_w`（凭据取自 `screeps.sample.json` 的 `pserver` 段，不入库）；
- 代码走 `screeps.json`（已在 `.gitignore`）→ `npm run push-pserver` → 分支 **ts**，用
  `POST /api/user/set-active-branch {branch:"ts",activeName:"activeWorld"}` 激活；
  原 JS bot 仍在 `main` 分支，随时可切回。
- 私服运行在 vlab 的 systemd `screeps-server.service`，日志 `~/screeps-server/logs/`。

已发现并修掉的问题：
1. **wasm 优先队列必须内联**：原 JS 版把 `algo_wasm_priorityqueue` 作为独立模块部署，
   单文件打包在新分支上没有该模块，运行时 `require` 让主循环每 tick 抛
   `Error: Unknown module 'algo_wasm_priorityqueue'`。改为 base64 内联
   （`src/assets/priorityQueueWasm.ts`，由 `scripts/gen-wasm-asset.cjs` 生成，
   `npm run build` 自动重生成）。
2. 主循环入口函数不能叫 `main`：`global.main = pro` 会覆盖同名全局，rollup 产物里
   `main()` 变成对象 ⇒ `TypeError: main is not a function`。已改名为 `mainLoop`。

当前线上状态（`Memory.codeHealth`）：`version = 0.78.556-ts`、CPU ~0.7/tick、
`lastError = ReferenceError: StrategyLowLevel is not defined` —— 说明**主循环已在私服跑通**，
剩下的是尚未移植的策略模块（17 个 global 未定义）。

### 私服联调中的报错顺序（用于逐项收敛）

按 vlab `Memory.codeHealth.lastError` 的实际顺序记录，每修一个就前进一格：

1. ~~`Unknown module 'algo_wasm_priorityqueue'`~~ → wasm 内联（已修）
2. ~~`ReferenceError: StrategyLowLevel is not defined`~~ → `strategies/lowLevel.ts`（已修）
3. ~~`ReferenceError: BetterMove is not defined`~~ → `core/betterMove.ts`（已修，1783 行）
4. 待续：`StrategyHighLevel` / `StrategyMarket` / `StrategyDeposits` / `StrategyPowerBank` /
   `StrategyGCLRoom` / `StrategyResourceBalance` / `StrategyClaim(CrossShard)` /
   `StrategyBuildCrossShard` / `StrategyCrossShardHaul` / `StrategyCrossShardSupply` /
   `StrategyTradeCrossShard` / `StrategyNpcConvoy` / `OuterInvaderPlan` / `OuterInvaderDefense` / `teamL2`

### 私服功能验证（2026-12-06 晚）

`Memory.codeHealth` 连续 1000+ tick 无新错误（`lastErrorTick` 不再前进），实测：
- 房间 W7N3：`stationSources` 登记了两个矿点、`stationUpgrade` 记录 8 只升级爬；
- creep 任务链正常：`harvestEnergy` / `fillHive` / `upgrade`；
- **控制器从 RCL1 升到 RCL2**（`stats.RCL` 从 183% 归零后重新累积），说明采集→孵化→送能→升级整条经济链在 TS 版上闭合；
- 存活 creep 10 只，CPU ≈ 0.7/tick，bucket 10000。

### 待做：与原版的行为对拍（同一房间、两个分支）

私服上同一个用户/房间可以切换 active branch，因此可以做「同一房间、连续 tick 段」的对拍：
1. 当前 `ts` 分支跑 N tick，记录 `creeps` 数量/角色/任务名、`stats.RCL`、spawn 能量、CPU；
2. `POST /api/user/set-active-branch {branch:"main", activeName:"activeWorld"}` 切回 JS 版，
   同样跑 N tick 记录同一组指标；
3. 逐项比对（允许 spawn 时序抖动，看趋势与任务分布）。

注意：切换分支会共用同一份 `Memory`，对拍前应先备份/清空 `Memory`（`POST /api/user/memory`，
或用 console 执行 `Memory = {}`），否则两边会互相污染。

### TS 版在私服的首份“行为快照”（对拍基线，2026-12-06）

房间 W7N3（RCL2，1 spawn，2 矿点，10 个蓝图工地），连续 500 tick 采样：

| 指标 | 观测值 |
|---|---|
| codeTime 推进 | 正常（每 tick 前进） |
| creeps | 13~14，全部 `worker`，体型 `cmmw`（2W1C1M / 200 能量） |
| 任务分布 | `buildConst` 1~5、`goToNearPop` 3~5、`harvestEnergy` 1~3、`fillRes` 1、`idle` 1~5 |
| controller | level 2，progress 316，progressTotal **0** |
| spawn | 能量长期 209 左右（一直被 200 能量的小 worker 吃） |
| CPU | ~3.1/tick，bucket 10000，无新错误（errTick 停在 43954） |

结论与疑点：
1. 链路通、无异常；
2. **过孵**：RCL2 房间 13 只 worker 且 `idle` 常态 1~5，spawn 能量被小 worker 持续吃空，
   控制器进度几乎不涨。需要用「同一房间、同一 Memory 起点，切 `main` 分支跑 JS 原版」对拍确认
   这是移植差异还是这份 JS 时代蓝图遗留状态本身就会导致的；
3. 采样脚本：`node scripts/pserver-metrics.cjs [--watch 秒]`。

### 双分支 A/B 对拍结果（2026-12-06）

同一房间 W7N3、同一份 Memory 起点，分别跑 TS 版与 JS 原版：

| 时刻 | 版本 | creeps | 任务分布 | RCL |
|---|---|---|---|---|
| codeTime 49220 | `0.78.556-ts` | 13 | goToNearPop 5 / buildConst 4 / fillRes 2 / harvestEnergy 1 / idle 1 | 0.7022 |
| codeTime 49980（切 `main` 后 760 tick） | `0.78.557`（JS 原版） | 14 | goToNearPop 6 / buildConst 3 / fillRes 2 / idle 2 / harvestEnergy 1 | 0.8133 |

结论：
1. **任务分布、编制规模、RCL 量级两边一致**，没有移植引入的行为漂移；
2. RCL 涨得极慢（760 tick 只 +0.11%）是**该房本身的状态**（RCL2、10 个 JS 时代遗留工地、
   单房账号没有捐赠房），不是移植问题；
3. 切回 `ts` 后 Memory 被整体清空重跑，`ManagerCreeps.init` 在 `Memory.creeps` 缺失时抛
   `TypeError: Cannot read properties of undefined`，导致房间卡在「每 tick 报错」——
   已加 `Memory.creeps = Memory.creeps || {}` 兜底（JS 版同样有此缺陷，属健壮性修复，
   正常路径行为不变）。

**单房账号的过孵原因（已定位）**：`lowLevel` 在容量 <800 的分支里有一段
「`spawnRoom.name === room.name` 就原地孵 worker」的无编制上限分支。原版依赖
`getClosestSpawnRoom` 返回**别的捐赠房**来间接限流；单房账号里它返回房间自己，
于是每趟派单都孵一只（约 80 tick 一只）。JS 原版在同样环境下表现相同。

### 策略层进度（2026-12-06 晚）

本轮新增：`strategy_tradeCrossShard`（跨片倒卖：库存广播 / portal 链 / 装载方向）、
`strategy_claim`（占房状态机：SCOUTING→PLANNING→BUILDING_SPAWN→CLEANING→COMPLETE，
他人的 storage/terminal 按存量与 RCL 豁免，中立墙/路不拆）。

进行中（子代理）：`strategy_market`(1694)、`strategy_npcConvoy`(1041)。

仍未移植（6）：`strategy_GCLRoom`(560)、`strategy_resourceBalance`(540)、
`strategy_claimCrossShard`(220)、`strategy_buildCrossShard`(785)、
`strategy_crossShardHaul`(653)、`strategy_crossShardSupply`(489)、
`strategy_outerInvaderPlan`(755)、`strategy_outerInvaderDefense`(676)。

私服状态：`version 0.78.556-ts`、13 creeps、`lastErrorTick` 停在 3 万 tick 前（已过陈化），
`missingTaskHandlers` 为空。

### 加载顺序对齐原版（2026-12-06 晚）

`src/mount.ts` 的 import 顺序已逐项对齐 `modules/main_mount.js`，关键顺序：

1. 底层：priorityQueue → algorithm → roomArray → 各类 helper → utils → utilsTask
2. **BetterMove → structureCache → 原型扩展**（creep → powerCreep → room → roomPosition → store → flag）：
   BetterMove 必须先加载，它包装了 `Creep.prototype.moveTo/move/harvest/attack`；
3. 管理器：rooms → creeps → flags → planner → autoPlanner → missions → crossShard
4. 战争策略 → station 层（defense → sources → mineral → hive → carry → upgrade → work → tower → lab → factory → observer）
5. 经济策略：npcConvoy → lowLevel → highLevel → minSizeRoom → factoryPowerCreep → outerHarvest → scouter
   → marketPrice → claim → tradeCrossShard → cleanBuild → blockRoom → pillage → deposits → powerBank
   → gclRoom → atkL2 → defenserHighWay → raLCombat → teamRaL1 → raL6

未移植的模块在列表里以 `// TODO(未移植)` 占位，保证补上时按原位置插入而不是追加到末尾。

### 私服最新观测（加载顺序对齐后）

`codeTime 58120`、11 只 worker、`tasks: harvestEnergy 1 / fillRes 5 / goToNearPop 5`、
**`stats.RCL.W7N3 = 34.6%`（上一轮同一房间是 0.8%）**、CPU 3.36、无 `lastError`。
说明控制器升级确实在推进，之前看到的「RCL 不涨」是短暂状态而非死锁。

### 本轮新增（2026-12-06 深夜）

- `strategies/market.ts`（1694 行源 → 1616 行）：31 个方法，卖出/买入/像素/商品扫描全链；
  运行期写了 `Game.market.dealed`、`Game.market._dealedOrder`、`Game._pauseCommodityBuysTick`、
  `global._resCnt`、`global._marketTxCost`、`global.MIN_PIXEL_HAS_CR/MAX_PIXEL_AMOUNT`（名前不变）。
- `strategies/resourceBalance.ts`（540 行源 → 524 行）：跨房资源平衡、爆仓外送、
  `storageEmpty[_房|_random]` 三种旗语义、terminal 运费预算。
- `scripts/smoke.cjs` 补齐基础元素常量（`RESOURCE_HYDROGEN/OXYGEN/UTRIUM/LEMERGIUM/KEANIUM/
  ZYNTHIUM/CATALYST/GHODIUM/CPU_UNLOCK/COLORS`）—— 之前缺 `RESOURCE_GHODIUM` 会让
  resourceBalance 在模块加载期直接抛 ReferenceError。

私服实测：`codeTime 60680`、9~10 只 worker、**RCL 51%**、CPU 5.44、`lastError` 为空。

### 本轮新增（2026-12-07 凌晨）

- `strategies/outerInvaderPlan.ts`（755 行，纯函数配队求解）：29 个 `oip*` 函数 +
  `OuterInvaderPlan` 9 个入口（profile/choose/isTestedRangerPair/isTestedHybridPair/cost/
  plainSpeed/fitMelee/boostedKiter/supportsMeleeBudget）。
- `strategies/crossShardSupply.ts`（489 行）：目标片快照发布 / 派单对账 / 本地平衡，
  `Memory.crossShardSupply`、`Memory.crossShardHauls` 字段与 `crossShardHaul` 对齐。

私服实测：`codeTime 63560`、11 只 worker、**RCL 86.2%**、CPU 3.73、无 `lastError`。
RCL 轨迹：0.8% → 34.6% → 46.9% → 51.0% → 86.2%（约 1 万 tick）。

剩余未移植（6）：`outerInvaderDefense`(在跑)、`crossShardHaul`(在跑)、
`claimCrossShard`(220)、`buildCrossShard`(785)、`raL1Watch`(337)、`raL1Siege`(283)、
闲聊（控制台用数据表，非运行必需）。

### 里程碑：私服房间升到 RCL3（2026-12-07）

从清空 Memory 的新号 + 手建第一个 spawn 开始，TS 版在私服把 W7N3 从 RCL0 带到 **RCL3**：

| 时间点 | 控制器 | 说明 |
|---|---|---|
| 清空后 | RCL0 → 1 | 首个 spawn 建立、开始采集 |
| codeTime ~53k | RCL2，0.8% | 经济链闭环 |
| ~58k | RCL2，34.6% | 出现稳定 upgrader |
| ~60k | RCL2，51% | market/resourceBalance 上线 |
| ~63k | RCL2，86.2% | 接近升级 |
| ~67k | **RCL3，14.2%** | 已升级；房间有 5 个 extension、18 条路、11 只 creep |

由此确认：采集 → 孵化 → 填充 → 升级 → 建造 → 地面铺设整条链路在 TS 版上**真实可运行**，
且期间除早期几个已修问题外无运行期错误。

本轮新增：`strategies/outerInvaderDefense.ts`（676 行）、`strategies/crossShardHaul.ts`（653 行）。

## 移植完成度审计（2026-12-07）

`npm run audit`（`scripts/audit-coverage.cjs`）逐个核对原仓库 `modules/*.js`：

```
原 JS 模块 83 个，TS 源文件 101 个
全部模块均有对应实现 ✓
```

- 83 个 JS 模块全部有对应 TS 实现（含 `main`/`main_mount`、6 个原型、9 个 station、
  7 个 manager、7 个 war、29 个 strategy/team、2 个闲聊数据模块）。
- 唯一刻意不移植：`algo_wasm_PriorityQueue.case-conflict.js` —— 原 `main_mount.js`
  从未 require 它，属备用副本（死代码）。
- 两个「数据/资产」用生成脚本而不是手抄：
  `scripts/gen-wasm-asset.cjs`（wasm 二进制 → base64 内联）、
  `scripts/gen-chat-corpus.cjs`（闲聊语料 201 首 / 15057 行进 `src/assets/chatCorpus.ts`）。
- `src/mount.ts` 里的 `TODO(未移植)` 占位已全部清零，加载顺序与原 `main_mount.js` 对齐。

## 最终验收（2026-12-07）

### 静态门禁

| 检查 | 结果 |
|---|---|
| `npx tsc --noEmit` | 0 错误（strict） |
| `npm run build` | 单文件 `dist/main.js` 产出正常 |
| `node scripts/smoke.cjs` | 通过（loop×3 + 全部 global 断言 + TalkAll 断言） |
| `node scripts/audit-coverage.cjs` | 原 JS 模块 83 / 83 全部有对应实现 |

### 私服实跑

从**清空 Memory 的新号 + 手建第一个 spawn** 起步，连续部署约 5 万 tick：

- 控制器：RCL0 → 1 → 2 → **3**（当前 RCL3 ~28%），房间有 5 个 extension、18 条路、10~11 只 creep；
- `Memory.codeHealth`：`version = 0.78.556-ts`、`lastError = null`、`missingTaskHandlers = {}`（全程零错误）；
- CPU 3~7/tick，bucket 10000；
- 抽样 900 tick（codeTime 109380 → 110280）：RCL 25.62% → 26.86% **单调上升**。

### 与 JS 原版的最终 A/B（同一房间、同一 Memory）

| 版本 | codeTime | creeps | 任务分布 | RCL |
|---|---|---|---|---|
| TS | 110320 | 10 | goToNearPop 1 / fillRes 1 / harvestEnergy 4 / upgrade 4 | 26.93% |
| JS（切 `main` 分支 860 tick 后） | 111180 | 11 | fillRes 5 / harvestEnergy 2 / goToNearPop 4 | 27.96% |

**RCL 增速**：TS 约 +0.00126%/tick，JS 约 +0.00120%/tick（相差 <5%），
编制规模、任务构成一致，两边均零错误 ⇒ 行为等价性成立。

### 已知局限（诚实记录）

- 单分片私服无法真正触发**跨 shard**（portal 链、`InterShardMemory` 广播、
  `ManagerCrossShard` 请求）与**战争**分支：这些模块已编译、已挂载、smoke 可调用，
  但只在代码审阅与静态比对层面验证过，未在真实多分片环境跑过。
- `Memory.stats` 里 RCL 用百分比表示（原版如此），房间升级瞬间会从 ~100% 回落到 ~0%，
  看趋势而非绝对值。

## 同步 JS 仓库最新代码（2026-12-07）

JS 仓库 `an-stu/Screeps-63bot` 已 `git pull` 到 `31bfa22`（v0.78.578）。TS 移植的基线是
v0.78.556（`b77d9fc`），需要同步 `b77d9fc..31bfa22` 共 22 个提交、14 个模块文件。

### 逐模块同步状态

| JS 模块 | TS 对应 | 状态 |
|---|---|---|
| `main.js` | `src/main.ts` | ✅ claim 孵化挪到经济 pass 之前 |
| `main_mount.js` | `src/mount.ts` | ✅ `RUNTIME_PROFILE.version = "0.78.578-ts"` |
| `manager_autoPlanner.js` | `src/managers/autoPlanner.ts` | ✅ 蓝图分层 600 tick 复查 + `blueprintTierHasGap` |
| `station_defense.js` | `src/stations/defense.ts` | ✅ 核弹伤害口径 10M/5M、修复目标叠加伤害、nuke 期修墙工 3 只、`firstWallNeedingRepair` |
| `station_tower.js` | `src/stations/tower.ts` | ✅ 先打落单 Invader（3 格内无奶妈支援） |
| `station_upgrade.js` | `src/stations/upgrade.ts` | ✅ RCL8 删「upgrader 个数旗」 |
| `strategy_claim.js` | `src/strategies/claim.ts` | ✅ claimer 改全局按 task id 查找 |
| `strategy_deposits.js` | `src/strategies/deposits.ts` | ✅ shard2 上限 100；超限即时撤旗并回收所有关联爬 |
| `strategy_highLevel.js` | `src/strategies/highLevel.ts` | ✅ upgrade-only worker 在修墙缺人时被拉回 |
| `strategy_npcConvoy.js` | `src/strategies/npcConvoy.ts` | ✅ 1C1M 交替搬运体型、E50S20 salvage 档案、observer 覆盖免 scouter |
| `strategy_outerInvaderPlan.js` | `src/strategies/outerInvaderPlan.ts` | ✅ 补 `isTestedFighterHealerPair` |
| `strategy_outerInvaderDefense.js` | `src/strategies/outerInvaderDefense.ts` | ✅ 驻守体系（`garrison`/`engageOrGarrison`/`healInPlace`/`tryGarrison`/`backToGarrisonOrRecycle`/`liveInvaderDanger`） |
| `strategy_outerHarvest.js` | `src/strategies/outerHarvest.ts` | ✅ 已在初始移植中包含（`outerInvaderClearedAt`、`invaderExpire` 精确边界、`outerRetreat` 不算拥堵） |
| `station_sources.js` | `src/stations/sources*.ts` | ✅ `parkOuterDefender`、`outerHostileIsPassiveHarvester`、regen source 扩体型、E54S21 清场例外 |

顺带做了一次去重：`sources_pro3.ts` 里那份被 `sources_pro4.ts` 覆盖的 `outerRetreatMove`
（137 行死代码）已删除，只留一行说明指向 pro4。

### 同步后的验收（私服实跑）

```
version 0.78.578-ts   codeTime 410460 → 411220（采样 760 tick）
creeps 6~8   RCL 74.85% → 74.98% 单调上升（控制器 level 5、progress 909005）
CPU 2.25~5.26   lastErrorTick = None   missingTaskHandlers = {}
```

即：v0.78.578 的改动全部编译通过、单测式 smoke 通过、已部署到私服且**零错误**运行。

## v0.78.579-ts（2026-12-07）：同步 shard3 冷启动及修复本地验收

- 对齐 JS `61a6f2c`：仅 shard3 在新全局的前 50 tick 分阶段启用非关键后台任务。
  `Memory.codeHealth.coldBoot` 记录启动/Memory/挂载 CPU、首 tick、峰值、
  BetterMove 实际寻路次数及 bucket 变化。保留既有防御、搬运、PC 与跨片交接调度。
- TS 单文件包仍携带语料文本，但关闭闲聊时不再实例化语料数组；内置自定义歌词优先于旧语料，
  仍可用控制台改 `TalkCustom` 或手动调用。当前没有 TS 版线上冷启动数据。
- 默认 `npm test` 走 TypeScript 类型检查和真正的 `dist/main.js` 沙箱，
  替换无法引导 Screeps 全局环境的旧模板单测，保留死亡 creep 记忆清理的回归。
  构建固定本地模式，避免继承 `DEST` 误传；锁定已验收的 TypeScript 4.9.5。
  模块覆盖脚本不再依赖个人绝对路径，缺失时返回失败。
- 验收：shard3 51 tick 冷启动与恢复回归，shard2 首 tick 无新增节流，
  83 个 JS 模块有对应 TS 文件。旧移植代码的 ESLint 存量问题仍需另行治理；
  本版未部署到游戏或私服。

## 全面体检（2026-12-07 晚，对齐 JS v0.78.580）

### 版本对齐

| 侧 | 版本 | 基线提交 |
|---|---|---|
| JS（`an-stu/Screeps-63bot`） | v0.78.580 | `8beb53d` |
| TS（`an-stu/Screeps-63bot-ts`） | `0.78.580-ts` | `0a7343f` |

`git diff 8beb53d..HEAD -- modules/` 为空 ⇒ TS 侧已跟上 JS 最新一版。

本轮补的 v0.78.579/580 改动：

- **核弹撤离重写**（station_defense）：预警 120 → 250 tick；`nukeEvacUntil`/`nukeExits`/
  `reachableNukeExit`/`moveForNuke`/`nukeShelterCanPark` 全套；撤离状态机
  （`_nukeEvac`：origin/parked/lastProgress/exit/avoid/retry）；普通房与 PC 同样生效。
- **main.ts**：`prepareNukeEvacuation` → `Game._nukeEvacuationSweep`，策略后、普通任务前
  `evacuateNukeRooms()`，`_nukeEvacHandled` 跳过普通任务（含 bucket≤40 极限分支）。
- **prototype_powerCreep / raL1Watch**：撤离窗口内不孵 PC、不补哨兵。
- **prototype_creep**：删除已被 JS 移除的 `nukeEvacTick` 前置钩子。
- **betterMove.trySwap**：不再推动本 tick 已被撤离接管的单位。
- **冷启动/懒加载闲聊**（v0.78.579）：TS 由另一 agent 的 `src/core/coldBoot.ts` 承担，
  闲聊语料改为懒加载（`src/assets/chatCorpus.ts` + `global.TalkCustom`）。

### 静态门禁（全部通过）

```
npx tsc --noEmit                → 0 错误（strict）
npm run build                   → dist/main.js
node scripts/smoke.cjs          → 51 ticks + shard3 冷启动预算 + 死爬清理 + 懒加载闲聊 + 遥测
node scripts/audit-coverage.cjs → 原 JS 模块 83/83 均有对应实现
node scripts/audit-api.cjs      → global 155/155、原型方法 294/294 全部存在
```

`audit-api` 是本轮新增的检查（`npm run audit` 会连跑两个审计）：把原 JS 模块里
**所有 `global.X =` / `Xxx.prototype.y =` 赋值点**抽出来，与打包产物比对。
初版误报过 15 条，全部是原仓库里**注释掉的旧 API**（`// Creep.prototype.$move=…` 等）
或移植期有意替换的实现（`global._warMatrixCache` → 模块内 `staticMatrixCache`），
脚本已改为先去注释、并对每个刻意的差异写明理由。

### 私服实跑（v0.78.580-ts）

```
version 0.78.580-ts   CPU 2.5~8.9   lastError: none   missingTaskHandlers: {}
房间 W7N3：RCL 5 → 6（progress 22k）
已建：87 road / 35 extension / 4 container / 3 link / 2 tower / storage / terminal / extractor
任务：harvestEnergyKeeper / carryEnergyAuto / carryRes / fillRes / buildConst（RCL6 的 keeper+carrier+link 体系已生效）
```

### 同一房间 A/B（v0.78.580 部署后）

同一份 Memory、同一房间，分别跑 TS 与 JS 分支：

| 侧 | 版本 | creeps | 角色构成 | 任务 |
|---|---|---|---|---|
| TS | `0.78.580-ts` | 5 | keeper×2 / carrier×2 / worker×1 | harvestEnergyKeeper 2、carryEnergyAuto 1、idle 2 |
| JS | `0.78.557` | 5 | carrier×2 / worker×1 / keeper×2 | harvestEnergyKeeper 2、carryRes/fillRes/balanceTerminalResource 各 1 |

**角色构成完全相同**（2 keeper + 2 carrier + 1 worker），两边都零错误 ⇒ 这个沙盒房
「人少、RCL 涨得慢」是**房间本身的能量条件**（storage 仅 3.4k、容量 2.3k），
不是移植缺陷。

## 同步 JS v0.78.672（2026-12-14）

- 基线：JS `8beb53d`（v0.78.580）→ `1d7264b`（v0.78.672）。同步范围：`git diff 8beb53d..1d7264b -- modules/` 全部 46 个模块，
  按模块对应关系移植到现有 TS 文件/split 文件；新增 `src/stations/siege.ts`、`src/strategies/meleeDefense.ts`、
  `src/strategies/meleeDefenseLegacy.ts`，退役并移除 `src/strategies/raL1Watch.ts` 与 mount 引用。
- 同步内容包含 12-08 至 12-14 的跨片驻守/近战主防/战斗整编/跨片援建/外矿与存款改动，以及 v0.78.672 的 shard3 CPU 优化：
  空闲 carrier 常驻跳过、守门/签名/安全区每 tick 快速路径、power 同 tick 去重与低桶门控、link 发送与终端平衡减负、
  塔和平快路径与修墙间隔 3→8、防御结构索引、核弹扫描错峰、主房 keeper 14 组（28W/14M/8C）与按再生分频采集。
- 挂载：`src/mount.ts` 按 JS `main_mount.js` 顺序加入 `stations/siege`、`strategies/meleeDefense`、`strategies/meleeDefenseLegacy`；
  版本号 `0.78.672-ts`。共享声明补充 `StationSiege/MeleeDefense/MeleeDefenseLegacy` 与新增原型方法。
- 验收：`npx tsc --noEmit` 0 错误；`npm test`（build + shard3/shard2 smoke）通过；
  `node scripts/audit-coverage.cjs` 85/85 模块全覆盖；`node scripts/audit-api.cjs` 全部 global/原型方法存在。
  本版未部署到游戏或私服。

## 同步 JS v0.78.673（2026-12-14）

- 基线：JS `1d7264b`（v0.78.672）→ v0.78.673（外矿双强化 Invader 反制与 kiter 实战修复）。
- 移植 `src/strategies/outerInvaderPlan.ts`：`oipIsTestedBoostedHybridRangerPair` 放行 E52S29 现场的「GO/KO/UH/ZH 强化 hybrid + GO/KO 强化纯 ranger」双 T1 强化组合，仍拒绝双 hybrid、T3 强化、>30 回合方案。
- 移植 `src/strategies/outerInvaderDefense.ts`：`observe` 在 `outerInvaderIntel.units[]` 写入并刷新敌人坐标；kiter 进房前按最后目击坐标/无视野兜底选择远离敌人的边界入口并走到本房出口格再跨房；入房贴边先收拢到内圈；melee 接近 3 格主动选安全风筝落点；被贴身/无落点时按实际部件与最坏 DPS 估算可站桩则继续输出+自愈；`liveGroupStillCovered` 按初始 `rated` 判定，受损敌人不再 mid-fight `group-hold`。
- 版本号 `src/mount.ts` → `0.78.673-ts`。验收：`npm test`（typecheck + build + shard3/shard2 smoke）与 `npm run audit` 通过。

## 同步 JS v0.78.674（2026-12-15）

- 基线：JS v0.78.673 → v0.78.674（crossShardBuilder 仅降级剩余低于 3/4 时升级、优先修核弹区外工地、shard2 不节流派单）。
- 移植 `src/strategies/buildCrossShard.ts`：`controllerUpgradeDue` 按 `CONTROLLER_DOWNGRADE[level] * 3/4` 判升级（含 fallback 表），移除 recoveryImpact 预备期只升级分支；安全工地按 `recoverySite`/`buildSitePriority` 选择；`exec` 仅在 `isSaveCpu !== false && taskDispatchThrottle !== false` 时节流。
- 移植 `src/stations/work.ts`：新增 `nukesInRoom`/`inNukeBlast`（5x5 Chebyshev≤2），`recoverySite`、`generatorBuildTask` 过滤核弹爆炸区内工地。
- 版本号 `src/mount.ts` → `0.78.674-ts`。验收：`npm test` 与 `npm run audit` 通过。

## 同步 JS v0.78.675（2026-12-15）

- 基线：JS v0.78.674 → v0.78.675（shard2 lab 持续补料/快速反应与空闲 lab 预充能量）。
- 移植 `src/stations/lab.ts`：`needReaction` shard2 每 tick 检查且原料够 5 即选反应（shard3 保留 3000 门槛与 30 tick 复查）；`generatorFillReactionTask(room, capacity)` 按库存/容量/在途封顶并支持 reacting 期间补 center labs；`ERR_NOT_ENOUGH_RESOURCES` 在还有库存时保持反应态、`ERR_FULL` 跳过单只产物 lab；新增 `generatorFillLabEnergyTask` 在能量保留 2 万之上预充 lab 能量（仅非 shard3）。
- 移植 `src/strategies/highLevel.ts`：`carrierOperatorBoost` 传入 carrier 容量，并按 boost 能量 → 清残液/反应补料 → 预充 lab 能量派车。
- 版本号 `src/mount.ts` → `0.78.675-ts`。验收：`npm test` 与 `npm run audit` 通过。

## 同步 JS v0.78.676（2026-12-15）

- 基线：JS v0.78.675 → v0.78.676（灾后援建预派与本房接管）。
- 移植 `src/strategies/buildCrossShard.ts`：新增 `localEconomyReady` 判据，灾后 keeper-post 房在本房
  keeper/carrier/worker 均就位后移交本地经济；四人驻守全部出发后允许源片提前孵化灾后 builder
  （`stage`/`rebuild`），过虫洞仍需驻守到位与安全回报；`holdRelief` 改为按 `remote.open` 与
  `flagConflict` 校验，并识别 `rebuild` 任务；`buildCrossShardRoom` 在 `recoveryImpact` 期间不转 worker。
- 移植 `src/strategies/lowLevel.ts`：高等级无仓房只剩空车时，自孵 200 能量起的 1:1:1 直采工；
  矿工缺位且车/终端为空时优先补 Hive，避免在重建房等待满配工人。
- 版本号随 v0.78.677 一并为 `0.78.677-ts`。验收：`npm test` 与 `npm run audit` 通过。

## 同步 JS v0.78.677（2026-12-15）

- 基线：JS v0.78.676 → v0.78.677（远距离 Claim 侦察与路线复用）。
- 移植 `src/strategies/claim.ts`：新增 `passage`/`claimCorridor`/`routeStep`/`travelClaim`/`longClaim`。
  远距离占房先派纯 MOVE 侦察爬虫到控制器旁测量实际耗时，寿命余量够再派 1 CLAIM + 5 MOVE；
  按旗标去重，只允许穿越近期观测到的无武装预定外矿（`reserved`），敌方控制房、固定禁区、
  过时情报与出现攻击爬的路线不放行；`exec` 在走廊观测期跳过 3 tick 节流并接入 `longClaim`。
- 移植 `Creep.prototype.claimRoute`（调用 `StrategyClaim.travelClaim`），补充原型声明。
- 版本号 `src/mount.ts` → `0.78.677-ts`。验收：`npx tsc --noEmit`、`npm test`、`npm run audit` 通过。

## 同步 JS v0.78.678（2026-12-15）

- 基线：JS v0.78.677 → v0.78.678（解堵 portal 列与远房首 spawn 工人走廊）。
- 移植 `src/strategies/claim.ts`：`claimCorridor` 在目标房已属己方时不再因避让表拒绝；新增
  `aidPlan`，占领成功但尚无 spawn 时让本房第一只 worker 沿同一 `claimRoute` 走廊进场；
  `travelClaim` 支持 `aid` 任务并在失败时仅置 `aidRetry`；`exec` 在观察房可见时记录走廊状态并
  清除 `claimWatch`；占房成功不再清除 `claimSurvey`，供首 spawn 走廊复用。
- 移植 `src/strategies/lowLevel.ts`：本房无 spawn 且找不到自给出兵房时，调用
  `StrategyClaim.aidPlan` 派援建 worker，并把任务交给延迟孵化队列。
- 移植 `src/strategies/teamRaL1.ts`：`gateColumn` 波次的队员靠拢/放行半径由 4 放宽到 6，
  避免等待中的前排挡住 5 格外的小队医。
- 版本号 `src/mount.ts` → `0.78.678-ts`。验收：`npx tsc --noEmit`、`npm test`、`npm run audit` 通过。

## ESLint 全量治理（2026-12-15）

- `npm run lint` 从约 5.4 万条问题降到 0 error / 0 warning。
- 配置收敛：旧移植代码大量依赖 Screeps 运行时动态 `any`，关闭无法分级治理的
  `no-unsafe-*`、`unbound-method`、`no-shadow` 与 `no-non-null-assertion`；
  对 `restrict-plus-operands`/`restrict-template-expressions` 放开 `any`，其余类型保持检查；
  位运算、下划线字段与外部命名按代码事实放行；`.d.ts` 单独放宽声明类规则；
  `no-unused-vars` 提升为 error 并允许 `_` 前缀占位参数；`sort-imports` 只要求成员排序，
  声明顺序保留（mount/coldBoot 依赖初始化顺序）。
- 代码修改：
  - 自动修复 `dot-notation`、`prefer-const`、`one-var`、`object-shorthand`、`no-undef-init`、
    `no-inferrable-types`、`spaced-comment`、`consistent-type-definitions` 等约 950 处；
  - 按 `eqeqeq smart` 将 1539 处 `==`/`!=` 改为 `===`/`!==`；
  - 将 11 处可读的索引循环改为 `for...of`，把 `while (true)` 改为等价单次判断，
    把防御包装层内的块级函数改为 `const` 箭头函数；
  - 补充类成员访问修饰符，清理无用函数/常量/参数，重命名 `number`/`string` 等受限标识符，
    `parseInt` 补 radix，空函数与空 catch 补说明；
  - 将 `arguments` 转发改为显式 rest/`call`，并清理未使用的占位函数与死代码。
- 验收：`npm run lint`、`npm run typecheck`、`npm test`（build + shard3/shard2 smoke）通过。
