import { env } from "cloudflare:workers";
import { classifyDuplicateMatch, textSimilarity, type MatchStrength } from "../app/lib/duplicate-detection";
import { PUBLIC_CAMERA_STATUSES } from "../app/lib/public-status";
import { LIKE_ESCAPE_CLAUSE, likeContainsPattern, SUGGEST_ADDRESS_MAX_LENGTH, SUGGEST_MAX_LIMIT, type RecordSuggestion } from "../app/lib/search";
import { titleSortKey } from "../app/lib/title-sort-key";
import { cachedCount } from "./count-cache";
import { confirmationCountsFor } from "./confirmations";
import { communityActionCountsFor, type CommunityActionCounts } from "./community-actions";
import { getImportBatchById, type ImportBatchPublic } from "./import-sources";

export type CameraRecord = {
  id: number;
  title: string;
  kind: string;
  manufacturer: string | null;
  observedOn: string | null;
  publishManufacturer: number;
  publishObservedOn: number;
  address: string | null;
  notes: string;
  latitude: number;
  longitude: number;
  // Field-of-view direction (migration 0035, kanban t_1b08fe12): compass
  // bearing 0-359 clockwise from north for DIRECTIONAL cameras; NULL for
  // non-directional / unknown. Invariant: a camera whose kind is DOME_KIND
  // always has direction NULL (domes render circular, never a triangle).
  direction: number | null;
  status: string;
  source: string;
  updated: string;
  description: string;
  // Freshness state: last_verified_at is the machine-readable ISO date of the
  // last successful verification; review_due_at is the scheduled recheck date
  // (last_verified_at + review_interval_months). A verified record is only
  // published as current while it is inside this review window.
  lastVerifiedAt: string | null;
  reviewDueAt: string | null;
  reviewIntervalMonths: number;
  createdAt: string;
};

/** Public read boundary: the private `notes` field must never leave this type. */
export type PublicCameraRecord = Omit<CameraRecord, "notes"> & {
  /**
   * Decayed community-verification count (ADR 0018 §2.3). Aggregate only —
   * never attribution to any profile. Set by getPublicCameraById and the
   * paginated list (one GROUP BY IN query, no N+1); the full-list / nearby /
   * bbox surfaces keep their historical shape and do not populate it.
   */
  confirmationCount: number;
  /** Aggregated community-action counts (ADR 0021 §10.2): COUNT DISTINCT, never weights. */
  usefulCount: number;
  confirmCount: number;
  goneCount: number;
  problemCount: number;
  privacyCount: number;
  /**
   * Import provenance (import pipeline FASE C, t_4dbce318): present only
   * for records imported from a public dataset (cameras.import_batch_id
   * set) — the batch's source name, licence and links, exactly as
   * persisted by the runner. `null` for community reports and the demo
   * seed. Populated by the two by-id resolvers (detail page provenance
   * line); list surfaces keep their historical shape (no N+1 over
   * thousands of rows).
   */
  importBatch?: ImportBatchPublic | null;
};

/**
 * Zone-level coordinate precision for the public boundary (decision 2026-07-31,
 * ADR 0008; TERMS_OF_USE.md § 8.4): published coordinates are rounded to
 * ~4 decimal places (~10 m). The exact location is stored in the database and
 * remains visible only to moderators (db/moderation.ts reads the raw columns).
 * Every public read path (directory list, by-id lookup, exports, search) must
 * pass through this rounding so the ~10 m promise holds on every surface.
 */
