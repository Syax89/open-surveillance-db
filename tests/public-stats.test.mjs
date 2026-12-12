// Home counter: the public record total is read from a value saved once a day
// (migration 0048, public_stats), not from a COUNT on every visit.
//
// Runs the REAL database layer (db/cameras.ts) on the migrated in-memory
// database (helpers/freshness-d1.mjs). Each test wraps d1.prepare to see which
// SQL ran, so "no COUNT on a visit" is checked, not assumed.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freshRuntime } from "./helpers/freshness-d1.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DAY_1 = "2026-12-01T03:00:00.000Z";
const DAY_2 = "2026-12-02T03:00:00.000Z";

function addCameras(database, count, startAt = 1) {
  const insert = database.prepare(
    "INSERT INTO cameras (title, title_sort_key, kind, status, latitude, longitude, source, updated, created_at) VALUES (?, ?, 'Dome', 'active', 41.9, 12.49, 'Community report', ?, ?)",
  );
  for (let i = startAt; i < startAt + count; i += 1) {
    insert.run(`Camera ${i}`, `camera ${i}`, DAY_1, DAY_1);
  }
}

/** Records every SQL statement prepared on the D1 adapter while `fn` runs. */
async function recordSql(d1, fn) {
  const seen = [];
  const original = d1.prepare.bind(d1);
  d1.prepare = (sql) => {
    seen.push(sql);
    return original(sql);
  };
  try {
    return { result: await fn(), seen };
  } finally {
    d1.prepare = original;
  }
}

// The public total is the only `COUNT(*) AS total FROM cameras`; the per-record
// aggregates on the page (confirmations, community actions) also use COUNT.
const countStatements = (seen) => seen.filter((sql) => /COUNT\(\*\) AS total FROM cameras/.test(sql));

test("the home counter reads the saved total and runs no COUNT on a visit", async () => {
  const { database, d1, cameras } = await freshRuntime();
  addCameras(database, 3);
  assert.equal(await cameras.refreshPublicCameraTotal(DAY_1), 3);

  // New records arrive after the daily refresh: the counter keeps the saved
  // value until the next refresh (up to 24 h behind, as agreed).
  addCameras(database, 2, 4);
  const { result, seen } = await recordSql(d1, () =>
    cameras.listPublicCamerasPage({}, { limit: 1, offset: 0, count: "stored" }),
  );
  assert.equal(result.total, 3, "the saved total is returned, not the live count");
  assert.equal(result.records.length, 1, "the response still carries one record");
  assert.equal(countStatements(seen).length, 0, `no COUNT statement on a visit: ${JSON.stringify(countStatements(seen))}`);
});

test("the daily refresh replaces the saved total and records when it ran", async () => {
  const { database, cameras } = await freshRuntime();
  addCameras(database, 3);
  await cameras.refreshPublicCameraTotal(DAY_1);
  addCameras(database, 2, 4);
  assert.equal(await cameras.refreshPublicCameraTotal(DAY_2), 5);
  assert.equal(await cameras.readStoredPublicCameraTotal(), 5);
  const row = database.prepare("SELECT value, updated_at FROM public_stats WHERE key = ?").get(cameras.PUBLIC_CAMERAS_TOTAL_KEY);
  assert.deepEqual({ ...row }, { value: 5, updated_at: DAY_2 });
});

test("a failed refresh keeps the last saved value visible", async () => {
  const { database, d1, cameras } = await freshRuntime();
  addCameras(database, 3);
  await cameras.refreshPublicCameraTotal(DAY_1);
  addCameras(database, 2, 4);

  const original = d1.prepare.bind(d1);
  d1.prepare = (sql) => {
    if (/SELECT COUNT\(\*\) AS total FROM cameras/.test(sql)) throw new Error("simulated D1 failure");
    return original(sql);
  };
  try {
    await assert.rejects(cameras.refreshPublicCameraTotal(DAY_2), /simulated D1 failure/);
  } finally {
    d1.prepare = original;
  }

  assert.equal(await cameras.readStoredPublicCameraTotal(), 3, "the last saved total is still served");
  const row = database.prepare("SELECT updated_at FROM public_stats WHERE key = ?").get(cameras.PUBLIC_CAMERAS_TOTAL_KEY);
  assert.equal(row.updated_at, DAY_1, "the saved timestamp does not move on a failed refresh");
  const { result } = await recordSql(d1, () => cameras.listPublicCamerasPage({}, { limit: 1, offset: 0, count: "stored" }));
  assert.equal(result.total, 3);
});

