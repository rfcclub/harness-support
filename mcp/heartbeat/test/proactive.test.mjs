import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "../lib/proactive.mjs";

const tmp = () => mkdtemp(join(tmpdir(), "heartbeat-proactive-"));

// 2026-12-26 10:00 UTC = 600 minutes into the day.
const TEN_UTC = Date.parse("2026-12-26T10:00:00Z");
// 2026-12-26 22:00 UTC = 1320 minutes, outside the default 09:00-21:30 window.
const TWENTYTWO_UTC = Date.parse("2026-12-26T22:00:00Z");

test("allowed hours: inside, before open, after close, and a window that wraps midnight", () => {
  assert.equal(p.inAllowedHours(TEN_UTC, p.DEFAULT_HOURS, "UTC"), true);
  assert.equal(p.inAllowedHours(Date.parse("2026-12-26T08:59:00Z"), p.DEFAULT_HOURS, "UTC"), false);
  assert.equal(p.inAllowedHours(TWENTYTWO_UTC, p.DEFAULT_HOURS, "UTC"), false);
  // 22:00 to 06:00 wraps past midnight.
  const night = { start: 22 * 60, end: 6 * 60 };
  assert.equal(p.inAllowedHours(TWENTYTWO_UTC, night, "UTC"), true);
  assert.equal(p.inAllowedHours(Date.parse("2026-12-26T03:00:00Z"), night, "UTC"), true);
  assert.equal(p.inAllowedHours(TEN_UTC, night, "UTC"), false);
});

test("gate: expiry, changed source, already handled, outside hours, inside hours", () => {
  const now = TEN_UTC;
  assert.equal(p.gateDecision({ id: "a", expiresAt: "2026-12-26T09:00:00Z" }, now, {}), "expire");
  assert.equal(p.gateDecision({ id: "a", sourceState: "old" }, now, { sourceState: "new" }), "expire");
  assert.equal(p.gateDecision({ id: "a" }, now, { alreadyHandled: true }), "drop");
  assert.equal(p.gateDecision({ id: "a" }, TWENTYTWO_UTC, {}), "wait");
  assert.equal(p.gateDecision({ id: "a" }, now, {}), "push");
});

test("claim: one per proposal, one per fact, own work only", () => {
  const proposal = { id: "p1", agent: "agent-a", factKey: "f1" };
  assert.equal(p.claimRefusal([], proposal, "agent-a"), null);
  assert.equal(p.claimRefusal([], proposal, "agent-b"), "foreign");
  assert.equal(p.claimRefusal([{ id: "p1", factKey: "f1" }], proposal, "agent-a"), "duplicate");
  assert.equal(p.claimRefusal([{ id: "p9", factKey: "f1" }], proposal, "agent-a"), "duplicate");
  assert.equal(p.claimRefusal([{ id: "p9", factKey: "f2" }], proposal, "agent-a"), null);
});

test("spool: a proposal at 22:00 waits, a duplicate is pushed once, a changed source is dropped", async () => {
  const home = await tmp();
  const proposal = {
    id: "p1",
    agent: "agent-a",
    kind: "report",
    title: "a change",
    sourceState: "state-1",
    createdAt: "2026-12-26T09:00:00Z",
  };
  await p.spoolProposal(home, proposal);
  assert.equal((await p.listSpool(home)).length, 1);

  // Outside hours: held, not delivered.
  const waited = await p.checkProposal(home, "p1", { agent: "agent-a", now: TWENTYTWO_UTC });
  assert.equal(waited.decision, "wait");
  assert.equal((await p.listSpool(home)).length, 1);
  assert.equal((await p.readLedger(home)).at(-1).decision, "wait");

  // Inside hours, source state unchanged: pushed.
  const pushed = await p.checkProposal(home, "p1", { agent: "agent-a", now: TEN_UTC, sourceState: "state-1" });
  assert.equal(pushed.decision, "push");
  assert.equal(pushed.proposal.id, "p1");
  await p.markPushed(home, "p1", { agent: "agent-a", now: TEN_UTC });
  assert.equal((await p.listSpool(home)).length, 0);

  // The same fact again: refused by the ledger, even with a new id.
  await p.spoolProposal(home, { ...proposal, id: "p2" });
  const duplicate = await p.checkProposal(home, "p2", { agent: "agent-a", now: TEN_UTC, sourceState: "state-1" });
  assert.equal(duplicate.decision, "drop");

  // A new fact whose source changed between preparing and pushing: expired.
  await p.spoolProposal(home, { ...proposal, id: "p3", title: "other", sourceState: "state-1" });
  const changed = await p.checkProposal(home, "p3", { agent: "agent-a", now: TEN_UTC, sourceState: "state-2" });
  assert.equal(changed.decision, "expire");
  assert.equal((await p.listSpool(home)).length, 0);
});