export function roundPublicCoordinate(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * The schema (tables, metadata columns, indexes) is applied exclusively by
 * the Drizzle migrations in `drizzle/` (wrangler d1 migrations apply).
 * This function performs no runtime bootstrap and seeds no demo data.
 */
export async function getD1() {
  if (!env.DB) throw new Error("Database binding unavailable");
  return env.DB;
}

export const freshnessWindows = ["7d", "30d", "90d", "all"] as const;
export type FreshnessWindow = (typeof freshnessWindows)[number];
export type PublicCameraFilters = {
  kind?: string;
  freshness?: FreshnessWindow;
  q?: string;
  /** A-Z directory seek: titles that start with this single ASCII letter. */
  initial?: string;
  state?: "confirmed" | "never";
  origin?: "reports" | "imported";
  sort?: "alphabetical" | "useful" | "recent" | "confirmations";
  /** Cursor-based pagination for alphabetical sort: (title, id) of last record; the db derives title_sort_key from the title. */
  after?: { title: string; id: number };
};
export const PUBLIC_CAMERA_SORT_OPTIONS = ["alphabetical", "useful", "recent", "confirmations"] as const;

/**
 * Canonical stored kind value for dome cameras (kanban t_1b08fe12). A dome
 * has no directional field of view — the map renders it circular — so any
 * supplied `direction` is ignored and stored as NULL whenever the final
 * kind is a dome. The value mirrors the frontend KIND_OPTIONS
 * (app/records/[id]/edit/page.tsx, app/components/home/ReportForm.tsx);
 * the backend treats `kind` as a controlled string, not a whitelist.
 */
export const DOME_KIND = "Fixed dome";

// Domain decision (F0, FRONTEND_PLAN § 3.2.6): the public freshness windows
// answer "when was this last verified on the ground?", so they are anchored
// on `last_verified_at`, not on `updated` (which also moves on non-verifying
// moderation edits such as a title fix). The moderation write path already
// sets last_verified_at on approve/reverify, and migration 0019 backfills it
// for legacy verified rows from their recovered verification timestamp.
function freshnessCutoff(freshness: Exclude<FreshnessWindow, "all">, nowMs: number = Date.now()): string {
  const days = Number.parseInt(freshness, 10);
  return new Date(nowMs - days * 24 * 60 * 60 * 1000).toISOString();
}
export function publicCameraPredicate(nowIso: string): { sql: string; parameters: string[] } {
  // The shared public-read predicate, derived from PUBLIC_CAMERA_STATUSES
  // (app/lib/public-status.ts) — never hand-written into a query:
  //
  //   status IN (?, ?) AND (status = 'demo' OR review_due_at IS NULL OR review_due_at >= ?)
  //
  // The IN whitelist is generated from the single constant, and the freshness
  // carve-out keeps `demo` illustrative records public without a schedule while
  // every other public status must still be current at read time. Every public
  // query (directory list, by-id lookup, facets, bbox) shares this predicate so
  // a status change takes effect on every surface at once.
  //
  // ADR 0008 demo gate (audit CTO #7, t_d7a4b99b): `demo` records are
  // prototype-only and purged before launch (retention schedule R12); they
  // must NEVER cross a public surface in production ("mai esportati a un
  // pubblico"). Outside ENVIRONMENT=development the gate clause below removes
  // them from EVERY public read (JSON list, CSV/GeoJSON exports, bbox, by-id,
  // nearby, search, facets) — fail-closed, so a forgotten R12 purge degrades
  // to "demo invisible on all public surfaces", never to "demo served".
  //
  // Index usability (perf pass 2026-11): with the gate closed, `demo` is also
  // dropped from the BOUND whitelist, so the IN list holds one status and
  // SQLite rewrites `status IN (?)` to `status = ?`. An equality on the
  // leading column lets the (status, <sort key>) composite indexes serve the
  // ORDER BY directly (e.g. cameras_status_title_sort_key_idx for the
  // alphabetical directory); a two-value IN forced a temp B-tree sort. The
  // `status != 'demo'` clause stays as the fail-closed belt-and-braces gate.
  const statuses = PUBLIC_CAMERA_STATUSES.filter((status) => status !== "demo" || demoRecordsPublic());
  const placeholders = statuses.map(() => "?").join(", ");
  const demoGate = demoRecordsPublic() ? "" : " AND status != 'demo'";
  return {
    sql: `status IN (${placeholders}) AND (status = 'demo' OR review_due_at IS NULL OR review_due_at >= ?)${demoGate}`,
    parameters: [...statuses, nowIso],
  };
}

/**
 * ADR 0008 demo gate (audit CTO #7, t_d7a4b99b): are `demo` records visible
 * on public surfaces? The illustrative demo seed is a LOCAL DEVELOPMENT
 * fixture only (retention schedule R12: purged before launch), so the gate is
 * fail-closed and follows the codebase-wide ENVIRONMENT convention
 * (worker-configuration.d.ts; moderation demo actor selector t_6b61fc3f):
 * only the exact value "development" enables demo visibility — unset or any
 * other value behaves as production.
 */
export function demoRecordsPublic(): boolean {
  return env.ENVIRONMENT === "development";
}

/**
 * Page size for the full public list (Workers OOM, 2026-11). Paging is
 * MANDATORY, not an optimisation: the exports used to read the whole
 * public set (~273k rows) in ONE SELECT, which both exceeded the 128 MB
 * Worker isolate limit and — since 2026-11-04 — exceeds D1's 50 MB maximum
 * query result size, so the single query fails on D1 itself whatever the
 * Worker does with it. listPublicCameras therefore always sends a LIMIT of
 * at most this size (~0.5 MB per page), and the CSV/GeoJSON exports walk it
 * in keyset pages and stream each page out. 1000 rows/page keeps a 273k
 * export at ~274 D1 queries, far below the Workers Paid per-invocation
 * subrequest budget (10,000).
 */
export const PUBLIC_CAMERAS_EXPORT_PAGE_SIZE = 1000;

export type PublicCameraListOptions = {
  /**
   * Keyset cursor for the export walk: only rows with `id < beforeId`.
   * The list is ORDER BY id DESC, so passing the last id of the previous
   * page yields the next page without OFFSET (index seek on the implicit
   * rowid of cameras_status_idx).
   */
  beforeId?: number;
  /**
   * Page size, clamped to [1, PUBLIC_CAMERAS_EXPORT_PAGE_SIZE]; omitted =
   * PUBLIC_CAMERAS_EXPORT_PAGE_SIZE. There is deliberately no unbounded
   * mode: a caller that needs every row walks the pages with `beforeId`.
   */
  limit?: number;
  /**
   * ISO instant used for BOTH the review-window predicate and the freshness
   * cutoff. A paged export pins it once so every page shares the same
   * visibility boundary, exactly like the former single SELECT.
   */
  now?: string;
};

export async function listPublicCameras(
  nowIsoOrFilters?: string | PublicCameraFilters,
  options: PublicCameraListOptions = {},
): Promise<PublicCameraRecord[]> {
  const d1 = await getD1();
  // The first argument is either a review-window boundary (ISO string, as used
  // by the freshness-reverification suite) or a filter object (directory UI /
  // public API route). A string selects the boundary at a specific instant;
  // filter objects evaluate the boundary at `options.now`, or "now".
  const filters =
    typeof nowIsoOrFilters === "string" ? undefined : nowIsoOrFilters;
  const nowIso =
    options.now ??
    (typeof nowIsoOrFilters === "string"
      ? nowIsoOrFilters
      : new Date().toISOString());
  const parameters: (string | number)[] = [];
  // Public visibility boundary: derived from PUBLIC_CAMERA_STATUSES — only
  // `demo` records and `verified` records still inside their review window
  // (or without a schedule, i.e. not provably stale) are presented as
  // current. This mirrors isPubliclyCurrent() in db/freshness.ts.
  const { sql: publicPredicate, parameters: predicateParameters } = publicCameraPredicate(nowIso);
  parameters.push(...predicateParameters);
  let query = `SELECT id, title, kind, CASE WHEN publish_manufacturer = 1 THEN manufacturer ELSE NULL END AS manufacturer, CASE WHEN publish_observed_on = 1 THEN observed_on ELSE NULL END AS observedOn, publish_manufacturer AS publishManufacturer, publish_observed_on AS publishObservedOn, address, latitude, longitude, direction, status, source, updated, description, last_verified_at AS lastVerifiedAt, review_due_at AS reviewDueAt, review_interval_months AS reviewIntervalMonths, created_at AS createdAt FROM cameras WHERE ${publicPredicate}`;
  if (filters?.kind) {
    query += " AND kind = ?";
    parameters.push(filters.kind);
  }
  if (filters?.freshness && filters.freshness !== "all") {
    query += " AND last_verified_at >= ?";
    parameters.push(freshnessCutoff(filters.freshness, Date.parse(nowIso)));
    // No GLOB anti-label filter here: migration 0019 normalised every
    // non-ISO `updated` value to a real timestamp, and the freshness window
    // itself is anchored on `last_verified_at` (domain decision, § 3.2.6), so
    // the comparison is always meaningful and the composite
    // (status, last_verified_at) index is usable — a GLOB would defeat the
    // index seek.
  }
  if (options.beforeId !== undefined) {
    query += " AND id < ?";
    parameters.push(Math.trunc(options.beforeId));
  }
  // Always bounded (see PUBLIC_CAMERAS_EXPORT_PAGE_SIZE): an unbounded
  // SELECT over the public set exceeds D1's 50 MB result cap.
  query += " ORDER BY id DESC LIMIT ?";
  parameters.push(Math.min(Math.max(Math.trunc(options.limit ?? PUBLIC_CAMERAS_EXPORT_PAGE_SIZE) || PUBLIC_CAMERAS_EXPORT_PAGE_SIZE, 1), PUBLIC_CAMERAS_EXPORT_PAGE_SIZE));
  const result = await d1.prepare(query).bind(...parameters).all<PublicCameraRecord>();
  return result.results.map((record) => ({ ...record, latitude: roundPublicCoordinate(record.latitude), longitude: roundPublicCoordinate(record.longitude) }));
}

/** Default and hard-max page size for the public JSON list (audit t_2ee58c08, gap #1). */
export const PUBLIC_CAMERAS_PAGE_DEFAULT_LIMIT = 500;
/**
 * Hard-max page size for the public JSON list (kanban t_e11080eb): raised
 * from 500 to 2000 when the dataset grew past ~30k records. The /directory
 * client walk (use-public-cameras.ts) pages through the WHOLE public set at
 * this size; at 500/page a 31,926-record dataset needs 64 requests, which
 * alone can exhaust the per-caller read rate limit (60/min) and blank the
 * directory with 429s mid-walk. 2000/page → 16 requests, comfortably inside
 * the budget even with concurrent map traffic. The per-page payload stays
 * bounded (same ~10 m rounding and count queries as before; the counts
 * helpers already chunk their IN (...) at 100 ids, so a bigger page is not
 * a bigger single query).
 */
export const PUBLIC_CAMERAS_PAGE_MAX_LIMIT = 2000;

export type PublicCameraListPage = {
  records: PublicCameraRecord[];
  /**
   * Total number of records matching the filters, independent of the page.
   * `null` when the caller opted out of the COUNT with `count: false` (the
   * client walk never needs the exact total — `nextOffset` drives it, and
   * the probe below computes it without scanning the whole table).
   */
  total: number | null;
  /** Offset of the next page, or null when the current page is the last one. */
  nextOffset: number | null;
  /**
   * True when the page is a DECIMATED SAMPLE (bbox area over
   * BBOX_MAX_AREA_SQ_DEG): a deterministic subset (ROWID modulo) of the
   * records inside the box, ~BBOX_DECIMATION_THRESHOLD points, with
   * nextOffset ALWAYS null — the client shows the coverage in one request
   * and zooms in for the full detail.
   */
  decimated?: boolean;
};

/** The key of the saved public record total in `public_stats` (migration 0048). */
export const PUBLIC_CAMERAS_TOTAL_KEY = "public_cameras_total";

/**
 * Recomputes the public record total and saves it (once a day, from the 03:00
 * UTC cron). The COUNT runs here only; a failure throws before the upsert, so
 * the last saved value stays in place.
 */
export async function refreshPublicCameraTotal(nowIso: string = new Date().toISOString()): Promise<number> {
  const d1 = await getD1();
  const { sql: publicPredicate, parameters } = publicCameraPredicate(nowIso);
  const row = await d1.prepare(`SELECT COUNT(*) AS total FROM cameras WHERE ${publicPredicate}`).bind(...parameters).first<{ total: number }>();
  const total = row?.total ?? 0;
  await d1
    .prepare("INSERT INTO public_stats (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(PUBLIC_CAMERAS_TOTAL_KEY, total, nowIso)
    .run();
  return total;
}

/** The saved public record total, or null when no refresh has run yet. */
export async function readStoredPublicCameraTotal(): Promise<number | null> {
  const d1 = await getD1();
  const row = await d1.prepare("SELECT value FROM public_stats WHERE key = ?").bind(PUBLIC_CAMERAS_TOTAL_KEY).first<{ value: number }>();
  return row && Number.isFinite(row.value) ? row.value : null;
}

/**
 * Paginated variant of listPublicCameras for the default JSON directory.
 *
 * The default JSON payload must stay bounded as the dataset grows, while the
 * CSV/GeoJSON exports remain complete snapshots (they walk
 * listPublicCameras in keyset pages and stream the body). The page shares the same public predicate, the same
 * publish-flag CASEs and the same ~10 m coordinate rounding as the full
 * list, and ORDER BY id DESC keeps offsets stable between requests. `limit`
 * is clamped to [1, PUBLIC_CAMERAS_PAGE_MAX_LIMIT] and `offset` to >= 0 at
 * the db boundary, so a caller can never request an unbounded page.
 */
export async function listPublicCamerasPage(
  nowIsoOrFilters?: string | PublicCameraFilters,
  options: { limit: number; offset: number; count?: boolean | "stored" } = { limit: PUBLIC_CAMERAS_PAGE_DEFAULT_LIMIT, offset: 0 },
): Promise<PublicCameraListPage> {
  const d1 = await getD1();
  // Same dual first argument as listPublicCameras: an ISO boundary string
  // (freshness-reverification suite) or a filter object (directory route).
  const filters = typeof nowIsoOrFilters === "string" ? undefined : nowIsoOrFilters;
  const nowIso = typeof nowIsoOrFilters === "string" ? nowIsoOrFilters : new Date().toISOString();
  // Defensive clamp: the route already validates, but the db boundary never
  // trusts its caller with an unbounded page size.
  const limit = Math.min(Math.max(Math.trunc(options.limit) || PUBLIC_CAMERAS_PAGE_DEFAULT_LIMIT, 1), PUBLIC_CAMERAS_PAGE_MAX_LIMIT);
  const offset = Math.max(Math.trunc(options.offset) || 0, 0);
  // `count: false` (D1 rows-read optimization, 2026-08-12): the client walk
  // only needs `nextOffset` to stop — the exact `total` costs a full-set
  // COUNT scan on EVERY page. When opted out, the page SELECT fetches
  // limit+1 rows: one extra row answers "is there a next page?" with the
  // same cost as the page itself, and `total` is reported as null.
  const withCount = options.count !== false;
  const parameters: string[] = [];
  const { sql: publicPredicate, parameters: predicateParameters } = publicCameraPredicate(nowIso);
  parameters.push(...predicateParameters);
  let query = `FROM cameras WHERE ${publicPredicate}`;
  if (filters?.kind) {
    query += " AND kind = ?";
    parameters.push(filters.kind);
  }
  if (filters?.freshness && filters.freshness !== "all") {
    query += " AND last_verified_at >= ?";
    parameters.push(freshnessCutoff(filters.freshness));
    // Same normalisation + last_verified_at anchor note as listPublicCameras:
    // migration 0019 made every `updated` value ISO, the freshness window is
    // anchored on last_verified_at, so no GLOB is needed and the composite
    // index stays usable.
  }
  if (filters?.q) {
    // LIKE wildcards in the user text are escaped (audit 2026-11): "%" or
    // "_" typed in the search box match themselves, never "anything".
    query += ` AND (title LIKE ? ${LIKE_ESCAPE_CLAUSE} OR address LIKE ? ${LIKE_ESCAPE_CLAUSE} OR kind LIKE ? ${LIKE_ESCAPE_CLAUSE} OR source LIKE ? ${LIKE_ESCAPE_CLAUSE})`;
    const needle = likeContainsPattern(filters.q);
    parameters.push(needle, needle, needle, needle);
  }
  if (filters?.initial) {
    // A–Z seek: a range on title_sort_key (cameras_status_title_sort_key_idx).
    // The key starts with the ASCII-folded first character of the title, so
    // ['x', 'y') is exactly "title starts with X or x" (the old
    // `title COLLATE NOCASE LIKE 'X%'`), but index-backed. The route only
    // lets a single A-Z letter through; anything else is ignored here.
    const letter = filters.initial.toLowerCase();
    if (/^[a-z]$/.test(letter)) {
      query += " AND title_sort_key >= ? AND title_sort_key < ?";
      parameters.push(letter, String.fromCharCode(letter.charCodeAt(0) + 1));
    }
  }
  if (filters?.state === "confirmed") query += " AND last_verified_at IS NOT NULL";
  if (filters?.state === "never") query += " AND last_verified_at IS NULL";
  if (filters?.origin === "reports") query += " AND source = 'Community report'";
  if (filters?.origin === "imported") query += " AND source LIKE 'import:%'";
  
  // Cursor-based pagination for alphabetical sort (keyset pagination) on
  // (title_sort_key ASC, id DESC) — the same tuple as the ORDER BY below, so
  // ties on the key are broken by id and no row is skipped or repeated
  // across a page boundary. The wire cursor stays (after_title, after_id):
  // the key is a pure function of the title, so the server derives it here
  // and cursors issued before migration 0047 remain valid.
  // Written as `k >= ? AND (k > ? OR id < ?)` — the same row set as
  // `k > ? OR (k = ? AND id < ?)` — so the leading range term lets SQLite
  // SEEK cameras_status_title_sort_key_idx to the cursor instead of walking
  // the index from the first key (an OR at the top level is not seekable).
  if (filters?.after && filters.sort === "alphabetical") {
    const afterKey = titleSortKey(filters.after.title);
    query += " AND title_sort_key >= ? AND (title_sort_key > ? OR id < ?)";
    parameters.push(afterKey, afterKey, String(filters.after.id));
  }
  
  let total: number | null = null;
  if (withCount) {
    // count=stored (home counter, opt-in): the unfiltered total is read from
    // the value saved by the daily refresh, so a visit runs no COUNT. Filtered
    // queries and the directory walk never take this path: a stale total
    // there would end a walk early.
    const unfiltered = query === `FROM cameras WHERE ${publicPredicate}`;
    const stored = options.count === "stored" && unfiltered ? await readStoredPublicCameraTotal() : null;
    if (stored !== null) {
      total = stored;
    } else {
      const countSql = `SELECT COUNT(*) AS total ${query}`;
      total = await cachedCount(countSql, parameters, async () => (await d1.prepare(countSql).bind(...parameters).first<{ total: number }>())?.total ?? 0);
      if (options.count === "stored" && unfiltered) {
        // First read before any refresh: seed the row once. DO NOTHING keeps a
        // fresher value written by the cron in the meantime.
        await d1
          .prepare("INSERT INTO public_stats (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING")
          .bind(PUBLIC_CAMERAS_TOTAL_KEY, total, new Date().toISOString())
          .run();
      }
    }

    // Pagination guard (kanban t_e86c91c4): an offset at/beyond the dataset
    // total can never return records — answer an empty page WITHOUT running
    // the SELECT, so a hostile ?offset=9007199254740991 cannot force an
    // astronomical SQL OFFSET on the D1. The old transport cap
    // (MAX_PAGE_OFFSET = 10000, app/lib/input-limits.ts, PR #250) rejected
    // offsets past 10000 outright, which broke the legitimate client walk
    // once the dataset grew past 10000 records (empty /directory); the db
    // boundary knows the real total and stops pagination exactly where the
    // data ends — no fixed cap for the dataset to outgrow.
    if (offset >= total) {
      return { records: [], total, nextOffset: null };
    }
  }

  // Sort ordering (ADR 0021 §10.1, kanban t_a9f23581 FASE 2): whitelist
  // approach — the route validates, the DB boundary never inlines raw strings.
  // Default (no sort filter present): ORDER BY id DESC (INVARIANT).
  let orderBy = "ORDER BY id DESC";
  if (filters?.sort === "useful") {
    orderBy = "ORDER BY (SELECT COALESCE(SUM(weight),0) FROM camera_community_actions WHERE camera_id=cameras.id AND action_type='like') DESC, id DESC";
  } else if (filters?.sort === "recent") {
    orderBy = "ORDER BY updated DESC, id DESC";
  } else if (filters?.sort === "confirmations") {
    // NULLS LAST: records never confirmed sort to the bottom (SQLite: IS NULL first).
    orderBy = "ORDER BY last_verified_at IS NULL, last_verified_at DESC, id DESC";
  } else if (filters?.sort === "alphabetical") {
    // Natural order (migration 0047): "Telecamera 2" before "Telecamera 10".
    orderBy = "ORDER BY title_sort_key ASC, id DESC";
  }

  // Probe fetch: limit+1 rows when counting is disabled (see `withCount`).
  const fetched = await d1
    .prepare(`SELECT id, title, kind, CASE WHEN publish_manufacturer = 1 THEN manufacturer ELSE NULL END AS manufacturer, CASE WHEN publish_observed_on = 1 THEN observed_on ELSE NULL END AS observedOn, publish_manufacturer AS publishManufacturer, publish_observed_on AS publishObservedOn, address, latitude, longitude, direction, status, source, updated, description, last_verified_at AS lastVerifiedAt, review_due_at AS reviewDueAt, review_interval_months AS reviewIntervalMonths, created_at AS createdAt ${query} ${orderBy} LIMIT ? OFFSET ?`)
    .bind(...parameters, withCount ? limit : limit + 1, offset)
    .all<PublicCameraRecord>();
  const result = withCount ? fetched : { results: fetched.results.slice(0, limit) };
  const nextOffset = withCount
    ? (offset + result.results.length < (total ?? 0) ? offset + result.results.length : null)
    : (fetched.results.length > limit ? offset + limit : null);
  const ids = result.results.map((record) => record.id);
  // Community-verification counts (ADR 0018 §2.3): one GROUP BY IN query for
  // the whole page — never an N+1 per record. The counts are decayed (only
  // confirmations at/after last_verified_at count).
  // Community-action counts (ADR 0021 §10.2): COUNT DISTINCT, never weights.
  // The two aggregates are independent reads → ONE parallel wave instead of
  // two serialized ones (each is itself chunk-parallel, see confirmations.ts).
  const [confirmationCounts, actionCounts] = ids.length > 0
    ? await Promise.all([confirmationCountsFor(ids), communityActionCountsFor(ids)])
    : [new Map<number, number>(), new Map<number, CommunityActionCounts>()];
  const records = result.results.map((record) => ({
    ...record,
    latitude: roundPublicCoordinate(record.latitude),
    longitude: roundPublicCoordinate(record.longitude),
    confirmationCount: confirmationCounts.get(record.id) ?? 0,
    usefulCount: actionCounts.get(record.id)?.like ?? 0,
    confirmCount: actionCounts.get(record.id)?.confirm ?? 0,
    goneCount: actionCounts.get(record.id)?.gone ?? 0,
    problemCount: actionCounts.get(record.id)?.problem ?? 0,
    privacyCount: actionCounts.get(record.id)?.privacy ?? 0,
  }));
  return { records, total, nextOffset };
}
/**
 * Search-as-you-type suggestions (GET /api/cameras/suggest, 2026-11).
 *
 * A compact, bounded read for the suggestion dropdowns (home hero, map,
 * directory): the shared public predicate (public statuses only, demo gate,
 * review window), a case-insensitive contains-match on the public text
 * fields title / address / kind with LIKE wildcards ESCAPED, and ONLY the
 * fields a suggestion row renders — id, title, kind and a short address
 * excerpt. No coordinates, no private fields, no counts (no per-row aggregates: the
 * dropdown asks on every pause in typing, so the query must stay one cheap
 * SELECT). Ordered by the natural title key so the
 * (status, title_sort_key) index serves the ORDER BY and the scan stops
 * after `limit` matches.
 */
export async function suggestPublicCameras(text: string, limit: number): Promise<RecordSuggestion[]> {
  const d1 = await getD1();
  const boundedLimit = Math.min(Math.max(Math.trunc(limit) || 1, 1), SUGGEST_MAX_LIMIT);
  const { sql: publicPredicate, parameters } = publicCameraPredicate(new Date().toISOString());
  const needle = likeContainsPattern(text);
  const result = await d1
    .prepare(`SELECT id, title, kind, address FROM cameras WHERE ${publicPredicate} AND (title LIKE ? ${LIKE_ESCAPE_CLAUSE} OR address LIKE ? ${LIKE_ESCAPE_CLAUSE} OR kind LIKE ? ${LIKE_ESCAPE_CLAUSE}) ORDER BY title_sort_key ASC, id DESC LIMIT ?`)
    .bind(...parameters, needle, needle, needle, boundedLimit)
    .all<RecordSuggestion>();
  return result.results.map((row) => {
    const address = typeof row.address === "string" ? row.address.trim() : "";
    return {
      id: row.id,
      title: row.title,
      kind: row.kind,
      address: address ? address.slice(0, SUGGEST_ADDRESS_MAX_LENGTH) : null,
    };
  });
}

export type NearbyPublicCameraRecord = PublicCameraRecord & { distanceMeters: number };
function distanceInMeters(fromLatitude: number, fromLongitude: number, toLatitude: number, toLongitude: number) { const earthRadiusMeters = 6_371_000; const toRadians = (degrees: number) => degrees * Math.PI / 180; const latitudeDelta = toRadians(toLatitude - fromLatitude); const longitudeDelta = toRadians(toLongitude - fromLongitude); const latitudeStart = toRadians(fromLatitude); const latitudeEnd = toRadians(toLatitude); const haversine = Math.sin(latitudeDelta / 2) ** 2 + Math.cos(latitudeStart) * Math.cos(latitudeEnd) * Math.sin(longitudeDelta / 2) ** 2; return 2 * earthRadiusMeters * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine)); }
/**
 * Bounding-box pre-filter for the proximity searches.
 *
 * `findNearbyPublicCameras` and `searchPublicCamerasNear` used to load the
 * whole public dataset (`listPublicCameras()`, no LIMIT, no geographic
 * filter) and run haversine in JS over every record — O(N) per request.
 * This variant narrows the candidate set to an approximate lat/lon box
 * around the query point (~1° latitude ≈ 111 km), so the exact haversine
 * pass runs only over the box. D1 has no spatial index: the box is a
 * selective filter, not a true index, but it drops the candidate set from
 * O(N) to O(box) (audit gap t_2ee58c08).
 *
 * The returned records carry the exact same public shape as
 * `listPublicCameras` (same public predicate, same publish-flag CASEs,
 * same coordinate rounding) so both callers keep their existing contracts.
 */
