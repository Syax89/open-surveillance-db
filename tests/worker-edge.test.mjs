// Dedicated unit tests for the Cloudflare edge worker entry point
// (worker/index.ts, kanban t_ee01cf79).
//
// The worker is the fail-closed moderation gate and the image-optimization
// router for the whole deployment; until now it was only exercised
// indirectly through the Miniflare E2E suites (pages-render /
// navigation-pages). These tests import the real worker module in isolation
// with the two vinext server entries (app-router-entry, image-optimization)
// replaced by deterministic mocks, so routing, the Basic/Bearer gate and
// header handling are pinned without a build or a network call.
//
// Compilation mirrors tests/helpers/api-harness.mjs: the route is
// transpiled with the repo's own TypeScript and bare imports are rewritten
// to file:// URLs of mock modules in a fresh temp tree.
//
// No personal data: all credentials are throwaway test strings.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_SOURCE = path.join(root, "worker", "index.ts");

// Mock of vinext/server/app-router-entry: records every fetch the worker
// forwards, so tests can assert routing decisions without the Next runtime.
const appRouterMock = `
export const __calls = [];
export default {
  async fetch(request, env, ctx) {
    __calls.push({ url: String(request.url), method: request.method, envKeys: Object.keys(env ?? {}), headers: Object.fromEntries(request.headers.entries()) });
    const url = new URL(request.url);
    if (url.pathname.startsWith("/definitely-unknown")) {
      return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } });
    }
    if (url.pathname === "/") {
      // The homepage (and every page in production) is an HTML document:
      // the RFC 8288 Link-header tests need a realistic content-type.
      return new Response("<html><head><title>osdb</title></head><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }
    // Cache-policy tests ask the "route" to answer with a given policy.
    const cacheControl = request.headers.get("x-test-cache-control");
    const headers = { "content-type": "text/plain" };
    if (cacheControl) {
      headers["cache-control"] = cacheControl;
      headers.etag = '"v1"';
    }
    return new Response("handler-ok", { status: 200, headers });
  },
};
`;

// Mock of vinext/server/image-optimization: records the invocation and
// returns a canned image so the worker's /_vinext/image branch is testable.
const imageOptimizationMock = `
export const DEFAULT_DEVICE_SIZES = [640, 750];
export const DEFAULT_IMAGE_SIZES = [1080, 1200, 1920];
export const __calls = [];
export async function handleImageOptimization(request, options, allowedWidths) {
  __calls.push({
    url: String(request.url),
    hasFetchAsset: typeof options.fetchAsset === "function",
    hasTransformImage: typeof options.transformImage === "function",
    allowedWidths: [...allowedWidths],
  });
  return new Response("optimized", { status: 200, headers: { "content-type": "image/webp" } });
}
`;

let treePromise = null;

