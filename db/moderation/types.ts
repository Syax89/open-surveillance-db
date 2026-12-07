/**
 * Public types, constant lists and reason codes of the moderation layer (ADR 0009).
 *
 * Part of the moderation layer split out of the former db/moderation.ts
 * (behaviour unchanged). Public API: import from "../moderation".
 */
import { type CameraRecord } from "../cameras";
import type { CorrectionRequest } from "../corrections";

export type ModerationCameraRecord = CameraRecord;
export type PendingCameraReport = ModerationCameraRecord;
export type PendingCorrectionRequest = CorrectionRequest;
/**
 * A pending community edit request for the moderation queue (ADR 0018 §4,
 * C3). The proposed-* columns are the per-column diff the contributor sent
 * (NULL = column unchanged); the current-* columns are the camera's stored
 * values at queue-read time so the reviewer can diff old/new in one payload.
 * `cameraStatus`/`current*` are NULL when the target camera was removed
 * (camera_edit_requests.camera_id is ON DELETE SET NULL).
 */
export type PendingEditRequest = {
  id: number;
  cameraId: number | null;
  contributorId: number | null;
  status: string;
  createdAt: string;
  updatedAt: string;
  proposedTitle: string | null;
  proposedKind: string | null;
  proposedAddress: string | null;
  proposedNotes: string | null;
  proposedManufacturer: string | null;
  proposedObservedOn: string | null;
  // Proposed field-of-view bearing 0-359 or NULL (t_1b08fe12). NULL reads
  // as "column unchanged" on the published path (COALESCE model); the dome
  // rule is enforced at apply time (a diff whose final kind is a dome
  // stores NULL, and applyCameraEdit drops it before the request is created).
  proposedDirection: number | null;
  proposedDescription: string | null;
  // Proposed position (t_775c8400): 5-decimal coordinates or NULL (unchanged).
  proposedLatitude: number | null;
  proposedLongitude: number | null;
  currentTitle: string | null;
  currentKind: string | null;
  currentAddress: string | null;
  currentNotes: string | null;
  currentManufacturer: string | null;
  currentObservedOn: string | null;
  currentDirection: number | null;
  currentDescription: string | null;
  currentLatitude: number | null;
  currentLongitude: number | null;
  cameraStatus: string | null;
};
/** Keyset cursor for the published page (published FIFO `created_at ASC, id ASC`). */
export type PublishedCamerasCursor = { createdAt: string; id: number };
/**
 * The paginated work queues besides `published`. Each one is keyset-paginated
 * exactly like the published list (FIFO `created_at ASC, id ASC`, a limit+1
 * probe, the cursor taken from the last emitted row).
 */
export const moderationPagedQueues = ["pending", "review", "stale", "corrections", "edits"] as const;
export type ModerationPagedQueue = (typeof moderationPagedQueues)[number];
/** Per-queue keyset cursors; an absent queue starts at its first page. */
export type ModerationQueueCursors = Partial<Record<ModerationPagedQueue, PublishedCamerasCursor>>;
/** Per-queue total row counts (whole queue, not the emitted page). */
export type ModerationQueueTotals = Record<ModerationPagedQueue | "published", number>;
export type ModerationQueue = {
  cameraReports: PendingCameraReport[];
  publishedCameras: ModerationCameraRecord[];
  /** Next published page cursor, or null on the last page. */
  publishedNextCursor: PublishedCamerasCursor | null;
  reviewCameras: ModerationCameraRecord[];
  staleCameras: ModerationCameraRecord[];
  correctionRequests: PendingCorrectionRequest[];
  // Community edit requests awaiting a moderator decision (ADR 0018 §4, C3).
  // Each row is a per-column diff against the editable whitelist; the
  // moderator applies or discards it via moderateCameraEdit.
  cameraEditRequests: PendingEditRequest[];
  recentEvents: ModerationEvent[];
  reviewers: Reviewer[];
  queueItems: ModerationQueueItem[];
  /** Next-page cursor per paged queue, or null on its last page. */
  queueNextCursors: Record<ModerationPagedQueue, PublishedCamerasCursor | null>;
  /** COUNT(*) of every queue, so the dashboard can show "N of M". */
  queueTotals: ModerationQueueTotals;
};
export type ModerationEntity = "camera" | "correction" | "camera_edit";
export type CameraModerationAction =
  | "approve"
  | "reject"
  | "hide"
  | "mark-stale"
  | "reverify"
  | "escalate";