export async function listPublicCamerasNear(
  latitude: number,
  longitude: number,
  radiusMeters: number,
  nowIso: string = new Date().toISOString(),
  options?: { rawCoordinates?: boolean },
): Promise<PublicCameraRecord[]> {
  const d1 = await getD1();
  const { sql: publicPredicate, parameters: predicateParameters } = publicCameraPredicate(nowIso);
  // ~1° of latitude ≈ 111,320 m; longitude degrees shrink with cos(latitude).
  // Clamp cos to a small floor so a polar query degrades to a wider (still
  // correct) box instead of dividing by zero. The box may extend past the
  // ±180° antimeridian; BETWEEN then covers the intersection with the stored
  // range, which is the correct conservative pre-filter.
  //
  // The box is widened by a fixed padding because the public boundary rounds
  // coordinates to ~4 decimals (~10 m, ADR 0008): a record whose RAW
  // coordinates sit just outside the radius can round to a point inside it,
  // and the old full-scan path (which measured distance on the rounded
  // values) would have returned it. Padding the box by more than the maximum
  // rounding displacement (~8 m diagonal) guarantees the exact haversine
  // pass below still sees every record the old path would have seen — the
  // box only ever removes records that are provably outside the radius.
  const ROUNDING_PADDING_METERS = 15;
  const latitudeDelta = (radiusMeters + ROUNDING_PADDING_METERS) / 111_320;
  const longitudeDelta = (radiusMeters + ROUNDING_PADDING_METERS) / (111_320 * Math.max(Math.cos((latitude * Math.PI) / 180), 0.01));
  const parameters = [
    ...predicateParameters,
    latitude - latitudeDelta,
    latitude + latitudeDelta,
    longitude - longitudeDelta,
    longitude + longitudeDelta,
  ];
  const query = `SELECT id, title, kind, CASE WHEN publish_manufacturer = 1 THEN manufacturer ELSE NULL END AS manufacturer, CASE WHEN publish_observed_on = 1 THEN observed_on ELSE NULL END AS observedOn, publish_manufacturer AS publishManufacturer, publish_observed_on AS publishObservedOn, address, latitude, longitude, direction, status, source, updated, description, last_verified_at AS lastVerifiedAt, review_due_at AS reviewDueAt, review_interval_months AS reviewIntervalMonths, created_at AS createdAt FROM cameras WHERE ${publicPredicate} AND latitude BETWEEN ? AND ? AND longitude BETWEEN ? AND ? ORDER BY id DESC`;
  const result = await d1.prepare(query).bind(...parameters).all<PublicCameraRecord>();
  // Internal raw read for the duplicate check only (INTERNAL ONLY, same rule
  // as listPublicCameras' rounding boundary): the pre-submit duplicate
  // check measures distance on the exact stored position, then re-rounds at
  // response projection. Public callers always take the rounded projection.
  if (options?.rawCoordinates) return result.results;
  return result.results.map((record) => ({ ...record, latitude: roundPublicCoordinate(record.latitude), longitude: roundPublicCoordinate(record.longitude) }));
}
export type DuplicateCandidateRecord = NearbyPublicCameraRecord & { similarity: number; matchStrength: MatchStrength };
export async function findNearbyPublicCameras(latitude: number, longitude: number, radiusMeters: number, duplicateInput?: { title?: string; address?: string; kind?: string }): Promise<DuplicateCandidateRecord[]> { const records = await listPublicCamerasNear(latitude, longitude, radiusMeters, undefined, { rawCoordinates: true }); const submittedText = [duplicateInput?.title, duplicateInput?.address, duplicateInput?.kind].filter(Boolean).join(" "); const hasTextSignal = submittedText.trim().length > 0; return records.map((record) => { const distanceMeters = distanceInMeters(latitude, longitude, record.latitude, record.longitude); const similarity = hasTextSignal ? textSimilarity(submittedText, [record.title, record.address ?? "", record.kind].join(" ")) : 0; return { ...record, distanceMeters, similarity, matchStrength: classifyDuplicateMatch(distanceMeters, similarity, hasTextSignal) }; }).filter((record) => record.distanceMeters <= radiusMeters).sort((first, second) => first.distanceMeters - second.distanceMeters || second.similarity - first.similarity).slice(0, 8).map((record) => ({ ...record, latitude: roundPublicCoordinate(record.latitude), longitude: roundPublicCoordinate(record.longitude) })); }
/**
 * Area search for the locality/address/coordinate route (GET /api/cameras/search).
 *
 * Deliberately separate from `findNearbyPublicCameras`: that helper serves the
 * pre-submit duplicate warning (bounded radius, internal similarity signals,
 * and a fixed 8-result cap). A directory search must instead return every
 * reviewed public record near the resolved place — without duplicate-detection
 * internals — so the client can show a truthful result count and never present
 * a capped list as the complete picture.
 */