async function buildWorkerTree() {
  const tree = await mkdtemp(path.join(os.tmpdir(), "osdb-worker-"));
  // worker/index.ts is the entry; its sibling modules (worker/gate.ts,
  // worker/security-headers.ts, ...) are compiled into tree/worker/*.mjs and
  // the entry's `./x` imports are rewritten to them (see rewriteWorker).
  const transpileWorker = async (sourcePath) =>
    ts.transpileModule(await readFile(sourcePath, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
      },
      fileName: sourcePath,
    }).outputText;
  const workerModuleDir = path.join(tree, "worker");
  await mkdir(workerModuleDir, { recursive: true });

  const mocksDir = path.join(tree, "mocks");
  await mkdir(mocksDir, { recursive: true });
  await writeFile(path.join(mocksDir, "app-router-entry.mjs"), appRouterMock);
  await writeFile(path.join(mocksDir, "image-optimization.mjs"), imageOptimizationMock);

  // The worker imports ../db/retention (scheduled retention sweep) and
  // ../db/oidc (OIDC expiry sweep). These gate tests exercise routing/authz
  // and the cron dispatch, not the sweep SQL, so minimal mocks keep the tree
  // self-contained (the real sweeps have their own suites:
  // tests/retention.test.mjs + tests/retention-contract.test.mjs and
  // tests/oidc-d1.test.mjs). Each mock records its invocations so tests can
  // assert the cron wires both sweeps.
  const dbDir = path.join(tree, "db");
  await mkdir(dbDir, { recursive: true });
  await writeFile(
    path.join(dbDir, "retention.mjs"),
    "export const __calls = [];\n" +
      "export const DEFAULT_RETENTION_POLICY = { pendingDays: 90, rejectedDays: 30, correctionDays: 730 };\n" +
      "export async function runRetentionSweep(...args) { __calls.push(args); return {}; }\n",
  );
  await writeFile(
    path.join(dbDir, "oidc.mjs"),
    "export const __calls = [];\n" +
      "export const __state = { throw: false };\n" +
      "export async function sweepOidcExpired(...args) {\n" +
      "  __calls.push(args);\n" +
      "  if (__state.throw) throw new Error(\"boom\");\n" +
      "  return { states: 0, mergeRequests: 0 };\n" +
      "}\n",
  );

  // The scheduled() handler also runs the daily public_stats refresh from
  // ../db/cameras. The real refresh SQL is covered by tests/public-stats.test.mjs;
  // here a mock records the cron call and can simulate a failed refresh.
  await writeFile(
    path.join(dbDir, "cameras.mjs"),
    "export const __calls = [];\n" +
      "export const __state = { throw: false };\n" +
      "export async function refreshPublicCameraTotal(...args) {\n" +
      "  __calls.push(args);\n" +
      "  if (__state.throw) throw new Error(\"refresh boom\");\n" +
      "  return 0;\n" +
      "}\n",
  );

  // Session-based moderator login (ADR 0003 2026-10 amendment): the gate
  // imports ../db/auth (findSessionByToken) and ../db/users
  // (getUserByContributorId/roleAtLeast) to check a live osdb_session cookie
  // before falling through to Basic/bearer. Hand-written mocks (not the real
  // SQL — that is exercised separately by the e2e harness, which already
  // compiles the real db/auth.ts and db/users.ts) with configurable state so
  // tests can simulate "no session" (default), "session but wrong role", and
  // "valid moderator session" without touching D1.
  //
  // The users mock is keyed by the users row's `contributor_id` (the explicit
  // ADR 0003 bridge), NOT by email: a contributor session must only ever
  // resolve a role through `users.contributor_id`, never through email
  // equality, so a mock keyed by email could not express that.
  await writeFile(
    path.join(dbDir, "auth.mjs"),
    "export const __state = { session: null, shouldThrow: false };\n" +
      "export async function findSessionByToken(_token, _now) {\n" +
      "  if (__state.shouldThrow) throw new Error(\"simulated D1 outage\");\n" +
      "  return __state.session;\n" +
      "}\n",
  );
  await writeFile(
    path.join(dbDir, "users.mjs"),
    "export const __state = { usersByContributorId: {} };\n" +
      "const roleRank = { contributor: 1, moderator: 2, admin: 3 };\n" +
      "export function roleAtLeast(role, minimum) { return roleRank[role] >= roleRank[minimum]; }\n" +
      "export async function getUserByContributorId(contributorId) {\n" +
      "  return __state.usersByContributorId[contributorId] ?? null;\n" +
      "}\n",
  );
  const csrfLibDir = path.join(tree, "app", "lib");
  await mkdir(csrfLibDir, { recursive: true });
  await writeFile(path.join(csrfLibDir, "csrf.mjs"), 'export const SESSION_COOKIE = "osdb_session";\n');

  // The worker imports the (pure, side-effect-free) gate-denial page copy
  // from app/lib/i18n/{common,errors,types}: compile the real files so the
  // HTML-shell test exercises the actual copy, not a hand-maintained mock.
  // Their only cross-import is `import type { Translation } from "./types"`,
  // which transpileModule erases — no further rewriting needed.
  const i18nDir = path.join(tree, "app", "lib", "i18n");
  await mkdir(i18nDir, { recursive: true });
  // common/errors import their per-locale translations from
  // ./locales/<code>/<name> (2026-11): compile those too and add the .mjs.
  const localeNames = ["fr", "de", "es", "pt"].flatMap((code) => [`locales/${code}/common`, `locales/${code}/errors`]);
  for (const name of ["common", "errors", "types", ...localeNames]) {
    const compiled = ts.transpileModule(
      await readFile(path.join(root, "app", "lib", "i18n", `${name}.ts`), "utf8"),
      { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler } },
    ).outputText.replace(/from\s*["'](\.\/locales\/[\w/-]+)["']/g, 'from "$1.mjs"');
    await mkdir(path.dirname(path.join(i18nDir, `${name}.mjs`)), { recursive: true });
    await writeFile(path.join(i18nDir, `${name}.mjs`), compiled);
  }

  const rewriteWorker = (compiled) => compiled
    // Sibling worker modules (worker/gate.ts → tree/worker/gate.mjs, ...).
    .replace(
      /from\s*["']\.\/([\w-]+)["']/g,
      (_match, name) => `from "${pathToFileURL(path.join(workerModuleDir, `${name}.mjs`)).href}"`,
    )
    .replace(
      /from\s*["']\.\.\/db\/retention["']/g,
      `from "${pathToFileURL(path.join(dbDir, "retention.mjs")).href}"`,
    )
    .replace(
      /from\s*["']\.\.\/db\/oidc["']/g,
      `from "${pathToFileURL(path.join(dbDir, "oidc.mjs")).href}"`,
    )
    .replace(
      /from\s*["']\.\.\/db\/cameras["']/g,
      `from "${pathToFileURL(path.join(dbDir, "cameras.mjs")).href}"`,
    )
    .replace(
      /from\s*["']\.\.\/db\/auth["']/g,
      `from "${pathToFileURL(path.join(dbDir, "auth.mjs")).href}"`,
    )
    .replace(
      /from\s*["']\.\.\/db\/users["']/g,
      `from "${pathToFileURL(path.join(dbDir, "users.mjs")).href}"`,
    )
    .replace(
      /from\s*["']\.\.\/app\/lib\/csrf["']/g,
      `from "${pathToFileURL(path.join(csrfLibDir, "csrf.mjs")).href}"`,
    )
    .replace(
      /from\s*["']\.\.\/app\/lib\/i18n\/common["']/g,
      `from "${pathToFileURL(path.join(i18nDir, "common.mjs")).href}"`,
    )
    .replace(
      /from\s*["']\.\.\/app\/lib\/i18n\/errors["']/g,
      `from "${pathToFileURL(path.join(i18nDir, "errors.mjs")).href}"`,
    )
    .replace(
      /from\s*["']\.\.\/app\/lib\/i18n\/types["']/g,
      `from "${pathToFileURL(path.join(i18nDir, "types.mjs")).href}"`,
    )
    .replace(
      /from\s*["']vinext\/server\/image-optimization["']/g,
      `from "${pathToFileURL(path.join(mocksDir, "image-optimization.mjs")).href}"`,
    )
    .replace(
      /from\s*["']vinext\/server\/app-router-entry["']/g,
      `from "${pathToFileURL(path.join(mocksDir, "app-router-entry.mjs")).href}"`,
    )
    .replace(/from\s*["']vinext\/server\/request-pipeline["']/g, `from "${import.meta.resolve("vinext/server/request-pipeline")}"`);

  const workerSourceDir = path.dirname(WORKER_SOURCE);
  const workerFiles = (await readdir(workerSourceDir)).filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts"));
  for (const name of workerFiles) {
    const rewritten = rewriteWorker(await transpileWorker(path.join(workerSourceDir, name)));

    // The worker must not contain any leftover bare vinext/cloudflare import
    // nor an unrewritten relative one.
    const unresolved = [...rewritten.matchAll(/from\s*["'](?:vinext\/|cloudflare:|\.)[^"']+["']/g)];
    if (unresolved.length > 0) {
      throw new Error(`worker/${name} still has unresolvable imports: ${unresolved.map((m) => m[0]).join(", ")}`);
    }

    const output = name === "index.ts" ? path.join(tree, "worker.mjs") : path.join(workerModuleDir, name.replace(/\.ts$/, ".mjs"));
    await writeFile(output, rewritten);
  }
  return tree;
}

function getTree() {
  if (!treePromise) treePromise = buildWorkerTree();
  return treePromise;
}

/** Load the worker module plus its mock call captures. */
async function loadWorker() {
  const tree = await getTree();
  const workerModule = await import(pathToFileURL(path.join(tree, "worker.mjs")).href);
  const image = await import(pathToFileURL(path.join(tree, "mocks", "image-optimization.mjs")).href);
  const app = await import(pathToFileURL(path.join(tree, "mocks", "app-router-entry.mjs")).href);
  const retention = await import(pathToFileURL(path.join(tree, "db", "retention.mjs")).href);
  const oidc = await import(pathToFileURL(path.join(tree, "db", "oidc.mjs")).href);
  const cameras = await import(pathToFileURL(path.join(tree, "db", "cameras.mjs")).href);
  const auth = await import(pathToFileURL(path.join(tree, "db", "auth.mjs")).href);
  const users = await import(pathToFileURL(path.join(tree, "db", "users.mjs")).href);
  return { worker: workerModule.default, image, app, retention, oidc, cameras, auth, users };
}

/** Minimal Env shaped by the worker's Env interface. */
function testEnv(overrides = {}) {
  return {
    ASSETS: {},
    DB: {},
    IMAGES: {},
    ...overrides,
  };
}

/** Capture-buffer mock of the Analytics Engine binding (dataset osdb_requests). */
function analyticsMock() {
  const calls = [];
  return {
    calls,
    binding: {
      writeDataPoint(event) {
        calls.push(event);
      },
    },
  };
}

const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
const bearer = (token) => `Bearer ${token}`;

function request(pathAndQuery, { method = "GET", headers = {}, body } = {}) {
  return new Request(`https://osdb.test${pathAndQuery}`, { method, headers, body });
}

beforeEach(async () => {
  const { image, app, retention, oidc, cameras, auth, users } = await loadWorker();
  image.__calls.length = 0;
  app.__calls.length = 0;
  retention.__calls.length = 0;
  oidc.__calls.length = 0;
  cameras.__calls.length = 0;
  cameras.__state.throw = false;
  oidc.__state.throw = false;
  auth.__state.session = null;
  auth.__state.shouldThrow = false;
  users.__state.usersByContributorId = {};
});

// ---------------------------------------------------------------------------
// Routing base
// ---------------------------------------------------------------------------

test("routes non-gated, non-image requests straight to the app handler", async () => {
  const { worker, app } = await loadWorker();
  const req = request("/api/cameras?format=geojson");
  const response = await worker.fetch(req, testEnv(), { waitUntil() {}, passThroughOnException() {} });

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "handler-ok");
  assert.equal(response.headers.get("content-type"), "text/plain");
  assert.equal(app.__calls.length, 1);
  assert.equal(app.__calls[0].url, "https://osdb.test/api/cameras?format=geojson");
  assert.equal(app.__calls[0].method, "GET");
});

test("forwards unknown-route 404 responses from the handler unchanged", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(request("/definitely-unknown/xyz"), testEnv(), ctx());

  assert.equal(response.status, 404);
  assert.equal(await response.text(), "Not Found");
  assert.equal(app.__calls.length, 1);
});

test("canonical host redirects HTTP and www requests before the app handler", async () => {
  const { worker, app } = await loadWorker();
  const cases = [
    ["http://opensurveillancedb.org/directory?page=2", "https://opensurveillancedb.org/directory?page=2"],
    ["https://www.opensurveillancedb.org/faq", "https://opensurveillancedb.org/faq"],
  ];
  for (const [from, to] of cases) {
    const response = await worker.fetch(new Request(from), testEnv(), ctx());
    assert.equal(response.status, 308);
    assert.equal(response.headers.get("location"), to);
  }
  assert.equal(app.__calls.length, 0, "redirected aliases must not reach the app handler");
});

test("analytics: one datapoint per API request with class, normalized endpoint, method and exact status", async () => {
  const { worker } = await loadWorker();
  const analytics = analyticsMock();
  const response = await worker.fetch(
    request("/api/cameras?format=geojson"),
    testEnv({ ANALYTICS: analytics.binding }),
    ctx(),
  );

  assert.equal(response.status, 200);
  assert.equal(analytics.calls.length, 1);
  assert.deepEqual(analytics.calls[0].blobs, ["api", "2xx", "/api/cameras", "GET", "200"]);
  assert.deepEqual(analytics.calls[0].doubles, [1]);
});

test("analytics: valid tile coordinates collapse to one low-cardinality endpoint", async () => {
  const { worker } = await loadWorker();
  const analytics = analyticsMock();
  const response = await worker.fetch(
    request("/api/tiles/8/129/84.png"),
    testEnv({ ANALYTICS: analytics.binding }),
    ctx(),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(analytics.calls[0].blobs, ["api", "2xx", "/api/tiles/[z]/[x]/[y]", "GET", "200"]);
});

test("analytics: dynamic API segments are recorded as route patterns, unknown paths as other (security audit 2026-11)", async () => {
  const { worker } = await loadWorker();
  const analytics = analyticsMock();
  const env = testEnv({ ANALYTICS: analytics.binding });
  const cases = [
    ["/api/cameras/12345", "/api/cameras/[id]"],
    ["/api/cameras/12345/edit", "/api/cameras/[id]/edit"],
    ["/api/cameras/9/events?limit=5", "/api/cameras/[id]/events"],
    ["/api/cameras/nearby?lat=1&lng=2", "/api/cameras/nearby"],
    ["/api/appeals/77", "/api/appeals/[id]"],
    ["/api/auth/keys/key_abc123", "/api/auth/keys/[id]"],
    ["/api/auth/oidc/github/start", "/api/auth/oidc/[provider]/start"],
    ["/api/auth/oidc/merge", "/api/auth/oidc/merge"],
    ["/api/auth/passkey/credentials", "/api/auth/passkey/credentials"],
    ["/api/auth/passkey/credentials/cred-id-xyz", "other"],
    ["/api/cameras/nearby/edit", "other"],
    ["/api/wp-login.php", "other"],
    ["/api/users/alice@example.test", "other"],
    ["/api/cameras/", "/api/cameras"],
  ];
  for (const [requestPath] of cases) {
    await worker.fetch(request(requestPath), env, ctx());
  }
  assert.deepEqual(
    analytics.calls.map((point) => point.blobs[2]),
    cases.map(([, expected]) => expected),
  );
});

test("API cache policy: /api/auth/* and sessioned API responses are forced to no-store (security audit 2026-11)", async () => {
  const { worker } = await loadWorker();
  const send = (requestPath, { cacheControl, cookie } = {}) => {
    const headers = {};
    if (cacheControl) headers["x-test-cache-control"] = cacheControl;
    if (cookie) headers.cookie = cookie;
    return worker.fetch(request(requestPath, { headers }), testEnv(), ctx());
  };

  // /api/auth/* is always no-store, even when the route forgot (or chose a
  // public policy), and even for an anonymous caller.
  for (const requestPath of ["/api/auth/me", "/api/auth/oidc/providers", "/api/AUTH/me", "/api//auth/me"]) {
    const missing = await send(requestPath);
    assert.equal(missing.headers.get("cache-control"), "no-store", `${requestPath} without a route policy`);
    const publicPolicy = await send(requestPath, { cacheControl: "public, max-age=3600" });
    assert.equal(publicPolicy.headers.get("cache-control"), "no-store", `${requestPath} with a public route policy`);
    assert.equal(publicPolicy.headers.get("etag"), null, "no validator on a forced no-store response");
  }
  // A route that already chose no-store keeps its exact policy.
  const own = await send("/api/auth/me", { cacheControl: "private, no-store, max-age=0" });
  assert.equal(own.headers.get("cache-control"), "private, no-store, max-age=0");

  // Any API response to a request carrying the session cookie.
  const sessioned = await send("/api/cameras?limit=1", { cacheControl: "public, s-maxage=300", cookie: "theme=dark; osdb_session=abc" });
  assert.equal(sessioned.headers.get("cache-control"), "no-store");
  const sessionedTile = await send("/api/tiles/13/1/1.png", { cacheControl: "public, max-age=604800", cookie: "osdb_session=abc" });
  assert.equal(sessionedTile.headers.get("cache-control"), "no-store");

  // Anonymous public API responses keep their cache policy (public-cache
  // reads, tiles, geocode) — including a look-alike cookie name.
  for (const [requestPath, policy] of [
    ["/api/cameras?limit=1", "public, s-maxage=300"],
    ["/api/tiles/13/1/1.png", "public, max-age=604800"],
    ["/api/geocode?q=roma", "public, max-age=86400"],
  ]) {
    const anonymous = await send(requestPath, { cacheControl: policy, cookie: "not_osdb_session=1; theme=dark" });
    assert.equal(anonymous.headers.get("cache-control"), policy, `${requestPath} stays cacheable for anonymous callers`);
    assert.equal(anonymous.headers.get("etag"), '"v1"');
  }
  // Non-API pages are not touched by this policy.
  const page = await send("/directory", { cacheControl: "public, max-age=60" });
  assert.equal(page.headers.get("cache-control"), "public, max-age=60");
});

test("analytics: the route-pattern list covers every app/api route.ts", async () => {
  const tree = await getTree();
  const { API_ROUTE_PATTERNS, normalizeApiPath } = await import(pathToFileURL(path.join(tree, "worker", "analytics.mjs")).href);
  const apiDir = path.join(root, "app", "api");
  const found = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name === "route.ts") found.push(`/api/${path.relative(apiDir, dir).split(path.sep).join("/")}`);
    }
  };
  await walk(apiDir);
  assert.deepEqual([...API_ROUTE_PATTERNS].sort(), found.sort(), "worker/analytics.ts API_ROUTE_PATTERNS must mirror app/api");
  for (const pattern of found) {
    const sample = pattern.replace(/\[[^\]]+\]/g, "123");
    assert.equal(normalizeApiPath(sample), pattern, `${sample} must normalise to ${pattern}`);
  }
});

test("analytics: website traffic is logged as web without per-page breakdown", async () => {
  const { worker } = await loadWorker();
  const analytics = analyticsMock();
  const response = await worker.fetch(
    request("/directory?page=2"),
    testEnv({ ANALYTICS: analytics.binding }),
    ctx(),
  );

  assert.equal(response.status, 200);
  assert.equal(analytics.calls.length, 1);
  assert.deepEqual(analytics.calls[0].blobs.slice(0, 3), ["web", "2xx", "web"]);
});

test("analytics: 4xx (handler 404 and scanner 403) and 3xx (redirect) status classes are recorded", async () => {
  const { worker } = await loadWorker();
  const analytics = analyticsMock();
  const env = testEnv({ ANALYTICS: analytics.binding });

  await worker.fetch(request("/definitely-unknown/xyz"), env, ctx());
  await worker.fetch(request("/service_account.json"), env, ctx());
  await worker.fetch(new Request("http://www.opensurveillancedb.org/faq"), env, ctx());

  assert.deepEqual(
    analytics.calls.map((point) => point.blobs[1]),
    ["4xx", "4xx", "3xx"],
  );
  assert.deepEqual(
    analytics.calls.map((point) => point.blobs[4]),
    ["404", "403", "308"],
    "exact status distinguishes route blocks from ordinary client errors",
  );
});

test("analytics: absent binding is a no-op and never breaks the request path", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(request("/api/cameras?limit=1"), testEnv(), ctx());

  assert.equal(response.status, 200);
  assert.equal(app.__calls.length, 1);
});

test("canonical HTTPS reaches the app while pre-production responses stay noindex", async () => {
  const { worker, app } = await loadWorker();
  const production = await worker.fetch(new Request("https://opensurveillancedb.org/faq"), testEnv(), ctx());
  assert.equal(production.status, 200);
  assert.equal(production.headers.get("x-robots-tag"), null);

  const staging = await worker.fetch(new Request("https://osdb.syaxhome89.com/faq"), testEnv(), ctx());
  assert.equal(staging.status, 200);
  assert.equal(staging.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(app.__calls.length, 2);
});

// workers.dev host (2026-11-26): kept enabled for ops monitoring
// (vars.PROD_URL), but it must never be indexed as a duplicate of the site.
const WORKERS_DEV = "https://open-surveillance-db.simone-rondina.workers.dev";

test("workers.dev: pages and the API still answer 200 for monitoring, always noindex", async () => {
  const { worker, app } = await loadWorker();
  for (const requestPath of ["/", "/api/cameras?limit=1", "/faq"]) {
    const response = await worker.fetch(new Request(`${WORKERS_DEV}${requestPath}`), testEnv(), ctx());
    assert.equal(response.status, 200, `${requestPath} must stay reachable for the health check`);
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow", `${requestPath} must be noindex on workers.dev`);
  }
  assert.equal(app.__calls.length, 3, "workers.dev is served by the app, not redirected");
});

test("workers.dev: robots.txt disallows everything at the edge; the canonical robots.txt is the app's", async () => {
  const { worker, app } = await loadWorker();
  const devRobots = await worker.fetch(new Request(`${WORKERS_DEV}/robots.txt`), testEnv(), ctx());
  assert.equal(devRobots.status, 200);
  assert.equal(await devRobots.text(), "User-agent: *\nDisallow: /\n");
  assert.match(devRobots.headers.get("content-type") ?? "", /^text\/plain/);
  assert.equal(devRobots.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(app.__calls.length, 0, "the workers.dev robots.txt never reaches the app router");

  const canonical = await worker.fetch(new Request("https://opensurveillancedb.org/robots.txt"), testEnv(), ctx());
  assert.equal(canonical.status, 200);
  assert.equal(canonical.headers.get("x-robots-tag"), null);
  assert.equal(app.__calls.length, 1, "the canonical robots.txt is served by app/robots.ts");
});

// ---------------------------------------------------------------------------
// Anti-scanner path catch-all (2026-08-12, CEO decision)
// ---------------------------------------------------------------------------

test("anti-scanner: blocks sensitive-config probes with 403 before the app handler", async () => {
  const { worker, app } = await loadWorker();
  const ctxObj = ctx();
  const probes = [
    "/.env",
    "/web/.env",
    "/.env.production",
    "/service_account.json",
    "/appsettings.json",
    "/firebase.json",
    "/aws-config.js",
    "/configuration.php.bak",
    "/frontend_latest/91025.f69e356a1915f487.js",
    "/telescope/requests",
    "/server-info",
    "/.hermes/config.yaml",
    "/node_modules/vinext/dist/server/app-browser-state.js",
    "/node_modules/.vite/deps/headers-DoKR6aCl.js",
    "/classwithtostring.php",
    "/8.php",
    "/33.php",
    "/gm.php",
    "/ms-edit.php",
    "/phpmyadmin/",
    "/adminer.php",
    "/wp-admin/install.php",
    "/backup.sql",
    "/data.log",
    "/application.properties",
    "/sa.json",
    "/.git/config",
    "/.svn/entries",
    // 2026-11-26: real probes from a week of Workers logs.
    "/.ssh/id_rsa",
    "/.aws/credentials",
    "/@fs/root/.aws/credentials",
    "/.azure/accessTokens.json",
    "/.kube/config",
    "/.docker/config.json",
    "/.claude/settings.json",
    "/.cursor/mcp.json",
    "/.config/gcloud/credentials.db",
    "/.DS_Store",
    "/.npmrc",
    "/redis.conf",
    "/docker-compose.yml",
    "/config/secrets.yaml",
    "/terraform.tfvars",
    "/.terraform/terraform.tfstate",
    "/supabase/config.toml",
    "/credentials.ini",
    "/private.key",
    "/client.ovpn",
    "/www.zip",
    "/backup.tar.gz",
    "/Gemfile.lock",
    "/manage.py",
    "/config/initializers/secret_token.rb",
    "/Dockerfile",
    "/Makefile",
    "/Jenkinsfile",
    "/package.json",
    "/google-key.json",
    "/appsettings.Development.json",
    "/sendgrid.env",
    "/env",
    "/env.js",
    "/next.config.js",
    "/crossdomain.xml",
    "/actuator/beans",
    "/_ignition/health-check",
    "/v2/_catalog",
  ];
  for (const path of probes) {
    const response = await worker.fetch(request(path), testEnv(), ctxObj);
    assert.equal(response.status, 403, `${path} must be blocked with 403`);
    assert.equal(response.headers.get("cache-control"), "no-store", `${path} must be no-store`);
    assert.equal(app.__calls.length, 0, `${path} must not reach the app handler`);
  }
});

test("anti-scanner: legitimate site paths are never blocked", async () => {
  const { worker, app } = await loadWorker();
  const ctxObj = ctx();
  const legit = [
    "/",
    "/mappa",
    "/segnala",
    "/correggi",
    "/openapi.json",
    "/api/cameras?limit=1",
    "/api/cameras/1",
    "/api/tiles/15/17520/12176.png",
    "/api/tiles/3/5/2.png",
    "/api/auth/me",
    "/api/geocode?q=padova",
    "/api/corrections",
    "/_next/static/css/BaF74ZOW.css",
    "/records/6745",
    // 2026-11-26 widening: the dot-segment rule must spare /.well-known/
    // and vinext's home RSC payload (/.rsc); generic words stay allowed
    // (/api/auth/passkey/credentials is a real route); .md/.txt are served.
    "/.rsc",
    "/mappa.rsc",
    "/api/auth/passkey/credentials",
    "/api/auth/keys",
    "/robots.txt",
    "/sitemap.xml",
    "/favicon.ico",
    "/apple-touch-icon.png",
  ];
  for (const path of legit) {
    const response = await worker.fetch(request(path), testEnv(), ctxObj);
    assert.notEqual(response.status, 403, `${path} must not be blocked`);
  }
  assert.equal(app.__calls.length, legit.length, "every legit path must reach the app handler");
  // Discovery documents the worker answers itself: the dot-segment rule
  // must spare /.well-known/, and .md is a served type.
  for (const path of ["/.well-known/api-catalog", "/.well-known/oauth-protected-resource", "/.well-known/agent-index.json", "/auth.md"]) {
    const response = await worker.fetch(request(path), testEnv(), ctxObj);
    assert.equal(response.status, 200, `${path} must be served, not blocked`);
  }
  // Moderation paths are gated (503 fail-closed without credentials), never
  // anti-scanner blocked — covered by the moderation gate tests below.
  for (const path of ["/moderation", "/api/moderation/corrections/1"]) {
    const response = await worker.fetch(request(path), testEnv(), ctxObj);
    assert.equal(response.status, 404, `${path} must hit the moderation gate, not the scanner 403`);
  }
});

// ---------------------------------------------------------------------------
// Multipart POSTs: refuse them on EVERY path before the app router
// (fix/page-post-400). No endpoint in this app is a multipart endpoint: the
// vendored vinext router reads a multipart body in its progressive-action
// pass BEFORE route matching — on any pathname, page or /api — and a
// malformed body makes that parse throw -> 500. There is no
// `request.formData()` under app/, no upload route, no multipart in the
// client, and the app has no server actions (`"use server"` -> 0), so a
// multipart POST is refused at the edge everywhere. The legitimate JSON write
// path under /api/* must stay open.
// ---------------------------------------------------------------------------

const MULTIPART = { "content-type": "multipart/form-data; boundary=XX" };

test("page-post-guard: malformed multipart POST to / answers 400 and never reaches the app router", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    request("/", { method: "POST", headers: MULTIPART, body: "garbage-not-a-valid-multipart" }),
    testEnv(),
    ctx(),
  );

  assert.equal(response.status, 400, "a malformed multipart page POST must be refused at the edge");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/, "the body is JSON");
  const body = JSON.parse(await response.text());
  // The 400 body message is part of the API contract: pin it exactly. The
  // gate is total, so the message must not narrow itself to "page requests".
  assert.equal(body.error, "Multipart form data is not accepted.", "the 400 body message is pinned");
  assert.equal(app.__calls.length, 0, "the app router must never see the malformed multipart body");
});

test("page-post-guard: a normal URL-encoded page POST still passes through unchanged", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    request("/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }),
    testEnv(),
    ctx(),
  );

  assert.equal(response.status, 200, "non-multipart page POSTs are untouched by the gate");
  assert.equal(app.__calls.length, 1);
  assert.equal(app.__calls[0].url, "https://osdb.test/");
  assert.equal(app.__calls[0].method, "POST");
});

test("page-post-guard: multipart POST to /api/cameras is refused (400) and never reaches the app handler", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    request("/api/cameras", { method: "POST", headers: MULTIPART, body: "garbage" }),
    testEnv(),
    ctx(),
  );

  assert.equal(
    response.status,
    400,
    "multipart on an API path must also be refused: the router reads the body on every path",
  );
  assert.equal(app.__calls.length, 0, "the app handler must never see the malformed multipart body");
});

test("page-post-guard: a Next-Action header does not exempt a multipart POST (400)", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    request("/", { method: "POST", headers: { ...MULTIPART, "next-action": "x" }, body: "garbage" }),
    testEnv(),
    ctx(),
  );

  assert.equal(
    response.status,
    400,
    "the app has no server actions, so next-action must not bypass the gate",
  );
  assert.equal(app.__calls.length, 0, "the app router must never see the malformed multipart body");
});

test("server-action guard: POSTs carrying an action header answer 400 and never reach the app router", async () => {
  const { worker, app } = await loadWorker();
  const cases = [
    ["/", { "next-action": "7f3e2a1b9c0d" }],
    ["/", { "x-rsc-action": "abc#default" }],
    ["/mappa", { "Next-Action": "x", "content-type": "text/plain;charset=UTF-8" }],
    ["/api/cameras", { "next-action": "x", "content-type": "application/json" }],
  ];
  for (const [requestPath, headers] of cases) {
    const response = await worker.fetch(
      request(requestPath, { method: "POST", headers, body: "[]" }),
      testEnv(),
      ctx(),
    );
    assert.equal(response.status, 400, `${requestPath} ${JSON.stringify(headers)} must be refused`);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", "security headers still apply");
    assert.deepEqual(JSON.parse(await response.text()), { error: "Server actions are not supported." });
  }
  assert.equal(app.__calls.length, 0, "the vinext action loader must never be reached");
});

test("server-action guard: ordinary POSTs and non-POST requests with the header pass through", async () => {
  const { worker, app } = await loadWorker();
  const json = await worker.fetch(
    request("/api/cameras", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
    testEnv(),
    ctx(),
  );
  assert.equal(json.status, 200, "the JSON write path stays open");
  const get = await worker.fetch(request("/", { headers: { "next-action": "x" } }), testEnv(), ctx());
  assert.equal(get.status, 200, "only POST triggers vinext's action path, so only POST is refused");
  assert.equal(app.__calls.length, 2);
});

test("page-post-guard: the scanner gate still wins (multipart POST to /.env is 403, not 400)", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    request("/.env", { method: "POST", headers: MULTIPART, body: "garbage" }),
    testEnv(),
    ctx(),
  );

  assert.equal(response.status, 403, "the scanner catch-all runs before the multipart gate");
  assert.equal(app.__calls.length, 0);
});

test("page-post-guard: the gate matches any multipart boundary, not just the fixture's own", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    request("/", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=abc123XYZ" },
      body: "garbage",
    }),
    testEnv(),
    ctx(),
  );

  assert.equal(
    response.status,
    400,
    "the content-type test must be a prefix match, not an exact match on one boundary",
  );
  assert.equal(app.__calls.length, 0, "the app router must never see the malformed multipart body");
});