test("before any refresh the first counter read counts once and saves the value", async () => {
  const { database, d1, cameras } = await freshRuntime();
  addCameras(database, 2);
  assert.equal(await cameras.readStoredPublicCameraTotal(), null, "no saved row yet");

  const first = await recordSql(d1, () => cameras.listPublicCamerasPage({}, { limit: 1, offset: 0, count: "stored" }));
  assert.equal(first.result.total, 2);
  assert.equal(countStatements(first.seen).length, 1, "exactly one COUNT on the first read");
  assert.equal(await cameras.readStoredPublicCameraTotal(), 2, "the first count is saved");

  addCameras(database, 1, 3);
  const second = await recordSql(d1, () => cameras.listPublicCamerasPage({}, { limit: 1, offset: 0, count: "stored" }));
  assert.equal(second.result.total, 2, "later reads use the saved value");
  assert.equal(countStatements(second.seen).length, 0);
});

test("the seed never overwrites a value saved by a refresh in the meantime", async () => {
  const { database, d1, cameras } = await freshRuntime();
  addCameras(database, 2);
  // No saved row yet. Between the read's COUNT and its seed insert, the daily
  // refresh writes 9: the seed must not replace that fresher value.
  const original = d1.prepare.bind(d1);
  d1.prepare = (sql) => {
    if (/INSERT INTO public_stats/.test(sql) && /DO NOTHING/.test(sql)) {
      database.prepare("INSERT INTO public_stats (key, value, updated_at) VALUES (?, 9, ?)").run(cameras.PUBLIC_CAMERAS_TOTAL_KEY, DAY_2);
    }
    return original(sql);
  };
  try {
    const page = await cameras.listPublicCamerasPage({}, { limit: 1, offset: 0, count: "stored" });
    assert.equal(page.total, 2, "this read answers with its own count");
  } finally {
    d1.prepare = original;
  }
  assert.equal(await cameras.readStoredPublicCameraTotal(), 9, "the refreshed value survives the seed");
});

test("the saved total counts only public records (pending, rejected and out-of-review records are excluded)", async () => {
  const { database, cameras } = await freshRuntime();
  addCameras(database, 2); // active, no review date: public
  const insert = database.prepare(
    "INSERT INTO cameras (title, title_sort_key, kind, status, latitude, longitude, source, updated, created_at, review_due_at) VALUES (?, ?, 'Dome', ?, 41.9, 12.49, 'Community report', ?, ?, ?)",
  );
  insert.run("Pending", "pending", "pending", DAY_1, DAY_1, null);
  insert.run("Rejected", "rejected", "rejected", DAY_1, DAY_1, null);
  insert.run("Overdue", "overdue", "active", DAY_1, DAY_1, "2026-11-01T00:00:00.000Z"); // review window closed before DAY_1
  assert.equal(await cameras.refreshPublicCameraTotal(DAY_1), 2, "only the two public active records are saved");
  assert.equal(await cameras.readStoredPublicCameraTotal(), 2);
});

test("filtered queries, the walk and default reads keep the exact live total", async () => {
  const { database, cameras } = await freshRuntime();
  addCameras(database, 5);
  await cameras.refreshPublicCameraTotal(DAY_1);
  database.prepare("UPDATE public_stats SET value = 1 WHERE key = ?").run(cameras.PUBLIC_CAMERAS_TOTAL_KEY);
  database.prepare("UPDATE cameras SET kind = 'Bullet' WHERE id = 1").run();

  // A filtered counter read never takes the saved value.
  const filtered = await cameras.listPublicCamerasPage({ kind: "Dome" }, { limit: 1, offset: 0, count: "stored" });
  assert.equal(filtered.total, 4, "filtered total is exact");

  // The directory walk (default count) and count=false never read the saved value.
  const walk = await cameras.listPublicCamerasPage({}, { limit: 2, offset: 0 });
  assert.equal(walk.total, 5, "the walk's total is exact, so it cannot stop early");
  assert.equal(walk.nextOffset, 2);
  const noCount = await cameras.listPublicCamerasPage({}, { limit: 2, offset: 0, count: false });
  assert.equal(noCount.total, null, "count=false still answers total: null");
  assert.equal(noCount.nextOffset, 2);
});

test("the 03:00 UTC cron refreshes the saved total", async () => {
  const source = await readFile(path.join(root, "worker", "index.ts"), "utf8");
  const scheduled = source.slice(source.indexOf("async scheduled("), source.indexOf("export default worker"));
  assert.match(scheduled, /refreshPublicCameraTotal\(\)/, "the scheduled handler saves the public total");
  assert.match(scheduled, /WARMUP_CRON\) \{\s*return;/, "the every-minute keep-warm tick still returns early");
});
