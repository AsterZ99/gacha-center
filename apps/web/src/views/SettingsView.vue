<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { CheckCircle2, Copy, KeyRound, Monitor, Moon, RefreshCw, Sun, XCircle } from 'lucide-vue-next';
import Button from '@/components/ui/Button.vue';
import Card from '@/components/ui/Card.vue';
import CardHeader from '@/components/ui/CardHeader.vue';
import CardTitle from '@/components/ui/CardTitle.vue';
import CardDescription from '@/components/ui/CardDescription.vue';
import CardContent from '@/components/ui/CardContent.vue';
import Input from '@/components/ui/Input.vue';
import Label from '@/components/ui/Label.vue';
import Badge from '@/components/ui/Badge.vue';
import Separator from '@/components/ui/Separator.vue';
import GameIcon from '@/components/game/GameIcon.vue';
import PluginSettings from '@/components/settings/PluginSettings.vue';
import ErrorState from '@/components/state/ErrorState.vue';
import { api, getToken, ApiError } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { usePrefsStore } from '@/stores/prefs';
import { useCatalogStore } from '@/stores/catalog';
import { useGamePrefsStore } from '@/stores/game-prefs';
import { serverAvailable } from '@/lib/game-catalog';
import { relativeTime } from '@/lib/utils';
import type { HealthDetailed } from '@gacha-center/shared';

const auth = useAuthStore();
const prefs = usePrefsStore();
const catalog = useCatalogStore();
const gamePrefs = useGamePrefsStore();
const tokenInput = ref('');
const copyStatus = ref<'idle' | 'copied' | 'manual'>('idle');
const manualCopyInput = ref<HTMLInputElement | null>(null);
const saving = ref(false);
const testing = ref(false);
const testResult = ref<'ok' | 'error' | null>(null);
const testMessage = ref('');
const health = ref<HealthDetailed | null>(null);
const healthError = ref<string | null>(null);
const capabilities = ref<{ version: string; features: Record<string, boolean> } | null>(null);
const availableGames = computed(() => catalog.games.filter((game) => game.servers.some(serverAvailable)));
const pendingGames = computed(() => catalog.games.filter((game) => !game.servers.some(serverAvailable)));

function visibleServers(game: (typeof catalog.games)[number]) {
  return game.servers.filter((server) => server.enabled && (gamePrefs.showForeignServers || server.code === 'cn') && serverAvailable(server));
}
function followState(game: (typeof catalog.games)[number]): 'all' | 'partial' | 'none' {
  const visible = visibleServers(game);
  const followed = visible.filter((server) => gamePrefs.followedServerIds.includes(server.id)).length;
  if (visible.length > 0 && followed === visible.length) return 'all';
  return followed > 0 ? 'partial' : 'none';
}
function followLabel(game: (typeof catalog.games)[number]): string {
  const state = followState(game);
  return state === 'all' ? '取消关注' : state === 'partial' ? '关注全部' : '关注';
}
function gameLess(a: (typeof catalog.games)[number], b: (typeof catalog.games)[number]): number {
  return a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'zh-CN');
}
const followableGames = computed(() => availableGames.value.filter((game) => visibleServers(game).length > 0));
const hiddenForeignGames = computed(() => availableGames.value.filter((game) => visibleServers(game).length === 0));
const followedGames = computed(() => followableGames.value
  .filter((game) => followState(game) !== 'none')
  // 完整关注优先于部分关注，同组内保持目录排序
  .sort((a, b) => {
    const rank = { all: 0, partial: 1, none: 2 } as const;
    return rank[followState(a)] - rank[followState(b)] || gameLess(a, b);
  }));
const unfollowedGames = computed(() => followableGames.value
  .filter((game) => followState(game) === 'none')
  .sort(gameLess));

const THEMES = [
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
  { value: 'system', label: '跟随系统', icon: Monitor },
] as const;

async function saveToken(): Promise<void> {
  if (!tokenInput.value.trim()) return;
  saving.value = true;
  auth.set(tokenInput.value);
  const ok = await auth.verify();
  testResult.value = ok ? 'ok' : 'error';
  testMessage.value = auth.message ?? (ok ? 'token 可用（read scope）' : '校验失败');
  tokenInput.value = '';
  saving.value = false;
  if (ok) await loadHealth();
}
async function test(): Promise<void> {
  testing.value = true;
  const ok = await auth.verify();
  testResult.value = ok ? 'ok' : 'error';
  testMessage.value = auth.message ?? (ok ? 'token 可用（read scope）' : '校验失败');
  testing.value = false;
}
async function loadHealth(): Promise<void> {
  healthError.value = null;
  try {
    health.value = await api.healthDetailed();
  } catch (e) {
    healthError.value = e instanceof ApiError ? `${e.code}：${e.message}` : (e as Error).message;
  }
  try {
    capabilities.value = await api.capabilities();
  } catch { /* 公开端点失败不阻塞 */ }
}
function copyViaSelection(token: string): boolean {
  const field = document.createElement('textarea');
  const previousFocus = document.activeElement;
  field.value = token;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;font-size:16px';
  document.body.append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
  }
}