test("page-post-guard: multipart POST to a second page path (/correggi) is refused (400)", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    request("/correggi", { method: "POST", headers: MULTIPART, body: "garbage" }),
    testEnv(),
    ctx(),
  );

  assert.equal(
    response.status,
    400,
    "the gate must cover every page path, not just the homepage",
  );
  assert.equal(app.__calls.length, 0, "the app router must never see the malformed multipart body");
});

test("page-post-guard: a JSON POST to /api/cameras still reaches the app handler", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    request("/api/cameras", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "x" }),
    }),
    testEnv(),
    ctx(),
  );

  assert.equal(response.status, 200, "the legitimate JSON write path under /api/* must stay open");
  assert.equal(app.__calls.length, 1);
  assert.equal(app.__calls[0].url, "https://osdb.test/api/cameras");
  assert.equal(app.__calls[0].method, "POST");
});

test("rfc-9727: /.well-known/api-catalog is served as linkset+json before the app handler", async () => {
  const { worker, app } = await loadWorker();
  const ctxObj = ctx();
  const response = await worker.fetch(
    new Request("https://opensurveillancedb.org/.well-known/api-catalog"),
    testEnv(),
    ctxObj,
  );

  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") ?? "",
    /^application\/linkset\+json/,
    "content-type must be application/linkset+json",
  );
  assert.equal(app.__calls.length, 0, "the catalog must not reach the app handler");

  const catalog = JSON.parse(await response.text());
  assert.ok(Array.isArray(catalog.linkset), "linkset must be an array");
  assert.equal(catalog.linkset.length, 1);
  const entry = catalog.linkset[0];
  assert.equal(entry.anchor, "https://opensurveillancedb.org/api/");
  assert.equal(entry["service-desc"][0].href, "https://opensurveillancedb.org/openapi.json");
  assert.equal(entry["service-desc"][0].type, "application/openapi+json");
  assert.equal(entry["service-doc"][0].href, "https://opensurveillancedb.org/api-docs");
  assert.equal(entry.status[0].href, "https://opensurveillancedb.org/api/health");
});

