import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "server.mjs");

function start(env = {}) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const messages = [];
  const waiters = [];
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      messages.push(msg);
      for (const w of [...waiters]) if (w.match(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
    }
  });
  const waitFor = (match, ms = 3000) => new Promise((resolve, reject) => {
    const found = messages.find(match);
    if (found) return resolve(found);
    const t = setTimeout(() => reject(new Error("timed out")), ms);
    waiters.push({ match, resolve: (m) => { clearTimeout(t); resolve(m); } });
  });
  let nextId = 1;
  const call = async (method, params) => {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return waitFor((m) => m.id === id);
  };
  const tool = async (name, args = {}) => {
    const res = await call("tools/call", { name, arguments: args });
    return { ...res.result, value: res.result?.content?.[0]?.text };
  };
  const stop = () => new Promise((resolve) => { child.on("exit", resolve); child.stdin.end(); });
  return { call, tool, messages, waitFor, stop };
}

const tmp = () => mkdtemp(join(tmpdir(), "heartbeat-srv-"));

test("initialize and tools/list name every heartbeat tool", async () => {
  const s = start({ HEARTBEAT_HOME: await tmp() });
  const init = await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  assert.equal(init.result.serverInfo.name, "heartbeat");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  const list = await s.call("tools/list", {});
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), [
    "heartbeat_clear_queue", "heartbeat_compact", "heartbeat_enqueue", "heartbeat_log", "heartbeat_prompt",
    "heartbeat_read_log", "heartbeat_recall", "heartbeat_remove", "heartbeat_sleep", "heartbeat_status",
    "heartbeat_tick", "proactive_check", "proactive_look", "proactive_mark_pushed", "proactive_quiet", "proactive_spool",
    "proactive_spool_list",
  ]);
  assert.equal((await s.call("nope", {})).error.code, -32601);
  await s.stop();
});

test("enqueue, tick, log and status round trip", async () => {
  const home = await tmp();
  const s = start({ HEARTBEAT_HOME: home });
  await s.tool("heartbeat_enqueue", { task: "review the queue" });
  assert.deepEqual(JSON.parse((await s.tool("heartbeat_tick")).value), { status: "task", task: "review the queue" });
  assert.deepEqual(JSON.parse((await s.tool("heartbeat_tick")).value), { status: "idle" });
  await s.tool("heartbeat_log", { entry: "did a thing" });
  assert.match((await s.tool("heartbeat_read_log")).value, /did a thing/);
  const status = JSON.parse((await s.tool("heartbeat_status")).value);
  assert.equal(status.state.mode, "idle");
  assert.deepEqual(status.queue, []);
  assert.equal(status.config.intervalMinutes, 60);
  const bad = await s.tool("heartbeat_enqueue", { task: "  " });
  assert.equal(bad.isError, true);
  await s.stop();
});

test("heartbeat_prompt serves the prompt file", async () => {
  const home = await tmp();
  await writeFile(join(home, "prompt.md"), "do the one most valuable thing");
  const s = start({ HEARTBEAT_HOME: home });
  assert.equal((await s.tool("heartbeat_prompt")).value, "do the one most valuable thing");
  await s.stop();
});

test("heartbeat_recall runs the configured argv with the query last, and reports when unconfigured", async () => {
  const home = await tmp();
  const s1 = start({ HEARTBEAT_HOME: home, HEARTBEAT_RECALL_ARGV: "" });
  assert.deepEqual(JSON.parse((await s1.tool("heartbeat_recall", { query: "q" })).value), { status: "unconfigured" });
  await s1.stop();
  const argv = JSON.stringify([process.execPath, "-e", "console.log('recalled:' + process.argv.at(-1))"]);
  const s2 = start({ HEARTBEAT_HOME: home, HEARTBEAT_RECALL_ARGV: argv });
  assert.deepEqual(JSON.parse((await s2.tool("heartbeat_recall", { query: "open work" })).value), { status: "ok", output: "recalled:open work" });
  await s2.stop();
});

test("wake: sends one notification with the prompt when due, and not again within the interval", async () => {
  const home = await tmp();
  await writeFile(join(home, "config.json"), JSON.stringify({ intervalMinutes: 60, startDelayMinutes: 0 }));
  await writeFile(join(home, "prompt.md"), "tick text");
  const s = start({ HEARTBEAT_HOME: home, HEARTBEAT_WAKE_METHOD: "host/user-input", HEARTBEAT_WAKE_CHECK_MS: "50" });
  const wake = await s.waitFor((m) => m.method === "host/user-input");
  assert.deepEqual(wake.params, { text: "tick text" });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(s.messages.filter((m) => m.method === "host/user-input").length, 1);
  await s.stop();
  const state = JSON.parse(await readFile(join(home, "state.json"), "utf8"));
  assert.ok(state.wake_last_fire_at);
  // A restart inside the interval does not fire again.
  const s2 = start({ HEARTBEAT_HOME: home, HEARTBEAT_WAKE_METHOD: "host/user-input", HEARTBEAT_WAKE_CHECK_MS: "50" });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(s2.messages.filter((m) => m.method === "host/user-input").length, 0);
  await s2.stop();
});

