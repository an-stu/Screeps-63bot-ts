# Screeps-63bot-ts 项目规则

Screeps `63bot` 的 TypeScript 移植仓（https://github.com/an-stu/Screeps-63bot-ts ）。原 JS 仓在旁边的 `../Screeps-63bot`（事实来源是 JS 仓 `main`）。

## 改动提交与 GitHub 同步（用户硬性要求）

- **每次修改都必须提交并推送 GitHub**：任何代码、脚本、测试、构建/上传工具或配置改动，验证通过后**当次会话立即 commit 并 push** 到 `origin`（当前分支 `main`），不能只留本地或只部署服务器不推送。
- 提交前跑 `npm test`（含 typecheck、build、双 shard smoke 与回归测试）；涉及对拍/公共 API 变动时再跑 `npm run diff` / `npm run audit`（旁边 JS 工作区版本落后时用干净 JS `origin/main` worktree 路径传参）。
- 按具体文件名 `git add`，**禁止 `git add -A` / `git add .`**；绝不提交 `screeps.json`、`.screepsrc`、`dist/`、临时文件或任何 token/密码。
- 远端有并行提交先 `git pull --rebase` 再 push，不 force-push；`github.com` 间歇阻断时重试或用 Git Data API（`api.github.com`）兜底。
- 已部署到官服/vlab 的 bundle 必须对应当次已推送的 commit（线上 `codeHealth.version` 区分版本，改逻辑时递增 `0.78.xxx-ts.N` 后缀并同步放宽 `scripts/smoke.cjs` 版本正则）。

## 构建与上传

- 打包：`npm run build`（生成 `dist/main.js` 单文件 bundle）。
- 上传：`node scripts/upload.cjs <screeps.json 中的目标名>`（只上传 `{ main }` 单模块并做 SHA-256 回读校验）。
  - 官服非激活预验证分支：`ts`；线上激活分支：`default`（切上线需用户明确要求，上传前备份原 `default` 模块以便秒级回滚）。
  - vlab 私服：`pserver` 段分支用 `ts`（`main` 留给 JS 对照包）；改场景后测试完要恢复世界快照与用户 CPU/tick 设置。
