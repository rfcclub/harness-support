// Shared heartbeat core: configuration, tick prompt, task queue, daily log and
// the schedule rule. Plain Node ESM with no dependencies, so every harness
// adapter can use it.
import { readFile, writeFile, appendFile, mkdir, rename, rmdir, rm, readdir, lstat, unlink, utimes } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

export const DEFAULT_PROMPT = [
  "[heartbeat] Scheduled tick.",
  "1. If work is unfinished (a running script, a task you were given), continue it first.",
  "2. Take tasks from the queue with heartbeat_tick, one after another, until it reports idle or you have done five.",
  "3. If the queue has nothing due, read the live state of the work you are responsible for, queue concrete next steps and take them. If there is truly nothing, you may call heartbeat_sleep.",
  "4. Keep every standing rule. Ask before destructive or irreversible actions.",
  "5. Report to the owner only when there is a result worth reporting; otherwise stay silent.",
].join("\n");

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  intervalMinutes: 60,
  startDelayMinutes: 5,
  promptFile: null,
  onlyIn: null,
});

export function heartbeatHome(env = process.env) {
  return env.HEARTBEAT_HOME || join(homedir(), ".heartbeat");
}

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
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2));
  await rename(tmp, path);
}

export function positive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Reads <home>/config.json; unknown or invalid fields fall back to defaults. */
export async function readConfig(home) {
  const raw = await readJson(join(home, "config.json"), {});
  const cfg = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    enabled: cfg.enabled !== false,
    intervalMinutes: positive(cfg.intervalMinutes, DEFAULT_CONFIG.intervalMinutes),
    startDelayMinutes: Number(cfg.startDelayMinutes) >= 0 ? Number(cfg.startDelayMinutes) : DEFAULT_CONFIG.startDelayMinutes,
    promptFile: typeof cfg.promptFile === "string" && cfg.promptFile ? cfg.promptFile : join(home, "prompt.md"),
    onlyIn: Array.isArray(cfg.onlyIn) ? cfg.onlyIn.filter((p) => typeof p === "string" && p) : null,
  };
}

/**
 * Reads the optional `idleCompact` block from <home>/config.json on its own,
 * so readConfig keeps its stable shape for every existing caller.
 * Off unless `enabled` is true.
 */
export async function readIdleCompactConfig(home) {
  const raw = await readJson(join(home, "config.json"), {});
  const cfg = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const ic = cfg.idleCompact && typeof cfg.idleCompact === "object" && !Array.isArray(cfg.idleCompact) ? cfg.idleCompact : {};
  return {
    enabled: ic.enabled === true,
    idleMinutes: positive(ic.idleMinutes, 60),
    maxPerDay: positive(ic.maxPerDay, 4),
    serveUrl: typeof ic.serveUrl === "string" && ic.serveUrl ? ic.serveUrl : "",
    tokenFile: typeof ic.tokenFile === "string" && ic.tokenFile ? ic.tokenFile : "",
    runtimeId: typeof ic.runtimeId === "string" && ic.runtimeId ? ic.runtimeId : "r1",
    lastActivityFile: typeof ic.lastActivityFile === "string" && ic.lastActivityFile ? ic.lastActivityFile : "",
  };
}

/**
 * Whether a host started in `cwd` may tick. With `onlyIn` set, only a
 * directory equal to or inside one of its entries ticks; unset, every one does.
 */
export function allowedHere(cfg, cwd) {
  if (!cfg.onlyIn) return true;
  const norm = (p) => p.replace(/\/+$/, "");
  return cfg.onlyIn.some((root) => cwd === norm(root) || cwd.startsWith(norm(root) + "/"));
}

/** The tick prompt: the configured prompt file when it has text, else the generic default. */
export async function readPrompt(cfg) {
  try {
    const text = (await readFile(cfg.promptFile, "utf8")).trim();
    if (text) return text;
  } catch {}
  return DEFAULT_PROMPT;
}

/**
 * Whether a tick is due. A tick fires when the heartbeat is enabled, the
 * start delay has passed, a full interval has passed since the last tick, and
 * no earlier tick is still waiting to start.
 */
export function isDue({ now, startedAt, lastFireAt, pendingSince, cfg }) {
  if (!cfg.enabled) return false;
  const interval = cfg.intervalMinutes * 60_000;
  if (now - (startedAt ?? 0) < cfg.startDelayMinutes * 60_000) return false;
  if (pendingSince != null && now - pendingSince < interval) return false;
  return lastFireAt == null || now - lastFireAt >= interval;
}

// ---- state ----
export const defaultState = { mode: "idle", sleep_until: null, last_tick: null };

