/**
 * Community privacy-flag review SQL and bookkeeping (ADR 0021): when a record is in community review and how flags are cleared.
 *
 * Part of the moderation layer split out of the former db/moderation.ts
 * (behaviour unchanged). Public API: import from "../moderation".
 */
import type { D1PreparedStatement } from "cloudflare:workers";
import { localModerator } from "./shared";
import type { ModerationD1 } from "./shared";
import type { Reviewer } from "./types";

// ---------------------------------------------------------------------------
// Community flag review (ADR 0021 §6.4, owner 2026-11)
// ---------------------------------------------------------------------------
//
// Every community `privacy` flag reaches a human. The flags, the hides they
// cause and the moderator's verdict are all recorded on the append-only
// moderation_events trail (no extra table), with these action codes:
//
//   community-privacy-flag      one row per ACCEPTED privacy flag (actor
//                               `community:<id>`, no status change). The
//                               ledger survives the consumption DELETE, so
//                               it is what the per-account privacy cap
//                               counts and how the flaggers are found later.
//   community-privacy-hidden    the community transition active → hidden.
//   community-privacy-queued    a privacy flag that did NOT hide the record
//                               (penalised account, moderator-cleared record,
//                               threshold not reached) and was queued only.
//   community-problem-queued    a problem consensus on a moderator-cleared
//                               record (queued instead of hidden).
//   community-privacy-flag-rejected
//                               written by the moderator's restore/dismissal,
//                               one per flagging account (actor
//                               `community:<id>`): the abuse-penalty count.
//   moderator-privacy-cleared   the moderator's verdict that the record may
//                               stay public. Locks out community hides until
//                               the next status transition.

export const COMMUNITY_PRIVACY_FLAG_ACTION = "community-privacy-flag";
export const COMMUNITY_PRIVACY_HIDDEN_ACTION = "community-privacy-hidden";
export const COMMUNITY_PRIVACY_QUEUED_ACTION = "community-privacy-queued";
export const COMMUNITY_PROBLEM_QUEUED_ACTION = "community-problem-queued";
export const PRIVACY_FLAG_REJECTED_ACTION = "community-privacy-flag-rejected";
export const MODERATOR_PRIVACY_CLEARED_ACTION = "moderator-privacy-cleared";
/** Events that put a record in community-flag review. */
const COMMUNITY_REVIEW_OPENING_ACTIONS = [
  COMMUNITY_PRIVACY_HIDDEN_ACTION,
  COMMUNITY_PRIVACY_QUEUED_ACTION,
  COMMUNITY_PROBLEM_QUEUED_ACTION,
] as const;
const reviewOpeningList = COMMUNITY_REVIEW_OPENING_ACTIONS.map((action) => `'${action}'`).join(", ");
/**
 * SQL scalar: event id of the latest MODERATOR verdict on camera `idExpr`
 * (a real status transition by a non-community actor, or a
 * `moderator-privacy-cleared` marker), 0 when none. Ordered by the
 * append-only autoincrement id, not by created_at: "after the verdict" must
 * not depend on two writers' clocks agreeing.
 */
export function lastModeratorVerdictSql(idExpr: string): string {
  return `COALESCE((SELECT MAX(mv.id) FROM moderation_events mv
    WHERE mv.entity = 'camera' AND mv.entity_id = ${idExpr} AND mv.recused = 0
      AND mv.actor NOT LIKE 'community:%'
      AND (mv.previous_status != mv.new_status OR mv.action = '${MODERATOR_PRIVACY_CLEARED_ACTION}')), 0)`;
}
/**
 * SQL predicate: camera `idExpr` (status active/hidden) has a community
 * flag awaiting a moderator — a privacy hide / queued flag newer than the
 * latest moderator verdict. The subquery is driven by the
 * (entity, action, entity_id) index, so it touches only flagged records.
 */
function communityReviewOpenSql(idExpr: string): string {
  return `${idExpr} IN (SELECT ce.entity_id FROM moderation_events ce
    WHERE ce.entity = 'camera' AND ce.action IN (${reviewOpeningList})
      AND ce.id > ${lastModeratorVerdictSql("ce.entity_id")})`;
}
/**
 * Review tab, second half: records a community flag put in front of a
 * moderator. OR-ed with the bound `status = 'needs_review'` lifecycle review.
 */
