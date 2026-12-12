import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readModerationSource } from "./helpers/moderation-source.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSource = (relativePath) => readFile(path.join(root, relativePath), "utf8");

async function sourceFiles(directory) {
  const entries = await readdir(path.join(root, directory), { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const relativePath = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(relativePath) : relativePath;
  }));
  return files.flat();
}

test("the public camera query excludes non-public states via the shared status whitelist", async () => {
  const cameras = await readSource("db/cameras.ts");
  const shared = await readSource("app/lib/public-status.ts");
  const functionStart = cameras.indexOf("export async function listPublicCameras");
  const functionEnd = cameras.indexOf("export async function createPendingCamera", functionStart);
  const publicQuery = cameras.slice(functionStart, functionEnd);

  assert.ok(functionStart >= 0, "listPublicCameras must remain the public read boundary");
  assert.match(
    shared,
    /export\s+const\s+PUBLIC_CAMERA_STATUSES\s*=\s*\[\s*['"]active['"]\s*,\s*['"]demo['"]\s*\]\s*as\s+const/,
    "the shared whitelist must be the single source of truth for active and demo",
  );
  assert.match(
    publicQuery,
    /publicCameraPredicate\(/,
    "the public query must derive its status whitelist from the shared predicate",
  );
  assert.doesNotMatch(
    publicQuery,
    /status\s+IN\s*\(\s*['"](?:active|demo|pending|rejected|removed|needs_review|stale)['"]/,
    "the whitelist must never be hand-written into the query",
  );
  assert.match(
    publicQuery,
    /return\s+result\.results\.map\(/,
    "the public query must return its filtered result set (rounded at the public boundary)",
  );
  assert.match(
    publicQuery,
    /roundPublicCoordinate\(record\.latitude\)[\s\S]*roundPublicCoordinate\(record\.longitude\)/,
    "the public query must round both coordinates to the ~4-decimal zone precision",
  );
  assert.doesNotMatch(publicQuery, /status\s*=\s*'pending'/i, "pending records must not be part of the public query");
});

test("the public directory filters are parameterised and whitelisted at the db boundary", async () => {
  const cameras = await readSource("db/cameras.ts");
  const publicStart = cameras.indexOf("export async function listPublicCameras");
  const publicEnd = cameras.indexOf("export async function createPendingCamera", publicStart);
  const publicQuery = cameras.slice(publicStart, publicEnd);

  assert.match(
    cameras,
    /export\s+const\s+freshnessWindows\s*=\s*\[["']7d["']\s*,\s*["']30d["']\s*,\s*["']90d["']\s*,\s*["']all["']\]/,
    "freshness windows must be an explicit whitelist of 7d/30d/90d/all",
  );
  assert.match(publicQuery, /query\s*\+=\s*["']\s*AND\s+kind\s*=\s*\?["']/, "the category filter must be a bound placeholder, never interpolated");
  assert.match(publicQuery, /query\s*\+=\s*["']\s*AND\s+last_verified_at\s*>=\s*\?["']/, "the freshness filter must be a bound placeholder, never interpolated");
  assert.match(
    publicQuery,
    /\.bind\(\.\.\.parameters\)/,
    "all filters must be passed through the same parameterised bind call",
  );
  assert.doesNotMatch(
    publicQuery,
    /updated\s+GLOB/,
    "the freshness window must no longer use a GLOB anti-label filter (migration 0019 normalised non-ISO values so the composite index stays usable)",
  );
  assert.doesNotMatch(
    publicQuery,
    /AND\s+kind\s*=\s*['"]\s*\+\s*(?:options|kind|filters)/,
    "the category filter must not concatenate user input into SQL",
  );
  assert.doesNotMatch(
    publicQuery,
    /AND\s+updated\s*>=\s*['"]\s*\+\s*(?:options|freshness|filters)/,
    "the freshness filter must not concatenate user input into SQL",
  );
});

test("verification transitions store an ISO timestamp so the public freshness filter stays meaningful", async () => {
  // getCameraTransition is the last declaration of db/moderation/camera-decision.ts:
  // read that module so the slice is exactly the camera transition table.
  const cameraDecision = await readSource("db/moderation/camera-decision.ts");
  const transitionsStart = cameraDecision.indexOf("function getCameraTransition");
  assert.ok(transitionsStart >= 0, "getCameraTransition must exist");
  const transitions = cameraDecision.slice(transitionsStart);

  assert.match(
    transitions,
    /action === "approve"[\s\S]*?newStatus: "active",\s*updated:\s*nowIso/,
    "approve must record the verification moment as a comparable ISO timestamp",
  );
  assert.match(
    transitions,
    /action === "reverify"[\s\S]*?newStatus: "active",\s*updated:\s*nowIso/,
    "reverify must refresh the verification timestamp, not a human-readable label",
  );
  assert.doesNotMatch(
    transitions,
    /newStatus: "active",\s*updated:\s*"Local moderation:/,
    "active public records must never carry a prose string in updated (breaks freshness ordering)",
  );
});

test("the one-time freshness backfill migration is present, idempotent, and guarded", async () => {
  const files = await sourceFiles("drizzle");
  // H3 follow-up (#37): the backfill is matched by content, not by a hardcoded
  // 0005_ prefix — it was renumbered to 0007 when registered in the journal.
  // Migration 0019 also rewrites `updated` (normalisation of any remaining
  // non-ISO label), so the backfill is distinguished by its moderation-trail
  // recovery, which only 0007 performs.
  let migration;
  for (const name of files) {
    if (!name.endsWith(".sql")) continue;
    const sql = await readSource(name);
    if (/UPDATE\s+cameras\s+SET\s+updated\s*=/i.test(sql) && /moderation_events/.test(sql)) {
      migration = name;
      break;
    }
  }
  assert.ok(migration, "a backfill migration must rewrite pre-existing prose verification timestamps");
  const sql = await readSource(migration);

  // The migration must be registered in the journal, or wrangler never applies
  // it and legacy prose labels survive forever (the #33 defect fixed by #37).
  const journalPath = files.find((name) => name.endsWith("_journal.json"));
  const journal = JSON.parse(await readSource(journalPath));
  const registered = journal.entries.some(
    (entry) => typeof entry.tag === "string" && migration.includes(entry.tag),
  );
  assert.ok(registered, "the backfill migration must be registered in drizzle/meta/_journal.json");

  assert.match(sql, /UPDATE\s+cameras\s+SET\s+updated\s*=/i, "the migration must rewrite the verification timestamp");
  assert.match(sql, /status\s*=\s*'verified'/i, "only verified public records are backfilled");
  assert.match(
    sql,
    /updated\s+NOT\s+GLOB\s+'\[0-9\]\[0-9\]\[0-9\]\[0-9\]-/,
    "only non-ISO values are rewritten, so the migration is idempotent",
  );
  assert.match(sql, /moderation_events/, "the backfill must reuse the moderation audit trail for the real verification moment");
  assert.match(sql, /sqlite_master/, "the backfill must be guarded when the runtime-created audit table does not exist yet");
});

test("JSON, GeoJSON, and CSV are all derived from the public camera list", async () => {
  const route = await readSource("app/api/cameras/route.ts");
  const getStart = route.indexOf("export async function GET");
  const postStart = route.indexOf("export async function POST", getStart);
  const getHandler = route.slice(getStart, postStart);

  assert.match(route, /import\s*\{[^}]*\blistPublicCameras\b[^}]*\}\s*from\s*["'][^"']*db\/cameras["']/);
  // Streamed exports (Workers OOM, 2026-11): both exports walk the SAME
  // filtered public list in bounded keyset pages and stream the body.
  assert.match(
    getHandler,
    /streamPublicExport\(\s*\(beforeId\)\s*=>\s*listPublicCameras\(filters,\s*\{\s*limit:\s*PUBLIC_CAMERAS_EXPORT_PAGE_SIZE,/,
    "CSV/GeoJSON must stream pages of the same filtered records returned by listPublicCameras",
  );
  assert.match(
    route,
    /const\s+GEOJSON_EXPORT[\s\S]*?row:\s*\(record\)\s*=>\s*JSON\.stringify\(\{\s*type:\s*"Feature"/,
    "GeoJSON must map each listed record to a Feature",
  );
  assert.match(
    getHandler,
    /listPublicCamerasPage\(filters,\s*\{\s*limit,\s*offset,\s*count:\s*countMode\s*\}\)/,
    "the default JSON list must page through the dedicated paginated helper (count mode forwarded from the ?count= param)",
  );
  assert.match(
    getHandler,
    /facets.*(getPublicCameraFacets|getPublicCameraKinds)\(\)/,
    "facets must stay opt-in: full facets only behind ?facets=1 and the map may request kinds alone",
  );
  assert.match(
    getHandler,
    /return\s+Response\.json\(\s*facets\s*\?\s*\{/,
    "the default JSON list must return the paginated shape (records, total, nextOffset) — facets included ONLY when explicitly requested",
  );
  assert.match(route, /const\s+CSV_EXPORT\s*:\s*ExportBody\s*=/, "CSV must have an explicit serializer");
  assert.match(getHandler, /format\s*===\s*["']csv["']/, "the public route must recognise the CSV format");
  assert.match(getHandler, /csv\s*\?\s*CSV_EXPORT\s*:\s*GEOJSON_EXPORT/, "CSV must serialize the same filtered record list");
  assert.match(getHandler, /Content-Type["']?\s*:\s*csv\s*\?\s*["']text\/csv; charset=utf-8["']/, "CSV must identify its content type");
  assert.doesNotMatch(getHandler, /\bgetD1\b|\bcreatePendingCamera\b/, "GET must not bypass the public-list boundary");
});

test("nearby search validates its bounded coordinates and stays behind the public-list boundary", async () => {
  const route = await readSource("app/api/cameras/nearby/route.ts");
  const cameras = await readSource("db/cameras.ts");
  const helperStart = cameras.indexOf("export async function searchPublicCamerasNear");
  const helperEnd = cameras.indexOf("export async function createPendingCamera", helperStart);
  const helper = cameras.slice(helperStart, helperEnd);

  assert.ok(helperStart >= 0, "nearby search must have an explicit public-data helper");
  assert.match(
    route,
    /import\s*\{[^}]*\bfindNearbyPublicCamerasPage\b[^}]*\}\s*from\s*["'][^"']*db\/cameras["']/,
    "the nearby route must use the paginated public-data helper",
  );
  assert.match(route, /query\.get\(["']latitude["']\)/, "nearby search must read a latitude");
  assert.match(route, /query\.get\(["']longitude["']\)/, "nearby search must read a longitude");
  assert.match(route, /query\.get\(["']radius["']\)/, "nearby search must read a radius when supplied");
  assert.match(
    route,
    /latitude\s*<\s*-90[\s\S]*latitude\s*>\s*90[\s\S]*longitude\s*<\s*-180[\s\S]*longitude\s*>\s*180[\s\S]*radius\s*<\s*10[\s\S]*radius\s*>\s*500/,
    "nearby search must reject invalid coordinates and radius values outside 10–500 metres",
  );
  assert.match(
    route,
    /findNearbyPublicCamerasPage\(\s*latitude,\s*longitude,\s*radius,\s*\{\s*limit,\s*offset\s*\}\)/,
    "nearby search must pass the bounded coordinates and pagination to the public helper",
  );
  assert.doesNotMatch(route, /\bgetD1\b|\.prepare\(|\bSELECT\b/i, "the nearby route must not query the database directly");
  assert.match(
    helper,
    /const\s+records\s*=\s+await\s+listPublicCamerasNear\(\s*latitude,\s*longitude,\s*radiusMeters\s*\)/,
    "nearby search must start with the bounding-box pre-filtered public list",
  );
  assert.match(helper, /\.filter\(\(record\)\s*=>\s*record\.distanceMeters\s*<=\s*radiusMeters\)/, "nearby search must filter that public list by distance");
  assert.doesNotMatch(helper, /\bgetD1\b|\.prepare\(|\bSELECT\b/i, "the nearby helper must not bypass the public-list boundary");
});

test("locality search stays behind the public-list boundary and is rate-limited", async () => {
  const route = await readSource("app/api/cameras/search/route.ts");
  const cameras = await readSource("db/cameras.ts");
  const limiter = await readSource("app/lib/rate-limit.ts");
  const search = await readSource("app/lib/search.ts");
  const helperStart = cameras.indexOf("export async function searchPublicCamerasNear");
  const helperEnd = cameras.indexOf("export async function createPendingCamera", helperStart);
  const helper = cameras.slice(helperStart, helperEnd);

  assert.ok(helperStart >= 0, "the search route must have a dedicated public-data area helper");
  assert.match(
    route,
    /import\s*\{[^}]*\bsearchPublicCamerasNearPage\b[^}]*\}\s*from\s*["'][^"']*db\/cameras["']/,
    "the search route must use the paginated public-data helper",
  );
  assert.match(
    route,
    /import\s*\{[^}]*\bresolvePlace\b[^}]*\}\s*from\s*["'][^"']*db\/geocode["']/,
    "free-text place queries must go through the geocoder module",
  );
  assert.match(helper, /const\s+records\s*=\s+await\s+listPublicCamerasNear\(\s*latitude,\s*longitude,\s*radiusMeters\s*\)/, "area search must start with the bounding-box pre-filtered public list");
  assert.match(helper, /\.filter\(\(record\)\s*=>\s*record\.distanceMeters\s*<=\s*radiusMeters\)/, "area search must filter that public list by distance");
  assert.doesNotMatch(helper, /\bsimilarity\b|\bmatchStrength\b|\bslice\(0,\s*8\)/, "area search must not leak duplicate-detection internals or cap results");
  assert.doesNotMatch(route, /\bgetD1\b|\.prepare\(|\bSELECT\b/i, "the search route must not query the database directly");
  assert.doesNotMatch(route, /createPendingCamera|moderateCamera/, "the search route must never write");
  assert.doesNotMatch(route, /\bnotes\b/, "the search route must not reference the private notes field");
  assert.doesNotMatch(route, /console\.(?:log|info)\b/, "the search route must not log user queries");
  assert.match(route, /Cache-Control["']?\s*:\s*["']no-store["']/, "search responses must not be cached at the edge");

  // The limiter block lives in the shared rate-limit-response helper; the
  // route calls it with its own bucket and limits.
  const limiterResponse = await readSource("app/lib/rate-limit-response.ts");
  assert.match(
    route,
    /import\s*\{[^}]*\brateLimitResponse\b[^}]*\}\s*from\s*["'][^"']*lib\/rate-limit-response["']/,
    "the search route must use the shared per-caller rate limiter",
  );
  assert.match(route, /bucket:\s*["']search["'][\s\S]*limits:\s*searchLimits\(env\)/, "the search route must use its own bucket and limits");
  assert.match(limiterResponse, /\bcheckRateLimit\(/, "the shared limiter response must use the per-caller rate limiter");
  assert.match(limiterResponse, /callerKey\(request(?:,\s*env)?\)/, "the rate limiter must be keyed on the caller identity");
  assert.match(limiterResponse, /status:\s*429/, "exceeding the limit must return 429");
  assert.match(limiterResponse, /Retry-After/, "the 429 response must include a retry window");
  assert.match(limiter, /SEARCH_RATE_LIMIT_MAX/, "the search request limit must be configurable through environment");
  assert.match(limiter, /SEARCH_RATE_LIMIT_WINDOW_SECONDS/, "the search window must be configurable through environment");

  assert.match(route, /status:\s*404/, "an unresolvable place must return a truthful not-found response");
  assert.match(route, /status:\s*503/, "a geocoder or database failure must return a truthful unavailable response");
  assert.match(route, /searchPublicCamerasNearPage\(area\.latitude,\s*area\.longitude,\s*area\.radiusMeters,\s*\{\s*limit,\s*offset\s*\}\)/);
  assert.match(search, /export\s+function\s+parseCoordinateQuery/, "raw coordinate queries must be parsed locally");
  assert.match(search, /export\s+function\s+radiusForBoundingBox/, "place searches must scale their radius with the resolved place");
});

test("manual report coordinates are bounded and reuse the public-only selection flow", async () => {
  // The report flow split in F1 (t_03c0fa15, QA t_14b1949c): the hook
  // (coordinate bounds + selection flow) now lives in app/lib/useReportFlow.ts,
  // the form JSX (labelled coordinate inputs) in ReportForm.tsx. The guards
  // below apply to each file at its boundary.
  const page = await readSource("app/components/home/ReportForm.tsx");
  const hook = await readSource("app/lib/useReportFlow.ts");
  const handlerStart = hook.indexOf("async function selectManualCoordinates");
  const submitStart = hook.indexOf("async function submitReport", handlerStart);
  const handler = hook.slice(handlerStart, submitStart);

  assert.ok(handlerStart >= 0, "the report flow must offer a manual-coordinate fallback");
  assert.match(page, /id=["']manual-latitude["']/, "the fallback must provide a labelled latitude input");
  assert.match(page, /id=["']manual-longitude["']/, "the fallback must provide a labelled longitude input");
  assert.match(page, /inputMode=["']decimal["']/, "coordinate inputs should use a decimal-friendly keyboard");
  assert.match(
    handler,
    /Number\.isFinite\(latitude\)[\s\S]*Number\.isFinite\(longitude\)[\s\S]*latitude\s*<\s*-90[\s\S]*latitude\s*>\s*90[\s\S]*longitude\s*<\s*-180[\s\S]*longitude\s*>\s*180/,
    "manual coordinates must reject non-numeric and out-of-range values",
  );
  assert.match(
    handler,
    /await\s+selectCoordinates\(latitude,\s*longitude\)/,
    "a valid manual location must reuse the map selection and nearby-check flow",
  );
});

test("optional report metadata is normalised, date-validated, and published immediately (ADR 0021)", async () => {
  const route = await readSource("app/api/cameras/route.ts");
  const cameras = await readSource("db/cameras.ts");
  const postStart = route.indexOf("export async function POST");
  const post = route.slice(postStart);
  const createStart = cameras.indexOf("export async function createCamera");
  const create = cameras.slice(createStart);
  const dateHelperStart = route.indexOf("function cleanObservedOn");
  const dateHelperEnd = route.indexOf("function csvCell", dateHelperStart);
  const dateHelper = route.slice(dateHelperStart, dateHelperEnd);

  assert.ok(postStart >= 0, "camera reports must have an explicit POST handler");
  assert.ok(createStart >= 0, "camera reports must use the immediate-publication writer (ADR 0021 §1)");
  assert.match(
    post,
    /const\s+manufacturer\s*=\s*cleanText\(payload\.manufacturer,\s*80\)/,
    "the optional manufacturer must be normalised and length-bounded",
  );
  assert.match(
    post,
    /const\s+observedOn\s*=\s*cleanObservedOn\(payload\.observedOn\)/,
    "the optional observation date must be normalised before validation",
  );
  assert.ok(dateHelperStart >= 0, "the observation-date normalisation must be explicit");
  assert.match(
    dateHelper,
    /cleanText\(value,\s*10\)[\s\S]*\/\^\\d\{4\}-\\d\{2\}-\\d\{2\}\$\//,
    "the observation-date normaliser must accept only an exact YYYY-MM-DD value",
  );
  assert.match(
    post,
    /payload\.observedOn\s*!==\s*undefined[\s\S]*!observedOn/,
    "a supplied but invalid observation date must reject the report",
  );
  assert.match(
    post,
    /createCamera\(\{[\s\S]*\bmanufacturer\b[\s\S]*\bobservedOn\b[\s\S]*\}\)/,
    "validated optional metadata must be passed to the immediate-publication writer",
  );
  assert.match(
    create,
    /INSERT\s+INTO\s+cameras[\s\S]*['"]active['"]/i,
    "reports with optional metadata must be inserted as active (published immediately)",
  );
});

test("optional metadata requires independent publication choices", async () => {
  const cameras = await readSource("db/cameras.ts");
  const route = await readSource("app/api/moderation/route.ts");
  const publicStart = cameras.indexOf("export async function listPublicCameras");
  const publicEnd = cameras.indexOf("export async function createPendingCamera", publicStart);
  const publicQuery = cameras.slice(publicStart, publicEnd);
  const parserStart = route.indexOf("function parseModerationRequest");
  const getStart = route.indexOf("export async function GET", parserStart);
  const parser = route.slice(parserStart, getStart);

  assert.ok(publicStart >= 0, "public metadata must be selected at the public-list boundary");
  assert.match(
    publicQuery,
    /CASE\s+WHEN\s+publish_manufacturer\s*=\s*1\s+THEN\s+manufacturer\s+ELSE\s+NULL\s+END\s+AS\s+manufacturer/i,
    "manufacturer must be suppressed unless its own publication flag is enabled",
  );
  assert.match(
    publicQuery,
    /CASE\s+WHEN\s+publish_observed_on\s*=\s*1\s+THEN\s+observed_on\s+ELSE\s+NULL\s+END\s+AS\s+observedOn/i,
    "observation date must be suppressed unless its own publication flag is enabled",
  );
  assert.doesNotMatch(
    publicQuery,
    /\bSELECT\b[^;]*,\s*manufacturer\s*,/i,
    "the public query must not select the raw manufacturer column directly",
  );
  assert.doesNotMatch(
    publicQuery,
    /\bSELECT\b[^;]*,\s*observed_on\s+AS\s+observedOn\s*,/i,
    "the public query must not select the raw observation-date column directly",
  );

  assert.ok(parserStart >= 0, "metadata publication choices must be parsed before moderation writes");
  assert.match(parser, /const\s+publishManufacturer\s*=\s*value\.publishManufacturer\s*;/);
  assert.match(parser, /const\s+publishObservedOn\s*=\s*value\.publishObservedOn\s*;/);
  assert.match(
    parser,
    /publishManufacturer\s*!==\s*undefined\s*&&\s*typeof\s+publishManufacturer\s*!==\s*["']boolean["']/,
    "a supplied manufacturer choice must be boolean",
  );
  assert.match(
    parser,
    /publishObservedOn\s*!==\s*undefined\s*&&\s*typeof\s+publishObservedOn\s*!==\s*["']boolean["']/,
    "a supplied observation-date choice must be boolean",
  );
  assert.match(
    parser,
    /publishManufacturer\s*:\s*publishManufacturer\s*\?\?\s*false[\s\S]*publishObservedOn\s*:\s*publishObservedOn\s*\?\?\s*false/,
    "omitted choices must default independently to private",
  );
});

test("correction requests are write-only at the public API boundary", async () => {
  const route = await readSource("app/api/corrections/route.ts");

  assert.match(route, /export\s+async\s+function\s+POST\s*\(/);
  assert.doesNotMatch(route, /export\s+(?:async\s+)?function\s+GET\s*\(/);
  assert.doesNotMatch(route, /export\s+(?:async\s+)?function\s+(?:PUT|PATCH|DELETE)\s*\(/);
  assert.match(route, /createCorrectionRequest\(/, "POST must store a private correction request");
});

test("moderation decisions require a reason code from an explicit allowlist", async () => {
  const route = await readSource("app/api/moderation/route.ts");
  const moderation = await readModerationSource();
  const parserStart = route.indexOf("function parseModerationRequest");
  const getStart = route.indexOf("export async function GET", parserStart);
  const parser = route.slice(parserStart, getStart);

  assert.ok(parserStart >= 0, "moderation requests must be parsed before they reach the database");
  assert.match(parser, /\breasonCode\b/, "every moderation decision must include a reasonCode");
  assert.match(
    moderation,
    /export\s+const\s+moderationReasonCodes\s*=\s*\[/,
    "the moderation module must declare an explicit reason-code allowlist",
  );
  assert.match(
    parser,
    /typeof\s+reasonCode\s*!==\s*["']string["']\s*\|\|\s*!\s*moderationReasonCodes\.includes\(reasonCode\s+as\s+ModerationReasonCode\)/,
    "the parser must reject missing or unrecognised reason codes",
  );
  assert.match(
    parser,
    /return\s*\{[^}]*\breasonCode\b[^}]*\}/s,
    "the validated reason code must be carried into the moderation command",
  );
});

test("moderation writes an auditable event with transition, actor, and note", async () => {
  const moderation = await readModerationSource();
  const migration = await readSource("drizzle/0002_confused_human_torch.sql");

  assert.doesNotMatch(
    moderation,
    /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+moderation_events/i,
    "the moderation module must not bootstrap tables at runtime; the schema comes from the Drizzle migrations",
  );
  assert.match(
    migration,
    /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+`?moderation_events`?\s*\([\s\S]*?\bprevious_status\b[\s\S]*?\bnew_status\b[\s\S]*?\bnote\b[\s\S]*?\bactor\b/i,
    "the moderation_events migration must define status transitions, actor, and note",
  );
  assert.match(
    moderation,
    /INSERT\s+INTO\s+moderation_events\s*\(\s*entity\s*,\s*entity_id\s*,\s*(?:from_status|previous_status)\s*,\s*(?:to_status|new_status)\s*,\s*action\s*,\s*reason_code\s*,\s*note\s*,\s*actor/i,
    "each moderation decision must insert an event with its transition and decision context",
  );
  assert.match(
    moderation,
    /previousStatus\s*:\s*current\.status[\s\S]{0,300}newStatus\s*:\s*status/,
    "the event creation must include both the prior and destination status",
  );
  assert.match(
    moderation,
    /event\.note[\s\S]{0,300}localModerator/,
    "the inserted event must bind the prior state, destination state, actor, reason, and note",
  );
});

test("camera lifecycle keeps published and review-only transitions explicit", async () => {
  const moderation = await readModerationSource();

  assert.match(
    moderation,
    /["']mark-stale["'][\s\S]{0,600}["']needs_review["']/,
    "mark-stale must transition a verified camera into needs_review",
  );
  assert.match(
    moderation,
    /["']reverify["'][\s\S]{0,600}["']active["']/,
    "reverify must transition a needs_review camera back to active",
  );
  assert.match(
    moderation,
    /["']needs_review["'][\s\S]{0,600}["']removed["']/,
    "a camera under review must have an explicit removal path",
  );
  assert.match(
    moderation,
    /getCameraTransition\(current\.status,\s*action\)/,
    "camera actions must be evaluated against the record's current status",
  );
  assert.match(
    moderation,
    /UPDATE\s+cameras\s+SET\s+status\s*=\s*\?[\s\S]{0,300}WHERE\s+id\s*=\s*\?\s+AND\s+status\s*=\s*\?/i,
    "the update must be compare-and-set guarded against concurrent status changes",
  );
  assert.match(
    moderation,
    /\.bind\(transition\.newStatus,\s*transition\.updated,\s*id,\s*currentStatus\)/,
    "the compare-and-set guard must use the exact status validated by the lifecycle transition",
  );
  assert.match(
    moderation,
    /buildCameraTransitionStatement\([\s\S]{0,120}current\.status/,
    "the transition statement builder must receive the exact status read from the record",
  );
});

test("the moderation queue separates published records from records requiring review", async () => {
  // listPendingModerationItems is the last declaration of db/moderation/listing.ts.
  const listing = await readSource("db/moderation/listing.ts");
  const queueStart = listing.indexOf("export async function listPendingModerationItems");
  const queue = listing.slice(queueStart);

  assert.ok(queueStart >= 0, "the moderation queue must remain an explicit database boundary");
  assert.match(queue, /\bpublishedCameras\b/, "the queue must expose published cameras separately");
  assert.match(queue, /\breviewCameras\b/, "the queue must expose cameras requiring review separately");
  assert.match(
    queue,
    /(?:status\s*=\s*\?|status\s+IN\s*\(\s*\?)[\s\S]{0,200}\.bind\([\s\S]{0,80}["']active["']/i,
    "the published-camera queue must explicitly select active records",
  );
  assert.match(
    queue,
    /(?:status\s*=\s*\?|status\s+IN\s*\(\s*\?)[\s\S]{0,200}\.bind\([\s\S]{0,80}["']needs_review["']/i,
    "the review queue must explicitly select needs_review records",
  );
  assert.match(
    queue,
    /return\s*\{[\s\S]{0,500}\bpublishedCameras\b[\s\S]{0,500}\breviewCameras\b[\s\S]{0,500}\}/,
    "GET moderation data must return both lifecycle queues",
  );
});

test("the moderation route accepts only the explicit lifecycle actions", async () => {
  const route = await readSource("app/api/moderation/route.ts");
  const parserStart = route.indexOf("function parseModerationRequest");
  const getStart = route.indexOf("export async function GET", parserStart);
  const parser = route.slice(parserStart, getStart);

  assert.ok(parserStart >= 0, "lifecycle commands must be parsed before database writes");
  assert.match(
    parser,
    /cameraActions\s*[=:][\s\S]{0,300}["']mark-stale["']/,
    "the route parser must allow mark-stale for verified cameras",
  );
  assert.match(
    parser,
    /cameraActions\s*[=:][\s\S]{0,300}["']reverify["']/,
    "the route parser must allow reverify for cameras under review",
  );
});

test("the public interface contains no moderation or admin endpoint link", async () => {
  const clientFiles = (await sourceFiles("app"))
    .filter((file) => !file.startsWith(`app${path.sep}api${path.sep}`))
    .filter((file) => !file.startsWith(`app${path.sep}moderation${path.sep}`))
    .filter((file) => !file.startsWith(`app${path.sep}components${path.sep}moderation${path.sep}`))
    .filter((file) => !file.includes(`${path.sep}ModerationDashboard.`))
    .filter((file) => /\.(?:ts|tsx|js|jsx)$/.test(file));
  const publicSource = (await Promise.all(clientFiles.map(readSource))).join("\n");

  assert.doesNotMatch(
    publicSource,
    /(?:href|action|fetch)\s*(?:=|\()\s*["'`]\/?(?:api\/)?(?:moderation|admin)[\/?"'`]/i,
    "public pages must not expose a moderation or admin endpoint",
  );
  assert.doesNotMatch(
    publicSource,
    /(?:href|action)\s*=\s*\{["'`]\/?(?:api\/)?(?:moderation|admin)[\/?"'`]\}/i,
    "public pages must not expose a moderation or admin endpoint through JSX expressions",
  );
});


test("the public JSON output never contains the private notes field", async () => {
  const cameras = await readSource("db/cameras.ts");
  const route = await readSource("app/api/cameras/route.ts");
  const publicStart = cameras.indexOf("export async function listPublicCameras");
  const publicEnd = cameras.indexOf("export async function createPendingCamera", publicStart);
  const publicBoundary = cameras.slice(publicStart, publicEnd);
  const getStart = route.indexOf("export async function GET");
  const postStart = route.indexOf("export async function POST", getStart);
  const getHandler = route.slice(getStart, postStart);

  assert.ok(publicStart >= 0, "the public query must remain the public read boundary");
  assert.doesNotMatch(
    publicBoundary,
    /\bnotes\b/,
    "the public read boundary must not select or reference the private notes field",
  );
  assert.doesNotMatch(
    getHandler,
    /\bnotes\b/,
    "the public GET handler must not expose a notes field",
  );
  assert.match(
    cameras,
    /export\s+type\s+PublicCameraRecord\s*=\s*Omit\s*<CameraRecord,\s*["']notes["']>/,
    "the public record type must explicitly omit the private notes field",
  );
});

test("moderation is gated at the worker edge and fails closed", async () => {
  const worker = await readSource("worker/gate.ts");

  assert.match(worker, /moderationPath\s*=\s*\(/, "the worker must recognise moderation paths");
  assert.match(worker, /MODERATION_USER/, "the worker must read the moderator username from environment");
  assert.match(worker, /MODERATION_PASSWORD/, "the worker must read the moderator password from environment");
  assert.match(worker, /MODERATION_TOKEN/, "the worker must accept a bearer token when configured");
  // Owner 2026-11: everyone who is not a moderator gets a plain 404 (no Basic
  // prompt advertising the area); a malformed operator list still fails 503.
  assert.match(worker, /status:\s*404/, "unauthenticated moderation requests must be rejected with a plain 404");
  assert.doesNotMatch(worker, /WWW-Authenticate/, "the gate must never send a Basic challenge");
  assert.match(worker, /status:\s*503/, "a malformed operator list must fail closed");
});

test("public POST endpoints are rate-limited per caller and can be disabled", async () => {
  const route = await readSource("app/api/cameras/route.ts");
  const limiter = await readSource("app/lib/rate-limit.ts");
  const postStart = route.indexOf("export async function POST");
  const post = route.slice(postStart);

  assert.ok(postStart >= 0, "camera reports must have an explicit POST handler");
  const limiterResponse = await readSource("app/lib/rate-limit-response.ts");
  assert.match(
    route,
    /import\s*\{[^}]*\brateLimitResponse\b[^}]*\}\s*from\s*["'][^"']*lib\/rate-limit-response["']/,
    "the POST handler must use the shared per-caller rate limiter",
  );
  assert.match(post, /rateLimitResponse\(request,\s*\{\s*bucket:\s*["']submit["']/, "the POST handler must rate-limit the submit bucket");
  assert.match(limiterResponse, /callerKey\(request(?:,\s*env)?\)/, "the rate limiter must be keyed on the caller identity");
  assert.match(limiterResponse, /status:\s*429/, "exceeding the limit must return 429");
  assert.match(limiterResponse, /Retry-After/, "the 429 response must include a retry window");
  assert.match(post, /submissionsDisabled\(env\)/, "submissions must be disableable through environment");
  assert.match(limiter, /new\s+Map<string,\s*number\[\]>/, "the limiter must keep per-key request timestamps");
  assert.match(limiter, /submit:\s*["']POST["']/, "the submission limit must read the POST_* prefix");
  assert.match(limiter, /\$\{prefix\}_RATE_LIMIT_MAX/, "the request limit must be configurable through environment");
  assert.match(limiter, /\$\{prefix\}_RATE_LIMIT_WINDOW_SECONDS/, "the window must be configurable through environment");
  assert.match(limiter, /POST_SUBMISSIONS_DISABLED/, "the disable flag must be read from environment");
});

test("every public route family applies its own rate limit with 429 and Retry-After", async () => {
  const cameras = await readSource("app/api/cameras/route.ts");
  const nearby = await readSource("app/api/cameras/nearby/route.ts");
  const revisions = await readSource("app/api/cameras/revisions/route.ts");
  const corrections = await readSource("app/api/corrections/route.ts");
  const moderation = await readSource("app/api/moderation/route.ts");

  const limiterResponse = await readSource("app/lib/rate-limit-response.ts");
  assert.match(limiterResponse, /callerKey\(request(?:,\s*env)?\)/, "the shared limiter must key on the caller identity");
  assert.match(limiterResponse, /status:\s*429/, "the shared limiter must return 429");
  assert.match(limiterResponse, /Retry-After/, "the shared limiter 429 must include a retry window");
  const hasRateLimiter = (source) =>
    /import\s*\{[^}]*\brateLimitResponse\b[^}]*\}\s*from\s*["'][^"']*lib\/rate-limit-response["']/.test(source) &&
    /rateLimitResponse\(request,/.test(source);

  assert.ok(hasRateLimiter(cameras), "cameras GET+POST must be rate-limited");
  assert.ok(hasRateLimiter(nearby), "nearby search must be rate-limited");
  assert.ok(hasRateLimiter(revisions), "change-history reads must be rate-limited");
  assert.ok(hasRateLimiter(corrections), "corrections must be rate-limited");
  assert.ok(hasRateLimiter(moderation), "moderation must be rate-limited");

  // Each route family maps to its own bucket so a burst on one endpoint
  // never starves another.
  assert.match(
    cameras,
    /["']export["']\s*:\s*["']read["']/,
    "cameras GET must split reads from bulk exports",
  );
  assert.match(nearby, /limitsFor\(\s*["']nearby["']/, "nearby must use its own bucket");
  assert.match(revisions, /limitsFor\(\s*["']revisions["']/, "revisions must use its own bucket");
  assert.match(moderation, /limitsFor\(\s*["']moderate["']/, "moderation must use its own bucket");
  // The helper takes the bucket and the limits separately: pin both, so a
  // mismatched `bucket:` cannot slip past a correct limitsFor(...) argument.
  assert.match(nearby, /bucket:\s*["']nearby["']/, "nearby must rate-limit in its own bucket");
  assert.match(revisions, /bucket:\s*["']revisions["']/, "revisions must rate-limit in its own bucket");
  assert.match(moderation, /bucket:\s*["']moderate["']/, "moderation must rate-limit in its own bucket");
  assert.match(corrections, /submissionLimits\(env\)/, "corrections must share the submission bucket");
});

test("public handlers reject oversized inputs and guard the request URI", async () => {
  const routes = {
    cameras: await readSource("app/api/cameras/route.ts"),
    corrections: await readSource("app/api/corrections/route.ts"),
    moderation: await readSource("app/api/moderation/route.ts"),
    nearby: await readSource("app/api/cameras/nearby/route.ts"),
    revisions: await readSource("app/api/cameras/revisions/route.ts"),
  };

  for (const [label, source] of Object.entries(routes)) {
    assert.match(source, /urlTooLong\(request\)/, `${label} must guard the request URI length`);
  }
  for (const [label, source] of Object.entries({ cameras: routes.cameras, corrections: routes.corrections, moderation: routes.moderation })) {
    assert.match(source, /readJsonBody\(request,\s*env\)/, `${label} must read bodies through the capped reader`);
    // The routes answer the whole transport-level body-error family
    // (BodyReadError base: 413 oversized + 400 malformed JSON) with the
    // error's own status instead of a blanket 500.
    assert.match(source, /BodyReadError/, `${label} must handle the transport-level body errors`);
    assert.match(
      source,
      /status:\s*(?:413|error\.status)/,
      `${label} must answer the body error's status (413 / 400)`,
    );
  }
});

test("every rate-limited route reports blocks to the hashed abuse-alert layer", async () => {
  const files = [
    "app/api/cameras/route.ts",
    "app/api/cameras/nearby/route.ts",
    "app/api/cameras/revisions/route.ts",
    "app/api/corrections/route.ts",
    "app/api/moderation/route.ts",
  ];
  for (const file of files) {
    const source = await readSource(file);
    assert.match(
      source,
      /rateLimitResponse\(request,/,
      `${file} must rate-limit through the shared helper`,
    );
    assert.doesNotMatch(
      source,
      /recordBlock:\s*false/,
      `${file} must not opt out of signalling rate-limit blocks`,
    );
  }
  const limiterResponse = await readSource("app/lib/rate-limit-response.ts");
  assert.match(
    limiterResponse,
    /recordRateLimitBlock\(env/,
    "the shared limiter must signal rate-limit blocks to the abuse-alert layer",
  );
  assert.match(
    limiterResponse,
    /from\s*["'][^"']*\/abuse-alerts["']/,
    "the shared limiter must import the abuse-alert module",
  );

  const alerts = await readSource("app/lib/abuse-alerts.ts");
  assert.match(alerts, /sha256Hex/, "alerts must hash the caller identity");
  assert.match(alerts, /callerHash/, "the alert payload must expose only a hashed identity");
  assert.doesNotMatch(
    alerts,
    /callerHash\s*:\s*key\b/,
    "the raw caller key must never be used as the alert identity",
  );
  const limits = await readSource("app/lib/input-limits.ts");
  assert.match(limits, /DEFAULT_MAX_BODY_BYTES/, "the input layer must define a default body cap");
  assert.match(limits, /MAX_BODY_BYTES/, "the body cap must be configurable through environment");
});

test("server errors are logged server-side and return generic client messages", async () => {
  const routes = {
    cameras: await readSource("app/api/cameras/route.ts"),
    nearby: await readSource("app/api/cameras/nearby/route.ts"),
    revisions: await readSource("app/api/cameras/revisions/route.ts"),
    corrections: await readSource("app/api/corrections/route.ts"),
    moderation: await readSource("app/api/moderation/route.ts"),
  };

  for (const [label, source] of Object.entries(routes)) {
    assert.doesNotMatch(
      source,
      /Response\.json\(\{\s*error:\s*error\s+instanceof\s+Error\s*\?\s*error\.message/,
      `${label} must not leak raw error messages to the client`,
    );
    assert.match(source, /console\.error/, `${label} must log error details server-side`);
  }
});

test("every map task has a keyboard/text-list equivalent in the public interface", async () => {
  // F2 home hub (t_52dcb95e): the home is an orienteering page — the map,
  // directory, report and correction tools live on their own routes (F1
  // route group (tools)). The keyboard/text-list guards below therefore
  // apply to the tool routes that own each task.
  const directoryTool = await readSource("app/components/tools/DirectoryTool.tsx");
  const mappaTool = await readSource("app/components/tools/MappaTool.tsx");
  const map = await readSource("app/components/SurveillanceMap.tsx");
  const directory = await readSource("app/components/home/PublicDirectory.tsx");
  const reportForm = await readSource("app/components/home/ReportForm.tsx");

  // Map task: select a record (pin click). Keyboard path: the directory's
  // "Show on map" pushes /mappa carrying the ACTIVE filters + ?focus=ID
  // (F4, mapHrefWithFocus: the URL carries the selection AND the filter
  // context — shareable deep link; the F4 URL contract asserts the exact
  // href, e.g. /mappa?type=Bullet&focus=2).
  assert.match(directoryTool, /function\s+showRecordOnMap\s*\(\s*id:\s*number\s*\)/);
  assert.match(directoryTool, /router\.push\(mapHrefWithFocus\(filters, id\)\)/, "show-on-map must navigate to the map with the record preselected");

  // The directory is the map's text equivalent: it renders the record list
  // with the keyboard select action on every card.
  assert.match(directory, /className=["']record-list["']/, "the directory must render the record list");
  assert.match(directory, /showRecordOnMap\(\s*camera\.id\s*\)/, "every record card must offer the keyboard select path");

  // Map task: pick a report position (map click). Keyboard path: manual
  // coordinates on /segnala.
  assert.match(reportForm, /selectManualCoordinates/, "the report form must keep the manual-coordinate fallback");

  // The map region is a labelled, programmatically focusable landmark that
  // describes the text-list alternative. On /mappa the alternative link is
  // the /directory route (parameterised so shared exploration filters carry
  // over to the text representation).
  assert.match(map, /role="region"/);
  assert.match(map, /aria-label=\{\s*label\s*\}/);
  assert.match(map, /tabIndex=\{\s*-1\s*\}/, "the map region must accept programmatic focus");
  assert.match(map, /id="map-region"/);
  assert.match(mappaTool, /directoryHref=\{directoryHref\}/, "/mappa must pass the filter-preserving directory route as the text alternative");
  assert.match(map, /href=\{directoryHref\}/, "the directory link must be parameterised (route vs anchor)");

  // Map task: map unavailable (blocked script or tile host). The list stays
  // usable and the failure is visible with a direct link to the directory.
  assert.match(map, /setMapUnavailable\(\s*true\s*\)/, "a map startup failure must flip to the fallback state");
  assert.match(map, /map-fallback/, "the fallback state must render a visible text alternative");
  // i18n externalisation moved user-facing wording into the pilot bundle
  // (ADR 0007); the fallback must still state plainly that the map is
  // unavailable, and the component must consume it from the bundle.
  const enMapBundle = await readSource("app/lib/i18n/map.ts");
  assert.match(enMapBundle, /The interactive map is unavailable\./, "the EN pilot bundle must state plainly that the map is unavailable");
  assert.match(map, /t\.mapFallbackTitle/, "the fallback title must come from the message bundle");
  assert.match(map, /t\.mapFallbackBody/, "the fallback body must come from the message bundle");
});

test("the map loads tiles through the compliant same-origin tile proxy", async () => {
  const map = await readSource("app/components/SurveillanceMap.tsx");
  const route = await readSource("app/api/tiles/[z]/[x]/[y]/route.ts");

  // The client bundle must never hotlink a tile server directly: every tile
  // request goes through our own proxy, which identifies the app with a
  // stable User-Agent and caches server-side (docs/OSM_INTEGRATION.md).
  assert.doesNotMatch(
    map,
    /tile\.openstreetmap\.org/,
    "the client must not fetch OSM tiles directly",
  );
  assert.match(
    map,
    /\/api\/tiles\/\{z\}\/\{x\}\/\{y\}\.png/,
    "the map must use the same-origin tile proxy",
  );

  // OSMF tile usage policy: visible licence attribution plus the
  // recommended "report a map issue" link.
  assert.match(
    map,
    /openstreetmap\.org\/copyright/,
    "the map must keep visible OSM attribution",
  );
  assert.match(
    map,
    /openstreetmap\.org\/fixthemap/,
    "the map must offer the report-a-map-issue link",
  );

  // The proxy caps the zoom level and bounds x/y per slippy-map limits so
  // the endpoint cannot be used to scrape arbitrary paths or drive bulk
  // downloads (policy §4).
  assert.match(route, /MAX_ZOOM\s*=\s*19/, "the proxy must cap the zoom level");
  assert.match(route, /2 \*\* z/, "the proxy must bound x/y per slippy-map limits");
  assert.match(
    route,
    /TILE_PROVIDER_URL/,
    "the upstream provider must be switchable via environment, not hard-coded",
  );
});

test("package metadata identifies the project, license, and repository", async () => {
  const pkg = JSON.parse(await readSource("package.json"));
  assert.equal(pkg.name, "open-surveillance-db");
  assert.equal(pkg.license, "AGPL-3.0-or-later");
  assert.equal(pkg.repository?.url, "git+https://github.com/Syax89/open-surveillance-db.git");
  assert.equal(pkg.homepage, "https://github.com/Syax89/open-surveillance-db");
});

test("the public change summary is served only for currently public records", async () => {
  const route = await readSource("app/api/cameras/revisions/route.ts");
  const cameras = await readSource("db/cameras.ts");
  const getStart = cameras.indexOf("export async function getPublicCameraById");
  const getBoundary = cameras.slice(getStart);

  assert.ok(getStart >= 0, "the revisions route must have a dedicated public-record lookup");
  assert.match(
    getBoundary,
    /WHERE\s+id\s*=\s*\?\s+AND\s+\$\{publicPredicate\}/,
    "the lookup must resolve only records in the shared public status whitelist",
  );
  assert.doesNotMatch(
    getBoundary,
    /status\s+IN\s*\(\s*['"](?:active|demo)['"]/,
    "the lookup must not hand-write the status whitelist",
  );
  assert.doesNotMatch(getBoundary, /\bnotes\b/, "the lookup must not select the private notes field");

  assert.match(
    route,
    /import\s*\{[^}]*\bgetPublicCameraById\b[^}]*\}\s*from\s*["'][^"']*db\/cameras["']/,
    "the route must use the dedicated public-record lookup",
  );
  assert.match(
    route,
    /import\s*\{[^}]*\blistPublicCameraRevisions\b[^}]*\}\s*from\s*["'][^"']*db\/moderation["']/,
    "the route must use the dedicated public-history boundary",
  );
  assert.match(route, /searchParams\.get\(['"]cameraId['"]\)/, "the route must read a cameraId");
  assert.match(route, /status:\s*400/, "an invalid cameraId must be rejected");
  assert.match(route, /if\s*\(!record\)/, "a non-public record must be rejected before any history read");
  assert.match(route, /status:\s*404/, "a non-public record must return 404");
  assert.match(route, /status:\s*503/, "database failures must fail closed");
  assert.doesNotMatch(
    route,
    /\bgetD1\b|\.prepare\(|\bSELECT\b|\bmoderateCamera\b|\blistPendingModerationItems\b/i,
    "the public route must not touch the database or the moderation queue directly",
  );
});

test("the public change summary omits contributor identity and internal notes", async () => {
  // The public-history boundary lives in its own module, so the assertions
  // below cannot pick up the audit columns used by the other moderation modules.
  const moderation = await readSource("db/moderation/history.ts");
  const summaryStart = moderation.indexOf("export async function listPublicCameraRevisions");
  const summary = moderation.slice(summaryStart);

  assert.ok(summaryStart >= 0, "the public-history boundary must be an explicit database function");
  assert.match(
    summary,
    /FROM\s+moderation_events\s+WHERE\s+entity\s*=\s*['"]camera['"]\s+AND\s+entity_id\s*=\s*\?/i,
    "the summary must select only camera lifecycle events for the requested record",
  );
  assert.match(
    summary,
    /ORDER\s+BY\s+created_at\s+ASC,\s*id\s+ASC/i,
    "the summary must be chronological, oldest first",
  );
  assert.doesNotMatch(
    summary,
    /\bactor\b|\bnote\b|\breason_code\b|\breasonCode\b/,
    "the public summary must never select the private audit columns (actor, note, reason code)",
  );
});
