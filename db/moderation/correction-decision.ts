/**
 * Decisions on a correction request and its record outcome (H1).
 *
 * Part of the moderation layer split out of the former db/moderation.ts
 * (behaviour unchanged). Public API: import from "../moderation".
 */
import type { D1PreparedStatement } from "cloudflare:workers";
import { buildGuardedEventStatement, buildModerationEventStatement, createModerationEvent } from "./events";
import { escalationResolverRoles, roleAllowsAction, secondReviewActions } from "./permissions";
import { buildQueueReadbackStatement, buildQueueStateStatement, getOrCreateQueueItem, hasOtherActiveReviewer, synthesizedQueueItem } from "./queue";
import { getModerationD1, getReviewerById, isSelfReview } from "./shared";
import type { D1BatchResult, ModerationD1 } from "./shared";
import type { CorrectionModerationAction, CorrectionModerationOptions, CorrectionOutcome, ModerationContext, ModerationEvent, ModerationQueueItem, ModerationReasonCode, ModerationResult, PendingCorrectionRequest } from "./types";

function getCorrectionTransition(action: CorrectionModerationAction): { newStatus: string } | null {
  if (action === "approve") return { newStatus: "reviewed" };
  if (action === "reject") return { newStatus: "rejected" };
  if (action === "associate") return { newStatus: "pending" };
  return null;
}
async function loadCorrection(d1: ModerationD1, id: number): Promise<PendingCorrectionRequest | null> {
  return d1
    .prepare(
      "SELECT id, camera_id AS cameraId, issue_type AS issueType, message, contact, status, outcome, created_at AS createdAt FROM correction_requests WHERE id = ?",
    )
    .bind(id)
    .first<PendingCorrectionRequest>();
}
/**
 * Same contract as `moderateCamera`, for correction requests. `options`
 * carries the correction-specific outcome/association (existing behaviour);
 * `context` carries the named actor and queue workflow state.
 */
