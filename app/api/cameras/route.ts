import { env } from "cloudflare:workers";
import { BBOX_MAX_AREA_SQ_DEG, createCamera, DOME_KIND, findNearbyPublicCameras, freshnessWindows, getPublicCameraFacets, getPublicCameraKinds, listPublicCameras, listPublicCamerasInBbox, listPublicCamerasInBboxPage, listPublicCamerasPage, PUBLIC_CAMERAS_BBOX_DEFAULT_LIMIT, PUBLIC_CAMERAS_EXPORT_PAGE_SIZE, PUBLIC_CAMERAS_BBOX_GEOJSON_MAX_FEATURES, PUBLIC_CAMERAS_BBOX_MAX_LIMIT, PUBLIC_CAMERAS_PAGE_DEFAULT_LIMIT, PUBLIC_CAMERAS_PAGE_MAX_LIMIT, PUBLIC_CAMERA_SORT_OPTIONS, type FreshnessWindow, type PublicCameraFacets, type PublicCameraFilters, type PublicCameraRecord } from "../../../db/cameras";
import { requiresDuplicateConfirmation } from "../../lib/duplicate-detection";
import { requireWriteAuth } from "../../lib/write-gate";
import { CSRF_REJECTED_ERROR, csrfVerified, sameOrigin } from "../../lib/csrf";
import { DATA_LICENSE_ID, DATA_LICENSE_NOTICE } from "../../lib/data-license";
import { isRecord } from "../../lib/guards";
import {
  limitsFor,
  submissionLimits,
  submissionsDisabled,
  type RouteKind,
} from "../../lib/rate-limit";
import { rateLimitResponse } from "../../lib/rate-limit-response";
import { CACHE_TAGS } from "../../lib/cache-purge";
import { errorSummary } from "../../lib/error-summary";
import { markStreamedResponse, withPublicCache } from "../../lib/public-cache";
import {
  BodyReadError,
  readJsonBody,
  urlTooLong,
} from "../../lib/input-limits";

function cleanText(value: unknown, maxLength: number) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

// Pagination for the default JSON list (audit t_2ee58c08, gap #1): `limit`
// and `offset` are optional non-negative integers. A blank value falls back
// to `fallback`; anything else that is not a plain decimal integer is
// rejected (null), and an over-max limit is clamped to `max` — a client
// asking for 100000 records gets the maximum page, not an error.
function readPageNumber(value: string | null, fallback: number, max?: number): number | null {
  if (value === null || value.trim() === "") return fallback;
  if (!/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value.trim());
  if (!Number.isSafeInteger(parsed)) return null;
  return max === undefined ? parsed : Math.min(parsed, max);
}

function isValidCalendarDate(value: string) {
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function cleanObservedOn(value: unknown) {
  const date = cleanText(value, 10);
  return date && /^\d{4}-\d{2}-\d{2}$/.test(date) && isValidCalendarDate(date) ? date : "";
}

/**
 * Field-of-view direction input (kanban t_1b08fe12): a compass bearing in
 * degrees 0-359 (clockwise from north), or null/absent for
 * non-directional / unknown. Only a plain integer number is accepted —
 * strings ("45"), floats (45.5) and booleans are rejected. The caller maps
 * "invalid" to 422. 0 is a VALID bearing (north) and must never be treated
 * as falsy.
 */
function readDirection(value: unknown): number | null | "invalid" {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 359) return "invalid";
  return value;
}

/**
 * The dome rule (t_1b08fe12 decision, documented in db/cameras.ts DOME_KIND):
 * a camera whose kind is a dome has no directional field of view, so any
 * supplied direction is IGNORED (normalised to null) rather than rejected —
 * the map renders domes circular. The invariant is re-applied at every write
 * boundary (POST here, applyCameraEdit / moderateCameraEdit for edits).
 */
function normalizeDomeDirection(kind: string, direction: number | null): number | null {
  return kind === DOME_KIND ? null : direction;
}

function csvCell(value: string | number | null | undefined) {
  // Numeric columns (id, latitude, longitude, direction) are written
  // verbatim: a negative coordinate is data, not a formula, and prefixing it
  // with `'` corrupted every western/southern record. The formula guard
  // (CSV injection) applies to TEXT cells only, and also covers a leading
  // TAB or CR, which some spreadsheets strip before evaluating.
  if (typeof value === "number") {
    return Number.isFinite(value) ? `"${String(value)}"` : '""';
  }
  const text = value == null ? "" : String(value);
  const safeText = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safeText.replaceAll('"', '""')}"`;
}

