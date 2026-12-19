// Telegram slash-command parser and executor for the Antigravity CLI (agy)
// shared-server bridge. Supports /model, /new, /compact, /restart, /status,
// /usage, /plugin, /mcp, /pair, /help.
// Zero dependencies; Node 20+.
import { createPairController } from "../pair/controller.mjs";
import {
  compactConversationDisk,
  ensureServerRunning,
  getAgyUsage,
  getServerStatus,
  listAgyMcp,
  listAgyModels,
  listAgyPlugins,
  readAgySession,
  resolveModelSelection,
  restartSharedServer,
  runAgyPrintTurn,
  syncDiscoveryToSession,
  updateAgySession,
} from "./server-client.mjs";

export const DEFAULT_MAIN_AUTO_COMPACT_TOKENS = 400_000;

export function resolveMainAutoCompactTokens(env = process.env, override) {
  if (override !== undefined) return Math.max(0, Number(override) || 0);
  if (env.AGY_MAIN_AUTO_COMPACT_TOKENS !== undefined) {
    return Math.max(0, Number(env.AGY_MAIN_AUTO_COMPACT_TOKENS) || 0);
  }
  return DEFAULT_MAIN_AUTO_COMPACT_TOKENS;
}

export function addSessionUsage(acc, raw) {
  const base = {
    inputTokens: Number(acc?.inputTokens || 0),
    outputTokens: Number(acc?.outputTokens || 0),
    cacheReadTokens: Number(acc?.cacheReadTokens || 0),
    totalTokens: Number(acc?.totalTokens || 0),
    turns: Number(acc?.turns || 0),
  };
  if (!raw || typeof raw !== "object") return base;
  base.inputTokens += Number(raw.input_tokens ?? raw.inputTokens ?? 0);
  base.outputTokens += Number(raw.output_tokens ?? raw.outputTokens ?? 0);
  base.cacheReadTokens += Number(raw.cache_read_tokens ?? raw.cacheReadTokens ?? 0);
  base.totalTokens += Number(raw.total_tokens ?? raw.totalTokens ?? 0);
  base.turns += Number(raw.turns ?? 1);
  return base;
}

export function sessionUsageTokenCount(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const total = Number(usage.totalTokens ?? usage.total_tokens ?? 0);
  const io = Number(usage.inputTokens ?? usage.input_tokens ?? 0) + Number(usage.outputTokens ?? usage.output_tokens ?? 0);
  return Math.max(Number.isFinite(total) ? total : 0, Number.isFinite(io) ? io : 0);
}

const SUPPORTED_COMMANDS = new Set([
  "model",
  "new",
  "compact",
  "restart",
  "status",
  "usage",
  "plugin",
  "plugins",
  "mcp",
  "pair",
  "help",
]);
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
  { command: "usage", description: "Show account quota usage" },
  { command: "plugin", description: "List installed plugins" },
  { command: "mcp", description: "List configured MCP servers" },
  { command: "pair", description: "Manage Pair worker (/pair [status|model|compact|reset|cancel])" },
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

export function buildModelKeyboard(models, currentModel, prefix = "m:") {
  const rows = [
    [{ text: `${!currentModel ? "✓ " : ""}default`, callback_data: prefix }],
  ];
  for (const m of models || []) {
    if (!m?.id || Buffer.byteLength(`${prefix}${m.id}`, "utf8") > 64) continue;
    const mark = currentModel && m.id === currentModel ? "✓ " : "";
    rows.push([{ text: `${mark}${m.label || m.id}`, callback_data: `${prefix}${m.id}` }]);
  }
  return { inline_keyboard: rows };
}

export function formatModelsList(models, currentModel, { header = "Current model", usage = "/model <id|substring|default>" } = {}) {
  const lines = [`${header}: ${currentModel || "default"}`];
  if (!models || models.length === 0) {
    lines.push("No models returned by `agy models`.");
  } else {
    lines.push("", "Available models:");
    for (const m of models) {
      const mark = currentModel && m.id === currentModel ? "* " : "  ";
      lines.push(`${mark}${m.id} — ${m.label}`);
    }
  }
  lines.push("", `Usage: ${usage}`);
  return lines.join("\n");
}

