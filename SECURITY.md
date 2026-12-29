# 安全策略（SECURITY）

## 支持范围

Gacha Center 是**单机个人自托管**应用。安全修复面向当前主线版本；旧版本请先升级再报告。

## 报告安全问题

请**不要**在公开 Issue 中贴出漏洞细节、利用代码、token、数据库凭据或个人信息。

- 优先使用仓库平台的**私密安全报告**渠道（GitHub：Security → Report a vulnerability；
  Gitea：仓库的私密 Issue / 联系维护者）。
- 报告内容请包含：受影响的版本或提交、复现步骤、影响范围、可能的修复建议。
- 我们会在确认后回复处理计划；修复发布前请勿公开披露。

## 威胁模型与已知边界

- 本应用面向**受信任的个人/局域网/自托管环境**，不宣称多租户隔离或对抗恶意宿主。
- 认证：Bearer token（服务端只存 sha256），按 scope 授权（`read` / `write` / `reminders` / `review` / `admin`）。
  首次设置由一次性设置口令保护（`/data/setup-token` 或 `GC_SETUP_TOKEN`），完成后入口关闭。
- 数据面：前端与外部 Agent 只走受控 API，不直连数据库；数据库凭据只来自环境变量。
- 采集：只做匿名公开 HTTP 请求，不保存 Cookie/账号，不绕过任何登录机制。
- 公开静态资源：`/api/v1/plugin-assets/:pluginId/*` 仅读取插件包内 `assets/` 白名单图片，
  数据卷覆盖只允许 `game-icons/*.png`、`game-themes/*.jpg` 且校验文件头/路径穿越；
  不要往 `/data/plugin-assets/` 放非图片或含敏感信息的文件（该路由是公开只读的）。
- 部署者责任：不要把 API 端口直接暴露到公网；公网访问请放在 TLS 反向代理后，
  并自行保管 `/data` 卷、备份文件与 `deploy/.env*`（建议 `chmod 600`）。

## 依赖与许可证

第三方依赖与其许可证见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
发现依赖存在已知漏洞时，请同样私下报告。
