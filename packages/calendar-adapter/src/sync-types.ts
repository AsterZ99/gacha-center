// 同步编排（T3）的领域类型：core Result JSON 的**最小读取面** + 存储接口契约。
//
// 设计原则：
//   · 这里不 import 任何数据库代码 —— 存储由 packages/database 的 MariaDbSyncStore 实现，
//     或测试里的 InMemorySyncStore。编排逻辑因此可离线、固定时钟穷举测试。
//   · core 的 Result JSON 形状是上游冻结契约（见 data-sources.md），只映射用得到的字段。
import type { ExistingEvent, UpsertPlan } from './upsert.ts';

export type Side = 'gacha' | 'event';

/** 一侧本轮的结论（对应 core 的 gachaFail / eventFail 三态，见 data-sources §3 G5）。 */
export type SideStatus = 'ok' | 'nomatch' | 'down' | 'unconfigured' | 'skipped';

export type SourceTrust = 'official' | 'community' | 'third_party' | 'manual';

// ───────────────────────────── core 侧的最小形状 ─────────────────────────────

export interface CoreSideFail {
  kind: 'down' | 'nomatch';
  reason?: string;
}

export interface CoreSideItem {
  key?: string;          // ⚠️ 位置型（genshin:gacha:0），**不得**当身份（AGENTS §3.1）
  /** 自定义来源可显式提供稳定身份；core 结果不含，保持 null。 */
  sourceNamespace?: string | null;
  noticeId?: string | null;
  itemId?: string | null;
  title?: string;
  show?: string;
  roles?: string[];
  startTs?: number | null;
  endTs?: number | null;
  /** 自定义来源可显式声明端点可信度；缺失时沿用 raw 推断。 */
  startsConfidence?: 'exact' | 'inferred' | 'unknown';
  endsConfidence?: 'exact' | 'inferred' | 'unknown';
  tz?: string;
  raw?: string;
  source?: string;
  category?: string;
}

export interface CoreGameRecord {
  name?: string;
  gacha?: CoreSideItem[];
  events?: CoreSideItem[];
  gachaFail?: CoreSideFail | null;
  eventFail?: CoreSideFail | null;
  gachaStale?: boolean;
  eventStale?: boolean;
  okAt?: number;
}

export interface CoreRefreshResult {
  schemaVersion?: number;
  refreshedAt?: number;
  games: Record<string, CoreGameRecord>;
}

export interface CoreGameSummary {
  id: string;
  name: string;
  source?: string;          // 卡池侧来源 label
  eventSource?: string;     // 活动侧来源 label
  altSources?: Array<{ label: string; value: string }>;
  eventAltSources?: Array<{ label: string; value: string }>;
  icon?: string;
  hidden?: boolean;
}

export interface CoreEngine {
  listGames(): Promise<CoreGameSummary[]>;
  refresh(): Promise<CoreRefreshResult>;
}

// ───────────────────────────── 目录（games / game_servers / sources） ─────────────────────────────

export interface CatalogSource {
  side: Side;
  /** = sources.source_key；同源判定用（ADR-004 ②） */
  sourceKey: string;
  label: string;
  /** 来源页 URL（core 0.14.1 的 Result JSON **不含**逐条公告永久链接，见 docs/data-sources.md 缺口） */
  url: string | null;
  trust: SourceTrust;
}

export interface CatalogEntry {
  /** = 区服 id（core 条目 id，如 hsr / hl / ba-cn） */
  gameServerId: string;
  gameId: string;
  gameName: string;
  /** 区服 label（国服 / 日服 / 国际服 …） */
  serverLabel: string;
  /** 区服 code（cn / jp / global …，game_servers.code） */
  serverCode: string;
  /** 游戏本地时区（IANA）；DB 存 UTC，展示按它换算 */
  timezone: string;
  coreEntryId: string;
  /** core 提供的官方/公开游戏图标 URL；数据库已有本地图标时不覆盖。 */
  iconUrl?: string | null;
  sources: CatalogSource[];
}

// ───────────────────────────── 存储写入契约 ─────────────────────────────

export type RunTrigger = 'cron' | 'manual' | 'startup' | 'api';
export type RunStatus = 'running' | 'ok' | 'partial' | 'failed' | 'skipped';

export interface RunStart {
  trigger: RunTrigger;
  startedAt: number;
  coreVersion: string;
  serversTotal: number;
}

export interface RunFinish {
  runId: number;
  status: Exclude<RunStatus, 'running'>;
  finishedAt: number;
  durationMs: number;
  counts: { ok: number; nomatch: number; down: number };
  errorSummary: unknown;
}

export interface SideOutcome {
  side: Side;
  status: SideStatus;
  itemsCount: number;
  /**
   * 该侧**自己的**采集器（单侧 override）本轮的 transport attempts 增量。
   * 由整区服采集器（core `engine.refresh()` / `customEntries` provider）服务的侧记 0：
   * 整区服一次请求服务多个启用侧，其 attempts 增量只记在 `EntrySyncResult.sharedRequestCount`，
   * 不重复摊进每个侧的 requestCount。写入 sync_run_items 的仍是这个逐侧数字（0）。
   */
  requestCount: number;
  durationMs: number;
  error: string | null;
  sourceId: string | null;
}