/**
 * A full-dataset export body, described as the pieces the streamed writer
 * concatenates: `head`, then every row rendered by `row` and joined with
 * `separator`, then `tail`. The concatenation is byte-identical to the former
 * in-memory bodies (`toCsv(records)` / `Response.json(collection)`), only it
 * is produced one keyset page at a time.
 */
type ExportBody = {
  head: string;
  row: (record: PublicCameraRecord) => string;
  separator: string;
  tail: string;
};

// `direction` is appended LAST so the historical column positions stay
// stable for existing consumers (t_1b08fe12); blank cell = non-directional.
const CSV_HEADER = ["id", "title", "kind", "manufacturer", "observed_on", "status", "source", "updated", "description", "address", "latitude", "longitude", "direction"];

const CSV_EXPORT: ExportBody = {
  head: `${CSV_HEADER.join(",")}\n`,
  row: (record) => [record.id, record.title, record.kind, record.manufacturer, record.observedOn, record.status, record.source, record.updated, record.description, record.address, record.latitude, record.longitude, record.direction].map(csvCell).join(","),
  separator: "\n",
  // ODbL 1.0 attribution (TERMS_OF_USE § 7.1): the licence requires the
  // notice when the database is shared, so every export carries it. The
  // footer comment keeps the header line parseable by spreadsheet tools.
  // The leading "\n" ends the last row (or, with no rows, leaves the same
  // empty line the old `rows.join("\n")` produced).
  tail: `\n# ${DATA_LICENSE_NOTICE}\n`,
};

// Top-level licence metadata (RFC 7946 foreign members): ODbL 1.0
// attribution required when the database is shared (TERMS § 7.1). The head
// and tail spell out exactly what JSON.stringify emitted for
// { type, license, attribution, features: [...] }, in that key order.
const GEOJSON_EXPORT: ExportBody = {
  head: `{"type":"FeatureCollection","license":${JSON.stringify(DATA_LICENSE_ID)},"attribution":${JSON.stringify(DATA_LICENSE_NOTICE)},"features":[`,
  row: (record) => JSON.stringify({ type: "Feature", geometry: { type: "Point", coordinates: [record.longitude, record.latitude] }, properties: { id: record.id, title: record.title, kind: record.kind, manufacturer: record.manufacturer, observedOn: record.observedOn, status: record.status, source: record.source, updated: record.updated, description: record.description, direction: record.direction } }),
  separator: ",",
  tail: "]}",
};

/**
 * Streamed full-dataset export (Workers OOM, 2026-11): the CSV/GeoJSON
 * exports used to load every public row (~273k) with ONE unbounded SELECT
 * and build the whole body in memory, which blew the 128 MB isolate limit.
 * The body is now pulled from D1 in keyset pages of
 * PUBLIC_CAMERAS_EXPORT_PAGE_SIZE (`id < lastId ORDER BY id DESC`, the same
 * order the single SELECT returned) and each page is encoded and enqueued
 * before the next one is read, so peak memory is about one page.
 *
 * `fetchPage(beforeId)` returns the next page of at most
 * PUBLIC_CAMERAS_EXPORT_PAGE_SIZE records with `id < beforeId` (undefined =
 * the first page). The first page is read BEFORE the Response exists, so a
 * database outage still answers the route's 503 instead of a 200 with a
 * broken body. A failure on a later page errors the stream (the client sees
 * a truncated download, and the worker cache never stores it).
 */
async function streamPublicExport(fetchPage: (beforeId?: number) => Promise<PublicCameraRecord[]>, body: ExportBody): Promise<ReadableStream<Uint8Array>> {
  let page: PublicCameraRecord[] | null = await fetchPage();
  let lastId: number | undefined;
  let wroteHead = false;
  let wroteRow = false;
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const records: PublicCameraRecord[] = page ?? (await fetchPage(lastId));
        page = null;
        const parts: string[] = [];
        if (!wroteHead) {
          parts.push(body.head);
          wroteHead = true;
        }
        for (const record of records) {
          if (wroteRow) parts.push(body.separator);
          parts.push(body.row(record));
          wroteRow = true;
        }
        // A short page is the last one; a full page may be followed by an
        // empty one, which then only closes the body.
        const last = records.length < PUBLIC_CAMERAS_EXPORT_PAGE_SIZE;
        if (records.length > 0) lastId = records[records.length - 1].id;
        if (last) parts.push(body.tail);
        controller.enqueue(encoder.encode(parts.join("")));
        if (last) controller.close();
      } catch (error) {
        console.error("GET /api/cameras export stream failed", error);
        controller.error(error);
      }
    },
  });
}

