# 参与贡献（CONTRIBUTING）

感谢愿意改进 Gacha Center。开始前请先读 [AGENTS.md](AGENTS.md)：它记录了本项目的
硬门禁、数据与采集纪律、API 契约和边界，对人和 Agent 同样适用。

## 环境

- Node **26 LTS**（版本见 `.nvmrc`）、pnpm（版本由 `package.json` 的 `packageManager` 固定）。
- Docker 仅在本机验证镜像/部署时需要。
- 本地开发默认走 SQLite（无需数据库）；需要 MariaDB 时按 `.env.example` 显式配置 `GC_DB_BACKEND` 与连接变量。

## 提交前门禁

```bash
pnpm test        # 单测，fail 数必须为 0
pnpm lint        # oxlint --deny-warnings
pnpm typecheck   # TS 类型检查
pnpm build       # 生产构建（含 apps/web）
```

沙箱里无法起多进程时用 `node scripts/gate-local.mjs`（单进程依次跑全部测试）。

## 流程

- 分支：`feat/<scope>-<short>`、`fix/<scope>-<short>`；`main` 受保护。
- 提交信息：`<type>(<scope>): <一句话>`（type: feat/fix/docs/test/chore/refactor/perf）。
- 一个提交只做一件事；重构与功能不混提。
- 改动涉及行为/契约/部署步骤时，同一 PR 更新对应文档；不留"文档稍后补"。
- 对外文字（Issue/PR 评论/Release notes）先给人看，确认后再发。

## 内容与许可

- 本项目以 [MIT](LICENSE) 发布；提交即表示同意以相同许可贡献。
- **不要提交**：受版权保护的官方游戏图标/宣传图、第三方数据转储、`.env*`（除示例）、token/凭据、
  `node_modules`、数据库导出。公开版本的游戏素材必须是自己创作的通用占位素材。
- 需要本地私有素材时，放到部署数据卷 `/data/plugin-assets/`（见 [docs/quickstart.md](docs/quickstart.md)），不进 Git。
- 新增依赖前检查许可证（避免 AGPL/SSPL 进入主链路）；第三方声明更新 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
- 不得把社区/wiki 数据标为 `trust=official`；不得为采集引入登录态或浏览器自动化。

## 安全问题

请按 [SECURITY.md](SECURITY.md) 私下报告，不要在公开 Issue 中贴漏洞细节或凭据。
