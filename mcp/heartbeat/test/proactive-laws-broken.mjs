// Negative control for proactive-laws.mjs. Every law is run against a real
// rule from lib/proactive.mjs, but with one deliberately wrong rule swapped in
// for the function that law is about. These tests MUST fail when run — a
// passing run would mean the law does not actually bind. Run with:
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
import * as p from "../lib/proactive.mjs";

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
  assert.equal(p.inAllowedHours(local(22), p.DEFAULT_HOURS, "UTC"), alwaysOpen(22 * 60));
});

test("BROKEN hour law: an always-closed window wrongly refuses 10:00", () => {
  assert.equal(p.inAllowedHours(local(10), p.DEFAULT_HOURS, "UTC"), alwaysClosed(10 * 60));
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
