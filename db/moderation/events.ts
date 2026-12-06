/**
 * Append-only moderation_events writes (recordModerationEvent and the batch statements).
 *
 * Part of the moderation layer split out of the former db/moderation.ts
 * (behaviour unchanged). Public API: import from "../moderation".
 */
import type { D1PreparedStatement } from "cloudflare:workers";
import { localModerator } from "./shared";
import type { ModerationD1 } from "./shared";
import type { ModerationEvent, Reviewer } from "./types";

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

/** Minimal reviewer identity the event recorder needs (id, display name, role). */
export type ReviewerAttribution = {
  id: number;
  displayName: string;
  role: string;
};
export type ModerationEventInput = Omit<
  ModerationEvent,
  "id" | "actor" | "createdAt" | "reviewerId" | "actorRole" | "recused" | "escalated" | "secondReviewerId" | "appealId"
> & {
  reviewer?: Reviewer | ReviewerAttribution | null;
  /** Free-text actor override for events recorded outside the reviewer
   * workflow (e.g. a contributor's own pending-record edit). Defaults to the
   * reviewer display name, then the fixed "Local moderator" actor. */
  actor?: string;
  recused?: boolean;
  escalated?: boolean;
  secondReviewerId?: number | null;
  appealId?: number | null;
};
/**
 * Public recorder for the append-only audit trail. `db/appeals.ts` and other
 * moderation-adjacent modules reuse it so every moderation action lands in
 * `moderation_events` through the same immutable path.
 */
export async function recordModerationEvent(
  d1: ModerationD1,
  event: ModerationEventInput,
): Promise<ModerationEvent> {
  return createModerationEvent(d1, event);
}
/**
 * Statement builder for the append-only audit event. Kept as the single source
 * of the INSERT ... RETURNING SQL so decision batches can include the event
 * atomically (P1-2) instead of awaiting a second write after the entity
 * UPDATE. `createdAt` is fixed at build time, same as the old createModerationEvent.
 */
export function buildModerationEventStatement(
  d1: ModerationD1,
  event: ModerationEventInput,
): D1PreparedStatement {
  const createdAt = new Date().toISOString();
  return d1
    .prepare(
      `INSERT INTO moderation_events (entity, entity_id, previous_status, new_status, action, reason_code, note, actor, reviewer_id, actor_role, recused, escalated, second_reviewer_id, appeal_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id, entity, entity_id AS entityId, previous_status AS previousStatus, new_status AS newStatus, action, reason_code AS reasonCode, note, actor, reviewer_id AS reviewerId, actor_role AS actorRole, recused, escalated, second_reviewer_id AS secondReviewerId, appeal_id AS appealId, created_at AS createdAt`,
    )
    .bind(
      event.entity,
      event.entityId,
      event.previousStatus,
      event.newStatus,
      event.action,
      event.reasonCode,
      event.note,
      event.actor ?? event.reviewer?.displayName ?? localModerator,
      event.reviewer?.id ?? null,
      event.reviewer?.role ?? null,
      event.recused ? 1 : 0,
      event.escalated ? 1 : 0,
      event.secondReviewerId ?? null,
      event.appealId ?? null,
      createdAt,
    );
}
/**
 * Guarded audit-event INSERT for decision batches (P1-2 atomic write path).
 * Same columns as buildModerationEventStatement, but the row is built with
 * `INSERT ... SELECT ... WHERE EXISTS` so the event only lands when the
 * entity's row already carries the decision's `expectedStatus` — i.e. the
 * UPDATE that ran just before this statement in the same batch actually
 * applied. A double-moderation race (UPDATE matched 0 rows) leaves the
 * EXISTS check on the pre-decision status and no event is recorded.
 */
export function buildGuardedEventStatement(
  d1: ModerationD1,
  event: ModerationEventInput,
  guardTable: string,
  guardId: number,
  expectedStatus: string,
  extraGuard?: { sql: string; binds: (string | number | null)[] },
): D1PreparedStatement {
  const createdAt = new Date().toISOString();
  return d1
    .prepare(
      `INSERT INTO moderation_events (entity, entity_id, previous_status, new_status, action, reason_code, note, actor, reviewer_id, actor_role, recused, escalated, second_reviewer_id, appeal_id, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM ${guardTable} WHERE id = ? AND status = ?${extraGuard ? ` ${extraGuard.sql}` : ""})
       RETURNING id, entity, entity_id AS entityId, previous_status AS previousStatus, new_status AS newStatus, action, reason_code AS reasonCode, note, actor, reviewer_id AS reviewerId, actor_role AS actorRole, recused, escalated, second_reviewer_id AS secondReviewerId, appeal_id AS appealId, created_at AS createdAt`,
    )
    .bind(
      event.entity,
      event.entityId,
      event.previousStatus,
      event.newStatus,
      event.action,
      event.reasonCode,
      event.note,
      event.actor ?? event.reviewer?.displayName ?? localModerator,
      event.reviewer?.id ?? null,
      event.reviewer?.role ?? null,
      event.recused ? 1 : 0,
      event.escalated ? 1 : 0,
      event.secondReviewerId ?? null,
      event.appealId ?? null,
      createdAt,
      guardId,
      expectedStatus,
      ...(extraGuard?.binds ?? []),
    );
}
export async function createModerationEvent(
  d1: ModerationD1,
  event: ModerationEventInput,
): Promise<ModerationEvent> {
  const result = await buildModerationEventStatement(d1, event).first<ModerationEvent>();
  if (!result) throw new Error("Moderation event could not be recorded");
  return result;
}
