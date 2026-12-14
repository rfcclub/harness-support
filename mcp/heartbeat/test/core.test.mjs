import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../lib/core.mjs";

const tmp = () => mkdtemp(join(tmpdir(), "heartbeat-"));
const CORE = new URL("../lib/core.mjs", import.meta.url).href;

// Several sessions load one server each and share a home, so these run in separate processes.
const inProcesses = (count, body) => Promise.all(Array.from({ length: count }, (_, i) =>
  promisify(execFile)(process.execPath, ["--input-type=module", "-e",
    `import * as core from ${JSON.stringify(CORE)}; const i = ${i}; ${body}`])));

test("processes sharing a home lose no queued task", async () => {
  const home = await tmp();
  await inProcesses(8, `for (let n = 0; n < 10; n++) await core.enqueue(${JSON.stringify(home)}, i + "-" + n);`);
  assert.equal((await core.listQueue(home)).length, 80);
});

test("processes sharing a home hand each task out once", async () => {
  const home = await tmp();
  for (let n = 0; n < 40; n++) await core.enqueue(home, "task-" + n);
  const runs = await inProcesses(8, `let t; while ((t = await core.dequeue(${JSON.stringify(home)}))) console.log(t);`);
  const taken = runs.flatMap((r) => r.stdout.split("\n").filter(Boolean));
  assert.equal(taken.length, 40);
  assert.equal(new Set(taken).size, 40);
});
const cfg = (over = {}) => ({ ...core.DEFAULT_CONFIG, promptFile: "/nonexistent", ...over });
const MIN = 60_000;

test("isDue: waits for the start delay, then fires once per interval", () => {
  const c = cfg({ intervalMinutes: 60, startDelayMinutes: 5 });
  assert.equal(core.isDue({ now: 4 * MIN, startedAt: 0, lastFireAt: null, pendingSince: null, cfg: c }), false);
  assert.equal(core.isDue({ now: 5 * MIN, startedAt: 0, lastFireAt: null, pendingSince: null, cfg: c }), true);
  assert.equal(core.isDue({ now: 70 * MIN, startedAt: 0, lastFireAt: 20 * MIN, pendingSince: null, cfg: c }), false);
  assert.equal(core.isDue({ now: 80 * MIN, startedAt: 0, lastFireAt: 20 * MIN, pendingSince: null, cfg: c }), true);
});

test("isDue: a tick at time zero counts as a tick", () => {
  const c = cfg({ intervalMinutes: 60, startDelayMinutes: 0 });
  assert.equal(core.isDue({ now: 30 * MIN, startedAt: 0, lastFireAt: 0, pendingSince: null, cfg: c }), false);
  assert.equal(core.isDue({ now: 30 * MIN, startedAt: 0, lastFireAt: null, pendingSince: 0, cfg: c }), false);
});

test("isDue: a pending tick blocks another for one interval; disabled never fires", () => {
  const c = cfg({ intervalMinutes: 60, startDelayMinutes: 0 });
  assert.equal(core.isDue({ now: 200 * MIN, startedAt: 0, lastFireAt: 0, pendingSince: 150 * MIN, cfg: c }), false);
  assert.equal(core.isDue({ now: 211 * MIN, startedAt: 0, lastFireAt: 0, pendingSince: 150 * MIN, cfg: c }), true);
  assert.equal(core.isDue({ now: 999 * MIN, startedAt: 0, lastFireAt: null, pendingSince: null, cfg: cfg({ enabled: false }) }), false);
});

test("readConfig: defaults, valid overrides and invalid values", async () => {
  const home = await tmp();
  assert.deepEqual(await core.readConfig(home), { enabled: true, intervalMinutes: 60, startDelayMinutes: 5, promptFile: join(home, "prompt.md"), onlyIn: null });
  await writeFile(join(home, "config.json"), JSON.stringify({ intervalMinutes: 15, startDelayMinutes: 0, enabled: false, promptFile: "/x/p.md" }));
  assert.deepEqual(await core.readConfig(home), { enabled: false, intervalMinutes: 15, startDelayMinutes: 0, promptFile: "/x/p.md", onlyIn: null });
  await writeFile(join(home, "config.json"), JSON.stringify({ intervalMinutes: -3, startDelayMinutes: "x" }));
  const bad = await core.readConfig(home);
  assert.equal(bad.intervalMinutes, 60);
  assert.equal(bad.startDelayMinutes, 5);
  await writeFile(join(home, "config.json"), "not json");
  assert.equal((await core.readConfig(home)).intervalMinutes, 60);
});

test("allowedHere: unset allows every directory; set allows only those roots and their children", () => {
  assert.equal(core.allowedHere(cfg(), "/any/where"), true);
  const c = cfg({ onlyIn: ["/w/project/"] });
  assert.equal(core.allowedHere(c, "/w/project"), true);
  assert.equal(core.allowedHere(c, "/w/project/sub"), true);
  assert.equal(core.allowedHere(c, "/w/project-other"), false);
  assert.equal(core.allowedHere(c, "/w"), false);
});

test("readPrompt: the prompt file when it has text, else the default", async () => {
  const home = await tmp();
  const c = await core.readConfig(home);
  assert.equal(await core.readPrompt(c), core.DEFAULT_PROMPT);
  await writeFile(c.promptFile, "   \n");
  assert.equal(await core.readPrompt(c), core.DEFAULT_PROMPT);
  await writeFile(c.promptFile, "check the queue\n");
  assert.equal(await core.readPrompt(c), "check the queue");
});

