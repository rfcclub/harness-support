#!/usr/bin/env node
// Standalone Telegram bridge and heartbeat daemon for Antigravity CLI (agy)
// running in shared-server mode (AGY_ENABLE_SHARED_SERVER=1 agy server).
//
// Responsibilities:
// 1. Ensures the agy shared server is running and keeps agy-session.json synced.
// 2. Holds the exclusive Telegram poller lock (via mcp/telegram/lib/poller.mjs)
//    so polling stays alive across agy server restarts and headless periods.
// 3. Handles /model, /new, /compact, /restart, /status, and /help directly.
// 4. Serializes regular Telegram turns onto the active agy conversation, honoring
//    the pinned model and falling back to sending the text response if the agent
//    did not call telegram_send_* during the turn.
// 5. Runs a periodic heartbeat (default 55 minutes) to keep the shared server
//    alive, resume pending work, and send a concise progress report to Telegram.
//
// Zero dependencies; Node 20+.
import { execFile } from "node:child_process";
import { realpathSync, watch } from "node:fs";
import { mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pairHome } from "../pair/controller.mjs";
import { createPoller, formatWakeText } from "../../mcp/telegram/lib/poller.mjs";
import { loadToken, readAccess, readLastOutbound } from "../../mcp/telegram/lib/store.mjs";
import { createTelegramApi, splitText, TELEGRAM_MAX_TEXT } from "../../mcp/telegram/lib/telegram-api.mjs";
import {
  addSessionUsage,
  compactMainSession,
  handleCallbackQuery,
  handleSlashCommand,
  parseSlashCommand,
  prewarmModelsCache,
  resolveMainAutoCompactTokens,
  sessionUsageTokenCount,
  TELEGRAM_BOT_COMMANDS,
} from "./commands.mjs";
import {
  ensureServerRunning,
  getServerStatus,
  readAgySession,
  resolveAgyBin,
  runAgyPrintTurn,
  syncDiscoveryToSession,
  telegramHome,
  updateAgySession,
} from "./server-client.mjs";
import { buildNoticePreview, deliverToAgy, enqueueInlineNotice, formatSender } from "./wake.mjs";

export function parseInteractiveTuiPsOutput(psOutput, { agent = "" } = {}) {
  const targetAgent = String(agent || "").trim();
  const nonInteractiveRe = /(?:^|\s)(?:server|agentapi|models|conversations|acp)(?:\s|$)|(?:^|\s)(?:-p|--print|--output-format)(?:\s|=|$)/;
  for (const rawLine of String(psOutput || "").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^\d+\s+(\S+)\s+([\s\S]+)$/.exec(line);
    if (!match) continue;
    const tty = match[1];
    const args = match[2];
    if (!tty || tty === "??" || tty === "?" || tty === "-") continue;
    if (!/(?:^|\/|\s)agy(?:\s|$)/.test(args)) continue;
    if (nonInteractiveRe.test(args)) continue;
    if (targetAgent) {
      const escaped = targetAgent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const agentRe = new RegExp(`(?:^|\\s)--agent(?:=|\\s+)${escaped}(?:\\s|$)`);
      if (!agentRe.test(args)) continue;
    }
    return true;
  }
  return false;
}

export function detectInteractiveTui({ agent = "", exec = execFile } = {}) {
  return new Promise((resolve) => {
    exec("ps", ["-eww", "-o", "pid=,tty=,args="], { timeout: 3_000, maxBuffer: 4 << 20 }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(parseInteractiveTuiPsOutput(stdout, { agent }));
    });
  });
}

export function parseAddDirs(raw) {
  const value = String(raw || "").trim();
  if (!value) return [];
  if (value.startsWith("[")) {
    try {
      const arr = JSON.parse(value);
      if (Array.isArray(arr)) return arr.map((x) => String(x).trim()).filter(Boolean);
    } catch {
      // Fall back to colon-separated parsing.
    }
  }
  return value.split(":").map((x) => x.trim()).filter(Boolean);
}

const AUTH_ERROR_RE =
  /not logged into antigravity|unauthenticated|invalid_grant|token expired|re-?login|login required|authentication required|\b401\b/i;

export function isAuthError(err) {
  return AUTH_ERROR_RE.test(String(err?.message ?? err ?? ""));
}

const TRANSIENT_AUTH_STATUS_RE =
  /\b(?:unavailable|deadline_exceeded|context deadline exceeded|timed? out|transient|econnreset|econnrefused|network)\b/i;

