#!/usr/bin/env node
// Heartbeat MCP server: one stdio server every harness can load. It keeps the
// tick state, a task queue and a daily log, serves the tick prompt, and can
// optionally wake its host by sending a notification when a tick is due.
// No dependencies: newline-delimited JSON-RPC 2.0 over stdio.
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import * as core from "./lib/core.mjs";
import * as proactive from "./lib/proactive.mjs";
import * as idleCompact from "./lib/idle-compact.mjs";

async function readLastActivity(home, file) {
  if (file) return idleCompact.readLastActivity(file);
  return null;
}

const VERSION = "0.3.1";
const home = core.heartbeatHome();
const wakeMethod = process.env.HEARTBEAT_WAKE_METHOD || "";
const wakeCheckMs = core.positive(process.env.HEARTBEAT_WAKE_CHECK_MS, 60_000);
const startedAt = Date.now();

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const text = (value) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });

function recallArgv() {
  try {
    const argv = JSON.parse(process.env.HEARTBEAT_RECALL_ARGV || "null");
    return Array.isArray(argv) && argv.length > 0 && argv.every((a) => typeof a === "string") ? argv : null;
  } catch {
    return null;
  }
}

function runRecall(query) {
  const argv = recallArgv();
  if (!argv) return Promise.resolve({ status: "unconfigured" });
  return new Promise((resolve) => {
    execFile(argv[0], [...argv.slice(1), query], { timeout: 10_000, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) resolve({ status: "failed", reason: err.killed ? "timeout" : `exit ${err.code ?? "error"}` });
      else resolve({ status: "ok", output: stdout.trim().slice(0, 20_000) });
    });
  });
}

