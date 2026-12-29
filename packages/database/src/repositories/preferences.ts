// 游戏关注偏好仓库（M3.4 后续）：user_preferences 的展示偏好 + game_subscriptions 的关注关系。
//
// 约定：user_id 单用户固定 'me'；关注写入只改 is_followed，不删除行（保留自定义名称/排序/提醒等级）。
// 所有 SQL 在本包（AGENTS §4），路由只拿结构类型。
import type { Connection } from 'mysql2/promise';
import { withTransaction, type DbClient } from '../connection.ts';

const DEFAULT_USER_ID = 'me';

export interface GamePreferencesRow {
  followedServerIds: string[];
  syncScope: 'all' | 'followed';
  showForeignServers: boolean;
  onboardingDone: boolean;
  /** 区服来源开关：key = `${gameServerId}:${side}`，false 表示停用；空对象 = 全部启用。 */
  sourceToggles: Record<string, boolean>;
  /** epoch ms；从未保存 = null */
  updatedAt: number | null;
  /** 服务端整数版本；从未保存 = null */
  version: number | null;
}

interface PrefDbRow {
  sync_scope: string;
  show_foreign_servers: number;
  onboarding_done: number;
  pref_version: number;
  source_toggles: unknown;
  updated_at: Date | string;
}
interface SubDbRow { game_server_id: string }

function toEpochMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(String(value));
}

/**
 * 归一化来源开关：mysql2 的 JSON 列可能直接返回对象，也可能返回字符串（或 NULL）。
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

export class PreferencesConflictError extends Error {
  readonly currentVersion: number | null;
  constructor(currentVersion: number | null) {
    super('preferences_conflict');
    this.name = 'PreferencesConflictError';
    this.currentVersion = currentVersion;
  }
}

export class UnknownGameServerError extends Error {
  readonly serverIds: string[];
  constructor(serverIds: string[]) {
    super(`unknown game server: ${serverIds.join(',')}`);
    this.name = 'UnknownGameServerError';
    this.serverIds = serverIds;
  }
}

export interface GamePreferencesInput {
  followedServerIds: string[];
  syncScope?: 'all' | 'followed';
  showForeignServers: boolean;
  onboardingDone: boolean;
  /** 区服来源开关；省略 = 保留服务端已有值（新记录默认 {}）。 */
  sourceToggles?: Record<string, boolean>;
  /** GET 返回的 version；undefined = 不做并发校验（兼容内部调用），null = 期望无记录 */
  expectedVersion?: number | null;
  userId?: string;
}

function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids)];
}