export async function readState(home) {
  return { ...defaultState, ...(await readJson(join(home, "state.json"), {})) };
}

// Read-modify-write of the state and queue files runs one at a time: in this
// process through a promise chain, and across the processes that share a home
// (one server per session) through a lock directory. The directory holds one
// file named after its holder, who keeps that file's mtime fresh; a lock whose
// files have all gone stale belonged to a process that died.
export const lockTimings = { staleMs: 10_000, waitMs: 15_000 };
// What renaming onto a lock that is already there fails with, by platform.
const LOCK_HELD = new Set(["EEXIST", "ENOTEMPTY", "ENOTDIR", "EPERM", "EACCES"]);

const isStale = (path) =>
  lstat(path).then((s) => Date.now() - s.mtimeMs > lockTimings.staleMs, () => false);

const isEmptyDir = (path) =>
  readdir(path).then((names) => names.length === 0, () => false);

/**
 * Removes a dead holder's lock. Only that holder's own files are unlinked, and
 * rmdir refuses a directory with anything in it, so a lock taken meanwhile by
 * someone else stays.
 */
async function breakStaleLock(lock) {
  let names;
  try {
    names = await readdir(lock);
  } catch (err) {
    // A plain file where the lock should be; unlink cannot remove a directory.
    if (err.code === "ENOTDIR" && (await isStale(lock))) await unlink(lock).catch(() => {});
    return;
  }
  // An empty directory is judged by its own age.
  if (!names.length && !(await isStale(lock))) return;
  for (const name of names) if (!(await isStale(join(lock, name)))) return;
  for (const name of names) await unlink(join(lock, name)).catch(() => {});
  await rmdir(lock).catch(() => {});
}

// The refresh timer cannot fire while the holder's event loop is blocked, so a
// holder blocked for longer than staleMs can lose its lock and still be inside.
// Every write made under the lock first checks that the holder's file is still
// there and fresh, and throws if not. The check narrows the window, it does not
// close it: a block that starts after the check can still overlap a new holder.
const held = new AsyncLocalStorage();

/** Throws when the lock this code runs under was taken over; a no-op outside a lock. */
export async function assertHeld() {
  const ctx = held.getStore();
  if (!ctx) return;
  if (!(await lstat(ctx.file).then((s) => Date.now() - s.mtimeMs <= lockTimings.staleMs, () => false))) {
    throw new Error("the heartbeat lock was lost while held; the write was not made");
  }
}

/**
 * Removes the `.lock.<uuid>` directories that waiters killed before they could
 * clean up. A live waiter refreshes its file on every pass, so a directory is
 * only removed once everything in it is stale (an empty one by its own age).
 */
async function sweepStaleAside(home) {
  let entries;
  try {
    entries = await readdir(home);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(".lock.")) continue;
    const dir = join(home, name);
    let inside;
    try {
      inside = await readdir(dir);
    } catch {
      continue;
    }
    if (!inside.length && !(await isStale(dir))) continue;
    let live = false;
    for (const f of inside) if (!(await isStale(join(dir, f)))) live = true;
    if (!live) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function withLock(home, fn) {
  await mkdir(home, { recursive: true });
  const lock = join(home, ".lock");
  const owner = randomUUID();
  await sweepStaleAside(home);
  // Built aside and renamed into place, so a held lock is never empty.
  const mine = join(home, `.lock.${owner}`);
  const touch = (dir) => {
    const now = new Date();
    return utimes(join(dir, owner), now, now);
  };
  await mkdir(mine);
  try {
    await writeFile(join(mine, owner), "");
    const deadline = Date.now() + lockTimings.waitMs;
    for (;;) {
      // Fresh at the moment it becomes the lock, however long the wait was.
      await touch(mine);
      try {
        // rename(2) on POSIX replaces an empty target directory, so an empty
        // lock (a holder on the previous code) is checked for before renaming.
        if (await isEmptyDir(lock)) throw Object.assign(new Error("held"), { code: "ENOTEMPTY" });
        await rename(mine, lock);
        break;
      } catch (err) {
        if (!LOCK_HELD.has(err.code)) throw err;
      }
      // Checked on every pass, also when a stale lock cannot be removed.
      if (Date.now() > deadline) throw new Error("the heartbeat home stayed locked");
      await breakStaleLock(lock);
      await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 20));
    }
  } catch (err) {
    await rm(mine, { recursive: true, force: true });
    throw err;
  }
  const refresh = setInterval(() => touch(lock).catch(() => {}), lockTimings.staleMs / 4);
  try {
    return await held.run({ file: join(lock, owner) }, fn);
  } finally {
    clearInterval(refresh);
    // Fails for a lock that is no longer ours, which then stays.
    await unlink(join(lock, owner)).then(() => rmdir(lock)).catch(() => {});
  }
}

