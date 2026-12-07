/**
 * Decisions on a proposed camera edit (approve / reject).
 *
 * Part of the moderation layer split out of the former db/moderation.ts
 * (behaviour unchanged). Public API: import from "../moderation".
 */
import type { D1PreparedStatement } from "cloudflare:workers";
import { titleSortKey } from "../../app/lib/title-sort-key";
import { buildGuardedEventStatement, buildModerationEventStatement, createModerationEvent } from "./events";
import { escalationResolverRoles, roleAllowsAction, secondReviewActions } from "./permissions";
import { buildQueueReadbackStatement, buildQueueStateStatement, getOrCreateQueueItem, hasOtherActiveReviewer, synthesizedQueueItem } from "./queue";
import { getModerationD1, getReviewerById, isSelfReview } from "./shared";
import type { D1BatchResult, ModerationD1 } from "./shared";
import type { ModerationContext, ModerationEvent, ModerationQueueItem, ModerationReasonCode, ModerationResult } from "./types";

export type CameraEditModerationAction = "approve" | "reject";
/**
 * Community edit-request decision (ADR 0018 §4, C3). `approve` applies the
 * per-column diff to `cameras` and records `edit_applied`; `reject` discards
 * the diff and records `edit_rejected`. Both close the entity's
 * `moderation_queue` row (entity `camera_edit`, entity_id = the edit-request
 * id) and mark the request terminal. Idempotent: re-approving an approved
 * request (or re-rejecting a rejected one) answers `ok` with the previously
 * recorded event and never re-applies the diff; a cross transition answers
 * `not_found`. The camera's freshness clocks and status are never touched —
 * only the whitelist columns change.
 */
