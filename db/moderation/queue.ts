/**
 * Moderation queue items: sensitivity, get-or-create, state transitions (ADR 0009).
 *
 * Part of the moderation layer split out of the former db/moderation.ts
 * (behaviour unchanged). Public API: import from "../moderation".
 */
import type { D1PreparedStatement } from "cloudflare:workers";
import { COMMUNITY_PRIVACY_HIDDEN_ACTION, COMMUNITY_PRIVACY_QUEUED_ACTION, lastModeratorVerdictSql } from "./community-review";
import { findOpenQueueItem, getModerationD1, maxSensitivity, queueJoin, queueSelect } from "./shared";
import type { ModerationD1 } from "./shared";
import type { ModerationContext, ModerationEntity, ModerationQueueItem, QueueSensitivity, QueueState } from "./types";

/**
 * Reopens an entity's moderation queue item after an upheld appeal (the old
 * row is `closed`, so the partial unique index permits a fresh open row).
 * The reopened item returns to `queued` for a fresh decision by a different
 * reviewer.
 */
export async function reopenQueueForItem(
  entity: ModerationEntity,
  entityId: number,
): Promise<ModerationQueueItem> {
  const d1 = await getModerationD1();
  return getOrCreateQueueItem(d1, entity, entityId, {});
}
/** Correction issue types that are privacy/legal takedown or abuse reports (db/corrections.ts whitelist). */
const SENSITIVE_CORRECTION_ISSUE_TYPES = ["removal", "abuse"] as const;
/**
 * Is there at least one OTHER active reviewer who could give the second
 * review? Without one the two-person rule cannot be satisfied and would leave
 * the item stuck forever, so the first decision is final (owner 2026-11).
 */
export async function hasOtherActiveReviewer(d1: ModerationD1, reviewerId: number | null): Promise<boolean> {
  const row = await d1
    .prepare("SELECT 1 AS found FROM reviewers WHERE active = 1 AND id != ? LIMIT 1")
    .bind(reviewerId ?? -1)
    .first<{ found: number }>();
  return row !== null;
}
/**
 * Server-side sensitivity floor for a queue item (ADR 0009 §4 two-person
 * review). The deciding moderator used to choose `sensitivity` /
 * `requiresSecondReview` in the request body, so the two-person rule was
 * opt-in by the very person it is meant to check. The floor is derived from
 * the item itself and can never be lowered by the client (a client value
 * may only raise it):
 *
 *   - correction: a `removal` / `abuse` report (privacy/legal takedown or
 *     abuse) → `urgent`;
 *   - camera: an open `removal` / `abuse` report on the record → `urgent`;
 *     a community `privacy` flag on the record, or a community privacy
 *     hide / queued privacy flag not yet judged by a moderator (the flag
 *     rows are consumed by the hide, the ledger is not) → `sensitive`;
 *   - camera_edit: the target camera's floor (same signals).
 */
