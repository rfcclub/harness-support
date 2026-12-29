// Laws for the hour, claim, duplicate, wait, look and look-once rules.
//
// Every rule below is read from lib/proactive-rules.mjs, the object a property
// checker imports: it re-exports the very functions the spool calls, so a law
// that passes here is a law about what actually runs, and a rule that is
// renamed or dropped there fails here rather than drifting.
//
//   hour law   - a push never happens outside the allowed window; inside it does.
//   claim law  - one claim per proposal id, one per fact key, own work only.
//   dup law    - the same fact is pushed at most once, whatever its id.
//   wait law   - a held proposal is recorded once, however many checks run.
//   look law   - equal state means no model call, whatever order its keys came in.
//   once law   - two looks on the same state cannot both report a change.
//
// The matching -broken.mjs control calls a deliberately wrong rule and must
// fail, so a pass here means the law actually binds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rules as p } from "../lib/proactive-rules.mjs";

const tmp = () => mkdtemp(join(tmpdir(), "heartbeat-laws-"));

// Every hour below is named with the zone it is read in: "UTC" for a UTC
// wall-clock time, "local" for the owner's own clock, which is what the gate
// uses when no timeZone is given.
const utc = (h, m = 0) => Date.parse(`2026-12-26T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`);
const local = (h, m = 0) => new Date(2026, 11, 26, h, m, 0).getTime();

// ---- hour law -------------------------------------------------------------

test("hour law: inside the default window a valid proposal is pushed, outside it waits", () => {
  // The window is the owner's own clock: no timeZone is given, so the hours
  // are local ones.
  assert.equal(p.gateDecision({ id: "a" }, local(10), {}), "push");
  assert.equal(p.gateDecision({ id: "a" }, local(21, 29), {}), "push");
  assert.equal(p.gateDecision({ id: "a" }, local(21, 30), {}), "wait");
  assert.equal(p.gateDecision({ id: "a" }, local(8, 59), {}), "wait");
  assert.equal(p.gateDecision({ id: "a" }, local(0, 0), {}), "wait");
  assert.equal(p.gateDecision({ id: "a" }, local(23, 59), {}), "wait");
  // Saying UTC is the caller's choice, and then UTC hours are what count.
  assert.equal(p.gateDecision({ id: "a" }, utc(10), { timeZone: "UTC" }), "push");
  assert.equal(p.gateDecision({ id: "a" }, utc(22), { timeZone: "UTC" }), "wait");
});

test("hour law: the window is closed at its start, open at its end", () => {
  // 09:00 exactly is inside, 21:30 exactly is outside: [start, end).
  assert.equal(p.inAllowedHours(utc(9, 0), p.DEFAULT_HOURS, "UTC"), true);
  assert.equal(p.inAllowedHours(utc(21, 30), p.DEFAULT_HOURS, "UTC"), false);
  assert.equal(p.inAllowedHours(local(9, 0), p.DEFAULT_HOURS), true);
  assert.equal(p.inAllowedHours(local(21, 30), p.DEFAULT_HOURS), false);
  // Every minute of the day either is or is not inside; no gap, no overlap.
  let inside = 0;
  for (let m = 0; m < 24 * 60; m++) {
    const ts = utc(Math.floor(m / 60), m % 60);
    if (p.inAllowedHours(ts, p.DEFAULT_HOURS, "UTC")) inside++;
  }
  assert.equal(inside, 21 * 60 + 30 - 9 * 60);
});

test("hour law: a window that wraps midnight admits the night hours only", () => {
  const night = { start: 22 * 60, end: 6 * 60 };
  assert.equal(p.inAllowedHours(utc(22, 0), night, "UTC"), true);
  assert.equal(p.inAllowedHours(utc(5, 59), night, "UTC"), true);
  assert.equal(p.inAllowedHours(utc(6, 0), night, "UTC"), false);
  assert.equal(p.inAllowedHours(utc(12, 0), night, "UTC"), false);
});

test("hour law: outside hours a spooled proposal is held, not removed", async () => {
  const home = await tmp();
  await p.spoolProposal(home, { id: "p1", agent: "a", title: "t", sourceState: "s" });
  const held = await p.checkProposal(home, "p1", { agent: "a", now: local(22) });
  assert.equal(held.decision, "wait");
  assert.equal((await p.listSpool(home)).length, 1);
  // Held twice in a row: only one wait entry, no flood.
  await p.checkProposal(home, "p1", { agent: "a", now: local(22, 1) });
  const waits = (await p.readLedger(home)).filter((e) => e.decision === "wait");
  assert.equal(waits.length, 1);
});

