/**
 * Shared building blocks: D1 access, the queue SELECT/JOIN fragments and the reviewer/camera loaders.
 *
 * Part of the moderation layer split out of the former db/moderation.ts
 * (behaviour unchanged). Public API: import from "../moderation".
 */
import { getD1 } from "../cameras";
import type { ModerationCameraRecord, ModerationEntity, ModerationQueueItem, QueueSensitivity, Reviewer } from "./types";

export const localModerator = "Local moderator";
/**
 * The schema (reviewers, moderation_queue, moderation_events columns,
 * append-only triggers) is applied exclusively by the Drizzle migrations in
 * `drizzle/` (wrangler d1 migrations apply). This function performs no
 * runtime bootstrap and seeds no demo data at runtime.
 */
export async function getModerationD1() {
  return getD1();
}
export type ModerationD1 = Awaited<ReturnType<typeof getModerationD1>>;
/**
 * One statement result from `d1.batch(...)`. The `cloudflare:workers` type
 * declares `batch` as `Promise<unknown[]>`, so read-backs cast through this
 * shape (P1-2 atomic write path): a RETURNING statement populates `results`,
 * everything else only `meta`.
 */
export type D1BatchResult = {
  success: boolean;
  results: Record<string, unknown>[];
  meta: { changes: number; lastRowId: number };
};
export const cameraColumns =
  "id, title, kind, manufacturer, observed_on AS observedOn, publish_manufacturer AS publishManufacturer, publish_observed_on AS publishObservedOn, address, notes, latitude, longitude, direction, status, source, updated, description, last_verified_at AS lastVerifiedAt, review_due_at AS reviewDueAt, review_interval_months AS reviewIntervalMonths, created_at AS createdAt";
export const queueSelect = [
  "q.id",
  "q.entity",
  "q.entity_id AS entityId",
  "q.state",
  "q.assignee_id AS assigneeId",
  "q.sensitivity",
  "q.requires_second_review AS requiresSecondReview",
  "q.second_reviewer_id AS secondReviewerId",
  "q.escalation_reason AS escalationReason",
  "q.created_at AS createdAt",
  "q.updated_at AS updatedAt",
  "a.display_name AS assignee",
  "s.display_name AS secondReviewer",
].join(", ");
export const queueJoin =
  "FROM moderation_queue q LEFT JOIN reviewers a ON a.id = q.assignee_id LEFT JOIN reviewers s ON s.id = q.second_reviewer_id";
export async function loadCamera(d1: ModerationD1, id: number): Promise<ModerationCameraRecord | null> {
  return d1
    .prepare(`SELECT ${cameraColumns} FROM cameras WHERE id = ?`)
    .bind(id)
    .first<ModerationCameraRecord>();
}
export async function listReviewers(d1: ModerationD1, onlyActive: boolean): Promise<Reviewer[]> {
  const result = await d1
    .prepare(
      `SELECT id, display_name AS displayName, role, active, mfa_enabled AS mfaEnabled, created_at AS createdAt, updated_at AS updatedAt FROM reviewers${
        onlyActive ? " WHERE active = 1" : ""
      } ORDER BY role, display_name`,
    )
    .all<Reviewer>();
  return result.results;
}
export async function getReviewerById(d1: ModerationD1, id: number): Promise<Reviewer | null> {
  return d1
    .prepare(
      "SELECT id, display_name AS displayName, role, active, mfa_enabled AS mfaEnabled, created_at AS createdAt, updated_at AS updatedAt FROM reviewers WHERE id = ?",
    )
    .bind(id)
    .first<Reviewer>();
}
/**
 * Self-moderation check (separation of duties). The reviewer profile links
 * to a `users` identity (reviewers.user_id) which may link to the
 * reviewer's own contributor account (users.contributor_id, ADR 0003
 * amendment). Returns true when that contributor is one of `ownerIds`.
 */
export async function isSelfReview(
  d1: ModerationD1,
  reviewer: Reviewer | null,
  ownerIds: ReadonlyArray<number | null | undefined>,
): Promise<boolean> {
  if (!reviewer) return false;
  const owners = ownerIds.filter((value): value is number => typeof value === "number");
  if (owners.length === 0) return false;
  const row = await d1
    .prepare(
      "SELECT u.contributor_id AS contributorId FROM reviewers r JOIN users u ON u.id = r.user_id WHERE r.id = ?",
    )
    .bind(reviewer.id)
    .first<{ contributorId: number | null }>();
  const contributorId = row?.contributorId ?? null;
  return contributorId !== null && owners.includes(contributorId);
}
export async function findOpenQueueItem(
  d1: ModerationD1,
  entity: ModerationEntity,
  entityId: number,
): Promise<ModerationQueueItem | null> {
  return d1
    .prepare(
      `SELECT ${queueSelect} ${queueJoin} WHERE q.entity = ? AND q.entity_id = ? AND q.state != 'closed'`,
    )
    .bind(entity, entityId)
    .first<ModerationQueueItem>();
}
const sensitivityRank: Record<QueueSensitivity, number> = { standard: 0, sensitive: 1, urgent: 2 };
export function maxSensitivity(a: QueueSensitivity, b: QueueSensitivity | undefined): QueueSensitivity {
  return b !== undefined && sensitivityRank[b] > sensitivityRank[a] ? b : a;
}
