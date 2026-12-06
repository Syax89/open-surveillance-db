/**
 * Read-only history views: correction history per camera and public record revisions.
 *
 * Part of the moderation layer split out of the former db/moderation.ts
 * (behaviour unchanged). Public API: import from "../moderation".
 */
import { getModerationD1 } from "./shared";
import type { ModerationEvent } from "./types";

/**
 * One correction request in a record's private request history (H1,
 * t_69891619). Unlike the queue row (`PendingCorrectionRequest`) it carries
 * the resolution timestamp and the append-only decision trail for that
 * request, so a moderator can see the full life of every request on a
 * record without leaving the local dashboard.
 */
export type CorrectionHistoryRequest = {
  id: number;
  cameraId: number | null;
  issueType: string;
  message: string;
  contact: string | null;
  status: string;
  outcome: string | null;
  createdAt: string;
  resolvedAt: string | null;
  events: ModerationEvent[];
};
export type CorrectionHistory = {
  camera: { id: number; title: string; status: string } | null;
  requests: CorrectionHistoryRequest[];
};
/**
 * Private per-record correction history for the local moderation dashboard
 * (docs/FUTURE_ROADMAP.md Horizon 1 — "a local way to associate a
 * correction request with a record outcome").
 *
 * Returns every request linked to the record — pending and resolved — with
 * the request's own decision events (approve/reject/associate/escalate from
 * the append-only trail), oldest event first. The events are fetched in one
 * batched query (no N+1) and grouped in memory.
 *
 * Privacy boundary: this is a moderator-only read. It never leaves the
 * moderation API (the worker edge gate covers `/api/moderation/*`), so
 * contact details, internal notes and reviewer attribution stay local. The
 * public record page continues to expose only the filtered
 * `listPublicCameraRevisions` projection.
 *
 * A removed record still exists as a `cameras` row (`status = 'removed'`),
 * so its history stays visible to moderators; a record deleted from the
 * table (corrections then carry `camera_id = NULL` via the FK's SET NULL)
 * answers `camera: null`.
 */
export async function listCorrectionHistoryForCamera(
  cameraId: number,
): Promise<CorrectionHistory> {
  const d1 = await getModerationD1();
  const camera = await d1
    .prepare("SELECT id, title, status FROM cameras WHERE id = ?")
    .bind(cameraId)
    .first<{ id: number; title: string; status: string }>();
  if (!camera) return { camera: null, requests: [] };

  // Newest first; capped so the events IN (...) clause stays well under the
  // SQLite variable limit even before chunking.
  const requests = await d1
    .prepare(
      "SELECT id, camera_id AS cameraId, issue_type AS issueType, message, contact, status, outcome, created_at AS createdAt, resolved_at AS resolvedAt FROM correction_requests WHERE camera_id = ? ORDER BY created_at DESC, id DESC LIMIT 200",
    )
    .bind(cameraId)
    .all<Omit<CorrectionHistoryRequest, "events">>();

  const ids = requests.results.map((request) => request.id);
  const eventsByRequest = new Map<number, ModerationEvent[]>();
  for (let offset = 0; offset < ids.length; offset += 100) {
    const chunk = ids.slice(offset, offset + 100);
    const placeholders = chunk.map(() => "?").join(", ");
    const events = await d1
      .prepare(
        `SELECT id, entity, entity_id AS entityId, previous_status AS previousStatus, new_status AS newStatus, action, reason_code AS reasonCode, note, actor, reviewer_id AS reviewerId, actor_role AS actorRole, recused, escalated, second_reviewer_id AS secondReviewerId, appeal_id AS appealId, created_at AS createdAt FROM moderation_events WHERE entity = 'correction' AND entity_id IN (${placeholders}) ORDER BY created_at ASC, id ASC`,
      )
      .bind(...chunk)
      .all<ModerationEvent>();
    for (const event of events.results) {
      const list = eventsByRequest.get(event.entityId);
      if (list) list.push(event);
      else eventsByRequest.set(event.entityId, [event]);
    }
  }

  return {
    camera,
    requests: requests.results.map((request) => ({
      ...request,
      events: eventsByRequest.get(request.id) ?? [],
    })),
  };
}
export type PublicCameraRevision = {
  id: number;
  entityId: number;
  previousStatus: string;
  newStatus: string;
  action: string;
  createdAt: string;
};
/**
 * Actions that change the public record lifecycle. Internal workflow events —
 * recusals, escalations, second-review intents, appeal filings/decisions —
 * never appear in the public revision history even though they are stored in
 * the same append-only table.
 */
const PUBLIC_LIFECYCLE_ACTIONS = new Set([
  "approve",
  "reject",
  "hide",
  "mark-stale",
  "reverify",
  "marked-stale",
  "removed",
  "corrected",
]);
/**
 * Reviewed public change summary for a camera record: the lifecycle
 * transitions a moderator applied (approved, marked stale, re-verified,
 * removed), oldest first. This is the public revision history described in
 * docs/FUTURE_ROADMAP.md (Horizon 1). It deliberately projects only
 * non-identifying fields: the private audit columns (actor, note,
 * reason_code) never leave this boundary, so contributor and moderator
 * identities and internal notes are never published. Internal workflow
 * actions (recusals, escalations, appeals) are filtered out even though they
 * live in the same audit table.
 */
export async function listPublicCameraRevisions(cameraId: number): Promise<PublicCameraRevision[]> {
  const d1 = await getModerationD1();
  const result = await d1
    .prepare(
      // recused = 0 and a real status change: recusals and first-review
      // intents reuse lifecycle action names (approve/reject/hide…) with
      // previous_status = new_status and must never surface publicly. The
      // `corrected` outcome is the one public revision that keeps its status.
      "SELECT id, entity_id AS entityId, previous_status AS previousStatus, new_status AS newStatus, action, created_at AS createdAt FROM moderation_events WHERE entity = 'camera' AND entity_id = ? AND recused = 0 AND (previous_status != new_status OR action = 'corrected') ORDER BY created_at ASC, id ASC",
    )
    .bind(cameraId)
    .all<PublicCameraRevision>();
  return result.results.filter((event) => PUBLIC_LIFECYCLE_ACTIONS.has(event.action));
}