export async function searchPublicCamerasNear(latitude: number, longitude: number, radiusMeters: number): Promise<NearbyPublicCameraRecord[]> {
  const records = await listPublicCamerasNear(latitude, longitude, radiusMeters);
  return records.map((record) => ({ ...record, distanceMeters: distanceInMeters(latitude, longitude, record.latitude, record.longitude) }))
    .filter((record) => record.distanceMeters <= radiusMeters)
    .sort((first, second) => first.distanceMeters - second.distanceMeters);
}
export async function createPendingCamera(input: { title: string; kind: string; manufacturer: string | null; observedOn: string | null; address: string; notes: string; latitude: number; longitude: number; direction?: number | null; contributorId?: number | null }): Promise<CameraRecord> { const d1 = await getD1(); const now = new Date().toISOString(); const result = await d1.prepare("INSERT INTO cameras (title, title_sort_key, kind, manufacturer, observed_on, publish_manufacturer, publish_observed_on, address, notes, latitude, longitude, direction, status, source, updated, description, contributor_id, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, 'pending', 'Community report', ?, '', ?, ?) RETURNING id, title, kind, manufacturer, observed_on AS observedOn, publish_manufacturer AS publishManufacturer, publish_observed_on AS publishObservedOn, address, notes, latitude, longitude, direction, status, source, updated, description, contributor_id AS contributorId, last_verified_at AS lastVerifiedAt, review_due_at AS reviewDueAt, review_interval_months AS reviewIntervalMonths, created_at AS createdAt").bind(input.title, titleSortKey(input.title), input.kind, input.manufacturer, input.observedOn, input.address || null, input.notes, input.latitude, input.longitude, input.direction ?? null, now, input.contributorId ?? null, now).first<CameraRecord & { contributorId: number | null }>(); if (!result) throw new Error("Report could not be stored"); return result; }

