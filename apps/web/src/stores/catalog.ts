// 游戏/区服/来源目录（Web 的筛选、标签、配色来源）。
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api } from '@/api/client';
import type { CatalogGame, CatalogServer, PluginEntryDto } from '@gacha-center/shared';
import { resolveGameIdentityByServer } from '@/lib/game-identity';
import { mergeCatalog } from '@/lib/game-catalog';
import { pluginThemeIconsByGame } from '@/lib/plugin-theme-icons';

export const useCatalogStore = defineStore('catalog', () => {
  const games = ref<CatalogGame[]>([]);
  /** 插件主题声明的默认图标/品牌色（P9：插件包接管后优先于此）。 */
  const pluginThemeByGame = ref<Record<string, { iconUrl: string | null; brandColor: string | null }>>({});
  const loading = ref(false);
  const error = ref<string | null>(null);
  const loaded = ref(false);

  const servers = computed<CatalogServer[]>(() => games.value.flatMap((g) => g.servers));
  const serverById = computed(() => new Map(servers.value.map((s) => [s.id, s])));
  const gameByServerId = computed(() => {
    const map = new Map<string, CatalogGame>();
    for (const g of games.value) for (const s of g.servers) map.set(s.id, g);
    return map;
  });

  function labelOfServer(id: string): string {
    const server = serverById.value.get(id);
    const game = gameByServerId.value.get(id);
    if (!server) return id;
    return `${game?.name ?? server.gameId} · ${server.label}`;
  }
  function gameOfServer(id: string): CatalogGame | undefined {
    return gameByServerId.value.get(id);
  }
  function identityOfServer(id: string) {
    return resolveGameIdentityByServer(games.value, id);
  }
  function colorOfServer(id: string): string {
    return identityOfServer(id).color;
  }
  /** 插件声明图标（P9）；未加载或未声明返回 null，由 GameIcon 继续回退。 */
  function pluginIconFor(gameId: string): string | null {
    return pluginThemeByGame.value[gameId]?.iconUrl ?? null;
  }
  function pluginColorFor(gameId: string): string | null {
    return pluginThemeByGame.value[gameId]?.brandColor ?? null;
  }
  function applyPluginThemes(entries: readonly PluginEntryDto[]): void {
    pluginThemeByGame.value = pluginThemeIconsByGame(entries);
  }

  async function load(force = false): Promise<void> {
    if (loaded.value && !force) return;
    loading.value = true;
    error.value = null;
    try {
      const [res, pluginRes] = await Promise.all([
        api.games(),
        api.plugins().catch(() => null),
      ]);
      games.value = mergeCatalog(res.items);
      if (pluginRes) applyPluginThemes(pluginRes.plugins);
      loaded.value = true;
    } catch (e) {
      error.value = (e as Error).message;
    } finally {
      loading.value = false;
    }
  }

  return { games, servers, serverById, gameByServerId, gameOfServer, identityOfServer, loading, error, loaded, labelOfServer, colorOfServer, pluginIconFor, pluginColorFor, load };
});
