/**
 * Role -> action matrix (ADR 0009): which reviewer role may take which decision.
 *
 * Part of the moderation layer split out of the former db/moderation.ts
 * (behaviour unchanged). Public API: import from "../moderation".
 */
import type { ReviewerRole } from "./types";

// ---------------------------------------------------------------------------
// Role → action matrix. `approve` (publishing a normal record) is reserved to
// record reviewers and senior moderators; intake reviewers may triage
// (reject/hide) but never publish; the administrator may only escalate.
//
// `associate` (H1 correction → record outcome, t_69891619) links a still
// pending correction request to a record without deciding it. It is granted
// to the same record-facing roles that may `approve` — pointing a request at
// a specific record steers the eventual outcome, so it stays out of the
// intake reviewer's triage-only set (ADR 0009: intake may triage but never
// publish). The parser has always whitelisted `associate` for corrections;
// this matrix entry is what actually gates it server-side.
// ---------------------------------------------------------------------------

const rolePermissions: Record<ReviewerRole, ReadonlySet<string>> = {
  intake_reviewer: new Set<string>(["reject", "hide", "escalate"]),
  record_reviewer: new Set<string>(["approve", "reject", "hide", "mark-stale", "reverify", "associate", "escalate"]),
  senior_moderator: new Set<string>(["approve", "reject", "hide", "mark-stale", "reverify", "associate", "escalate"]),
  privacy_safety_lead: new Set<string>(["hide", "escalate"]),
  administrator: new Set<string>(["escalate"]),
};
// Only these roles may approve a camera or a correction request.
const approvalRoles: ReadonlySet<ReviewerRole> = new Set<ReviewerRole>(["record_reviewer", "senior_moderator"]);
// Only these roles may resolve an escalated item.
export const escalationResolverRoles: ReadonlySet<ReviewerRole> = new Set<ReviewerRole>([
  "senior_moderator",
  "privacy_safety_lead",
]);
// These decisions on a sensitive/flagged item require a second reviewer.
// Emergency `hide` intentionally stays single-person (DATA_TRUST: emergency
// hiding does not require two reviewers, but it is reviewed retrospectively).
export const secondReviewActions: ReadonlySet<string> = new Set(["approve", "reject", "reverify"]);
export function roleAllowsAction(role: ReviewerRole, action: string): boolean {
  if (!rolePermissions[role].has(action)) return false;
  if (action === "approve" && !approvalRoles.has(role)) return false;
  return true;
}