/**
 * Immediate-publication report insert (ADR 0021 §1, FASE 3 UI): a verified
 * contributor's report lands DIRECTLY as `active` — public in the list, map,
 * GeoJSON and record page from the first millisecond — and appends the
 * opening `published` row of the public lifecycle history (ADR §7) in the
 * same atomic batch. No `pending`, no queue row, no moderation signature.
 *
 * The legacy `createPendingCamera` above is intentionally untouched: the
 * moderation queue survives for legal-emergency flows and its tests.
 */
export async function createCamera(input: { title: string; kind: string; manufacturer: string | null; observedOn: string | null; address: string; notes: string; latitude: number; longitude: number; direction?: number | null; contributorId?: number | null }): Promise<CameraRecord> {
  const d1 = await getD1();
  const now = new Date().toISOString();
  const result = await d1.prepare("INSERT INTO cameras (title, title_sort_key, kind, manufacturer, observed_on, publish_manufacturer, publish_observed_on, address, notes, latitude, longitude, direction, status, source, updated, description, contributor_id, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, 'active', 'Community report', ?, '', ?, ?) RETURNING id, title, kind, manufacturer, observed_on AS observedOn, publish_manufacturer AS publishManufacturer, publish_observed_on AS publishObservedOn, address, notes, latitude, longitude, direction, status, source, updated, description, contributor_id AS contributorId, last_verified_at AS lastVerifiedAt, review_due_at AS reviewDueAt, review_interval_months AS reviewIntervalMonths, created_at AS createdAt").bind(input.title, titleSortKey(input.title), input.kind, input.manufacturer, input.observedOn, input.address || null, input.notes, input.latitude, input.longitude, input.direction ?? null, now, input.contributorId ?? null, now).first<CameraRecord & { contributorId: number | null }>();
  if (!result) throw new Error("Report could not be stored");
  // Opening public lifecycle event: `published` (ADR §7.2). Unattributed —
  // the public history never carries the contributor id. Fail-open logging:
  // the record is already public; a lost opening event must never roll back
  // the report itself.
  try {
    await d1.prepare("INSERT INTO camera_lifecycle_events (camera_id, event_type, detail, created_at) VALUES (?, 'published', NULL, ?)").bind(result.id, now).run();
  } catch (error) {
    console.error("createCamera: published lifecycle event failed", error);
  }
  return result;
}
/**
 * Attach import provenance (FASE C, t_4dbce318): one indexed lookup by
 * primary key, only when the row carries an import_batch_id — community
 * reports and demo rows resolve to `null` without a query.
 */
async function attachImportBatch<T extends { importBatchId?: number | null }>(
  record: T,
): Promise<T & { importBatch?: ImportBatchPublic | null }> {
  if (!record.importBatchId) return { ...record, importBatch: null };
  return { ...record, importBatch: await getImportBatchById(record.importBatchId) };
}

export async function getPublicCameraById(id: number, nowIso: string = new Date().toISOString()): Promise<PublicCameraRecord | null> {
  const d1 = await getD1();
  // Same shared public predicate as listPublicCameras: only records whose
  // status is in PUBLIC_CAMERA_STATUSES and still current may resolve.
  const { sql: publicPredicate, parameters } = publicCameraPredicate(nowIso);
  const result = await d1
    .prepare(
      `SELECT id, title, kind, CASE WHEN publish_manufacturer = 1 THEN manufacturer ELSE NULL END AS manufacturer, CASE WHEN publish_observed_on = 1 THEN observed_on ELSE NULL END AS observedOn, publish_manufacturer AS publishManufacturer, publish_observed_on AS publishObservedOn, address, latitude, longitude, direction, status, source, updated, description, last_verified_at AS lastVerifiedAt, review_due_at AS reviewDueAt, review_interval_months AS reviewIntervalMonths, created_at AS createdAt, import_batch_id AS importBatchId FROM cameras WHERE id = ? AND ${publicPredicate}`,
    )
    .bind(id, ...parameters)
    .first<PublicCameraRecord & { importBatchId?: number | null }>();
  if (!result) return null;
  // Decayed community-verification count (ADR 0018 §2.3), aggregate only, and
  // the action counts (ADR 0021 §10.2: COUNT DISTINCT, never weights).
  // Independent reads → one parallel wave.
  const [confirmationCount, actionCounts] = await Promise.all([
    confirmationCountsFor([id]).then((map) => map.get(id) ?? 0),
    communityActionCountsFor([id]).then((map) => map.get(id) ?? { like: 0, confirm: 0, gone: 0, problem: 0, privacy: 0 }),
  ]);
  const withProvenance = await attachImportBatch(result);
  return {
    ...withProvenance,
    latitude: roundPublicCoordinate(result.latitude),
    longitude: roundPublicCoordinate(result.longitude),
    confirmationCount,
    usefulCount: actionCounts.like,
    confirmCount: actionCounts.confirm,
    goneCount: actionCounts.gone,
    problemCount: actionCounts.problem,
    privacyCount: actionCounts.privacy,
  };
}

/**
 * Record-page resolver (ADR 0021 §6.3, FASE 3 UI): a hidden/removed record
 * stays reachable by DIRECT LINK with an explicit banner, so the record
 * detail API must resolve it — while every LIST surface (directory, map,
 * search, GeoJSON) keeps the strict public predicate via getPublicCameraById
 * and listPublicCameras. Order: public predicate first (the common case),
 * then the withdrawn fallback.
 *
 * PRIVACY TOMBSTONE (security review 2026-08-08, P1): the withdrawn
 * fallback returns a minimal tombstone payload — only the fields the
 * banner contract needs (id, title, kind, status, lifecycle dates) — with
 * address, coordinates, description, manufacturer, direction and
 * observation metadata nulled. A legal-emergency hide (legal/en.ts) must
 * actually withdraw the record: an anonymous caller iterating sequential
 * ids must NOT recover the location or any identifying detail of a
 * withdrawn record. The banner contract never leaks attribution.
 */
