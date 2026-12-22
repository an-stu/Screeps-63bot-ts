# Screeps-63bot (TypeScript 版)

`Screeps-63bot-ts` 是 [Screeps-63bot](../Screeps-63bot)（`an-stu/Screeps-63bot`）的 TypeScript 翻译版。
JS 仓库 `main` 是唯一事实来源，TS 侧按版本跟进（同步记录见 [docs/PORTING.md](docs/PORTING.md)）。

## 常用命令

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # eslint src/**/*.ts
npm run build       # 生成 wasm 内联资产并 rollup 打包到 dist/main.js
npm test            # typecheck + build + shard3/shard2 冒烟（不依赖旁边 JS 仓库）
npm run audit       # 模块覆盖 + 运行时 API 面审计 + shard3/shard2 行为差分矩阵（需旁边 JS 仓库）
npm run diff        # 只跑行为差分矩阵（shard3 + shard2 各 866 组确定性用例，含非空反制方案下限自检）
npm run push-pserver  # 打包并上传到 screeps.json 的 pserver 目标（分支 ts）
node scripts/pserver-metrics.cjs  # 采样私服 codeHealth / creep / 任务指标
```

## 部署目标（官服 / 私服 / 模拟）

一次性推送脚本（`push-main` / `push-pserver` / `push-sim` / `push-season`）先跑本地 `npm run build`，再用 `scripts/upload.cjs` 把 `dist/main.js` 作为单模块 `{ main }` 上传到 `screeps.json` 对应目标（如 `pserver`）的 `branch`：全程 await、SHA-256 回读校验一致才退出 0，配置/鉴权/网络/HTTP 错误一律非零退出并打印原因（不再使用 `rollup-plugin-screeps` 的一次性上传钩子——旧钩子不 await Promise，会出现“构建成功但没传上去”的静默空传）。`watch-*` 保留原 rollup watch 配置。`screeps.json` 已加入 `.gitignore`，凭据和 token 只放这里，不要写进 `screeps.sample.json`。

```bash
cp screeps.sample.json screeps.json   # 已存在则按需编辑，不必覆盖
```

- `npm run push-pserver`：对应 `screeps.json` 的 `pserver` 段。本地连接 vlab 私服前先 `ssh -N vlab` 打通 `21025` 隧道；`pserver.branch` 用 `ts`（vlab 对比世界里 `an_w` 的 `main` 分支留给 JS 对照包）。
- `npm run push-main` / `watch-main`：对应 `main` 段（官服 `screeps.com`），token 用官服后台生成的 Access Token（勿用 email/password 提交）。模板默认分支为 `ts`；官服线上 bot 跑的是 `default` 分支，除非明确要上线，否则不要填 `default`。
- `npm run push-sim` / `watch-sim`：对应 `sim` 段（模板指向 `screeps.com` 的 `sim` 分支，也可在本地 `screeps.json` 里改成自己的模拟/测试目标地址与分支）。
- `screeps.json` 里没配的目标执行 `push-*` 会报 `screeps.json 中不存在目标 <name>` 并非零退出，这是防止误传到未配置服务器的刻意保护；按需配置即可。
- `node scripts/pserver-metrics.cjs [--watch 秒]`：凭据依次取环境变量 `PSERVER_EMAIL`/`PSERVER_PASSWORD`、本地 `screeps.json` 的 `pserver` 段、`screeps.sample.json` 模板。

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
- 单文件打包产物不依赖额外模块：wasm 优先队列由 `scripts/gen-wasm-asset.cjs` 内联为 base64（`src/assets/priorityQueueWasm.ts`），运行时直接解码编译。
- 修改代码后至少运行 `npm test` 与 `npm run audit`（两者共用 `scripts/mock-sandbox.cjs`：`audit-api` 在真实挂载后逐项比对 global、原型/`Array` 方法与 `pro`/`missionFunc` 对象方法，`diff-core` 在官方常量与 mock 输入下比对 shard3/shard2 行为差分矩阵）；发布流程与详细移植记录见 [docs/PORTING.md](docs/PORTING.md)。