export async function GET(request: Request) {
  // Input limits: reject absurdly long URLs before any parsing work.
  if (urlTooLong(request)) {
    return Response.json({ error: "Request URI too long." }, { status: 414 });
  }

  // DB-lightening (CEO 2026-08-07): the worker itself caches the public
  // read responses (bounded, query-string-keyed, fail-open) so repeat
  // views of the map/directory don't re-query D1 — on the container there
  // is no CDN in front, so the edge Cache-Control headers alone never
  // spared the database. Cache hits must also bypass the read/export bucket:
  // they do not execute a D1 query or upstream call, while uncached requests
  // remain rate-limited inside the cache-miss callback below.
  return withPublicCache(request, 300, async () => {
  // Rate limits: plain reads share a generous bucket, bulk exports (CSV and
  // GeoJSON) get a stricter one so anomalous cache misses stay throttled.
  const format = new URL(request.url).searchParams.get("format");
  const kind: RouteKind = format === "csv" || format === "geojson" ? "export" : "read";
  const limitOptions = limitsFor(kind, env);
  const limited = await rateLimitResponse(request, {
    bucket: kind,
    route: "/api/cameras",
    env,
    limits: limitOptions,
    log: `GET /api/cameras rate limited (${kind} bucket)`,
  });
  if (limited) return limited;
  try {
    const params = new URL(request.url).searchParams;
    const kindFilter = cleanText(params.get("kind"), 60);
    const queryFilter = cleanText(params.get("q"), 200);
    const initial = params.get("initial")?.trim().toLocaleUpperCase() ?? "";
    if (initial && !/^[A-Z]$/.test(initial)) {
      return Response.json({ error: "initial must be one letter A-Z." }, { status: 400 });
    }
    const freshness = params.get("freshness");
    if (freshness !== null && !freshnessWindows.includes(freshness as FreshnessWindow)) {
      return Response.json({ error: `Unknown freshness window. Use one of: ${freshnessWindows.join(", ")}.` }, { status: 400 });
    }
    const sort = params.get("sort");
    if (sort !== null && !PUBLIC_CAMERA_SORT_OPTIONS.includes(sort as "alphabetical" | "useful" | "recent" | "confirmations")) {
      return Response.json({ error: `Unknown sort option. Use one of: ${PUBLIC_CAMERA_SORT_OPTIONS.join(", ")}.` }, { status: 400 });
    }
    const state = params.get("state");
    if (state !== null && state !== "confirmed" && state !== "never") {
      return Response.json({ error: "Unknown state filter." }, { status: 400 });
    }
    const origin = params.get("origin");
    if (origin !== null && origin !== "reports" && origin !== "imported") {
      return Response.json({ error: "Unknown origin filter." }, { status: 400 });
    }
    const afterTitle = cleanText(params.get("after_title"), 200);
    const afterId = params.get("after_id");
    const after =
      afterTitle && afterId && /^\d+$/.test(afterId)
        ? { title: afterTitle, id: parseInt(afterId, 10) }
        : undefined;
    const filters: PublicCameraFilters = {};
    if (kindFilter) filters.kind = kindFilter;
    if (queryFilter) filters.q = queryFilter;
    if (initial) filters.initial = initial;
    if (freshness && freshness !== "all") filters.freshness = freshness as FreshnessWindow;
    if (sort) filters.sort = sort as "alphabetical" | "useful" | "recent" | "confirmations";
    if (state) filters.state = state;
    if (origin) filters.origin = origin;
    if (after) filters.after = after;

    // Map marker layer (FRONTEND_PLAN § 3.3): `bbox=west,south,east,north`
    // returns every public point inside the box as GeoJSON. Bounded 5-minute
    // edge cache (same policy as the JSON list): moderation decisions change
    // the marker set, so the map must never serve a stale point for long.
    //
    // P0 map UX regression (kanban t_bb310428): the JSON LIST also accepts
    // bbox now — the interactive map fetches ONLY the current viewport
    // instead of walking all 7,374 records serially. Same strict geometry
    // validation, same 5-minute cache; the payload is the regular
    // { records, total, nextOffset } shape (kind/freshness filters apply).
    // CSV exports never accept a bbox (they are complete snapshots).
    const bboxParam = params.get("bbox");
    if (bboxParam !== null) {
      if (format !== null && format !== "geojson" && format !== "json") {
        return Response.json({ error: "The bbox parameter requires format=geojson or the default JSON list (no format)." }, { status: 400 });
      }
      // Strict decimal segments (follow-up F0, t_ae600b90): `Number("")` is 0,
      // so a trailing comma like "12.4,41.8,12.6," would silently parse the
      // empty segment as 0. A regex per segment rejects empty values and
      // non-decimal syntax ("1e3", "0x10") before any arithmetic.
      const segments = bboxParam.split(",").map((part) => part.trim());
      if (
        segments.length !== 4 ||
        segments.some((part) => !/^-?\d+(\.\d+)?$/.test(part))
      ) {
        return Response.json({ error: "bbox must be four numbers: west,south,east,north." }, { status: 400 });
      }
      const [west, south, east, north] = segments.map((part) => Number(part));
      if (west < -180 || east > 180 || south < -90 || north > 90 || west >= east || south >= north) {
        return Response.json({ error: "bbox must be a valid geographic rectangle: west<east and south<north within world bounds." }, { status: 400 });
      }
      if (format === "geojson") {
        // GeoJSON bbox bounds (2026-11): this layer used to ignore kind /
        // freshness and answer every row in the box — a world bbox returned
        // the whole dataset. Unlike the JSON page (which decimates), the
        // GeoJSON layer has no sampling contract, so an over-large box is
        // rejected (BBOX_MAX_AREA_SQ_DEG: "reject continental viewports,
        // force zoom in") and the features are capped at
        // PUBLIC_CAMERAS_BBOX_GEOJSON_MAX_FEATURES, probed with one extra row
        // so the collection can flag `truncated: true`.
        if ((north - south) * (east - west) > BBOX_MAX_AREA_SQ_DEG) {
          return Response.json(
            { error: `bbox area must not exceed ${BBOX_MAX_AREA_SQ_DEG} square degrees for format=geojson; zoom in or use the JSON bbox list.` },
            { status: 400 },
          );
        }
        const rows = await listPublicCamerasInBbox(
          { west, south, east, north },
          { kind: filters.kind, freshness: filters.freshness },
          { limit: PUBLIC_CAMERAS_BBOX_GEOJSON_MAX_FEATURES + 1 },
        );
        const truncated = rows.length > PUBLIC_CAMERAS_BBOX_GEOJSON_MAX_FEATURES;
        const records = truncated ? rows.slice(0, PUBLIC_CAMERAS_BBOX_GEOJSON_MAX_FEATURES) : rows;
        return Response.json(
          {
            type: "FeatureCollection",
            license: DATA_LICENSE_ID,
            attribution: DATA_LICENSE_NOTICE,
            truncated,
            features: records.map((record) => ({
              type: "Feature",
              geometry: { type: "Point", coordinates: [record.longitude, record.latitude] },
              properties: {
                id: record.id,
                title: record.title,
                kind: record.kind,
                manufacturer: record.manufacturer,
                observedOn: record.observedOn,
                status: record.status,
                source: record.source,
                updated: record.updated,
                description: record.description,
                direction: record.direction,
              },
            })),
          },
          { headers: { "Cache-Control": "public, s-maxage=900, stale-while-revalidate=1800", "Cache-Tag": CACHE_TAGS.bbox } },
        );
      }
      // JSON bbox contract (t_bb310428): the map viewport page. limit/offset
      // page through the bbox subset (bounded by PUBLIC_CAMERAS_BBOX_MAX_LIMIT
      // at the db boundary); `total` is the count of matching records INSIDE
      // the box, so total/nextOffset stay equivalent for the caller.
      const bboxLimit = readPageNumber(params.get("limit"), PUBLIC_CAMERAS_BBOX_DEFAULT_LIMIT, PUBLIC_CAMERAS_BBOX_MAX_LIMIT);
      const bboxOffset = readPageNumber(params.get("offset"), 0);
      if (bboxLimit === null || bboxOffset === null || bboxLimit < 1) {
        return Response.json({ error: `limit must be an integer between 1 and ${PUBLIC_CAMERAS_BBOX_MAX_LIMIT} and offset a non-negative integer.` }, { status: 400 });
      }
      // count=false (D1 rows-read optimization, 2026-08-12): the client walk
      // paginates on nextOffset alone; skipping the full-set COUNT scan on
      // every page removes the dominant D1 rows-read cost on the free plan.
      const withCount = params.get("count") !== "false";
      const page = await listPublicCamerasInBboxPage({ west, south, east, north }, filters, { limit: bboxLimit, offset: bboxOffset, count: withCount });
      return Response.json(
        { records: page.records, total: page.total, nextOffset: page.nextOffset, decimated: page.decimated },
        { headers: { "Cache-Control": "public, s-maxage=900, stale-while-revalidate=1800", "Cache-Tag": CACHE_TAGS.list } },
      );
    }

    if (format === "geojson" || format === "csv") {
      // Exports are complete snapshots (rate-limited in the "export" bucket):
      // they walk the FULL public list (listPublicCameras, keyset-paged) and
      // stream it, never a single page. Same filters as before: only kind and
      // freshness apply, newest id first.
      // Exports are complete snapshots for download: a bounded 1 h edge/browser
      // cache is acceptable (the dataset changes through moderation, not live
      // feeds), and revalidation happens after the window. Deliberately NOT
      // `immutable` — the export URL's content does change when moderators act.
      // `now` pins the review-window/freshness boundary once for every page,
      // exactly like the former single query.
      const csv = format === "csv";
      const now = new Date().toISOString();
      const stream = await streamPublicExport(
        (beforeId) => listPublicCameras(filters, { limit: PUBLIC_CAMERAS_EXPORT_PAGE_SIZE, now, ...(beforeId === undefined ? {} : { beforeId }) }),
        csv ? CSV_EXPORT : GEOJSON_EXPORT,
      );
      return markStreamedResponse(
        new Response(stream, {
          headers: {
            "Content-Type": csv ? "text/csv; charset=utf-8" : "application/json",
            "Content-Disposition": `attachment; filename=opensurveillancedb-cameras.${csv ? "csv" : "geojson"}`,
            "Cache-Control": "public, s-maxage=86400",
            "Cache-Tag": CACHE_TAGS.export,
          },
        }),
      );
    }
    // Pagination applies to the default JSON list only — CSV/GeoJSON exports
    // stay complete snapshots (rate-limited in the "export" bucket). limit is
    // optional (default PUBLIC_CAMERAS_PAGE_DEFAULT_LIMIT, clamped to the
    // max); offset is optional and starts at 0. Invalid values answer 400.
    const limit = readPageNumber(params.get("limit"), PUBLIC_CAMERAS_PAGE_DEFAULT_LIMIT, PUBLIC_CAMERAS_PAGE_MAX_LIMIT);
    const offset = readPageNumber(params.get("offset"), 0);
    // Pagination bounds (kanban t_e86c91c4): an offset is a non-negative
    // integer and limit is clamped to the max page. There is NO fixed
    // offset cap here anymore — PR #250's MAX_PAGE_OFFSET (10000) rejected
    // legitimate deep pagination once the dataset grew past 10000 records
    // (the /directory walk failed with 400 → empty state). The anti-DoS
    // guard (review P2-4: never let ?offset=9007199254740991 force an
    // astronomical SQL OFFSET on the D1) now lives at the db boundary,
    // which knows the real `total` and answers an empty page WITHOUT
    // running the SELECT for any offset >= total. Syntax-only checks here.
    if (limit === null || offset === null || limit < 1) {
      return Response.json({ error: `limit must be an integer between 1 and ${PUBLIC_CAMERAS_PAGE_MAX_LIMIT} and offset a non-negative integer.` }, { status: 400 });
    }
    // count=false (D1 rows-read optimization, 2026-08-12): same opt-out as
    // the bbox page — the client walk paginates on nextOffset, so the
    // full-set COUNT scan is skipped and `total` answers null.
    // count=stored (opt-in, home counter): the unfiltered total comes from the
    // value saved once a day (db/cameras.ts refreshPublicCameraTotal).
    const countMode: boolean | "stored" = params.get("count") === "false" ? false : params.get("count") === "stored" ? "stored" : true;
    // Facets are OPT-IN (QA#5 F2, t_ab0d4c75): the client never consumed
    // them (it derives kind options client-side via cameraKindsOf), yet they
    // cost 2 full-set aggregate queries on EVERY list read (GROUP BY kind +
    // SUM over freshness windows) — even for ?limit=1 (the home hero count).
    // The filter UI that needs them requests them explicitly with
    // `?facets=1`; the default JSON payload stays lean. Nothing else in the
    // response shape changes (records/total/nextOffset are unchanged).
    let facets: PublicCameraFacets | { kinds: { kind: string; count: number }[] } | undefined;
    if (params.get("facets") === "kinds") {
      facets = { kinds: await getPublicCameraKinds() };
    } else if (params.get("facets") === "1") {
      facets = await getPublicCameraFacets();
    }
    const page = await listPublicCamerasPage(filters, { limit, offset, count: countMode });
    // JSON list + optional facets (FRONTEND_PLAN § 3.2.2). The dataset
    // changes through moderation decisions, never live feeds: a bounded
    // 15-minute edge/browser cache with stale-while-revalidate keeps the
    // directory responsive while still converging after any moderation
    // action (the moderation write path purges the cameras-list tag).
    // search/nearby stay no-store (user input / duplicate warnings).
    return Response.json(
      facets ? { records: page.records, total: page.total, nextOffset: page.nextOffset, facets } : { records: page.records, total: page.total, nextOffset: page.nextOffset },
      { headers: { "Cache-Control": "public, s-maxage=900, stale-while-revalidate=1800", "Cache-Tag": CACHE_TAGS.list } },
    );
  } catch (error) {
    console.error("GET /api/cameras failed:", errorSummary(error), error);
    return Response.json({ error: "Database unavailable" }, { status: 503 });
  }
  });
}

