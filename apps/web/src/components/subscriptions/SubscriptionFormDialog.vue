<script setup lang="ts">
// 新建 / 编辑月卡对话框：区服（catalog）、名称、到期日、叠加规则、提醒开关与提前天数、备注。
// 写操作统一走 personal store（不直接 fetch）。P2：新建时读 GET /api/v1/plugins 的
// monthlyCards 默认（durationDays / defaultStackRule / defaultRemindDaysBefore），读不到时
// 静默回退 30 天 / extend_from_expiry / [7,3,1]；用户未手改的字段提交时省略，让服务端套默认。
import { computed, nextTick, ref, watch } from 'vue';
import { Plus, Save, X } from 'lucide-vue-next';
import type { PluginsResponse, StackRule, SubscriptionDto } from '@gacha-center/shared';
import { api } from '@/api/client';
import Button from '@/components/ui/Button.vue';
import Input from '@/components/ui/Input.vue';
import Label from '@/components/ui/Label.vue';
import Select from '@/components/ui/Select.vue';
import Textarea from '@/components/ui/Textarea.vue';
import { useCatalogStore } from '@/stores/catalog';
import { usePersonalStore } from '@/stores/personal';
import ToggleSwitch from './ToggleSwitch.vue';
import {
  FALLBACK_MONTHLY_CARD_DEFAULTS, applyMonthlyCardDefaults, resolveMonthlyCardDefaults,
} from '@/lib/subscription-defaults';
import {
  STACK_RULE_OPTIONS, defaultExpiresOn, joinRemindDays, parseRemindDays,
  stackRuleHint, toErrorText,
} from './subscription-meta';

const props = defineProps<{ mode: 'create' | 'edit'; subscription?: SubscriptionDto | null }>();
const open = defineModel<boolean>('open', { default: false });
const emit = defineEmits<{ saved: [{ mode: 'create' | 'edit'; planName: string }] }>();

const catalog = useCatalogStore();
const personal = usePersonalStore();

interface FormState {
  gameServerId: string;
  planName: string;
  accountLabel: string;
  expiresOn: string;
  stackRule: string;
  remindEnabled: boolean;
  remindDays: string;
  note: string;
}

type DefaultField = 'expiresOn' | 'stackRule' | 'remindDays';

const form = ref<FormState>(emptyForm());
const busy = ref(false);
const error = ref<string | null>(null);
const panel = ref<HTMLElement | null>(null);
const touched = ref<Record<DefaultField, boolean>>({ expiresOn: false, stackRule: false, remindDays: false });
const pluginsResponse = ref<PluginsResponse | null>(null);
let defaultsLoadSeq = 0;

const serverOptions = computed(() =>
  catalog.games.flatMap((game) =>
    game.servers.map((server) => ({ value: server.id, label: `${game.name} · ${server.label}` }))));
const stackOptions = STACK_RULE_OPTIONS.map((option) => ({ value: option.value, label: option.label }));
const defaultRemindDaysText = computed(() => {
  const defaults = resolveMonthlyCardDefaults(pluginsResponse.value, form.value.gameServerId)
    ?? FALLBACK_MONTHLY_CARD_DEFAULTS;
  return defaults.defaultRemindDaysBefore.join('/');
});

function emptyForm(): FormState {
  return {
    gameServerId: '',
    planName: '',
    accountLabel: '',
    expiresOn: '',
    stackRule: FALLBACK_MONTHLY_CARD_DEFAULTS.defaultStackRule,
    remindEnabled: true,
    remindDays: FALLBACK_MONTHLY_CARD_DEFAULTS.defaultRemindDaysBefore.join(', '),
    note: '',
  };
}

function timeZoneOf(serverId: string): string {
  return catalog.serverById.get(serverId)?.timezone ?? 'Asia/Shanghai';
}

function defaultServerId(): string {
  const preferred = catalog.servers.find((server) => server.isDefault) ?? catalog.servers[0];
  return preferred?.id ?? '';
}

