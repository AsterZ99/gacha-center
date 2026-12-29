<script setup lang="ts">
// 首次设置向导（D4 快速安装）：用一次性设置口令创建初始 API 客户端，Web token 写入本机，
// Agent token 仅显示一次供复制。四态：loading / 表单 / 错误（口令错/已完成/网络失败）/ 成功。
import { onMounted, nextTick, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ArrowRight, CheckCircle2, Copy, KeyRound, Monitor, RefreshCw, ShieldCheck, TriangleAlert } from 'lucide-vue-next';
import Button from '@/components/ui/Button.vue';
import Card from '@/components/ui/Card.vue';
import CardHeader from '@/components/ui/CardHeader.vue';
import CardTitle from '@/components/ui/CardTitle.vue';
import CardDescription from '@/components/ui/CardDescription.vue';
import CardContent from '@/components/ui/CardContent.vue';
import Input from '@/components/ui/Input.vue';
import Label from '@/components/ui/Label.vue';
import Badge from '@/components/ui/Badge.vue';
import LoadingState from '@/components/state/LoadingState.vue';
import ErrorState from '@/components/state/ErrorState.vue';
import { api } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import {
  defaultClientDrafts, buildSetupClients, validateSetupDrafts, setupErrorMessage, isAlreadyCompleted,
  setupStatusAction, splitGrantedClients, type GrantedClientLike,
} from '@/lib/setup-flow';

type Phase = 'loading' | 'form' | 'submitting' | 'done' | 'error';

const router = useRouter();
const auth = useAuthStore();

const phase = ref<Phase>('loading');
const loadError = ref('');
const tokenInput = ref('');
const drafts = ref(defaultClientDrafts());
const submitError = ref('');
const setupTokenReady = ref(true);
const agentGrants = ref<GrantedClientLike[]>([]);
const webTokenSaved = ref(false);
const copyStatus = ref<'idle' | 'copied' | 'manual'>('idle');
const copiedToken = ref<string | null>(null);
const manualCopyInput = ref<HTMLInputElement | null>(null);

async function loadStatus(): Promise<void> {
  phase.value = 'loading';
  loadError.value = '';
  try {
    const status = await api.setupStatus();
    if (setupStatusAction({ ok: true, needsSetup: status.needsSetup }) === 'redirect-home') {
      await router.replace('/');
      return;
    }
    setupTokenReady.value = status.setupTokenReady;
    phase.value = 'form';
  } catch (e) {
    loadError.value = (e as Error).message;
    if (setupStatusAction({ ok: false }) === 'show-error') phase.value = 'error';
  }
}

async function submit(): Promise<void> {
  submitError.value = '';
  const validation = validateSetupDrafts(drafts.value);
  if (validation) { submitError.value = validation; return; }
  const token = tokenInput.value.trim();
  if (token.length < 8) { submitError.value = '首次设置口令至少 8 位。'; return; }

  phase.value = 'submitting';
  try {
    const response = await api.setupComplete({ setupToken: token, clients: buildSetupClients(drafts.value) });
    const split = splitGrantedClients(response.clients, drafts.value);
    if (split.webToken) {
      auth.set(split.webToken);
      webTokenSaved.value = true;
      void auth.verify();
    }
    agentGrants.value = split.agentGrants;
    tokenInput.value = '';
    phase.value = 'done';
  } catch (e) {
    const err = e as { status?: number; code?: string; message?: string };
    if (isAlreadyCompleted(err)) { await router.replace('/'); return; }
    submitError.value = setupErrorMessage(err);
    phase.value = 'form';
  }
}

async function enterConsole(): Promise<void> {
  void auth.verify();
  await router.replace('/');
}

function copyViaSelection(text: string): boolean {
  const field = document.createElement('textarea');
  const previousFocus = document.activeElement;
  field.value = text;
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

async function copyToken(text: string): Promise<void> {
  copiedToken.value = text;
  copyStatus.value = 'idle';
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copyStatus.value = 'copied';
      return;
    }
  } catch {
    // 浏览器可能拒绝剪贴板权限，继续尝试复制选区。
  }
  if (copyViaSelection(text)) { copyStatus.value = 'copied'; return; }
  copyStatus.value = 'manual';
  await nextTick();
  manualCopyInput.value?.focus();
  manualCopyInput.value?.select();
}

onMounted(loadStatus);
</script>

