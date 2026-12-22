# Screeps-63bot (TypeScript 版)

`Screeps-63bot-ts` 是 [Screeps-63bot](../Screeps-63bot)（`an-stu/Screeps-63bot`）的 TypeScript 翻译版。
JS 仓库 `main` 是唯一事实来源，TS 侧按版本跟进（同步记录见 [docs/PORTING.md](docs/PORTING.md)）。

## 常用命令

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # eslint src/**/*.ts
npm run build       # 生成 wasm 内联资产并 rollup 打包到 dist/main.js
npm test            # typecheck + build + shard3/shard2 冒烟
npm run audit       # 模块覆盖审计 + global/原型 API 面审计
npm run push-pserver  # 打包并上传到 screeps.json 的 pserver 目标（分支 ts）
```

## 目录

```
src/
├── main.ts        # 入口 loop（原 main.js）
├── mount.ts       # globals 与模块加载顺序（原 main_mount.js）
├── config/        # 常量化配置（shard、房间回避表等）
├── types/         # 全局/Memory/原型类型声明
├── core/          # 算法、RoomArray、移动优化、建筑缓存、工具
├── helpers/       # 日志、CPU 遥测、错误、可视化、看板、资源查询
├── prototypes/    # Creep / PowerCreep / Room / RoomPosition / Store / Flag 扩展
├── managers/      # rooms / creeps / flags / planner / autoPlanner / missions / crossShard
├── stations/      # 单房设施站（source/carry/hive/lab/tower/defense/...）
├── strategies/    # 战略层（经济、外矿、市场、claim、战斗队伍/驻守）
├── data/          # 纯数据（资源调色板）
└── assets/        # 生成的内联 wasm 与闲聊语料
```

## 约定

- 所有业务模块通过副作用挂载 `global.Xxx`，加载顺序由 `src/mount.ts` 保持与 `main_mount.js` 一致。
- 运行时唯一保留的 `require` 是 wasm 优先队列（由 `scripts/gen-wasm-asset.cjs` 内联为 base64）。
- 修改代码后至少运行 `npm test` 与 `npm run audit`；发布流程与详细移植记录见 [docs/PORTING.md](docs/PORTING.md)。