export async function getCommunityRecordById(id: number, nowIso: string = new Date().toISOString()): Promise<PublicCameraRecord | null> {
  const d1 = await getD1();
  const { sql: publicPredicate, parameters } = publicCameraPredicate(nowIso);
  const baseSelect = `SELECT id, title, kind, CASE WHEN publish_manufacturer = 1 THEN manufacturer ELSE NULL END AS manufacturer, CASE WHEN publish_observed_on = 1 THEN observed_on ELSE NULL END AS observedOn, publish_manufacturer AS publishManufacturer, publish_observed_on AS publishObservedOn, address, latitude, longitude, direction, status, source, updated, description, last_verified_at AS lastVerifiedAt, review_due_at AS reviewDueAt, review_interval_months AS reviewIntervalMonths, created_at AS createdAt, import_batch_id AS importBatchId FROM cameras`;
  let result = await d1
    .prepare(`${baseSelect} WHERE id = ? AND ${publicPredicate}`)
    .bind(id, ...parameters)
    .first<PublicCameraRecord & { importBatchId?: number | null }>();
  let withdrawn = false;
  if (!result) {
    // Withdrawn fallback (ADR §6.3): only hidden/removed — never pending/
    // rejected, which have no direct-link contract.
    result = await d1
      .prepare(`${baseSelect} WHERE id = ? AND status IN ('hidden', 'removed')`)
      .bind(id)
      .first<PublicCameraRecord & { importBatchId?: number | null }>();
    withdrawn = result !== null;
  }
  if (!result) return null;
  if (withdrawn) {
    // Privacy tombstone: keep ONLY the banner contract fields. Location,
    // address, description, manufacturer, direction and observation
    // metadata are stripped so a withdrawn record cannot be read back
    // through the detail API.
    return {
      id: result.id,
      title: result.title,
      kind: result.kind,
      status: result.status,
      source: result.source,
      updated: result.updated,
      created_at: result.createdAt,
      // Everything location-identifying is null:
      manufacturer: null,
      observedOn: null,
      address: null,
      latitude: null,
      longitude: null,
      direction: null,
      description: null,
      lastVerifiedAt: null,
      reviewDueAt: null,
      reviewIntervalMonths: null,
      importBatch: null,
      confirmationCount: 0,
      usefulCount: 0,
      confirmCount: 0,
      goneCount: 0,
      problemCount: 0,
      privacyCount: 0,
    } as unknown as PublicCameraRecord;
  }
  // Independent reads → one parallel wave.
  const [confirmationCount, actionCounts] = await Promise.all([
    confirmationCountsFor([id]).then((map) => map.get(id) ?? 0),
    communityActionCountsFor([id]).then((map) => map.get(id) ?? { like: 0, confirm: 0, gone: 0, problem: 0, privacy: 0 }),
  ]);
  const withProvenance = await attachImportBatch(result);
  return {
    ...withProvenance,
    latitude: roundPublicCoordinate(result.latitude),
    longitude: roundPublicCoordinate(result.longitude),
    confirmationCount,
    usefulCount: actionCounts.like,
    confirmCount: actionCounts.confirm,
    goneCount: actionCounts.gone,
    problemCount: actionCounts.problem,
    privacyCount: actionCounts.privacy,
  };
}

export type PublicCameraFacets = {
  kinds: { kind: string; count: number }[];
  freshness: { "7d": number; "30d": number; "90d": number; all: number };
};

/** Lightweight kind facet for the map filter bar. */
export async function getPublicCameraKinds(nowIso: string = new Date().toISOString()): Promise<{ kind: string; count: number }[]> {
  const d1 = await getD1();
  const { sql: publicPredicate, parameters } = publicCameraPredicate(nowIso);
  const result = await d1
    .prepare(`SELECT kind, COUNT(*) AS count FROM cameras WHERE ${publicPredicate} GROUP BY kind ORDER BY count DESC, kind ASC`)
    .bind(...parameters)
    .all<{ kind: string; count: number }>();
  return result.results;
}

/**
 * Facets for the directory/map filters (FRONTEND_PLAN § 3.2.2): the distinct
 * public `kind` values with their counts and the freshness-window counts.
 *
 * The facets describe the FULL public dataset (shared predicate, no kind or
 * freshness filter applied): the filter UI must keep offering every kind even
 * while one is active, so the counts are computed on the same boundary the
 * list itself uses, never on a filtered subset. The freshness windows use the
 * same last_verified_at anchor as the list filter (domain decision § 3.2.6);
 * `all` is the total public count. Both aggregate queries are served by the
 * composite indexes declared in schema.ts (status, kind) and
 * (status, last_verified_at DESC) and created by migration 0019.
 */
export async function getPublicCameraFacets(nowIso: string = new Date().toISOString()): Promise<PublicCameraFacets> {
  const d1 = await getD1();
  const { sql: publicPredicate, parameters: predicateParameters } = publicCameraPredicate(nowIso);
  const kinds = await d1
    .prepare(`SELECT kind, COUNT(*) AS count FROM cameras WHERE ${publicPredicate} GROUP BY kind ORDER BY count DESC, kind ASC`)
    .bind(...predicateParameters)
    .all<{ kind: string; count: number }>();
  const freshness = await d1
    .prepare(
      `SELECT COUNT(*) AS allCount, SUM(CASE WHEN last_verified_at >= ? THEN 1 ELSE 0 END) AS d7, SUM(CASE WHEN last_verified_at >= ? THEN 1 ELSE 0 END) AS d30, SUM(CASE WHEN last_verified_at >= ? THEN 1 ELSE 0 END) AS d90 FROM cameras WHERE ${publicPredicate}`,
    )
    .bind(freshnessCutoff("7d"), freshnessCutoff("30d"), freshnessCutoff("90d"), ...predicateParameters)
    .first<{ allCount: number; d7: number; d30: number; d90: number }>();
  return {
    kinds: kinds.results,
    freshness: {
      "7d": freshness?.d7 ?? 0,
      "30d": freshness?.d30 ?? 0,
      "90d": freshness?.d90 ?? 0,
      all: freshness?.allCount ?? 0,
    },
  };
}

/**
 * Hard cap on the features of the GeoJSON bbox layer (2026-11 bounds fix).
 * The route asks for one probe row past it (limit = cap + 1) and answers
 * `truncated: true` when the probe row comes back; same order of magnitude
 * as PUBLIC_CAMERAS_BBOX_MAX_LIMIT (one dense viewport, one response).
 */
export const PUBLIC_CAMERAS_BBOX_GEOJSON_MAX_FEATURES = 10_000;

/**
 * Bounding-box variant of the public list for the map marker layer
 * (FRONTEND_PLAN § 3.3: the map needs all points in the visible box, not a
 * page). Same shared predicate, publish-flag CASEs and ~10 m rounding as
 * every other public surface. `bbox` is [west, south, east, north] in
 * decimal degrees; the coordinates composite index serves the BETWEEN.
 *
 * Bounded (2026-11): the optional kind/freshness filters apply exactly as
 * in listPublicCamerasInBboxPage, and the SELECT always carries a LIMIT —
 * `options.limit` clamped to [1, PUBLIC_CAMERAS_BBOX_GEOJSON_MAX_FEATURES + 1]
 * (the +1 is the caller's truncation probe). The area cap
 * (BBOX_MAX_AREA_SQ_DEG) is enforced by the route with a 400.
 */
export async function listPublicCamerasInBbox(
  bbox: { west: number; south: number; east: number; north: number },
  nowIsoOrFilters?: string | Pick<PublicCameraFilters, "kind" | "freshness">,
  options: { limit?: number } = {},
): Promise<PublicCameraRecord[]> {
  const d1 = await getD1();
  // Same dual first argument as listPublicCamerasInBboxPage.
  const filters = typeof nowIsoOrFilters === "string" ? undefined : nowIsoOrFilters;
  const nowIso = typeof nowIsoOrFilters === "string" ? nowIsoOrFilters : new Date().toISOString();
  const maxRows = PUBLIC_CAMERAS_BBOX_GEOJSON_MAX_FEATURES + 1;
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? maxRows) || maxRows, 1), maxRows);
  const { sql: publicPredicate, parameters: predicateParameters } = publicCameraPredicate(nowIso);
  const parameters: (string | number)[] = [...predicateParameters, bbox.south, bbox.north, bbox.west, bbox.east];
  let where = `${publicPredicate} AND latitude BETWEEN ? AND ? AND longitude BETWEEN ? AND ?`;
  if (filters?.kind) {
    where += " AND kind = ?";
    parameters.push(filters.kind);
  }
  if (filters?.freshness && filters.freshness !== "all") {
    where += " AND last_verified_at >= ?";
    parameters.push(freshnessCutoff(filters.freshness));
  }
  const query = `SELECT id, title, kind, CASE WHEN publish_manufacturer = 1 THEN manufacturer ELSE NULL END AS manufacturer, CASE WHEN publish_observed_on = 1 THEN observed_on ELSE NULL END AS observedOn, publish_manufacturer AS publishManufacturer, publish_observed_on AS publishObservedOn, address, latitude, longitude, direction, status, source, updated, description, last_verified_at AS lastVerifiedAt, review_due_at AS reviewDueAt, review_interval_months AS reviewIntervalMonths, created_at AS createdAt FROM cameras WHERE ${where} ORDER BY id DESC LIMIT ?`;
  const result = await d1.prepare(query).bind(...parameters, limit).all<PublicCameraRecord>();
  return result.results.map((record) => ({ ...record, latitude: roundPublicCoordinate(record.latitude), longitude: roundPublicCoordinate(record.longitude) }));
}

