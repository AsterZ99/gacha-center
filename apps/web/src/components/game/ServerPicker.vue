<script setup lang="ts">
// 区服选择：游戏卡网格（grid-cols-2 lg:grid-cols-3）+ 卡内区服 chip。
// 语义不变：点游戏名进入该游戏（select-game），点区服直达对应区服（select）；停用区服不可点。
import type { CatalogGame } from '@gacha-center/shared';
import Badge from '@/components/ui/Badge.vue';
import GameIcon from '@/components/game/GameIcon.vue';
import EmptyState from '@/components/state/EmptyState.vue';
import { cn } from '@/lib/utils';

defineProps<{
  games: CatalogGame[];
  selectedId: string | null;
}>();

const emit = defineEmits<{ select: [gameServerId: string]; 'select-game': [gameId: string] }>();
</script>

<template>
  <div class="space-y-3">
    <EmptyState
      v-if="games.length === 0"
      title="游戏目录为空"
      description="服务端未返回任何游戏/区服；请确认数据库已导入游戏库并完成同步。"
    />
    <template v-else>
      <p class="text-2xs text-muted-foreground">点游戏名进入该游戏，点区服直达对应区服；收藏详情页即可直达，切换区服只改变查询范围。</p>
      <div class="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <section
          v-for="game in games"
          :key="game.id"
          class="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-2.5 shadow-soft sm:p-3"
        >
          <button
            type="button"
            class="group flex min-w-0 items-start gap-2 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
            :aria-label="`进入 ${game.name}`"
            @click="emit('select-game', game.id)"
          >
            <GameIcon :game-id="game.id" :name="game.name" :icon-url="game.iconUrl" :color="game.color" size="sm" />
            <span class="min-w-0">
              <span class="flex items-center gap-1.5">
                <h3 class="break-words text-sm font-medium group-hover:text-primary">{{ game.name }}</h3>
                <span class="hidden shrink-0 text-2xs text-muted-foreground transition-colors group-hover:text-primary sm:inline">进入 →</span>
              </span>
              <span class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                <span v-if="game.nameEn" class="truncate text-2xs text-muted-foreground">{{ game.nameEn }}</span>
                <Badge variant="muted">{{ game.servers.length }} 区服</Badge>
              </span>
            </span>
          </button>
          <div class="flex flex-wrap gap-1.5" role="group" :aria-label="`${game.name} 的区服`">
            <button
              v-for="server in game.servers"
              :key="server.id"
              type="button"
              :disabled="!server.enabled"
              :aria-pressed="selectedId === server.id"
              :class="cn(
                'flex min-w-[min(7.75rem,100%)] flex-1 basis-[8rem] items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left transition-colors',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60',
                server.enabled ? 'border-border bg-card hover:border-primary/50 hover:bg-accent/40' : 'cursor-not-allowed border-border/60 bg-muted/40 opacity-60',
                selectedId === server.id ? 'border-primary/70 bg-accent/60' : '',
              )"
              @click="server.enabled && emit('select', server.id)"
            >
              <span class="min-w-0">
                <span class="block truncate text-sm font-medium">{{ server.label }}</span>
                <span class="block truncate text-2xs text-muted-foreground">{{ server.code }} · {{ server.timezone }}</span>
              </span>
              <span v-if="server.isDefault || !server.enabled" class="flex shrink-0 items-center gap-1">
                <Badge v-if="server.isDefault" variant="outline">默认</Badge>
                <Badge v-if="!server.enabled" variant="muted">停用</Badge>
              </span>
            </button>
          </div>
        </section>
      </div>
    </template>
  </div>
</template>
