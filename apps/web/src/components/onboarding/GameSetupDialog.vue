<script setup lang="ts">
// 首次启动引导：外服开关 → 选择关注的游戏 → 外观；可跳过。
import { computed, ref } from 'vue';
import type { CatalogGame } from '@gacha-center/shared';
import Button from '@/components/ui/Button.vue';
import GameIcon from '@/components/game/GameIcon.vue';
import { serverAvailable } from '@/lib/game-catalog';
import { useGamePrefsStore } from '@/stores/game-prefs';
import { usePrefsStore } from '@/stores/prefs';

const props = defineProps<{ games: CatalogGame[] }>();
const gamePrefs = useGamePrefsStore();
const prefs = usePrefsStore();

const showForeign = ref(gamePrefs.showForeignServers);
const selected = ref<string[]>([]);
const availableGames = computed(() => props.games.filter((g) => g.servers.some(serverAvailable)));

function visibleServers(game: CatalogGame) {
  return game.servers.filter((server) => server.enabled && serverAvailable(server) && (showForeign.value || server.code === 'cn'));
}
function selectedGames(): CatalogGame[] {
  return availableGames.value.filter((game) => visibleServers(game).some((server) => selected.value.includes(server.id)));
}
function init(): void {
  if (selected.value.length) return;
  selected.value = availableGames.value.flatMap((game) => visibleServers(game).map((server) => server.id));
}
init();

function toggleServer(serverId: string): void {
  const i = selected.value.indexOf(serverId);
  if (i >= 0) selected.value.splice(i, 1); else selected.value.push(serverId);
}
function finish(): void {
  gamePrefs.finishOnboarding(selected.value, showForeign.value);
}
function skip(): void {
  gamePrefs.skipOnboarding();
}
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-[60] flex items-end justify-center bg-black/45 p-3 backdrop-blur-[2px] sm:items-center">
      <section role="dialog" aria-modal="true" aria-labelledby="setup-title" class="max-h-[92dvh] w-full max-w-xl overflow-y-auto rounded-2xl border border-border bg-card p-4 shadow-soft sm:p-5">
        <h2 id="setup-title" class="text-base font-semibold">先设置你的游戏</h2>
        <p class="mt-1 text-xs text-muted-foreground">只把这些游戏放进总览和日历；以后可在设置里修改。</p>

        <div class="mt-4 flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
          <div>
            <p class="text-xs font-medium">显示外服</p>
            <p class="text-2xs text-muted-foreground">关闭时只显示国服；没有排期源的外服仍会标「待接入」。</p>
          </div>
          <Button variant="outline" size="sm" :aria-pressed="showForeign" @click="showForeign = !showForeign">
            {{ showForeign ? '已开启' : '关闭' }}
          </Button>
        </div>

        <fieldset class="mt-4">
          <legend class="text-xs font-medium text-muted-foreground">关注的游戏</legend>
          <div class="mt-2 max-h-64 space-y-1.5 overflow-y-auto pr-1">
            <label v-for="game in availableGames" :key="game.id" class="flex cursor-pointer items-center gap-2 rounded-md border border-border/60 px-2 py-1.5">
              <input
                type="checkbox"
                class="size-4 accent-primary"
                :checked="visibleServers(game).some((server) => selected.includes(server.id))"
                @change="visibleServers(game).forEach((server) => {
                  const has = selected.includes(server.id);
                  const should = ($event.target as HTMLInputElement).checked;
                  if (has !== should) toggleServer(server.id);
                })"
              >
              <GameIcon :game-id="game.id" :name="game.name" :icon-url="game.iconUrl" :color="game.color" size="xs" />
              <span class="text-xs font-medium">{{ game.name }}</span>
              <span v-for="server in visibleServers(game)" :key="server.id" class="rounded border border-border/60 px-1 text-2xs text-muted-foreground">{{ server.label }}</span>
            </label>
          </div>
        </fieldset>

        <fieldset class="mt-4">
          <legend class="text-xs font-medium text-muted-foreground">外观</legend>
          <div class="mt-2 flex flex-wrap gap-1.5">
            <Button v-for="t in [{ value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }, { value: 'system', label: '跟随系统' }]" :key="t.value" :variant="prefs.theme === t.value ? 'default' : 'outline'" size="sm" @click="prefs.setTheme(t.value as 'light' | 'dark' | 'system')">
              {{ t.label }}
            </Button>
          </div>
        </fieldset>

        <div class="mt-4 flex flex-wrap items-center justify-between gap-2">
          <Button variant="ghost" size="sm" @click="skip">稍后设置</Button>
          <Button size="sm" :disabled="selected.length === 0" @click="finish">
            开始使用（{{ selectedGames().length }} 款）
          </Button>
        </div>
      </section>
    </div>
  </Teleport>
</template>