function resetForm(): void {
  error.value = null;
  touched.value = { expiresOn: false, stackRule: false, remindDays: false };
  pluginsResponse.value = null;
  const subscription = props.mode === 'edit' ? props.subscription : null;
  if (subscription) {
    form.value = {
      gameServerId: subscription.gameServerId,
      planName: subscription.planName,
      accountLabel: subscription.accountLabel ?? '',
      expiresOn: subscription.expiresOn,
      stackRule: subscription.stackRule,
      remindEnabled: subscription.remindEnabled,
      remindDays: joinRemindDays(subscription.remindDaysBefore),
      note: subscription.note ?? '',
    };
  } else {
    const serverId = defaultServerId();
    form.value = {
      ...emptyForm(),
      gameServerId: serverId,
      expiresOn: defaultExpiresOn(timeZoneOf(serverId), FALLBACK_MONTHLY_CARD_DEFAULTS.durationDays),
    };
    void loadPluginDefaults();
  }
  void nextTick(() => panel.value?.focus());
}

/** 读插件目录默认；失败静默回退 FALLBACK（不阻塞表单）。 */
async function loadPluginDefaults(): Promise<void> {
  if (props.mode !== 'create') return;
  const seq = ++defaultsLoadSeq;
  try {
    const response = await api.plugins();
    if (seq !== defaultsLoadSeq || !open.value) return;
    pluginsResponse.value = response;
  } catch {
    if (seq === defaultsLoadSeq) pluginsResponse.value = null;
    return;
  }
  applyDefaultsForServer(form.value.gameServerId);
}

/** 把某区服的月卡默认套到「用户尚未手改」的字段（切换区服时跟随新默认）。 */
function applyDefaultsForServer(serverId: string): void {
  if (!serverId) return;
  const defaults = resolveMonthlyCardDefaults(pluginsResponse.value, serverId)
    ?? FALLBACK_MONTHLY_CARD_DEFAULTS;
  const next = applyMonthlyCardDefaults(form.value, defaults, touched.value, timeZoneOf(serverId));
  form.value.expiresOn = next.expiresOn;
  form.value.stackRule = next.stackRule;
  form.value.remindDays = next.remindDays;
}

function markTouched(field: DefaultField): void {
  touched.value[field] = true;
}

function onServerChange(value: string | number): void {
  if (props.mode === 'edit') return;
  applyDefaultsForServer(String(value));
}

watch(open, (visible) => {
  if (visible) resetForm();
});

// 组件可能在 open=true 时挂载（父级 v-if 控制编辑目标），watch 不会触发首次。
if (open.value) resetForm();

function applyPreset(): void {
  const defaults = resolveMonthlyCardDefaults(pluginsResponse.value, form.value.gameServerId)
    ?? FALLBACK_MONTHLY_CARD_DEFAULTS;
  form.value.remindDays = defaults.defaultRemindDaysBefore.join(', ');
  touched.value.remindDays = true;
}

async function submit(): Promise<void> {
  if (busy.value) return;
  error.value = null;
  const planName = form.value.planName.trim();
  if (!form.value.gameServerId) {
    error.value = '请选择游戏区服';
    return;
  }
  if (!planName) {
    error.value = '月卡名称不能为空';
    return;
  }
  if (planName.length > 64) {
    error.value = '月卡名称最多 64 个字符';
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.value.expiresOn)) {
    error.value = '到期日必须是 YYYY-MM-DD';
    return;
  }
  // 提醒关闭时不校验/不上传提前天数（避免无效文本阻塞保存）。
  const parsedDays = form.value.remindEnabled
    ? parseRemindDays(form.value.remindDays)
    : { days: null, error: null };
  if (parsedDays.error) {
    error.value = parsedDays.error;
    return;
  }
  const accountLabel = form.value.accountLabel.trim();
  if (accountLabel.length > 64) {
    error.value = '账号标识最多 64 个字符';
    return;
  }
  const note = form.value.note.trim();
  if (note.length > 512) {
    error.value = '备注最多 512 个字符';
    return;
  }

  // P2：默认值未手改就不主动提交 → 服务端用插件 monthlyCards 默认（省略即默认）；
  // 用户手改过才显式提交。remindEnabled 关时不传 remindDaysBefore。
  const sendStackRule = props.mode === 'edit' || touched.value.stackRule;
  const sendRemindDays = form.value.remindEnabled && (props.mode === 'edit' || touched.value.remindDays);
  const payload = {
    planName,
    expiresOn: form.value.expiresOn,
    remindEnabled: form.value.remindEnabled,
    accountLabel: accountLabel || null,
    note: note || null,
    ...(sendStackRule ? { stackRule: form.value.stackRule as StackRule } : {}),
    ...(sendRemindDays ? { remindDaysBefore: parsedDays.days } : {}),
  };

  busy.value = true;
  try {
    if (props.mode === 'edit' && props.subscription) {
      await personal.patchSubscription(props.subscription.id, payload);
    } else {
      await personal.createSubscription({ gameServerId: form.value.gameServerId, ...payload });
    }
    emit('saved', { mode: props.mode, planName });
    open.value = false;
  } catch (e) {
    error.value = toErrorText(e);
  } finally {
    busy.value = false;
  }
}