export async function moderateCameraEdit(
  id: number,
  action: CameraEditModerationAction,
  reasonCode: ModerationReasonCode,
  note: string | null,
  context?: ModerationContext,
): Promise<ModerationResult<CameraEditDecisionItem>> {
  const d1 = await getModerationD1();
  if (action !== "approve" && action !== "reject") return { kind: "forbidden" };

  const reviewer = context ? await getReviewerById(d1, context.actorId) : null;
  if (context && !reviewer) return { kind: "actor_not_found" };
  if (reviewer && reviewer.active !== 1) return { kind: "actor_inactive" };
  if (reviewer && !roleAllowsAction(reviewer.role, action)) return { kind: "forbidden" };

  const current = await d1
    .prepare(
      "SELECT id, camera_id AS cameraId, contributor_id AS contributorId, status, proposed_title AS proposedTitle, created_at AS createdAt, updated_at AS updatedAt FROM camera_edit_requests WHERE id = ?",
    )
    .bind(id)
    .first<{ id: number; cameraId: number | null; contributorId: number | null; status: string; proposedTitle: string | null; createdAt: string; updatedAt: string }>();
  if (!current) return { kind: "not_found" };

  const queue = context
    ? await getOrCreateQueueItem(d1, "camera_edit", id, {
        sensitivity: context.sensitivity,
        assigneeId: context.assigneeId,
        requiresSecondReview: context.requiresSecondReview,
      })
    : synthesizedQueueItem("camera_edit", id, current.createdAt);

  if (context && queue.state === "escalated" && !escalationResolverRoles.has(reviewer!.role)) {
    return { kind: "forbidden" };
  }

  // Recusal: record the disclosure, never touch the request or the camera.
  if (context?.recused === true) {
    const event = await createModerationEvent(d1, {
      entity: "camera_edit",
      entityId: id,
      previousStatus: current.status,
      newStatus: current.status,
      action,
      reasonCode,
      note,
      reviewer,
      recused: true,
      escalated: false,
      secondReviewerId: null,
    });
    return { kind: "recused", item: (await loadEditRequestItem(d1, id))!, event, queue };
  }

  // Self-moderation: neither the requester nor the record owner may decide.
  if (reviewer) {
    const cameraOwner = current.cameraId !== null
      ? (await d1
          .prepare("SELECT contributor_id AS contributorId FROM cameras WHERE id = ?")
          .bind(current.cameraId)
          .first<{ contributorId: number | null }>())?.contributorId ?? null
      : null;
    if (await isSelfReview(d1, reviewer, [current.contributorId, cameraOwner])) return { kind: "self_review" };
  }

  // Idempotence: a terminal request re-decided the same way answers ok with
  // the original event — no double apply, no duplicate audit row. A terminal
  // request decided the OTHER way is an invalid transition.
  if (current.status !== "pending") {
    if (current.status === "approved" && action === "approve") {
      const event = await loadLastEditEvent(d1, id, "edit_applied");
      if (event) return { kind: "ok", item: (await loadEditRequestItem(d1, id))!, event, queue };
    }
    if (current.status === "rejected" && action === "reject") {
      const event = await loadLastEditEvent(d1, id, "edit_rejected");
      if (event) return { kind: "ok", item: (await loadEditRequestItem(d1, id))!, event, queue };
    }
    return { kind: "not_found" };
  }

  const needsSecondReview =
    context !== undefined &&
    secondReviewActions.has(action) &&
    (queue.requiresSecondReview === 1 || queue.sensitivity !== "standard") &&
    // Two-person rule needs a second person: with a single active reviewer
    // (owner 2026-11: one-moderator project) the decision is final at once.
    (await hasOtherActiveReviewer(d1, reviewer?.id ?? null));

  if (needsSecondReview && queue.state !== "second_review") {
    // ONE batch: intent event + queue transition + queue readback.
    const results = (await d1.batch([
      buildModerationEventStatement(d1, {
        entity: "camera_edit",
        entityId: id,
        previousStatus: current.status,
        newStatus: current.status,
        action,
        reasonCode,
        note,
        reviewer,
        recused: false,
        escalated: false,
        secondReviewerId: null,
      }),
      buildQueueStateStatement(d1, queue.id!, "second_review"),
      buildQueueReadbackStatement(d1, queue.id!),
    ])) as D1BatchResult[];
    const event = results[0].results?.[0] as ModerationEvent;
    const updatedQueue = (results[2].results?.[0] as ModerationQueueItem | undefined) ?? queue;
    return {
      kind: "second_review_pending",
      item: (await loadEditRequestItem(d1, id))!,
      event,
      queue: updatedQueue,
    };
  }

  let secondReviewerId: number | null = null;
  if (needsSecondReview) {
    const first = await d1
      .prepare(
        "SELECT reviewer_id AS reviewerId FROM moderation_events WHERE entity = ? AND entity_id = ? AND action = ? AND reviewer_id IS NOT NULL ORDER BY id DESC LIMIT 1",
      )
      .bind("camera_edit", id, action)
      .first<{ reviewerId: number }>();
    if (first && first.reviewerId === reviewer!.id) {
      return { kind: "second_review_same_reviewer" };
    }
    secondReviewerId = first?.reviewerId ?? null;
  }

  const nowIso = new Date().toISOString();
  const newStatus = action === "approve" ? "approved" : "rejected";
  const eventAction = action === "approve" ? "edit_applied" : "edit_rejected";

  // ONE batch, in this order (race guard, audit finding): the request UPDATE
  // FIRST — `WHERE status = 'pending'` and, on approve, only while the target
  // camera is still in an editable published status — then [approve only]
  // the camera COALESCE diff, guarded on the request now being approved BY
  // THIS decision (decided_by + decided_at) and the camera still editable,
  // then the decision event under the same guard, then queue close +
  // readback. A concurrent reject/approve or a removal that lands between
  // the pre-reads above and this batch makes the request UPDATE a no-op, so
  // the diff is never applied and no event is recorded (→ not_found).
  // Everything commits atomically.
  const statements: D1PreparedStatement[] = [];
  const editableStatusList = [...PUBLISHED_EDITABLE_CAMERA_STATUSES].map((status) => `'${status}'`).join(", ");
  const decidedBy = reviewer?.id ?? null;
  const decisionGuard = {
    sql: "AND decided_by IS ? AND decided_at = ?",
    binds: [decidedBy, nowIso],
  };

  statements.push(
    d1
      .prepare(
        `UPDATE camera_edit_requests SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'${
          action === "approve"
            ? ` AND EXISTS (SELECT 1 FROM cameras c WHERE c.id = camera_edit_requests.camera_id AND c.status IN (${editableStatusList}))`
            : ""
        }`,
      )
      .bind(newStatus, decidedBy, note, nowIso, nowIso, id),
  );

  if (action === "approve") {
    // The target must still be published-editable at decision time: a camera
    // removed (or re-edited past the queue) while the request sat in the
    // queue must not receive a stale diff. Verify before applying.
    if (current.cameraId === null) return { kind: "not_found" };
    const camera = await d1
      .prepare("SELECT status FROM cameras WHERE id = ?")
      .bind(current.cameraId)
      .first<{ status: string }>();
    if (!camera || !PUBLISHED_EDITABLE_CAMERA_STATUSES.has(camera.status)) {
      return { kind: "not_found" };
    }
    // COALESCE(proposed, current): a NULL proposed column means "unchanged"
    // and keeps the stored value. Only the whitelist columns are touched —
    // status, contributor_id, source, publish_*, freshness clocks stay put.
    // direction re-applies the dome rule (t_1b08fe12) as belt-and-braces:
    // when the FINAL kind (proposed kind, falling back to the stored kind)
    // is a dome, the direction is forced to NULL even if a stale request
    // row carries a proposed value.
    statements.push(
      d1
        .prepare(
          `UPDATE cameras SET
             title = COALESCE((SELECT proposed_title FROM camera_edit_requests WHERE id = ?), title),
             title_sort_key = COALESCE(?, title_sort_key),
             kind = COALESCE((SELECT proposed_kind FROM camera_edit_requests WHERE id = ?), kind),
             address = COALESCE((SELECT proposed_address FROM camera_edit_requests WHERE id = ?), address),
             notes = COALESCE((SELECT proposed_notes FROM camera_edit_requests WHERE id = ?), notes),
             manufacturer = COALESCE((SELECT proposed_manufacturer FROM camera_edit_requests WHERE id = ?), manufacturer),
             observed_on = COALESCE((SELECT proposed_observed_on FROM camera_edit_requests WHERE id = ?), observed_on),
             direction = CASE
               WHEN COALESCE((SELECT proposed_kind FROM camera_edit_requests WHERE id = ?), kind) = 'Fixed dome'
               THEN NULL
               ELSE COALESCE((SELECT proposed_direction FROM camera_edit_requests WHERE id = ?), direction)
             END,
             description = COALESCE((SELECT proposed_description FROM camera_edit_requests WHERE id = ?), description),
             latitude = COALESCE((SELECT proposed_latitude FROM camera_edit_requests WHERE id = ?), latitude),
             longitude = COALESCE((SELECT proposed_longitude FROM camera_edit_requests WHERE id = ?), longitude),
             updated = ?
           WHERE id = ? AND status IN (${editableStatusList})
             AND EXISTS (SELECT 1 FROM camera_edit_requests WHERE id = ? AND camera_id = cameras.id AND status = 'approved' AND decided_by IS ? AND decided_at = ?)`,
        )
        // title_sort_key (migration 0047) is derived in JS from the
        // request's proposed title (read above; immutable once submitted) —
        // NULL keeps the stored key, exactly like the COALESCE on title.
        .bind(id, current.proposedTitle !== null ? titleSortKey(current.proposedTitle) : null, id, id, id, id, id, id, id, id, id, id, nowIso, current.cameraId, id, decidedBy, nowIso),
    );
  }

  const eventIndex = statements.length;
  statements.push(
    buildGuardedEventStatement(
      d1,
      {
        entity: "camera_edit",
        entityId: id,
        previousStatus: "pending",
        newStatus,
        action: eventAction,
        reasonCode,
        note,
        reviewer,
        recused: false,
        escalated: false,
        secondReviewerId,
      },
      "camera_edit_requests",
      id,
      newStatus,
      decisionGuard,
    ),
  );

  let updatedQueue = queue;
  if (context) {
    statements.push(
      buildQueueStateStatement(d1, queue.id!, "closed", {
        secondReviewerId: secondReviewerId ?? (needsSecondReview ? reviewer!.id : null),
      }),
      buildQueueReadbackStatement(d1, queue.id!),
    );
  }

  const results = (await d1.batch(statements)) as D1BatchResult[];
  const event = results[eventIndex].results?.[0] as ModerationEvent | undefined;
  // No event = the guarded request UPDATE matched nothing: a concurrent
  // decision or a camera status change won the race. Nothing was applied.
  if (!event) return { kind: "not_found" };
  if (context) {
    updatedQueue = (results[results.length - 1].results?.[0] as ModerationQueueItem | undefined) ?? queue;
  }

  return { kind: "ok", item: (await loadEditRequestItem(d1, id))!, event, queue: updatedQueue };
}
/** Camera statuses a pending edit-request diff may be applied to. */
const PUBLISHED_EDITABLE_CAMERA_STATUSES = new Set(["active", "needs_review", "stale"]);
async function loadEditRequestItem(
  d1: ModerationD1,
  id: number,
): Promise<CameraEditDecisionItem | null> {
  return d1
    .prepare(
      "SELECT id, camera_id AS cameraId, contributor_id AS contributorId, status, proposed_direction AS proposedDirection, decided_by AS decidedBy, decision_note AS decisionNote, decided_at AS decidedAt, created_at AS createdAt FROM camera_edit_requests WHERE id = ?",
    )
    .bind(id)
    .first<CameraEditDecisionItem>();
}
async function loadLastEditEvent(
  d1: ModerationD1,
  id: number,
  action: string,
): Promise<ModerationEvent | null> {
  return d1
    .prepare(
      `SELECT id, entity, entity_id AS entityId, previous_status AS previousStatus, new_status AS newStatus, action, reason_code AS reasonCode, note, actor, reviewer_id AS reviewerId, actor_role AS actorRole, recused, escalated, second_reviewer_id AS secondReviewerId, appeal_id AS appealId, created_at AS createdAt FROM moderation_events WHERE entity = 'camera_edit' AND entity_id = ? AND action = ? ORDER BY id DESC LIMIT 1`,
    )
    .bind(id, action)
    .first<ModerationEvent>();
}
export type CameraEditDecisionItem = {
  id: number;
  cameraId: number | null;
  contributorId: number | null;
  status: string;
  /** Proposed field-of-view bearing 0-359 or NULL (t_1b08fe12). */
  proposedDirection: number | null;
  decidedBy: number | null;
  decisionNote: string | null;
  decidedAt: string | null;
  createdAt: string;
};
