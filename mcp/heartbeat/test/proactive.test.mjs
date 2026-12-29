import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "../lib/proactive.mjs";

const tmp = () => mkdtemp(join(tmpdir(), "heartbeat-proactive-"));

// The gate reads the local clock unless a test says otherwise, and the host
// running the tests can be in any zone, so every wall-clock hour below is
// stated in the zone it means: "UTC" when the assertion is about a UTC time,
// "local" when it is about the owner's own clock.
const utc = (h, m = 0) => Date.parse(`2026-12-26T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`);
const local = (h, m = 0) => new Date(2026, 11, 26, h, m, 0).getTime();

// 2026-12-26 10:00 UTC = 600 minutes into the day; 22:00 UTC = 1320 minutes.
const TEN_UTC = utc(10);
const TWENTYTWO_UTC = utc(22);
// The same two hours on the host's own clock.
const TEN_LOCAL = local(10);
const TWENTYTWO_LOCAL = local(22);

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
  const now = TEN_LOCAL;
  assert.equal(p.gateDecision({ id: "a", expiresAt: new Date(now - 60_000).toISOString() }, now, {}), "expire");
  assert.equal(p.gateDecision({ id: "a", sourceState: "old" }, now, { sourceState: "new" }), "expire");
  assert.equal(p.gateDecision({ id: "a" }, now, { alreadyHandled: true }), "drop");
  assert.equal(p.gateDecision({ id: "a" }, TWENTYTWO_LOCAL, {}), "wait");
  assert.equal(p.gateDecision({ id: "a" }, now, {}), "push");
});

test("gate: allowed hours default to the local clock, not to UTC", () => {
  // No timeZone given: 10:00 local pushes and 22:00 local waits, whatever the
  // host's zone, so the window is the owner's own clock.
  assert.equal(p.gateDecision({ id: "a" }, TEN_LOCAL, {}), "push");
  assert.equal(p.gateDecision({ id: "a" }, TWENTYTWO_LOCAL, {}), "wait");
  // An explicit timeZone is honoured: 10:00 UTC pushes even where that is not
  // 10:00 locally, and 22:00 UTC waits.
  assert.equal(p.gateDecision({ id: "a" }, TEN_UTC, { timeZone: "UTC" }), "push");
  assert.equal(p.gateDecision({ id: "a" }, TWENTYTWO_UTC, { timeZone: "UTC" }), "wait");
  // minutesOfDay reads the same clock by default, so the window and the
  // minute count agree.
  assert.equal(p.minutesOfDay(TEN_LOCAL), 600);
  assert.equal(p.inAllowedHours(TEN_LOCAL), true);
  assert.equal(p.inAllowedHours(TWENTYTWO_LOCAL), false);
});

test("claim: one per proposal, one per fact, own work only", () => {
  const proposal = { id: "p1", agent: "agent-a", factKey: "f1" };
  assert.equal(p.claimRefusal([], proposal, "agent-a"), null);
  assert.equal(p.claimRefusal([], proposal, "agent-b"), "foreign");
  // Only an entry that took the proposal claims it; a wait, drop or expire
  // entry leaves the proposal and its fact for the agent who owns them.
  const pushed = (id, factKey) => ({ id, factKey, decision: "pushed" });
  assert.equal(p.claimRefusal([pushed("p1", "f1")], proposal, "agent-a"), "duplicate");
  assert.equal(p.claimRefusal([pushed("p9", "f1")], proposal, "agent-a"), "duplicate");
  assert.equal(p.claimRefusal([pushed("p9", "f2")], proposal, "agent-a"), null);
  for (const decision of ["wait", "drop", "expire"]) {
    assert.equal(p.claimRefusal([{ id: "p1", factKey: "f1", decision }], proposal, "agent-a"), null, decision);
  }
});