test("rfc-9727: trailing-slash variant of the catalog path still answers", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    new Request("https://opensurveillancedb.org/.well-known/api-catalog/"),
    testEnv(),
    ctx(),
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/linkset\+json/);
  assert.equal(app.__calls.length, 0);
});

test("rfc-9727: catalog links are origin-derived so pre-production gets working URLs", async () => {
  const { worker } = await loadWorker();
  const response = await worker.fetch(
    new Request("https://osdb.syaxhome89.com/.well-known/api-catalog"),
    testEnv(),
    ctx(),
  );
  assert.equal(response.status, 200);
  const catalog = JSON.parse(await response.text());
  const entry = catalog.linkset[0];
  assert.ok(
    entry["service-desc"][0].href.startsWith("https://osdb.syaxhome89.com/"),
    "pre-production catalog must link to its own origin",
  );
});

test("health: /api/health answers ok without the app handler or D1", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(request("/api/health"), testEnv(), ctx());

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(JSON.parse(await response.text()), { status: "ok", service: "opensurveillancedb" });
  assert.equal(app.__calls.length, 0, "health must not reach the app handler");
});

test("auth.md: served as self-contained Markdown before the app handler", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    new Request("https://opensurveillancedb.org/auth.md"),
    testEnv(),
    ctx(),
  );

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/markdown/);
  assert.equal(app.__calls.length, 0, "auth.md must not reach the app handler");

  const body = await response.text();
  // The Auth.md spec: H1 heading that contains "auth.md".
  assert.match(body, /^# auth\.md[ —-]/m, "H1 must contain auth.md");
  // Protocol registration markers (the scanner detects these): agent
  // address, register-a-credential phrasing, real HTTP registration
  // endpoints in fenced http blocks, and a credential-use example.
  assert.match(body, /You are an agent\./, "agent address marker");
  assert.match(body, /register a credential/, "register-a-credential marker");
  assert.match(body, /POST \/api\/auth\/register HTTP\/1\.1/, "registration endpoint block");
  assert.match(body, /POST \/api\/auth\/keys HTTP\/1\.1/, "credential provisioning endpoint block");
  assert.match(body, /Authorization: Bearer <api key from Step 3>/, "credential use");
  assert.match(body, /## No OAuth authorization server/, "honest no-OAuth statement");
});

test("auth.md: trailing-slash variant still answers and carries no Link header", async () => {
  const { worker } = await loadWorker();
  const response = await worker.fetch(
    new Request("https://opensurveillancedb.org/auth.md/"),
    testEnv(),
    ctx(),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("link"), null, "Markdown documents must not carry HTML Link headers");
});

test("rfc-9728: oauth-protected-resource metadata is served with real OSDB facts", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    new Request("https://opensurveillancedb.org/.well-known/oauth-protected-resource"),
    testEnv(),
    ctx(),
  );

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  assert.equal(app.__calls.length, 0, "PRM must not reach the app handler");

  const prm = JSON.parse(await response.text());
  assert.equal(prm.resource, "https://opensurveillancedb.org", "resource must match the site origin");
  assert.ok(prm.resource_name, "resource_name");
  assert.deepEqual(prm.authorization_servers, ["https://opensurveillancedb.org"], "authorization_servers");
  assert.ok(Array.isArray(prm.scopes_supported) && prm.scopes_supported.length > 0, "scopes_supported must be non-empty");
  assert.ok(prm.scopes_supported.includes("submit") && prm.scopes_supported.includes("action"), "real scopes");
  assert.deepEqual(prm.bearer_methods_supported, ["header"], "bearer method header");
});

test("auth-md: oauth-authorization-server metadata carries an honest agent_auth block", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    new Request("https://opensurveillancedb.org/.well-known/oauth-authorization-server"),
    testEnv(),
    ctx(),
  );

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  assert.equal(app.__calls.length, 0, "AS metadata must not reach the app handler");

  const as = JSON.parse(await response.text());
  assert.equal(as.issuer, "https://opensurveillancedb.org", "issuer must match the PRM authorization server");
  assert.ok(as.agent_auth, "agent_auth block");
  assert.equal(as.agent_auth.skill, "https://opensurveillancedb.org/auth.md", "skill");
  assert.ok(as.agent_auth.register_uri, "register_uri");
  assert.ok(as.agent_auth.identity_types_supported.length > 0, "at least one identity type");
  assert.ok(as.agent_auth.credential_types_supported.length > 0, "credential types");
  assert.ok(as.agent_auth.identity_assertion.assertion_types_supported.includes("verified_email"), "verified-email flow");
  assert.equal(as.token_endpoint, undefined, "no fake OAuth token endpoint");
});

test("markdown-negotiation: homepage answers text/markdown when asked", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    new Request("https://opensurveillancedb.org/", {
      headers: { Accept: "text/markdown, text/plain, */*" },
    }),
    testEnv(),
    ctx(),
  );

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/markdown/);
  assert.match(response.headers.get("vary") ?? "", /accept/i, "Vary: Accept required for content negotiation");
  assert.equal(app.__calls.length, 0, "markdown must not reach the app handler");
  const body = await response.text();
  assert.match(body, /^# OpenSurveillanceDB/m, "H1");
  assert.match(body, /Public data about public surveillance\./, "real tagline");
});

test("markdown-negotiation: browsers still get HTML, APIs never negotiate", async () => {
  const { worker, app } = await loadWorker();
  // Browser Accept header: no text/markdown -> app HTML path.
  const html = await worker.fetch(
    new Request("https://opensurveillancedb.org/", {
      headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
    }),
    testEnv(),
    ctx(),
  );
  assert.notEqual((html.headers.get("content-type") ?? "").split(";")[0], "text/markdown");
  assert.ok(app.__calls.length > 0, "browser request must reach the app handler");
  // API route with Accept: text/markdown -> still JSON, never negotiated.
  app.__calls.length = 0;
  const api = await worker.fetch(
    new Request("https://opensurveillancedb.org/api/health", {
      headers: { Accept: "text/markdown" },
    }),
    testEnv(),
    ctx(),
  );
  assert.equal(api.status, 200);
  assert.match(api.headers.get("content-type") ?? "", /^application\/json/);
  assert.equal(app.__calls.length, 0, "health stays in the dispatch");
});

test("markdown-negotiation: other public pages and trailing slashes work", async () => {
  const { worker, app } = await loadWorker();
  for (const p of ["/api-docs", "/guide/", "/privacy?lang=it", "/faq", "/contatti", "/manifesto"]) {
    const response = await worker.fetch(
      new Request(`https://opensurveillancedb.org${p}`, { headers: { Accept: "text/markdown" } }),
      testEnv(),
      ctx(),
    );
    assert.equal(response.status, 200, `${p} -> 200`);
    assert.match(response.headers.get("content-type") ?? "", /^text\/markdown/, `${p} content-type`);
  }
  assert.equal(app.__calls.length, 0, "no app handler for negotiated pages");
  // Unknown path with Accept: text/markdown must NOT be negotiated -> app 404 path.
  const unknown = await worker.fetch(
    new Request("https://opensurveillancedb.org/definitely-not-a-page", { headers: { Accept: "text/markdown" } }),
    testEnv(),
    ctx(),
  );
  assert.notEqual((unknown.headers.get("content-type") ?? "").split(";")[0], "text/markdown");
});

test("dns-aid: agent index document lists only real services", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    new Request("https://opensurveillancedb.org/.well-known/agent-index.json"),
    testEnv(),
    ctx(),
  );

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  assert.equal(app.__calls.length, 0, "agent index must not reach the app handler");
  const index = await response.json();
  assert.equal(index.index, "https://opensurveillancedb.org/.well-known/agent-index.json");
  assert.equal(index.organization, "OpenSurveillanceDB");
  assert.ok(Array.isArray(index.agent_services) && index.agent_services.length >= 3, "at least the 3 real services");
  const urls = [
    index.agent_services[0].api_catalog,
    index.agent_services[0].openapi,
    index.agent_services[1].auth_md,
    index.agent_services[1].oauth_authorization_server,
    index.agent_services[1].oauth_protected_resource,
  ];
  for (const u of urls) {
    assert.match(u, /^https:\/\/opensurveillancedb\.org\//, `${u} absolute and on-origin`);
  }
  assert.ok(index.agent_services[2].pages.length >= 7, "markdown pages listed");
  // Honesty: the auth service states there is no OAuth token flow.
  assert.match(index.agent_services[1].description, /No OAuth token flow exists/);
});

test("rfc-8288: HTML documents carry discovery Link headers on the homepage", async () => {
  const { worker } = await loadWorker();
  const response = await worker.fetch(new Request("https://opensurveillancedb.org/"), testEnv(), ctx());

  assert.equal(response.status, 200);
  const link = response.headers.get("link");
  assert.ok(link, "homepage must carry a Link header");
  assert.match(link ?? "", /<\/\.well-known\/api-catalog>;\s*rel="api-catalog"/, "api-catalog relation");
  assert.match(link ?? "", /<\/openapi\.json>;\s*rel="service-desc"/, "service-desc relation");
  assert.match(link ?? "", /<\/api-docs>;\s*rel="service-doc"/, "service-doc relation");
});

test("rfc-8288: Link headers are NOT added to API/JSON, errors or redirects", async () => {
  const { worker } = await loadWorker();

  // API route (mock answers text/plain, not an HTML document).
  const api = await worker.fetch(request("/api/cameras?limit=1"), testEnv(), ctx());
  assert.equal(api.status, 200);
  assert.equal(api.headers.get("link"), null, "API responses must not carry Link headers");

  // Scanner 403.
  const blocked = await worker.fetch(request("/.env"), testEnv(), ctx());
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get("link"), null, "403 responses must not carry Link headers");

  // www redirect (3xx).
  const redirect = await worker.fetch(new Request("http://www.opensurveillancedb.org/"), testEnv(), ctx());
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("link"), null, "redirects must not carry Link headers");
});

test("rfc-8288: an app-set Link header survives (never overwritten)", async () => {
  const { worker, app } = await loadWorker();
  const handler = app.default;
  const originalFetch = handler.fetch;
  handler.fetch = async () =>
    new Response("<html>custom</html>", {
      status: 200,
      headers: { "content-type": "text/html", link: `</custom.json>; rel="describedby"` },
    });
  try {
    const response = await worker.fetch(request("/mappa"), testEnv(), ctx());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("link"), `</custom.json>; rel="describedby"`);
  } finally {
    handler.fetch = originalFetch;
  }
});

