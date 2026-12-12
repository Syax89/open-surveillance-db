// E2E runtime harness for the authenticated submit→moderate→publish flow.
//
// The api-harness (tests/helpers/api-harness.mjs) transpiles the route
// handlers but rewrites every `db/*` import to the test mocks, so it cannot
// prove the flow end to end. The db-runtime-harness runs the real db modules
// against in-memory SQLite but never through the HTTP layer.
//
// This harness combines both: it builds ONE temp tree containing
//
//   1. the real transpiled db modules (db/cameras, db/corrections,
//      db/moderation, db/freshness) at the same relative depth the routes
//      expect (`db/*.mjs`), so the route handlers execute the actual SQL
//      against an injectable env.DB (D1SqliteDatabase),
//   2. the real transpiled app/lib/*.ts pure helpers,
//   3. the real transpiled route handlers (app/api/*/route.mjs) whose
//      relative `db/*` and `lib/*` imports resolve inside the tree,
//   4. a network-free geocode mock (db/geocode.mjs) so locality search stays
//      deterministic (coordinate queries never touch it),
//   5. the transpiled worker edge gate (worker.mjs) with the vinext build
//      imports stubbed, so the moderation auth gate can be exercised at
//      runtime with real Request objects (401/503/pass-through).
//
// Tests apply the real Drizzle migrations on a fresh D1SqliteDatabase per
// test and assign it to env.DB, exactly like `wrangler d1 migrations apply`
// on a fresh local DB — including migration 0017, which removes the demo
// seed. Suites that need the demo reviewers/users seed them explicitly via
// seedDemoIdentities() (see auth-flow-e2e, appeals). No network, no mocks of
// the db layer.