/** Default and hard-max page size for the bbox JSON list (map viewport contract, kanban t_bb310428). */
export const PUBLIC_CAMERAS_BBOX_DEFAULT_LIMIT = 1000;
export const PUBLIC_CAMERAS_BBOX_MAX_LIMIT = 10_000;
/** Decimation threshold: bbox with > this many records triggers sampling (perf optimization, 160k+ dataset). */
export const BBOX_DECIMATION_THRESHOLD = 2000;
/** Max bbox area in square degrees (perf: reject continental viewports, force zoom in). */
export const BBOX_MAX_AREA_SQ_DEG = 50.0; // ~500km × 1100km at 45° latitude

/**
 * Bounded JSON bbox contract for the interactive map (kanban t_bb310428 —
 * P0 map UX regression: the /mappa data layer walked ALL public pages
 * serially, so markers arrived only after the full-list walk completed).
 *
 * The map fetches ONLY the records inside the current viewport: one query,
 * bounded by the box (plus the optional kind/freshness filters). The shape
 * is the same `{ records, total, nextOffset }` as the directory page, so the
 * client reuses one pagination contract — `total` here is the count of
 * records matching the filters INSIDE the bbox (the set the caller can page
 * through with offset), NOT the dataset-wide count. ORDER BY id DESC keeps
 * offsets stable between requests, exactly like listPublicCamerasPage.
 *
 * Every record carries the same aggregate counts as the directory page
 * (confirmationCount + the five community-action counts, one GROUP BY IN
 * query — never an N+1), because the marker popup renders the action widget
 * from the shared payload.
 *
 * Boundedness: `limit` is clamped to [1, PUBLIC_CAMERAS_BBOX_MAX_LIMIT] at
 * the db boundary — a bbox can never force an unbounded page, and a dense
 * national viewport still arrives in ONE request (the client asks for the
 * max and pages only if nextOffset is non-null).
 */
