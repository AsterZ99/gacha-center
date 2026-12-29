<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  CalendarClock, CalendarDays, ClipboardCheck, CreditCard, Gamepad2, LayoutDashboard, ListTodo, Menu, Monitor, Moon, MoreHorizontal, Settings, Sun, X,
} from 'lucide-vue-next';
import Button from '@/components/ui/Button.vue';
import Badge from '@/components/ui/Badge.vue';
import { useAuthStore } from '@/stores/auth';
import { usePrefsStore } from '@/stores/prefs';
import { useCatalogStore } from '@/stores/catalog';
import { useGamePrefsStore } from '@/stores/game-prefs';
import { useCandidatesStore } from '@/stores/candidates';
import GameSetupDialog from '@/components/onboarding/GameSetupDialog.vue';
import { cn } from '@/lib/utils';
import { pendingBadgeLabel } from '@/lib/pending-badge';
import { api } from '@/api/client';
import { bootstrapAction } from '@/lib/setup-flow';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const prefs = usePrefsStore();
const catalog = useCatalogStore();
const gamePrefs = useGamePrefsStore();
const candidates = useCandidatesStore();
const mobileOpen = ref(false);
// 候选核对待审数量：与总览横幅共用同一个 store（口径 = 接口的 total，不是 items.length）。
const pendingCandidates = computed(() => candidates.pendingCount);
const pendingLabel = computed(() => pendingBadgeLabel(pendingCandidates.value));

function navAriaLabel(item: { name: string; label: string }): string | undefined {
  return item.name === 'candidates' && pendingCandidates.value > 0
    ? `${item.label}，${pendingCandidates.value} 条待审`
    : undefined;
}

const nav = [
  { name: 'dashboard', label: '总览', short: '总览', icon: LayoutDashboard, to: '/', group: '日常' },
  { name: 'calendar', label: '日历', short: '日历', icon: CalendarDays, to: '/calendar', group: '日常' },
  { name: 'todos', label: '待办', short: '待办', icon: ListTodo, to: '/todos', group: '日常' },
  { name: 'recurring', label: '周期任务', short: '周期', icon: CalendarClock, to: '/recurring', group: '日常' },
  { name: 'candidates', label: '候选核对', short: '核对', icon: ClipboardCheck, to: '/candidates', group: '核对' },
  { name: 'subscriptions', label: '月卡', short: '月卡', icon: CreditCard, to: '/subscriptions', group: '资产' },
  { name: 'game', label: '游戏', short: '游戏', icon: Gamepad2, to: '/games', group: '其他' },
  { name: 'settings', label: '设置', short: '设置', icon: Settings, to: '/settings', group: '其他' },
] as const;

const groups = ['日常', '核对', '资产', '其他'].map((title) => ({
  title, items: nav.filter((item) => item.group === title),
}));
const mobilePrimary = nav.filter((item) => ['dashboard', 'calendar', 'todos', 'candidates'].includes(item.name));
const mobileMore = nav.filter((item) => !mobilePrimary.some((primary) => primary.name === item.name));
const moreActive = computed(() => mobileOpen.value || mobileMore.some((item) => item.name === route.name));

const pageTitle = computed(() => (route.meta.title as string | undefined) ?? 'Gacha Center');
const themeIcon = computed(() => (prefs.theme === 'dark' ? Moon : prefs.theme === 'light' ? Sun : Monitor));

function cycleTheme(): void {
  prefs.setTheme(prefs.theme === 'system' ? 'light' : prefs.theme === 'light' ? 'dark' : 'system');
}
function go(to: string): void {
  mobileOpen.value = false;
  void router.push(to);
}

// 首次设置引导：没有 token 且服务端「尚未完成首次设置」→ 跳 /setup。
// API 不可达 / 查询失败一律不阻塞、不误跳；已在设置页或已有 token 时不做处理（避免循环跳转）。
async function maybeRedirectToSetup(): Promise<void> {
  if (auth.hasToken || route.name === 'setup') return;
  try {
    const status = await api.setupStatus();
    const action = bootstrapAction({ hasToken: auth.hasToken, needsSetup: status.needsSetup });
    if (action === 'goto-setup' && route.name !== 'setup') {
      await router.replace({ name: 'setup' });
    }
  } catch {
    // API 不可达：保持现状（沿用「到设置页粘贴 token」的提示），不误跳设置页。
  }
}

