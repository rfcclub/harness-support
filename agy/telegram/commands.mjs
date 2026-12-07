// Telegram slash-command parser and executor for the Antigravity CLI (agy)
// shared-server bridge. Supports /model, /new, /compact, /restart, /status, /help.
// Zero dependencies; Node 20+.
import {
  compactConversationDisk,
  ensureServerRunning,
  getServerStatus,
  listAgyModels,
  readAgySession,
  resolveModelSelection,
  restartSharedServer,
  runAgyPrintTurn,
  syncDiscoveryToSession,
  updateAgySession,
} from "./server-client.mjs";

const SUPPORTED_COMMANDS = new Set(["model", "new", "compact", "restart", "status", "help"]);
const MODELS_CACHE_TTL_MS = 5 * 60_000;
let modelsCache = { at: 0, agyBin: "", models: null };
let modelsInFlight = null;

export async function prewarmModelsCache({ agyBin, env = process.env } = {}) {
  const key = agyBin || "";
  if (modelsCache.models && modelsCache.agyBin === key && Date.now() - modelsCache.at < MODELS_CACHE_TTL_MS) {
    return modelsCache.models;
  }
  if (modelsInFlight && modelsInFlight.agyBin === key) {
    return modelsInFlight.promise;
  }
  const promise = listAgyModels({ agyBin, env })
    .then((models) => {
      if (models.length > 0) {
        modelsCache = { at: Date.now(), agyBin: key, models };
      }
      return models;
    })
    .finally(() => {
      if (modelsInFlight?.promise === promise) modelsInFlight = null;
    });
  modelsInFlight = { agyBin: key, promise };
  return promise;
}

// Registered with Telegram Bot API setMyCommands for native "/" autocomplete.
export const TELEGRAM_BOT_COMMANDS = [
  { command: "model", description: "List models or switch model (/model <id|default>)" },
  { command: "new", description: "Start a fresh conversation (/new [prompt])" },
  { command: "compact", description: "Compact current session into a fresh one" },
  { command: "restart", description: "Restart the agy shared server" },
  { command: "status", description: "Show server, conversation, model, and heartbeat status" },
  { command: "help", description: "Show available commands" },
];

export function parseSlashCommand(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("/")) return null;
  const match = /^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const name = match[1].toLowerCase();
  if (!SUPPORTED_COMMANDS.has(name)) return null;
  return {
    name,
    args: (match[2] || "").trim(),
  };
}

export function formatModelsList(models, currentModel) {
  const lines = [`Current model: ${currentModel || "default"}`];
  if (!models || models.length === 0) {
    lines.push("No models returned by `agy models`.");
  } else {
    lines.push("", "Available models:");
    for (const m of models) {
      const mark = currentModel && m.id === currentModel ? "* " : "  ";
      lines.push(`${mark}${m.id} — ${m.label}`);
    }
  }
  lines.push("", "Usage: /model <id|substring|default>");
  return lines.join("\n");
}

export function buildCompactExtractPrompt(focus = "") {
  const base = [
    "Produce a concise, self-contained handoff summary of this conversation so a fresh session can continue seamlessly.",
    "Include: active goals, completed work, key file paths and runtime state, decisions made, and open tasks.",
    "Do not call any tools or send Telegram messages; reply with the plain handoff summary text only.",
  ];
  if (focus) base.push(`Pay special attention to: ${focus}`);
  return base.join("\n");
}

export function buildCompactSeedPrompt(summary, oldConversationId) {
  return [
    `[COMPACT_HANDOFF from conversation ${oldConversationId}]`,
    summary,
    "[/COMPACT_HANDOFF]",
    "Context restored from compaction. Do not call any tools; reply with exactly READY.",
  ].join("\n\n");
}

