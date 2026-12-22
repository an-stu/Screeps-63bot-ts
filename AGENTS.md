# Screeps-63bot-ts 项目规则

Screeps `63bot` 的 TypeScript 仓（https://github.com/an-stu/Screeps-63bot-ts ），**也是当前唯一活跃开发、测试与线上部署的版本**。原 JS 仓在旁边的 `../Screeps-63bot`。

## JS 冻结规则（用户硬性要求）

- **后续只使用 TS 版本**：所有功能修改、bug 修复、测试与官服/vlab 部署都在本 TS 仓进行；官服激活分支 `default` 运行的是本仓打包出的单模块 `dist/main.js`。
- **JS 仓冻结**：除非用户**明确说**要更新/部署 JS，否则**绝不修改、同步、pull/checkout、提交或部署 `../Screeps-63bot`（JS 版本）**。
- **不为对拍改 JS、也不用 JS 覆盖线上**：`diff-core` 只对比 TS 与冻结 JS 仍一致的函数；TS 有意升级而与冻结 JS 不同的函数，在 `scripts/diff-core.cjs` 中改成**对 TS 自身规格的预期断言**并注明原因，不要回改 JS。`audit-api`/`audit-coverage` 只查 API 不缺失，允许 TS 新增接口。严禁用 JS `deploy.py` / JS `core-payload.json` 上传到官服 `default` 覆盖线上 TS（自动监控任务也不例外）。

## 改动提交与 GitHub 同步（用户硬性要求）

- **每次修改都必须提交并推送 GitHub**：在本 TS 仓的任何代码、脚本、测试、构建/上传工具或配置改动，验证通过后**当次会话立即 commit 并 push** 到 `origin`（当前分支 `main`），不能只留本地或只部署服务器不推送。
- 提交前跑 `npm test`（含 typecheck、build、双 shard smoke 与回归测试）；对拍按上方 JS 冻结规则处理。
- 按具体文件名 `git add`，**禁止 `git add -A` / `git add .`**；绝不提交 `screeps.json`、`.screepsrc`、`dist/`、临时文件或任何 token/密码。
- 远端有并行提交先 `git pull --rebase` 再 push，不 force-push；`github.com` 间歇阻断时重试或用 Git Data API（`api.github.com`）兜底。
- 已部署到官服/vlab 的 bundle 必须对应当次已推送的 commit（线上 `codeHealth.version` 区分版本，改逻辑时递增 `0.78.xxx-ts.N` 后缀并同步放宽 `scripts/smoke.cjs` 版本正则）。

## 构建与上传

- 打包：`npm run build`（生成 `dist/main.js` 单文件 bundle）。
- 上传：`node scripts/upload.cjs <screeps.json 中的目标名>`（只上传 `{ main }` 单模块并做 SHA-256 回读校验）。
  - 官服非激活预验证分支：`ts`；线上激活分支：`default`（切上线需用户明确要求，上传前备份原 `default` 模块以便秒级回滚）。
  - vlab 私服：`pserver` 段分支用 `ts`（`main` 留给 JS 对照包）；改场景后测试完要恢复世界快照与用户 CPU/tick 设置。
