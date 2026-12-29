// 关注游戏/区服 + 外服可见性。服务端持久化到 user_preferences/game_subscriptions；localStorage 作为离线缓存。
import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import type { CatalogGame, CatalogServer, EventDto } from '@gacha-center/shared';
import { availableServerIds, serverAvailable, type CatalogServerWithOrigin } from '@/lib/game-catalog';
import { api, ApiError } from '@/api/client';
import { canApplyRemotePreferences, syncScopeAfterSaved } from '@/lib/preferences-save';
import {
  mergeSourceToggles,
  sanitizeSourceToggles,
  setSourceToggle as applySourceToggle,
} from '@/lib/source-toggle';

const KEY = 'gc_game_prefs';
const ONBOARD_KEY = 'gc_onboarding_done';
interface Stored { followedServerIds: string[]; syncScope?: 'all' | 'followed'; showForeignServers: boolean; sourceToggles?: Record<string, boolean>; pendingSync?: boolean; baseVersion?: number | null }

export const useGamePrefsStore = defineStore('gamePrefs', () => {
  const followedServerIds = ref<string[]>([]);
  const syncScope = ref<'all' | 'followed'>('all');
  const serverFollowedCount = ref(0);
  const showForeignServers = ref(false);
  /** 区服来源开关（服务端偏好为准；localStorage 只作离线缓存/失败回退）。key = `${gameServerId}:${side}`。 */
  const sourceToggles = ref<Record<string, boolean>>({});
  const loaded = ref(false);
  const onboardingPending = ref(false);
  const syncError = ref<string | null>(null);
  const pendingSync = ref(false);
  const syncing = ref(false);
  const syncConflict = ref(false);
  /** true = 当前关注范围来自本机缓存/默认，服务端偏好尚未成功读取。 */
  const remoteReadFailed = ref(false);
  const remoteVersion = ref<number | null>(null);
  const followedSet = computed(() => new Set(followedServerIds.value));
  const knownServerIds = ref<Set<string>>(new Set());

  function serverOf(id: string, games: CatalogGame[]): CatalogServer | undefined {
    for (const game of games) {
      const server = game.servers.find((item) => item.id === id);
      if (server) return server;
    }
    return undefined;
  }
  function serverVisible(server: CatalogServer): boolean {
    return server.enabled && (showForeignServers.value || server.code === 'cn');
  }
  function isServerVisible(id: string, games: CatalogGame[]): boolean {
    const server = serverOf(id, games);
    return server ? serverVisible(server) && followedSet.value.has(id) : false;
  }
  function isEventVisible(event: EventDto, games: CatalogGame[]): boolean {
    return isServerVisible(event.gameServerId, games);
  }

  /**
   * 首次无偏好：默认关注所有“有源”的国服；外服关闭。
   * 目录失败/为空时**不**初始化（loaded 保持 false），等成功加载后再决定默认值；
   * 已有本机偏好（包括用户主动清空 `[]`）直接采用，不再走引导。
   */
  function readLocal(): Stored | null {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return null;
      const stored = JSON.parse(raw) as Stored;
      return {
        followedServerIds: Array.isArray(stored.followedServerIds) ? stored.followedServerIds : [],
        syncScope: stored.syncScope === 'followed' ? 'followed' : 'all',
        showForeignServers: Boolean(stored.showForeignServers),
        sourceToggles: sanitizeSourceToggles(stored.sourceToggles),
        pendingSync: Boolean(stored.pendingSync),
        baseVersion: stored.baseVersion ?? null,
      };
    } catch { return null; }
  }
  function cacheLocal(): void {
    localStorage.setItem(KEY, JSON.stringify({
      followedServerIds: followedServerIds.value,
      syncScope: syncScope.value,
      showForeignServers: showForeignServers.value,
      sourceToggles: sourceToggles.value,
      ...(pendingSync.value ? { pendingSync: true } : {}),
      baseVersion: remoteVersion.value,
    }));
  }
  // 同一页面的保存串行执行：后一次修改必须等前一次落库后再发，避免乱序覆盖。
  let saveChain: Promise<void> = Promise.resolve();
  let saveSeq = 0;
  let ensureSeq = 0;
  function saveRemote(onboardingDone = true): Promise<void> {
    const seq = ++saveSeq;
    pendingSync.value = true;
    syncing.value = true;
    syncError.value = null;
    syncConflict.value = false;
    cacheLocal();
    saveChain = saveChain.then(async () => {
      // 每次实际发送时读取最新状态与版本：连续修改不会带着旧快照/旧版本乱序覆盖。
      const snapshot = {
        followedServerIds: normalizeFollowed(followedServerIds.value),
        syncScope: syncScope.value,
        showForeignServers: showForeignServers.value,
        // 来源开关以当前 ref 为准（发送时读取最新值，不随旧响应回填），服务端偏好是权威。
        sourceToggles: sanitizeSourceToggles(sourceToggles.value),
        onboardingDone,
        expectedVersion: remoteVersion.value,
      };
      try {
        const saved = await api.putPreferences(snapshot);
        remoteReadFailed.value = false;
        remoteVersion.value = saved.version;
        // 旧响应只能更新服务端版本/确认计数；只有最新响应才能回填界面选择，
        // 否则连点“仅关注→全部”时旧 followed 响应会覆盖新选择，下一笔又按 followed 提交。
        if (seq === saveSeq) {
          syncScope.value = syncScopeAfterSaved(syncScope.value, saved.syncScope, true);
          serverFollowedCount.value = saved.followedServerIds.length;
          syncError.value = null;
          pendingSync.value = false;
          syncing.value = false;
          syncConflict.value = false;
          cacheLocal();
        } else {
          syncScope.value = syncScopeAfterSaved(syncScope.value, saved.syncScope, false);
          serverFollowedCount.value = saved.followedServerIds.length;
        }
      } catch (e) {
        if (seq === saveSeq) {
          const conflict = e instanceof ApiError && e.status === 409 && e.code === 'preferences_conflict';
          syncConflict.value = conflict;
          syncError.value = conflict ? '其他设备已修改偏好，已保留本机修改' : (e as Error).message;
          pendingSync.value = true;
          syncing.value = false;
          cacheLocal();
        }
      }
    });
    return saveChain;
  }
  function retrySync(): void {
    if (pendingSync.value) void saveRemote(true);
  }
  /** 冲突时明确采用服务端版本；本机未同步修改由用户选择放弃。 */
  async function refreshFromServer(): Promise<void> {
    try {
      const remote = await api.preferences();
      followedServerIds.value = normalizeFollowed(remote.followedServerIds);
      syncScope.value = remote.syncScope === 'followed' ? 'followed' : 'all';
      serverFollowedCount.value = remote.followedServerIds.length;
      showForeignServers.value = remote.showForeignServers;
      sourceToggles.value = sanitizeSourceToggles(remote.sourceToggles);
      remoteVersion.value = remote.version;
      pendingSync.value = false;
      syncing.value = false;
      syncConflict.value = false;
      syncError.value = null;
      remoteReadFailed.value = false;
      cacheLocal();
      localStorage.setItem(ONBOARD_KEY, '1');
    } catch (e) {
      remoteReadFailed.value = true;
      syncError.value = (e as Error).message;
    }
  }
  /**
   * 首次加载：优先服务端偏好；服务端没有记录时才迁移本机旧偏好。
   * GET 失败只展示本机缓存，绝不自动 PUT；本机有 pendingSync 时优先恢复本机修改。
   */
  async function ensure(games: CatalogGame[], force = false): Promise<void> {
    if ((loaded.value && !force) || games.length === 0) return;
    knownServerIds.value = new Set(
      games.flatMap((game) => game.servers
        // 保存白名单不能要求 enabled：服务端已保存的停用区服也必须保留；
        // enabled / active source 仅控制可见性和“可新增关注”。
        .filter((server) => !(server as CatalogServerWithOrigin).staticallyAdded)
        .map((server) => server.id)),
    );
    // 保存进行中：先等它落库，再读取服务端；保存失败则保留本机 pending 状态。
    if (syncing.value) { try { await saveChain; } catch { /* 失败状态由 saveRemote 记录 */ } }
    const local = readLocal();
    const pendingAtStart = pendingSync.value;
    const readSeq = ++ensureSeq;
    const saveAtRead = saveSeq;
    let remote: Awaited<ReturnType<typeof api.preferences>> | null = null;
    let readFailed = false;
    try { remote = await api.preferences(); } catch { readFailed = true; }
    if (readSeq !== ensureSeq) return;
    // 读取期间发生过保存：旧 GET 一律丢弃，错误提示和已同步数量也不能回填。
    if (saveSeq !== saveAtRead) return;
    // 强制刷新 + 已有待同步本机修改：只验证服务端是否恢复，绝不回填 A、也绝不额外 PUT。
    if (pendingAtStart) {
      remoteReadFailed.value = readFailed;
      loaded.value = true;
      onboardingPending.value = false;
      if (!readFailed && remote) serverFollowedCount.value = remote.followedServerIds.length;
      syncError.value = '上次修改尚未同步到服务端';
      // 首次加载可自动尝试补齐待同步修改；页内强制刷新只验证服务端是否恢复，绝不额外 PUT。
      if (!readFailed && !force) void saveRemote(true);
      return;
    }
    if (!canApplyRemotePreferences({
      readSaveSeq: saveAtRead, currentSaveSeq: saveSeq,
      readSeq, currentReadSeq: ensureSeq,
      pendingSync: pendingSync.value,
    })) {
      // 读取期间用户已发起保存/更新的旧 GET 直接退出，不能提前标记 loaded。
      return;
    }
    remoteReadFailed.value = readFailed;
    // 服务端偏好已成功读取：清掉上一轮 503 留下的旧错误；待同步修改分支会重新写入保存错误。
    if (!readFailed) syncError.value = null;

    // 上次失败/中断的本地修改优先：不能拿服务端旧值覆盖它。
    if (local?.pendingSync) {
      followedServerIds.value = normalizeFollowed(local.followedServerIds);
      syncScope.value = local.syncScope ?? 'all';
      showForeignServers.value = local.showForeignServers;
      sourceToggles.value = sanitizeSourceToggles(local.sourceToggles);
      loaded.value = true;
      onboardingPending.value = false;
      pendingSync.value = true;
      syncConflict.value = false;
      remoteVersion.value = local.baseVersion ?? null;
      syncError.value = '上次修改尚未同步到服务端';
      cacheLocal();
      localStorage.setItem(ONBOARD_KEY, '1');
      if (!readFailed && !force) void saveRemote(true);
      return;
    }

    // 服务端有保存记录（updatedAt 非空也视为记录）就是权威，保留其空集合。
    if (!readFailed && remote && (remote.onboardingDone || remote.followedServerIds.length > 0 || remote.updatedAt !== null)) {
      followedServerIds.value = normalizeFollowed(remote.followedServerIds);
      syncScope.value = remote.syncScope === 'followed' ? 'followed' : 'all';
      serverFollowedCount.value = remote.followedServerIds.length;
      showForeignServers.value = remote.showForeignServers;
      sourceToggles.value = sanitizeSourceToggles(remote.sourceToggles);
      loaded.value = true;
      onboardingPending.value = false;
      pendingSync.value = false;
      syncConflict.value = false;
      remoteVersion.value = remote.version;
      cacheLocal();
      localStorage.setItem(ONBOARD_KEY, '1');
      return;
    }

    // 只有服务端 200 明确「从未保存」时，才允许迁移本机旧偏好。
    if (!readFailed && remote && remote.updatedAt === null && !remote.onboardingDone && remote.followedServerIds.length === 0 && local) {
      followedServerIds.value = normalizeFollowed(local.followedServerIds);
      syncScope.value = local.syncScope ?? 'all';
      showForeignServers.value = local.showForeignServers;
      // 服务端从未保存：迁移本机偏好，本机来源开关优先。
      sourceToggles.value = mergeSourceToggles(local.sourceToggles, remote.sourceToggles);
      loaded.value = true;
      onboardingPending.value = false;
      pendingSync.value = true;
      syncConflict.value = false;
      remoteVersion.value = null;
      cacheLocal();
      localStorage.setItem(ONBOARD_KEY, '1');
      if (!force) void saveRemote(true);
      return;
    }

    if (local) {
      followedServerIds.value = normalizeFollowed(local.followedServerIds);
      syncScope.value = local.syncScope ?? 'all';
      showForeignServers.value = local.showForeignServers;
      sourceToggles.value = sanitizeSourceToggles(local.sourceToggles);
      loaded.value = true;
      onboardingPending.value = false;
      pendingSync.value = local.pendingSync ?? false;
      syncConflict.value = false;
      remoteVersion.value = local.baseVersion ?? null;
    } else {
      followedServerIds.value = normalizeFollowed(availableServerIds(games));
      sourceToggles.value = {};
      loaded.value = true;
      onboardingPending.value = !localStorage.getItem(ONBOARD_KEY);
    }
    if (readFailed) syncError.value = '服务端暂时不可用，已使用本机缓存';
  }
  function persist(): void {
    pendingSync.value = true;
    cacheLocal();
    // 用户主动改过偏好即视为完成引导，避免下次又被弹窗覆盖。
    localStorage.setItem(ONBOARD_KEY, '1');
    onboardingPending.value = false;
    void saveRemote(true);
  }
  function finishOnboarding(serverIds: string[], showForeign: boolean): void {
    followedServerIds.value = [...new Set(serverIds)];
    showForeignServers.value = showForeign;
    persist();
  }
  function skipOnboarding(): void {
    persist();
  }
  function setShowForeign(value: boolean): void {
    showForeignServers.value = value;
    persist();
  }
  function setSyncScope(value: 'all' | 'followed'): void {
    syncScope.value = value;
    persist();
  }
  function setFollowed(ids: string[]): void {
    followedServerIds.value = normalizeFollowed(ids);
    persist();
  }
  /** 切换区服来源开关：更新本地后走与控制范围相同的保存链（含串行/版本冲突处理）。 */
  function setSourceToggle(sourceKey: string, enabled: boolean): void {
    sourceToggles.value = applySourceToggle(sourceToggles.value, sourceKey, enabled);
    persist();
  }
  /** 与设置页按钮状态一致：只操作启用且已有排期源的区服。 */
  function followableServers(game: CatalogGame): CatalogServer[] {
    return game.servers.filter((server) => serverVisible(server) && serverAvailable(server));
  }
  function normalizeFollowed(ids: string[]): string[] {
    return [...new Set(ids)].filter((id) => knownServerIds.value.has(id));
  }
  function wasFollowed(game: CatalogGame): CatalogServer[] {
    return followableServers(game).filter((server) => followedSet.value.has(server.id));
  }
  function isGameFollowed(game: CatalogGame): boolean {
    const visible = followableServers(game);
    return visible.length > 0 && visible.every((server) => followedSet.value.has(server.id));
  }
  function toggleGame(game: CatalogGame): void {
    const visible = followableServers(game);
    if (visible.length === 0) return;
    const all = visible.every((server) => followedSet.value.has(server.id));
    const next = new Set(followedServerIds.value);
    for (const server of visible) {
      if (all) next.delete(server.id); else next.add(server.id);
    }
    followedServerIds.value = [...next];
    persist();
  }
  function toggleServer(server: CatalogServer): void {
    if (!serverVisible(server) || !serverAvailable(server)) return;
    const i = followedServerIds.value.indexOf(server.id);
    if (i >= 0) followedServerIds.value.splice(i, 1); else followedServerIds.value.push(server.id);
    followedServerIds.value = [...followedServerIds.value];
    persist();
  }

  /** 日历筛选用：只保留关注且当前可见的游戏/区服。 */
  function filterGames(games: CatalogGame[]): CatalogGame[] {
    return games
      .map((game) => ({ ...game, servers: game.servers.filter((server) => isServerVisible(server.id, games) && serverAvailable(server)) }))
      .filter((game) => game.servers.length > 0);
  }
  function filterEvents(items: EventDto[], games: CatalogGame[]): EventDto[] {
    return items.filter((item) => isEventVisible(item, games));
  }

  return {
    followedServerIds, syncScope, serverFollowedCount, showForeignServers, sourceToggles, loaded, onboardingPending, syncError, pendingSync, syncing, syncConflict, remoteReadFailed,
    ensure, retrySync, refreshFromServer, setSyncScope, setShowForeign, setFollowed, setSourceToggle, finishOnboarding, skipOnboarding, isServerVisible, isEventVisible,
    isGameFollowed, wasFollowed, toggleGame, toggleServer, filterGames, filterEvents,
  };
});
