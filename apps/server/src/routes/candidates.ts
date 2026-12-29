// Agent 候选排期路由（M5）：POST 录入候选 + GET 列表/详情（人工核对在后续 Web/审核接口）。
import type { FastifyInstance } from 'fastify';
import {
  candidateCreateSchema, candidateDtoSchema, candidateListQuerySchema, candidateListResponseSchema,
  candidateReviewBodySchema, candidateReviewResponseSchema, errorResponseSchema, formatRfc3339,
  type CandidateDto,
} from '@gacha-center/shared';
import { CandidateWriteAmbiguousError, type CandidateRow, type ReviewOutcome } from '@gacha-center/database';
import { requireScope } from '../auth.ts';
import { withIdempotency, type IdempotencyStore } from '../idempotency.ts';
import { validationIssues } from '../validation.ts';

export interface CandidateRouteDeps {
  createCandidate?: (input: {
    gameServerId: string; kind: string; title: string; subtitle: string | null;
    startsAt: number | null; endsAt: number | null;
    startsConfidence: string; endsConfidence: string;
    sourceUrl: string; sourceLabel: string; sourceTrust: string;
    evidence: string | null; targetEventId: number | null; createdByClient: string | null;
    sourceKey: string | null; sourceNamespace: string | null; sourceNoticeId: string | null; sourceItemId: string | null;
  }) => Promise<{ row: CandidateRow; created: boolean; serverNotFound?: boolean; targetNotFound?: boolean; targetMismatch?: boolean }>;
  listCandidates?: (input: { status?: string; limit?: number }) => Promise<CandidateRow[]>;
  countCandidates?: (input: { status?: string }) => Promise<number>;
  getCandidate?: (id: number) => Promise<CandidateRow | null>;
  reviewCandidate?: (input: { id: number; action: 'confirm' | 'reject'; reviewer: string; note?: string | null; now: number; expectedTargetVersion?: number | null }) => Promise<ReviewOutcome>;
  idempotency?: IdempotencyStore;
  now?: () => number;
}

const TZ = 'Asia/Shanghai';
const rfc = (ms: number | null): string | null => (ms == null ? null : formatRfc3339(new Date(ms), TZ));

function toDto(row: CandidateRow): CandidateDto {
  return candidateDtoSchema.parse({
    id: row.id,
    gameServerId: row.gameServerId,
    kind: row.kind,
    title: row.title,
    subtitle: row.subtitle,
    startsAt: rfc(row.startsAt),
    endsAt: rfc(row.endsAt),
    startsConfidence: row.startsConfidence,
    endsConfidence: row.endsConfidence,
    sourceUrl: row.sourceUrl,
    sourceLabel: row.sourceLabel,
    sourceTrust: row.sourceTrust,
    evidence: row.evidence,
    sourceKey: row.sourceKey,
    sourceNamespace: row.sourceNamespace,
    sourceNoticeId: row.sourceNoticeId,
    sourceItemId: row.sourceItemId,
    status: row.status,
    targetEventId: row.targetEventId,
    reviewNote: row.reviewNote,
    reviewedBy: row.reviewedBy,
    reviewedAt: rfc(row.reviewedAt),
    targetEvent: row.targetEvent == null ? null : {
      id: row.targetEvent.id,
      title: row.targetEvent.title,
      startsAt: rfc(row.targetEvent.startsAt),
      endsAt: rfc(row.targetEvent.endsAt),
      startsConfidence: row.targetEvent.startsConfidence,
      endsConfidence: row.targetEvent.endsConfidence,
      status: row.targetEvent.status,
      updatedAt: rfc(row.targetEvent.updatedAt)!,
      version: row.targetEvent.version,
    },
    createdAt: rfc(row.createdAt)!,
    updatedAt: rfc(row.updatedAt)!,
  });
}

