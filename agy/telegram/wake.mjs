#!/usr/bin/env node
// Antigravity CLI (agy) wake bridge for the shared Telegram MCP server.
// Reads a { text, message } JSON payload from stdin (invoked via TELEGRAM_WAKE_ARGV),
// enqueues a compact inline preview for the AGY notify hook, and wakes the active
// AGY conversation through `agentapi send-message --title=Telegram`.
// Zero dependencies; Node 20+.
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { appendFile, chmod, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readCliServerDiscovery } from "./server-client.mjs";

export function telegramHome(env = process.env) {
  return env.TELEGRAM_HOME || join(homedir(), ".telegram-mcp");
}

export function sanitizePreview(text, maxLen = 140) {
  const clean = String(text ?? "").replace(/\s+/g, " ").replaceAll("`", "'").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function formatSender(from) {
  if (!from) return "telegram";
  if (from.username) return `@${from.username}`;
  const full = [from.firstName, from.lastName].filter(Boolean).join(" ").trim();
  return full || `user:${from.id}`;
}

export function buildNoticePreview(message) {
  const parts = [];
  if (message?.chatType && message.chatType !== "private" && message.chatTitle) {
    parts.push(`[${message.chatTitle}]`);
  }
  const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
  for (const att of attachments) {
    if (att.kind === "document" && att.filename) {
      parts.push(`[document: ${att.filename}]`);
    } else if (att.kind) {
      parts.push(`[${att.kind}]`);
    }
  }
  if (message?.text) parts.push(message.text);
  const combined = parts.join(" ").trim() || "(update)";
  return sanitizePreview(combined, 140);
}

export async function enqueueInlineNotice(notifyQueueDir, conversationId, notice) {
  if (!notifyQueueDir || !conversationId) return;
  await mkdir(notifyQueueDir, { recursive: true, mode: 0o700 });
  await chmod(notifyQueueDir, 0o700).catch(() => {});
  const safeId = String(conversationId).replace(/[^a-zA-Z0-9._-]/g, "_");
  const queuePath = join(notifyQueueDir, `${safeId}.jsonl`);
  await appendFile(queuePath, JSON.stringify(notice) + "\n", { mode: 0o600 });
  await chmod(queuePath, 0o600).catch(() => {});
}

export function resolveAgentApiCommand(session, { fileExists = existsSync } = {}) {
  if (session.agentapiPath && fileExists(session.agentapiPath)) {
    return { cmd: session.agentapiPath, argsPrefix: [] };
  }
  if (session.agentapiExe) {
    return { cmd: session.agentapiExe, argsPrefix: ["agentapi"] };
  }
  throw new Error("no agentapi executable recorded in agy-session.json");
}

export function redactSecret(text, secret) {
  let out = String(text ?? "");
  if (secret) out = out.replaceAll(secret, "[REDACTED]");
  return out;
}

export async function deliverToAgy(
  payload,
  { home = telegramHome(), env = process.env, exec = execFile, fileExists = existsSync, title = "Telegram" } = {},
) {
  const sessionPath = join(home, "agy-session.json");
  let session;
  try {
    session = JSON.parse(await readFile(sessionPath, "utf8"));
  } catch (err) {
    throw new Error(`cannot read ${sessionPath}: ${err?.code || err?.message} (start an agy session with session-hook.mjs configured)`);
  }
  if (!session?.conversationId) {
    throw new Error("agy-session.json is missing conversationId");
  }

  const msg = payload?.message || null;
  const wakeText = String(payload?.text || "").trim();
  if (!wakeText) {
    throw new Error("wake payload is missing text");
  }

  let sender = "telegram";
  let preview = "";
  let finalWakeText = wakeText;
  if (msg && typeof msg === "object") {
    sender = formatSender(msg.from);
    preview = buildNoticePreview(msg);
    if (session.notifyQueueDir) {
      await enqueueInlineNotice(session.notifyQueueDir, session.conversationId, {
        ts: Date.now(),
        channel: "telegram",
        source: sender,
        text: preview,
      });
    }

    const chatId = msg.chatId ? String(msg.chatId) : "telegram";
    const overviewHint = `(AGY display note: start your visible reply with \`telegram · ${sender}: ${preview}\` and, if you reply on Telegram, a second line \`telegram · sent → ${chatId}: <short preview>\`.)`;
    finalWakeText = `${wakeText}\n${overviewHint}`;
  }

  const discovery = await readCliServerDiscovery(
    session.appDataDir ? { ...env, ANTIGRAVITY_APP_DATA_DIR: session.appDataDir } : env,
  );
  const lsAddress = discovery?.lsAddress || session.lsAddress || "";
  const csrfToken = discovery?.csrfToken || session.csrfToken || "";

  const { cmd, argsPrefix } = resolveAgentApiCommand(
    discovery?.exePath && !session.agentapiPath && !session.agentapiExe
      ? { ...session, agentapiExe: discovery.exePath }
      : session,
    { fileExists },
  );
  const args = [...argsPrefix, "send-message", `--title=${title || "Telegram"}`, session.conversationId, finalWakeText];
  const childEnv = {
    ...env,
    ...(lsAddress ? { ANTIGRAVITY_LS_ADDRESS: lsAddress } : {}),
    ...(csrfToken ? { ANTIGRAVITY_CSRF_TOKEN: csrfToken } : {}),
    ...(session.appDataDir ? { ANTIGRAVITY_APP_DATA_DIR: session.appDataDir } : {}),
    ANTIGRAVITY_CONVERSATION_ID: session.conversationId,
  };

  await new Promise((resolve, reject) => {
    exec(cmd, args, { env: childEnv, timeout: 10_000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (!err) return resolve();
      const detail = redactSecret((stderr || stdout || err.message || "").trim().slice(0, 300), csrfToken);
      reject(new Error(`agentapi send-message failed: ${detail}`));
    });
  });

  return { conversationId: session.conversationId, sender, preview };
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
  readStdin()
    .then((raw) => {
      const trimmed = raw.trim();
      if (!trimmed) throw new Error("empty stdin payload");
      return deliverToAgy(JSON.parse(trimmed));
    })
    .catch((err) => {
      process.stderr.write(`[agy-telegram-wake] ${err?.message ?? err}\n`);
      process.exit(1);
    });
}