import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { coverageTreeCleanupEnabled, coverageTreeRoot } from "./coverage-tree.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const ROUTES = [
  { source: "app/api/cameras/route.ts", output: "app/api/cameras/route.mjs" },
  // The two-track community edit PATCH (ADR 0018 §4) — loaded by the
  // register→submit→approve→edit journey (tests/e2e-journeys.test.mjs).
  { source: "app/api/cameras/[id]/route.ts", output: "app/api/cameras/[id]/route.mjs" },
  { source: "app/api/cameras/nearby/route.ts", output: "app/api/cameras/nearby/route.mjs" },
  { source: "app/api/cameras/search/route.ts", output: "app/api/cameras/search/route.mjs" },
  { source: "app/api/cameras/revisions/route.ts", output: "app/api/cameras/revisions/route.mjs" },
  { source: "app/api/moderation/route.ts", output: "app/api/moderation/route.mjs" },
  { source: "app/api/corrections/route.ts", output: "app/api/corrections/route.mjs" },
  // Account erasure (R7): exercised end to end with a real session built via
  // the real db/auth module, so the DELETE handler runs against real SQL.
  { source: "app/api/auth/account/route.ts", output: "app/api/auth/account/route.mjs" },
  // Contributor auth (ADR 0013 + 0015): register/login run the real db/auth
  // SQL against the in-memory D1, so the per-email lockout (429, Retry-After,
  // reset on success, expiry) is exercised end to end.
  { source: "app/api/auth/register/route.ts", output: "app/api/auth/register/route.mjs" },
  { source: "app/api/auth/login/route.ts", output: "app/api/auth/login/route.mjs" },
  // Contributor session (ADR 0013): me resolves the current contributor,
  // me/submissions lists ONLY the contributor's own attributed reports,
  // logout revokes the session. Loaded by the login→account journey
  // (tests/e2e-journeys.test.mjs, F-QA t_7b716c97).
  { source: "app/api/auth/me/route.ts", output: "app/api/auth/me/route.mjs" },
  { source: "app/api/auth/me/submissions/route.ts", output: "app/api/auth/me/submissions/route.mjs" },
  { source: "app/api/auth/logout/route.ts", output: "app/api/auth/logout/route.mjs" },
  // Email verification + password reset (multi-method auth Fase B): real
  // SQL against the in-memory D1 — register→verify flips email_verified_at,
  // resend honours the 1-per-5-min budget, reset rotates the hash and revokes
  // sessions (tests/auth-verify-e2e.test.mjs).
  { source: "app/api/auth/verify-email/route.ts", output: "app/api/auth/verify-email/route.mjs" },
  { source: "app/api/auth/verify-email/resend/route.ts", output: "app/api/auth/verify-email/resend/route.mjs" },
  { source: "app/api/auth/reset-password/request/route.ts", output: "app/api/auth/reset-password/request/route.mjs" },
  { source: "app/api/auth/reset-password/confirm/route.ts", output: "app/api/auth/reset-password/confirm/route.mjs" },
  // Passkey fallback + full ceremony + OIDC (multi-method auth Fase C/D):
  // recovery redeems a single-use code into a session, the passkey
  // begin/complete pair runs a REAL WebAuthn ceremony (fixtures from
  // tests/helpers/webauthn-fixtures.mjs), the OIDC start/callback pair
  // performs PKCE + account linking — all three end in real writes in
  // tests/qa-multiauth-write-gate-e2e.test.mjs (Fase G).
  { source: "app/api/auth/recovery/route.ts", output: "app/api/auth/recovery/route.mjs" },
  { source: "app/api/auth/passkey/register/begin/route.ts", output: "app/api/auth/passkey/register/begin/route.mjs" },
  { source: "app/api/auth/passkey/register/complete/route.ts", output: "app/api/auth/passkey/register/complete/route.mjs" },
  { source: "app/api/auth/passkey/login/begin/route.ts", output: "app/api/auth/passkey/login/begin/route.mjs" },
  { source: "app/api/auth/passkey/login/complete/route.ts", output: "app/api/auth/passkey/login/complete/route.mjs" },
  { source: "app/api/auth/oidc/[provider]/start/route.ts", output: "app/api/auth/oidc/[provider]/start/route.mjs" },
  { source: "app/api/auth/oidc/[provider]/callback/route.ts", output: "app/api/auth/oidc/[provider]/callback/route.mjs" },
  // Manual email-conflict merge (Fase D): the merge POST proves ownership
  // of the existing account with email+password and atomically links the
  // OIDC identity — exercised end to end with a REAL merge token issued by
  // the real callback route (tests/qa-multiauth-write-gate-e2e.test.mjs,
  // review P2-2).
  { source: "app/api/auth/oidc/merge/route.ts", output: "app/api/auth/oidc/merge/route.mjs" },
  // Auth roles + appeals (ADR 0014): contributor files an appeal, moderators
  // list and decide it. The [id] route lives in its own directory.
  { source: "app/api/appeals/route.ts", output: "app/api/appeals/route.mjs" },
  { source: "app/api/appeals/[id]/route.ts", output: "app/api/appeals/[id]/route.mjs" },
];

