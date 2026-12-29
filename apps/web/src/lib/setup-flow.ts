// 首次设置流程的纯逻辑（不依赖 Vue/DOM，便于 node:test 直接覆盖）：
//   · 默认客户端草稿（Web 控制台 + 外部 Agent）与提交前的校验；
//   · 错误码 → 中文提示；
//   · 路由/状态决策（进入设置页前查 status、以及设置页内的去留）；
//   · 从完成响应里取出 Web token（写回 auth store）与仅显示一次的 Agent token。
//
// 契约真源在 @gacha-center/shared 的 setup.ts；这里只做前端编排，不重新定义 API。
import type { Scope, SetupClientRequest, SetupClientGranted } from '@gacha-center/shared';

/** Web 控制台默认权限：读写 + 提醒查看/回执 + 候选核对。 */
export const WEB_CLIENT_SCOPES: Scope[] = ['read', 'write', 'reminders', 'review'];
/** 外部 Agent（Hermes）默认权限：只读 + 提醒（由 Agent 负责实际投递）。 */
export const AGENT_CLIENT_SCOPES: Scope[] = ['read', 'reminders'];

export type SetupClientKey = 'web' | 'agent';

/** 设置页上的一个可编辑客户端草稿。 */
export interface SetupClientDraft {
  key: SetupClientKey;
  name: string;
  scopes: Scope[];
  enabled: boolean;
  /** 必需的客户端不允许取消勾选（至少保留 Web 控制台，否则网页无法登录）。 */
  required: boolean;
}

/** 新建两个默认客户端：Web 控制台（必需）+ 外部 Agent（可取消）。 */
export function defaultClientDrafts(): SetupClientDraft[] {
  return [
    { key: 'web', name: 'Web 控制台', scopes: [...WEB_CLIENT_SCOPES], enabled: true, required: true },
    { key: 'agent', name: '外部 Agent（Hermes）', scopes: [...AGENT_CLIENT_SCOPES], enabled: true, required: false },
  ];
}

/** 勾选/取消勾选：必需客户端不可被取消。 */
export function toggleDraftEnabled(drafts: SetupClientDraft[], key: SetupClientKey, enabled: boolean): SetupClientDraft[] {
  return drafts.map((draft) => {
    if (draft.key !== key) return draft;
    if (draft.required && !enabled) return draft;
    return { ...draft, enabled };
  });
}

/** 当前会提交的客户端（保持草稿顺序，服务端返回的 grants 与此顺序对应）。 */
export function enabledDrafts(drafts: SetupClientDraft[]): SetupClientDraft[] {
  return drafts.filter((draft) => draft.enabled);
}

/** 构造 POST /api/v1/setup/complete 的 clients 数组。 */
export function buildSetupClients(drafts: SetupClientDraft[]): SetupClientRequest[] {
  return enabledDrafts(drafts).map((draft) => ({ name: draft.name.trim(), scopes: [...draft.scopes] }));
}

/** 提交前校验；返回中文错误串，通过则返回 null。 */
export function validateSetupDrafts(drafts: SetupClientDraft[]): string | null {
  const enabled = enabledDrafts(drafts);
  if (enabled.length === 0) return '请至少保留「Web 控制台」客户端。';
  if (!enabled.some((draft) => draft.key === 'web')) return '必须保留「Web 控制台」，否则网页无法登录。';
  for (const draft of enabled) {
    if (!draft.name.trim()) return '客户端名称不能为空。';
    if (draft.name.trim().length > 64) return '客户端名称不能超过 64 个字符。';
    if (draft.scopes.length === 0) return `${draft.name.trim()} 至少需要一个权限。`;
  }
  return null;
}

/** 设置提交/校验相关错误的形状（与 ApiError 兼容）。 */
export interface SetupErrorLike {
  status?: number;
  code?: string;
  message?: string;
}

/** 错误码 → 面向用户的中文提示（403/409/网络/400 优先按契约码判断）。 */
export function setupErrorMessage(error: SetupErrorLike | null | undefined): string {
  if (!error) return '设置失败，请稍后重试。';
  if (error.code === 'invalid_setup_token' || error.status === 403) {
    return '首次设置口令不正确。请核对应用启动日志里的「设置口令」，或读取数据卷中的 /data/setup-token 后重试。';
  }
  if (error.code === 'setup_already_completed' || error.status === 409) {
    return '首次设置已完成，无需重复设置，正在返回控制台。';
  }
  if (error.status === 0 || error.code === 'network_error') {
    return '无法连接应用服务。请确认容器已启动、端口可访问后重试。';
  }
  if (error.status === 400) {
    return `提交内容不符合要求：${error.message ?? '请检查客户端名称与权限。'}`;
  }
  return error.message ? `设置失败：${error.message}` : '设置失败，请稍后重试。';
}

/** 是否应立即视为「已完成」并把用户送回控制台。 */
export function isAlreadyCompleted(error: SetupErrorLike | null | undefined): boolean {
  return Boolean(error && (error.code === 'setup_already_completed' || error.status === 409));
}

export type BootstrapAction = 'goto-setup' | 'stay';

export interface BootstrapInput {
  hasToken: boolean;
  /** setupStatus() 的结果；null = API 不可达/未取到（不阻塞、不误跳）。 */
  needsSetup: boolean | null;
}

/**
 * 应用启动引导决策：
 *   · 已有 token → 保持现状（继续 verify，不跳设置页）；
 *   · 没有 token + needsSetup=true → 跳 /setup；
 *   · 没有 token + needsSetup=false → 保持现状（沿用「到设置页粘贴 token」）；
 *   · 查询失败（null）→ 保持现状，绝不因网络问题误跳。
 */
export function bootstrapAction(input: BootstrapInput): BootstrapAction {
  if (input.hasToken) return 'stay';
  return input.needsSetup === true ? 'goto-setup' : 'stay';
}

export type SetupStatusAction = 'show-form' | 'redirect-home' | 'show-error';

export type SetupStatusResult = { ok: true; needsSetup: boolean } | { ok: false };

/** 设置页进入后根据 status 决定：显示表单 / 已完成回首页 / 展示错误。 */
export function setupStatusAction(result: SetupStatusResult): SetupStatusAction {
  if (!result.ok) return 'show-error';
  return result.needsSetup ? 'show-form' : 'redirect-home';
}

/** 完成响应中的客户端（直接复用 shared 的契约类型，避免字段漂移）。 */
export type GrantedClientLike = SetupClientGranted;

export interface SplitGrants {
  /** 写入 auth store 的 Web 明文 token；取不到则为 null。 */
  webToken: string | null;
  /** 仅显示一次、供用户复制配置到 Agent 的其余客户端。 */
  agentGrants: GrantedClientLike[];
}

/**
 * 从完成响应里拆分 Web / Agent token。
 * 约定：请求 clients 由 enabledDrafts() 顺序生成，服务端按同一顺序返回 grants，
 * 因此用 Web 草稿在启用列表中的下标定位 Web grant，其余即为 Agent 等客户端。
 */
export function splitGrantedClients(granted: GrantedClientLike[], drafts: SetupClientDraft[]): SplitGrants {
  const enabled = enabledDrafts(drafts);
  const webIndex = enabled.findIndex((draft) => draft.key === 'web');
  return {
    webToken: webIndex >= 0 ? (granted[webIndex]?.token ?? null) : null,
    agentGrants: granted.filter((_, index) => index !== webIndex),
  };
}
