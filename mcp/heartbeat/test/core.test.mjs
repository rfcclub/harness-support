import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../lib/core.mjs";

const tmp = () => mkdtemp(join(tmpdir(), "heartbeat-"));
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