test("wait law: two held proposals checked in turn record one wait each", async () => {
  // The reproduction in #18: p1, p2, p1, p2, ... four rounds outside the
  // allowed hours. Looking only at the last ledger entry appends on every
  // check, because the last entry is always the other proposal.
  const home = await tmp();
  await p.spoolProposal(home, { id: "p1", agent: "a", title: "one", sourceState: "s" });
  await p.spoolProposal(home, { id: "p2", agent: "a", title: "two", sourceState: "s" });
  for (let round = 0; round < 4; round++) {
    assert.equal((await p.checkProposal(home, "p1", { agent: "a", now: local(22, round) })).decision, "wait");
    assert.equal((await p.checkProposal(home, "p2", { agent: "a", now: local(22, round) })).decision, "wait");
  }
  const waits = (await p.readLedger(home)).filter((e) => e.decision === "wait");
  assert.equal(waits.length, 2);
  assert.deepEqual(waits.map((w) => w.id).sort(), ["p1", "p2"]);
  // Both are still held, not removed.
  assert.deepEqual((await p.listSpool(home)).map((i) => i.id).sort(), ["p1", "p2"]);
});

// ---- claim law ------------------------------------------------------------

test("claim law: one claim per proposal id, the second is refused", () => {
  const proposal = { id: "p1", agent: "a", factKey: "f1" };
  assert.equal(p.claimRefusal([], proposal, "a"), null);
  assert.equal(p.claimRefusal([{ id: "p1", factKey: "f1", decision: "pushed" }], proposal, "a"), "duplicate");
});

test("claim law: a refusal is not acted on, so another agent cannot spend the claim", async () => {
  const home = await tmp();
  const base = { agent: "a", kind: "report", title: "a change", sourceState: "s1" };
  await p.spoolProposal(home, { ...base, id: "p1" });

  // Another agent checks: refused, and the refusal removes nothing and
  // records no fact, so the owner's claim is still there to take.
  const foreign = await p.checkProposal(home, "p1", { agent: "b", now: local(10), sourceState: "s1" });
  assert.equal(foreign.decision, "drop");
  assert.equal(foreign.reason, "foreign");
  assert.deepEqual((await p.listSpool(home)).map((i) => i.id), ["p1"]);
  assert.deepEqual(await p.readLedger(home), []);
  assert.equal((await p.markPushed(home, "p1", { agent: "b", now: local(10) })).decision, "drop");
  assert.deepEqual((await p.listSpool(home)).map((i) => i.id), ["p1"]);

  // The owner pushes the same fact: the claim was not burned.
  assert.equal((await p.checkProposal(home, "p1", { agent: "a", now: local(10), sourceState: "s1" })).decision, "push");
  assert.equal((await p.markPushed(home, "p1", { agent: "a", now: local(10) })).decision, "push");
  assert.equal((await p.readLedger(home)).filter((e) => e.decision === "pushed").length, 1);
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
  assert.equal((await p.checkProposal(home, "p1", { agent: "a", now: local(10), sourceState: "s1" })).decision, "push");
  await p.markPushed(home, "p1", { agent: "a", now: local(10) });
  assert.equal((await p.readLedger(home)).filter((e) => e.decision === "pushed").length, 1);

  await p.spoolProposal(home, { ...base, id: "p2" });
  const again = await p.checkProposal(home, "p2", { agent: "a", now: local(10), sourceState: "s1" });
  assert.equal(again.decision, "drop");
  assert.equal(again.reason, "duplicate");
  assert.equal((await p.readLedger(home)).filter((e) => e.decision === "pushed").length, 1);
});

test("dup law: a different fact under a new id is allowed", async () => {
  const home = await tmp();
  const base = { agent: "a", kind: "report", sourceState: "s1" };
  await p.spoolProposal(home, { ...base, id: "p1", title: "first" });
  await p.checkProposal(home, "p1", { agent: "a", now: local(10), sourceState: "s1" });
  await p.markPushed(home, "p1", { agent: "a", now: local(10) });
  await p.spoolProposal(home, { ...base, id: "p2", title: "second" });
  const next = await p.checkProposal(home, "p2", { agent: "a", now: local(10), sourceState: "s1" });
  assert.equal(next.decision, "push");
});