async function deriveQueueSensitivity(
  d1: ModerationD1,
  entity: ModerationEntity,
  entityId: number,
): Promise<QueueSensitivity> {
  const issueList = SENSITIVE_CORRECTION_ISSUE_TYPES.map((type) => `'${type}'`).join(", ");
  if (entity === "correction") {
    const row = await d1
      .prepare(`SELECT 1 AS hit FROM correction_requests WHERE id = ? AND issue_type IN (${issueList})`)
      .bind(entityId)
      .first<{ hit: number }>();
    return row ? "urgent" : "standard";
  }
  let cameraId: number | null = entityId;
  if (entity === "camera_edit") {
    const request = await d1
      .prepare("SELECT camera_id AS cameraId FROM camera_edit_requests WHERE id = ?")
      .bind(entityId)
      .first<{ cameraId: number | null }>();
    cameraId = request?.cameraId ?? null;
  }
  if (cameraId === null) return "standard";
  const row = await d1
    .prepare(
      `SELECT
         EXISTS (SELECT 1 FROM correction_requests WHERE camera_id = ? AND status = 'pending' AND issue_type IN (${issueList})) AS urgentReport,
         (EXISTS (SELECT 1 FROM camera_community_actions WHERE camera_id = ? AND action_type = 'privacy')
          OR EXISTS (SELECT 1 FROM moderation_events pe WHERE pe.entity = 'camera' AND pe.entity_id = ?
                       AND pe.action IN ('${COMMUNITY_PRIVACY_HIDDEN_ACTION}', '${COMMUNITY_PRIVACY_QUEUED_ACTION}')
                       AND pe.id > ${lastModeratorVerdictSql("pe.entity_id")})) AS privacyFlag`,
    )
    .bind(cameraId, cameraId, cameraId)
    .first<{ urgentReport: number; privacyFlag: number }>();
  if (Number(row?.urgentReport ?? 0) === 1) return "urgent";
  if (Number(row?.privacyFlag ?? 0) === 1) return "sensitive";
  return "standard";
}
export async function getOrCreateQueueItem(
  d1: ModerationD1,
  entity: ModerationEntity,
  entityId: number,
  options: { sensitivity?: ModerationContext["sensitivity"]; assigneeId?: number; requiresSecondReview?: boolean },
): Promise<ModerationQueueItem> {
  // Effective sensitivity = max(server floor, stored row, client request):
  // the client may only upgrade, never downgrade (see deriveQueueSensitivity).
  const derived = await deriveQueueSensitivity(d1, entity, entityId);
  const requested = maxSensitivity(derived, options.sensitivity);

  const existing = await findOpenQueueItem(d1, entity, entityId);
  if (existing) {
    const sensitivity = maxSensitivity(existing.sensitivity, requested);
    const requiresSecondReview =
      existing.requiresSecondReview === 1 || options.requiresSecondReview === true || sensitivity !== "standard" ? 1 : 0;
    if (sensitivity === existing.sensitivity && requiresSecondReview === existing.requiresSecondReview) return existing;
    // Upgrade only: the UPDATE never lowers either column.
    await d1
      .prepare(
        "UPDATE moderation_queue SET sensitivity = ?, requires_second_review = MAX(requires_second_review, ?), updated_at = ? WHERE id = ? AND state != 'closed'",
      )
      .bind(sensitivity, requiresSecondReview, new Date().toISOString(), existing.id)
      .run();
    return (await findOpenQueueItem(d1, entity, entityId)) ?? existing;
  }

  const now = new Date().toISOString();
  const sensitivity = requested;
  const requiresSecondReview =
    options.requiresSecondReview === true || sensitivity !== "standard" ? 1 : 0;
  // SQLite RETURNING cannot reference table aliases, so the fresh row is
  // returned with plain column names; assignee/second reviewer names are
  // NULL for a new queue item and filled by later read-backs.
  const created = await d1
    .prepare(
      `INSERT INTO moderation_queue (entity, entity_id, state, assignee_id, sensitivity, requires_second_review, second_reviewer_id, escalation_reason, created_at, updated_at)
       VALUES (?, ?, 'queued', ?, ?, ?, NULL, NULL, ?, ?)
       RETURNING id, entity, entity_id AS entityId, state, assignee_id AS assigneeId, sensitivity, requires_second_review AS requiresSecondReview, second_reviewer_id AS secondReviewerId, escalation_reason AS escalationReason, created_at AS createdAt, updated_at AS updatedAt, NULL AS assignee, NULL AS secondReviewer`,
    )
    .bind(
      entity,
      entityId,
      options.assigneeId ?? null,
      sensitivity,
      requiresSecondReview,
      now,
      now,
    )
    .first<ModerationQueueItem>();
  if (!created) throw new Error("Moderation queue item could not be created");
  return created;
}
/**
 * Statement builder for the queue state UPDATE. The `AND state != 'closed'`
 * guard mirrors the partial unique index: a closed queue row is never
 * touched again, so a late decision on an already-closed item is a no-op
 * instead of re-opening history (P1-2).
 */
export function buildQueueStateStatement(
  d1: ModerationD1,
  queueId: number,
  state: QueueState,
  extra: { secondReviewerId?: number | null; escalationReason?: string | null } = {},
): D1PreparedStatement {
  const now = new Date().toISOString();
  return d1
    .prepare(
      `UPDATE moderation_queue SET state = ?, updated_at = ?, second_reviewer_id = COALESCE(?, second_reviewer_id), escalation_reason = COALESCE(?, escalation_reason) WHERE id = ? AND state != 'closed'`,
    )
    .bind(
      state,
      now,
      extra.secondReviewerId ?? null,
      extra.escalationReason ?? null,
      queueId,
    );
}
/**
 * Statement builder for the queue readback SELECT (SQLite cannot JOIN inside
 * RETURNING, so the reviewer display names are read back separately).
 */
export function buildQueueReadbackStatement(d1: ModerationD1, queueId: number): D1PreparedStatement {
  return d1
    .prepare(`SELECT ${queueSelect} ${queueJoin} WHERE q.id = ?`)
    .bind(queueId);
}
export async function updateQueueState(
  d1: ModerationD1,
  queueId: number,
  state: QueueState,
  extra: { secondReviewerId?: number | null; escalationReason?: string | null } = {},
): Promise<ModerationQueueItem> {
  const result = (await buildQueueStateStatement(d1, queueId, state, extra).run()) as {
    meta: { changes: number };
  };
  if (result.meta.changes === 0) throw new Error("Moderation queue item could not be updated");
  const updated = await buildQueueReadbackStatement(d1, queueId).first<ModerationQueueItem>();
  if (!updated) throw new Error("Moderation queue item could not be updated");
  return updated;
}
export function synthesizedQueueItem(
  entity: ModerationEntity,
  entityId: number,
  createdAt: string,
): ModerationQueueItem {
  return {
    id: null,
    entity,
    entityId,
    state: "queued",
    assigneeId: null,
    sensitivity: "standard",
    requiresSecondReview: 0,
    secondReviewerId: null,
    escalationReason: null,
    createdAt,
    updatedAt: createdAt,
    assignee: null,
    secondReviewer: null,
  };
}
