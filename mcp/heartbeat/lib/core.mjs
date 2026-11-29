// Shared heartbeat core: configuration, tick prompt, task queue, daily log and
// the schedule rule. Plain Node ESM with no dependencies, so every harness
// adapter can use it.
import { readFile, writeFile, appendFile, mkdir, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

export const DEFAULT_PROMPT = [
  "[heartbeat] Scheduled tick.",
  "1. If work is unfinished (a running script, a task you were given), continue it and do nothing else.",
  "2. Otherwise read the live state of the work you are responsible for and do the single most valuable thing.",
  "3. Keep every standing rule. Ask before destructive or irreversible actions.",
  "4. Report to the owner only when there is a result worth reporting; otherwise stay silent.",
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
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2));
  await rename(tmp, path);
}

function positive(value, fallback) {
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

export async function writeState(home, patch) {
  const next = { ...(await readState(home)), ...patch };
  await writeJsonAtomic(join(home, "state.json"), next);
  return next;
}

// ---- queue ----
async function loadQueue(home) {
  const q = await readJson(join(home, "queue.json"), []);
  return Array.isArray(q) ? q : [];
}

export async function enqueue(home, task) {
  const q = await loadQueue(home);
  q.push({ task, enqueued_at: new Date().toISOString() });
  await writeJsonAtomic(join(home, "queue.json"), q);
  return q.length;
}

export async function dequeue(home) {
  const [first, ...rest] = await loadQueue(home);
  if (!first) return null;
  await writeJsonAtomic(join(home, "queue.json"), rest);
  return first.task;
}

export async function listQueue(home) {
  return (await loadQueue(home)).map((item) => item.task);
}

export async function clearQueue(home) {
  await writeJsonAtomic(join(home, "queue.json"), []);
}

// ---- daily log ----
export function logPath(home, date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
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