export const COMMUNITY_REVIEW_PREDICATE = `(status IN ('active', 'hidden') AND ${communityReviewOpenSql("cameras.id")})`;
export async function isInCommunityReview(d1: ModerationD1, cameraId: number): Promise<boolean> {
  const row = await d1
    .prepare(`SELECT 1 AS hit FROM cameras WHERE id = ? AND status IN ('active', 'hidden') AND ${communityReviewOpenSql("cameras.id")}`)
    .bind(cameraId)
    .first<{ hit: number }>();
  return row !== null;
}
/**
 * Accounts whose privacy flags a moderator is about to judge: every
 * `community-privacy-flag` ledger row on the record since the latest
 * moderator verdict, plus any live privacy action (defensive: a row whose
 * ledger entry predates the ledger). Read BEFORE the verdict is written.
 */
export async function pendingPrivacyFlaggers(d1: ModerationD1, cameraId: number): Promise<number[]> {
  const rows = await d1
    .prepare(
      `SELECT CAST(SUBSTR(actor, 11) AS INTEGER) AS contributorId FROM moderation_events
        WHERE entity = 'camera' AND entity_id = ? AND action = '${COMMUNITY_PRIVACY_FLAG_ACTION}'
          AND actor LIKE 'community:%' AND id > ${lastModeratorVerdictSql("?")}
       UNION
       SELECT contributor_id AS contributorId FROM camera_community_actions
        WHERE camera_id = ? AND action_type = 'privacy'`,
    )
    .bind(cameraId, cameraId, cameraId)
    .all<{ contributorId: number | null }>();
  return [...new Set(rows.results.map((row) => Number(row.contributorId)).filter((id) => Number.isInteger(id) && id > 0))];
}
/**
 * The moderator decided a community privacy flag was unfounded (restore of
 * a privacy hide, or dismissal of a queued flag): one
 * `community-privacy-flag-rejected` row per flagging account (the abuse
 * penalty, db/community-actions.ts), the `moderator-privacy-cleared`
 * marker that makes the verdict final against later community hides, and
 * the consumption of the rejected privacy actions.
 */
export async function recordPrivacyFlagsRejected(
  d1: ModerationD1,
  cameraId: number,
  status: string,
  flaggers: number[],
  reviewer: Reviewer | null,
  verdictEventId: number | null,
): Promise<void> {
  const createdAt = new Date().toISOString();
  const statements: D1PreparedStatement[] = flaggers.map((contributorId) =>
    d1
      .prepare(
        `INSERT INTO moderation_events (entity, entity_id, previous_status, new_status, action, reason_code, note, actor, reviewer_id, actor_role, recused, escalated, second_reviewer_id, appeal_id, created_at)
         VALUES ('camera', ?, ?, ?, '${PRIVACY_FLAG_REJECTED_ACTION}', '${PRIVACY_FLAG_REJECTED_ACTION}', ?, ?, ?, ?, 0, 0, NULL, NULL, ?)`,
      )
      .bind(
        cameraId,
        status,
        status,
        JSON.stringify({ contributorId, verdictEventId }),
        `community:${contributorId}`,
        reviewer?.id ?? null,
        reviewer?.role ?? null,
        createdAt,
      ),
  );
  statements.push(
    d1
      .prepare(
        `INSERT INTO moderation_events (entity, entity_id, previous_status, new_status, action, reason_code, note, actor, reviewer_id, actor_role, recused, escalated, second_reviewer_id, appeal_id, created_at)
         VALUES ('camera', ?, ?, ?, '${MODERATOR_PRIVACY_CLEARED_ACTION}', '${MODERATOR_PRIVACY_CLEARED_ACTION}', ?, ?, ?, ?, 0, 0, NULL, NULL, ?)`,
      )
      .bind(
        cameraId,
        status,
        status,
        JSON.stringify({ rejectedFlags: flaggers.length, verdictEventId }),
        reviewer?.displayName ?? localModerator,
        reviewer?.id ?? null,
        reviewer?.role ?? null,
        createdAt,
      ),
    d1.prepare("DELETE FROM camera_community_actions WHERE camera_id = ? AND action_type = 'privacy'").bind(cameraId),
  );
  await d1.batch(statements);
}