export async function listPublicCamerasInBboxPage(
  bbox: { west: number; south: number; east: number; north: number },
  nowIsoOrFilters?: string | PublicCameraFilters,
  options: { limit: number; offset: number; count?: boolean } = { limit: PUBLIC_CAMERAS_BBOX_DEFAULT_LIMIT, offset: 0 },
): Promise<PublicCameraListPage> {
  const d1 = await getD1();
  // Viewport size guard (perf, 160k+ dataset): a continental viewport
  // (> BBOX_MAX_AREA_SQ_DEG) answers a DECIMATED SAMPLE instead of a
  // rejection — the map still shows coverage in ONE request. The sample is
  // deterministic (ROWID modulo), so repeated requests return the same
  // points, and nextOffset stays null (the walk never starts).
  const bboxArea = (bbox.north - bbox.south) * (bbox.east - bbox.west);
  const forceDecimation = bboxArea > BBOX_MAX_AREA_SQ_DEG;
  // Same dual first argument as listPublicCamerasPage: an ISO boundary
  // string (freshness-reverification suite) or a filter object (route).
  const filters = typeof nowIsoOrFilters === "string" ? undefined : nowIsoOrFilters;
  const nowIso = typeof nowIsoOrFilters === "string" ? nowIsoOrFilters : new Date().toISOString();
  // Defensive clamp at the db boundary (the route validates too): a bbox
  // page is bounded by construction, never by the caller's politeness.
  const limit = Math.min(Math.max(Math.trunc(options.limit) || PUBLIC_CAMERAS_BBOX_DEFAULT_LIMIT, 1), PUBLIC_CAMERAS_BBOX_MAX_LIMIT);
  const offset = Math.max(Math.trunc(options.offset) || 0, 0);
  // Same count-opt-out as listPublicCamerasPage (D1 rows-read optimization,
  // 2026-08-12): the map walks bbox subsets with nextOffset; the COUNT scan
  // is replaced by a limit+1 probe when `count: false`.
  const withCount = options.count !== false;
  const parameters: (string | number)[] = [];
  const { sql: publicPredicate, parameters: predicateParameters } = publicCameraPredicate(nowIso);
  parameters.push(...predicateParameters);
  // Bbox geometry binds after the predicate (the composite coordinates
  // index serves the BETWEEN, same as listPublicCamerasNear).
  parameters.push(bbox.south, bbox.north, bbox.west, bbox.east);
  let query = `FROM cameras WHERE ${publicPredicate} AND latitude BETWEEN ? AND ? AND longitude BETWEEN ? AND ?`;
  if (filters?.kind) {
    query += " AND kind = ?";
    parameters.push(filters.kind);
  }
  if (filters?.freshness && filters.freshness !== "all") {
    query += " AND last_verified_at >= ?";
    parameters.push(freshnessCutoff(filters.freshness));
  }
  let total: number | null = null;
  // The decimation factor needs the real total: a continental viewport
  // pays for the COUNT even when the caller opted out (one query, bounded
  // by the 15-minute edge cache — never a per-pan scan).
  if (withCount || forceDecimation) {
    const countSql = `SELECT COUNT(*) AS total ${query}`;
    total = await cachedCount(countSql, parameters, async () => (await d1.prepare(countSql).bind(...parameters).first<{ total: number }>())?.total ?? 0);
    // Same pagination guard as listPublicCamerasPage (kanban t_e86c91c4):
    // an offset at/beyond the bbox total is an empty page answered WITHOUT
    // the SELECT — no astronomical SQL OFFSET on the D1, no fixed cap.
    // Skipped for decimated samples: the walk never starts, offset is 0.
    if (!forceDecimation && offset >= total) {
      return { records: [], total, nextOffset: null };
    }
  }
  
  // Decimation (perf, 160k+ dataset): if bbox contains > threshold records,
  // sample only every N-th row via ROWID modulo. The WHERE keeps the exact
  // bbox boundary; decimation reduces DOM rendering cost without changing
  // the visible coverage. Sampling factor scales with total: 2k→1, 4k→2, 8k→4.
  // Continental viewports (forceDecimation) ALWAYS sample: the map shows
  // ~threshold points in one request, and the walk never starts.
  const shouldDecimate = total !== null && (forceDecimation || total > BBOX_DECIMATION_THRESHOLD);
  const decimationFactor = shouldDecimate ? Math.max(1, Math.floor((total ?? 0) / BBOX_DECIMATION_THRESHOLD)) : 1;
  const decimationClause = shouldDecimate ? ` AND (ROWID % ${decimationFactor} = 0)` : "";
  
  // Probe fetch: limit+1 rows when counting is disabled (see `withCount`).
  // Decimated samples fetch the WHOLE sample in one pass: the probe limit
  // (limit+1) would truncate it — the sample target is ~total/factor rows.
  const fetchLimit = shouldDecimate
    ? Math.max(limit, Math.ceil((total ?? 0) / decimationFactor))
    : (withCount ? limit : limit + 1);
  const fetched = await d1
    .prepare(`SELECT id, title, kind, CASE WHEN publish_manufacturer = 1 THEN manufacturer ELSE NULL END AS manufacturer, CASE WHEN publish_observed_on = 1 THEN observed_on ELSE NULL END AS observedOn, publish_manufacturer AS publishManufacturer, publish_observed_on AS publishObservedOn, address, latitude, longitude, direction, status, source, updated, description, last_verified_at AS lastVerifiedAt, review_due_at AS reviewDueAt, review_interval_months AS reviewIntervalMonths, created_at AS createdAt ${query}${decimationClause} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .bind(...parameters, fetchLimit, offset)
    .all<PublicCameraRecord>();
  const result = withCount || shouldDecimate ? fetched : { results: fetched.results.slice(0, limit) };
  // Decimated samples never walk: nextOffset is always null — the client
  // shows the sample in one request and zooms in for the full detail.
  const nextOffset = shouldDecimate
    ? null
    : (withCount
        ? (offset + result.results.length < (total ?? 0) ? offset + result.results.length : null)
        : (fetched.results.length > limit ? offset + limit : null));
  const ids = result.results.map((record) => record.id);
  // Community-verification counts (ADR 0018 §2.3): one GROUP BY IN query for
  // the whole page — never an N+1 per record.
  // Community-action counts (ADR 0021 §10.2): COUNT DISTINCT, never weights.
  // Independent reads → one parallel wave (see listPublicCamerasPage).
  const [confirmationCounts, actionCounts] = ids.length > 0
    ? await Promise.all([confirmationCountsFor(ids), communityActionCountsFor(ids)])
    : [new Map<number, number>(), new Map<number, CommunityActionCounts>()];
  const records = result.results.map((record) => ({
    ...record,
    latitude: roundPublicCoordinate(record.latitude),
    longitude: roundPublicCoordinate(record.longitude),
    confirmationCount: confirmationCounts.get(record.id) ?? 0,
    usefulCount: actionCounts.get(record.id)?.like ?? 0,
    confirmCount: actionCounts.get(record.id)?.confirm ?? 0,
    goneCount: actionCounts.get(record.id)?.gone ?? 0,
    problemCount: actionCounts.get(record.id)?.problem ?? 0,
    privacyCount: actionCounts.get(record.id)?.privacy ?? 0,
  }));
  return { records, total, nextOffset, decimated: shouldDecimate };
}

/** Default and hard-max page size for search/nearby (FRONTEND_PLAN § 3.2.3). */
export const SEARCH_PAGE_DEFAULT_LIMIT = 25;
export const SEARCH_PAGE_MAX_LIMIT = 100;
export const NEARBY_PAGE_DEFAULT_LIMIT = 50;
export const NEARBY_PAGE_MAX_LIMIT = 100;

/**
 * Haversine distance in metres, computed in SQL (D1 supports the SQLite math
 * functions — docs "SQL statements" → Supported SQLite extensions; the
 * in-memory test harness uses node:sqlite, which ships them too).
 *
 * The formula is byte-for-byte the JS `distanceInMeters` helper (same earth
 * radius, same atan2(sqrt(a), sqrt(1-a)) shape), evaluated on the *rounded*
 * public coordinates so the page keeps the exact same ordering, filtering and
 * `distanceMeters` values as the historical JS pass over
 * `listPublicCamerasNear`. `FLOOR(latitude * 10000 + 0.5) / 10000` is the SQL
 * equivalent of `Math.round(latitude * 10000) / 10000` (ADR 0008 rounding)
 * — FLOOR(x + 0.5) === Math.round(x) for every finite x, including negatives.
 *
 * Placeholders, in order: fromLat, fromLat, fromLon, fromLat, fromLat, fromLon.
 */
const SQL_HAVERSINE_DISTANCE = `2 * 6371000 * atan2(
  sqrt(
    pow(sin(radians(FLOOR(latitude * 10000 + 0.5) / 10000 - ?) / 2), 2) +
    cos(radians(?)) * cos(radians(FLOOR(latitude * 10000 + 0.5) / 10000)) *
    pow(sin(radians(FLOOR(longitude * 10000 + 0.5) / 10000 - ?) / 2), 2)
  ),
  sqrt(1 - (
    pow(sin(radians(FLOOR(latitude * 10000 + 0.5) / 10000 - ?) / 2), 2) +
    cos(radians(?)) * cos(radians(FLOOR(latitude * 10000 + 0.5) / 10000)) *
    pow(sin(radians(FLOOR(longitude * 10000 + 0.5) / 10000 - ?) / 2), 2)
  ))
)`;

/**
 * Paginated proximity search shared by GET /api/cameras/search and
 * GET /api/cameras/nearby (FRONTEND_PLAN § 3.2.3).
 *
 * One implementation, two callers that differ only in their default page size
 * (search 25, nearby 50) — the historical duplicate functions (audit gap
 * P1-4) are merged here behind a `defaultLimit` parameter. The pagination now
 * happens in SQL (LIMIT/OFFSET on the exact haversine distance) instead of
 * loading the whole candidate set and slicing in memory: the bounding box
 * pre-filter narrows the rows, the DB computes the exact distance, orders and
 * pages them, and only the requested page crosses the wire. `total` comes
 * from a matching COUNT, so the shape ({ records, total, nextOffset }) and
 * the exact ordering are preserved for every existing caller.
 */
export async function findPublicCamerasNearPage(
  latitude: number,
  longitude: number,
  radiusMeters: number,
  options: { limit: number; offset: number },
  defaultLimit: number,
  maxLimit: number,
): Promise<{ records: NearbyPublicCameraRecord[]; total: number; nextOffset: number | null }> {
  const limit = Math.min(Math.max(Math.trunc(options.limit) || defaultLimit, 1), maxLimit);
  const offset = Math.max(Math.trunc(options.offset) || 0, 0);
  const d1 = await getD1();
  const { sql: publicPredicate, parameters: predicateParameters } = publicCameraPredicate(new Date().toISOString());
  // Same bounding-box pre-filter as listPublicCamerasNear: ~1° latitude ≈
  // 111,320 m, longitude degrees shrink with cos(latitude), 15 m padding for
  // the ~10 m public-coordinate rounding (ADR 0008). The composite index
  // (drizzle/0014) serves the BETWEEN.
  const ROUNDING_PADDING_METERS = 15;
  const latitudeDelta = (radiusMeters + ROUNDING_PADDING_METERS) / 111_320;
  const longitudeDelta = (radiusMeters + ROUNDING_PADDING_METERS) / (111_320 * Math.max(Math.cos((latitude * Math.PI) / 180), 0.01));
  const bboxParameters = [latitude - latitudeDelta, latitude + latitudeDelta, longitude - longitudeDelta, longitude + longitudeDelta];
  // The haversine expression references the query point three times (lat,
  // lat, lon) and repeats it twice (a and 1 - a): six bound parameters.
  const distanceParameters = [latitude, latitude, longitude, latitude, latitude, longitude];

  // Public record columns, publish-flag CASEs and coordinate rounding exactly
  // as in listPublicCamerasNear (the shared public boundary).
  const selectColumns = `id, title, kind, CASE WHEN publish_manufacturer = 1 THEN manufacturer ELSE NULL END AS manufacturer, CASE WHEN publish_observed_on = 1 THEN observed_on ELSE NULL END AS observedOn, publish_manufacturer AS publishManufacturer, publish_observed_on AS publishObservedOn, address, FLOOR(latitude * 10000 + 0.5) / 10000 AS latitude, FLOOR(longitude * 10000 + 0.5) / 10000 AS longitude, direction, status, source, updated, description, last_verified_at AS lastVerifiedAt, review_due_at AS reviewDueAt, review_interval_months AS reviewIntervalMonths, created_at AS createdAt`;

  const fromWhere = `FROM cameras WHERE ${publicPredicate} AND latitude BETWEEN ? AND ? AND longitude BETWEEN ? AND ?`;
  // Bind order follows the lexical placeholder order of the SQL: the six
  // haversine placeholders sit in the SELECT clause (before FROM/WHERE), so
  // they bind first, then predicate + bbox, then the outer radius.
  const countResult = await d1
    .prepare(`SELECT COUNT(*) AS total FROM (SELECT ${SQL_HAVERSINE_DISTANCE} AS distanceMeters ${fromWhere}) WHERE distanceMeters <= ?`)
    .bind(...distanceParameters, ...predicateParameters, ...bboxParameters, radiusMeters)
    .first<{ total: number }>();
  const total = countResult?.total ?? 0;

  // ORDER BY distanceMeters ASC, id DESC replicates the historical JS sort
  // (stable sort over the box's id DESC order: equal distances keep the
  // highest id first, as the previous in-memory path did). The outer WHERE
  // applies the exact radius filter after the inner subquery computed the
  // distance (SQLite cannot reference the SELECT alias in the same WHERE).
  const result = await d1
    .prepare(`SELECT * FROM (SELECT ${selectColumns}, ${SQL_HAVERSINE_DISTANCE} AS distanceMeters ${fromWhere}) WHERE distanceMeters <= ? ORDER BY distanceMeters ASC, id DESC LIMIT ? OFFSET ?`)
    .bind(...distanceParameters, ...predicateParameters, ...bboxParameters, radiusMeters, limit, offset)
    .all<NearbyPublicCameraRecord>();
  const records = result.results;
  const nextOffset = offset + records.length < total ? offset + records.length : null;
  return { records, total, nextOffset };
}

/**
 * Paginated variant of searchPublicCamerasNear for GET /api/cameras/search:
 * same exact distance ordering, same shape as the list pagination
 * ({ records, total, nextOffset }) so the frontend reuses one pagination
 * contract (FRONTEND_PLAN § 3.2.3). Default page 25, hard cap 100.
 */
export async function searchPublicCamerasNearPage(
  latitude: number,
  longitude: number,
  radiusMeters: number,
  options: { limit: number; offset: number } = { limit: SEARCH_PAGE_DEFAULT_LIMIT, offset: 0 },
): Promise<{ records: NearbyPublicCameraRecord[]; total: number; nextOffset: number | null }> {
  return findPublicCamerasNearPage(latitude, longitude, radiusMeters, options, SEARCH_PAGE_DEFAULT_LIMIT, SEARCH_PAGE_MAX_LIMIT);
}

/**
 * Paginated variant of searchPublicCamerasNear for GET /api/cameras/nearby
 * (FRONTEND_PLAN § 3.2.3): same distance ordering, same pagination shape,
 * larger default page (50). The pre-submit duplicate warning on the report
 * form calls this with limit=8 to keep its warning compact; the server-side
 * duplicate check (POST /api/cameras) keeps using findNearbyPublicCameras
 * directly.
 */
export async function findNearbyPublicCamerasPage(
  latitude: number,
  longitude: number,
  radiusMeters: number,
  options: { limit: number; offset: number } = { limit: NEARBY_PAGE_DEFAULT_LIMIT, offset: 0 },
): Promise<{ records: NearbyPublicCameraRecord[]; total: number; nextOffset: number | null }> {
  return findPublicCamerasNearPage(latitude, longitude, radiusMeters, options, NEARBY_PAGE_DEFAULT_LIMIT, NEARBY_PAGE_MAX_LIMIT);
}
