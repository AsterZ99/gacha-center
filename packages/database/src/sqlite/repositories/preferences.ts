// SQLite 版「游戏关注偏好」仓库 —— 与 MariaDB src/repositories/preferences.ts 同名同返回结构。
//
// 语义复刻要点：
//   · 单事务内完成：偏好行 upsert + 关注集合覆盖（未选中的置 0、不删行），返回行在事务内读取；
//   · 版本乐观锁：putGamePreferences 收到 expectedVersion 时，若与库中当前版本不一致抛
//     `PreferencesConflictError(currentVersion)`，且整个事务回滚（不写入任何数据）；
//   · expectedVersion = null 表示「期望无记录」；已存在记录即冲突；
//   · 关注 ID 必须存在，否则抛 `UnknownGameServerError`，且不写任何数据；
//   · syncScope 省略时保留库中原值（旧客户端兼容）。
import type { AsyncDatabase } from '../connection.ts';
import { isoToMs, nowIso } from '../connection.ts';
import type {
  GamePreferencesInput,
  GamePreferencesRow,
  PreferencesRepository,
} from '../../contract/types.ts';

const DEFAULT_USER_ID = 'me';

/** 偏好版本冲突（与 MariaDB 版同名同字段）。 */
export class PreferencesConflictError extends Error {
  readonly currentVersion: number | null;
  constructor(currentVersion: number | null) {
    super('preferences_conflict');
    this.name = 'PreferencesConflictError';
    this.currentVersion = currentVersion;
  }
}

/** 关注了不存在的区服（与 MariaDB 版同名同字段）。 */
export class UnknownGameServerError extends Error {
  readonly serverIds: string[];
  constructor(serverIds: string[]) {
    super(`unknown game server: ${serverIds.join(',')}`);
    this.name = 'UnknownGameServerError';
    this.serverIds = serverIds;
  }
}

interface PrefDbRow {
  sync_scope: string;
  show_foreign_servers: number;
  onboarding_done: number;
  pref_version: number;
  source_toggles: string | null;
  updated_at: string;
}
interface SubDbRow { game_server_id: string }

function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids)];
}

/**
 * 归一化来源开关：SQLite 用 TEXT 存 JSON 字符串（可能为 NULL）。
 * 非法 / 空 → {}；只保留 boolean 值，保证返回类型是 Record<string, boolean>。
 */
function parseSourceToggles(value: unknown): Record<string, boolean> {
  if (value == null) return {};
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const out: Record<string, boolean> = {};
  for (const [key, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'boolean') out[key] = v;
  }
  return out;
}