export function isAuthHealthy(status) {
  if (!status || typeof status !== "object") return true;
  const auth = String(status.auth || "").trim().toLowerCase();
  if (!auth) return true;
  return auth === "ok";
}

export function isTransientAuthStatus(status) {
  if (!status || typeof status !== "object") return false;
  const auth = String(status.auth || "").trim();
  return Boolean(auth) && TRANSIENT_AUTH_STATUS_RE.test(auth);
}

export function tagDaemonServerPrompt(prompt, channel = "daemon") {
  const body = String(prompt ?? "");
  const tag = `[AGY_ROLE: server | channel=${channel}]`;
  if (body.startsWith("[AGY_ROLE:")) return body;
  return `${tag}\n${body}`;
}

export function buildDefaultHeartbeatPrompt({ chatId, intervalMin, nowIso }) {
  const lines = [
    `[heartbeat tick at ${nowIso}, interval=${intervalMin}m]`,
    "Continue any active or pending work, verify current state, and report concise progress.",
  ];
  if (chatId) {
    lines.push(
      `Send a concise status or progress report to Telegram using telegram_send_message with chat_id="${chatId}". If nothing is pending, send a short alive status check-in.`,
    );
  }
  return lines.join("\n");
}

export async function claimPairEvents(eventsDir) {
  let names;
  try {
    names = await readdir(eventsDir);
  } catch {
    return [];
  }
  const files = names.filter((n) => n.endsWith(".json")).sort();
  if (files.length === 0) return [];
  const claimed = [];
  for (const name of files) {
    const filePath = join(eventsDir, name);
    try {
      const raw = await readFile(filePath, "utf8");
      await unlink(filePath);
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") claimed.push(parsed);
    } catch {
      // Ignore already-claimed or malformed event file.
    }
  }
  return claimed;
}

export function buildPairWakePrompt(events, { chatId = "" } = {}) {
  const lines = [
    "[AGY_ROLE: server | channel=pair-watcher]",
    "[agy-pair worker event]",
    "Background pair-worker finished and needs Main review/decision.",
  ];
  for (const evt of events) {
    if (evt.type === "error") {
      lines.push(
        `- ERROR task=${evt.taskId || "?"} step=${evt.stepId || "?"}: ${evt.error || "unknown error"}`,
      );
    } else {
      const failChecks = Array.isArray(evt.verificationFailed) && evt.verificationFailed.length
        ? ` failedChecks=[${evt.verificationFailed.join(",")}]`
        : "";
      lines.push(
        `- ${String(evt.status || "review").toUpperCase()} task=${evt.taskId || "?"} step=${evt.stepId || "?"} (${(evt.stepIndex ?? 0) + 1}/${evt.totalSteps || "?"}) report=${evt.reportId || "?"} hash=${evt.checkpointHash || "?"}${failChecks}: ${evt.summary || ""}`,
      );
    }
  }
  lines.push(
    "Call pair_inspect on the reportId, then call pair_decide (approve/revise/answer/cancel) or pair_status.",
  );
  if (chatId) {
    lines.push(
      `When the task completes, blocks, needs Thoor's input, or errors, send a concise Vietnamese update via telegram_send_message (chat_id="${chatId}").`,
    );
  }
  return lines.join("\n");
}

async function resolveHeartbeatChatId({ env, home, session, readAccessFn = readAccess }) {
  if (env.AGY_HEARTBEAT_CHAT_ID && String(env.AGY_HEARTBEAT_CHAT_ID).trim()) {
    return String(env.AGY_HEARTBEAT_CHAT_ID).trim();
  }
  if (session?.chatId) return String(session.chatId);
  const access = await readAccessFn(home).catch(() => null);
  const firstUser = access?.allowedUsers?.[0];
  if (firstUser?.chatId) return String(firstUser.chatId);
  if (firstUser?.userId) return String(firstUser.userId);
  return "";
}

async function loadHeartbeatPrompt({ env, home, chatId, intervalMin, nowIso }) {
  const promptPath = env.AGY_HEARTBEAT_PROMPT_FILE || join(home, "heartbeat-prompt.txt");
  try {
    const custom = (await readFile(promptPath, "utf8")).trim();
    if (custom) {
      return custom
        .replaceAll("{{NOW}}", nowIso)
        .replaceAll("{{INTERVAL_MIN}}", String(intervalMin))
        .replaceAll("{{CHAT_ID}}", chatId || "");
    }
  } catch {
    // Use built-in default when no custom prompt file exists.
  }
  return buildDefaultHeartbeatPrompt({ chatId, intervalMin, nowIso });
}