export async function POST(request: Request) {
  if (submissionsDisabled(env)) {
    console.warn("POST /api/cameras rejected: submissions disabled via POST_SUBMISSIONS_DISABLED");
    return Response.json({ error: "Submissions are temporarily disabled." }, { status: 503 });
  }

  const limitOptions = submissionLimits(env);
  const limited = await rateLimitResponse(request, {
    bucket: "submit",
    route: "/api/cameras",
    env,
    limits: limitOptions,
    log: "POST /api/cameras rate limited",
    error: "Too many submissions. Please try again shortly.",
  });
  if (limited) return limited;

  try {
    // Write gate (multi-method auth Fase E1 + EPIC api-keys T13): every
    // report requires a VERIFIED contributor, authenticated EITHER by a
    // verified session cookie OR by a private write API key carrying the
    // `submit` scope (`Authorization: Bearer osdb_*`, D4). Anonymous (401),
    // unverified (403) and scope-mismatch (403) share ONE single response
    // body (anti-enumeration); a session created before email verification
    // is read-only and cannot write. Attribution is no longer optional:
    // every stored report carries the verified contributor.
    const gate = await requireWriteAuth(request, "submit");
    if (!gate.ok) return gate.response;

    // CSRF/same-origin ONLY on the session branch (plan §1.4, T13): a
    // machine client holding a secret bearer credential carries no ambient
    // authority from a browser origin, so the double-submit echo would be
    // dead weight on the key path. Session requests keep the same-origin +
    // X-CSRF-Token echo exactly as before.
    if (gate.authMethod === "session" && (!sameOrigin(request) || !csrfVerified(request, gate.session.csrfToken))) {
      return Response.json(
        { error: CSRF_REJECTED_ERROR },
        { status: 403 },
      );
    }

    // Additive per-key rate limit (D8/T12, plan §1.6): a key-authenticated
    // request is fail-closed double-counted — it must pass BOTH the per-IP
    // bucket above AND its own `key:<apiKeyId>` bucket; a block on either
    // answers 429 (same body as the per-IP block, Retry-After included).
    // Session callers have no per-key bucket (the pre-gate per-IP check is
    // the whole story), so this check is a no-op for them. The recorded
    // block uses the EFFECTIVE key (key:<id>), never the raw IP, for a
    // key-authenticated caller.
    const keyLimited = await rateLimitResponse(request, {
      bucket: "submit",
      route: "/api/cameras",
      env,
      limits: limitOptions,
      apiKey: { gate },
      log: "POST /api/cameras rate limited (per-key bucket)",
      error: "Too many submissions. Please try again shortly.",
    });
    if (keyLimited) return keyLimited;

    const payload: unknown = await readJsonBody(request, env);
    if (!isRecord(payload)) return Response.json({ error: "A title, type, valid position and (when provided) a valid observation date are required." }, { status: 400 });
    const title = cleanText(payload.title, 90);
    const kind = cleanText(payload.kind, 60);
    const address = cleanText(payload.address, 180);
    const notes = cleanText(payload.notes, 1000);
    const manufacturer = cleanText(payload.manufacturer, 80);
    const observedOn = cleanObservedOn(payload.observedOn);
    // Field-of-view direction (t_1b08fe12): integer bearing 0-359 or null.
    // Out-of-range / non-integer values answer 422 — distinct from the 400
    // generic shape errors so a client can render the field error inline.
    const direction = readDirection(payload.direction);
    if (direction === "invalid") {
      return Response.json({ error: 'Field "direction" must be an integer between 0 and 359, or null.' }, { status: 422 });
    }
    const latitude = Number(payload.latitude);
    const longitude = Number(payload.longitude);
    if (!title || !kind || !Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 || (payload.observedOn !== undefined && payload.observedOn !== null && !observedOn)) return Response.json({ error: "A title, type, valid position and (when provided) a valid observation date are required." }, { status: 400 });
    // Horizon 1 duplicate gate (ADR 0019): detect likely duplicates BEFORE the
    // record is stored. The check runs on reviewed public records only (the
    // same public boundary as every read route — it can never reveal pending
    // reports). A failure of the check itself must never block a legitimate
    // report: the catch below fails OPEN exactly like the previous
    // post-insert warning did, so a broken duplicate check degrades to the
    // old non-blocking behaviour instead of silencing submissions.
    let possibleDuplicates: Awaited<ReturnType<typeof findNearbyPublicCameras>> = [];
    try {
      possibleDuplicates = await findNearbyPublicCameras(latitude, longitude, 75, { title, address, kind });
    } catch (error) {
      console.error("POST /api/cameras duplicate check failed:", errorSummary(error), error);
    }
    // A high-strength candidate (essentially the same spot, or <= 75 m with
    // matching text) forces an explicit acknowledgement. Without it the
    // report is rejected with 409 and NOT stored — no record row — so a contributor who skips the UI confirmation can never
    // silently file a near-duplicate. The flag is strictly boolean true:
    // anything else ("true", 1) fails closed. This is a confirmation gate,
    // not a hard block: a human can always proceed after acknowledging.
    if (requiresDuplicateConfirmation(possibleDuplicates) && payload.duplicateConfirmed !== true) {
      return Response.json(
        {
          error: "A very similar public record already exists nearby. Confirm that this is a distinct camera before submitting (duplicateConfirmed: true), or use the correction form for the existing record.",
          possibleDuplicates,
        },
        { status: 409 },
      );
    }
    // ADR 0021 §1 (FASE 3 UI): immediate publication — the verified
    // contributor's report is inserted directly as `active` and becomes
    // public right away (list, map, GeoJSON, record page), with the opening
    // `published` lifecycle event. The legacy pending insert survives only
    // for legal-emergency flows (createPendingCamera, moderation queue).
    const record = await createCamera({ title, kind, address, notes, manufacturer: manufacturer || null, observedOn: observedOn || null, latitude, longitude, direction: normalizeDomeDirection(kind, direction), contributorId: gate.contributor.id });
    return Response.json({ record, possibleDuplicates }, { status: 201 });
  } catch (error) {
    if (error instanceof BodyReadError) {
      console.warn("POST /api/cameras payload rejected: body too large or not valid JSON");
      return Response.json({ error: error.message }, { status: error.status });
    }
    console.error("POST /api/cameras failed:", errorSummary(error), error);
    return Response.json({ error: "Unable to save report" }, { status: 500 });
  }
}