test("dup law: the fact key is stable across equal proposals and differs on any field", () => {
  const a = p.factKeyOf({ agent: "a", kind: "report", title: "t", sourceState: "s" });
  const b = p.factKeyOf({ agent: "a", kind: "report", title: "t", sourceState: "s" });
  const c = p.factKeyOf({ agent: "a", kind: "report", title: "t", sourceState: "s2" });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

// ---- look law -------------------------------------------------------------

test("look law: the same state in another key order is the same fingerprint", () => {
  // #19: the fingerprint hashed JSON.stringify, which keeps insertion order,
  // so a collector that built the same state another way looked changed.
  const a = p.stateFingerprint({ a: 1, b: 2 });
  const b = p.stateFingerprint({ b: 2, a: 1 });
  assert.equal(a, b);
  // Nested objects, and objects inside arrays, sort the same way.
  const nested = p.stateFingerprint({ openPrs: [{ head: "abc", number: 1 }], queue: { due: 2, held: 1 } });
  const nestedOther = p.stateFingerprint({ queue: { held: 1, due: 2 }, openPrs: [{ number: 1, head: "abc" }] });
  assert.equal(nested, nestedOther);
  // A list's order is still part of the state: reordering a list is a change.
  assert.notEqual(p.stateFingerprint({ xs: [1, 2] }), p.stateFingerprint({ xs: [2, 1] }));
  // A different value is still a different state.
  assert.notEqual(p.stateFingerprint({ a: 1, b: 2 }), p.stateFingerprint({ a: 1, b: 3 }));
});

test("look law: a look whose state did not move does not record again", async () => {
  const home = await tmp();
  const state = { openPrs: [{ number: 1, head: "abc" }] };
  const first = await p.lookOnce(home, state);
  assert.equal(first.unchanged, false);
  const second = await p.lookOnce(home, { openPrs: [{ head: "abc", number: 1 }] });
  assert.equal(second.unchanged, true);
  assert.equal(second.fingerprint, first.fingerprint);
  const moved = await p.lookOnce(home, { openPrs: [{ number: 1, head: "def" }] });
  assert.equal(moved.unchanged, false);
  assert.notEqual(moved.fingerprint, first.fingerprint);
});

// ---- once law -------------------------------------------------------------

test("once law: two looks at the same state in parallel report one change, not two", async () => {
  // #21: readLastLook and recordLook were separate, so two looks that ran at
  // the same time could both read the old fingerprint and both call the model.
  // lookOnce does the read, the compare and the record as one locked step.
  const home = await tmp();
  const state = { openPrs: [{ number: 1, head: "abc" }] };
  const results = await Promise.all(Array.from({ length: 8 }, () => p.lookOnce(home, state)));
  assert.equal(results.filter((r) => r.unchanged === false).length, 1);
  assert.equal(results.filter((r) => r.unchanged === true).length, 7);
  // One fingerprint recorded, and it is the one the look reported.
  const saved = await p.readLastLook(home);
  assert.equal(saved.fingerprint, results[0].fingerprint);
});

// ---- quiet law ------------------------------------------------------------

test("quiet law: one look per quiet period, counted from the user's last message", async () => {
  const home = await tmp();
  const q = 60 * 60000;
  const t0 = utc(10);
  // Not quiet long enough: no look. Unknown last message: never.
  assert.equal(p.quietLookDue({ lastUserAt: t0, now: t0 + q - 1, quietMs: q }), false);
  assert.equal(p.quietLookDue({ lastUserAt: undefined, now: t0, quietMs: q }), false);
  // Parallel checks in one period: exactly one look.
  const now = t0 + q;
  const runs = await Promise.all(Array.from({ length: 8 }, () => p.quietLookOnce(home, t0, now, q)));
  assert.equal(runs.filter((r) => r.due).length, 1);
  // Later in the same period: still none.
  assert.equal((await p.quietLookOnce(home, t0, now + 5 * q, q)).due, false);
  // A new user message starts a new period with its own look.
  const t1 = now + 6 * q;
  assert.equal((await p.quietLookOnce(home, t1, t1 + q, q)).due, true);
});