test("queue: first in, first out; clear empties it; an old-format file still loads", async () => {
  const home = await tmp();
  assert.equal(await core.dequeue(home), null);
  await core.enqueue(home, "a");
  await core.enqueue(home, "b");
  assert.deepEqual(await core.listQueue(home), ["a", "b"]);
  assert.equal(await core.dequeue(home), "a");
  await core.clearQueue(home);
  assert.deepEqual(await core.listQueue(home), []);
  await writeFile(join(home, "queue.json"), JSON.stringify([{ task: "old", enqueued_at: "2026-01-01T00:00:00Z" }]));
  assert.equal(await core.dequeue(home), "old");
});

test("log: one line per entry under the dated path", async () => {
  const home = await tmp();
  const day = new Date(2026, 0, 2, 3, 4, 5);
  await core.appendLog(home, "first\nentry", day);
  await core.appendLog(home, "second", day);
  const log = await readFile(core.logPath(home, day), "utf8");
  assert.match(core.logPath(home, day), /logs\/2026\/01\/2026-01-02\.md$/);
  assert.equal(log.trim().split("\n").length, 2);
  assert.match(log, /\] first entry$/m);
});

test("state: a patch merges with what is stored", async () => {
  const home = await tmp();
  await core.writeState(home, { mode: "active" });
  await core.writeState(home, { last_tick: "t" });
  assert.deepEqual(await core.readState(home), { mode: "active", sleep_until: null, last_tick: "t" });
});

test("queue: concurrent enqueues and state patches lose nothing", async () => {
  const home = await tmp();
  await Promise.all(Array.from({ length: 20 }, (_, i) => core.enqueue(home, `t${i}`)));
  assert.equal((await core.listQueue(home)).length, 20);
  await Promise.all([core.writeState(home, { mode: "active" }), core.writeState(home, { last_tick: "t" })]);
  assert.deepEqual(await core.readState(home), { mode: "active", sleep_until: null, last_tick: "t" });
});

test("queue: a task with not_before waits its turn without blocking due tasks", async () => {
  const home = await tmp();
  const later = new Date(10_000).toISOString();
  await core.enqueue(home, "later", { notBefore: later });
  await core.enqueue(home, "now");
  assert.equal(await core.dequeue(home, 5_000), "now");
  assert.equal(await core.dequeue(home, 5_000), null);
  assert.deepEqual(await core.queueWaiting(home, 5_000), { waiting: 1, next_due: later });
  assert.equal(await core.dequeue(home, 10_000), "later");
  await assert.rejects(core.enqueue(home, "bad", { notBefore: "tomorrow-ish" }), /not_before/);
});

test("queue: front puts a task first; one task can be removed by id", async () => {
  const home = await tmp();
  const a = await core.enqueue(home, "a");
  await core.enqueue(home, "b");
  await core.enqueue(home, "urgent", { front: true });
  assert.deepEqual(await core.listQueue(home), ["urgent", "a", "b"]);
  assert.equal(await core.removeTask(home, a.id), true);
  assert.equal(await core.removeTask(home, a.id), false);
  assert.deepEqual(await core.listQueue(home), ["urgent", "b"]);
});

test("queue: items written without an id get a stable one", async () => {
  const home = await tmp();
  await writeFile(join(home, "queue.json"), JSON.stringify([{ task: "old", enqueued_at: "2026-01-01T00:00:00Z" }]));
  const [first] = await core.listItems(home);
  assert.match(first.id, /^[0-9a-f]{8}$/);
  assert.equal((await core.listItems(home))[0].id, first.id);
  assert.equal(await core.removeTask(home, first.id), true);
});

test("queue: an empty or null id is replaced, not kept", async () => {
  const home = await tmp();
  await writeFile(join(home, "queue.json"), JSON.stringify([{ id: "", task: "a", enqueued_at: "x" }, { id: null, task: "b", enqueued_at: "x" }]));
  for (const item of await core.listItems(home)) assert.match(item.id, /^[0-9a-f]{8}$/);
});

test("wake: a sleep requested first wins over a wake claim, and a due claim is taken once", async () => {
  const home = await tmp();
  const cfg = { enabled: true, intervalMinutes: 60, startDelayMinutes: 0 };
  const [, claimed] = await Promise.all([core.sleepFor(home, 30), core.claimWake(home, { startedAt: 0, cfg })]);
  assert.equal(claimed, false);
  await core.sleepFor(home, 0);
  const twice = await Promise.all([core.claimWake(home, { startedAt: 0, cfg }), core.claimWake(home, { startedAt: 0, cfg })]);
  assert.deepEqual(twice, [true, false]);
});

test("sleep: sets and clears sleep_until", async () => {
  const home = await tmp();
  await core.sleepFor(home, 30, 0);
  const state = await core.readState(home);
  assert.equal(state.sleep_until, new Date(30 * 60_000).toISOString());
  assert.equal(core.isAsleep(state, 29 * 60_000), true);
  assert.equal(core.isAsleep(state, 30 * 60_000), false);
  await core.sleepFor(home, 0, 0);
  assert.equal((await core.readState(home)).sleep_until, null);
});