test("no wake method: no notification is ever sent", async () => {
  const home = await tmp();
  await writeFile(join(home, "config.json"), JSON.stringify({ startDelayMinutes: 0 }));
  const s = start({ HEARTBEAT_HOME: home, HEARTBEAT_WAKE_METHOD: "", HEARTBEAT_WAKE_CHECK_MS: "50" });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(s.messages.filter((m) => m.method).length, 0);
  await s.stop();
});

test("not_before, remove and sleep over the wire", async () => {
  const home = await tmp();
  const s = start({ HEARTBEAT_HOME: home });
  const due = new Date(Date.now() + 3_600_000).toISOString();
  const added = JSON.parse((await s.tool("heartbeat_enqueue", { task: "later", not_before: due })).value);
  assert.deepEqual(JSON.parse((await s.tool("heartbeat_tick")).value), { status: "idle", waiting: 1, next_due: due });
  assert.deepEqual(JSON.parse((await s.tool("heartbeat_remove", { id: added.id })).value), { removed: true });
  assert.deepEqual(JSON.parse((await s.tool("heartbeat_tick")).value), { status: "idle" });
  const slept = JSON.parse((await s.tool("heartbeat_sleep", { minutes: 45 })).value);
  assert.ok(Date.parse(slept.sleep_until) > Date.now());
  assert.equal((await s.tool("heartbeat_sleep", { minutes: -1 })).isError, true);
  await s.stop();
});

test("wake: nothing is sent while asleep, and a negative check interval falls back", async () => {
  const home = await tmp();
  await writeFile(join(home, "config.json"), JSON.stringify({ startDelayMinutes: 0 }));
  await writeFile(join(home, "state.json"), JSON.stringify({ sleep_until: new Date(Date.now() + 3_600_000).toISOString() }));
  const s = start({ HEARTBEAT_HOME: home, HEARTBEAT_WAKE_METHOD: "test/wake", HEARTBEAT_WAKE_CHECK_MS: "20" });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(s.messages.some((m) => m.method === "test/wake"), false);
  await s.stop();
  // With no start delay a tick is due at once, so a check interval of about
  // 1 ms (what a negative value used to give) would send within the wait.
  const other = await tmp();
  await writeFile(join(other, "config.json"), JSON.stringify({ startDelayMinutes: 0 }));
  const n = start({ HEARTBEAT_HOME: other, HEARTBEAT_WAKE_METHOD: "test/wake", HEARTBEAT_WAKE_CHECK_MS: "-5" });
  await n.call("ping", {});
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(n.messages.some((m) => m.method === "test/wake"), false);
  await n.stop();
});

test("heartbeat_compact: idle compaction reports when disabled, unconfigured, or due and posts to the serve runtime", async () => {
  const http = await import("node:http");
  const home = await tmp();
  // Disabled by default: not due.
  const s = start({ HEARTBEAT_HOME: home });
  const off = JSON.parse((await s.tool("heartbeat_compact", { last_activity_at: Date.now() - 3 * 3_600_000 })).value);
  assert.equal(off.compacted, false);
  assert.equal(off.why, "disabled");
  await s.stop();

  // Enabled with an idle window elapsed, but no serve URL configured yet.
  await writeFile(join(home, "config.json"), JSON.stringify({ idleCompact: { enabled: true, idleMinutes: 60 } }));
  const s2 = start({ HEARTBEAT_HOME: home });
  const noUrl = JSON.parse((await s2.tool("heartbeat_compact", { last_activity_at: Date.now() - 3 * 3_600_000 })).value);
  assert.equal(noUrl.compacted, false);
  assert.equal(noUrl.why, "unconfigured");
  await s2.stop();

  // A stand-in serve runtime answers POST /rt/r1/compact.
  let hits = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url, auth: req.headers.authorization }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  try {
    const tokenFile = join(home, "serve-token");
    await writeFile(tokenFile, "tok-abc\n");
    await writeFile(join(home, "config.json"), JSON.stringify({
      idleCompact: { enabled: true, idleMinutes: 60, serveUrl: `http://127.0.0.1:${port}`, tokenFile },
    }));
    const s3 = start({ HEARTBEAT_HOME: home });
    const due = JSON.parse((await s3.tool("heartbeat_compact", { last_activity_at: Date.now() - 3 * 3_600_000 })).value);
    assert.equal(due.compacted, true);
    assert.equal(due.status, 200);
    assert.equal(hits, 1);
    // Right after a compaction the next call is held back by the "recent" window.
    const again = JSON.parse((await s3.tool("heartbeat_compact", { last_activity_at: Date.now() - 3 * 3_600_000 })).value);
    assert.equal(again.compacted, false);
    assert.equal(again.why, "recent");
    assert.equal(hits, 1);
    await s3.stop();
  } finally {
    server.close();
  }
});