const tools = {
  heartbeat_status: {
    description: "Get heartbeat state, configuration and queue",
    inputSchema: { type: "object", properties: {} },
    run: async () => text({ state: await core.readState(home), config: await core.readConfig(home), queue: await core.listItems(home) }),
  },
  heartbeat_tick: {
    description: "Take the first due task from the queue, or report idle; records the tick time",
    inputSchema: { type: "object", properties: {} },
    run: async () => {
      const task = await core.dequeue(home);
      await core.writeState(home, { last_tick: new Date().toISOString(), mode: task ? "active" : "idle" });
      if (task) await core.appendLog(home, `tick: dequeued "${task}"`);
      if (task) return text({ status: "task", task });
      const { waiting, next_due } = await core.queueWaiting(home);
      return text(waiting ? { status: "idle", waiting, next_due } : { status: "idle" });
    },
  },
  heartbeat_prompt: {
    description: "Return the tick prompt: what to do on a scheduled tick",
    inputSchema: { type: "object", properties: {} },
    run: async () => text(await core.readPrompt(await core.readConfig(home))),
  },
  heartbeat_enqueue: {
    description: "Add a task to the heartbeat queue",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", minLength: 1 },
        front: { type: "boolean", description: "Put the task at the head of the queue" },
        not_before: { type: "string", description: "Date and time before which the task is not taken" },
      },
      required: ["task"],
    },
    run: async ({ task, front, not_before }) => {
      if (typeof task !== "string" || !task.trim()) throw new Error("task must be a non-empty string");
      const { id, length } = await core.enqueue(home, task, { front: front === true, notBefore: not_before });
      await core.appendLog(home, `enqueue: "${task}"`);
      return text({ queued: task, id, length });
    },
  },
  heartbeat_remove: {
    description: "Remove one queued task by its id (see heartbeat_status)",
    inputSchema: { type: "object", properties: { id: { type: "string", minLength: 1 } }, required: ["id"] },
    run: async ({ id }) => {
      if (typeof id !== "string" || !id.trim()) throw new Error("id must be a non-empty string");
      const removed = await core.removeTask(home, id);
      if (removed) await core.appendLog(home, `removed task ${id}`);
      return text({ removed });
    },
  },
  heartbeat_sleep: {
    description: "Send no tick for this many minutes (0 wakes at once; at most 1440)",
    inputSchema: { type: "object", properties: { minutes: { type: "number", minimum: 0, maximum: 1440 } }, required: ["minutes"] },
    run: async ({ minutes }) => {
      if (typeof minutes !== "number" || !(minutes >= 0 && minutes <= 1440)) throw new Error("minutes must be between 0 and 1440");
      const state = await core.sleepFor(home, minutes);
      await core.appendLog(home, state.sleep_until ? `sleep until ${state.sleep_until}` : "woken");
      return text({ sleep_until: state.sleep_until });
    },
  },
  heartbeat_clear_queue: {
    description: "Remove every queued task",
    inputSchema: { type: "object", properties: {} },
    run: async () => {
      await core.clearQueue(home);
      await core.appendLog(home, "queue cleared");
      return text({ cleared: true });
    },
  },
  heartbeat_log: {
    description: "Append one line to today's heartbeat log",
    inputSchema: { type: "object", properties: { entry: { type: "string", minLength: 1 } }, required: ["entry"] },
    run: async ({ entry }) => {
      if (typeof entry !== "string" || !entry.trim()) throw new Error("entry must be a non-empty string");
      await core.appendLog(home, entry);
      return text({ logged: true });
    },
  },
  heartbeat_read_log: {
    description: "Read today's heartbeat log",
    inputSchema: { type: "object", properties: {} },
    run: async () => text((await core.readLog(home)) || "(no entries today)"),
  },
  heartbeat_compact: {
    description: "Compact an idle session's context after it has been idle for a while (idle compaction). Reports whether a compaction is due and, with the configured serve URL and token, requests it.",
    inputSchema: {
      type: "object",
      properties: {
        last_activity_at: { type: "number", description: "Epoch ms of the session's last activity; null means idle since start" },
        force: { type: "boolean", description: "Compact now even if the idle window has not elapsed" },
        runtime_id: { type: "string", description: "Reasonix serve runtime id (default from config or r1)" },
      },
    },
    run: async ({ last_activity_at, force, runtime_id }) => {
      const state = await core.readState(home);
      const ic = await core.readIdleCompactConfig(home);
      const idleMinutes = core.positive(ic.idleMinutes, idleCompact.DEFAULT_IDLE_MINUTES);
      const maxPerDay = core.positive(ic.maxPerDay, idleCompact.DEFAULT_MAX_COMPACTS_PER_DAY);
      const serveUrl = ic.serveUrl || process.env.HEARTBEAT_SERVE_URL || "";
      const runtimeId = runtime_id || ic.runtimeId || process.env.HEARTBEAT_RUNTIME_ID || "r1";
      const tokenFile = ic.tokenFile || process.env.HEARTBEAT_SERVE_TOKEN_FILE || "";
      const now = Date.now();
      const lastActivityAt = typeof last_activity_at === "number" ? last_activity_at : null;
      const lastCompactAt = state.idle_compact_at ? Date.parse(state.idle_compact_at) : null;
      const day = new Date(now).toISOString().slice(0, 10);
      const compactsToday = state.idle_compact_day === day ? (Number(state.idle_compact_count) || 0) : 0;
      const decision = force
        ? { due: true, why: "forced" }
        : idleCompact.idleCompactDue({
            now,
            lastActivityAt,
            lastCompactAt,
            compactsToday,
            enabled: ic.enabled === true,
            idleMinutes,
            maxPerDay,
          });
      if (!decision.due) return text({ compacted: false, ...decision });
      if (!serveUrl) return text({ compacted: false, why: "unconfigured", decision: decision.why });
      const token = await idleCompact.readTokenFile(tokenFile);
      if (!token) return text({ compacted: false, why: "no-token", decision: decision.why });
      const result = await idleCompact.compactRuntime({ serveUrl, runtimeId, token });
      if (result.ok) {
        await core.writeState(home, {
          idle_compact_at: new Date(now).toISOString(),
          idle_compact_day: day,
          idle_compact_count: compactsToday + 1,
        });
        await core.appendLog(home, `idle-compact: runtime ${runtimeId} compacted (${decision.why})`);
      }
      return text({ compacted: result.ok, decision: decision.why, status: result.status, ...(result.ok ? {} : { error: result.error ?? result.body }) });
    },
  },
  heartbeat_recall: {
    description: "Query the configured memory recall command (HEARTBEAT_RECALL_ARGV) before acting on a tick",
    inputSchema: { type: "object", properties: { query: { type: "string", minLength: 1 } }, required: ["query"] },
    run: async ({ query }) => {
      if (typeof query !== "string" || !query.trim()) throw new Error("query must be a non-empty string");
      return text(await runRecall(query));
    },
  },
  proactive_look: {
    description: "Fingerprint the collected state for a background look; equal fingerprint means no model call",
    inputSchema: {
      type: "object",
      properties: { state: { description: "The collected state object" } },
      required: ["state"],
    },
    run: async ({ state }) => {
      // One operation under the shared lock: read, compare and record, so two
      // looks that run at the same time cannot both report a change for the
      // same state.
      return text(await proactive.lookOnce(home, state));
    },
  },
  proactive_quiet: {
    description: "Decide whether one look is due after the user has been quiet; one per quiet period, measured from the user's last message time (ms since epoch)",
    inputSchema: {
      type: "object",
      properties: { last_user_at: { type: "number" }, quiet_minutes: { type: "number", minimum: 1 }, now: { type: "number" } },
      required: ["last_user_at"],
    },
    run: async ({ last_user_at, quiet_minutes, now }) => text(await proactive.quietLookOnce(home, last_user_at, now, quiet_minutes ? quiet_minutes * 60000 : undefined)),
  },
  proactive_spool: {
    description: "Spool a prepared proposal (id, agent, title, sourceState, expiresAt) for the push gate",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1 },
        agent: { type: "string" },
        kind: { type: "string" },
        title: { type: "string" },
        text: { type: "string" },
        sourceState: { type: "string" },
        expiresAt: { type: "string" },
      },
      required: ["id"],
    },
    run: async (args) => {
      const record = await proactive.spoolProposal(home, args);
      return text({ spooled: record.id, factKey: record.factKey });
    },
  },
  proactive_check: {
    description: "Apply the push gate to a spooled proposal: push, wait, expire or drop",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1 },
        agent: { type: "string" },
        sourceState: { type: "string" },
        alreadyHandled: { type: "boolean" },
        now: { type: "number" },
      },
      required: ["id"],
    },
    run: async ({ id, ...rest }) => text(await proactive.checkProposal(home, id, rest)),
  },
  proactive_mark_pushed: {
    description: "Record that a spooled proposal was pushed and remove it from the spool",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", minLength: 1 }, agent: { type: "string" } },
      required: ["id"],
    },
    run: async ({ id, ...rest }) => text(await proactive.markPushed(home, id, rest)),
  },
  proactive_spool_list: {
    description: "List the proposals waiting in the spool",
    inputSchema: { type: "object", properties: {} },
    run: async () => text(await proactive.listSpool(home)),
  },
};

