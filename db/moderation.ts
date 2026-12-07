/**
 * Moderation database layer (ADR 0009, ADR 0021).
 *
 * This file is a barrel: the implementation lives in db/moderation/*.ts and
 * the exported API is exactly the one this module always had, so every
 * importer (`from "./moderation"`) keeps working unchanged.
 *
 *   types                 public types, constant lists, reason codes
 *   permissions           role -> action matrix
 *   shared                D1 access, queue SELECT/JOIN fragments, loaders
 *   community-review      community privacy-flag review SQL
 *   queue                 queue items: sensitivity, get-or-create, state
 *   listing               dashboard queues with keyset pagination
 *   events                append-only moderation_events writes
 *   camera-decision       moderateCamera
 *   correction-decision   moderateCorrection
 *   camera-edit-decision  moderateCameraEdit
 *   history               correction history, public revisions
 */
export { moderationPagedQueues, correctionOutcomes, moderationReasonCodes, reviewerRoles, queueSensitivities } from "./moderation/types";
export type { ModerationCameraRecord, PendingCameraReport, PendingCorrectionRequest, PendingEditRequest, PublishedCamerasCursor, ModerationPagedQueue, ModerationQueueCursors, ModerationQueueTotals, ModerationQueue, ModerationEntity, CameraModerationAction, CorrectionModerationAction, CorrectionOutcome, CorrectionModerationOptions, ModerationReasonCode, ReviewerRole, Reviewer, ModerationContext, ModerationResult, ModerationDecision, QueueState, QueueSensitivity, ModerationQueueItem, ModerationEvent, MetadataPublicationChoices } from "./moderation/types";
export type { ModerationD1 } from "./moderation/shared";
export { COMMUNITY_PRIVACY_FLAG_ACTION, COMMUNITY_PRIVACY_HIDDEN_ACTION, COMMUNITY_PRIVACY_QUEUED_ACTION, COMMUNITY_PROBLEM_QUEUED_ACTION, PRIVACY_FLAG_REJECTED_ACTION, MODERATOR_PRIVACY_CLEARED_ACTION, lastModeratorVerdictSql } from "./moderation/community-review";
export { reopenQueueForItem, updateQueueState } from "./moderation/queue";
export { MODERATION_QUEUE_PAGE_SIZE, listPendingModerationItems } from "./moderation/listing";
export { recordModerationEvent, buildModerationEventStatement, buildGuardedEventStatement } from "./moderation/events";
export type { ReviewerAttribution, ModerationEventInput } from "./moderation/events";
export { moderateCamera } from "./moderation/camera-decision";
export { moderateCorrection } from "./moderation/correction-decision";
export { moderateCameraEdit } from "./moderation/camera-edit-decision";
export type { CameraEditModerationAction, CameraEditDecisionItem } from "./moderation/camera-edit-decision";
export { listCorrectionHistoryForCamera, listPublicCameraRevisions } from "./moderation/history";
export type { CorrectionHistoryRequest, CorrectionHistory, PublicCameraRevision } from "./moderation/history";
