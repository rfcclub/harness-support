import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile, mkdir, readdir, rm, utimes, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
// ---- the shared-home lock ----
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const old = new Date("2020-01-01T00:00:00Z");
const age = (path) => utimes(path, old, old);
const exists = (path) => access(path).then(() => true, () => false);

async function withTimings(patch, fn) {
  const before = { ...core.lockTimings };
  Object.assign(core.lockTimings, patch);
  try {
    return await fn();
  } finally {
    Object.assign(core.lockTimings, before);
  }
}

// A wait that never ends must fail the test, not hang the run.
const within = (ms, promise) => Promise.race([
  promise,
  sleep(ms).then(() => { throw new Error("still waiting after " + ms + " ms"); }),
]);

test("a stale lock that cannot be removed ends the wait with an error", async () => {
  const home = await tmp();
  await mkdir(join(home, ".lock", "nested"), { recursive: true });
  await age(join(home, ".lock", "nested"));
  await age(join(home, ".lock"));
  try {
    await withTimings({ staleMs: 100, waitMs: 300 }, () =>
      assert.rejects(within(3000, core.enqueue(home, "a")), /stayed locked/));
  } finally {
    await rm(join(home, ".lock"), { recursive: true, force: true });
  }
});

test("a stale lock left by a killed holder is taken over, whatever it contains", async () => {
  for (const leave of [
    async (lock) => { await mkdir(lock); },
    async (lock) => { await mkdir(lock); await writeFile(join(lock, "x"), ""); await age(join(lock, "x")); },
    async (lock) => { await writeFile(lock, ""); },
  ]) {
    const home = await tmp();
    await leave(join(home, ".lock"));
    await age(join(home, ".lock"));
    await withTimings({ staleMs: 100, waitMs: 1000 }, () => within(3000, core.enqueue(home, "a")));
    assert.deepEqual(await core.listQueue(home), ["a"]);
  }
});

test("a fresh empty lock (a holder on the previous code) is waited for, not taken", async () => {
  const home = await tmp();
  const lock = join(home, ".lock");
  await mkdir(lock);
  await withTimings({ staleMs: 400, waitMs: 3000 }, async () => {
    const started = Date.now();
    await within(5000, core.enqueue(home, "a"));
    assert.ok(Date.now() - started >= 300, "took the lock at once");
  });
  assert.deepEqual(await core.listQueue(home), ["a"]);
});

test("a later lock user removes the aside directory of a killed waiter, not a live one's", async () => {
  const home = await tmp();
  const dead = join(home, ".lock.dead");
  const live = join(home, ".lock.live");
  await mkdir(dead);
  await writeFile(join(dead, "dead"), "");
  await age(join(dead, "dead"));
  await mkdir(live);
  await writeFile(join(live, "live"), "");
  await core.enqueue(home, "a");
  const names = await readdir(home);
  assert.ok(!names.includes(".lock.dead"));
  assert.ok(names.includes(".lock.live"));
});

test("a holder that runs past the stale age keeps its lock", async () => {
  const home = await tmp();
  await withTimings({ staleMs: 200, waitMs: 3000 }, async () => {
    const order = [];
    const slow = core.withLock(home, async () => {
      order.push("slow in");
      await sleep(700);
      order.push("slow out");
    });
    while (!order.length) await sleep(5);
    const next = core.withLock(home, async () => order.push("next in"));
    await Promise.all([slow, next]);
    assert.deepEqual(order, ["slow in", "slow out", "next in"]);
  });
  assert.equal(await exists(join(home, ".lock")), false);
});

test("releasing leaves a lock that someone else now holds", async () => {
  const home = await tmp();
  const lock = join(home, ".lock");
  await core.withLock(home, async () => {
    await rm(lock, { recursive: true, force: true });
    // An empty directory is what rmdir alone would remove.
    await mkdir(lock);
  });
  assert.equal(await exists(lock), true);
});

test("processes that find the same stale lock still take it in turn", async () => {
  const home = await tmp();
  for (let round = 0; round < 5; round++) {
    await mkdir(join(home, ".lock"));
    await writeFile(join(home, ".lock", "dead"), "");
    await age(join(home, ".lock", "dead"));
    await age(join(home, ".lock"));
    await inProcesses(8, `await core.enqueue(${JSON.stringify(home)}, "r${round}-" + i);`);
  }
  assert.equal((await core.listQueue(home)).length, 40);
  assert.deepEqual((await readdir(home)).filter((name) => name.startsWith(".lock")), []);
});

test("relative links in the README lead somewhere", async () => {
  const readme = fileURLToPath(new URL("../README.md", import.meta.url));
  const links = [...(await readFile(readme, "utf8")).matchAll(/\]\((?!https?:|#)([^)]+)\)/g)].map((m) => m[1]);
  assert.ok(links.length > 0);
  const dead = [];
  for (const link of links) if (!(await exists(resolve(dirname(readme), link)))) dead.push(link);
  assert.deepEqual(dead, []);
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

test("a holder whose lock was taken over while it was blocked cannot write", async () => {
  const home = await tmp();
  const lock = join(home, ".lock");
  await assert.doesNotReject(core.assertHeld());
  await withTimings({ staleMs: 200, waitMs: 3000 }, async () => {
    await core.withLock(home, async () => {
      await assert.doesNotReject(core.assertHeld());
      const [file] = await readdir(lock);
      // Stale and not yet broken: what a blocked holder finds on waking.
      await age(join(lock, file));
      await assert.rejects(core.assertHeld(), /lock was lost/);
      // Broken and taken: its file is gone.
      await rm(lock, { recursive: true, force: true });
      await assert.rejects(core.assertHeld(), /lock was lost/);
    });
  });
});

test("log file name uses the same UTC date as the entry stamp", async () => {
  const home = await tmp();
  const at = new Date("2026-01-02T02:00:00Z");
  await core.appendLog(home, "x", at);
  assert.ok(core.logPath(home, at).endsWith("2026-01-02.md"));
  assert.match(await core.readLog(home, at), /^- \[2026-01-02T02:00:00\.000Z\] x/);
});