// Real db modules compiled into the tree (NOT mocks): the route handlers will
// call these and they run the real SQL against env.DB.
const REAL_DB_MODULES = [
  { source: "db/cameras.ts", output: "db/cameras.mjs" },
  { source: "db/corrections.ts", output: "db/corrections.mjs" },
  { source: "db/moderation.ts", output: "db/moderation.mjs" },
  { source: "db/freshness.ts", output: "db/freshness.mjs" },
  // db/auth.ts (ADR 0013) is imported by app/lib/auth-session.ts, which the
  // cameras route now pulls in for optional contributor attribution; it must
  // exist in the tree so the transitive import resolves against the real db.
  { source: "db/auth.ts", output: "db/auth.mjs" },
  // db/auth.ts is a barrel over the modules in db/auth/ (crypto, password,
  // sessions, lockout, email-tokens, ...); mirror every one of them into
  // db/auth/*.mjs so the barrel's ./auth/* re-exports resolve in the tree.
  ...readdirSync(path.join(root, "db", "auth"))
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => ({ source: `db/auth/${name}`, output: `db/auth/${name.replace(/\.ts$/, ".mjs")}` })),
  // db/moderation.ts is a barrel over db/moderation/*.ts (types, queue, events,
  // the three decision modules, ...); mirror every one so the barrel's
  // ./moderation/* re-exports resolve in the tree.
  ...readdirSync(path.join(root, "db", "moderation"))
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => ({ source: `db/moderation/${name}`, output: `db/moderation/${name.replace(/\.ts$/, ".mjs")}` })),
  // db/passkeys.ts (Fase C) is imported by the recovery route (single-use
  // code redemption); compile it so the real SQL runs in the tree.
  { source: "db/passkeys.ts", output: "db/passkeys.mjs" },
  // Auth roles + appeals (ADR 0014): db/users and db/appeals are imported by
  // the authz lib and the appeals routes; they run against the same env.DB.
  { source: "db/users.ts", output: "db/users.mjs" },
  { source: "db/appeals.ts", output: "db/appeals.mjs" },
  // db/retention.ts (ADR 0008 scheduled sweep) is imported by the worker
  // edge gate; compile it into the tree so the worker module resolves.
  { source: "db/retention.ts", output: "db/retention.mjs" },
  // db/oidc.ts (Fase D OIDC expiry sweep) is imported by the worker edge
  // gate alongside the retention sweep; compile it into the tree so the
  // worker module resolves (it imports ./cameras and ./auth, both already
  // in the tree).
  { source: "db/oidc.ts", output: "db/oidc.mjs" },
  // db/cameras.ts imports ./confirmations at runtime (the public payload
  // carries confirmationCount), so the real db layer must resolve it.
  { source: "db/confirmations.ts", output: "db/confirmations.mjs" },
  // db/camera-edits.ts (community editing, ADR 0018 §4) is imported by the
  // PATCH /api/cameras/[id] route; it must run the real two-track SQL.
  { source: "db/camera-edits.ts", output: "db/camera-edits.mjs" },
  // db/mailer.ts (canonical transactional mailer, ADR 0020) is imported by
  // the register / verify-email/resend / reset-password/request routes; the
  // real render→rate-limit→send→log path must run in the tree (the EMAIL
  // binding is injected via the harness env mock).
  { source: "db/mailer.ts", output: "db/mailer.mjs" },
  // db/community-settings.ts (ADR 0021 §5.1, t_4a7469bb FASE 1): tunable
  // community configuration. db/community-actions.ts imports it.
  { source: "db/community-settings.ts", output: "db/community-settings.mjs" },
  // db/community-actions.ts (ADR 0021 FASE 2, kanban t_a9f23581): action
  // surface write path + threshold evaluation. db/cameras.ts imports it.
  { source: "db/community-actions.ts", output: "db/community-actions.mjs" },
  // db/import-sources.ts (import pipeline FASE C, t_4dbce318): the public
  // read side of import_batches; db/cameras.ts imports getImportBatchById
  // from it for the record-detail provenance, so the e2e tree must resolve
  // it (the /api/import-sources route imports it directly too).
  { source: "db/import-sources.ts", output: "db/import-sources.mjs" },
  // db/cameras.ts caches its full-scan COUNT(*) through ./count-cache.
  { source: "db/count-cache.ts", output: "db/count-cache.mjs" },
  // db/api-keys.ts (per-contributor write API keys, EPIC api-keys — T2/T3,
  // T5): the unified write gate (app/lib/write-gate.ts, T11) now resolves
  // bearer credentials through app/lib/api-key-auth.ts → findApiKeyByHash /
  // touchApiKeyLastUsed, and the route handlers (T13+) call the gate, so the
  // real api-keys module must exist in the tree for those imports to resolve.
  // It imports getD1 from ./cameras and the WebCrypto helpers from ./auth —
  // both already compiled above — and re-exports the apiKeys table from
  // ./schema, which the schema placeholder below keeps resolvable.
  { source: "db/api-keys.ts", output: "db/api-keys.mjs" },
];

let builtTreePromise = null;

const transpile = (sourcePath) =>
  ts.transpileModule(readFileSync(sourcePath, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    },
    fileName: sourcePath,
  }).outputText;