async function copyToken(): Promise<void> {
  const token = auth.token;
  if (!token) return;
  copyStatus.value = 'idle';
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(token);
      if (auth.token === token) copyStatus.value = 'copied';
      return;
    }
  } catch {
    // 浏览器可能拒绝剪贴板权限，继续尝试复制选区。
  }
  if (auth.token !== token) return;
  if (copyViaSelection(token)) {
    copyStatus.value = 'copied';
    return;
  }
  copyStatus.value = 'manual';
  await nextTick();
  manualCopyInput.value?.focus();
  manualCopyInput.value?.select();
}

function clearToken(): void {
  auth.clear();
  testResult.value = null;
  copyStatus.value = 'idle';
}

onMounted(async () => {
  await loadHealth();
  await catalog.load();
  void gamePrefs.ensure(catalog.games);
  if (auth.hasToken && auth.status === 'unknown') await auth.verify();
});
</script>

<template>
  <div class="space-y-4">
    <Card>
      <CardHeader>
        <CardTitle>API 访问</CardTitle>
        <CardDescription>token 由服务端 <code class="rounded bg-muted px-1">node scripts/token.ts create --name web --scopes read,write,reminders,review</code> 生成，明文只显示一次。</CardDescription>
      </CardHeader>
      <CardContent class="space-y-3">
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <Badge :variant="auth.status === 'ok' ? 'success' : auth.status === 'invalid' ? 'destructive' : 'muted'">
            {{ auth.status === 'ok' ? '已连接（read）' : auth.status === 'invalid' ? 'token 无效' : auth.status === 'offline' ? '服务不可达' : '未校验' }}
          </Badge>
          <span v-if="auth.hasToken" class="text-muted-foreground">已保存 token（{{ getToken()?.slice(0, 6) }}…）</span>
        </div>
        <div v-if="!auth.hasToken" class="grid gap-2 sm:grid-cols-[1fr_auto]">
          <Input v-model="tokenInput" type="password" placeholder="粘贴 Bearer token" @keydown.enter="saveToken" />
          <Button :disabled="saving || !tokenInput.trim()" @click="saveToken">
            <KeyRound class="size-4" /> 保存并校验
          </Button>
        </div>
        <div v-else class="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" :disabled="testing" @click="test">
            <RefreshCw class="size-3.5" :class="testing ? 'animate-spin' : ''" /> 重新校验
          </Button>
          <Button variant="outline" size="sm" @click="copyToken"><Copy class="size-3.5" /> 复制 token</Button>
          <Button variant="destructive" size="sm" @click="clearToken">清除 token</Button>
        </div>
        <p v-if="copyStatus === 'copied'" role="status" class="text-xs text-success-foreground">已复制 token</p>
        <div v-if="copyStatus === 'manual' && auth.hasToken" class="space-y-2">
          <Label for="manual-token-copy">自动复制失败，请手动复制已选中的 token。</Label>
          <div class="flex flex-wrap gap-2">
            <input id="manual-token-copy" ref="manualCopyInput" :value="auth.token" readonly autocomplete="off" class="min-w-0 flex-1 rounded-md border border-input bg-background px-3 py-2 text-sm" />
            <Button variant="outline" size="sm" @click="copyStatus = 'idle'">隐藏 token</Button>
          </div>
        </div>
        <p v-if="testResult" :class="['flex items-center gap-1.5 text-xs', testResult === 'ok' ? 'text-success-foreground' : 'text-destructive']">
          <component :is="testResult === 'ok' ? CheckCircle2 : XCircle" class="size-3.5" /> {{ testMessage }}
        </p>
      </CardContent>
    </Card>

    <Card>
      <CardHeader><CardTitle>外观</CardTitle><CardDescription>深色模式会跟随系统或手动固定；偏好保存在本机。</CardDescription></CardHeader>
      <CardContent>
        <div class="flex flex-wrap gap-2">
          <Button
            v-for="t in THEMES" :key="t.value"
            :variant="prefs.theme === t.value ? 'default' : 'outline'"
            size="sm" @click="prefs.setTheme(t.value)"
          >
            <component :is="t.icon" class="size-4" /> {{ t.label }}
          </Button>
        </div>
      </CardContent>
    </Card>

    <PluginSettings />

    <Card>
      <CardHeader>
        <CardTitle>关注与采集范围</CardTitle>
        <CardDescription>关注决定日历显示；采集范围决定服务端每轮同步哪些区服。偏好保存到服务端，本机作为离线缓存。</CardDescription>
      </CardHeader>
      <CardContent class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="text-xs text-muted-foreground">已关注 {{ gamePrefs.followedServerIds.length }} 个区服
            <span v-if="gamePrefs.syncing" class="text-warning-foreground">· 同步中</span>
            <span v-else-if="gamePrefs.syncConflict" class="text-destructive">
              · 其他设备已修改，已保留本机修改
              <button type="button" class="underline" @click="gamePrefs.refreshFromServer">使用服务端版本</button>
            </span>
            <span v-else-if="gamePrefs.syncError" class="text-destructive">
              · {{ gamePrefs.pendingSync ? '同步失败，已保留本机修改' : '服务端暂不可用' }}
              <button v-if="gamePrefs.pendingSync" type="button" class="underline" @click="gamePrefs.retrySync">重试</button>
            </span>
            <span v-else-if="gamePrefs.pendingSync" class="text-warning-foreground">· 待同步
              <button type="button" class="underline" @click="gamePrefs.retrySync">重试</button>
            </span>
          </p>
          <Button variant="outline" size="sm" @click="gamePrefs.setShowForeign(!gamePrefs.showForeignServers)">
            {{ gamePrefs.showForeignServers ? '隐藏外服' : '显示外服' }}
          </Button>
        </div>
        <div class="rounded-md border border-border/70 bg-muted/20 px-2.5 py-2">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-xs font-medium">采集范围</span>
            <Button variant="outline" size="sm" :class="gamePrefs.syncScope === 'all' ? 'border-primary/50 bg-accent/50' : ''" @click="gamePrefs.setSyncScope('all')">全部</Button>
            <Button variant="outline" size="sm" :class="gamePrefs.syncScope === 'followed' ? 'border-primary/50 bg-accent/50' : ''" @click="gamePrefs.setSyncScope('followed')">仅关注</Button>
          </div>
          <p class="mt-1 text-2xs text-muted-foreground">
            服务端已同步关注 <strong>{{ gamePrefs.serverFollowedCount }}</strong> 个区服
            <span v-if="gamePrefs.pendingSync">（本机还有未同步修改）</span>。
            全部=沿用部署配置；仅关注=每轮只采集服务端关注的区服。
          </p>
          <p v-if="gamePrefs.syncScope === 'followed' && gamePrefs.serverFollowedCount === 0" class="mt-1 text-2xs text-warning-foreground">
            暂无关注区服，本轮跳过；不会悄悄回退到全量。
          </p>
        </div>
        <p class="text-2xs text-muted-foreground">点「关注」会加入该游戏所有已接入区服；也可以单独点区服标签切换。</p>
        <div v-if="followedGames.length" class="space-y-1.5">
          <div class="flex items-center justify-between">
            <span class="text-2xs font-medium text-foreground">已关注游戏</span>
            <Badge variant="success">{{ followedGames.length }}</Badge>
          </div>
          <div v-for="game in followedGames" :key="game.id" class="flex flex-wrap items-center gap-1.5 rounded-md border border-border/70 px-2 py-1.5">
            <GameIcon :game-id="game.id" :name="game.name" :icon-url="game.iconUrl" :color="game.color" size="sm" />
            <span class="text-xs font-medium">{{ game.name }}</span>
            <Badge :variant="followState(game) === 'all' ? 'success' : 'warning'">
              {{ followState(game) === 'all' ? '已关注' : '部分关注' }}
            </Badge>
            <Button :variant="followState(game) === 'all' ? 'outline' : 'default'" size="sm" class="h-7 px-2 text-2xs" @click="gamePrefs.toggleGame(game)">
              {{ followLabel(game) }}
            </Button>
            <span v-for="server in visibleServers(game)" :key="server.id" class="inline-flex items-center gap-1 text-2xs text-muted-foreground">
              <button
                type="button"
                class="rounded border px-1.5 py-0.5"
                :class="gamePrefs.followedServerIds.includes(server.id) ? 'border-primary/40 bg-accent/50 text-accent-foreground' : 'border-border'"
                :aria-pressed="gamePrefs.followedServerIds.includes(server.id)"
                :title="`${gamePrefs.followedServerIds.includes(server.id) ? '取消关注' : '关注'}${server.label}`"
                @click="gamePrefs.toggleServer(server)"
              >{{ server.label }}</button>
            </span>
          </div>
        </div>
        <div v-if="unfollowedGames.length" class="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-2xs font-medium text-muted-foreground">未关注游戏 · 聚合</span>
            <Badge variant="outline">{{ unfollowedGames.length }}</Badge>
          </div>
          <p class="mt-0.5 text-2xs text-muted-foreground">点游戏标签即可关注全部已接入区服，不展开成列表。</p>
          <div class="mt-1.5 flex flex-wrap gap-1.5">
            <button
              v-for="game in unfollowedGames" :key="game.id"
              type="button"
              class="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background px-1.5 py-1 text-2xs text-muted-foreground hover:border-primary/40 hover:bg-accent/40 hover:text-accent-foreground"
              :title="`关注${game.name}`"
              @click="gamePrefs.toggleGame(game)"
            >
              <GameIcon :game-id="game.id" :name="game.name" :icon-url="game.iconUrl" :color="game.color" size="xs" />
              {{ game.name }}
              <span class="text-primary">＋</span>
            </button>
          </div>
        </div>
        <p v-if="hiddenForeignGames.length" class="text-2xs text-muted-foreground">
          另有 {{ hiddenForeignGames.length }} 款游戏当前只有外服来源，开启「显示外服」后可关注。
        </p>
        <details class="rounded-md border border-border/60 px-2 py-1.5">
          <summary class="cursor-pointer text-2xs text-muted-foreground">目录已收录、排期源待接入（{{ pendingGames.length }}）</summary>
          <div class="mt-2 flex flex-wrap gap-1.5">
            <span v-for="game in pendingGames" :key="game.id" class="inline-flex items-center gap-1 rounded border border-border/60 px-1.5 py-0.5 text-2xs text-muted-foreground">
              <GameIcon :game-id="game.id" :name="game.name" :icon-url="game.iconUrl" :color="game.color" size="xs" />
              {{ game.name }}
            </span>
          </div>
        </details>
        <p class="text-2xs text-muted-foreground">“待接入”= 目录已收录，但当前还没有可解析的排期源；不会伪造活动。</p>
      </CardContent>
    </Card>

    <Card>
      <CardHeader><CardTitle>服务状态</CardTitle><CardDescription>来自 <code class="rounded bg-muted px-1">/health/detailed</code>（不暴露库名/主机）。</CardDescription></CardHeader>
      <CardContent>
        <ErrorState v-if="healthError" :message="healthError" @retry="loadHealth" />
        <div v-else-if="health" class="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <div><p class="text-xs text-muted-foreground">数据库</p><p class="font-medium">{{ health.db === 'ok' ? '正常' : '不可用' }}</p></div>
          <div><p class="text-xs text-muted-foreground">最近同步</p><p class="font-medium">{{ relativeTime(health.sync.lastRunAt) }}</p></div>
          <div><p class="text-xs text-muted-foreground">排期条目</p><p class="font-medium">{{ health.counts.events }}</p></div>
          <div><p class="text-xs text-muted-foreground">排期待核对</p><p class="font-medium">{{ health.counts.needsReview }}</p></div>
          <div><p class="text-xs text-muted-foreground">过期（stale）</p><p class="font-medium">{{ health.counts.staleEvents }}</p></div>
          <div><p class="text-xs text-muted-foreground">待发提醒</p><p class="font-medium">{{ health.counts.pendingReminders }}</p></div>
          <div><p class="text-xs text-muted-foreground">同步状态</p><p class="font-medium">{{ health.sync.lastStatus }}</p></div>
          <div><p class="text-xs text-muted-foreground">客户端版本</p><p class="font-medium">{{ capabilities?.version ?? '—' }}</p></div>
        </div>
        <Separator />
        <p class="text-xs text-muted-foreground">
          能力发现：<RouterLink to="/api/v1/capabilities" class="underline" target="_blank">/api/v1/capabilities</RouterLink>
          ｜ 契约：<a href="/openapi.json" target="_blank" class="underline">openapi.json</a>
        </p>
      </CardContent>
    </Card>

    <Card>
      <CardHeader><CardTitle>说明</CardTitle></CardHeader>
      <CardContent class="space-y-1 text-xs text-muted-foreground">
        <p>· 服务端时间统一 RFC3339 带偏移；月卡到期日按游戏本地日（DATE）计算。</p>
        <p>· 「数据可能过期」= 该来源本轮抓取失败，展示的是上次成功数据；不会删除任何历史。</p>
        <p>· 「待核对」条目不参与提醒，需人工确认新一期或改期（M3 后补操作入口）。</p>
      </CardContent>
    </Card>
  </div>
</template>