async function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => id !== undefined && send({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => id !== undefined && send({ jsonrpc: "2.0", id, error: { code, message } });
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "heartbeat", version: VERSION },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) });
    case "tools/call": {
      const tool = tools[params?.name];
      if (!tool) return fail(-32602, `unknown tool: ${params?.name}`);
      try {
        return reply(await tool.run(params?.arguments ?? {}));
      } catch (err) {
        return reply({ ...text(String(err?.message ?? err)), isError: true });
      }
    }
    default:
      if (method?.startsWith("notifications/")) return;
      return fail(-32601, `method not found: ${method}`);
  }
}

// Optional wake: when HEARTBEAT_WAKE_METHOD names a notification the host
// accepts, send { text: <tick prompt> } with that method when a tick is due.
let waking = false;
async function wakeIfDue() {
  if (waking) return;
  waking = true;
  try {
    await wake();
  } finally {
    waking = false;
  }
}

async function wake() {
  const cfg = await core.readConfig(home);
  if (!core.allowedHere(cfg, process.cwd())) return;
  if (!(await core.claimWake(home, { startedAt, cfg }))) return;
  send({ jsonrpc: "2.0", method: wakeMethod, params: { text: await core.readPrompt(cfg) } });
  await core.appendLog(home, "wake: tick sent");
}

