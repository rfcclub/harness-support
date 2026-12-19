#!/usr/bin/env node
// Antigravity CLI (agy) hook for the shared Telegram MCP server.
//
// 1. On SessionStart / PreInvocation: writes active AGY session metadata
//    (conversationId, agentapi path, LS address, CSRF token, notify queue dir)
//    atomically with mode 0600 to $TELEGRAM_HOME/agy-session.json so wake.mjs
//    always targets the active conversation.
// 2. On PostToolUse (when TELEGRAM_AGY_RECORD_OUTBOUND !== "0"): enqueues a
//    compact outbound preview when a telegram_send_* / telegram_react tool runs.
// 3. On PreInvocation / PostInvocation (when TELEGRAM_AGY_DRAIN_NOTIFY === "1"):
//    atomically drains the notify-queue file and emits injectSteps.userMessage
//    so inline previews render directly inside the AGY thread.
//
// Zero dependencies; Node 20+.
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { appendFile, chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function telegramHome(env = process.env) {
  return env.TELEGRAM_HOME || join(homedir(), ".telegram-mcp");
}

function appDataDir(env = process.env) {
  return env.ANTIGRAVITY_APP_DATA_DIR || join(env.HOME || homedir(), ".gemini", "antigravity-cli");
}

function safeId(id) {
  return String(id || "").replace(/[^a-zA-Z0-9._-]/g, "_");
}

function sanitizePreview(text, maxLen = 140) {
  const clean = String(text ?? "").replace(/\s+/g, " ").replaceAll("`", "'").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

async function writeJsonAtomic(filePath, data, mode = 0o600) {
  await mkdir(join(filePath, ".."), { recursive: true, mode: 0o700 });
  await chmod(join(filePath, ".."), 0o700).catch(() => {});
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
    await chmod(tmp, mode).catch(() => {});
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

function pairStatePaths(env = process.env) {
  const candidates = [];
  if (env.AGY_PAIR_HOME) candidates.push(join(env.AGY_PAIR_HOME, "state.json"));
  candidates.push(join(dirname(telegramHome(env)), ".agy-pair", "state.json"));
  candidates.push(join(env.HOME || homedir(), ".agy-pair", "state.json"));
  return [...new Set(candidates)];
}

export async function isPairWorkerSession(input = {}, conversationId = "", env = process.env) {
  if (env.TELEGRAM_AGY_SKIP_SESSION_RECORD === "1" || env.AGY_PAIR_WORKER === "1") {
    return true;
  }
  const agentName = String(
    input.agent || input.agentName || input.agent_name || env.ANTIGRAVITY_AGENT || "",
  ).trim();
  const configuredWorkerAgent = String(env.AGY_PAIR_WORKER_AGENT || "pair-worker").trim();
  if (agentName && configuredWorkerAgent && agentName === configuredWorkerAgent) {
    return true;
  }
  if (!conversationId && !agentName) return false;

  for (const statePath of pairStatePaths(env)) {
    const state = await readJsonSafe(statePath);
    if (!state || typeof state !== "object") continue;
    const worker = state.worker && typeof state.worker === "object" ? state.worker : null;
    if (agentName && state.workerAgent && agentName === String(state.workerAgent).trim()) {
      return true;
    }
    if (conversationId && worker) {
      if (
        worker.conversationId === conversationId ||
        worker.previousConversationId === conversationId ||
        (Array.isArray(worker.knownConversationIds) && worker.knownConversationIds.includes(conversationId))
      ) {
        return true;
      }
    }
  }
  return false;
}

export async function recordAgySession(input = {}, env = process.env) {
  const conversationId = input.conversationId || input.conversation_id || env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!conversationId) return null;
  if (await isPairWorkerSession(input, conversationId, env)) return null;

  const sessionPath = join(telegramHome(env), "agy-session.json");
  const prev = (await readJsonSafe(sessionPath)) || {};
  const dataDir = appDataDir(env);
  const candidateShim = join(dataDir, "bin", "agentapi");
  const session = {
    ...prev,
    conversationId,
    agentapiPath: existsSync(candidateShim) ? candidateShim : prev.agentapiPath || "",
    agentapiExe: env.ANTIGRAVITY_AGENTAPI_EXE || prev.agentapiExe || "",
    // AGY injects LS address and CSRF token into tool shells, not hook processes;
    // never overwrite previously registered credentials with empty strings.
    lsAddress: env.ANTIGRAVITY_LS_ADDRESS || prev.lsAddress || "",
    csrfToken: env.ANTIGRAVITY_CSRF_TOKEN || prev.csrfToken || "",
    appDataDir: dataDir,
    notifyQueueDir: join(dataDir, "notify-queue"),
    updatedAt: new Date().toISOString(),
  };

  await writeJsonAtomic(sessionPath, session, 0o600);
  return session;
}

function parseMaybeJson(value) {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" ? value : {};
}

export function extractOutboundTelegramNotice(input = {}) {
  if (input.error) return null;

  const rawTool = String(input.toolCall?.name || input.tool_name || input.toolName || "");
  const rawArgs = parseMaybeJson(input.toolCall?.args || input.tool_input || input.toolInput || input.arguments);
  if (!rawTool) return null;

  let toolName = rawTool;
  let args = rawArgs;
  const lowerRaw = rawTool.toLowerCase();
  if (lowerRaw === "call_mcp_tool" || lowerRaw === "mcp_tool") {
    toolName = String(rawArgs.ToolName || rawArgs.toolName || rawArgs.tool || "");
    args = parseMaybeJson(rawArgs.Arguments ?? rawArgs.arguments);
  }

  if (!toolName.startsWith("telegram_")) return null;
  const chatId = args?.chat_id !== undefined && args?.chat_id !== null ? String(args.chat_id) : "";
  const source = chatId ? `sent → ${chatId}` : "sent";

  if (toolName === "telegram_send_message") {
    return { ts: Date.now(), channel: "telegram", source, text: sanitizePreview(args.text || "(message)") };
  }
  if (toolName === "telegram_send_photo") {
    const label = args.filename || (args.file_path ? basename(String(args.file_path)) : "photo");
    const body = args.caption ? `[photo: ${label}] ${args.caption}` : `[photo: ${label}]`;
    return { ts: Date.now(), channel: "telegram", source, text: sanitizePreview(body) };
  }
  if (toolName === "telegram_send_document") {
    const label = args.filename || (args.file_path ? basename(String(args.file_path)) : "document");
    const body = args.caption ? `[document: ${label}] ${args.caption}` : `[document: ${label}]`;
    return { ts: Date.now(), channel: "telegram", source, text: sanitizePreview(body) };
  }
  if (toolName === "telegram_send_media") {
    const kind = args.kind || "media";
    const label = args.filename || (args.file_path ? basename(String(args.file_path)) : kind);
    const body = args.caption ? `[${kind}: ${label}] ${args.caption}` : `[${kind}: ${label}]`;
    return { ts: Date.now(), channel: "telegram", source, text: sanitizePreview(body) };
  }
  if (toolName === "telegram_react") {
    const emoji = args.emoji || "clear";
    return { ts: Date.now(), channel: "telegram", source, text: sanitizePreview(`[react ${emoji}] msg #${args.message_id || "?"}`) };
  }
  return null;
}

export async function enqueueNotice(notifyQueueDir, conversationId, notice) {
  if (!notifyQueueDir || !conversationId || !notice) return;
  await mkdir(notifyQueueDir, { recursive: true, mode: 0o700 });
  await chmod(notifyQueueDir, 0o700).catch(() => {});
  const queuePath = join(notifyQueueDir, `${safeId(conversationId)}.jsonl`);
  await appendFile(queuePath, JSON.stringify(notice) + "\n", { mode: 0o600 });
  await chmod(queuePath, 0o600).catch(() => {});
}

export async function drainNotices(notifyQueueDir, conversationId) {
  if (!notifyQueueDir || !conversationId) return [];
  const queuePath = join(notifyQueueDir, `${safeId(conversationId)}.jsonl`);
  const claimed = `${queuePath}.draining.${process.pid}.${Date.now()}`;
  try {
    await rename(queuePath, claimed);
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  try {
    const raw = await readFile(claimed, "utf8");
    const items = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        items.push(JSON.parse(line));
      } catch {
        // Ignore malformed queue line.
      }
    }
    return items;
  } finally {
    await unlink(claimed).catch(() => {});
  }
}

export async function handleHookEvent(input = {}, env = process.env) {
  const event = String(input.hookEventName || input.hook_event_name || input.event || "");
  const conversationId = input.conversationId || input.conversation_id || env.ANTIGRAVITY_CONVERSATION_ID || "";
  const notifyQueueDir = join(appDataDir(env), "notify-queue");
  const recordOutbound = env.TELEGRAM_AGY_RECORD_OUTBOUND !== "0";
  const drainEnabled = env.TELEGRAM_AGY_DRAIN_NOTIFY === "1";

  if (await isPairWorkerSession(input, conversationId, env)) {
    return {};
  }

  if (event === "SessionStart" || event === "PreInvocation") {
    await recordAgySession(input, env);
  }

  if (event === "PostToolUse" && recordOutbound && conversationId) {
    const notice = extractOutboundTelegramNotice(input);
    if (notice) await enqueueNotice(notifyQueueDir, conversationId, notice);
    return {};
  }

  if ((event === "PreInvocation" || event === "PostInvocation") && drainEnabled && conversationId) {
    const items = await drainNotices(notifyQueueDir, conversationId);
    if (items.length > 0) {
      const lines = items.map((n) => `\`${n.channel} · ${n.source}: ${n.text}\``);
      return { injectSteps: [{ userMessage: lines.join("\n") }] };
    }
  }

  return {};
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  if (process.argv.includes("--register")) {
    recordAgySession({}, process.env)
      .then((session) => {
        if (!session) {
          process.stderr.write("[agy-telegram-hook] ANTIGRAVITY_CONVERSATION_ID is not set (run inside an agy session)\n");
          process.exit(64);
        }
        process.stdout.write(JSON.stringify({
          ok: true,
          conversationId: session.conversationId,
          agentapiPath: session.agentapiPath,
          hasLsAddress: Boolean(session.lsAddress),
          hasCsrfToken: Boolean(session.csrfToken),
        }) + "\n");
      })
      .catch((err) => {
        process.stderr.write(`[agy-telegram-hook] ${err?.message ?? err}\n`);
        process.exit(1);
      });
  } else {
    readStdin()
      .then(async (raw) => {
        const input = raw.trim() ? JSON.parse(raw) : {};
        const out = await handleHookEvent(input, process.env);
        process.stdout.write(JSON.stringify(out || {}) + "\n");
      })
      .catch((err) => {
        process.stderr.write(`[agy-telegram-hook] ${err?.message ?? err}\n`);
        process.stdout.write("{}\n");
      });
  }
}
