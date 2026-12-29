// 平台无关的数据库仓库契约（ADR-019：SQLite 与 MariaDB 各自实现同一套行为契约）。
//
// 本文件只描述「仓库行为」的方法签名与返回结构，不绑定任何驱动。数据库句柄类型用泛型 `DB`
// 表示：MariaDB 实现传 `DbClient`，SQLite 实现传 `AsyncDatabase`。
//
// 返回结构直接复用现有 MariaDB 仓库导出的行类型（`import type`，运行时零依赖），
// 从而保证两种后端「同名函数 → 同返回结构」。
//
// 文件末尾用**类型级断言**证明现有 MariaDB 函数可直接适配到同一契约 —— 不修改 MariaDB 文件，
// 也不产生任何运行时代码。
import type { GamePreferencesInput, GamePreferencesRow } from '../repositories/preferences.ts';
import type {
  DeleteProgressInput,
  GetProgressInput,
  ProgressRow,
  UpsertProgressInput,
} from '../repositories/progress.ts';
import type { EventListRow, ListEventsOptions } from '../repositories/events.ts';

export type { GamePreferencesInput, GamePreferencesRow } from '../repositories/preferences.ts';
export type {
  DeleteProgressInput,
  GetProgressInput,
  ProgressRow,
  UpsertProgressInput,
} from '../repositories/progress.ts';
export type { EventListRow, ListEventsOptions } from '../repositories/events.ts';

/** 游戏关注偏好 + 展示偏好仓库契约。 */
export interface PreferencesRepository<DB = unknown> {
  getGamePreferences(db: DB, options?: { userId?: string }): Promise<GamePreferencesRow>;
  putGamePreferences(db: DB, input: GamePreferencesInput): Promise<GamePreferencesRow>;
}

/** 个人进度仓库契约（五态：not_started|in_progress|completed|reward_claimed|ignored）。 */
export interface ProgressRepository<DB = unknown> {
  getProgress(db: DB, input: GetProgressInput): Promise<ProgressRow | null>;
  upsertProgress(db: DB, input: UpsertProgressInput): Promise<ProgressRow>;
  deleteProgress(db: DB, input: DeleteProgressInput): Promise<boolean>;
}

/** 事件只读查询仓库契约。 */
export interface EventsRepository<DB = unknown> {
  listEvents(db: DB, options: ListEventsOptions): Promise<EventListRow[]>;
  countEvents(db: DB, options: ListEventsOptions): Promise<number>;
}

// ───────────────────────────── 类型级契约断言（编译期） ─────────────────────────────

type AssertTrue<T extends true> = T;
type Extends<A, B> = A extends B ? true : false;

type MariaPreferencesModule = typeof import('../repositories/preferences.ts');
type MariaProgressModule = typeof import('../repositories/progress.ts');
type MariaEventsModule = typeof import('../repositories/events.ts');

type MariaPreferencesDb = Parameters<MariaPreferencesModule['getGamePreferences']>[0];
type MariaProgressDb = Parameters<MariaProgressModule['getProgress']>[0];
type MariaEventsDb = Parameters<MariaEventsModule['listEvents']>[0];

/**
 * 这三个导出本身即断言：若 MariaDB 仓库的函数签名/返回结构与契约不符，`Extends<...>` 会是
 * `false`，`AssertTrue<false>` 触发 tsc 报错。它们在运行时是纯类型，不产生任何代码。
 */
export type MariaDbPreferencesImplementsContract = AssertTrue<
  Extends<MariaPreferencesModule, PreferencesRepository<MariaPreferencesDb>>
>;
export type MariaDbProgressImplementsContract = AssertTrue<
  Extends<MariaProgressModule, ProgressRepository<MariaProgressDb>>
>;
export type MariaDbEventsImplementsContract = AssertTrue<
  Extends<MariaEventsModule, EventsRepository<MariaEventsDb>>
>;