<template>
  <div class="mx-auto w-full max-w-2xl space-y-4">
    <div class="flex items-center gap-3">
      <div class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
        <ShieldCheck class="size-5" />
      </div>
      <div>
        <h1 class="text-lg font-semibold">首次设置</h1>
        <p class="text-xs text-muted-foreground">创建初始 API 客户端；完成后设置入口自动关闭。</p>
      </div>
    </div>

    <LoadingState v-if="phase === 'loading'" :rows="3" />

    <ErrorState
      v-else-if="phase === 'error'"
      title="无法读取设置状态"
      :message="loadError"
      @retry="loadStatus"
    />

    <template v-else-if="phase === 'done'">
      <Card>
        <CardHeader>
          <CardTitle class="flex items-center gap-2"><CheckCircle2 class="size-4 text-success-foreground" /> 设置完成</CardTitle>
          <CardDescription>首次设置入口已关闭。请妥善保存下面的 Agent token，它只显示这一次。</CardDescription>
        </CardHeader>
        <CardContent class="space-y-3">
          <p v-if="webTokenSaved" class="flex items-center gap-1.5 text-xs text-success-foreground">
            <CheckCircle2 class="size-3.5" /> Web 控制台 token 已保存到本机。
          </p>
          <div v-if="agentGrants.length" class="space-y-2">
            <p class="text-xs font-medium">其他客户端 token（仅显示一次）</p>
            <div v-for="grant in agentGrants" :key="grant.id" class="rounded-md border border-border/70 bg-muted/20 p-2.5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-1.5 text-xs font-medium">
                  <Monitor class="size-3.5 text-muted-foreground" /> {{ grant.name }}
                  <Badge variant="muted">{{ grant.scopes.join(', ') }}</Badge>
                </div>
                <Button variant="outline" size="sm" @click="copyToken(grant.token)"><Copy class="size-3.5" /> 复制</Button>
              </div>
              <code class="mt-2 block break-all rounded bg-background px-2 py-1.5 text-2xs text-muted-foreground">{{ grant.token }}</code>
            </div>
            <p v-if="copyStatus === 'copied'" role="status" class="text-xs text-success-foreground">已复制 token</p>
            <div v-if="copyStatus === 'manual'" class="space-y-2">
              <Label for="manual-setup-token">自动复制失败，请手动复制已选中的 token。</Label>
              <div class="flex flex-wrap gap-2">
                <input id="manual-setup-token" ref="manualCopyInput" :value="copiedToken ?? ''" readonly autocomplete="off" class="min-w-0 flex-1 rounded-md border border-input bg-background px-3 py-2 text-sm" />
                <Button variant="outline" size="sm" @click="copyStatus = 'idle'">隐藏 token</Button>
              </div>
            </div>
          </div>
          <p v-else class="text-xs text-muted-foreground">本次只创建了 Web 控制台客户端。</p>
          <div class="flex flex-wrap gap-2 pt-1">
            <Button @click="enterConsole"><ArrowRight class="size-4" /> 进入控制台</Button>
          </div>
        </CardContent>
      </Card>
    </template>

    <form v-else class="space-y-4" @submit.prevent="submit">
      <Card>
        <CardHeader>
          <CardTitle>首次设置口令</CardTitle>
          <CardDescription>
            口令来自应用启动日志，或数据卷中的 <code class="rounded bg-muted px-1">/data/setup-token</code>。也可在部署时用
            <code class="rounded bg-muted px-1">GC_SETUP_TOKEN</code> 预先指定。
          </CardDescription>
        </CardHeader>
        <CardContent class="space-y-3">
          <div class="rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-2xs text-muted-foreground">
            <p class="font-medium text-foreground">找不到口令？</p>
            <p class="mt-0.5">查看日志：<code class="rounded bg-background px-1">docker compose -f deploy/compose.quick.yaml logs app | grep -i 设置口令</code></p>
            <p class="mt-0.5">或读取文件：<code class="rounded bg-background px-1">docker compose -f deploy/compose.quick.yaml exec app cat /data/setup-token</code></p>
          </div>
          <p v-if="!setupTokenReady" class="flex items-start gap-1.5 text-xs text-warning-foreground">
            <TriangleAlert class="mt-0.5 size-3.5 shrink-0" /> 未检测到可用的一次性设置口令。请确认容器已启动并检查启动日志；若已通过 GC_SETUP_TOKEN 指定可忽略此提示。
          </p>
          <div class="space-y-1.5">
            <Label for="setup-token">设置口令</Label>
            <Input id="setup-token" v-model="tokenInput" type="password" placeholder="粘贴首次设置口令" autocomplete="off" />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>要创建的客户端</CardTitle>
          <CardDescription>默认创建 Web 控制台与外部 Agent；可改名或取消不需要的客户端，但必须保留 Web 控制台。</CardDescription>
        </CardHeader>
        <CardContent class="space-y-3">
          <div v-for="draft in drafts" :key="draft.key" class="rounded-md border border-border/70 px-2.5 py-2.5">
            <div class="flex flex-wrap items-center gap-2">
              <input
                :id="`setup-client-${draft.key}`"
                v-model="draft.enabled"
                type="checkbox"
                :disabled="draft.required"
                class="size-4 rounded border-border accent-primary disabled:opacity-50"
              />
              <Monitor class="size-4 text-muted-foreground" />
              <div class="min-w-0 flex-1">
                <Label :for="`setup-client-${draft.key}`" class="mb-0 text-foreground">
                  {{ draft.required ? 'Web 控制台（必需）' : '外部 Agent（可取消）' }}
                </Label>
              </div>
              <div class="flex flex-wrap gap-1">
                <Badge v-for="scope in draft.scopes" :key="scope" variant="muted">{{ scope }}</Badge>
              </div>
            </div>
            <div class="mt-2">
              <Label :for="`setup-client-name-${draft.key}`">客户端名称</Label>
              <Input :id="`setup-client-name-${draft.key}`" v-model="draft.name" :disabled="!draft.enabled" :max="64" />
            </div>
          </div>
        </CardContent>
      </Card>

      <div class="space-y-2">
        <p v-if="submitError" role="alert" class="flex items-start gap-1.5 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          <TriangleAlert class="mt-0.5 size-3.5 shrink-0" /> {{ submitError }}
        </p>
        <div class="flex flex-wrap items-center gap-2">
          <Button type="submit" :disabled="phase === 'submitting' || !tokenInput.trim()">
            <RefreshCw v-if="phase === 'submitting'" class="size-4 animate-spin" />
            <KeyRound v-else class="size-4" />
            {{ phase === 'submitting' ? '正在创建…' : '完成设置' }}
          </Button>
          <span class="text-2xs text-muted-foreground">设置成功后此入口将关闭，请先确认已保存 token。</span>
        </div>
      </div>
    </form>
  </div>
</template>