// Rewrite the transpiled ESM so it resolves inside the temp tree:
//   - every relative import (./x, ../x, ../../x, ...) gets an explicit .mjs
//     extension unless it already carries one,
//   - the bare `cloudflare:workers` specifier is pointed at the mock module.
function rewriteSpecifiers(code, workersMockUrl) {
  let rewritten = code.replace(
    /(from\s*["'])(\.\.?\/[^"']+)(["'])/g,
    (match, prefix, specifier, suffix) =>
      specifier.endsWith(".mjs") ? match : `${prefix}${specifier}.mjs${suffix}`,
  );
  if (workersMockUrl) {
    rewritten = rewritten.replace(
      /from\s*["']cloudflare:workers["']/g,
      `from "${workersMockUrl}"`,
    );
  }
  return rewritten;
}

async function buildTree() {
  const tree = await mkdtemp(path.join(coverageTreeRoot(), "osdb-e2e-"));

  // 1. Injectable env mock: routes and real db modules share this instance.
  const workersMockUrl = pathToFileURL(path.join(tree, "cloudflare-workers.mjs")).href;
  await writeFile(
    path.join(tree, "cloudflare-workers.mjs"),
    await readFile(path.join(root, "tests/helpers/mocks/cloudflare-workers.mjs"), "utf8"),
  );

  // 2. app/lib/**/*.ts pure helpers (same set the api-harness compiles,
  //    recursive so lib subdirs — i18n/, legal/ — resolve; t_6424f961).
  const libDir = path.join(root, "app", "lib");
  const walkLib = async (dir, relOut) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walkLib(abs, path.join(relOut, entry.name));
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        const compiled = rewriteSpecifiers(transpile(abs), "");
        const outPath = path.join(tree, relOut, entry.name.replace(/\.ts$/, ".mjs"));
        await mkdir(path.dirname(outPath), { recursive: true });
        await writeFile(outPath, compiled);
      }
    }
  };
  await walkLib(libDir, "app/lib");

  // 3. Real db modules into db/*.mjs (their ./x and ../app/lib/x imports get
  //    explicit .mjs and resolve inside the tree).
  await mkdir(path.join(tree, "db"), { recursive: true });
  for (const { source, output } of REAL_DB_MODULES) {
    const rewritten = rewriteSpecifiers(transpile(path.join(root, source)), workersMockUrl);
    await mkdir(path.dirname(path.join(tree, output)), { recursive: true });
    await writeFile(path.join(tree, output), rewritten);
  }

  // db/api-keys.ts re-exports the apiKeys table from ./schema for its public
  // surface, but the REAL db/schema.ts imports "drizzle-orm" (table builder),
  // which cannot resolve from os.tmpdir() — no node_modules in the walk-up
  // path (the api-harness handles this by symlinking; the e2e tree relies on
  // the same placeholder the db-runtime-harness uses). No DB-layer function
  // touches the table object at runtime (all api-keys SQL is raw via
  // getD1()), so a placeholder keeps the re-export resolvable.
  await writeFile(
    path.join(tree, "db", "schema.mjs"),
    "// E2E-harness stand-in for db/schema.ts (see buildTree): keeps the\n// db/api-keys.ts re-export resolvable; the real schema imports drizzle-orm,\n// which the tmp tree cannot reach. No runtime code reads this object.\nexport const apiKeys = {};\n",
  );

  // 4. Network-free geocode mock (the search route imports db/geocode; the
  //    real module would call Nominatim). Coordinate queries never invoke it.
  const mockStateUrl = pathToFileURL(path.join(root, "tests/helpers/mock-state.mjs")).href;
  const geocodeMock = await readFile(path.join(root, "tests/helpers/mocks/geocode.mjs"), "utf8");
  await writeFile(
    path.join(tree, "db", "geocode.mjs"),
    geocodeMock.replaceAll('from "../mock-state.mjs"', `from "${mockStateUrl}"`),
  );

  // 5. Bare package imports: the passkey routes (t_36989e06) import
  //    @simplewebauthn/server directly. The tree lives under the system
  //    tmpdir where no node_modules exists, so bare specifiers cannot
  //    resolve — symlink the repo's node_modules into the tree (Node
  //    resolves symlinks to their real location, so the modules load from
  //    the repo checkout; same pattern as api-harness).
  await symlink(path.join(root, "node_modules"), path.join(tree, "node_modules"), "dir");

  // 5. Routes: real handlers, db/lib imports resolve inside the tree.
  for (const { source, output } of ROUTES) {
    const rewritten = rewriteSpecifiers(transpile(path.join(root, source)), workersMockUrl);
    const unresolvedImports = [
      ...rewritten.matchAll(/(?:from|import)\s*["'](\.[^"']+|\.[^"']+\/[^"']+)[ "']/g),
    ]
      .map((match) => match[1])
      .filter((specifier) => !specifier.endsWith(".mjs") && !specifier.startsWith("file:"));
    if (unresolvedImports.length > 0) {
      throw new Error(
        `route ${source} still has unresolved relative imports: ${unresolvedImports.join(", ")}`,
      );
    }
    await mkdir(path.dirname(path.join(tree, output)), { recursive: true });
    await writeFile(path.join(tree, output), rewritten);
  }

  // 6. Worker edge gate: transpile worker/index.ts, stub the vinext build
  //    imports (image optimization + app-router entry) so the auth gate can
  //    run in Node. The stubbed router records whether it was reached.
  if (existsSync(path.join(root, "worker", "index.ts"))) {
    const imageStubUrl = pathToFileURL(path.join(tree, "vinext-image-stub.mjs")).href;
    await writeFile(
      path.join(tree, "vinext-image-stub.mjs"),
      'export const handleImageOptimization = async () => new Response("img");\n' +
        "export const DEFAULT_DEVICE_SIZES = [];\n" +
        "export const DEFAULT_IMAGE_SIZES = [];\n",
    );
    const routerStubUrl = pathToFileURL(path.join(tree, "vinext-router-stub.mjs")).href;
    await writeFile(
      path.join(tree, "vinext-router-stub.mjs"),
      "// Edge identity-gate tests read the request the router received to\n" +
        "// assert that spoofed identity headers were stripped and the\n" +
        "// server-chosen identity was injected (ADR 0014).\n" +
        "export let lastRequest = null;\n" +
        "export function resetLastRequest() { lastRequest = null; }\n" +
        "export default { fetch: async (request) => { lastRequest = request; return new Response(\"handler-called\"); } };\n",
    );
    // worker/index.ts is the entry (tree-root worker.mjs); its sibling
    // modules (worker/gate.ts, worker/security-headers.ts, ...) compile to
    // tree/worker/*.mjs. All of them sit one level below the repo root in
    // source, so the same ../db and ../app rebasing applies to every file.
    const workerModuleDir = path.join(tree, "worker");
    await mkdir(workerModuleDir, { recursive: true });
    const rewriteWorker = (compiled) => compiled
      .replace(/from\s*["']\.\/([\w-]+)["']/g, (_match, name) => `from "${pathToFileURL(path.join(workerModuleDir, `${name}.mjs`)).href}"`)
      // The worker sits at tree root (worker.mjs), so its ../db/retention
      // and ../db/oidc imports (db/*.ts → db/*.mjs inside the tree) must be
      // rebased to the in-tree path; the vinext and workers imports are
      // stubbed as before.
      .replace(/from\s*["']\.\.\/db\/retention["']/g, `from "${pathToFileURL(path.join(tree, "db", "retention.mjs")).href}"`)
      .replace(/from\s*["']\.\.\/db\/oidc["']/g, `from "${pathToFileURL(path.join(tree, "db", "oidc.mjs")).href}"`)
      // The scheduled() handler also calls refreshPublicCameraTotal from
      // db/cameras (daily public_stats refresh), so the worker needs the
      // real db/cameras.mjs compiled above.
      .replace(/from\s*["']\.\.\/db\/cameras["']/g, `from "${pathToFileURL(path.join(tree, "db", "cameras.mjs")).href}"`)
      // Session-based moderator login (ADR 0003 2026-10 amendment): the gate
      // reuses the SAME real db/auth.mjs and db/users.mjs already compiled
      // into the tree for the route handlers (REAL_DB_MODULES above), and
      // the already-walkLib-compiled app/lib/csrf.mjs — real SQL/logic, not
      // a hand mock, so this suite exercises the actual session → role
      // lookup end to end.
      .replace(/from\s*["']\.\.\/db\/auth["']/g, `from "${pathToFileURL(path.join(tree, "db", "auth.mjs")).href}"`)
      .replace(/from\s*["']\.\.\/db\/users["']/g, `from "${pathToFileURL(path.join(tree, "db", "users.mjs")).href}"`)
      .replace(/from\s*["']\.\.\/app\/lib\/csrf["']/g, `from "${pathToFileURL(path.join(tree, "app", "lib", "csrf.mjs")).href}"`)
      // Same rebasing for the gate-denial page copy (worker/index.ts
      // renderGateUnavailablePage): app/lib/i18n/*.ts is already compiled
      // into the tree by walkLib above, just not at a path a bare ../
      // specifier from tree-root worker.mjs can reach.
      .replace(/from\s*["']\.\.\/app\/lib\/i18n\/common["']/g, `from "${pathToFileURL(path.join(tree, "app", "lib", "i18n", "common.mjs")).href}"`)
      .replace(/from\s*["']\.\.\/app\/lib\/i18n\/errors["']/g, `from "${pathToFileURL(path.join(tree, "app", "lib", "i18n", "errors.mjs")).href}"`)
      .replace(/from\s*["']\.\.\/app\/lib\/i18n\/types["']/g, `from "${pathToFileURL(path.join(tree, "app", "lib", "i18n", "types.mjs")).href}"`)
      .replace(/from\s*["']vinext\/server\/image-optimization["']/g, `from "${imageStubUrl}"`)
      .replace(/from\s*["']vinext\/server\/app-router-entry["']/g, `from "${routerStubUrl}"`)
      .replace(/from\s*["']vinext\/server\/request-pipeline["']/g, `from "${import.meta.resolve("vinext/server/request-pipeline")}"`)
      .replace(/from\s*["']cloudflare:workers["']/g, `from "${workersMockUrl}"`);
    const workerSourceDir = path.join(root, "worker");
    for (const name of await readdir(workerSourceDir)) {
      if (!name.endsWith(".ts") || name.endsWith(".d.ts")) continue;
      const rewritten = rewriteWorker(transpile(path.join(workerSourceDir, name)));
      const output = name === "index.ts" ? path.join(tree, "worker.mjs") : path.join(workerModuleDir, name.replace(/\.ts$/, ".mjs"));
      await writeFile(output, rewritten);
    }
  }

  return tree;
}

export function buildE2ETree() {
  if (!builtTreePromise) builtTreePromise = buildTree();
  return builtTreePromise;
}

// relativeOutput: e.g. "app/api/moderation/route.mjs"
export async function loadE2ERoute(relativeOutput) {
  const tree = await buildE2ETree();
  return import(pathToFileURL(path.join(tree, relativeOutput)).href);
}

// Load any module compiled into the same tree (cloudflare-workers.mjs,
// worker.mjs, db/cameras.mjs, app/lib/*.mjs). The cached tree is shared, so
// the module instance is the same one the route handlers imported.
export async function loadE2EModule(relativeOutput) {
  const tree = await buildE2ETree();
  return import(pathToFileURL(path.join(tree, relativeOutput)).href);
}

// The shared env object routes and db modules read live. Tests assign
// env.DB = new D1SqliteDatabase() after applying migrations.
export async function e2eEnv() {
  return (await loadE2EModule("cloudflare-workers.mjs")).env;
}

export async function cleanupE2ETree() {
  if (!builtTreePromise) return;
  const tree = await builtTreePromise;
  if (coverageTreeCleanupEnabled()) {
    await rm(tree, { recursive: true, force: true });
  }
  builtTreePromise = null;
}
