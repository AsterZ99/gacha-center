<script setup lang="ts">
// 续费对话框：默认取插件月卡 durationDays（读不到回退 30 天，可改），金额/币种/备注可选；
// 服务端按 stackRule 计算新到期日。P2：未手改续费天数时省略 daysAdded，由服务端套插件默认。
import { computed, nextTick, ref, watch } from 'vue';
import { RotateCw, X } from 'lucide-vue-next';
import type { SubscriptionDto } from '@gacha-center/shared';
import { api } from '@/api/client';
import Button from '@/components/ui/Button.vue';
import Input from '@/components/ui/Input.vue';
import Label from '@/components/ui/Label.vue';
import Textarea from '@/components/ui/Textarea.vue';
import { useCatalogStore } from '@/stores/catalog';
import { usePersonalStore } from '@/stores/personal';
import { FALLBACK_MONTHLY_CARD_DEFAULTS, resolveMonthlyCardDefaults } from '@/lib/subscription-defaults';
import {
  addDaysToDateOnly, stackRuleLabel, toErrorText, todayInTimeZone,
} from './subscription-meta';

const props = defineProps<{ subscription: SubscriptionDto }>();
const open = defineModel<boolean>('open', { default: false });
const emit = defineEmits<{ renewed: [{ expiresOn: string; daysAdded: number }] }>();

const personal = usePersonalStore();
const catalog = useCatalogStore();

const daysInput = ref(String(FALLBACK_MONTHLY_CARD_DEFAULTS.durationDays));
const daysTouched = ref(false);
const amountInput = ref('');
const currencyInput = ref('CNY');
const noteInput = ref('');
const busy = ref(false);
const error = ref<string | null>(null);
const panel = ref<HTMLElement | null>(null);
let defaultsLoadSeq = 0;

/** 预计新到期日（仅预览；以服务端计算结果为准）。 */
const preview = computed(() => {
  const days = Number(daysInput.value);
  if (!Number.isInteger(days) || days < 1 || days > 365) return '';
  const timeZone = catalog.serverById.get(props.subscription.gameServerId)?.timezone ?? 'Asia/Shanghai';
  const base = ['extend_from_today', 'reset'].includes(props.subscription.stackRule)
    ? todayInTimeZone(timeZone)
    : props.subscription.expiresOn;
  return addDaysToDateOnly(base, days);
});

function resetForm(): void {
  daysInput.value = String(FALLBACK_MONTHLY_CARD_DEFAULTS.durationDays);
  daysTouched.value = false;
  amountInput.value = '';
  currencyInput.value = 'CNY';
  noteInput.value = '';
  error.value = null;
  void nextTick(() => panel.value?.focus());
  void loadDurationDefault();
}

/** 读插件月卡 durationDays 作为续费天数初始值；读不到静默回退 30 天。 */
async function loadDurationDefault(): Promise<void> {
  const seq = ++defaultsLoadSeq;
  try {
    const response = await api.plugins();
    if (seq !== defaultsLoadSeq || !open.value) return;
    const defaults = resolveMonthlyCardDefaults(response, props.subscription.gameServerId);
    if (!daysTouched.value && defaults) daysInput.value = String(defaults.durationDays);
  } catch {
    /* 静默回退 30 天 */
  }
}

watch(open, (visible) => {
  if (visible) resetForm();
});

// 组件可能在 open=true 时挂载（父级 v-if 控制续费目标），watch 不会触发首次。
if (open.value) resetForm();

async function submit(): Promise<void> {
  if (busy.value) return;
  error.value = null;
  const days = Number(daysInput.value);
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    error.value = '续费天数必须是 1–365 的整数';
    return;
  }
  let amount: number | undefined;
  const amountText = amountInput.value.trim();
  if (amountText) {
    const parsed = Number(amountText);
    if (!Number.isFinite(parsed) || parsed < 0) {
      error.value = '金额必须是不小于 0 的数字';
      return;
    }
    amount = parsed;
  }
  const currency = currencyInput.value.trim();
  const note = noteInput.value.trim();
  if (currency.length > 8) {
    error.value = '币种最多 8 个字符';
    return;
  }
  if (note.length > 255) {
    error.value = '备注最多 255 个字符';
    return;
  }

  busy.value = true;
  try {
    await personal.renewSubscription(props.subscription.id, {
      ...(daysTouched.value ? { daysAdded: days } : {}),
      ...(amount === undefined ? {} : { amount, currency: currency || 'CNY' }),
      ...(note ? { note } : {}),
    });
    const updated = personal.subscriptions.find((item) => item.id === props.subscription.id);
    emit('renewed', { expiresOn: updated?.expiresOn ?? '', daysAdded: days });
    open.value = false;
  } catch (e) {
    error.value = toErrorText(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-0 sm:items-center sm:p-4"
      @click.self="open = false"
      @keydown.escape="open = false"
    >
      <div
        ref="panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="renew-dialog-title"
        tabindex="-1"
        class="max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-t-xl border border-border bg-card p-4 shadow-xl outline-none sm:rounded-lg sm:p-5"
      >
        <div class="mb-3 flex items-start justify-between gap-2">
          <div>
            <h2 id="renew-dialog-title" class="text-base font-semibold">续费「{{ subscription.planName }}」</h2>
            <p class="mt-0.5 text-xs text-muted-foreground">
              当前到期日 {{ subscription.expiresOn }} · {{ stackRuleLabel(subscription.stackRule) }}
            </p>
          </div>
          <Button variant="ghost" size="icon" aria-label="关闭" @click="open = false">
            <X class="size-4" />
          </Button>
        </div>

        <form class="space-y-3" @submit.prevent="submit">
          <div class="grid gap-3 sm:grid-cols-2">
            <div>
              <Label>续费天数（1–365）</Label>
              <Input
                v-model="daysInput"
                type="number"
                :min="1"
                :max="365"
                @update:model-value="daysTouched = true"
              />
            </div>
            <div>
              <Label>金额（可选）</Label>
              <Input v-model="amountInput" type="number" :min="0" placeholder="如 30" />
            </div>
          </div>
          <div class="grid gap-3 sm:grid-cols-2">
            <div>
              <Label>币种（可选）</Label>
              <Input v-model="currencyInput" placeholder="CNY" />
            </div>
            <div class="flex items-end pb-1">
              <p v-if="preview" class="text-xs text-muted-foreground">预计新到期日：<span class="font-medium text-foreground">{{ preview }}</span></p>
              <p v-else class="text-xs text-muted-foreground">填写天数后显示预计到期日</p>
            </div>
          </div>
          <div>
            <Label>备注（可选）</Label>
            <Textarea v-model="noteInput" :rows="2" placeholder="如：微信支付、活动价" />
          </div>

          <p v-if="error" class="break-words rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            {{ error }}
          </p>

          <div class="flex justify-end gap-2 pt-1">
            <Button variant="outline" size="md" :disabled="busy" @click="open = false">取消</Button>
            <Button type="submit" size="md" :disabled="busy">
              <RotateCw class="size-4" :class="busy ? 'animate-spin' : ''" /> {{ busy ? '提交中…' : '确认续费' }}
            </Button>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>
