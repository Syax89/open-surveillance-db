/**
 * Decisions on a camera record (approve, reject, hide, mark-stale, reverify, ...).
 *
 * Part of the moderation layer split out of the former db/moderation.ts
 * (behaviour unchanged). Public API: import from "../moderation".
 */
import type { D1PreparedStatement } from "cloudflare:workers";
import { computeReviewDueAt } from "../freshness";
import { isInCommunityReview, pendingPrivacyFlaggers, recordPrivacyFlagsRejected } from "./community-review";
import { buildGuardedEventStatement, buildModerationEventStatement, createModerationEvent } from "./events";
import { escalationResolverRoles, roleAllowsAction, secondReviewActions } from "./permissions";
import { buildQueueReadbackStatement, buildQueueStateStatement, getOrCreateQueueItem, hasOtherActiveReviewer, synthesizedQueueItem } from "./queue";
import { cameraColumns, getModerationD1, getReviewerById, isSelfReview, loadCamera } from "./shared";
import type { D1BatchResult, ModerationD1 } from "./shared";
import type { CameraModerationAction, MetadataPublicationChoices, ModerationCameraRecord, ModerationContext, ModerationEvent, ModerationQueueItem, ModerationReasonCode, ModerationResult } from "./types";

/**
 * Informational review-clock interval (ADR 0021 § 9.2): after the community
 * pivot, `review_due_at` / `review_interval_months` are metadata ONLY — the
 * record page shows a neutral "last confirmed X" badge, never a state change.
 * No transition ever happens on a timer (§ 2.2), so this value only feeds the
 * informational schedule written on approve/reverify.
 */
const REVIEW_INTERVAL_MONTHS = 12;
/**
 * Records a decision and updates the queue/entity state. Returns a
 * discriminated result; see `ModerationResult`.
 *
 * `context` is required on the API path (the route validates `actorId`). When
 * omitted (legacy direct callers: tests, the freshness sweep) the decision is
 * recorded with the fixed "Local moderator" actor and no role/queue
 * enforcement, matching the pre-Wave-B contract. The entity status changes
 * only when the decision is final: recusals, escalations and first-review
 * steps of a two-person review never alter `cameras.status`.
 */
