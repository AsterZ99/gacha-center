// 首次设置（D4 快速安装）：一次性设置口令 → 创建初始 API 客户端与明文 token（只显示一次）。
//
// 契约：
//   · GET  /api/v1/setup/status   （public）→ 是否仍需设置
//   · POST /api/v1/setup/complete （public；受一次性设置口令保护）→ 创建初始客户端并返回明文 token
//   · 设置完成后入口关闭：只要已有客户端或已写完成标记，再次调用返回 409。
//
// 与既有约束一致：token 只存 sha256（api-clients 仓库），明文只在创建响应出现一次。
import { z } from 'zod';
import { SCOPE_VALUES, scopeSchema } from './m2.ts';

export const SETUP_MAX_CLIENTS = 5;

/** 首次设置要创建的客户端（名称 + 权限 scope；scope 去重由路由层归一）。 */
export const setupClientRequestSchema = z.object({
  name: z.string().trim().min(1).max(64),
  scopes: z.array(scopeSchema).min(1).max(SCOPE_VALUES.length),
});
export type SetupClientRequest = z.infer<typeof setupClientRequestSchema>;

export const setupCompleteRequestSchema = z.object({
  /** 一次性设置口令（来自 GC_SETUP_TOKEN 或首次启动时写入 DATA_DIR/setup-token 的口令） */
  setupToken: z.string().min(8).max(256),
  /** 一次创建 1–5 个客户端（例如 Web 控制台 + 外部 Agent） */
  clients: z.array(setupClientRequestSchema).min(1).max(SETUP_MAX_CLIENTS),
});
export type SetupCompleteRequest = z.infer<typeof setupCompleteRequestSchema>;

/** 已创建的客户端 + **仅本次返回**的明文 token。 */
export const setupClientGrantedSchema = z.object({
  /** api_clients.id 是随机生成的字符串（token 只存 sha256；明文仅本次返回一次） */
  id: z.string().min(1),
  name: z.string(),
  scopes: z.array(scopeSchema),
  token: z.string().min(1),
});
export type SetupClientGranted = z.infer<typeof setupClientGrantedSchema>;

export const setupStatusResponseSchema = z.object({
  /** true = 尚未完成首次设置（没有 API 客户端且未写完成标记） */
  needsSetup: z.boolean(),
  /** true = 本机已有一份可用的一次性设置口令（env 或 DATA_DIR/setup-token） */
  setupTokenReady: z.boolean(),
});
export type SetupStatusResponse = z.infer<typeof setupStatusResponseSchema>;

export const setupCompleteResponseSchema = z.object({
  completed: z.literal(true),
  clients: z.array(setupClientGrantedSchema).min(1).max(SETUP_MAX_CLIENTS),
});
export type SetupCompleteResponse = z.infer<typeof setupCompleteResponseSchema>;