/** 一条待落库的上游排期 + 它属于哪个来源。 */
export interface EntryUpsert {
  sourceId: string;
  sourceKey: string;
  side: Side;
  plan: UpsertPlan;
}

export interface StaleUpdate {
  sourceId: string;
  isStale: boolean;
}

export interface HealthUpdate {
  sourceId: string;
  status: 'ok' | 'nomatch' | 'down';
  at: number;
  error?: string | null;
}

export interface EntryCommit {
  runId: number;
  entry: CatalogEntry;
  at: number;
  sides: SideOutcome[];
  upserts: EntryUpsert[];
  stale: StaleUpdate[];
  health: HealthUpdate[];
  /**
   * 整区服采集器本轮的 transport attempts 增量（运行级共享请求）。
   * 与 `EntrySyncResult.sharedRequestCount` 同一口径：> 0 时由 `syncAll` 传入，
   * 存储层把它累加到 `sync_runs.shared_request_count`（同一 run 多个 entry 相加）。
   * 缺省 / 0 = 本轮无共享请求。`SideOutcome.requestCount` 仍只记该侧自己的请求数。
   */
  sharedRequestCount?: number;
}

/**
 * 同步存储接口：**一次 entry 一个短事务**（commitEntry）。
 * 这样单条 entry 写失败只回滚它自己，上一轮已提交的数据与其它 entry 不受影响。
 */
export interface CustomEntryProvider {
  entry: CatalogEntry;
  refresh: () => Promise<CoreGameRecord>;
}

/** 在 core 结果上覆盖某一侧（不新增区服/来源，保留原有身份和另一侧）。 */
export interface RecordOverride {
  gameServerId: string;
  /**
   * 该 override 单独采集的侧（`'gacha'` / `'event'`）。
   *
   * 提供时：`syncAll` 在**发起 override.refresh 之前**判断 `${gameServerId}:${side}` 是否启用
   * （见 `enabledSourceKeys`）——停用则该 override 完全不调用，不发起它自己的请求，
   * 也不改写该侧记录 / fail 状态（该侧按停用侧 skipped、旧数据保留）。
   * 同一 `gameServerId` 可同时有多个 side override（如 gacha 与 event 各一个，都会执行）；
   * 同一 side 多个匹配时按 `recordOverrides` 数组顺序依次应用。带 `side` 的 override 只用于该侧：
   * `refresh(rec, entry)` 的 `rec` 是整区服结果（拿不到时为空记录骨架），返回值也只喂给该侧。
   *
   * 缺省时表示**整区服兼容采集器**：必须同时声明 `coverage: 'all'`，且只能绑定该区服
   * 全部来源侧（P8 绑定校验）；否则会被拒绝，避免未声明 side 的旧式采集器在单侧停用
   * 时仍被执行。
   */
  side?: Side;
  /** 整区服兼容采集器的显式覆盖范围（当前仅支持 `'all'`）。 */
  coverage?: 'all';
  refresh: (rec: CoreGameRecord, entry: CatalogEntry) => Promise<CoreGameRecord>;
}

export interface SyncStore {
  beginRun(input: RunStart): Promise<number>;
  finishRun(input: RunFinish): Promise<void>;
  /** 幂等登记 games / game_servers / sources，返回 `${gameServerId}:${side}` → sourceId */
  ensureCatalog(entries: CatalogEntry[]): Promise<Map<string, string>>;
  /** 读该区服已有排期（含 needs_review/ended），供 ADR-004 身份匹配 */
  loadExisting(gameServerId: string): Promise<ExistingEvent[]>;
  commitEntry(input: EntryCommit): Promise<void>;
}

export interface EntrySyncResult {
  gameServerId: string;
  /** `skipped` = 该条目所有来源本轮均被停用（未发起 refresh，旧数据保持）。 */
  status: 'ok' | 'partial' | 'failed' | 'skipped';
  sides: Array<Pick<SideOutcome, 'side' | 'status' | 'itemsCount' | 'requestCount'>>;
  /**
   * 整区服采集器（core `engine.refresh()` / `customEntries` provider，含无 `side` 的旧式 override）
   * 本轮消耗的 transport attempts 增量 —— **共享请求**：一次整区服请求服务该区服所有依赖它的启用侧，
   * 因此不能重复计入每个侧的 `requestCount`（这些侧的 `requestCount` 记 0，只在这里记一次）。
   * 只有一侧依赖整区服时同样按共享口径记在这里，不塞进 `side.requestCount`（口径统一）。
   * 单侧 override（`RecordOverride.side`）的 attempts 增量仍归该侧 `requestCount`。
   * 仅当 > 0 时出现（省略 = 0）。
   */
  sharedRequestCount?: number;
  error?: string;
}

export interface SyncReport {
  runId: number;
  status: Exclude<RunStatus, 'running'>;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  counts: { ok: number; nomatch: number; down: number };
  entries: EntrySyncResult[];
}