/** 校验关注 ID 都存在；不存在时抛 UnknownGameServerError，不写任何数据。 */
async function assertKnownServers(db: AsyncDatabase, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(',');
  const rows = await db
    .prepare(`SELECT id FROM game_servers WHERE id IN (${placeholders})`)
    .all<{ id: string }>(...ids);
  const known = new Set(rows.map((r) => r.id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length > 0) throw new UnknownGameServerError(missing);
}

async function readPreferences(db: AsyncDatabase, userId: string): Promise<GamePreferencesRow> {
  const pref = await db
    .prepare('SELECT sync_scope, show_foreign_servers, onboarding_done, pref_version, source_toggles, updated_at FROM user_preferences WHERE user_id = ? LIMIT 1')
    .get<PrefDbRow>(userId);
  const subs = await db
    .prepare('SELECT game_server_id FROM game_subscriptions WHERE user_id = ? AND is_followed = 1 ORDER BY sort_order, game_server_id')
    .all<SubDbRow>(userId);
  return {
    followedServerIds: subs.map((r) => r.game_server_id),
    syncScope: pref?.sync_scope === 'followed' ? 'followed' : 'all',
    showForeignServers: pref ? Number(pref.show_foreign_servers) === 1 : false,
    onboardingDone: pref ? Number(pref.onboarding_done) === 1 : false,
    sourceToggles: pref ? parseSourceToggles(pref.source_toggles) : {},
    updatedAt: pref ? isoToMs(pref.updated_at) : null,
    version: pref ? Number(pref.pref_version) : null,
  };
}

/** GET：偏好字段与关注列表在同一事务快照中读取。 */
export async function getGamePreferences(
  db: AsyncDatabase,
  options: { userId?: string } = {},
): Promise<GamePreferencesRow> {
  const userId = options.userId ?? DEFAULT_USER_ID;
  return db.transaction((tx) => readPreferences(tx, userId));
}

/** POST/PUT：单事务保存偏好 + 关注集合，版本在事务内递增。 */
export async function putGamePreferences(
  db: AsyncDatabase,
  input: GamePreferencesInput,
): Promise<GamePreferencesRow> {
  const userId = input.userId ?? DEFAULT_USER_ID;
  const ids = uniqueIds(input.followedServerIds);
  await assertKnownServers(db, ids);

  return db.transaction(async (tx) => {
    const suppliedScope = input.syncScope ?? null;
    // 省略 sourceToggles → null（COALESCE 保留已有值）；提供 → JSON 字符串。
    const suppliedToggles = input.sourceToggles === undefined ? null : JSON.stringify(input.sourceToggles);
    const now = nowIso();

    if (input.expectedVersion !== undefined) {
      // BEGIN IMMEDIATE 已取得写锁；INSERT-if-absent 用于判断「期望无记录」是否成立。
      const ins = await tx
        .prepare(`INSERT INTO user_preferences
            (user_id, sync_scope, show_foreign_servers, onboarding_done, pref_version, source_toggles, updated_at)
          VALUES (?, 'all', 0, 0, 0, '{}', ?)
          ON CONFLICT(user_id) DO NOTHING`)
        .run(userId, now);
      const inserted = ins.changes > 0;
      const row = await tx
        .prepare('SELECT pref_version FROM user_preferences WHERE user_id = ? LIMIT 1')
        .get<{ pref_version: number }>(userId);
      const currentVersion = row ? Number(row.pref_version) : null;
      const expected = input.expectedVersion;
      if (expected === null ? !inserted : currentVersion !== expected) {
        throw new PreferencesConflictError(currentVersion);
      }
      // suppliedScope 为 NULL 时保留库中已有值（COALESCE）。
      await tx
        .prepare(`UPDATE user_preferences
             SET sync_scope = COALESCE(?, sync_scope),
                 show_foreign_servers = ?, onboarding_done = ?,
                 source_toggles = COALESCE(?, source_toggles),
                 pref_version = pref_version + 1, updated_at = ?
           WHERE user_id = ?`)
        .run(suppliedScope, input.showForeignServers ? 1 : 0, input.onboardingDone ? 1 : 0, suppliedToggles, now, userId);
    } else {
      // 内部/兼容调用：不校验版本，但每次写入都递增版本（新记录从 1 开始）。
      await tx
        .prepare(`INSERT INTO user_preferences
            (user_id, sync_scope, show_foreign_servers, onboarding_done, pref_version, source_toggles, updated_at)
          VALUES (?, COALESCE(?, 'all'), ?, ?, 1, COALESCE(?, '{}'), ?)
          ON CONFLICT(user_id) DO UPDATE SET
            sync_scope = COALESCE(?, user_preferences.sync_scope),
            show_foreign_servers = excluded.show_foreign_servers,
            onboarding_done = excluded.onboarding_done,
            source_toggles = COALESCE(?, user_preferences.source_toggles),
            pref_version = user_preferences.pref_version + 1,
            updated_at = excluded.updated_at`)
        .run(
          userId, suppliedScope, input.showForeignServers ? 1 : 0, input.onboardingDone ? 1 : 0, suppliedToggles, now,
          suppliedScope, suppliedToggles,
        );
    }

    await tx
      .prepare('UPDATE game_subscriptions SET is_followed = 0, updated_at = ? WHERE user_id = ?')
      .run(now, userId);
    for (const id of ids) {
      await tx
        .prepare(`INSERT INTO game_subscriptions
            (user_id, game_server_id, is_followed, created_at, updated_at)
          VALUES (?, ?, 1, ?, ?)
          ON CONFLICT(user_id, game_server_id) DO UPDATE SET
            is_followed = 1, updated_at = excluded.updated_at`)
        .run(userId, id, now, now);
    }
    return readPreferences(tx, userId);
  });
}

/** SQLite 实现满足平台无关契约的编译期断言。 */
export const sqlitePreferencesRepository: PreferencesRepository<AsyncDatabase> = {
  getGamePreferences,
  putGamePreferences,
};
