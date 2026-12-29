// Proactive runs (background look and push gate): the stateful rules that
// decide whether a prepared proposal may be pushed to the main session, and
// the spool that carries it there. Plain Node ESM with no dependencies.
//
// Pure rules are exported on their own so a property checker can read them
// without touching the filesystem; the spool functions below wrap them.
import { readFile, writeFile, mkdir, readdir, unlink, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { withLock, assertHeld } from "./core.mjs";

// ---- pure rules ----

/** Minutes since local midnight for `now`, in `minutes` (default 09:00-21:30). */
export function minutesOfDay(now, timeZone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timeZone || undefined,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const get = (type) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

export const DEFAULT_HOURS = Object.freeze({ start: 9 * 60, end: 21 * 60 + 30 });

/**
 * Whether `now` is inside the allowed push window. A window with end <= start
 * wraps past midnight (for example 22:00 to 06:00).
 */
export function inAllowedHours(now, hours = DEFAULT_HOURS, timeZone) {
  const start = hours?.start ?? DEFAULT_HOURS.start;
  const end = hours?.end ?? DEFAULT_HOURS.end;
  const m = minutesOfDay(now, timeZone);
  if (end <= start) return m >= start || m < end;
  return m >= start && m < end;
}

/**
 * Gate a prepared proposal against the present. Returns one of:
 *   "push"     - allowed now; the proposal may be delivered
 *   "wait"     - outside allowed hours; hold it and retry later
 *   "expire"   - the proposal expired or its source state changed; drop it
 *   "drop"     - invalid or already handled; drop it
 */
export function gateDecision(proposal, now, context = {}) {
  if (!proposal || typeof proposal !== "object") return "drop";
  if (typeof proposal.id !== "string" || !proposal.id) return "drop";
  if (proposal.expiresAt != null) {
    const expiry = Date.parse(proposal.expiresAt);
    if (!Number.isFinite(expiry) || now >= expiry) return "expire";
  }
  const then = proposal.sourceState;
  const current = context.sourceState;
  if (then != null && current != null && then !== current) return "expire";
  if (context.alreadyHandled === true) return "drop";
  const hours = context.hours ?? DEFAULT_HOURS;
  // Allowed hours are the owner's own: with no timeZone the window is read off
  // the local clock, the same clock minutesOfDay reads by default. A caller
  // that means UTC has to say so.
  const zone = context.timeZone;
  if (!inAllowedHours(now, hours, zone)) return "wait";
  return "push";
}

// The ledger decisions that claim a proposal and its fact: "pushed" took it,
// "duplicate" refused it because someone already had. Every other decision
// (wait, drop, expire) leaves the claim open.
const CLAIMING = new Set(["pushed", "duplicate"]);

/**
 * Whether the ledger allows this proposal to be claimed. One claim per
 * proposal, the same fact pushed once, and an agent handles only its own work.
 * Returns null when allowed, else the reason it was refused.
 */
export function claimRefusal(ledger, proposal, agent) {
  if (!proposal || typeof proposal !== "object") return "invalid";
  if (!proposal.id) return "invalid";
  if (typeof agent !== "string" || !agent) return "invalid";
  if (proposal.agent != null && proposal.agent !== agent) return "foreign";
  const entries = Array.isArray(ledger) ? ledger : [];
  // Only an entry that actually took the proposal claims it. A "wait" records
  // that it was held outside the allowed hours; a "drop" or "expire" records
  // that someone else looked and left it alone. Neither claims the proposal or
  // its fact, so a refused check cannot burn the fact for the agent who owns
  // it.
  const claims = entries.filter((e) => CLAIMING.has(e?.decision));
  if (claims.some((e) => e?.id === proposal.id)) return "duplicate";
  if (proposal.factKey && claims.some((e) => e?.factKey === proposal.factKey)) return "duplicate";
  return null;
}

/** A stable key for the fact a proposal carries, so it is pushed once. */
export function factKeyOf(proposal) {
  const parts = [proposal?.agent ?? "", proposal?.kind ?? "", proposal?.sourceState ?? "", proposal?.title ?? proposal?.text ?? ""];
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16);
}

/** The gate in one call: claim check first, then the time/source-state gate. */
export function decidePush({ ledger, proposal, agent, now, hours, timeZone, sourceState, alreadyHandled }) {
  const refusal = claimRefusal(ledger, proposal, agent);
  if (refusal) return "drop";
  const decision = gateDecision(proposal, now, { hours, timeZone, sourceState, alreadyHandled });
  return decision;
}

// ---- spool (files under HEARTBEAT_HOME) ----

const spoolDir = (home) => join(home, "spool");
const ledgerPath = (home) => join(home, "ledger.json");

// A proposal id is a single path segment inside the spool: no separators, no
// traversal, no empty or dot-only name. Anything else is refused before it can
// name a file, so `../escaped` cannot write outside HEARTBEAT_HOME.
function assertProposalId(id) {
  if (typeof id !== "string" || !id || id === "." || id === ".." || /[\\/]/.test(id) || id.includes("\0")) {
    throw new Error(`invalid proposal id: ${JSON.stringify(id)}`);
  }
  return id;
}

const proposalPath = (home, id) => join(spoolDir(home), `${assertProposalId(id)}.json`);

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJsonAtomic(path, value) {
  await assertHeld();
  await mkdir(dirname(path), { recursive: true });
  // A unique temp name: two writers in the same process must not share it.
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2));
  await rename(tmp, path);
}