export async function handleSlashCommand(
  cmd,
  {
    chatId,
    reply,
    home,
    env = process.env,
    agyBin,
    agent = "",
    cwd = "",
    addDirs = [],
    dangerouslySkipPermissions = true,
    turnTimeoutSec = 900,
    heartbeatInfo = null,
    isQueueBusy = () => false,
    deps = {},
  },
) {
  const fn = {
    getServerStatus: deps.getServerStatus || getServerStatus,
    ensureServerRunning: deps.ensureServerRunning || ensureServerRunning,
    restartSharedServer: deps.restartSharedServer || restartSharedServer,
    listAgyModels: deps.listAgyModels || listAgyModels,
    readAgySession: deps.readAgySession || readAgySession,
    updateAgySession: deps.updateAgySession || updateAgySession,
    syncDiscoveryToSession: deps.syncDiscoveryToSession || syncDiscoveryToSession,
    runAgyPrintTurn: deps.runAgyPrintTurn || runAgyPrintTurn,
    compactConversationDisk: deps.compactConversationDisk || compactConversationDisk,
  };

  const send = async (text) => {
    if (typeof reply === "function") await reply(text);
    return text;
  };

  if (cmd.name === "help") {
    return send(
      [
        "Available commands:",
        "/status — show agy server, conversation, model, and heartbeat status",
        "/model [id|default] — list models or switch model for next turns",
        "/new [prompt] — start a fresh conversation on agy server",
        "/compact [focus] — summarize current session into a fresh compact conversation",
        "/restart [--wait] — restart the agy shared server (defaults to --force)",
      ].join("\n"),
    );
  }

  if (cmd.name === "status") {
    let srv;
    try {
      srv = await fn.getServerStatus({ agyBin, env });
    } catch (err) {
      srv = { status: "error", running: false, raw: err?.message || String(err) };
    }
    const session = await fn.readAgySession(home);
    const lines = [
      `Server: ${srv.status}${srv.pid ? ` (PID ${srv.pid})` : ""}`,
      ...(srv.address ? [`Address: ${srv.address}`] : []),
      ...(srv.auth ? [`Auth: ${srv.auth}`] : []),
      `Active turns: ${srv.activeTurns ?? 0}${isQueueBusy() ? " (queue busy)" : ""}`,
      `Conversation: ${session.conversationId || "(none)"}`,
      `Model: ${session.model || "default"}`,
    ];
    if (heartbeatInfo) {
      const hb = typeof heartbeatInfo === "function" ? heartbeatInfo() : heartbeatInfo;
      if (hb.intervalMin > 0) {
        lines.push(
          `Heartbeat: every ${hb.intervalMin}m (last: ${hb.lastAt || "never"}, next: ${hb.nextAt || "scheduled"})`,
        );
      } else {
        lines.push("Heartbeat: disabled");
      }
    }
    return send(lines.join("\n"));
  }

  if (cmd.name === "model") {
    const session = await fn.readAgySession(home);
    let models;
    if (!deps.listAgyModels) {
      models = await prewarmModelsCache({ agyBin, env });
    } else {
      models = await fn.listAgyModels({ agyBin, env });
    }
    if (!cmd.args) {
      return send(formatModelsList(models, session.model || ""));
    }
    const resolved = resolveModelSelection(cmd.args, models);
    if (!resolved.ok) {
      const lines = [resolved.error];
      if (resolved.matches?.length) {
        lines.push("Matches:");
        for (const m of resolved.matches) lines.push(`  ${m.id} — ${m.label}`);
      } else {
        lines.push("Run /model to list available models.");
      }
      return send(lines.join("\n"));
    }
    await fn.updateAgySession(
      { model: resolved.model, ...(chatId ? { chatId: String(chatId) } : {}) },
      { home, env },
    );
    if (!resolved.model) {
      return send("Model reset to default. Applies to the next turn.");
    }
    return send(`Model set to: ${resolved.model} (${resolved.label}). Applies to the next turn.`);
  }

  if (cmd.name === "restart") {
    const wait = /\b--wait\b/.test(cmd.args);
    await send(wait ? "Restarting agy shared server (waiting for active turns)..." : "Restarting agy shared server...");
    const result = await fn.restartSharedServer({
      agyBin,
      force: !wait,
      wait,
      env,
    });
    await fn.syncDiscoveryToSession({ home, env }).catch(() => {});
    const st = result.status;
    return send(
      [
        `agy server restarted: ${st.status}`,
        ...(st.pid ? [`PID: ${st.pid}`] : []),
        ...(st.address ? [`Address: ${st.address}`] : []),
        ...(st.auth ? [`Auth: ${st.auth}`] : []),
      ].join("\n"),
    );
  }

  if (cmd.name === "new") {
    await fn.ensureServerRunning({ agyBin, env });
    await fn.syncDiscoveryToSession({ home, env }).catch(() => {});
    const session = await fn.readAgySession(home);
    const model = session.model || "";
    const hasPrompt = Boolean(cmd.args);
    const prompt = hasPrompt
      ? `[telegram new session (chat_id=${chatId || ""})]\n${cmd.args}`
      : "New session started via Telegram. Do not call any tools; reply with exactly READY.";

    await send(hasPrompt ? "Starting new conversation..." : "Creating fresh conversation...");
    const res = await fn.runAgyPrintTurn({
      agyBin,
      agent,
      model,
      conversationId: "",
      prompt,
      addDirs,
      dangerouslySkipPermissions,
      timeoutSec: turnTimeoutSec,
      cwd,
      env,
    });
    if (!res.conversationId) {
      throw new Error("agy did not return a conversation_id for /new");
    }
    await fn.updateAgySession(
      {
        conversationId: res.conversationId,
        previousConversationId: session.conversationId || "",
        ...(chatId ? { chatId: String(chatId) } : {}),
      },
      { home, env },
    );
    const header = `New conversation: ${res.conversationId} (model: ${model || "default"})`;
    if (hasPrompt && res.response) {
      return send(`${header}\n\n${res.response}`);
    }
    return send(header);
  }

  if (cmd.name === "compact") {
    await fn.ensureServerRunning({ agyBin, env });
    await fn.syncDiscoveryToSession({ home, env }).catch(() => {});
    const session = await fn.readAgySession(home);
    const oldId = session.conversationId || "";
    if (!oldId) {
      return send("No active conversation to compact. Use /new to start one.");
    }
    const model = session.model || "";
    await send(`Compacting conversation ${oldId.slice(0, 8)}...`);

    const extracted = await fn.runAgyPrintTurn({
      agyBin,
      agent,
      model,
      conversationId: oldId,
      prompt: buildCompactExtractPrompt(cmd.args),
      addDirs,
      dangerouslySkipPermissions,
      timeoutSec: Math.min(turnTimeoutSec, 300),
      cwd,
      env,
    });
    const summary = extracted.response;
    if (!summary) {
      throw new Error("compaction returned an empty summary");
    }

    const seeded = await fn.runAgyPrintTurn({
      agyBin,
      agent,
      model,
      conversationId: "",
      prompt: buildCompactSeedPrompt(summary, oldId),
      addDirs,
      dangerouslySkipPermissions,
      timeoutSec: Math.min(turnTimeoutSec, 180),
      cwd,
      env,
    });
    if (!seeded.conversationId) {
      throw new Error("agy did not return a new conversation_id after compaction");
    }

    await fn.updateAgySession(
      {
        conversationId: seeded.conversationId,
        previousConversationId: oldId,
        lastCompactAt: new Date().toISOString(),
        ...(chatId ? { chatId: String(chatId) } : {}),
      },
      { home, env },
    );
    // Best-effort disk shrink of the previous conversation.
    fn.compactConversationDisk(oldId, { agyBin, env }).catch(() => {});

    const preview = summary.length > 600 ? `${summary.slice(0, 599)}…` : summary;
    return send(
      [
        `Compacted conversation.`,
        `Old: ${oldId}`,
        `New: ${seeded.conversationId}`,
        `Model: ${model || "default"}`,
        "",
        preview,
      ].join("\n"),
    );
  }

  return null;
}