onMounted(async () => {
  void maybeRedirectToSetup();
  if (auth.hasToken && auth.status === 'unknown') void auth.verify();
  void candidates.loadPending();
  await catalog.load();
});
// token 变更（设置页粘贴 / 清除 / 换 token）后重拉待审计数：先清零，避免旧 token 的数字留在徽标上。
watch(() => auth.token, () => { candidates.reset(); void candidates.loadPending(); });
// 目录成功后才初始化默认关注；首次 503 不把空目录当作“已初始化”。
watch(() => catalog.loaded, (loaded) => { if (loaded) void gamePrefs.ensure(catalog.games); }, { immediate: true });
</script>

<template>
  <div class="isolate min-h-dvh bg-background text-foreground">
    <!-- 背景光晕：只铺在页面顶部（fixed，不随滚动、不拦截点击、无动画）。isolate + -z-10 让它压在根背景之上、所有内容之下，
         所以侧栏 / 顶栏的半透明 + backdrop-blur 能透出它。深色下 10%，浅色 7%；桌面端把中心右移半个侧栏宽，对齐内容区。 -->
    <div
      aria-hidden="true"
      class="pointer-events-none fixed inset-x-0 top-0 -z-10 h-[min(72vh,36rem)] [--glow:7%] [--glow-x:50%] md:[--glow-x:calc(50%_+_7rem)] dark:[--glow:10%] [background-image:radial-gradient(ellipse_90%_100%_at_var(--glow-x)_0%,color-mix(in_oklab,var(--primary)_var(--glow),transparent),transparent)]"
    />
    <!-- 桌面侧栏 -->
    <aside class="fixed inset-y-0 left-0 z-30 hidden w-56 flex-col border-r border-border bg-card/70 px-3 py-4 backdrop-blur md:flex">
      <div class="mb-6 flex items-center gap-2 px-2">
        <div class="flex size-8 items-center justify-center rounded-lg bg-primary text-sm font-bold text-primary-foreground">GC</div>
        <div>
          <p class="text-sm font-semibold leading-none">Gacha Center</p>
          <p class="mt-1 text-2xs text-muted-foreground">活动与月卡管理中心</p>
        </div>
      </div>
      <nav class="space-y-4">
        <div v-for="group in groups" :key="group.title">
          <p class="mb-1 px-3 text-2xs font-medium tracking-wider text-muted-foreground/70">{{ group.title }}</p>
          <div class="space-y-1">
            <button
              v-for="item in group.items" :key="item.name"
              :aria-current="route.name === item.name ? 'page' : undefined"
              :aria-label="navAriaLabel(item)"
              :class="cn(
                'flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors',
                route.name === item.name ? 'bg-accent font-medium text-accent-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                item.name === 'candidates' && route.name !== 'candidates' && 'text-foreground/80',
              )"
              @click="go(item.to)"
            >
              <component :is="item.icon" class="size-4 shrink-0" />
              <span class="flex-1 text-left">{{ item.label }}</span>
              <Badge v-if="item.name === 'candidates' && pendingCandidates > 0" variant="warning" class="shrink-0" aria-hidden="true">
                {{ pendingLabel }}
              </Badge>
            </button>
          </div>
        </div>
      </nav>
      <div class="mt-auto space-y-2 px-2">
        <div class="flex items-center justify-between text-2xs text-muted-foreground">
          <span>API</span>
          <Badge :variant="auth.status === 'ok' ? 'success' : auth.status === 'invalid' ? 'destructive' : 'muted'">
            {{ auth.status === 'ok' ? '已连接' : auth.status === 'invalid' ? 'token 无效' : auth.status === 'offline' ? '服务不可达' : '未校验' }}
          </Badge>
        </div>
        <Button variant="ghost" size="sm" class="w-full justify-start" @click="go('/settings')">
          <component :is="themeIcon" class="size-4" /> 主题：{{ prefs.theme === 'system' ? '跟随系统' : prefs.theme === 'dark' ? '深色' : '浅色' }}
        </Button>
      </div>
    </aside>

    <!-- 顶栏 -->
    <header class="sticky top-0 z-20 flex items-center justify-between gap-2 border-b border-border bg-background/85 px-3 py-2.5 backdrop-blur md:pl-60">
      <div class="flex items-center gap-2">
        <Button variant="ghost" size="icon" class="md:hidden" aria-label="菜单" @click="mobileOpen = !mobileOpen">
          <component :is="mobileOpen ? X : Menu" class="size-5" />
        </Button>
        <h1 class="text-base font-semibold sm:text-lg">{{ pageTitle }}</h1>
      </div>
      <div class="flex items-center gap-1">
        <Button variant="ghost" size="icon" :aria-label="`切换主题（当前 ${prefs.theme}）`" @click="cycleTheme">
          <component :is="themeIcon" class="size-4" />
        </Button>
        <Button variant="ghost" size="sm" class="hidden sm:inline-flex" @click="go('/settings')">
          <Settings class="size-4" /> 设置
        </Button>
      </div>
    </header>

    <!-- 移动端抽屉 -->
    <div v-if="mobileOpen" class="fixed inset-0 z-40 md:hidden" @click.self="mobileOpen = false">
      <div class="absolute inset-y-0 left-0 w-64 border-r border-border bg-card p-3 shadow-xl">
        <div class="mb-4 flex items-center justify-between px-1">
          <span class="text-sm font-semibold">Gacha Center</span>
          <Button variant="ghost" size="icon" @click="mobileOpen = false"><X class="size-4" /></Button>
        </div>
        <nav class="flex h-[calc(100dvh-5rem)] flex-col">
          <div class="space-y-3 overflow-y-auto">
            <div v-for="group in groups" :key="group.title">
              <p class="mb-1 px-3 text-2xs font-medium tracking-wider text-muted-foreground/70">{{ group.title }}</p>
              <button
                v-for="item in group.items" :key="item.name"
                :aria-current="route.name === item.name ? 'page' : undefined"
                :aria-label="navAriaLabel(item)"
                :class="cn(
                  'flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-sm',
                  route.name === item.name ? 'bg-accent font-medium text-accent-foreground' : 'text-muted-foreground',
                )"
                @click="go(item.to)"
              >
                <component :is="item.icon" class="size-4 shrink-0" />
                <span class="flex-1 text-left">{{ item.label }}</span>
                <Badge v-if="item.name === 'candidates' && pendingCandidates > 0" variant="warning" class="shrink-0" aria-hidden="true">
                  {{ pendingLabel }}
                </Badge>
              </button>
            </div>
          </div>
          <div class="mt-auto space-y-2 border-t border-border px-2 pt-3">
            <div class="flex items-center justify-between text-2xs text-muted-foreground">
              <span>API</span>
              <Badge :variant="auth.status === 'ok' ? 'success' : auth.status === 'invalid' ? 'destructive' : 'muted'">
                {{ auth.status === 'ok' ? '已连接' : auth.status === 'invalid' ? 'token 无效' : auth.status === 'offline' ? '服务不可达' : '未校验' }}
              </Badge>
            </div>
            <Button variant="ghost" size="sm" class="w-full justify-start" @click="go('/settings')">
              <component :is="themeIcon" class="size-4" /> 主题：{{ prefs.theme === 'system' ? '跟随系统' : prefs.theme === 'dark' ? '深色' : '浅色' }}
            </Button>
          </div>
        </nav>
      </div>
    </div>

    <!-- 主内容 -->
    <main class="mx-auto w-full max-w-7xl px-3 pb-24 pt-4 sm:px-5 md:pb-10 md:pl-60">
      <div v-if="!auth.hasToken && route.name !== 'setup'" class="mb-4 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
        尚未设置 API token —— 大部分数据不可用。到
        <RouterLink to="/settings" class="underline">设置</RouterLink>
        粘贴 token（服务端用 <code>node scripts/token.ts create</code> 生成）。
      </div>
      <RouterView />
    </main>

    <!-- 移动端底部导航 -->
    <nav class="fixed inset-x-0 bottom-0 z-20 border-t border-border bg-card/95 backdrop-blur md:hidden safe-bottom" aria-label="移动端主导航">
      <div class="grid grid-cols-5">
        <button
          v-for="item in mobilePrimary" :key="item.name"
          :aria-current="route.name === item.name ? 'page' : undefined"
          :aria-label="navAriaLabel({ name: item.name, label: item.short })"
          :class="cn('flex flex-col items-center gap-0.5 py-2.5 text-2xs', route.name === item.name ? 'text-primary' : 'text-muted-foreground')"
          @click="go(item.to)"
        >
          <span class="relative">
            <component :is="item.icon" class="size-5" />
            <span
              v-if="item.name === 'candidates' && pendingCandidates > 0"
              aria-hidden="true"
              class="absolute -right-3 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-warning/15 px-1 text-2xs font-medium leading-none text-warning-foreground"
            >{{ pendingLabel }}</span>
          </span>
          {{ item.short }}
        </button>
        <button
          :aria-expanded="mobileOpen"
          :class="cn('flex flex-col items-center gap-0.5 py-2.5 text-2xs', moreActive ? 'text-primary' : 'text-muted-foreground')"
          @click="mobileOpen = true"
        >
          <MoreHorizontal class="size-5" /> 更多
        </button>
      </div>
    </nav>
    <GameSetupDialog v-if="gamePrefs.onboardingPending" :games="catalog.games" />
</div>
</template>