export type CorrectionModerationAction = "approve" | "reject" | "associate" | "escalate";
export const correctionOutcomes = [
  "kept",
  "corrected",
  "marked-stale",
  "removed",
  "escalated",
] as const;
export type CorrectionOutcome = (typeof correctionOutcomes)[number];
export type CorrectionModerationOptions = {
  outcome?: CorrectionOutcome;
  cameraId?: number;
};
export const moderationReasonCodes = [
  "verified-public-infrastructure",
  "insufficient-evidence",
  "duplicate",
  "private-or-sensitive-location",
  "inaccurate-or-outdated",
  "privacy-or-safety-concern",
  "requires-senior-review",
  "other",
] as const;
export type ModerationReasonCode = (typeof moderationReasonCodes)[number];
// ---------------------------------------------------------------------------
// Reviewer roles and separation of duties (docs/workstreams/DATA_TRUST.md
// "Roles and separation of duties"). No authentication is enforced in the
// local prototype: the API requires an explicit named actor for every
// decision and the dashboard makes the choice visible. Real authentication is
// a separate public-alpha ticket; the schema already supports it (reviewers +
// MFA flag, demo seed removable by migration).
// ---------------------------------------------------------------------------

export const reviewerRoles = [
  "intake_reviewer",
  "record_reviewer",
  "senior_moderator",
  "privacy_safety_lead",
  "administrator",
] as const;
export type ReviewerRole = (typeof reviewerRoles)[number];
export type Reviewer = {
  id: number;
  displayName: string;
  role: ReviewerRole;
  active: number;
  mfaEnabled: number;
  createdAt: string;
  updatedAt: string;
};
export type ModerationContext = {
  actorId: number;
  sensitivity?: "standard" | "sensitive" | "urgent";
  assigneeId?: number;
  recused?: boolean;
  requiresSecondReview?: boolean;
};
export type ModerationResult<T> =
  | { kind: "ok"; item: T; event: ModerationEvent; queue: ModerationQueueItem }
  | { kind: "recused"; item: T; event: ModerationEvent; queue: ModerationQueueItem }
  | {
      kind: "second_review_pending";
      item: T;
      event: ModerationEvent;
      queue: ModerationQueueItem;
    }
  | { kind: "not_found" }
  | { kind: "camera_not_found" }
  | { kind: "forbidden" }
  | { kind: "actor_not_found" }
  | { kind: "actor_inactive" }
  | { kind: "second_review_same_reviewer" }
  | { kind: "escalation_requires_note" }
  // The acting reviewer's linked contributor account (users.contributor_id)
  // submitted the item or owns the record it targets: a moderator never
  // decides their own report / edit request / correction. Recusal and
  // escalation stay available (they are how a conflicted reviewer steps aside).
  | { kind: "self_review" };
/** Legacy decision shape, kept as an alias for callers of the pre-Wave-B API. */
export type ModerationDecision<T> = { item: T; event: ModerationEvent };
export type QueueState = "queued" | "assigned" | "second_review" | "escalated" | "closed";
export const queueSensitivities = ["standard", "sensitive", "urgent"] as const;
export type QueueSensitivity = (typeof queueSensitivities)[number];
export type ModerationQueueItem = {
  id: number | null;
  entity: ModerationEntity;
  entityId: number;
  state: QueueState;
  assigneeId: number | null;
  sensitivity: QueueSensitivity;
  requiresSecondReview: number;
  secondReviewerId: number | null;
  escalationReason: string | null;
  createdAt: string;
  updatedAt: string;
  assignee: string | null;
  secondReviewer: string | null;
};
export type ModerationEvent = {
  id: number;
  entity: ModerationEntity;
  entityId: number;
  previousStatus: string;
  newStatus: string;
  action: string;
  reasonCode: ModerationReasonCode;
  note: string | null;
  actor: string;
  reviewerId: number | null;
  actorRole: ReviewerRole | null;
  recused: number;
  escalated: number;
  secondReviewerId: number | null;
  appealId: number | null;
  createdAt: string;
};
export type MetadataPublicationChoices = {
  publishManufacturer: boolean;
  publishObservedOn: boolean;
};