export function createAgyTelegramDaemon({
  env = process.env,
  home = telegramHome(env),
  agyBin = resolveAgyBin(env),
  agent = env.AGY_AGENT || "",
  defaultModel = String(env.AGY_MODEL || "").trim(),
  cwd = env.AGY_CWD || "",
  addDirs = parseAddDirs(env.AGY_ADD_DIRS),
  dangerouslySkipPermissions = env.AGY_DANGEROUSLY_SKIP_PERMISSIONS === "1" ||
    env.AGY_DANGEROUSLY_SKIP_PERMISSIONS === "true",
  turnTimeoutSec = Math.max(30, Number(env.AGY_TURN_TIMEOUT_SEC || 900) || 900),
  heartbeatIntervalMin = env.AGY_HEARTBEAT_INTERVAL_MIN !== undefined
    ? Math.max(0, Number(env.AGY_HEARTBEAT_INTERVAL_MIN) || 0)
    : 55,
  reloginHint = env.AGY_RELOGIN_HINT || "agy acp --login",
  chatDelivery = String(env.AGY_CHAT_DELIVERY || "auto").trim().toLowerCase(),
  typingRefreshMs = env.AGY_TYPING_REFRESH_MS !== undefined
    ? Math.max(0, Number(env.AGY_TYPING_REFRESH_MS) || 0)
    : 4_000,
  pairEventsDir = env.AGY_PAIR_EVENTS_DIR || join(pairHome(env), "events"),
  pairWatchIntervalMs = env.AGY_PAIR_WATCH_MS !== undefined
    ? Math.max(0, Number(env.AGY_PAIR_WATCH_MS) || 0)
    : 3_000,
  mainAutoCompactTokens,
  apiBase = env.TELEGRAM_API_BASE || "https://api.telegram.org",
  log = (msg) => process.stderr.write(`[agy-telegram-daemon] ${new Date().toISOString()} ${msg}\n`),
  deps = {},
} = {}) {
  const fn = {
    loadToken: deps.loadToken || loadToken,
    createTelegramApi: deps.createTelegramApi || createTelegramApi,
    createPoller: deps.createPoller || createPoller,
    readAccess: deps.readAccess || readAccess,
    readLastOutbound: deps.readLastOutbound || readLastOutbound,
    ensureServerRunning: deps.ensureServerRunning || ensureServerRunning,
    getServerStatus: deps.getServerStatus || getServerStatus,
    readAgySession: deps.readAgySession || readAgySession,
    updateAgySession: deps.updateAgySession || updateAgySession,
    syncDiscoveryToSession: deps.syncDiscoveryToSession || syncDiscoveryToSession,
    runAgyPrintTurn: deps.runAgyPrintTurn || runAgyPrintTurn,
    compactConversationDisk: deps.compactConversationDisk,
    deliverToAgy: deps.deliverToAgy || deliverToAgy,
    detectInteractiveTui: deps.detectInteractiveTui || detectInteractiveTui,
    handleSlashCommand: deps.handleSlashCommand || handleSlashCommand,
    handleCallbackQuery: deps.handleCallbackQuery || handleCallbackQuery,
  };
  const resolvedMainAutoCompactTokens = resolveMainAutoCompactTokens(env, mainAutoCompactTokens);

  let api = null;
  let poller = null;
  let heartbeatTimer = null;
  let keepAliveTimer = null;
  let pairWatchTimer = null;
  let pairWatcher = null;
  let pairDrainInFlight = false;
  let stopped = false;
  let queue = Promise.resolve();
  let pendingTurns = 0;
  let lastHeartbeatAt = "";
  let nextHeartbeatAt = "";
  let authAlertSent = false;
  let mainAutoCompactQueued = false;
  const activeTypingStops = new Set();

  function scheduleMainAutoCompact() {
    if (stopped || mainAutoCompactQueued || resolvedMainAutoCompactTokens <= 0) return;
    mainAutoCompactQueued = true;
    void enqueueTurn("auto-compact", async () => {
      try {
        const latest = await fn.readAgySession(home);
        if (!latest?.conversationId) return;
        const used = sessionUsageTokenCount(latest.sessionUsage);
        if (used < resolvedMainAutoCompactTokens) return;
        const result = await compactMainSession({
          home,
          env,
          agyBin,
          agent,
          cwd,
          addDirs,
          dangerouslySkipPermissions,
          turnTimeoutSec,
          focus: `Auto-compacted Main after reaching ${used} tokens (threshold ${resolvedMainAutoCompactTokens})`,
          chatId: latest.chatId || "",
          fn,
        });
        if (result.compacted) {
          log(`auto-compacted Main ${result.previousConversationId} -> ${result.conversationId} (was ${used} tokens)`);
        }
      } catch (err) {
        log(`auto-compact Main failed: ${err?.message ?? err}`);
      } finally {
        mainAutoCompactQueued = false;
      }
    }).catch(() => {
      mainAutoCompactQueued = false;
    });
  }

  async function recordMainPrintResult(res, extraPatch = {}) {
    const prev = await fn.readAgySession(home).catch(() => ({}));
    const sessionUsage = addSessionUsage(prev?.sessionUsage, res?.usage || { turns: 1 });
    const updated = await fn.updateAgySession(
      {
        ...(res?.conversationId ? { conversationId: res.conversationId } : {}),
        ...extraPatch,
        sessionUsage,
      },
      { home, env },
    );
    if (
      resolvedMainAutoCompactTokens > 0 &&
      updated?.conversationId &&
      sessionUsageTokenCount(updated.sessionUsage) >= resolvedMainAutoCompactTokens
    ) {
      scheduleMainAutoCompact();
    }
    return updated;
  }

  const isQueueBusy = () => pendingTurns > 0;

  async function shouldUseWake(session) {
    if (!session?.conversationId) return false;
    if (chatDelivery === "print") return false;
    if (chatDelivery === "wake") return true;
    return await fn.detectInteractiveTui({ agent });
  }

  function startTyping(chatId, { shouldStop = null, maxDurationMs = 0 } = {}) {
    if (!api || typeof api.sendChatAction !== "function" || !chatId) {
      return () => {};
    }
    let active = true;
    let timer = null;
    let checking = false;
    const startedAt = Date.now();

    const stop = () => {
      if (!active) return;
      active = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      activeTypingStops.delete(stop);
    };

    const sendOnce = () => {
      if (!active || stopped) return;
      api.sendChatAction({ chat_id: String(chatId), action: "typing" }).catch(() => {});
    };

    activeTypingStops.add(stop);
    sendOnce();

    if (typingRefreshMs > 0) {
      timer = setInterval(async () => {
        if (!active || stopped) return stop();
        if (maxDurationMs > 0 && Date.now() - startedAt >= maxDurationMs) return stop();
        if (typeof shouldStop === "function") {
          if (checking) return;
          checking = true;
          try {
            if (await shouldStop()) return stop();
          } catch {
            // Keep refreshing until maxDurationMs or stop().
          } finally {
            checking = false;
          }
        }
        sendOnce();
      }, typingRefreshMs);
      timer.unref?.();
    }

    return stop;
  }

  function formatAuthAlert(detail) {
    return [
      `agy authentication needs attention (${detail || "not logged in"}).`,
      `Run \`${reloginHint}\` on the host, then send /restart (or check /status).`,
    ].join("\n");
  }

  async function maybeAlertAuthIssue(detail, { chatId = "", replyToMessageId } = {}) {
    if (authAlertSent) return false;
    let targetChat = String(chatId || "").trim();
    if (!targetChat) {
      const session = await fn.readAgySession(home).catch(() => ({}));
      targetChat = await resolveHeartbeatChatId({ env, home, session, readAccessFn: fn.readAccess });
    }
    if (!targetChat) return false;
    authAlertSent = true;
    await sendTelegramReply(targetChat, formatAuthAlert(detail), replyToMessageId).catch((err) => {
      log(`failed to send auth alert: ${err?.message ?? err}`);
    });
    return true;
  }

  async function sendTelegramReply(chatId, text, replyToMessageId, opts = {}) {
    if (!api || !chatId || !String(text || "").trim()) return;
    const chunks = splitText(String(text), TELEGRAM_MAX_TEXT);
    for (let i = 0; i < chunks.length; i++) {
      await api.sendMessage({
        chat_id: String(chatId),
        text: chunks[i],
        reply_to_message_id: i === 0 ? replyToMessageId : undefined,
        reply_markup: i === chunks.length - 1 ? opts.reply_markup : undefined,
      });
    }
  }

  function enqueueTurn(label, task) {
    pendingTurns++;
    const next = queue.then(async () => {
      try {
        return await task();
      } catch (err) {
        log(`${label} failed: ${err?.message ?? err}`);
        throw err;
      } finally {
        pendingTurns = Math.max(0, pendingTurns - 1);
      }
    });
    queue = next.catch(() => {});
    return next;
  }

  async function maybeSendFallbackReply(chatId, startedAt, responseText, replyToMessageId) {
    if (!chatId || !responseText) return;
    const last = await fn.readLastOutbound(home).catch(() => null);
    if (last && Number(last.ts) >= startedAt && String(last.chatId) === String(chatId)) {
      return;
    }
    await sendTelegramReply(chatId, responseText, replyToMessageId);
  }

  async function runChatTurn(entry) {
    const chatId = String(entry.chatId);
    const startedAt = Date.now();
    await fn.ensureServerRunning({ agyBin, env });
    await fn.syncDiscoveryToSession({ home, env }).catch(() => {});
    const session = await fn.readAgySession(home);

    const sender = formatSender(entry.from);
    const preview = buildNoticePreview(entry);
    const baseWake = formatWakeText(entry);

    // When wake mode is enabled (or an interactive TUI is attached), deliver
    // directly via agentapi send-message instead of spawning `agy -p`.
    if (await shouldUseWake(session)) {
      try {
        await fn.deliverToAgy(
          { text: tagDaemonServerPrompt(baseWake, "telegram-tui-wake"), message: entry },
          { home, env },
        );
        const graceMs = Math.max(8_000, typingRefreshMs * 2);
        startTyping(chatId, {
          maxDurationMs: turnTimeoutSec * 1000,
          shouldStop: async () => {
            const last = await fn.readLastOutbound(home).catch(() => null);
            if (last && Number(last.ts) >= startedAt && String(last.chatId) === String(chatId)) {
              return true;
            }
            if (Date.now() - startedAt >= graceMs) {
              const st = await fn.getServerStatus({ agyBin, env }).catch(() => null);
              if (st && (st.activeTurns ?? 0) === 0) return true;
            }
            return false;
          },
        });
        log(`routed message ${entry.messageId || "?"} via wake (conversation=${session.conversationId})`);
        return { conversationId: session.conversationId, deliveredVia: "wake" };
      } catch (err) {
        if (chatDelivery === "wake") throw err;
        log(`live TUI wake failed (${err?.message ?? err}); falling back to headless print turn`);
      }
    }

    if (session.notifyQueueDir && session.conversationId) {
      await enqueueInlineNotice(session.notifyQueueDir, session.conversationId, {
        ts: Date.now(),
        channel: "telegram",
        source: sender,
        text: preview,
      }).catch(() => {});
    }

    const overviewHint = `(AGY display note: start your visible reply with \`telegram · ${sender}: ${preview}\` and, if you reply on Telegram, a second line \`telegram · sent → ${chatId}: <short preview>\`.)`;
    const prompt = tagDaemonServerPrompt(`${baseWake}\n${overviewHint}`, "telegram-print");

    const stopTyping = startTyping(chatId);
    let res;
    try {
      res = await fn.runAgyPrintTurn({
        agyBin,
        agent,
        model: session.model || defaultModel,
        conversationId: session.conversationId || "",
        prompt,
        addDirs,
        dangerouslySkipPermissions,
        timeoutSec: turnTimeoutSec,
        cwd,
        env,
      });
    } finally {
      stopTyping();
    }

    await recordMainPrintResult(res, { chatId });
    await maybeSendFallbackReply(chatId, startedAt, res.response, entry.messageId);
    return res;
  }

  async function onIncomingMessage(entry) {
    const chatId = String(entry.chatId);
    await fn.updateAgySession({ chatId }, { home, env }).catch(() => {});

    const cmd = parseSlashCommand(entry.text || "");
    if (cmd) {
      const ctx = {
        chatId,
        reply: (text, opts) => sendTelegramReply(chatId, text, entry.messageId, opts),
        home,
        env,
        agyBin,
        agent,
        cwd,
        addDirs,
        dangerouslySkipPermissions,
        turnTimeoutSec,
        heartbeatInfo: () => ({
          intervalMin: heartbeatIntervalMin,
          lastAt: lastHeartbeatAt,
          nextAt: nextHeartbeatAt,
        }),
        isQueueBusy,
        deps,
      };
      const execCmd = async () => {
        const startedAt = Date.now();
        const stopTyping = startTyping(chatId);
        try {
          await fn.handleSlashCommand(cmd, ctx);
          log(`handled /${cmd.name} in ${Date.now() - startedAt}ms`);
          if (cmd.name === "restart" || cmd.name === "status") {
            const st = await fn.getServerStatus({ agyBin, env }).catch(() => null);
            if (st && isAuthHealthy(st) && st.auth) authAlertSent = false;
          }
        } catch (err) {
          log(`command /${cmd.name} error (${Date.now() - startedAt}ms): ${err?.message ?? err}`);
          await sendTelegramReply(chatId, `/${cmd.name} failed: ${err?.message ?? err}`, entry.messageId).catch(() => {});
        } finally {
          stopTyping();
        }
      };
      if (cmd.name === "new" || cmd.name === "compact") {
        if (isQueueBusy()) {
          await sendTelegramReply(chatId, `Queued /${cmd.name} after current turn finishes...`, entry.messageId).catch(() => {});
        }
        void enqueueTurn(`command:/${cmd.name}`, execCmd);
      } else {
        void execCmd();
      }
      return;
    }

    // Normal chat message: run serialized in background so polling never blocks.
    void enqueueTurn(`chat:${entry.messageId || "msg"}`, async () => {
      try {
        await runChatTurn(entry);
        authAlertSent = false;
      } catch (err) {
        if (isAuthError(err)) {
          authAlertSent = true;
          await sendTelegramReply(chatId, formatAuthAlert(err?.message || "auth error"), entry.messageId).catch(() => {});
          return;
        }
        await sendTelegramReply(
          chatId,
          `Turn failed on agy server: ${err?.message ?? err}`,
          entry.messageId,
        ).catch(() => {});
      }
    });
  }

  async function onCallbackQuery(cb) {
    if (!api || !cb?.id) return;
    await fn.handleCallbackQuery(cb, {
      home,
      env,
      agyBin,
      answerCallback: (text, opts = {}) =>
        typeof api.answerCallbackQuery === "function"
          ? api.answerCallbackQuery({ callback_query_id: cb.id, text, show_alert: opts.show_alert })
          : Promise.resolve(),
      editMessage: (text, opts = {}) =>
        typeof api.editMessageText === "function" && cb.messageId
          ? api.editMessageText({
              chat_id: String(cb.chatId),
              message_id: cb.messageId,
              text,
              reply_markup: opts.reply_markup,
            })
          : Promise.resolve(),
      deps,
    });
  }

  async function runHeartbeatTick() {
    if (stopped) return { skipped: "stopped" };
    const now = new Date();
    const nowIso = now.toISOString();
    if (heartbeatIntervalMin > 0) {
      nextHeartbeatAt = new Date(now.getTime() + heartbeatIntervalMin * 60_000).toISOString();
    }

    try {
      const ensured = await fn.ensureServerRunning({ agyBin, env });
      await fn.syncDiscoveryToSession({ home, env }).catch(() => {});
      const st = ensured.status || (await fn.getServerStatus({ agyBin, env }));
      if (!isAuthHealthy(st)) {
        if (isTransientAuthStatus(st)) {
          log(`heartbeat skipped: transient agy auth check failure ("${st.auth}")`);
          return { skipped: "transient_auth", auth: st.auth, alerted: false };
        }
        log(`heartbeat paused: agy server auth is "${st.auth}"`);
        const alerted = await maybeAlertAuthIssue(`Auth: ${st.auth}`);
        return { skipped: "auth", auth: st.auth, alerted };
      }
      if (st.auth) authAlertSent = false;
      if (isQueueBusy() || (st.activeTurns || 0) > 0) {
        log(`heartbeat skipped: active turn in progress (queue=${pendingTurns}, serverTurns=${st.activeTurns || 0})`);
        return { skipped: "busy" };
      }
    } catch (err) {
      log(`heartbeat pre-check failed: ${err?.message ?? err}`);
      return { error: err?.message ?? String(err) };
    }

    const session = await fn.readAgySession(home);
    const chatId = await resolveHeartbeatChatId({ env, home, session, readAccessFn: fn.readAccess });
    const prompt = tagDaemonServerPrompt(
      await loadHeartbeatPrompt({
        env,
        home,
        chatId,
        intervalMin: heartbeatIntervalMin,
        nowIso,
      }),
      "heartbeat",
    );

    return enqueueTurn("heartbeat", async () => {
      const startedAt = Date.now();
      const latestSession = await fn.readAgySession(home);
      if (await shouldUseWake(latestSession)) {
        try {
          await fn.deliverToAgy(
            { text: prompt },
            { home, env, title: "Heartbeat" },
          );
          lastHeartbeatAt = new Date().toISOString();
          await fn.updateAgySession(
            {
              ...(chatId ? { chatId } : {}),
              lastHeartbeatAt,
              nextHeartbeatAt,
            },
            { home, env },
          );
          log(`heartbeat delivered via wake (conversation=${latestSession.conversationId})`);
          return { ok: true, conversationId: latestSession.conversationId, deliveredVia: "wake" };
        } catch (err) {
          if (chatDelivery === "wake") throw err;
          log(`heartbeat wake failed (${err?.message ?? err}); falling back to print turn`);
        }
      }
      let res;
      try {
        res = await fn.runAgyPrintTurn({
          agyBin,
          agent,
          model: latestSession.model || defaultModel,
          conversationId: latestSession.conversationId || "",
          prompt,
          addDirs,
          dangerouslySkipPermissions,
          timeoutSec: turnTimeoutSec,
          cwd,
          env,
        });
      } catch (err) {
        if (isAuthError(err)) {
          await maybeAlertAuthIssue(err?.message || "auth error", { chatId });
        }
        throw err;
      }
      authAlertSent = false;
      lastHeartbeatAt = new Date().toISOString();
      await recordMainPrintResult(res, {
        ...(chatId ? { chatId } : {}),
        lastHeartbeatAt,
        nextHeartbeatAt,
      });
      await maybeSendFallbackReply(chatId, startedAt, res.response);
      log(`heartbeat completed (conversation=${res.conversationId || latestSession.conversationId || "none"})`);
      return { ok: true, conversationId: res.conversationId };
    });
  }

  async function runPairWakeTurn(events) {
    if (!Array.isArray(events) || events.length === 0) return { skipped: "empty" };
    await fn.ensureServerRunning({ agyBin, env });
    await fn.syncDiscoveryToSession({ home, env }).catch(() => {});
    const session = await fn.readAgySession(home);
    const chatId = await resolveHeartbeatChatId({ env, home, session, readAccessFn: fn.readAccess });
    const prompt = buildPairWakePrompt(events, { chatId });
    const startedAt = Date.now();

    if (await shouldUseWake(session)) {
      try {
        await fn.deliverToAgy({ text: prompt }, { home, env, title: "Pair" });
        log(`delivered ${events.length} agy-pair event(s) via wake`);
        return { ok: true, count: events.length, deliveredVia: "wake" };
      } catch (err) {
        if (chatDelivery === "wake") throw err;
        log(`pair live TUI wake failed (${err?.message ?? err}); falling back to headless print turn`);
      }
    }

    const res = await fn.runAgyPrintTurn({
      agyBin,
      agent,
      model: session.model || defaultModel,
      conversationId: session.conversationId || "",
      prompt,
      addDirs,
      dangerouslySkipPermissions,
      timeoutSec: turnTimeoutSec,
      cwd,
      env,
    });
    await recordMainPrintResult(res, {
      ...(chatId ? { chatId } : {}),
    });
    const lastEvt = events[events.length - 1];
    if (chatId && res.response && lastEvt?.type === "error") {
      await maybeSendFallbackReply(chatId, startedAt, res.response);
    }
    log(`handled ${events.length} agy-pair event(s) via print turn`);
    return { ok: true, count: events.length, conversationId: res.conversationId || session.conversationId || "" };
  }

  async function drainPairEvents() {
    if (stopped || pairDrainInFlight || !pairEventsDir) return { skipped: "busy_or_stopped" };
    pairDrainInFlight = true;
    try {
      const events = await claimPairEvents(pairEventsDir);
      if (events.length === 0) return { count: 0 };
      return await enqueueTurn(`pair-wake:${events[0].taskId || "evt"}`, () => runPairWakeTurn(events));
    } finally {
      pairDrainInFlight = false;
    }
  }

  async function startPairWatcher() {
    if (!pairWatchIntervalMs || !pairEventsDir) return;
    await mkdir(pairEventsDir, { recursive: true, mode: 0o700 }).catch(() => {});
    try {
      pairWatcher = watch(pairEventsDir, { persistent: false }, (_eventType, filename) => {
        if (!stopped && (!filename || String(filename).endsWith(".json"))) {
          void drainPairEvents();
        }
      });
      pairWatcher.on("error", () => {});
    } catch {
      // Fallback interval still polls cleanly.
    }
    pairWatchTimer = setInterval(() => {
      void drainPairEvents();
    }, pairWatchIntervalMs);
    pairWatchTimer.unref?.();
    void drainPairEvents();
  }

  function scheduleHeartbeat() {
    if (heartbeatIntervalMin <= 0) return;
    const ms = Math.round(heartbeatIntervalMin * 60_000);
    nextHeartbeatAt = new Date(Date.now() + ms).toISOString();
    heartbeatTimer = setInterval(() => {
      void runHeartbeatTick();
    }, ms);
    log(`heartbeat scheduled every ${heartbeatIntervalMin}m (next: ${nextHeartbeatAt})`);
  }

  async function start() {
    stopped = false;
    const token = await fn.loadToken(home);
    if (!token) {
      throw new Error(`Telegram bot token is not configured in ${home}/.env or TELEGRAM_BOT_TOKEN`);
    }
    api = fn.createTelegramApi({ token, baseUrl: apiBase });

    if (typeof api.setMyCommands === "function") {
      try {
        await api.setMyCommands({ commands: TELEGRAM_BOT_COMMANDS });
        if (typeof api.setChatMenuButton === "function") {
          await api.setChatMenuButton({ menu_button: { type: "commands" } }).catch(() => {});
        }
        log(`registered ${TELEGRAM_BOT_COMMANDS.length} Telegram bot commands`);
      } catch (err) {
        log(`warning: could not register Telegram bot commands: ${err?.message ?? err}`);
      }
    }

    try {
      const ensured = await fn.ensureServerRunning({ agyBin, env });
      await fn.syncDiscoveryToSession({ home, env }).catch(() => {});
      log(
        `agy shared server ${ensured.started ? "started" : "ready"} (pid=${ensured.status?.pid || "?"}, addr=${ensured.status?.address || "?"})`,
      );
      if (ensured.status && !isAuthHealthy(ensured.status)) {
        if (isTransientAuthStatus(ensured.status)) {
          log(`warning: transient agy auth check failure on startup ("${ensured.status.auth}")`);
        } else {
          log(`warning: agy shared server auth is "${ensured.status.auth}"`);
          await maybeAlertAuthIssue(`Auth: ${ensured.status.auth}`);
        }
      } else if (ensured.status?.auth) {
        authAlertSent = false;
      }
    } catch (err) {
      log(`warning: could not ensure agy shared server on startup: ${err?.message ?? err}`);
    }

    poller = fn.createPoller({ api, home, onMessage: onIncomingMessage, onCallbackQuery, log });
    poller.start();
    if (!deps.handleSlashCommand && !deps.ensureServerRunning && !deps.createPoller && agyBin) {
      void prewarmModelsCache({ agyBin, env }).catch(() => {});
    }
    scheduleHeartbeat();
    await startPairWatcher();
    // Keep the Node event loop alive while poller waits on unref'd lock-retry timers.
    if (!heartbeatTimer) {
      keepAliveTimer = setInterval(() => {}, 60_000);
    }
    log(`daemon listening (home=${home}, agent=${agent || "default"})`);
  }

  async function stop() {
    stopped = true;
    for (const stopTyping of Array.from(activeTypingStops)) {
      stopTyping();
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (pairWatchTimer) {
      clearInterval(pairWatchTimer);
      pairWatchTimer = null;
    }
    if (pairWatcher) {
      pairWatcher.close();
      pairWatcher = null;
    }
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    if (poller) {
      await poller.stop();
      poller = null;
    }
    api?.close?.();
  }

  return {
    start,
    stop,
    onIncomingMessage,
    onCallbackQuery,
    runHeartbeatTick,
    drainPairEvents,
    isQueueBusy,
    getState: () => ({
      pendingTurns,
      lastHeartbeatAt,
      nextHeartbeatAt,
      heartbeatIntervalMin,
    }),
  };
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
  const daemon = createAgyTelegramDaemon();
  let shuttingDown = false;
  async function shutdown(code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    await daemon.stop().catch(() => {});
    process.exit(code);
  }
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));

  daemon.start().catch((err) => {
    process.stderr.write(`[agy-telegram-daemon] fatal: ${err?.message ?? err}\n`);
    process.exit(1);
  });
}