export async function moderateCorrection(
  id: number,
  action: CorrectionModerationAction,
  reasonCode: ModerationReasonCode,
  note: string | null,
  options?: CorrectionModerationOptions,
  context?: ModerationContext,
): Promise<ModerationResult<PendingCorrectionRequest>> {
  const d1 = await getModerationD1();
  const now = new Date().toISOString();
  const outcome = options?.outcome;
  const cameraId = options?.cameraId;
  if (action === "associate" && cameraId === undefined) return { kind: "not_found" };

  const reviewer = context ? await getReviewerById(d1, context.actorId) : null;
  if (context && !reviewer) return { kind: "actor_not_found" };
  if (reviewer && reviewer.active !== 1) return { kind: "actor_inactive" };
  if (reviewer && !roleAllowsAction(reviewer.role, action)) return { kind: "forbidden" };

  const current = await d1
    .prepare("SELECT status, camera_id AS cameraId, contributor_id AS contributorId FROM correction_requests WHERE id = ?")
    .bind(id)
    .first<{ status: string; cameraId: number | null; contributorId: number | null }>();
  if (!current) return { kind: "not_found" };

  // The route validates cameraId as a positive integer, but existence must
  // be checked here: otherwise an UPDATE could link the correction to a
  // non-existent camera (orphan data) and an approve outcome on it would
  // silently apply to nothing. Escalate never persists camera_id, so it is
  // exempt (the parser allows the field on any action for uniformity).
  if (cameraId !== undefined && action !== "escalate") {
    const camera = await d1
      .prepare("SELECT id FROM cameras WHERE id = ?")
      .bind(cameraId)
      .first<{ id: number }>();
    if (!camera) return { kind: "camera_not_found" };
  }

  const queue = context
    ? await getOrCreateQueueItem(d1, "correction", id, {
        sensitivity: context.sensitivity,
        assigneeId: context.assigneeId,
        requiresSecondReview: context.requiresSecondReview,
      })
    : synthesizedQueueItem("correction", id, new Date().toISOString());

  if (context && queue.state === "escalated" && action !== "escalate" && !escalationResolverRoles.has(reviewer!.role)) {
    return { kind: "forbidden" };
  }

  if (context?.recused === true) {
    const event = await createModerationEvent(d1, {
      entity: "correction",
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
    return {
      kind: "recused",
      item: (await loadCorrection(d1, id))!,
      event,
      queue,
    };
  }

  if (action === "escalate") {
    if (!context) return { kind: "forbidden" };
    if (!note) return { kind: "escalation_requires_note" };
    // ONE batch: queue escalate + intent event + queue readback.
    const results = (await d1.batch([
      buildQueueStateStatement(d1, queue.id!, "escalated", { escalationReason: note }),
      buildModerationEventStatement(d1, {
        entity: "correction",
        entityId: id,
        previousStatus: current.status,
        newStatus: current.status,
        action,
        reasonCode,
        note,
        reviewer,
        recused: false,
        escalated: true,
        secondReviewerId: null,
      }),
      buildQueueReadbackStatement(d1, queue.id!),
    ])) as D1BatchResult[];
    const event = results[1].results?.[0] as ModerationEvent;
    const updatedQueue = (results[2].results?.[0] as ModerationQueueItem | undefined) ?? queue;
    return { kind: "ok", item: (await loadCorrection(d1, id))!, event, queue: updatedQueue };
  }

  // Self-moderation: neither the reporter nor the owner of the targeted
  // record may decide the request (or link it to their own record).
  if (reviewer) {
    const targetCameraId = cameraId !== undefined ? cameraId : current.cameraId;
    const targetOwner = targetCameraId !== null
      ? (await d1
          .prepare("SELECT contributor_id AS contributorId FROM cameras WHERE id = ?")
          .bind(targetCameraId)
          .first<{ contributorId: number | null }>())?.contributorId ?? null
      : null;
    if (await isSelfReview(d1, reviewer, [current.contributorId, targetOwner])) return { kind: "self_review" };
  }

  const transition = getCorrectionTransition(action);
  if (!transition) return { kind: "not_found" };

  const needsSecondReview =
    context !== undefined &&
    secondReviewActions.has(action) &&
    (queue.requiresSecondReview === 1 || queue.sensitivity !== "standard") &&
    // Two-person rule needs a second person: with a single active reviewer
    // (owner 2026-11: one-moderator project) the decision is final at once.
    (await hasOtherActiveReviewer(d1, reviewer?.id ?? null));

  if (needsSecondReview && queue.state !== "second_review") {
    const results = (await d1.batch([
      buildModerationEventStatement(d1, {
        entity: "correction",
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
      item: (await loadCorrection(d1, id))!,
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
      .bind("correction", id, action)
      .first<{ reviewerId: number }>();
    if (first && first.reviewerId === reviewer!.id) {
      return { kind: "second_review_same_reviewer" };
    }
    secondReviewerId = first?.reviewerId ?? null;
  }

  const status = action === "approve" ? "reviewed" : "rejected";
  const sets: string[] = [];
  const binds: (string | number)[] = [];
  if (action !== "associate") {
    sets.push("status = ?");
    binds.push(status);
    // R4 anchor (migration 0018): the 2-year retention floor for a resolved
    // request starts at the resolution date, not created_at — see
    // RETENTION_SCHEDULE.md R4. Set it on the same transition that leaves the
    // pending state, so the audit log (decision event) and the column agree.
    sets.push("resolved_at = ?");
    binds.push(now);
  }
  if (cameraId !== undefined) {
    sets.push("camera_id = ?");
    binds.push(cameraId);
  }
  if (action === "approve" && outcome !== undefined) {
    sets.push("outcome = ?");
    binds.push(outcome);
  }
  binds.push(id);

  // ONE batch: correction UPDATE, the guarded decision event, optional
  // camera-outcome statements, queue close, queue readback. Everything is
  // atomic, so a crash cannot leave the audit trail half-written. The decision
  // event comes BEFORE the outcome statements so the audit trail preserves the
  // historical insertion order (decision event first, then the outcome events),
  // exactly like the pre-batch code wrote them.
  const statements: D1PreparedStatement[] = [
    d1
      .prepare(
        `UPDATE correction_requests SET ${sets.join(", ")} WHERE id = ? AND status = 'pending' RETURNING id, camera_id AS cameraId, issue_type AS issueType, message, contact, status, outcome, created_at AS createdAt`,
      )
      .bind(...binds),
  ];

  const eventIndex = statements.length;
  statements.push(
    buildGuardedEventStatement(
      d1,
      action === "associate"
        ? {
            entity: "correction",
            entityId: id,
            previousStatus: "pending",
            newStatus: "pending",
            action: "associate",
            reasonCode,
            note,
            reviewer,
            recused: false,
            escalated: false,
            secondReviewerId: null,
          }
        : {
            entity: "correction",
            entityId: id,
            previousStatus: current.status,
            newStatus: status,
            action,
            reasonCode,
            note,
            reviewer,
            recused: false,
            escalated: false,
            secondReviewerId,
          },
      "correction_requests",
      id,
      action === "associate" ? "pending" : status,
    ),
  );

  // The outcome targets the correction's effective camera: the explicitly
  // linked one (options.cameraId) when given, otherwise the request's stored
  // link. buildCorrectionOutcomeStatements re-reads the camera and returns []
  // for no-ops, so the batch shape stays correct either way.
  const effectiveCameraId = cameraId !== undefined ? cameraId : current.cameraId;
  if (action === "approve" && outcome !== undefined && effectiveCameraId !== null) {
    statements.push(...(await buildCorrectionOutcomeStatements(d1, effectiveCameraId, outcome, reasonCode, note, now)));
  }

  let readbackIndex: number | null = null;
  if (context) {
    statements.push(
      buildQueueStateStatement(d1, queue.id!, "closed", {
        secondReviewerId: secondReviewerId ?? (needsSecondReview ? reviewer!.id : null),
      }),
      buildQueueReadbackStatement(d1, queue.id!),
    );
    readbackIndex = statements.length - 1;
  }

  const results = (await d1.batch(statements)) as D1BatchResult[];
  const item = results[0].results?.[0] as PendingCorrectionRequest | undefined;
  if (!item) return { kind: "not_found" };
  const event = results[eventIndex].results?.[0] as ModerationEvent;
  const updatedQueue =
    context && readbackIndex !== null
      ? (results[readbackIndex].results?.[0] as ModerationQueueItem | undefined) ?? queue
      : queue;
  return { kind: "ok", item, event, queue: updatedQueue };
}
/**
 * Statement builder for the camera side of an approve-with-outcome decision
 * (P1-2 atomic write path). Same logic as the pre-batch `applyCorrectionOutcome`:
 * re-reads the camera record first and returns [] for no-ops; otherwise returns
 * the UPDATE + guarded event pair for the given outcome (marked-stale only when
 * the record is verified, with its status guard; removed/corrected always). The
 * caller splices the returned statements into the decision batch, so the camera
 * mutation and its audit event commit atomically with the correction decision.
 */
async function buildCorrectionOutcomeStatements(
  d1: ModerationD1,
  cameraId: number,
  outcome: CorrectionOutcome,
  reasonCode: ModerationReasonCode,
  note: string | null,
  nowIso: string,
): Promise<D1PreparedStatement[]> {
  const record = await d1
    .prepare("SELECT status FROM cameras WHERE id = ?")
    .bind(cameraId)
    .first<{ status: string }>();
  if (!record) return [];

  // Same P1-2 contract as the camera transitions: `updated` always carries a
  // comparable ISO timestamp (the descriptive outcome text stays in the
  // moderation event note), so directory ordering and freshness stay intact.
  if (outcome === "marked-stale") {
    // A credible correction sends a verified record back to needs_review while
    // it is reassessed (DATA_TRUST SLA).
    if (record.status !== "active") return [];
    return [
      d1
        .prepare("UPDATE cameras SET status = 'needs_review', updated = ? WHERE id = ? AND status = 'active'")
        .bind(nowIso, cameraId),
      buildGuardedEventStatement(
        d1,
        {
          entity: "camera",
          entityId: cameraId,
          previousStatus: "verified",
          newStatus: "needs_review",
          action: "marked-stale",
          reasonCode,
          note,
        },
        "cameras",
        cameraId,
        "needs_review",
      ),
    ];
  }

  if (outcome === "removed") {
    return [
      d1.prepare("UPDATE cameras SET status = 'removed', updated = ? WHERE id = ?").bind(nowIso, cameraId),
      buildGuardedEventStatement(
        d1,
        {
          entity: "camera",
          entityId: cameraId,
          previousStatus: record.status,
          newStatus: "removed",
          action: "removed",
          reasonCode,
          note,
        },
        "cameras",
        cameraId,
        "removed",
      ),
    ];
  }

  if (outcome === "corrected") {
    return [
      d1.prepare("UPDATE cameras SET updated = ? WHERE id = ?").bind(nowIso, cameraId),
      buildGuardedEventStatement(
        d1,
        {
          entity: "camera",
          entityId: cameraId,
          previousStatus: record.status,
          newStatus: record.status,
          action: "corrected",
          reasonCode,
          note,
        },
        "cameras",
        cameraId,
        record.status,
      ),
    ];
  }

  // kept / escalated: no record mutation, nothing to batch.
  return [];
}
