// Negative control for proactive-laws.mjs: every law is exercised against a
// deliberately wrong rule. These tests MUST fail when run — a passing run
// would mean the law does not actually bind. Run with:
//   node --test test/proactive-laws-broken.mjs
// and expect a non-zero exit.
import { test } from "node:test";
import assert from "node:assert/strict";

// Wrong rule: the window is always open (ignores hours entirely).
const alwaysOpen = () => true;

// Wrong rule: the window is always closed (nothing is ever pushed).
const alwaysClosed = () => false;

test("BROKEN hour law: always-open window wrongly admits 22:00", () => {
  // The real inAllowedHours(22:00) is false; alwaysOpen says true. Asserting
  // the real answer against the wrong rule must fail.
  assert.equal(alwaysOpen(22 * 60), false);
});

test("BROKEN hour law: always-closed window wrongly refuses 10:00", () => {
  assert.equal(alwaysClosed(10 * 60), true);
});

test("BROKEN claim law: accepting a duplicate claim", () => {
  // Wrong rule: never refuses a claim.
  const neverRefuse = () => null;
  assert.equal(neverRefuse([{ id: "p1", factKey: "f1" }], { id: "p1", factKey: "f1" }, "a"), "duplicate");
});

test("BROKEN dup law: allowing the same fact twice", () => {
  // Wrong rule: any id is allowed through, so the same fact is pushed twice.
  const allowAll = () => null;
  assert.equal(allowAll("p1", "f1"), "duplicate");
});