test("preserves security headers set by the app handler (pass-through, never stripped)", async () => {
  // The worker wraps every response with the global security headers
  // (t_6148aa6f, PR #83), but must never overwrite handler-set headers —
  // an app route may ship a stricter X-Content-Type-Options / CSP on its
  // own response, which must survive.
  const { worker, app } = await loadWorker();
  const handler = app.default;
  const originalFetch = handler.fetch;
  handler.fetch = async () =>
    new Response("img", {
      status: 200,
      headers: {
        "content-type": "image/jpeg",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      },
    });
  try {
    const response = await worker.fetch(request("/api/cameras/1"), testEnv(), ctx());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  } finally {
    handler.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// Moderation auth gate (Basic / Bearer), fail-closed
// ---------------------------------------------------------------------------

const MODERATION_ALIASES = [
  "/moderation", "/moderation/", "/moderation.rsc?view=pending&_rsc=test",
  "/moderation//.rsc", "/moderation.rsc/", "/moderation//", "/moderation%2ersc",
  "/%6doderation", "/%256doderation", "/%256doderation.rsc",
  "/api/moderation", "/api//moderation", "/api/%6doderation", "/%61pi/moderation",
  "/%2561pi/moderation", "/api/%256doderation", "/api/moderation.rsc",
  "/api///moderation//corrections/1.rsc",
];
const APPEALS_ALIASES = [
  "/api/appeals", "/api/appeals/", "/api//appeals", "/%61pi/%61ppeals",
  "/%2561pi/%2561ppeals", "/api/appeals.rsc", "/api/appeals.rsc/",
  "/api/appeals//.rsc?_rsc=test",
];

function denialEnv(overrides = {}) {
  const env = testEnv(overrides);
  for (const binding of ["DB", "ASSETS", "IMAGES", "AUTH_LIMITER", "WRITE_LIMITER", "READ_LIMITER", "TILES_LIMITER", "GEOCODE_LIMITER"]) {
    Object.defineProperty(env, binding, { get() { assert.fail(`denial touched ${binding}`); } });
  }
  return env;
}

async function assertGateDenial(response, status, route) {
  assert.equal(response.status, status, route);
  assert.equal(await response.text(), status === 503 ? '{"error":"Moderation is unavailable."}' : '{"error":"Not found."}', route);
  assert.equal(response.headers.get("cache-control"), "no-store", route);
  // Owner 2026-11: no Basic prompt ever advertises the moderation area.
  assert.equal(response.headers.get("www-authenticate"), null, route);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/, route);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff", route);
  assert.equal(response.headers.get("x-frame-options"), "DENY", route);
  assert.equal(response.headers.get("referrer-policy"), "strict-origin-when-cross-origin", route);
  assert.equal(response.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()", route);
  assert.match(response.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/, route);
}

test("normalized moderation and appeals aliases deny before router or binding getters", async () => {
  const { worker, app, image } = await loadWorker();
  const basicConfig = { MODERATION_USER: "fixture", MODERATION_PASSWORD: "fixture-pass" };
  const tokenConfig = { MODERATION_TOKEN: "fixture-token" };
  const configs = [
    [{}, undefined, 404], [{ MODERATION_USER: "fixture" }, undefined, 404],
    [basicConfig, undefined, 404], [basicConfig, basic("fixture", "wrong"), 404],
    [tokenConfig, undefined, 404], [tokenConfig, bearer("wrong"), 404],
    [{ ...basicConfig, MODERATION_OPERATORS: "not-json" }, basic("fixture", "fixture-pass"), 503],
    [{ ...tokenConfig, MODERATION_OPERATORS: '[{"user":"fixture"}]' }, bearer("fixture-token"), 503],
    [{ MODERATION_OPERATORS: JSON.stringify([{ user: "alice", password: "alice-pass", email: "alice@osdb.test" }]) }, basic("alice", "wrong"), 404],
  ];
  for (const [config, authorization, status] of configs) {
    const env = denialEnv(config);
    for (const route of [...MODERATION_ALIASES, ...APPEALS_ALIASES]) {
      const headers = authorization ? { authorization } : {};
      const response = await worker.fetch(request(route, { headers }), env, ctx());
      await assertGateDenial(response, status, route);
    }
  }
  assert.equal(app.__calls.length, 0);
  assert.equal(image.__calls.length, 0);
});

test("moderation page denial renders the shared HTML shell, only for /moderation with Accept: text/html", async () => {
  const { worker, app } = await loadWorker();
  const htmlHeaders = { accept: "text/html,application/xhtml+xml" };

  // Denied + text/html -> the site shell styled as a plain "page not found"
  // (owner 2026-11: the area is not advertised to non-moderators).
  let response = await worker.fetch(request("/moderation", { headers: htmlHeaders }), denialEnv(), ctx());
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  let body = await response.text();
  assert.match(body, /^<!DOCTYPE html>/);
  assert.match(body, /<p class="eyebrow"><span><\/span> 404<\/p>/);
  assert.match(body, /Page not found/);
  assert.match(body, /href="\/app\/globals\.css"/);
  assert.match(body, /lang="en"/);
  assert.match(body, /Back to the homepage/);

  // Wrong Basic credential + text/html -> the same 404 shell, and no
  // WWW-Authenticate prompt.
  response = await worker.fetch(
    request("/moderation", { headers: { ...htmlHeaders, authorization: basic("fixture", "wrong") } }),
    denialEnv({ MODERATION_USER: "fixture", MODERATION_PASSWORD: "fixture-pass" }),
    ctx(),
  );
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("www-authenticate"), null);
  assert.match(await response.text(), /<p class="eyebrow"><span><\/span> 404<\/p>/);

  // Locale cookie selects the Italian copy, same markup shape.
  response = await worker.fetch(
    request("/moderation", { headers: { ...htmlHeaders, cookie: "opensurveillancedb-locale=it" } }),
    denialEnv(),
    ctx(),
  );
  body = await response.text();
  assert.match(body, /lang="it"/);
  assert.match(body, /Torna alla home/);

  // /api/moderation keeps the plain JSON contract even with Accept: text/html.
  await assertGateDenial(await worker.fetch(request("/api/moderation", { headers: htmlHeaders }), denialEnv(), ctx()), 404, "/api/moderation");

  // /moderation without Accept: text/html keeps the existing JSON contract (no fixture breakage).
  await assertGateDenial(await worker.fetch(request("/moderation", {}), denialEnv(), ctx()), 404, "/moderation");

  assert.equal(app.__calls.length, 0);
});

test("HEAD, RSC and prefetch headers cannot bypass normalized moderation gates", async () => {
  const { worker, app } = await loadWorker();
  const variants = [
    { method: "HEAD" }, { headers: { RSC: "1", accept: "text/x-component" } },
    { headers: { RSC: "1", "next-router-prefetch": "1", "next-router-segment-prefetch": "/_tree" } },
  ];
  for (const route of ["/%256doderation.rsc", "/api//moderation.rsc", "/%2561pi/appeals.rsc"]) {
    for (const options of variants) {
      await assertGateDenial(await worker.fetch(request(route, options), denialEnv(), ctx()), 404, route);
      await assertGateDenial(await worker.fetch(request(route, options), denialEnv({ MODERATION_TOKEN: "fixture-token" }), ctx()), 404, route);
    }
  }
  assert.equal(app.__calls.length, 0);
});

test("admitted aliases preserve URL, query, method and body with server-chosen identity", async () => {
  const { worker, app } = await loadWorker();
  const originalFetch = app.default.fetch;
  let received;
  app.default.fetch = async (req) => { received = req; return new Response("handler-ok"); };
  const credentials = [
    [{ MODERATION_USER: "fixture", MODERATION_PASSWORD: "fixture-pass", MODERATION_IDENTITY_EMAIL: "basic@osdb.test" }, basic("fixture", "fixture-pass"), "basic@osdb.test"],
    [{ MODERATION_TOKEN: "fixture-token", MODERATION_IDENTITY_EMAIL: "bearer@osdb.test" }, bearer("fixture-token"), "bearer@osdb.test"],
    [{ MODERATION_OPERATORS: JSON.stringify([{ user: "alice", password: "alice-pass", email: "alice@osdb.test" }]), MODERATION_IDENTITY_EMAIL: "shared@osdb.test" }, basic("alice", "alice-pass"), "alice@osdb.test"],
    [{ MODERATION_TOKEN: "fixture-token" }, bearer("fixture-token"), null],
  ];
  try {
    for (const [config, authorization, email] of credentials) {
      for (const route of [...MODERATION_ALIASES, ...APPEALS_ALIASES]) {
        const body = '{"decision":"fixture-only"}';
        const req = request(route, { method: "PATCH", body, headers: {
          authorization, "content-type": "application/json", "x-osdb-user-email": "spoof@osdb.test",
          "oai-authenticated-user-email": "spoof@osdb.test", "oai-authenticated-user-full-name": "Spoof",
          "oai-authenticated-user-full-name-encoding": "ascii",
        } });
        const response = await worker.fetch(req, testEnv(config), ctx());
        assert.equal(response.status, 200, route);
        assert.equal(received.url, req.url, route);
        assert.equal(received.method, "PATCH", route);
        assert.equal(await received.text(), body, route);
        assert.equal(received.headers.get("authorization"), authorization, route);
        assert.equal(received.headers.get("x-osdb-user-email"), email, route);
        for (const header of ["oai-authenticated-user-email", "oai-authenticated-user-full-name", "oai-authenticated-user-full-name-encoding"]) {
          assert.equal(received.headers.get(header), null, route);
        }
      }
    }
  } finally {
    app.default.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// Session-based moderator login (ADR 0003 2026-10 amendment): a live
// osdb_session cookie whose contributor is linked to a moderator+ `users`
// row (`users.contributor_id` = the contributor's id) grants the same pass
// as Basic/bearer, checked BEFORE them. Every
// failure mode of this check must fall through to the UNCHANGED Basic/
// bearer gate, never deny on its own.
// ---------------------------------------------------------------------------

const MINIMAL_BASIC_CONFIG = { MODERATION_USER: "fixture", MODERATION_PASSWORD: "fixture-pass" };
const sessionCookie = (token) => `osdb_session=${token}`;

test("valid moderator session bypasses Basic/bearer and injects the user's own email", async () => {
  const { worker, app, auth, users } = await loadWorker();
  auth.__state.session = { contributor: { id: 41, email: "mod@osdb.test" } };
  users.__state.usersByContributorId[41] = { email: "mod@osdb.test", role: "moderator", active: 1 };
  const response = await worker.fetch(
    request("/moderation", { headers: { cookie: sessionCookie("real-token") } }),
    testEnv(MINIMAL_BASIC_CONFIG),
    ctx(),
  );
  assert.equal(response.status, 200);
  assert.equal(app.__calls.at(-1).headers["x-osdb-user-email"], "mod@osdb.test");
});

test("valid admin session also bypasses (role admin is above the moderator floor)", async () => {
  const { worker, app, auth, users } = await loadWorker();
  auth.__state.session = { contributor: { id: 42, email: "admin@osdb.test" } };
  users.__state.usersByContributorId[42] = { email: "admin@osdb.test", role: "admin", active: 1 };
  const response = await worker.fetch(
    request("/moderation", { headers: { cookie: sessionCookie("real-token") } }),
    testEnv(MINIMAL_BASIC_CONFIG),
    ctx(),
  );
  assert.equal(response.status, 200);
  assert.equal(app.__calls.at(-1).headers["x-osdb-user-email"], "admin@osdb.test");
});

test("session fallback: every degraded case falls through to Basic/bearer, never denies on its own", async () => {
  const { worker, auth, users } = await loadWorker();
  const cases = [
    ["no cookie at all", () => {}],
    ["session cookie present but findSessionByToken finds nothing (dead/expired/revoked)", () => {
      auth.__state.session = null;
    }],
    ["session valid but no linked users row", () => {
      auth.__state.session = { contributor: { id: 43, email: "ghost@osdb.test" } };
    }],
    ["session valid, users row exists but role is below moderator", () => {
      auth.__state.session = { contributor: { id: 44, email: "contrib@osdb.test" } };
      users.__state.usersByContributorId[44] = { email: "contrib@osdb.test", role: "contributor", active: 1 };
    }],
    ["session valid, moderator role but user inactive", () => {
      auth.__state.session = { contributor: { id: 45, email: "disabled@osdb.test" } };
      users.__state.usersByContributorId[45] = { email: "disabled@osdb.test", role: "moderator", active: 0 };
    }],
    ["session valid, users row exists for another contributor (email matches nothing by itself)", () => {
      auth.__state.session = { contributor: { id: 46, email: "mod@osdb.test" } };
      users.__state.usersByContributorId[47] = { email: "mod@osdb.test", role: "moderator", active: 1 };
    }],
    ["findSessionByToken throws (simulated D1 outage)", () => {
      auth.__state.shouldThrow = true;
    }],
  ];
  for (const [label, setup] of cases) {
    auth.__state.session = null;
    auth.__state.shouldThrow = false;
    users.__state.usersByContributorId = {};
    setup();
    // No Basic/bearer credential configured at all here: the request must
    // get the SAME 404 it would get with no session at all — the session
    // check must never be the reason a request is admitted wrongly.
    const response = await worker.fetch(
      request("/moderation", { headers: { cookie: sessionCookie("whatever") } }),
      denialEnv(),
      ctx(),
    );
    assert.equal(response.status, 404, label);
  }
});

test("a moderator session is admitted even with no Basic/bearer credential configured (owner 2026-11: own login only)", async () => {
  const { worker, auth, users } = await loadWorker();
  auth.__state.session = { contributor: { id: 41, email: "mod@osdb.test" } };
  users.__state.usersByContributorId[41] = { email: "mod@osdb.test", role: "moderator", active: 1 };
  // Owner decision 2026-11: the moderator's own site login is the primary
  // access path and must work without any shared MODERATION_* secret.
  const response = await worker.fetch(
    request("/moderation", { headers: { cookie: sessionCookie("real-token") } }),
    testEnv(),
    ctx(),
  );
  assert.equal(response.status, 200);
});

test("moderator session does not leak into the legacy identity headers it replaces", async () => {
  const { worker, app, auth, users } = await loadWorker();
  auth.__state.session = { contributor: { id: 41, email: "mod@osdb.test" } };
  users.__state.usersByContributorId[41] = { email: "mod@osdb.test", role: "moderator", active: 1 };
  const response = await worker.fetch(
    request("/moderation", {
      headers: {
        cookie: sessionCookie("real-token"),
        "x-osdb-user-email": "spoof@osdb.test",
        "oai-authenticated-user-email": "spoof@osdb.test",
      },
    }),
    testEnv(MINIMAL_BASIC_CONFIG),
    ctx(),
  );
  assert.equal(response.status, 200);
  const forwarded = app.__calls.at(-1).headers;
  assert.equal(forwarded["x-osdb-user-email"], "mod@osdb.test");
  assert.equal(forwarded["oai-authenticated-user-email"], undefined);
});

// The route layer requires the CSRF double-submit token only when the
// moderator identity came from the ambient osdb_session cookie, so the edge
// must record the credential source and never let a client choose it.
test("gate records the auth source (session vs edge) and strips a client-supplied one", async () => {
  const { worker, app, auth, users } = await loadWorker();
  auth.__state.session = { contributor: { id: 41, email: "mod@osdb.test" } };
  users.__state.usersByContributorId[41] = { email: "mod@osdb.test", role: "moderator", active: 1 };
  let response = await worker.fetch(
    request("/api/moderation", {
      method: "PATCH",
      headers: { cookie: sessionCookie("real-token"), "x-osdb-auth-source": "edge" },
    }),
    testEnv(MINIMAL_BASIC_CONFIG),
    ctx(),
  );
  assert.equal(response.status, 200);
  assert.equal(app.__calls.at(-1).headers["x-osdb-auth-source"], "session");

  auth.__state.session = null;
  for (const [name, authorization, config] of [
    ["basic", basic("fixture", "fixture-pass"), { ...MINIMAL_BASIC_CONFIG, MODERATION_IDENTITY_EMAIL: "ops@osdb.test" }],
    ["bearer", bearer("fixture-token"), { MODERATION_TOKEN: "fixture-token", MODERATION_IDENTITY_EMAIL: "ops@osdb.test" }],
  ]) {
    response = await worker.fetch(
      request("/api/appeals/1", {
        method: "PATCH",
        headers: { authorization, "x-osdb-auth-source": "session" },
      }),
      testEnv(config),
      ctx(),
    );
    assert.equal(response.status, 200, name);
    assert.equal(app.__calls.at(-1).headers["x-osdb-auth-source"], "edge", name);
  }

  // Ungated path: a client-supplied source never reaches the app.
  response = await worker.fetch(
    request("/api/appeals", { method: "POST", headers: { "x-osdb-auth-source": "session" } }),
    testEnv(),
    ctx(),
  );
  assert.equal(response.status, 200);
  assert.equal(app.__calls.at(-1).headers["x-osdb-auth-source"], undefined);
});

test("contributor POST appeals aliases stay ungated while GET and PATCH remain gated", async () => {
  const { worker, app } = await loadWorker();
  for (const route of APPEALS_ALIASES) {
    for (const method of ["GET", "PATCH"]) {
      await assertGateDenial(await worker.fetch(request(route, { method }), denialEnv(), ctx()), 404, route);
    }
    const response = await worker.fetch(request(route, { method: "POST", headers: {
      cookie: "osdb_session=fixture-only", "x-osdb-user-email": "spoof@osdb.test",
      "oai-authenticated-user-email": "spoof@osdb.test",
    } }), testEnv(), ctx());
    assert.equal(response.status, 200, route);
    const forwarded = app.__calls.at(-1);
    assert.equal(forwarded.url, `https://osdb.test${route}`, route);
    assert.equal(forwarded.method, "POST", route);
    assert.equal(forwarded.headers.cookie, "osdb_session=fixture-only", route);
    assert.equal(forwarded.headers["x-osdb-user-email"], undefined, route);
    assert.equal(forwarded.headers["oai-authenticated-user-email"], undefined, route);
  }
  assert.equal(app.__calls.length, APPEALS_ALIASES.length);
  await assertGateDenial(await worker.fetch(request("/%2561pi//appeals/1.rsc", { method: "POST" }), denialEnv(), ctx()), 404, "appeal subtree POST");
});

// ---------------------------------------------------------------------------
// Private-cache policy for gated moderation / appeals surfaces
// (fix/private-moderation-cache): an admitted route response is private and must
// never be publicly cacheable, so the override forces a hard no-store.
// ---------------------------------------------------------------------------

const PRIVATE_CACHE_AUTH = basic("fixture", "fixture-pass");
const PRIVATE_CACHE_CONFIG = {
  MODERATION_USER: "fixture",
  MODERATION_PASSWORD: "fixture-pass",
  MODERATION_IDENTITY_EMAIL: "moderator@osdb.test",
};
const PUBLIC_APP_CACHE = "public, max-age=300, s-maxage=600";

test("private-cache: admitted moderation/appeals aliases drop any app policy for no-store", async () => {
  const { worker, app } = await loadWorker();
  const originalFetch = app.default.fetch;
  const body = '{"queue":"fixture-only"}';
  const variants = [
    { req: {}, res: { status: 200, statusText: "OK", headers: { "content-type": "application/json; charset=utf-8", "cache-control": PUBLIC_APP_CACHE, "x-osdb-fixture": "kept" } } },
    { req: { method: "HEAD" }, res: { status: 200, statusText: "OK", headers: {} } },
    { req: { headers: { rsc: "1", accept: "text/x-component" } }, res: { status: 302, statusText: "Moved", headers: { "cache-control": "no-store", location: "/moderation" } } },
    { req: { method: "PATCH", headers: { "content-type": "application/json" }, body }, res: { status: 500, statusText: "Internal Server Error", headers: {} } },
  ];
  let current;
  app.default.fetch = async () => current;
  try {
    for (const route of [...MODERATION_ALIASES, ...APPEALS_ALIASES]) {
      for (const { req, res } of variants) {
        current = new Response(body, res);
        const response = await worker.fetch(
          request(route, { ...req, headers: { authorization: PRIVATE_CACHE_AUTH, ...req.headers } }),
          testEnv(PRIVATE_CACHE_CONFIG),
          ctx(),
        );
        const label = `${route} ${req.method ?? "GET"} ${res.status}`;
        assert.equal(response.headers.get("cache-control"), "no-store", label);
        assert.equal(response.status, res.status, label);
        assert.equal(response.statusText, res.statusText, label);
        for (const [name, value] of Object.entries(res.headers)) {
          if (name !== "cache-control") assert.equal(response.headers.get(name), value, `${label} ${name}`);
        }
        assert.equal(await response.text(), body, label);
        assert.equal(response.headers.get("x-content-type-options"), "nosniff", label);
        assert.equal(response.headers.get("x-frame-options"), "DENY", label);
        assert.match(response.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/, label);
      }
    }
  } finally {
    app.default.fetch = originalFetch;
  }
});

test("private-cache: public caches, ungated lookalikes and contributor POST appeals keep their policy", async () => {
  const { worker, app } = await loadWorker();
  const originalFetch = app.default.fetch;
  app.default.fetch = async (forwarded) => {
    app.__calls.push({ method: forwarded.method, headers: Object.fromEntries(forwarded.headers.entries()) });
    return forwarded.method === "POST"
      ? new Response("filed", { status: 201, headers: { "cache-control": PUBLIC_APP_CACHE } })
      : new Response("public-ok", { status: 200, headers: { "cache-control": PUBLIC_APP_CACHE, "x-osdb-fixture": "kept" } });
  };
  try {
    for (const route of ["/api/cameras?limit=1", "/api/cameras/1", "/_next/static/css/abc.css", "/records/6745", "/moderation-help", "/api/moderation-extra", "/api/appeals-extra"]) {
      const response = await worker.fetch(request(route), testEnv(), ctx());
      assert.equal(response.headers.get("cache-control"), PUBLIC_APP_CACHE, route);
      assert.equal(response.headers.get("x-osdb-fixture"), "kept", route);
    }
    for (const [route, expected] of [["/.well-known/api-catalog", "public, max-age=3600"], ["/auth.md", "public, max-age=3600"]]) {
      const response = await worker.fetch(request(route), testEnv(), ctx());
      assert.equal(response.headers.get("cache-control"), expected, route);
    }
    for (const route of APPEALS_ALIASES) {
      const response = await worker.fetch(request(route, { method: "POST", headers: { "x-osdb-user-email": "spoof@osdb.test" } }), testEnv(), ctx());
      assert.equal(response.status, 201, route);
      assert.equal(response.headers.get("cache-control"), PUBLIC_APP_CACHE, route);
      const forwarded = app.__calls.at(-1);
      assert.equal(forwarded.method, "POST", route);
      assert.equal(forwarded.headers["x-osdb-user-email"], undefined, route);
    }
  } finally {
    app.default.fetch = originalFetch;
  }
});

test("normalization does not gate lookalikes or reinterpret encoded suffixes, dots or delimiters", async () => {
  const { worker, app } = await loadWorker();
  const routes = [
    "/moderation-help", "/api/moderation-extra", "/api/appeals-extra", "/Moderation", "/API/moderation",
    "/%25256doderation", "/moderation%252ersc", "/moderation.rsc.rsc", "/%252e%252e/moderation",
    "/api%2fmoderation", "/api%252fmoderation", "/api%5cmoderation", "/api%255cmoderation",
    "/moderation%23", "/moderation%2523", "/moderation%3f", "/moderation%253f",
    "/moderation%25zz", "/api/%25zz", "/moderation%2525",
  ];
  for (const route of routes) {
    const response = await worker.fetch(request(route), testEnv(), ctx());
    assert.equal(response.status, 200, `${route}: mock handler reached, not a routing-status assertion`);
    assert.equal(app.__calls.at(-1).url, `https://osdb.test${route}`, route);
  }
  assert.equal(app.__calls.length, routes.length);
});

test("malformed first-phase percent decoding answers 400 before router or binding getters", async () => {
  const { worker, app } = await loadWorker();
  for (const route of ["/moderation%zz", "/api/%", "/moderation%C3", "/api/appeals%GG"]) {
    const response = await worker.fetch(request(route), denialEnv(), ctx());
    assert.equal(response.status, 400, route);
    assert.equal(await response.text(), "Bad Request", route);
    assert.equal(response.headers.get("cache-control"), "no-store", route);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", route);
    assert.equal(response.headers.get("x-frame-options"), "DENY", route);
  }
  assert.equal(app.__calls.length, 0);
});

test("gate fails closed with no credentials configured (404, no-store, no handler call)", async () => {
  const { worker, app } = await loadWorker();
  const ctxObj = ctx();
  for (const pathname of ["/moderation", "/api/moderation", "/api/moderation/corrections/1"]) {
    const response = await worker.fetch(request(pathname), testEnv(), ctxObj);
    assert.equal(response.status, 404, `${pathname} must be a plain 404 without credentials`);
    assert.deepEqual(JSON.parse(await response.text()), { error: "Not found." });
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.equal(app.__calls.length, 0, "the app handler must never run when the gate denies");
});

test("gate rejects a wrong Basic credential with a plain 404 (no Basic prompt)", async () => {
  const { worker, app } = await loadWorker();
  const env = testEnv({ MODERATION_USER: "moderator", MODERATION_PASSWORD: "s3cret" });
  const response = await worker.fetch(
    request("/api/moderation", { headers: { authorization: basic("moderator", "wrong") } }),
    env,
    ctx(),
  );
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("www-authenticate"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(app.__calls.length, 0);
});

test("gate admits a correct Basic credential and lets the request through", async () => {
  const { worker, app } = await loadWorker();
  const env = testEnv({ MODERATION_USER: "moderator", MODERATION_PASSWORD: "s3cret" });
  const response = await worker.fetch(
    request("/api/moderation", { headers: { authorization: basic("moderator", "s3cret") } }),
    env,
    ctx(),
  );
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "handler-ok");
  assert.equal(app.__calls.length, 1);
});

test("gate admits a correct Bearer token and rejects a wrong one", async () => {
  const { worker, app } = await loadWorker();
  const env = testEnv({ MODERATION_TOKEN: "tok-123" });

  const denied = await worker.fetch(
    request("/api/moderation", { headers: { authorization: bearer("tok-124") } }),
    env,
    ctx(),
  );
  assert.equal(denied.status, 404, "a one-character-different token must be rejected");

  const admitted = await worker.fetch(
    request("/api/moderation", { headers: { authorization: bearer("tok-123") } }),
    env,
    ctx(),
  );
  assert.equal(admitted.status, 200);
  assert.equal(app.__calls.length, 1);
});

// ---------------------------------------------------------------------------
// QA#3 F5 — per-operator moderation credentials (MODERATION_OPERATORS)
// ---------------------------------------------------------------------------

test("gate with MODERATION_OPERATORS admits each operator only with their own pair", async () => {
  const { worker, app } = await loadWorker();
  const env = testEnv({
    MODERATION_OPERATORS: JSON.stringify([
      { user: "alice", password: "alice-pass", email: "alice@mod.osdb" },
      { user: "bob", password: "bob-pass", email: "bob@mod.osdb" },
    ]),
  });
  // Alice's own pair admits and injects HER identity.
  const alice = await worker.fetch(
    request("/api/moderation", { headers: { authorization: basic("alice", "alice-pass") } }),
    env,
    ctx(),
  );
  assert.equal(alice.status, 200);
  // Bob's pair admits and injects HIS identity.
  const bob = await worker.fetch(
    request("/api/moderation", { headers: { authorization: basic("bob", "bob-pass") } }),
    env,
    ctx(),
  );
  assert.equal(bob.status, 200);
  // Cross-operator credentials are rejected: alice cannot act as bob.
  const cross = await worker.fetch(
    request("/api/moderation", { headers: { authorization: basic("alice", "bob-pass") } }),
    env,
    ctx(),
  );
  assert.equal(cross.status, 404);
  // An operator not in the list is rejected.
  const stranger = await worker.fetch(
    request("/api/moderation", { headers: { authorization: basic("mallory", "alice-pass") } }),
    env,
    ctx(),
  );
  assert.equal(stranger.status, 404);
  assert.equal(app.__calls.length, 2, "only the two admitted operators reach the handler");
});

test("gate with MODERATION_OPERATORS injects each operator's own identity email", async () => {
  const { worker, app } = await loadWorker();
  const env = testEnv({
    MODERATION_OPERATORS: JSON.stringify([
      { user: "alice", password: "alice-pass", email: "alice@mod.osdb" },
      { user: "bob", password: "bob-pass", email: "bob@mod.osdb" },
    ]),
  });
  await worker.fetch(
    request("/api/moderation", { headers: { authorization: basic("alice", "alice-pass") } }),
    env,
    ctx(),
  );
  await worker.fetch(
    request("/api/moderation", { headers: { authorization: basic("bob", "bob-pass") } }),
    env,
    ctx(),
  );
  const identities = app.__calls.map((call) => call.headers["x-osdb-user-email"]);
  assert.deepEqual(
    identities,
    ["alice@mod.osdb", "bob@mod.osdb"],
    "each operator's actions are attributed to their OWN email, not a shared identity",
  );
});

test("gate with MODERATION_OPERATORS ignores the legacy shared pair (no shared identity to impersonate)", async () => {
  const { worker, app } = await loadWorker();
  const env = testEnv({
    MODERATION_USER: "shared",
    MODERATION_PASSWORD: "shared-pass",
    MODERATION_OPERATORS: JSON.stringify([{ user: "alice", password: "alice-pass", email: "alice@mod.osdb" }]),
  });
  // The legacy pair must NOT admit when the per-operator list is configured.
  const legacy = await worker.fetch(
    request("/api/moderation", { headers: { authorization: basic("shared", "shared-pass") } }),
    env,
    ctx(),
  );
  assert.equal(legacy.status, 404, "the legacy shared pair is ignored when operators are configured");
  // The operator's own pair still admits.
  const alice = await worker.fetch(
    request("/api/moderation", { headers: { authorization: basic("alice", "alice-pass") } }),
    env,
    ctx(),
  );
  assert.equal(alice.status, 200);
  assert.equal(app.__calls.length, 1);
});

test("gate with malformed MODERATION_OPERATORS fails closed (503), never falls back to a shared identity", async () => {
  const { worker, app } = await loadWorker();
  for (const malformed of [
    "not-json",
    "{}",
    '[{"user":"alice"}]',
    '[{"user":"alice","password":"pw"}]',
    '[{"password":"pw","email":"a@b.c"}]',
    "null",
  ]) {
    const env = testEnv({
      MODERATION_USER: "shared",
      MODERATION_PASSWORD: "shared-pass",
      MODERATION_OPERATORS: malformed,
    });
    const response = await worker.fetch(request("/api/moderation"), env, ctx());
    assert.equal(response.status, 503, `malformed operator list ${JSON.stringify(malformed)} must fail closed`);
    assert.equal(app.__calls.length, 0, "the handler must never run on a broken operator list");
  }
});

test("token-only config admits Bearer without any user/password pair", async () => {
  const { worker, app } = await loadWorker();
  const env = testEnv({ MODERATION_TOKEN: "tok-only" });
  const response = await worker.fetch(
    request("/moderation", { headers: { authorization: bearer("tok-only") } }),
    env,
    ctx(),
  );
  assert.equal(response.status, 200);
  assert.equal(app.__calls.length, 1);
});

test("partial credential config still fails closed (user without password)", async () => {
  const { worker, app } = await loadWorker();
  for (const partial of [
    { MODERATION_USER: "moderator" },
    { MODERATION_PASSWORD: "s3cret" },
    { MODERATION_USER: "moderator", MODERATION_PASSWORD: "" },
  ]) {
    const response = await worker.fetch(request("/api/moderation"), testEnv(partial), ctx());
    assert.equal(response.status, 404, `partial env ${JSON.stringify(partial)} must fail closed`);
    assert.equal(app.__calls.length, 0);
  }
});

test("non-moderation paths are not gated, even with no credentials configured", async () => {
  const { worker, app } = await loadWorker();
  for (const pathname of ["/", "/api/cameras", "/records/1", "/_vinext/image", "/api/moderation-events"]) {
    const response = await worker.fetch(request(pathname), testEnv(), ctx());
    assert.notEqual(response.status, 503, `${pathname} must not be caught by the moderation gate`);
    assert.notEqual(response.status, 401, `${pathname} must not be caught by the moderation gate`);
  }
  assert.equal(app.__calls.length, 4, "all non-moderation paths except the image route reach the handler");
});

test("the moderation path predicate covers the API subtree, not lookalikes", async () => {
  const { worker, app } = await loadWorker();
  const gated = ["/moderation", "/api/moderation", "/api/moderation/corrections/1"];
  const ungated = ["/moderation-help", "/api/moderation-extra", "/api/moderationx"];
  for (const pathname of gated) {
    const response = await worker.fetch(request(pathname), testEnv(), ctx());
    assert.equal(response.status, 404, `${pathname} is a moderation path and must be gated`);
  }
  for (const pathname of ungated) {
    const response = await worker.fetch(request(pathname), testEnv(), ctx());
    assert.notEqual(response.status, 503, `${pathname} is not a moderation path`);
    assert.notEqual(response.status, 404, `${pathname} is not a moderation path`);
  }
  assert.equal(app.__calls.length, ungated.length, "only the ungated paths reach the handler");
});

// ---------------------------------------------------------------------------
// Appeals surface (audit finding 3.1, CEO decision 2026-08-02)
// ---------------------------------------------------------------------------
//
// The moderator-facing appeals routes (GET list, PATCH decide) stay behind
// the moderation gate. POST /api/appeals — filing an appeal — is a
// contributor action authenticated by the session at the route layer, so the
// edge must NOT gate it with moderation credentials; gating it made appeals
// unreachable for contributors (401/503 before requireRole).

test("POST /api/appeals is not gated: filing reaches the handler without moderation credentials", async () => {
  const { worker, app } = await loadWorker();
  // No credentials configured at all: a gated path would fail closed with
  // 503 — the filing route must pass straight through to the app handler.
  const response = await worker.fetch(
    request("/api/appeals", { method: "POST" }),
    testEnv(),
    ctx(),
  );
  assert.notEqual(response.status, 503, "POST /api/appeals must not fail closed on missing moderation creds");
  assert.notEqual(response.status, 401, "POST /api/appeals must not require moderation credentials");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "handler-ok");
  assert.equal(app.__calls.length, 1);
  assert.equal(app.__calls[0].url, "https://osdb.test/api/appeals");
  assert.equal(app.__calls[0].method, "POST");
});

test("POST /api/appeals/ (trailing slash) is normalised: filing still reaches the handler ungated", async () => {
  const { worker, app } = await loadWorker();
  // Audit 2026-08-09 (P2): the identity exception was an exact match on
  // "/api/appeals", so a trailing slash made the filing route fall into the
  // gated branch and fail closed with 503 for contributors. The pathname is
  // normalised (trailing slash stripped) before the gate match.
  const response = await worker.fetch(
    request("/api/appeals/", { method: "POST" }),
    testEnv(),
    ctx(),
  );
  assert.notEqual(response.status, 503, "trailing-slash POST must not fail closed on missing moderation creds");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "handler-ok");
  assert.equal(app.__calls.length, 1);
  assert.equal(app.__calls[0].url, "https://osdb.test/api/appeals/");
  assert.equal(app.__calls[0].method, "POST");
});

test("GET /api/appeals/ (trailing slash) stays gated after normalisation", async () => {
  const { worker, app } = await loadWorker();
  const noCreds = await worker.fetch(request("/api/appeals/"), testEnv(), ctx());
  assert.equal(noCreds.status, 404, "the moderator list with a trailing slash must fail closed without moderation credentials");
  assert.equal(app.__calls.length, 0, "the app handler must never run when the gate denies");
});

test("POST /api/appeals strips client-supplied identity headers like every other path", async () => {
  const { worker, app } = await loadWorker();
  const response = await worker.fetch(
    request("/api/appeals", {
      method: "POST",
      headers: { "x-osdb-user-email": "contributor@osdb.test", "oai-authenticated-user-email": "contributor@osdb.test" },
    }),
    testEnv(),
    ctx(),
  );
  assert.equal(response.status, 200);
  assert.equal(app.__calls.length, 1);
  // The worker strips identity headers on every path; the route layer must
  // resolve the caller from the session cookie, never from a client header.
  assert.equal(app.__calls[0].headers["x-osdb-user-email"], undefined, "x-osdb-user-email must never reach the handler from a client");
  assert.equal(app.__calls[0].headers["oai-authenticated-user-email"], undefined, "platform identity headers are stripped too (no TRUST_PLATFORM_HEADERS)");
});

test("GET /api/appeals stays gated: 404 without credentials or auth, 200 with credentials", async () => {
  const { worker, app } = await loadWorker();

  const noCreds = await worker.fetch(request("/api/appeals"), testEnv(), ctx());
  assert.equal(noCreds.status, 404, "the moderator list must fail closed without moderation credentials");

  const env = testEnv({ MODERATION_USER: "moderator", MODERATION_PASSWORD: "s3cret" });
  const unauth = await worker.fetch(request("/api/appeals"), env, ctx());
  assert.equal(unauth.status, 404);
  assert.equal(app.__calls.length, 0);

  const authed = await worker.fetch(
    request("/api/appeals", { headers: { authorization: basic("moderator", "s3cret") } }),
    env,
    ctx(),
  );
  assert.equal(authed.status, 200);
  assert.equal(await authed.text(), "handler-ok");
  assert.equal(app.__calls.length, 1);
});

test("PATCH /api/appeals/[id] stays gated behind the moderation gate", async () => {
  const { worker, app } = await loadWorker();
  const noCreds = await worker.fetch(request("/api/appeals/1", { method: "PATCH" }), testEnv(), ctx());
  assert.equal(noCreds.status, 404, "the decide route must fail closed without moderation credentials");

  const env = testEnv({ MODERATION_TOKEN: "tok-123" });
  const denied = await worker.fetch(
    request("/api/appeals/1", { method: "PATCH", headers: { authorization: bearer("wrong") } }),
    env,
    ctx(),
  );
  assert.equal(denied.status, 404);
  assert.equal(app.__calls.length, 0);

  const admitted = await worker.fetch(
    request("/api/appeals/1", { method: "PATCH", headers: { authorization: bearer("tok-123") } }),
    env,
    ctx(),
  );
  assert.equal(admitted.status, 200);
  assert.equal(app.__calls.length, 1);
  assert.equal(app.__calls[0].method, "PATCH");
});

// ---------------------------------------------------------------------------
// Image optimization route
// ---------------------------------------------------------------------------

test("/_vinext/image is routed to the image optimizer with the configured widths", async () => {
  const { worker, image } = await loadWorker();
  const env = testEnv();
  env.ASSETS.fetch = async () => new Response("asset", { status: 200 });
  env.IMAGES.input = () => ({
    transform: () => ({ output: async () => ({ response: () => new Response("img", { status: 200 }) }) }),
  });
  const response = await worker.fetch(request("/_vinext/image?url=%2Fog.png&w=1080&q=80"), env, ctx());

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "optimized");
  assert.equal(image.__calls.length, 1);
  assert.equal(image.__calls[0].url, "https://osdb.test/_vinext/image?url=%2Fog.png&w=1080&q=80");
  assert.equal(image.__calls[0].hasFetchAsset, true);
  assert.equal(image.__calls[0].hasTransformImage, true);
  assert.deepEqual(image.__calls[0].allowedWidths, [640, 750, 1080, 1200, 1920]);
});

// ---------------------------------------------------------------------------
// Scheduled cron: retention sweep + OIDC expiry sweep (B1 review fix, PR #235)
// ---------------------------------------------------------------------------

test("scheduled() runs the retention sweep, the OIDC expiry sweep and the public count refresh", async () => {
  const { worker, retention, oidc, cameras } = await loadWorker();
  const waitUntilCalls = [];
  const ctxObj = {
    waitUntil(promise) {
      waitUntilCalls.push(promise);
    },
    passThroughOnException() {},
  };
  await worker.scheduled({ cron: "0 3 * * *" }, testEnv(), ctxObj);
  await Promise.all(waitUntilCalls);

  assert.equal(retention.__calls.length, 1, "retention sweep must run from the cron");
  assert.equal(oidc.__calls.length, 1, "OIDC expiry sweep must run from the cron (B1)");
  assert.equal(cameras.__calls.length, 1, "the public_stats refresh must run from the daily cron");
  // The OIDC sweep takes the default `now` (expired rows are removed by
  // expires_at <= now, so the wall clock is the correct boundary).
  assert.deepEqual(oidc.__calls[0], []);
});

test("scheduled() keeps working when the OIDC expiry sweep throws (sweeps are isolated)", async () => {
  const { worker, retention, oidc, cameras } = await loadWorker();
  oidc.__state.throw = true;
  const waitUntilCalls = [];
  const ctxObj = {
    waitUntil(promise) {
      waitUntilCalls.push(promise);
    },
    passThroughOnException() {},
  };
  await worker.scheduled({ cron: "0 3 * * *" }, testEnv(), ctxObj);
  // Both promises settle; the OIDC one rejects but its catch inside the
  // worker must swallow it so the cron never throws unhandled, and the
  // retention sweep must still have run.
  await Promise.allSettled(waitUntilCalls);
  assert.equal(retention.__calls.length, 1, "retention sweep must run even if the OIDC sweep fails");
  assert.equal(oidc.__calls.length, 1, "the OIDC sweep is wired and was attempted");
  assert.equal(cameras.__calls.length, 1, "a failing OIDC sweep must not block the public count refresh");
});

test("scheduled() keeps working when the public count refresh throws (last saved value stays)", async () => {
  const { worker, retention, oidc, cameras } = await loadWorker();
  cameras.__state.throw = true;
  const waitUntilCalls = [];
  const ctxObj = {
    waitUntil(promise) {
      waitUntilCalls.push(promise);
    },
    passThroughOnException() {},
  };
  await worker.scheduled({ cron: "0 3 * * *" }, testEnv(), ctxObj);
  await Promise.allSettled(waitUntilCalls);
  assert.equal(cameras.__calls.length, 1, "the refresh is attempted");
  assert.equal(retention.__calls.length, 1, "retention sweep must run even if the count refresh fails");
  assert.equal(oidc.__calls.length, 1, "OIDC sweep must run even if the count refresh fails");
});

test("scheduled() keep-warm tick is a no-op: no sweep runs on the every-minute cron", async () => {
  const { worker, retention, oidc, cameras } = await loadWorker();
  const waitUntilCalls = [];
  const ctxObj = {
    waitUntil(promise) {
      waitUntilCalls.push(promise);
    },
    passThroughOnException() {},
  };
  await worker.scheduled({ cron: "*/1 * * * *" }, testEnv(), ctxObj);

  assert.equal(waitUntilCalls.length, 0, "the keep-warm tick must not schedule any work");
  assert.equal(retention.__calls.length, 0, "retention sweep must NOT run on the keep-warm tick");
  assert.equal(oidc.__calls.length, 0, "OIDC expiry sweep must NOT run on the keep-warm tick");
  assert.equal(cameras.__calls.length, 0, "the public count refresh must NOT run on the keep-warm tick");
});

// ---------------------------------------------------------------------------
// HTML document cache policy (bfcache, Lighthouse
// MainResourceHasCacheControlNoStore): public anonymous pages are
// `private, no-cache`; sessioned requests, personal/auth routes and
// cookie-setting responses stay `no-store`; HTML never carries a validator.
// ---------------------------------------------------------------------------

const VINEXT_DYNAMIC = "no-store, must-revalidate";
const htmlPage = (headers = {}) =>
  new Response("<!DOCTYPE html><html><body>page</body></html>", {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": VINEXT_DYNAMIC, ...headers },
  });

async function withAppResponse(app, make, run) {
  const originalFetch = app.default.fetch;
  app.default.fetch = async () => make();
  try {
    await run();
  } finally {
    app.default.fetch = originalFetch;
  }
}

const PUBLIC_HTML_ROUTES = ["/", "/mappa", "/directory", "/records/42", "/faq", "/guide", "/segnala"];
const PERSONAL_HTML_ROUTES = [
  "/account", "/Account/", "/account.rsc", "/%61ccount",
  "/records/42/edit", "/records/abc/edit/",
  "/login", "/register", "/forgot-password", "/reset-password?token=fixture", "/verify-email?token=fixture",
];

test("html cache: public pages without a session are private, no-cache (bfcache-eligible)", async () => {
  const { worker, app } = await loadWorker();
  await withAppResponse(app, () => htmlPage(), async () => {
    for (const route of PUBLIC_HTML_ROUTES) {
      for (const method of ["GET", "HEAD"]) {
        const response = await worker.fetch(request(route, { method, headers: { cookie: "osdb_locale=it" } }), testEnv(), ctx());
        assert.equal(response.status, 200, route);
        assert.equal(response.headers.get("cache-control"), "private, no-cache", `${method} ${route}`);
        // The nonce CSP is still issued per request.
        assert.match(response.headers.get("content-security-policy") ?? "", /'nonce-/, route);
      }
    }
  });
});

test("html cache: an osdb_session cookie keeps no-store on every page", async () => {
  const { worker, app } = await loadWorker();
  await withAppResponse(app, () => htmlPage(), async () => {
    for (const cookie of ["osdb_session=fixture-only", "osdb_locale=it; osdb_session=fixture-only", "osdb_session="]) {
      for (const route of PUBLIC_HTML_ROUTES) {
        const response = await worker.fetch(request(route, { headers: { cookie } }), testEnv(), ctx());
        assert.equal(response.headers.get("cache-control"), "no-store", `${route} ${cookie}`);
      }
    }
    // A look-alike cookie name is not a session.
    const response = await worker.fetch(request("/", { headers: { cookie: "x_osdb_session=1" } }), testEnv(), ctx());
    assert.equal(response.headers.get("cache-control"), "private, no-cache");
  });
});

test("html cache: personal and auth routes stay no-store even anonymously", async () => {
  const { worker, app } = await loadWorker();
  // Even an app policy other than vinext's default is forced to no-store.
  for (const appPolicy of [VINEXT_DYNAMIC, "public, max-age=60"]) {
    await withAppResponse(app, () => htmlPage({ "cache-control": appPolicy }), async () => {
      for (const route of PERSONAL_HTML_ROUTES) {
        const response = await worker.fetch(request(route), testEnv(), ctx());
        assert.equal(response.headers.get("cache-control"), "no-store", `${route} (${appPolicy})`);
      }
    });
  }
  // /moderation is gated: an admitted moderator page is no-store too.
  await withAppResponse(app, () => htmlPage(), async () => {
    const response = await worker.fetch(
      request("/moderation", { headers: { authorization: PRIVATE_CACHE_AUTH } }),
      testEnv(PRIVATE_CACHE_CONFIG),
      ctx(),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
  });
});

test("html cache: a response that sets a cookie stays no-store", async () => {
  const { worker, app } = await loadWorker();
  await withAppResponse(app, () => htmlPage({ "set-cookie": "osdb_locale=en; Path=/; SameSite=Lax" }), async () => {
    const response = await worker.fetch(request("/faq"), testEnv(), ctx());
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("set-cookie") ?? "", /osdb_locale=en/);
  });
});

test("html cache: HTML documents never carry ETag or Last-Modified", async () => {
  const { worker, app } = await loadWorker();
  const validators = { etag: '"fixture-etag"', "last-modified": "Wed, 11 Nov 2026 00:00:00 GMT" };
  for (const [route, cookie] of [["/", undefined], ["/", "osdb_session=fixture-only"], ["/account", undefined]]) {
    await withAppResponse(app, () => htmlPage(validators), async () => {
      const response = await worker.fetch(request(route, { headers: cookie ? { cookie } : {} }), testEnv(), ctx());
      assert.equal(response.headers.get("etag"), null, route);
      assert.equal(response.headers.get("last-modified"), null, route);
    });
  }
  // The default mock homepage (no validators at all) stays validator-free.
  const response = await worker.fetch(request("/"), testEnv(), ctx());
  assert.equal(response.headers.get("etag"), null);
  assert.equal(response.headers.get("last-modified"), null);
});

test("html cache: errors, redirects, RSC flight, explicit app policies and API JSON are untouched", async () => {
  const { worker, app } = await loadWorker();
  const cases = [
    ["/definitely-missing", () => new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html", "cache-control": VINEXT_DYNAMIC } }), VINEXT_DYNAMIC],
    ["/faq", () => new Response("<html>500</html>", { status: 500, headers: { "content-type": "text/html", "cache-control": VINEXT_DYNAMIC } }), VINEXT_DYNAMIC],
    ["/faq", () => new Response(null, { status: 307, headers: { location: "/guide", "cache-control": VINEXT_DYNAMIC } }), VINEXT_DYNAMIC],
    ["/faq.rsc", () => new Response("0:{}", { status: 200, headers: { "content-type": "text/x-component", "cache-control": VINEXT_DYNAMIC } }), VINEXT_DYNAMIC],
    ["/fonti", () => htmlPage({ "cache-control": "s-maxage=300, stale-while-revalidate" }), "s-maxage=300, stale-while-revalidate"],
    ["/api/cameras", () => Response.json({ ok: true }, { headers: { "cache-control": "public, s-maxage=300, stale-while-revalidate=600" } }), "public, s-maxage=300, stale-while-revalidate=600"],
  ];
  for (const [route, make, expected] of cases) {
    await withAppResponse(app, make, async () => {
      const response = await worker.fetch(request(route), testEnv(), ctx());
      assert.equal(response.headers.get("cache-control"), expected, route);
    });
  }
});

// Small helper: a no-op ExecutionContext shaped like the Worker API.
function ctx() {
  return { waitUntil() {}, passThroughOnException() {} };
}

test("after suite: remove temp worker tree", async () => {
  if (treePromise) {
    const tree = await treePromise;
    await rm(tree, { recursive: true, force: true });
    treePromise = null;
  }
  assert.ok(true);
});