export async function readLedger(home) {
  const raw = await readJson(ledgerPath(home), []);
  return Array.isArray(raw) ? raw : [];
}

/** Adds one entry to the ledger. The caller holds the shared lock. */
async function appendLedgerLocked(home, entry) {
  const ledger = await readLedger(home);
  ledger.push(entry);
  await writeJsonAtomic(ledgerPath(home), ledger);
  return ledger;
}

/** Adds one entry to the ledger. Runs under the shared lock. */
export async function appendLedger(home, entry) {
  return withLock(home, () => appendLedgerLocked(home, entry));
}

/** Writes a proposal to the spool. A duplicate id overwrites the same file. */
export async function spoolProposal(home, proposal) {
  if (!proposal || typeof proposal !== "object") throw new Error("a proposal needs an id");
  assertProposalId(proposal.id);
  const record = { ...proposal, factKey: proposal.factKey ?? factKeyOf(proposal) };
  await withLock(home, () => writeJsonAtomic(proposalPath(home, record.id), record));
  return record;
}

export async function listSpool(home) {
  let names = [];
  try {
    names = (await readdir(spoolDir(home))).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const items = [];
  for (const name of names) {
    const item = await readJson(join(spoolDir(home), name), null);
    if (item && typeof item === "object") items.push(item);
  }
  return items.sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
}

export async function readProposal(home, id) {
  return readJson(proposalPath(home, id), null);
}

export async function removeProposal(home, id) {
  try {
    await unlink(proposalPath(home, id));
    return true;
  } catch {
    return false;
  }
}

/**
 * Applies the push gate to one spooled proposal and records the outcome. The
 * caller holds the shared lock. Returns { decision, reason, proposal? }.
 */
export async function checkProposal(home, id, context = {}) {
  return withLock(home, async () => {
    const proposal = await readProposal(home, id);
    if (!proposal) return { decision: "drop", reason: "missing" };
    const ledger = await readLedger(home);
    const agent = context.agent ?? proposal.agent;
    // A claim refusal is not this agent's to act on: another agent's claim, or
    // a check asked for by someone who does not own the proposal, must not
    // remove the proposal from the spool or write its factKey to the ledger,
    // or the owner would find its own work gone and its fact burned. Report
    // the refusal and leave the spool and the ledger alone.
    const refusal = claimRefusal(ledger, proposal, agent);
    if (refusal) return { decision: "drop", reason: refusal };
    const decision = decidePush({
      ledger,
      proposal,
      agent,
      now: context.now ?? Date.now(),
      hours: context.hours,
      timeZone: context.timeZone,
      sourceState: context.sourceState,
      alreadyHandled: context.alreadyHandled,
    });
    if (decision === "drop" || decision === "expire") {
      await removeProposal(home, id);
      await appendLedgerLocked(home, { id, factKey: proposal.factKey ?? factKeyOf(proposal), agent, decision, at: new Date(context.now ?? Date.now()).toISOString() });
    } else if (decision === "wait") {
      // A held proposal stays in the spool, and its wait is recorded once: a
      // check that finds a wait already in the ledger for this id adds
      // nothing. Looking only at the last entry is not enough: with two held
      // proposals checked in turn the last entry is always the other one, so
      // every check would append.
      if (!ledger.some((e) => e?.id === id && e?.decision === "wait")) {
        await appendLedgerLocked(home, { id, factKey: proposal.factKey ?? factKeyOf(proposal), agent, decision: "wait", at: new Date(context.now ?? Date.now()).toISOString() });
      }
    }
    return { decision, proposal };
  });
}

/** Marks a proposal as pushed, one ledger entry, and removes it from the spool. */
export async function markPushed(home, id, context = {}) {
  return withLock(home, async () => {
    const proposal = await readProposal(home, id);
    if (!proposal) return { decision: "drop", reason: "missing" };
    const ledger = await readLedger(home);
    const agent = context.agent ?? proposal.agent;
    // Refused: leave the proposal where it is, for the same reason a refused
    // check leaves it (see checkProposal).
    const refusal = claimRefusal(ledger, proposal, agent);
    if (refusal) return { decision: "drop", reason: refusal };
    await appendLedgerLocked(home, { id, factKey: proposal.factKey ?? factKeyOf(proposal), agent, decision: "pushed", at: new Date(context.now ?? Date.now()).toISOString() });
    await removeProposal(home, id);
    return { decision: "push", proposal };
  });
}

// The state as JSON with every object's keys sorted, recursively, so two
// states that hold the same values in another order read alike. Arrays keep
// their order: a list's order is part of the state it describes.
function sortedJson(value) {
  // A value with toJSON (a Date, for one) is hashed as JSON.stringify writes it.
  if (value !== null && typeof value === "object" && typeof value.toJSON === "function") {
    return sortedJson(value.toJSON());
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${sortedJson(value[k])}`).join(",")}}`;
}

/**
 * Whether the source state is unchanged since the last look. Returns the
 * fingerprint of the collected state; equal fingerprints mean no model call.
 * The hash is over the keys in sorted order, so a collector that builds the
 * same state in another order is not a change.
 */
export function stateFingerprint(state) {
  return createHash("sha256").update(sortedJson(state ?? null)).digest("hex").slice(0, 16);
}

export async function readLastLook(home) {
  return readJson(join(home, "look.json"), null);
}

/** Records a look's fingerprint. The caller holds the shared lock. */
async function recordLookLocked(home, fingerprint, now = Date.now()) {
  await writeJsonAtomic(join(home, "look.json"), { fingerprint, at: new Date(now).toISOString() });
  return fingerprint;
}

export async function recordLook(home, fingerprint, now = Date.now()) {
  return withLock(home, () => recordLookLocked(home, fingerprint, now));
}

/**
 * The look in one operation: fingerprint the collected state, compare it with
 * the last look and record it when it moved, all under the shared lock. Two
 * looks that run at the same time therefore cannot both read the old
 * fingerprint and both report a change; the second sees the first's record.
 * Returns { fingerprint, unchanged }.
 */
export async function lookOnce(home, state, now = Date.now()) {
  const fingerprint = stateFingerprint(state);
  return withLock(home, async () => {
    const last = await readLastLook(home);
    const unchanged = last?.fingerprint === fingerprint;
    if (!unchanged) await recordLookLocked(home, fingerprint, now);
    return { fingerprint, unchanged };
  });
}

// ---- quiet-period trigger ----

export const DEFAULT_QUIET_MINUTES = 90;

/**
 * Whether a quiet look is due. A quiet period starts at the user's last
 * message (as the harness reports it, not a session file time) and holds one
 * look: the period is named by that message time, so a look already made for
 * it is not made again, and a newer message starts a new period.
 */
export function quietLookDue({ lastUserAt, lastLookFor, now, quietMs = DEFAULT_QUIET_MINUTES * 60000 }) {
  if (!Number.isFinite(lastUserAt) || !Number.isFinite(now)) return false;
  if (lastLookFor === lastUserAt) return false;
  return now - lastUserAt >= quietMs;
}

/** Decide and record a quiet look in one locked step. Returns { due, period }. */
export async function quietLookOnce(home, lastUserAt, now = Date.now(), quietMs) {
  return withLock(home, async () => {
    const saved = await readJson(join(home, "quiet.json"), null);
    const due = quietLookDue({ lastUserAt, lastLookFor: saved?.lastLookFor, now, quietMs });
    if (due) await writeJsonAtomic(join(home, "quiet.json"), { lastLookFor: lastUserAt, at: new Date(now).toISOString() });
    return { due, period: lastUserAt };
  });
}