/** 校验关注 ID 都存在；不存在时抛 UnknownGameServerError，不写任何数据。 */
async function assertKnownServers(conn: DbClient, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(',');
  const [rows] = await conn.query(
    `SELECT id FROM game_servers WHERE id IN (${placeholders})`,
    ids,
  );
  const known = new Set((rows as Array<{ id: string }>).map((r) => r.id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length > 0) throw new UnknownGameServerError(missing);
}

async function readPreferences(conn: DbClient | Connection, userId: string): Promise<GamePreferencesRow> {
  const [prefRows] = await conn.query(
    'SELECT sync_scope, show_foreign_servers, onboarding_done, pref_version, source_toggles, updated_at FROM user_preferences WHERE user_id = ? LIMIT 1',
    [userId],
  );
  const [subRows] = await conn.query(
    'SELECT game_server_id FROM game_subscriptions WHERE user_id = ? AND is_followed = 1 ORDER BY sort_order, game_server_id',
    [userId],
  );
  const pref = (prefRows as PrefDbRow[])[0];
  return {
    followedServerIds: (subRows as SubDbRow[]).map((r) => r.game_server_id),
    syncScope: pref?.sync_scope === 'followed' ? 'followed' : 'all',
    showForeignServers: pref ? Number(pref.show_foreign_servers) === 1 : false,
    onboardingDone: pref ? Number(pref.onboarding_done) === 1 : false,
    sourceToggles: pref ? parseSourceToggles(pref.source_toggles) : {},
    updatedAt: pref ? toEpochMs(pref.updated_at) : null,
    version: pref ? Number(pref.pref_version) : null,
  };
}

/** GET 的偏好字段与关注列表必须在同一事务快照中读取，避免两次查询看到不同版本。 */
export async function getGamePreferences(
  conn: DbClient,
  options: { userId?: string } = {},
): Promise<GamePreferencesRow> {
  const userId = options.userId ?? DEFAULT_USER_ID;
  return withTransaction(conn, (tx) => readPreferences(tx, userId));
}

/**
 * 单事务保存：偏好行 upsert + 关注集合覆盖（未选中的置 0，不删除）。
 * 版本在锁内递增；返回的 row 也在同一事务里读取，避免提交后被别的写入抢先。
 */
export async function putGamePreferences(
  conn: DbClient,
  input: GamePreferencesInput,
): Promise<GamePreferencesRow> {
  const userId = input.userId ?? DEFAULT_USER_ID;
  const ids = uniqueIds(input.followedServerIds);
  await assertKnownServers(conn, ids);
  return withTransaction(conn, async (tx: Connection) => {
    // 旧客户端省略 syncScope 时由 SQL 原子保留已有值；新记录才默认 all。
    // 不做写锁前读取，避免并发保存时读到旧值或触发 ER_CHECKREAD。
    const suppliedScope = input.syncScope ?? null;
    // 省略 sourceToggles → null（COALESCE 保留已有值）；提供 → JSON 字符串。
    const suppliedToggles = input.sourceToggles === undefined ? null : JSON.stringify(input.sourceToggles);
    let currentVersion: number | null = null;
    if (input.expectedVersion !== undefined) {
      // 直接走 INSERT ... ON DUPLICATE KEY UPDATE 取得排他锁；不要先拿共享锁再升级 FOR UPDATE
      // （已有记录时两台设备同时保存会在锁升级阶段死锁）。
      const [insertResult] = await tx.query(
        `INSERT INTO user_preferences
           (user_id, sync_scope, show_foreign_servers, onboarding_done, pref_version, source_toggles, updated_at)
         VALUES (?, 'all', 0, 0, 0, '{}', UTC_TIMESTAMP(3))
         ON DUPLICATE KEY UPDATE user_id = VALUES(user_id)`,
        [userId],
      );
      // ON DUPLICATE KEY UPDATE 在“命中已有行”时 affectedRows 可能为 1；以 insertId 判断是否真正插入。
      const inserted = Number((insertResult as { insertId?: number }).insertId ?? 0) > 0;
      const [currentRows] = await tx.query(
        'SELECT pref_version FROM user_preferences WHERE user_id = ? LIMIT 1 FOR UPDATE',
        [userId],
      );
      const row = (currentRows as Array<{ pref_version: number }>)[0];
      currentVersion = row ? Number(row.pref_version) : null;
      const expected = input.expectedVersion;
      if (expected === null ? !inserted : currentVersion !== expected) {
        throw new PreferencesConflictError(currentVersion);
      }
      await tx.query(
        `UPDATE user_preferences
            SET sync_scope = IF(? IS NULL, sync_scope, ?),
                show_foreign_servers = ?, onboarding_done = ?,
                source_toggles = COALESCE(?, source_toggles),
                pref_version = pref_version + 1, updated_at = UTC_TIMESTAMP(3)
          WHERE user_id = ?`,
        [suppliedScope, suppliedScope, input.showForeignServers ? 1 : 0, input.onboardingDone ? 1 : 0, suppliedToggles, userId],
      );
    } else {
      // 内部/兼容调用：不校验版本，但仍保证每次写入递增版本。
      await tx.query(
        `INSERT INTO user_preferences
           (user_id, sync_scope, show_foreign_servers, onboarding_done, pref_version, source_toggles, updated_at)
         VALUES (?, COALESCE(?, 'all'), ?, ?, 1, COALESCE(?, '{}'), UTC_TIMESTAMP(3))
         ON DUPLICATE KEY UPDATE
           sync_scope = IF(? IS NULL, sync_scope, VALUES(sync_scope)),
           show_foreign_servers = VALUES(show_foreign_servers),
           onboarding_done = VALUES(onboarding_done),
           source_toggles = COALESCE(?, source_toggles),
           pref_version = pref_version + 1,
           updated_at = UTC_TIMESTAMP(3)`,
        [userId, suppliedScope, input.showForeignServers ? 1 : 0, input.onboardingDone ? 1 : 0, suppliedToggles, suppliedScope, suppliedToggles],
      );
    }

    await tx.query(
      'UPDATE game_subscriptions SET is_followed = 0, updated_at = UTC_TIMESTAMP(3) WHERE user_id = ?',
      [userId],
    );
    for (const id of ids) {
      await tx.query(
        `INSERT INTO game_subscriptions
           (user_id, game_server_id, is_followed, created_at, updated_at)
         VALUES (?, ?, 1, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))
         ON DUPLICATE KEY UPDATE is_followed = 1, updated_at = UTC_TIMESTAMP(3)`,
        [userId, id],
      );
    }
    return readPreferences(tx, userId);
  });
}