export async function moderateCamera(
  id: number,
  action: CameraModerationAction,
  reasonCode: ModerationReasonCode,
  note: string | null,
  metadataPublication?: MetadataPublicationChoices,
  context?: ModerationContext,
): Promise<ModerationResult<ModerationCameraRecord>> {
  const d1 = await getModerationD1();

  const reviewer = context ? await getReviewerById(d1, context.actorId) : null;
  if (context && !reviewer) return { kind: "actor_not_found" };
  if (reviewer && reviewer.active !== 1) return { kind: "actor_inactive" };
  if (reviewer && !roleAllowsAction(reviewer.role, action)) return { kind: "forbidden" };

  const current = await d1
    .prepare("SELECT status, contributor_id AS contributorId FROM cameras WHERE id = ?")
    .bind(id)
    .first<{ status: string; contributorId: number | null }>();
  if (!current) return { kind: "not_found" };

  const queue = context
    ? await getOrCreateQueueItem(d1, "camera", id, {
        sensitivity: context.sensitivity,
        assigneeId: context.assigneeId,
        requiresSecondReview: context.requiresSecondReview,
      })
    : synthesizedQueueItem("camera", id, new Date().toISOString());

  // An escalated item may only be resolved by a senior moderator / privacy
  // lead (or re-escalated); everyone else is locked out of further actions.
  if (context && queue.state === "escalated" && action !== "escalate" && !escalationResolverRoles.has(reviewer!.role)) {
    return { kind: "forbidden" };
  }

  // Recusal: record the disclosure, never change the record.
  if (context?.recused === true) {
    const event = await createModerationEvent(d1, {
      entity: "camera",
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
    return { kind: "recused", item: (await loadCamera(d1, id))!, event, queue };
  }

  // Escalation: route to a senior moderator / privacy lead without changing
  // the record. The note becomes the escalation reason and is mandatory.
  if (action === "escalate") {
    if (!context) return { kind: "forbidden" };
    if (!note) return { kind: "escalation_requires_note" };
    // One batch: escalate the queue + record the intent event + read back the
    // queue state. The intent event is a plain INSERT (no status guard — it
    // records the decision intent, not a status transition).
    const results = (await d1.batch([
      buildQueueStateStatement(d1, queue.id!, "escalated", { escalationReason: note }),
      buildModerationEventStatement(d1, {
        entity: "camera",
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
    return { kind: "ok", item: (await loadCamera(d1, id))!, event, queue: updatedQueue };
  }

  if (await isSelfReview(d1, reviewer, [current.contributorId])) return { kind: "self_review" };

  // Community-flag review (ADR 0021 §6.4): a record a community flag put in
  // the review tab. `reverify` is the moderator's "the flag was unfounded"
  // verdict — it restores a community hide (hidden → active) or dismisses a
  // queued flag on a still-public record (active → active).
  const inCommunityReview = await isInCommunityReview(d1, id);
  const transition =
    getCameraTransition(current.status, action) ??
    (inCommunityReview && current.status === "active" && action === "reverify"
      ? { newStatus: "active", updated: new Date().toISOString() }
      : null);
  if (!transition) return { kind: "not_found" };
  const rejectsCommunityFlag = inCommunityReview && action === "reverify";

  const needsSecondReview =
    context !== undefined &&
    secondReviewActions.has(action) &&
    (queue.requiresSecondReview === 1 || queue.sensitivity !== "standard") &&
    // Two-person rule needs a second person: with a single active reviewer
    // (owner 2026-11: one-moderator project) the decision is final at once.
    (await hasOtherActiveReviewer(d1, reviewer?.id ?? null));

  if (needsSecondReview && queue.state !== "second_review") {
    // First reviewer acts: record the intent; the status is not final yet.
    const results = (await d1.batch([
      buildModerationEventStatement(d1, {
        entity: "camera",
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
      item: (await loadCamera(d1, id))!,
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
      .bind("camera", id, action)
      .first<{ reviewerId: number }>();
    if (first && first.reviewerId === reviewer!.id) {
      return { kind: "second_review_same_reviewer" };
    }
    secondReviewerId = first?.reviewerId ?? null;
  }

  // The flaggers are read BEFORE the verdict is written (the verdict closes
  // the review window they are read from). Null when this decision does not
  // reject a community flag.
  const flaggers = rejectsCommunityFlag ? await pendingPrivacyFlaggers(d1, id) : null;

  const nowIso = new Date().toISOString();
  // Approval and re-verification both write the informational review metadata
  // (ADR 0021 § 9.2): last_verified_at is refreshed and the next review_due_at
  // is scheduled at REVIEW_INTERVAL_MONTHS for the neutral "last confirmed X"
  // badge — information, never a state change (no transition on a timer).
  const refreshClock = action === "approve" || action === "reverify";
  const publishMetadata = current.status === "pending" && action === "approve";

  const transitionStatement = buildCameraTransitionStatement(
    d1,
    id,
    current.status,
    transition,
    nowIso,
    publishMetadata,
    refreshClock,
    metadataPublication,
  );
  // The decision event is guarded on the record's post-decision status: it
  // only lands when the UPDATE above actually applied (P1-2 race guard).
  const eventStatement = buildGuardedEventStatement(
    d1,
    {
      entity: "camera",
      entityId: id,
      previousStatus: current.status,
      newStatus: transition.newStatus,
      action,
      reasonCode,
      note,
      reviewer,
      recused: false,
      escalated: false,
      secondReviewerId,
    },
    "cameras",
    id,
    transition.newStatus,
  );

  if (context) {
    // ONE batch: camera UPDATE, guarded event, queue close, queue readback.
    const results = (await d1.batch([
      transitionStatement,
      eventStatement,
      buildQueueStateStatement(d1, queue.id!, "closed", {
        secondReviewerId: secondReviewerId ?? (needsSecondReview ? reviewer!.id : null),
      }),
      buildQueueReadbackStatement(d1, queue.id!),
    ])) as D1BatchResult[];
    const item = results[0].results?.[0] as ModerationCameraRecord | undefined;
    if (!item) return { kind: "not_found" };
    const event = results[1].results?.[0] as ModerationEvent;
    if (flaggers) await recordPrivacyFlagsRejected(d1, id, transition.newStatus, flaggers, reviewer, event?.id ?? null);
    const updatedQueue = (results[3].results?.[0] as ModerationQueueItem | undefined) ?? queue;
    return { kind: "ok", item, event, queue: updatedQueue };
  }

  // Legacy / no-context path: the queue stays the synthesized item.
  const results = (await d1.batch([transitionStatement, eventStatement])) as D1BatchResult[];
  const item = results[0].results?.[0] as ModerationCameraRecord | undefined;
  if (!item) return { kind: "not_found" };
  const event = results[1].results?.[0] as ModerationEvent;
  if (flaggers) await recordPrivacyFlagsRejected(d1, id, transition.newStatus, flaggers, reviewer, event?.id ?? null);
  return { kind: "ok", item, event, queue };
}
/**
 * Statement builder for the camera status UPDATE in the final decision batch.
 * Same three variants as the pre-batch code (pending+approve publishes
 * metadata; approve/reverify refresh the freshness clocks; anything else only
 * flips the status), each with the `WHERE id = ? AND status = <current>`
 * guard and RETURNING the full camera columns.
 */
function buildCameraTransitionStatement(
  d1: ModerationD1,
  id: number,
  currentStatus: string,
  transition: { newStatus: string; updated: string },
  nowIso: string,
  publishMetadata: boolean,
  refreshClock: boolean,
  metadataPublication?: MetadataPublicationChoices,
): D1PreparedStatement {
  if (publishMetadata) {
    return d1
      .prepare(
        `UPDATE cameras SET status = ?, updated = ?, publish_manufacturer = ?, publish_observed_on = ?, last_verified_at = ?, review_due_at = ?, review_interval_months = ? WHERE id = ? AND status = ? RETURNING ${cameraColumns}`,
      )
      .bind(
        transition.newStatus,
        transition.updated,
        metadataPublication?.publishManufacturer ? 1 : 0,
        metadataPublication?.publishObservedOn ? 1 : 0,
        nowIso,
        computeReviewDueAt(nowIso, REVIEW_INTERVAL_MONTHS),
        REVIEW_INTERVAL_MONTHS,
        id,
        currentStatus,
      );
  }
  if (refreshClock) {
    return d1
      .prepare(
        `UPDATE cameras SET status = ?, updated = ?, last_verified_at = ?, review_due_at = ?, review_interval_months = ? WHERE id = ? AND status = ? RETURNING ${cameraColumns}`,
      )
      .bind(
        transition.newStatus,
        transition.updated,
        nowIso,
        computeReviewDueAt(nowIso, REVIEW_INTERVAL_MONTHS),
        REVIEW_INTERVAL_MONTHS,
        id,
        currentStatus,
      );
  }
  return d1
    .prepare(
      `UPDATE cameras SET status = ?, updated = ? WHERE id = ? AND status = ? RETURNING ${cameraColumns}`,
    )
    .bind(transition.newStatus, transition.updated, id, currentStatus);
}
function getCameraTransition(
  previousStatus: string,
  action: CameraModerationAction,
): { newStatus: string; updated: string } | null {
  // Every transition writes a comparable ISO timestamp into `updated` (never
  // a human-readable label): the directory ordering and freshness windows
  // depend on parseable values, and the descriptive text lives in the
  // moderation event note, not in `updated` (P1-2).
  const nowIso = new Date().toISOString();
  if (previousStatus === "pending") {
    if (action === "approve") {
      return { newStatus: "active", updated: nowIso };
    }
    if (action === "reject") {
      return { newStatus: "rejected", updated: nowIso };
    }
    if (action === "hide") {
      return { newStatus: "removed", updated: nowIso };
    }
  }

  if (previousStatus === "verified" || previousStatus === "active") {
    if (action === "mark-stale") {
      return {
        newStatus: "needs_review",
        updated: nowIso,
      };
    }
    if (action === "hide") {
      return { newStatus: "removed", updated: nowIso };
    }
  }

  if (previousStatus === "needs_review") {
    if (action === "reverify") {
      return { newStatus: "active", updated: nowIso };
    }
    if (action === "hide") {
      return { newStatus: "removed", updated: nowIso };
    }
  }

  if (previousStatus === "stale") {
    if (action === "reverify") {
      return { newStatus: "active", updated: nowIso };
    }
    if (action === "hide") {
      return { newStatus: "removed", updated: nowIso };
    }
  }

  // A community-hidden record (privacy/problem flag, ADR 0021 §6.4): the
  // moderator restores it (`reverify` → active) or confirms the removal
  // (`hide` → removed). Either verdict is a moderator decision, so the
  // community can never reverse it (evaluateCommunityThresholds).
  if (previousStatus === "hidden") {
    if (action === "reverify") {
      return { newStatus: "active", updated: nowIso };
    }
    if (action === "hide") {
      return { newStatus: "removed", updated: nowIso };
    }
  }

  return null;
}
