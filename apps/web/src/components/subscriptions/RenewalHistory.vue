<script setup lang="ts">
// 续费历史：展开时才加载（store 有按订阅缓存）；含「未发提醒作废」说明。
import { computed, onMounted, ref } from 'vue';
import { RefreshCw } from 'lucide-vue-next';
import Skeleton from '@/components/ui/Skeleton.vue';
import Button from '@/components/ui/Button.vue';
import { usePersonalStore } from '@/stores/personal';
import { formatAmount, toErrorText } from './subscription-meta';

const props = defineProps<{ subscriptionId: number }>();
const personal = usePersonalStore();
const error = ref<string | null>(null);

const items = computed(() => personal.renewalsBySub[props.subscriptionId] ?? []);
const loading = computed(() => Boolean(personal.renewalsLoading[props.subscriptionId]));

async function load(force = false): Promise<void> {
  error.value = null;
  try {
    await personal.loadRenewals(props.subscriptionId, force);
  } catch (e) {
    error.value = toErrorText(e);
  }
}

onMounted(() => {
  void load();
});
</script>

<template>
  <section class="text-xs">
    <div class="mb-2 flex items-center justify-between gap-2">
      <p class="font-medium">续费历史</p>
      <Button variant="ghost" size="sm" class="h-9" :disabled="loading" @click="load(true)">
        <RefreshCw class="size-3.5" :class="loading ? 'animate-spin' : ''" /> 刷新
      </Button>
    </div>

    <div v-if="loading && items.length === 0" class="space-y-2" role="status" aria-label="续费历史加载中">
      <Skeleton class="h-10 w-full" />
      <Skeleton class="h-10 w-3/4" />
    </div>

    <p v-else-if="error" class="rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-destructive">
      续费历史加载失败：{{ error }}
      <button type="button" class="ml-1 underline" @click="load(true)">重试</button>
    </p>

    <p v-else-if="items.length === 0" class="text-muted-foreground">还没有续费记录。</p>

    <ul v-else class="space-y-2">
      <li
        v-for="renewal in items"
        :key="renewal.id"
        class="rounded-md border border-border/70 bg-muted/30 px-2.5 py-2"
      >
        <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <span class="font-medium tabular-nums">{{ renewal.renewedOn }}</span>
          <span class="text-muted-foreground">+{{ renewal.daysAdded }} 天</span>
          <span class="text-muted-foreground tabular-nums">
            {{ renewal.expiresBefore ?? '—' }} → {{ renewal.expiresAfter }}
          </span>
        </div>
        <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground">
          <span>金额：{{ formatAmount(renewal.amount, renewal.currency) }}</span>
          <span>来源：{{ renewal.source }}</span>
          <span v-if="renewal.note" class="break-words">备注：{{ renewal.note }}</span>
        </div>
      </li>
    </ul>

    <p class="mt-2 border-t border-border/70 pt-2 text-2xs leading-relaxed text-muted-foreground">
      续费在同一事务内更新到期日，并作废该月卡旧周期「尚未发出」的提醒（已发出的历史保留）；
      因此历史里的旧到期日不会再触发提醒。
    </p>
  </section>
</template>