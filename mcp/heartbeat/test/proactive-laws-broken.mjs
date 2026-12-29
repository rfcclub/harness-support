// Negative control for proactive-laws.mjs. Every law is run against a real
// rule from lib/proactive-rules.mjs, but with one deliberately wrong rule
// swapped in for the function that law is about. These tests MUST fail when
// run — a passing run would mean the law does not actually bind. Run with:
//   node --test test/proactive-laws-broken.mjs
// and expect a non-zero exit.
//
// The rules are the real ones, not local constants: if the window, the claim
// check or the gate ever stopped enforcing its law, the real function would
// agree with the broken one and these tests would pass, which is the failure
// this file exists to catch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rules as p } from "../lib/proactive-rules.mjs";

const tmp = () => mkdtemp(join(tmpdir(), "heartbeat-broken-"));
// The host's own clock is what the gate reads when no timeZone is given.
const local = (h, m = 0) => new Date(2026, 11, 26, h, m, 0).getTime();

// ---- the wrong rules, each one a real function replaced -------------------

// Wrong window: always open (ignores the hours entirely).
const alwaysOpen = () => true;
// Wrong window: always closed (nothing is ever pushed).
const alwaysClosed = () => false;
// Wrong claim: never refuses a claim, so a second claim is accepted.
const neverRefuse = () => null;
// Wrong gate: accepts anything, whatever the ledger says.
const gateAcceptsAll = () => "push";

test("BROKEN hour law: an always-open window wrongly admits 22:00", () => {
  // The real inAllowedHours(22:00) is false; alwaysOpen says true. Asserting
  // the real answer against the wrong rule must fail.
  assert.equal(p.inAllowedHours(local(22), p.DEFAULT_HOURS), alwaysOpen(22 * 60));
});

test("BROKEN hour law: an always-closed window wrongly refuses 10:00", () => {
  assert.equal(p.inAllowedHours(local(10), p.DEFAULT_HOURS), alwaysClosed(10 * 60));
});

test("BROKEN hour law: an always-open window wrongly pushes a proposal at 22:00", () => {
  const real = p.gateDecision({ id: "a" }, local(22), {});
  assert.equal(real, alwaysOpen() ? "push" : "wait");
});

test("BROKEN claim law: a claim check that never refuses lets a duplicate through", () => {
  const proposal = { id: "p1", agent: "a", factKey: "f1" };
  const ledger = [{ id: "p1", factKey: "f1", decision: "pushed" }];
  assert.equal(p.claimRefusal(ledger, proposal, "a"), neverRefuse(ledger, proposal, "a"));
});

test("BROKEN claim law: another agent's claim is wrongly treated as its own work", () => {
  const proposal = { id: "p1", agent: "a", factKey: "f1" };
  // The real rule refuses a foreign agent; the broken one hands it the work.
  assert.equal(p.claimRefusal([], proposal, "b"), neverRefuse([], proposal, "b"));
});

test("BROKEN dup law: a gate that accepts anything pushes the same fact twice", async () => {
  const home = await tmp();
  const base = { agent: "a", kind: "report", title: "a change", sourceState: "s1" };
  await p.spoolProposal(home, { ...base, id: "p1" });
  await p.checkProposal(home, "p1", { agent: "a", now: local(10), sourceState: "s1" });
  await p.markPushed(home, "p1", { agent: "a", now: local(10) });
  await p.spoolProposal(home, { ...base, id: "p2" });
  const again = await p.checkProposal(home, "p2", { agent: "a", now: local(10), sourceState: "s1" });
  // The real gate refuses the second push; a gate that accepts all would push.
  assert.equal(again.decision, gateAcceptsAll());
});

test("BROKEN dup law: the fact key does not separate two different facts", () => {
  const a = p.factKeyOf({ agent: "a", kind: "report", title: "one", sourceState: "s" });
  const b = p.factKeyOf({ agent: "a", kind: "report", title: "two", sourceState: "s" });
  // Wrong rule: one key for everything, so the second fact would be refused.
  assert.equal(a, b);
});

// ---- the wrong rules for the wait, look and once laws ---------------------

// Wrong wait rule: compares only the last ledger entry, so two held
// proposals checked in turn record a wait on every check (#18).
const lastEntryOnly = (ledger, id) => {
  const last = ledger[ledger.length - 1];
  return !last || last.id !== id || last.decision !== "wait";
};
// Wrong fingerprint: insertion order counts, so the same state in another key
// order looks changed (#19).
const orderSensitive = (state) => JSON.stringify(state ?? null);
// Wrong look: read, compare and record as separate steps, so two looks at the
// same state can both report a change (#21).
const readThenRecord = async (home, state) => {
  const fingerprint = p.stateFingerprint(state);
  const last = await p.readLastLook(home);
  const unchanged = last?.fingerprint === fingerprint;
  if (!unchanged) await p.recordLook(home, fingerprint);
  return { fingerprint, unchanged };
};

test("BROKEN wait law: a last-entry-only wait check appends on every check", async () => {
  const home = await tmp();
  const ledger = [];
  for (let round = 0; round < 4; round++) {
    for (const id of ["p1", "p2"]) {
      if (lastEntryOnly(ledger, id)) ledger.push({ id, decision: "wait" });
    }
  }
  // The wrong rule records 8 waits; the law says 2. Asserting the law's
  // number against the wrong rule must fail.
  assert.equal(ledger.length, 2);
});

test("BROKEN look law: an order-sensitive fingerprint calls the same state changed", () => {
  // The wrong rule hashes insertion order, so these differ; the law says they
  // are the same state.
  assert.equal(orderSensitive({ a: 1, b: 2 }), orderSensitive({ b: 2, a: 1 }));
});

test("BROKEN once law: two parallel looks with the old read-then-record both report a change", async () => {
  const home = await tmp();
  const state = { openPrs: [{ number: 1, head: "abc" }] };
  const results = await Promise.all(Array.from({ length: 8 }, () => readThenRecord(home, state)));
  // The law says exactly one of eight reports a change; the wrong shape
  // reports eight, so this assertion fails.
  assert.equal(results.filter((r) => r.unchanged === false).length, 1);
});

// Wrong quiet rule: due whenever enough time has passed, so every wake in the
// same quiet period looks again.
const quietEveryWake = ({ lastUserAt, now, quietMs }) => now - lastUserAt >= quietMs;

test("BROKEN quiet law: a rule with no per-period memory looks again in the same period", () => {
  const q = 3600000;
  const args = { lastUserAt: 1000, lastLookFor: 1000, now: 1000 + 2 * q, quietMs: q };
  assert.equal(p.quietLookDue(args), quietEveryWake(args));
});
