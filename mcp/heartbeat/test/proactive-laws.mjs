// Laws for the hour, claim and duplicate rules (gdp-wired: run against the
// real functions exported by lib/proactive.mjs, not a copy).
//
//   hour law   - a push never happens outside the allowed window; inside it does.
//   claim law  - one claim per proposal id, one per fact key, own work only.
//   dup law    - the same fact is pushed at most once, whatever its id.
//
// The matching -broken.mjs control calls a deliberately wrong rule and must
// fail, so a pass here means the law actually binds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "../lib/proactive.mjs";

const tmp = () => mkdtemp(join(tmpdir(), "heartbeat-laws-"));

const AT = (h, m = 0, day = "2026-12-26") =>
  Date.parse(`${day}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`);

// ---- hour law -------------------------------------------------------------

test("hour law: inside the default window a valid proposal is pushed, outside it waits", () => {
  const now = AT(10);
  assert.equal(p.gateDecision({ id: "a" }, now, {}), "push");
  assert.equal(p.gateDecision({ id: "a" }, AT(21, 29), {}), "push");
  assert.equal(p.gateDecision({ id: "a" }, AT(21, 30), {}), "wait");
  assert.equal(p.gateDecision({ id: "a" }, AT(8, 59), {}), "wait");
  assert.equal(p.gateDecision({ id: "a" }, AT(0, 0), {}), "wait");
  assert.equal(p.gateDecision({ id: "a" }, AT(23, 59), {}), "wait");
});

test("hour law: the window is closed at its start, open at its end", () => {
  // 09:00 exactly is inside, 21:30 exactly is outside: [start, end).
  assert.equal(p.inAllowedHours(AT(9, 0), p.DEFAULT_HOURS, "UTC"), true);
  assert.equal(p.inAllowedHours(AT(21, 30), p.DEFAULT_HOURS, "UTC"), false);
  // Every minute of the day either is or is not inside; no gap, no overlap.
  let inside = 0;
  for (let m = 0; m < 24 * 60; m++) {
    const ts = AT(Math.floor(m / 60), m % 60);
    if (p.inAllowedHours(ts, p.DEFAULT_HOURS, "UTC")) inside++;
  }
  assert.equal(inside, 21 * 60 + 30 - 9 * 60);
});

test("hour law: a window that wraps midnight admits the night hours only", () => {
  const night = { start: 22 * 60, end: 6 * 60 };
  assert.equal(p.inAllowedHours(AT(22, 0), night, "UTC"), true);
  assert.equal(p.inAllowedHours(AT(5, 59), night, "UTC"), true);
  assert.equal(p.inAllowedHours(AT(6, 0), night, "UTC"), false);
  assert.equal(p.inAllowedHours(AT(12, 0), night, "UTC"), false);
});

test("hour law: outside hours a spooled proposal is held, not removed", async () => {
  const home = await tmp();
  await p.spoolProposal(home, { id: "p1", agent: "a", title: "t", sourceState: "s" });
  const held = await p.checkProposal(home, "p1", { agent: "a", now: AT(22) });
  assert.equal(held.decision, "wait");
  assert.equal((await p.listSpool(home)).length, 1);
  // Held twice in a row: only one wait entry, no flood.
  await p.checkProposal(home, "p1", { agent: "a", now: AT(22, 1) });
  const waits = (await p.readLedger(home)).filter((e) => e.decision === "wait");
  assert.equal(waits.length, 1);
});

// ---- claim law ------------------------------------------------------------

test("claim law: one claim per proposal id, the second is refused", () => {
  const proposal = { id: "p1", agent: "a", factKey: "f1" };
  assert.equal(p.claimRefusal([], proposal, "a"), null);
  assert.equal(p.claimRefusal([{ id: "p1", factKey: "f1", decision: "pushed" }], proposal, "a"), "duplicate");
});

test("claim law: the same fact is refused even under a new proposal id", () => {
  const ledger = [{ id: "p1", factKey: "f1", decision: "pushed" }];
  assert.equal(p.claimRefusal(ledger, { id: "p2", agent: "a", factKey: "f1" }, "a"), "duplicate");
  assert.equal(p.claimRefusal(ledger, { id: "p2", agent: "a", factKey: "f2" }, "a"), null);
});

test("claim law: an agent only handles its own work", () => {
  const proposal = { id: "p1", agent: "a", factKey: "f1" };
  assert.equal(p.claimRefusal([], proposal, "b"), "foreign");
  assert.equal(p.claimRefusal([], proposal, ""), "invalid");
});

test("claim law: a held (wait) entry does not claim the proposal or the fact", () => {
  const ledger = [{ id: "p1", factKey: "f1", decision: "wait" }];
  assert.equal(p.claimRefusal(ledger, { id: "p1", agent: "a", factKey: "f1" }, "a"), null);
});

// ---- duplicate law --------------------------------------------------------

test("dup law: pushing a fact twice is refused the second time, even with a new id", async () => {
  const home = await tmp();
  const base = { agent: "a", kind: "report", title: "a change", sourceState: "s1" };
  await p.spoolProposal(home, { ...base, id: "p1" });
  assert.equal((await p.checkProposal(home, "p1", { agent: "a", now: AT(10), sourceState: "s1" })).decision, "push");
  await p.markPushed(home, "p1", { agent: "a", now: AT(10) });
  assert.equal((await p.readLedger(home)).filter((e) => e.decision === "pushed").length, 1);

  await p.spoolProposal(home, { ...base, id: "p2" });
  const again = await p.checkProposal(home, "p2", { agent: "a", now: AT(10), sourceState: "s1" });
  assert.equal(again.decision, "drop");
  assert.equal((await p.readLedger(home)).filter((e) => e.decision === "pushed").length, 1);
});

test("dup law: a different fact under a new id is allowed", async () => {
  const home = await tmp();
  const base = { agent: "a", kind: "report", sourceState: "s1" };
  await p.spoolProposal(home, { ...base, id: "p1", title: "first" });
  await p.checkProposal(home, "p1", { agent: "a", now: AT(10), sourceState: "s1" });
  await p.markPushed(home, "p1", { agent: "a", now: AT(10) });
  await p.spoolProposal(home, { ...base, id: "p2", title: "second" });
  const next = await p.checkProposal(home, "p2", { agent: "a", now: AT(10), sourceState: "s1" });
  assert.equal(next.decision, "push");
});

test("dup law: the fact key is stable across equal proposals and differs on any field", () => {
  const a = p.factKeyOf({ agent: "a", kind: "report", title: "t", sourceState: "s" });
  const b = p.factKeyOf({ agent: "a", kind: "report", title: "t", sourceState: "s" });
  const c = p.factKeyOf({ agent: "a", kind: "report", title: "t", sourceState: "s2" });
  assert.equal(a, b);
  assert.notEqual(a, c);
});