let wakeTimer = null;
if (wakeMethod) {
  wakeTimer = setInterval(() => wakeIfDue().catch((err) => process.stderr.write(`heartbeat wake failed: ${err?.message ?? err}\n`)), wakeCheckMs);
}

// Optional idle compaction: when config.json has `idleCompact.enabled`, poll
// the same way the wake timer does and ask the serve runtime to compact when
// the session has been idle long enough. Off unless enabled.
const idleCompactCheckMs = core.positive(process.env.HEARTBEAT_IDLE_COMPACT_CHECK_MS, 60_000);
let compacting = false;
async function compactIfDue() {
  if (compacting) return;
  compacting = true;
  try {
    const cfg = await core.readConfig(home);
    const ic = await core.readIdleCompactConfig(home);
    if (!ic.enabled) return;
    if (!core.allowedHere(cfg, process.cwd())) return;
    const state = await core.readState(home);
    const now = Date.now();
    // The best shared signal is the last tick this server recorded; a harness
    // with a finer activity clock can point `idleCompact.lastActivityFile` at
    // a JSON file carrying `lastTickAt`/`last_activity_at` (epoch ms or ISO).
    const lastActivityAt = await readLastActivity(home, ic.lastActivityFile) ?? (state.last_tick ? Date.parse(state.last_tick) : null);
    const lastCompactAt = state.idle_compact_at ? Date.parse(state.idle_compact_at) : null;
    const day = new Date(now).toISOString().slice(0, 10);
    const compactsToday = state.idle_compact_day === day ? (Number(state.idle_compact_count) || 0) : 0;
    const decision = idleCompact.idleCompactDue({
      now, lastActivityAt, lastCompactAt, compactsToday,
      enabled: true, idleMinutes: ic.idleMinutes, maxPerDay: ic.maxPerDay,
    });
    if (!decision.due) return;
    const serveUrl = ic.serveUrl || process.env.HEARTBEAT_SERVE_URL || "";
    const tokenFile = ic.tokenFile || process.env.HEARTBEAT_SERVE_TOKEN_FILE || "";
    const token = await idleCompact.readTokenFile(tokenFile);
    if (!serveUrl || !token) return;
    const result = await idleCompact.compactRuntime({ serveUrl, runtimeId: ic.runtimeId, token });
    if (result.ok) {
      await core.writeState(home, { idle_compact_at: new Date(now).toISOString(), idle_compact_day: day, idle_compact_count: compactsToday + 1 });
      await core.appendLog(home, `idle-compact: runtime ${ic.runtimeId} compacted (${decision.why})`);
    }
  } finally {
    compacting = false;
  }
}
let compactTimer = null;
if (process.env.HEARTBEAT_IDLE_COMPACT_CHECK_MS !== "0") {
  compactTimer = setInterval(() => compactIfDue().catch((err) => process.stderr.write(`heartbeat idle-compact failed: ${err?.message ?? err}\n`)), idleCompactCheckMs);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
  }
  handle(msg).catch((err) => process.stderr.write(`heartbeat: ${err?.message ?? err}\n`));
});
rl.on("close", () => {
  if (wakeTimer) clearInterval(wakeTimer);
  if (compactTimer) clearInterval(compactTimer);
  process.exit(0);
});