export async function handleCallbackQuery(
  cb,
  {
    home,
    env = process.env,
    agyBin,
    answerCallback = async () => {},
    editMessage = async () => {},
    deps = {},
  },
) {
  const data = String(cb?.data || "");
  const isMainModel = data.startsWith("m:");
  const isPairModel = data.startsWith("pm:");
  if (!isMainModel && !isPairModel) return false;

  const fn = {
    listAgyModels: deps.listAgyModels || listAgyModels,
    readAgySession: deps.readAgySession || readAgySession,
    updateAgySession: deps.updateAgySession || updateAgySession,
    createPairController: deps.createPairController || createPairController,
  };

  const target = data.slice(isPairModel ? 3 : 2).trim();
  const models = !deps.listAgyModels
    ? await prewarmModelsCache({ agyBin, env })
    : await fn.listAgyModels({ agyBin, env });

  if (isPairModel) {
    const session = await fn.readAgySession(home).catch(() => ({}));
    const pair = fn.createPairController({
      env,
      agyBin,
      followMainSession: true,
      ...(session?.model ? { mainModel: session.model } : {}),
    });
    if (!target) {
      try {
        const res = await pair.setWorkerModel("default", { reason: "Telegram /pair model default" });
        await answerCallback(`Pair worker: ${res.workerModel} (default)`).catch(() => {});
        if (cb.messageId) {
          await editMessage(`Pair worker model: ${res.workerModel} (default)\nTap a model to switch:`, {
            reply_markup: buildModelKeyboard(models, "", "pm:"),
          }).catch(() => {});
        }
      } catch (err) {
        await answerCallback(err?.message || "Failed to update Pair worker model", { show_alert: true }).catch(() => {});
      }
      return true;
    }

    const resolved = resolveModelSelection(target, models);
    if (!resolved.ok) {
      await answerCallback(resolved.error || "Unknown model", { show_alert: true }).catch(() => {});
      return true;
    }

    try {
      const res = await pair.setWorkerModel(resolved.model || "default", { reason: "Telegram /pair model" });
      await answerCallback(`Pair worker: ${resolved.label}`).catch(() => {});
      if (cb.messageId) {
        const label = res.isDefault ? `${res.workerModel} (default)` : `${res.workerModel} (${resolved.label})`;
        await editMessage(`Pair worker model: ${label}\nTap a model to switch:`, {
          reply_markup: buildModelKeyboard(models, res.isDefault ? "" : res.workerModel, "pm:"),
        }).catch(() => {});
      }
    } catch (err) {
      await answerCallback(err?.message || "Failed to update Pair worker model", { show_alert: true }).catch(() => {});
    }
    return true;
  }

  if (!target) {
    await fn.updateAgySession(
      { model: "", ...(cb.chatId ? { chatId: String(cb.chatId) } : {}) },
      { home, env },
    );
    await answerCallback("Model reset to default").catch(() => {});
    if (cb.messageId) {
      await editMessage("Current model: default\nTap a model to switch:", {
        reply_markup: buildModelKeyboard(models, ""),
      }).catch(() => {});
    }
    return true;
  }

  const resolved = resolveModelSelection(target, models);
  if (!resolved.ok) {
    await answerCallback(resolved.error || "Unknown model", { show_alert: true }).catch(() => {});
    return true;
  }

  await fn.updateAgySession(
    { model: resolved.model, ...(cb.chatId ? { chatId: String(cb.chatId) } : {}) },
    { home, env },
  );
  await answerCallback(`Model: ${resolved.label}`).catch(() => {});
  if (cb.messageId) {
    await editMessage(`Current model: ${resolved.model} (${resolved.label})\nTap a model to switch:`, {
      reply_markup: buildModelKeyboard(models, resolved.model),
    }).catch(() => {});
  }
  return true;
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
    getAgyUsage: deps.getAgyUsage || getAgyUsage,
    listAgyPlugins: deps.listAgyPlugins || listAgyPlugins,
    listAgyMcp: deps.listAgyMcp || listAgyMcp,
    readAgySession: deps.readAgySession || readAgySession,
    updateAgySession: deps.updateAgySession || updateAgySession,
    syncDiscoveryToSession: deps.syncDiscoveryToSession || syncDiscoveryToSession,
    runAgyPrintTurn: deps.runAgyPrintTurn || runAgyPrintTurn,
    compactConversationDisk: deps.compactConversationDisk || compactConversationDisk,
    createPairController: deps.createPairController || createPairController,
  };

  const send = async (text, opts) => {
    if (typeof reply === "function") await reply(text, opts);
    return text;
  };

  if (cmd.name === "help") {
    return send(
      [
        "Available commands:",
        "/status — show agy server, conversation, model, and heartbeat status",
        "/pair [status|model|compact|reset|cancel] — inspect or manage Pair Mode worker",
        "/usage — show account quota usage",
        "/plugin — list installed plugins",
        "/mcp — list configured MCP servers",
        "/model [id|default] — list models or switch model for next turns",
        "/new [prompt] — start a fresh conversation on agy server",
        "/compact [focus] — summarize current session into a fresh compact conversation",
        "/restart [--wait] — restart the agy shared server (defaults to --force)",
      ].join("\n"),
    );
  }

  if (cmd.name === "pair") {
    const session = await fn.readAgySession(home).catch(() => ({}));
    const pair = fn.createPairController({
      env,
      agyBin,
      followMainSession: true,
      ...(session?.model ? { mainModel: session.model } : {}),
    });
    const parts = (cmd.args || "").trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] || "status").toLowerCase();
    const rest = parts.slice(1).join(" ").trim();

    if (sub === "model") {
      const st = await pair.status();
      const models = !deps.listAgyModels
        ? await prewarmModelsCache({ agyBin, env })
        : await fn.listAgyModels({ agyBin, env });
      if (!rest) {
        const current = st.workerModel || "";
        const selected = st.workerModelIsOverride ? current : "";
        const suffix = st.workerModelIsOverride ? " (override)" : " (default)";
        if (models && models.length > 0) {
          const currentMatch = current ? models.find((m) => m.id === current) : null;
          const header = currentMatch
            ? `Pair worker model: ${current} (${currentMatch.label})${suffix}`
            : `Pair worker model: ${current || "default"}${suffix}`;
          return send(`${header}\nTap a model to switch:`, {
            reply_markup: buildModelKeyboard(models, selected, "pm:"),
          });
        }
        return send(
          formatModelsList(models, current, {
            header: "Pair worker model",
            usage: "/pair model <id|substring|default>",
          }),
        );
      }
      const resolved = resolveModelSelection(rest, models);
      if (!resolved.ok) {
        const lines = [resolved.error];
        if (resolved.matches?.length) {
          lines.push("Matches:");
          for (const m of resolved.matches) lines.push(`  ${m.id} — ${m.label}`);
        } else {
          lines.push("Run /pair model to list available models.");
        }
        return send(lines.join("\n"));
      }
      try {
        const res = await pair.setWorkerModel(resolved.model || "default", {
          reason: "Telegram /pair model",
        });
        if (res.isDefault) {
          return send(`Pair worker model reset to default (${res.workerModel}). Applies to the next worker turn.`);
        }
        const convNote = res.workerConversationId
          ? " Existing worker conversation is kept (use /pair reset for a fresh session)."
          : "";
        return send(
          `Pair worker model set to: ${res.workerModel} (${resolved.label}). Applies to the next worker turn.${convNote}`,
        );
      } catch (err) {
        return send(err?.message || "Failed to update Pair worker model.");
      }
    }
    if (sub === "compact") {
      const res = await pair.compact({ focus: rest });
      if (!res.compacted) {
        return send(res.reason || "No active Pair worker conversation to compact.");
      }
      const summary = String(res.summary || "");
      const preview = summary.length > 600 ? `${summary.slice(0, 599)}…` : summary;
      return send(
        [
          `Compacted Pair worker (${res.workerModel}).`,
          `Old: ${res.previousConversationId}`,
          `New: ${res.conversationId}`,
          ...(preview ? ["", preview] : []),
        ].join("\n"),
      );
    }
    if (sub === "reset") {
      const res = await pair.reset({ reason: rest || "Telegram /pair reset" });
      return send(
        [
          `Pair worker reset (${res.workerModel}).`,
          `Previous conversation: ${res.previousConversationId || "(none)"}`,
        ].join("\n"),
      );
    }
    if (sub === "cancel") {
      const res = await pair.cancel({ reason: rest || "Telegram /pair cancel" });
      return send(
        res.taskId
          ? `Pair task cancelled: ${res.taskId} (${res.reason})`
          : "No active Pair task to cancel.",
      );
    }
    if (sub !== "status") {
      return send("Usage: /pair [status|model|compact|reset|cancel]");
    }

    const st = await pair.status();
    const u = st.worker?.usage || {};
    const modelSuffix = st.workerModelIsOverride ? " [override]" : "";
    const lines = [
      `Main model: ${st.mainModel}`,
      `Worker: ${st.workerModel}${modelSuffix} (${st.workerAgent})`,
      `Status: ${st.worker?.status || "idle"}${st.worker?.pid ? ` (PID ${st.worker.pid}, ${st.worker.elapsedSec ?? 0}s)` : ""}`,
      `Worker conv: ${st.worker?.conversationId || "(none)"}`,
      ...(st.worker?.cwd ? [`CWD: ${st.worker.cwd}`] : []),
      `Usage: ${u.turns || 0} turns, ${u.totalTokens || 0} tokens (cache read: ${u.cacheReadTokens || 0})`,
      ...(st.worker?.autoCompactTokens
        ? [`Worker session: ${Number(st.worker?.sessionUsage?.totalTokens || 0)} / ${st.worker.autoCompactTokens} tokens`]
        : []),
      `Completed tasks: ${st.completedTasks || 0}`,
    ];
    if (st.task) {
      lines.push(
        "",
        `Active task: ${st.task.id} [${st.task.status}]`,
        `Objective: ${st.task.objective}`,
        ...(st.task.currentStep
          ? [`Step ${st.task.stepIndex + 1}/${st.task.totalSteps}: ${st.task.currentStep.id} (${st.task.currentStep.title})`]
          : []),
        ...(st.task.latestReportId ? [`Latest report: ${st.task.latestReportId}`] : []),
        ...(st.task.lastError ? [`Last error: ${st.task.lastError}`] : []),
      );
    }
    if (st.worker?.lastError) {
      lines.push(`Worker error: ${st.worker.lastError}`);
    }
    return send(lines.join("\n"));
  }

  if (cmd.name === "usage") {
    const output = await fn.getAgyUsage({ agyBin, env });
    return send(output || "No usage data returned by `agy usage`.");
  }

  if (cmd.name === "plugin" || cmd.name === "plugins") {
    const output = await fn.listAgyPlugins({ agyBin, env });
    return send(output || "No plugins installed.");
  }

  if (cmd.name === "mcp") {
    const output = await fn.listAgyMcp({ agyBin, env });
    return send(output || "No MCP servers configured.");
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
      `Model: ${session.model || env.AGY_MODEL || "default"}`,
      ...(session.sessionUsage
        ? [`Session tokens: ${sessionUsageTokenCount(session.sessionUsage)} / ${resolveMainAutoCompactTokens(env)}`]
        : []),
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
      if (models && models.length > 0) {
        const current = session.model || "";
        const currentMatch = current ? models.find((m) => m.id === current) : null;
        const header = currentMatch
          ? `Current model: ${current} (${currentMatch.label})`
          : `Current model: ${current || "default"}`;
        return send(`${header}\nTap a model to switch:`, {
          reply_markup: buildModelKeyboard(models, current),
        });
      }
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
        sessionUsage: addSessionUsage(null, res.usage),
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
    await send(`Compacting conversation ${oldId.slice(0, 8)}...`);
    const compacted = await compactMainSession({
      home,
      env,
      agyBin,
      agent,
      cwd,
      addDirs,
      dangerouslySkipPermissions,
      turnTimeoutSec,
      focus: cmd.args,
      chatId,
      fn,
    });
    const preview = compacted.summary.length > 600 ? `${compacted.summary.slice(0, 599)}…` : compacted.summary;
    return send(
      [
        `Compacted conversation.`,
        `Old: ${compacted.previousConversationId}`,
        `New: ${compacted.conversationId}`,
        `Model: ${compacted.model || "default"}`,
        "",
        preview,
      ].join("\n"),
    );
  }

  return null;
}

