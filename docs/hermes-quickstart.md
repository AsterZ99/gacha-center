# Hermes 只读接入（一页版）

适用：Hermes 所在环境能访问 Gacha Center API，且能用 Node 启动现有 stdio MCP 脚本。**不需要新增接口，也不需要等部署主机部署。**

## 1. 启动 MCP

- 命令使用 `node`；
- 参数使用 MCP 脚本在 **Hermes 所在环境**中的绝对路径，例如：
  `node /srv/gacha-center/integrations/mcp/gacha-center-mcp.mjs`
- 通过环境变量注入：
  - `GACHA_API_BASE`：Gacha Center API 根地址；
  - `GACHA_TOKEN`：只读令牌（首轮使用独立 `read` scope）。

如果 Hermes 在另一台机器或容器里，`GACHA_API_BASE` 必须换成它能访问的地址，不能用 `127.0.0.1`。MCP 是 stdio server，启动后由 Hermes 自己持有进程，不需要额外端口。

生成只读令牌（Docker Compose 部署，在 API 容器里执行；脚本路径以容器内为准）：

```bash
docker compose -f deploy/compose.yaml exec -T api \
  node apps/server/scripts/token.ts create --name hermes-read --scopes read
```

如果是直接在 Gacha Center 源码环境运行（已配置 `GC_DEV_DB_*` / `DATABASE_URL`），也可以用 `node scripts/token.ts create --name hermes-read --scopes read`。

## 2. 首轮权限与验收

让 MCP 客户端通过 `tools/list` 自动发现工具和参数，不要手工猜 schema。首轮手动调用：

- `get_sync_health`
- `list_upcoming_events`
- `list_upcoming_reminders`

逐项确认四种结果可区分：

1. **正常返回**：有契约要求的 `generatedAt` / `items` 等字段；
2. **空结果**：`items: []`，不是网络/权限错误；
3. **权限错误**：401/403 能明确报出，不被当成空数据；
4. **API 不可达**：连接失败/超时有明确错误，不静默。

`list_upcoming_reminders` 是只读预览，**不会领取提醒、不会修改租约**。需要投递时才走 claim/ack，首轮不要调用写接口。

注意：`/health/detailed` 的 `counts.needsReview` 是**排期身份待核对**（事件行），不是候选提交页的 `pending`（`/api/v1/event-candidates?status=pending`，候选待审）。两个队列不要混用。

## 3. 简报入口

- 想验证 Hermes 能否**读取并理解**数据：走 MCP（`list_upcoming_events`、`list_todos`、`list_subscriptions` 等）。
- 想验证**定时简报脚本实际输出**：运行现有：

```bash
GACHA_API_BASE=... GACHA_TOKEN=... node scripts/daily-digest.ts
```

脚本只读 `/api/v1/events`、`/api/v1/todos`、`/api/v1/subscriptions`、`/api/v1/ops/alerts`；有事项输出纯文本，全部成功且无事输出空串，关键源失败非零退出。**当前服务没有 `GET /api/v1/digest` 路由**，不要按该地址接入。

## 4. MCP 数据覆盖

- `list_upcoming_events` 支持 `kinds`（如 `["gacha"]`）和 `endsFrom`/`endsTo`（按结束时间筛选）；`compact=true`（默认）省略溯源 URL/原文时间，需要时传 `compact=false`。
- MCP 部署可用 `GACHA_MCP_MAX_BYTES` 调整统一预算上限（默认 30000）；调用方只能往下调，超过上限会报错并给出允许值。
- `nextCursor` 是与工具名和当前过滤条件绑定的签名令牌；改变 `kinds`/区服/状态/时间窗口/渠道后必须省略 cursor 从第一页开始，否则会明确报错。
- `list_upcoming_events` 返回 `total`、`hasMore`、`nextCursor`；默认 `maxBytes=30000`，超出时返回 `truncatedByBytes=true`，用 `nextCursor` 继续读。分页按 offset 实现，翻页期间数据变化可能重复/漏项；需要绝对完整时重新查询校验。`list_todos` / `list_upcoming_reminders` 也支持 `cursor` 和 `maxBytes`，返回 `total`/`hasMore`/`truncatedByBytes`/`nextCursor`；默认 limit 分别 30/20，不能把 `items.length` 当总量。
- `list_upcoming_events` 默认排除 `needsReview`（排期身份待核对）；排查时传 `includeNeedsReview=true`。
- `get_sync_health` 默认返回调度器状态和 `sourceSummary.inScope/outOfScope` 计数（`inScope.overdue` 为超期未检查数）；`includeItems=true` 时可用 `scope=inScope|outOfScope|all`、`maxBytes` 和 `cursor` 读明细；`scope=all` 默认先列 inScope、再列 outOfScope。MCP 会拒绝未声明的工具参数，不会静默忽略 `maxBytes`。`list_source_alerts` 的空数组不等于采集健康。
- 用 `list_games` 把 `gameServerId` 转显示名/区服 label；`compact=true`（默认）只回 id/name/区服标签；提醒条目带 `targetType/gameServerId/eventId` 可用于回链。
- `effectiveStatus` 是判断当前状态的唯一依据：已结束活动为 `ended`；`status` 是入库原值，可能过时，compact 默认不返回 `status`。
- `kinds: []` / `gameServerIds: []` 会明确报错；省略参数才表示不限。

## 5. 首轮通过标准

做到以下四点即可结束首轮只读验收：

- [ ] MCP `tools/list` 能发现工具及参数；
- [ ] `get_sync_health`、`list_upcoming_events`、`list_upcoming_reminders` 能读取真实数据；
- [ ] 正常 / 空 / 权限错误 / API 不可达四种情况能区分；
- [ ] 在 Hermes 会话里预览一次 `daily-digest.ts` 生成的简报。

写入、提醒领取/回执、定时任务和真实渠道投递分别验收，不混入首轮只读接入。
