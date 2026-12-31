// Idle compaction: compact a session's context after it has been idle for a
// while, the way Claude Code does automatically. Plain Node ESM, no deps.
//
// The rule is pure and exported on its own so a property checker can read it
// without touching the filesystem; the HTTP call below is the one side effect.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const DEFAULT_IDLE_MINUTES = 60;
export const DEFAULT_MAX_COMPACTS_PER_DAY = 4;
export const DEFAULT_MIN_SESSION_TOKENS = 20_000;

/**
 * Whether an idle compaction is due.
 *
 * `now` and `lastActivityAt` are epoch milliseconds (lastActivityAt may be
 * null for a session that has never been active — it is treated as idle since
 * `startedAt`). `lastCompactAt` is the last idle compaction's epoch ms or null.
 * `compactsToday` counts idle compactions already done in the current day.
 *
 * Returns { due, why } with a stable `why` for tests and logs:
 *   "disabled"      — the feature is off
 *   "not-idle"      — activity is newer than the idle window
 *   "recent"        — a compaction already happened inside the window
 *   "daily-budget"  — the day's cap is spent
 *   "due"           — compact now
 */
export function idleCompactDue({
  now,
  lastActivityAt = null,
  lastCompactAt = null,
  compactsToday = 0,
  enabled = true,
  idleMinutes = DEFAULT_IDLE_MINUTES,
  maxPerDay = DEFAULT_MAX_COMPACTS_PER_DAY,
}) {
  if (!enabled) return { due: false, why: "disabled" };
  if (!(idleMinutes > 0)) return { due: false, why: "disabled" };
  if (lastActivityAt != null && now - lastActivityAt < idleMinutes * 60_000) {
    return { due: false, why: "not-idle" };
  }
  if (lastCompactAt != null && now - lastCompactAt < idleMinutes * 60_000) {
    return { due: false, why: "recent" };
  }
  if (compactsToday >= maxPerDay) return { due: false, why: "daily-budget" };
  return { due: true, why: "due" };
}

/** Whether a session has enough context to be worth compacting. */
export function hasEnoughContext({ tokens = 0, minTokens = DEFAULT_MIN_SESSION_TOKENS } = {}) {
  return Number.isFinite(tokens) && tokens >= minTokens;
}

/**
 * POSTs to a Reasonix serve runtime's compact endpoint.
 *
 * The serve build this repo targets exposes `POST /rt/<id>/compact` with a
 * bearer token, the same auth the inbox items route uses. A build without the
 * route answers 404, which is reported as `{ ok: false, status: 404 }` rather
 * than an exception so the caller can fall back to a plain tick prompt.
 */
export async function compactRuntime({
  serveUrl,
  runtimeId = "r1",
  token,
  fetchImpl = fetch,
  timeoutMs = 20_000,
}) {
  if (!serveUrl) throw new Error("serveUrl is required");
  if (!token) throw new Error("token is required");
  const url = `${serveUrl.replace(/\/+$/, "")}/rt/${encodeURIComponent(runtimeId)}/compact`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { ok: false, status: 0, error: String(err?.message ?? err) };
  }
  const body = await res.text().catch(() => "");
  return { ok: res.ok, status: res.status, body: body.slice(0, 500) };
}

/** Reads a token file (trimmed), or "" when it cannot be read. */
export async function readTokenFile(path) {
  if (!path) return "";
  try {
    return (await readFile(path, "utf8")).trim();
  } catch {
    return "";
  }
}

/** The idle-compaction state file path beside the heartbeat state. */
export function compactStatePath(home) {
  return join(home, "idle-compact.json");
}

/**
 * Reads an external activity timestamp: a JSON file carrying `lastTickAt`
 * (ISO string, the reasonixia heartbeat state shape) or `last_activity_at`
 * (epoch ms). Returns epoch ms or null when the file is absent or invalid.
 */
export async function readLastActivity(file) {
  if (!file) return null;
  try {
    const raw = JSON.parse(await readFile(file, "utf8"));
    if (typeof raw?.last_activity_at === "number") return raw.last_activity_at;
    const iso = raw?.lastTickAt ?? raw?.last_tick;
    if (typeof iso === "string") {
      const at = Date.parse(iso);
      return Number.isFinite(at) ? at : null;
    }
    return null;
  } catch {
    return null;
  }
}