export async function compactMainSession({
  home,
  env = process.env,
  agyBin,
  agent = "",
  cwd,
  addDirs = [],
  dangerouslySkipPermissions = true,
  turnTimeoutSec = 900,
  focus = "",
  chatId = "",
  fn = {},
} = {}) {
  const runTurn = fn.runAgyPrintTurn || runAgyPrintTurn;
  const readSession = fn.readAgySession || readAgySession;
  const updateSession = fn.updateAgySession || updateAgySession;
  const compactDisk = fn.compactConversationDisk || compactConversationDisk;

  const session = await readSession(home);
  const oldId = session.conversationId || "";
  if (!oldId) {
    return { compacted: false, reason: "No active conversation to compact" };
  }
  const model = session.model || "";

  const extracted = await runTurn({
    agyBin,
    agent,
    model,
    conversationId: oldId,
    prompt: buildCompactExtractPrompt(focus),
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

  const seeded = await runTurn({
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

  await updateSession(
    {
      conversationId: seeded.conversationId,
      previousConversationId: oldId,
      lastCompactAt: new Date().toISOString(),
      sessionUsage: addSessionUsage(null, seeded.usage),
      ...(chatId ? { chatId: String(chatId) } : {}),
    },
    { home, env },
  );
  compactDisk(oldId, { agyBin, env }).catch(() => {});

  return {
    compacted: true,
    previousConversationId: oldId,
    conversationId: seeded.conversationId,
    model,
    summary,
  };
}
