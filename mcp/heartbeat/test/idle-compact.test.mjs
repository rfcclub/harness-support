import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import * as ic from "../lib/idle-compact.mjs";

const MIN = 60_000;
const NOW = Date.parse("2026-12-31T20:00:00Z");

test("idleCompactDue: disabled, not idle, recent, daily budget, due", () => {
  assert.deepEqual(ic.idleCompactDue({ now: NOW, enabled: false }), { due: false, why: "disabled" });
  // active 10 minutes ago, window 60 min -> not idle yet
  assert.deepEqual(ic.idleCompactDue({ now: NOW, lastActivityAt: NOW - 10 * MIN, idleMinutes: 60 }), { due: false, why: "not-idle" });
  // active 61 minutes ago -> due
  assert.deepEqual(ic.idleCompactDue({ now: NOW, lastActivityAt: NOW - 61 * MIN, idleMinutes: 60 }), { due: true, why: "due" });
  // compacted 30 min ago -> recent
  assert.deepEqual(ic.idleCompactDue({ now: NOW, lastActivityAt: NOW - 120 * MIN, lastCompactAt: NOW - 30 * MIN, idleMinutes: 60 }), { due: false, why: "recent" });
  // daily cap spent
  assert.deepEqual(ic.idleCompactDue({ now: NOW, lastActivityAt: NOW - 120 * MIN, compactsToday: 4, maxPerDay: 4, idleMinutes: 60 }), { due: false, why: "daily-budget" });
  // never active (null) -> idle since start, due
  assert.deepEqual(ic.idleCompactDue({ now: NOW, lastActivityAt: null, idleMinutes: 60 }), { due: true, why: "due" });
  // idle window 0 or negative disables
  assert.deepEqual(ic.idleCompactDue({ now: NOW, lastActivityAt: null, idleMinutes: 0 }), { due: false, why: "disabled" });
});

test("hasEnoughContext: threshold", () => {
  assert.equal(ic.hasEnoughContext({ tokens: 19_999 }), false);
  assert.equal(ic.hasEnoughContext({ tokens: 20_000 }), true);
  assert.equal(ic.hasEnoughContext({ tokens: 50_000, minTokens: 100_000 }), false);
  assert.equal(ic.hasEnoughContext({ tokens: Number.NaN }), false);
});

test("compactRuntime posts to /rt/<id>/compact with the bearer token and reports status", async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  try {
    const result = await ic.compactRuntime({ serveUrl: `http://127.0.0.1:${port}`, runtimeId: "r1", token: "tok-1" });
    assert.deepEqual(result, { ok: true, status: 200, body: '{"ok":true}' });
    assert.deepEqual(seen, [{ method: "POST", url: "/rt/r1/compact", auth: "Bearer tok-1", body: "{}" }]);
  } finally {
    server.close();
  }
});

test("compactRuntime reports a 404 build as ok:false rather than throwing", async () => {
  const server = createServer((req, res) => { res.writeHead(404); res.end("not found"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  try {
    const result = await ic.compactRuntime({ serveUrl: `http://127.0.0.1:${port}`, token: "t" });
    assert.equal(result.ok, false);
    assert.equal(result.status, 404);
  } finally {
    server.close();
  }
});

test("compactRuntime requires serveUrl and token", async () => {
  await assert.rejects(() => ic.compactRuntime({ token: "t" }), /serveUrl is required/);
  await assert.rejects(() => ic.compactRuntime({ serveUrl: "http://127.0.0.1:1" }), /token is required/);
});

test("readLastActivity reads lastTickAt (ISO) or last_activity_at (epoch ms) and returns null otherwise", async () => {
  const { writeFile, mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "idle-activity-"));
  const iso = join(dir, "iso.json");
  await writeFile(iso, JSON.stringify({ lastTickAt: "2026-12-31T20:00:00.000Z" }));
  assert.equal(await ic.readLastActivity(iso), Date.parse("2026-12-31T20:00:00.000Z"));
  const epoch = join(dir, "epoch.json");
  await writeFile(epoch, JSON.stringify({ last_activity_at: 1798747200000 }));
  assert.equal(await ic.readLastActivity(epoch), 1798747200000);
  const bad = join(dir, "bad.json");
  await writeFile(bad, "not json");
  assert.equal(await ic.readLastActivity(bad), null);
  assert.equal(await ic.readLastActivity(join(dir, "missing.json")), null);
  assert.equal(await ic.readLastActivity(""), null);
});