export function registerCandidateRoutes(app: FastifyInstance, deps: CandidateRouteDeps): void {
  const now = deps.now ?? (() => Date.now());
  const idempotency = deps.idempotency;

  app.get('/api/v1/event-candidates', { preHandler: [requireScope('read')] }, async (request, reply) => {
    if (!deps.listCandidates) {
      return reply.code(503).send(errorResponseSchema.parse({ error: 'dependency_unavailable', message: '候选仓库尚未接入' }));
    }
    const parsed = candidateListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send(errorResponseSchema.parse({
        error: 'validation_failed', message: '查询参数不合法', details: validationIssues(parsed.error.issues),
      }));
    }
    const filters = { status: parsed.data.status };
    const rows = await deps.listCandidates({ ...filters, limit: parsed.data.limit });
    const total = deps.countCandidates ? await deps.countCandidates(filters) : rows.length;
    return candidateListResponseSchema.parse({
      generatedAt: formatRfc3339(new Date(now()), TZ),
      total,
      hasMore: total > rows.length,
      items: rows.map(toDto),
    });
  });

  app.get('/api/v1/event-candidates/:id', { preHandler: [requireScope('read')] }, async (request, reply) => {
    if (!deps.getCandidate) {
      return reply.code(503).send(errorResponseSchema.parse({ error: 'dependency_unavailable', message: '候选仓库尚未接入' }));
    }
    const id = Number((request.params as { id: string }).id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send(errorResponseSchema.parse({ error: 'validation_failed', message: 'id 非法' }));
    }
    const row = await deps.getCandidate(id);
    if (!row) return reply.code(404).send(errorResponseSchema.parse({ error: 'not_found', message: '候选不存在' }));
    return toDto(row);
  });

  app.post('/api/v1/event-candidates', { preHandler: [requireScope('write')] }, async (request, reply) =>
    withIdempotency(request, reply, idempotency, async () => {
      if (!deps.createCandidate) {
        return { statusCode: 503, body: errorResponseSchema.parse({ error: 'dependency_unavailable', message: '候选仓库尚未接入' }) };
      }
      const parsed = candidateCreateSchema.safeParse(request.body);
      if (!parsed.success) {
        return { statusCode: 400, body: errorResponseSchema.parse({
          error: 'validation_failed', message: '候选参数不合法', details: validationIssues(parsed.error.issues),
        }) };
      }
      const v = parsed.data;
      const clientId = (request as { auth?: { clientId?: string } }).auth?.clientId ?? null;
      let result;
      try {
        result = await deps.createCandidate({
          gameServerId: v.gameServerId,
          kind: v.kind,
          title: v.title,
          subtitle: v.subtitle ?? null,
          startsAt: v.startsAt == null ? null : Date.parse(v.startsAt),
          endsAt: v.endsAt == null ? null : Date.parse(v.endsAt),
          startsConfidence: v.startsConfidence,
          endsConfidence: v.endsConfidence,
          sourceUrl: v.sourceUrl,
          sourceLabel: v.sourceLabel,
          sourceTrust: v.sourceTrust,
          evidence: v.evidence ?? null,
          targetEventId: v.targetEventId ?? null,
          createdByClient: clientId,
          sourceKey: v.sourceKey ?? null,
          sourceNamespace: v.sourceNamespace ?? null,
          sourceNoticeId: v.sourceNoticeId ?? null,
          sourceItemId: v.sourceItemId ?? null,
        });
      } catch (error) {
        // 写入/回读阶段异常可能已提交：抛给 withIdempotency → 进入 unknown（同 key 重试 409），
        // 不能返回 503 让同 key 再执行一次（复审反例）。
        if (error instanceof CandidateWriteAmbiguousError) throw error;
        request.log.error(error);
        return { statusCode: 503, body: errorResponseSchema.parse({ error: 'dependency_unavailable', message: '候选写入失败' }) };
      }
      if (result.serverNotFound) {
        return { statusCode: 404, body: errorResponseSchema.parse({ error: 'not_found', message: '区服不存在或未启用' }) };
      }
      if (result.targetNotFound) {
        return { statusCode: 404, body: errorResponseSchema.parse({ error: 'not_found', message: '目标事件不存在' }) };
      }
      if (result.targetMismatch) {
        return { statusCode: 422, body: errorResponseSchema.parse({ error: 'target_mismatch', message: '目标事件与候选的区服/类型不一致' }) };
      }
      return { statusCode: result.created ? 201 : 200, body: toDto(result.row) };
    }));


  for (const action of ['confirm', 'reject'] as const) {
    app.post(`/api/v1/event-candidates/:id/${action}`, { preHandler: [requireScope('review')] }, async (request, reply) => {
      if (!deps.reviewCandidate) {
        return reply.code(503).send(errorResponseSchema.parse({ error: 'dependency_unavailable', message: '审核仓库尚未接入' }));
      }
      const id = Number((request.params as { id: string }).id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send(errorResponseSchema.parse({ error: 'validation_failed', message: 'id 非法' }));
      }
      const parsed = candidateReviewBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send(errorResponseSchema.parse({
          error: 'validation_failed', message: '审核参数不合法', details: validationIssues(parsed.error.issues),
        }));
      }
      const current = deps.getCandidate ? await deps.getCandidate(id) : null;
      if (action === 'confirm' && current?.targetEventId != null && !parsed.data.expectedTargetVersion) {
        return reply.code(400).send(errorResponseSchema.parse({
          error: 'target_version_required', message: '改期确认必须携带审核时看到的目标版本（expectedTargetVersion）',
        }));
      }
      const auth = (request as { auth?: { clientId?: string } }).auth;
      const outcome = await deps.reviewCandidate({
        id, action, reviewer: auth?.clientId ?? 'unknown', note: parsed.data.note ?? null, now: now(),
        expectedTargetVersion: parsed.data.expectedTargetVersion ?? null,
      });
      if (outcome.kind === 'not_found') return reply.code(404).send(errorResponseSchema.parse({ error: 'not_found', message: '候选不存在' }));
      if (outcome.kind === 'conflict') return reply.code(409).send(errorResponseSchema.parse({ error: 'review_conflict', message: `候选状态为 ${outcome.status}，不可重复审核` }));
      if (outcome.kind === 'matched_existing') {
        return reply.code(409).send(errorResponseSchema.parse({
          error: 'matched_existing', message: `已有匹配的正式事件 #${outcome.eventId}，请改走改期流程`,
          details: { eventId: outcome.eventId, title: outcome.title },
        }));
      }
      if (outcome.kind === 'identity_ambiguous') {
        return reply.code(409).send(errorResponseSchema.parse({
          error: 'identity_ambiguous', message: '该候选可能匹配多条正式排期，已保留待核对；请人工确认目标',
          details: { eventIds: outcome.eventIds },
        }));
      }
      if (outcome.kind === 'identity_required') {
        return reply.code(422).send(errorResponseSchema.parse({
          error: 'identity_required', message: '新活动确认需要可靠身份：稳定三件套，或 sourceKey + 完整开始/结束窗口',
        }));
      }
      if (outcome.kind === 'identity_busy') {
        return reply.code(409).send(errorResponseSchema.parse({ error: 'identity_busy', message: '同一活动的另一次确认正在进行，请稍后重试' }));
      }
      if (outcome.kind === 'target_missing') return reply.code(404).send(errorResponseSchema.parse({ error: 'target_not_found', message: '目标事件不存在' }));
      if (outcome.kind === 'target_mismatch') return reply.code(422).send(errorResponseSchema.parse({ error: 'target_mismatch', message: '目标事件与候选区服/类型不一致' }));
      if (outcome.kind === 'invalid_time') return reply.code(422).send(errorResponseSchema.parse({ error: 'invalid_time', message: outcome.message }));
      if (outcome.kind === 'version_required') {
        return reply.code(400).send(errorResponseSchema.parse({
          error: 'target_version_required', message: '改期确认必须携带审核时看到的目标版本（expectedTargetVersion）',
        }));
      }
      if (outcome.kind === 'target_changed') {
        return reply.code(409).send(errorResponseSchema.parse({
          error: 'target_changed', message: '正式排期已被更新；请刷新候选与目标差异后再确认',
          details: { currentUpdatedAt: outcome.currentUpdatedAt },
        }));
      }
      const event = action === 'confirm' && outcome.event != null
        ? { ...outcome.event, startsAt: rfc(outcome.event.startsAt), endsAt: rfc(outcome.event.endsAt), updatedAt: rfc(outcome.event.updatedAt)! }
        : null;
      return reply.code(200).send(candidateReviewResponseSchema.parse({ candidate: toDto(outcome.candidate), event }));
    });
  }
}