test("claim: another agent's refused check leaves the proposal spooled and its fact unburned", async () => {
  const home = await tmp();
  const base = { agent: "agent-a", kind: "report", title: "a change", sourceState: "state-1" };
  await p.spoolProposal(home, { ...base, id: "p1" });

  // Another agent checks it: refused, and it may not act on the refusal.
  const foreign = await p.checkProposal(home, "p1", { agent: "agent-b", now: TEN_LOCAL, sourceState: "state-1" });
  assert.equal(foreign.decision, "drop");
  assert.equal(foreign.reason, "foreign");
  // Still in the spool, and the ledger holds no entry carrying its fact.
  assert.deepEqual((await p.listSpool(home)).map((i) => i.id), ["p1"]);
  assert.deepEqual(await p.readLedger(home), []);
  // Nor may the other agent mark it pushed.
  const stolen = await p.markPushed(home, "p1", { agent: "agent-b", now: TEN_LOCAL });
  assert.equal(stolen.decision, "drop");
  assert.equal(stolen.reason, "foreign");
  assert.deepEqual((await p.listSpool(home)).map((i) => i.id), ["p1"]);
  assert.deepEqual(await p.readLedger(home), []);

  // A claim already in the ledger for the same fact: the check is refused and
  // still removes nothing and records nothing.
  const other = { ...base, title: "already pushed" };
  await p.spoolProposal(home, { ...other, id: "p3" });
  await p.appendLedger(home, { id: "p9", factKey: p.factKeyOf(other), agent: "agent-a", decision: "pushed" });
  const claimed = await p.checkProposal(home, "p3", { agent: "agent-a", now: TEN_LOCAL, sourceState: "state-1" });
  assert.equal(claimed.decision, "drop");
  assert.equal(claimed.reason, "duplicate");
  assert.deepEqual((await p.listSpool(home)).map((i) => i.id), ["p1", "p3"]);
  assert.equal((await p.readLedger(home)).length, 1);

  // The owner still pushes its own fact.
  const mine = await p.checkProposal(home, "p1", { agent: "agent-a", now: TEN_LOCAL, sourceState: "state-1" });
  assert.equal(mine.decision, "push");
  assert.equal((await p.markPushed(home, "p1", { agent: "agent-a", now: TEN_LOCAL })).decision, "push");
  assert.equal((await p.readLedger(home)).filter((e) => e.decision === "pushed").length, 2);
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
  const waited = await p.checkProposal(home, "p1", { agent: "agent-a", now: TWENTYTWO_LOCAL });
  assert.equal(waited.decision, "wait");
  assert.equal((await p.listSpool(home)).length, 1);
  assert.equal((await p.readLedger(home)).at(-1).decision, "wait");

  // Inside hours, source state unchanged: pushed.
  const pushed = await p.checkProposal(home, "p1", { agent: "agent-a", now: TEN_LOCAL, sourceState: "state-1" });
  assert.equal(pushed.decision, "push");
  assert.equal(pushed.proposal.id, "p1");
  await p.markPushed(home, "p1", { agent: "agent-a", now: TEN_LOCAL });
  assert.equal((await p.listSpool(home)).length, 0);

  // The same fact again: refused by the ledger, even with a new id. A refusal
  // is not acted on, so the proposal stays where the owner can see it.
  await p.spoolProposal(home, { ...proposal, id: "p2" });
  const duplicate = await p.checkProposal(home, "p2", { agent: "agent-a", now: TEN_LOCAL, sourceState: "state-1" });
  assert.equal(duplicate.decision, "drop");
  assert.equal(duplicate.reason, "duplicate");
  assert.deepEqual((await p.listSpool(home)).map((i) => i.id), ["p2"]);

  // A new fact whose source changed between preparing and pushing: expired,
  // and the expired proposal leaves the spool.
  await p.spoolProposal(home, { ...proposal, id: "p3", title: "other", sourceState: "state-1" });
  const changed = await p.checkProposal(home, "p3", { agent: "agent-a", now: TEN_LOCAL, sourceState: "state-2" });
  assert.equal(changed.decision, "expire");
  assert.deepEqual((await p.listSpool(home)).map((i) => i.id), ["p2"]);
});

test("spool: a killed run leaves a readable spool and a fresh check still works", async () => {
  const home = await tmp();
  await p.spoolProposal(home, { id: "p1", agent: "agent-a", title: "prepared before a crash", sourceState: "s" });
  // A half-written file from a killed writer is not a proposal.
  await writeFile(join(home, "spool", "broken.json"), "{not json");
  const items = await p.listSpool(home);
  assert.deepEqual(items.map((i) => i.id), ["p1"]);
  const checked = await p.checkProposal(home, "p1", { agent: "agent-a", now: TEN_LOCAL, sourceState: "s" });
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
    p.checkProposal(home, "p1", { agent: "agent-a", now: TEN_LOCAL, sourceState: "s1" }).then((r) => p.markPushed(home, "p1", { agent: "agent-a", now: TEN_LOCAL }).then((m) => ({ ...r, ...m }))),
    p.checkProposal(home, "p2", { agent: "agent-a", now: TEN_LOCAL, sourceState: "s1" }).then((r) => p.markPushed(home, "p2", { agent: "agent-a", now: TEN_LOCAL }).then((m) => ({ ...r, ...m }))),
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

test("stateFingerprint tells two Dates apart and reads toJSON like JSON.stringify", () => {
  assert.notEqual(p.stateFingerprint({ at: new Date(1) }), p.stateFingerprint({ at: new Date(2) }));
  assert.equal(
    p.stateFingerprint({ at: new Date(1) }),
    p.stateFingerprint({ at: new Date(1).toISOString() }),
  );
  assert.equal(
    p.stateFingerprint({ v: { toJSON: () => 7 } }),
    p.stateFingerprint({ v: 7 }),
  );
});