const title = computed(() => (props.mode === 'edit' ? '编辑月卡' : '新建月卡'));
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
        aria-labelledby="subscription-dialog-title"
        tabindex="-1"
        class="max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-t-xl border border-border bg-card p-4 shadow-xl outline-none sm:rounded-lg sm:p-5"
      >
        <div class="mb-3 flex items-start justify-between gap-2">
          <div>
            <h2 id="subscription-dialog-title" class="text-base font-semibold">{{ title }}</h2>
            <p class="mt-0.5 text-xs text-muted-foreground">
              到期日按游戏本地日记录；到期提醒默认提前 {{ defaultRemindDaysText }} 天（可手动修改）。
            </p>
          </div>
          <Button variant="ghost" size="icon" aria-label="关闭" @click="open = false">
            <X class="size-4" />
          </Button>
        </div>

        <form class="space-y-3" @submit.prevent="submit">
          <div>
            <Label>游戏 · 区服</Label>
            <Select
              v-model="form.gameServerId"
              :options="serverOptions"
              :disabled="mode === 'edit'"
              @update:model-value="onServerChange"
            />
            <p v-if="mode === 'edit'" class="mt-1 text-2xs text-muted-foreground">
              区服创建后不可修改；需要换区服请新建一张月卡。
            </p>
            <p v-else-if="serverOptions.length === 0" class="mt-1 text-2xs text-warning-foreground">
              区服目录尚未加载，请先在页面顶部点「刷新」。
            </p>
          </div>

          <div class="grid gap-3 sm:grid-cols-2">
            <div>
              <Label>月卡名称</Label>
              <Input v-model="form.planName" placeholder="如：小月卡" />
            </div>
            <div>
              <Label>到期日（游戏本地日）</Label>
              <Input v-model="form.expiresOn" type="date" @update:model-value="markTouched('expiresOn')" />
            </div>
          </div>

          <div>
            <Label>账号标识（可选，不填不会上传任何凭据）</Label>
            <Input v-model="form.accountLabel" placeholder="如：主账号 / 小号" />
          </div>

          <div>
            <Label>叠加规则</Label>
            <Select v-model="form.stackRule" :options="stackOptions" @update:model-value="markTouched('stackRule')" />
            <p class="mt-1 text-2xs leading-relaxed text-muted-foreground">{{ stackRuleHint(form.stackRule) }}</p>
          </div>

          <ToggleSwitch
            v-model="form.remindEnabled"
            label="到期提醒"
            description="关闭后该月卡不再产生提醒（其他月卡的默认规则不受影响）。"
          />

          <div v-if="form.remindEnabled">
            <div class="flex items-end justify-between gap-2">
              <Label>提前几天提醒（逗号分隔，留空 = 使用区服默认）</Label>
              <Button variant="ghost" size="sm" class="h-9 shrink-0" @click="applyPreset">填入默认（{{ defaultRemindDaysText }}）</Button>
            </div>
            <Input
              v-model="form.remindDays"
              :placeholder="defaultRemindDaysText"
              @update:model-value="markTouched('remindDays')"
            />
            <p class="mt-1 text-2xs text-muted-foreground">0 = 到期当天提醒；最多 20 个。</p>
          </div>

          <div>
            <Label>备注（可选）</Label>
            <Textarea v-model="form.note" :rows="2" placeholder="如：官服、续费渠道" />
          </div>

          <p v-if="error" class="break-words rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            {{ error }}
          </p>

          <div class="flex justify-end gap-2 pt-1">
            <Button variant="outline" size="md" :disabled="busy" @click="open = false">取消</Button>
            <Button type="submit" size="md" :disabled="busy">
              <component :is="mode === 'edit' ? Save : Plus" class="size-4" />
              {{ busy ? '保存中…' : mode === 'edit' ? '保存修改' : '新建月卡' }}
            </Button>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>