let writes = Promise.resolve();
function serial(home, fn) {
  const run = writes.then(() => withLock(home, fn));
  writes = run.catch(() => {});
  return run;
}

export function writeState(home, patch) {
  return serial(home, async () => {
    const next = { ...(await readState(home)), ...patch };
    await writeJsonAtomic(join(home, "state.json"), next);
    return next;
  });
}

/**
 * Whether the wake timer may send a tick now. The check and the record of it
 * run as one step, so a sleep requested before it is never overtaken.
 */
export function claimWake(home, { startedAt, cfg, now = Date.now() }) {
  return serial(home, async () => {
    const state = await readState(home);
    if (isAsleep(state, now)) return false;
    const lastFireAt = state.wake_last_fire_at ? Date.parse(state.wake_last_fire_at) : null;
    if (!isDue({ now, startedAt, lastFireAt, pendingSince: null, cfg })) return false;
    await writeJsonAtomic(join(home, "state.json"), { ...state, wake_last_fire_at: new Date(now).toISOString() });
    return true;
  });
}

// ---- sleep ----
/** No tick is sent until `minutes` from now; zero wakes at once. */
export function sleepFor(home, minutes, now = Date.now()) {
  return writeState(home, { sleep_until: minutes > 0 ? new Date(now + minutes * 60_000).toISOString() : null });
}

export function isAsleep(state, now = Date.now()) {
  return Date.parse(state?.sleep_until ?? "") > now;
}

// ---- queue ----
async function loadQueue(home) {
  const q = await readJson(join(home, "queue.json"), []);
  if (!Array.isArray(q)) return [];
  // Items written before ids existed get one derived from their content.
  return q.map((item) => (item.id ? item : {
    ...item,
    id: createHash("sha256").update(`${item.enqueued_at}\n${item.task}`).digest("hex").slice(0, 8),
  }));
}

const saveQueue = (home, q) => writeJsonAtomic(join(home, "queue.json"), q);
const isDueTask = (item, now) => !(Date.parse(item.not_before ?? "") > now);

/** Adds a task, at the end unless `front`; `notBefore` holds it until that time. */
export async function enqueue(home, task, { front = false, notBefore } = {}) {
  const item = { id: randomUUID().slice(0, 8), task, enqueued_at: new Date().toISOString() };
  if (notBefore !== undefined) {
    const at = Date.parse(notBefore);
    if (!Number.isFinite(at)) throw new Error("not_before must be a date and time, for example 2026-01-31T09:00:00Z");
    item.not_before = new Date(at).toISOString();
  }
  return serial(home, async () => {
    const q = await loadQueue(home);
    if (front) q.unshift(item);
    else q.push(item);
    await saveQueue(home, q);
    return { id: item.id, length: q.length };
  });
}

/** Takes the first task that is due; tasks still waiting keep their place. */
export function dequeue(home, now = Date.now()) {
  return serial(home, async () => {
    const q = await loadQueue(home);
    const index = q.findIndex((item) => isDueTask(item, now));
    if (index < 0) return null;
    const [item] = q.splice(index, 1);
    await saveQueue(home, q);
    return item.task;
  });
}

/** How many tasks are not yet due, and when the earliest one will be. */
export async function queueWaiting(home, now = Date.now()) {
  const times = (await loadQueue(home)).filter((item) => !isDueTask(item, now)).map((item) => item.not_before).sort();
  return { waiting: times.length, next_due: times[0] ?? null };
}

export function removeTask(home, id) {
  return serial(home, async () => {
    const q = await loadQueue(home);
    const rest = q.filter((item) => item.id !== id);
    if (rest.length === q.length) return false;
    await saveQueue(home, rest);
    return true;
  });
}

export const listItems = loadQueue;

export async function listQueue(home) {
  return (await loadQueue(home)).map((item) => item.task);
}

export function clearQueue(home) {
  return serial(home, () => saveQueue(home, []));
}

// ---- daily log ----
// Files are named by UTC date, the same clock as the entry timestamps.
export function logPath(home, date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return join(home, "logs", String(y), m, `${y}-${m}-${d}.md`);
}

export async function appendLog(home, entry, date = new Date()) {
  const path = logPath(home, date);
  await mkdir(dirname(path), { recursive: true });
  const line = String(entry).replace(/\s+/g, " ").trim();
  await appendFile(path, `- [${date.toISOString()}] ${line}\n`);
}

export async function readLog(home, date = new Date()) {
  try {
    return await readFile(logPath(home, date), "utf8");
  } catch {
    return "";
  }
}