test("spool: a killed run leaves a readable spool and a fresh check still works", async () => {
  const home = await tmp();
  await p.spoolProposal(home, { id: "p1", agent: "agent-a", title: "prepared before a crash", sourceState: "s" });
  // A half-written file from a killed writer is not a proposal.
  await writeFile(join(home, "spool", "broken.json"), "{not json");
  const items = await p.listSpool(home);
  assert.deepEqual(items.map((i) => i.id), ["p1"]);
  const checked = await p.checkProposal(home, "p1", { agent: "agent-a", now: TEN_UTC, sourceState: "s" });
  assert.equal(checked.decision, "push");
});

test("look fingerprint: equal state means no model call", async () => {
  const home = await tmp();
  const state = { openPrs: [{ number: 1, head: "abc" }] };
  const first = p.stateFingerprint(state);
  const second = p.stateFingerprint({ openPrs: [{ number: 1, head: "abc" }] });
  const moved = p.stateFingerprint({ openPrs: [{ number: 1, head: "def" }] });
  assert.equal(first, second);
  assert.notEqual(first, moved);
  await p.recordLook(home, first, TEN_UTC);
  const saved = JSON.parse(await readFile(join(home, "look.json"), "utf8"));
  assert.equal(saved.fingerprint, first);
  assert.equal((await p.readLastLook(home)).fingerprint, first);
});

test("spool: an id that escapes the spool is refused and nothing is written outside HEARTBEAT_HOME", async () => {
  const home = await tmp();
  const escaped = join(home, "escaped.json");
  for (const bad of ["../escaped", "../../escaped", "sub/escaped", "..", ".", ""]) {
    await assert.rejects(() => p.spoolProposal(home, { id: bad, agent: "agent-a", title: "t" }), /invalid proposal id/);
  }
  await assert.rejects(() => readFile(escaped, "utf8"));
  // The spool still works for a plain id.
  await p.spoolProposal(home, { id: "p1", agent: "agent-a", title: "ok" });
  assert.deepEqual((await p.listSpool(home)).map((i) => i.id), ["p1"]);
});

test("lock: two proposals with the same fact checked in parallel push only once", async () => {
  const home = await tmp();
  const base = { agent: "agent-a", kind: "report", title: "same fact", sourceState: "s1" };
  await p.spoolProposal(home, { ...base, id: "p1" });
  await p.spoolProposal(home, { ...base, id: "p2" });
  const results = await Promise.all([
    p.checkProposal(home, "p1", { agent: "agent-a", now: TEN_UTC, sourceState: "s1" }).then((r) => p.markPushed(home, "p1", { agent: "agent-a", now: TEN_UTC }).then((m) => ({ ...r, ...m }))),
    p.checkProposal(home, "p2", { agent: "agent-a", now: TEN_UTC, sourceState: "s1" }).then((r) => p.markPushed(home, "p2", { agent: "agent-a", now: TEN_UTC }).then((m) => ({ ...r, ...m }))),
  ]);
  assert.equal(results.filter((r) => r.decision === "push").length, 1);
  assert.equal(results.filter((r) => r.decision === "drop").length, 1);
});

test("lock: parallel ledger appends all land and no temp file is left behind", async () => {
  const home = await tmp();
  await Promise.all(Array.from({ length: 8 }, (_, i) => p.appendLedger(home, { id: `e${i}`, decision: "wait" })));
  assert.equal((await p.readLedger(home)).length, 8);
  const { readdir } = await import("node:fs/promises");
  const leftovers = (await readdir(home)).filter((n) => n.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
});
