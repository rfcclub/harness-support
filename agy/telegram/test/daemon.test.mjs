import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeLastOutbound } from "../../../mcp/telegram/lib/store.mjs";
import {
  buildModelKeyboard,
  DEFAULT_MAIN_AUTO_COMPACT_TOKENS,
  handleCallbackQuery,
  handleSlashCommand,
  parseSlashCommand,
  TELEGRAM_BOT_COMMANDS,
} from "../commands.mjs";
import {
  buildPairWakePrompt,
  claimPairEvents,
  createAgyTelegramDaemon,
  isAuthError,
  isAuthHealthy,
  isTransientAuthStatus,
  parseAddDirs,
  parseInteractiveTuiPsOutput,
  tagDaemonServerPrompt,
} from "../daemon.mjs";
import {
  parseModelsOutput,
  parseServerStatus,
  readAgySession,
  resolveModelSelection,
  updateAgySession,
} from "../server-client.mjs";

test("parseServerStatus parses running and inactive outputs", () => {
  const running = parseServerStatus([
    "Status: running",
    "PID: 18574",
    "Address: http://127.0.0.1:62281",
    "Mode: local",
    "Version: 1.5.25",
    "Auth: ok",
    "Active turns: 2",
  ].join("\n"));
  assert.equal(running.running, true);
  assert.equal(running.pid, 18574);
  assert.equal(running.address, "http://127.0.0.1:62281");
  assert.equal(running.auth, "ok");
  assert.equal(running.activeTurns, 2);

  const inactive = parseServerStatus("Status: inactive\n");
  assert.equal(inactive.running, false);
  assert.equal(inactive.status, "inactive");
  assert.equal(inactive.activeTurns, 0);
});

test("parseModelsOutput and resolveModelSelection handle exact, substring, ambiguous, and default", () => {
  const raw = [
    "\r⠋ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)",
    "gemini-4-neon-low              Gemini 4 Neon (Low)",
    "claude-opus-5-5-high           Claude Opus 5.5 (High)",
  ].join("\n");
  const models = parseModelsOutput(raw);
  assert.equal(models.length, 3);
  assert.equal(models[0].id, "gemini-4-neon-high");

  assert.equal(resolveModelSelection("claude-opus-5-5-high", models).model, "claude-opus-5-5-high");
  assert.equal(resolveModelSelection("opus", models).model, "claude-opus-5-5-high");
  assert.equal(resolveModelSelection("default", models).model, "");
  assert.equal(resolveModelSelection("pro", models).model, "pro");

  const ambig = resolveModelSelection("neon", models);
  assert.equal(ambig.ok, false);
  assert.equal(ambig.matches.length, 2);
});

test("parseSlashCommand recognizes supported commands and ignores unknown ones", () => {
  assert.deepEqual(parseSlashCommand("/model"), { name: "model", args: "" });
  assert.deepEqual(parseSlashCommand("/model@MyBot opus-high"), { name: "model", args: "opus-high" });
  assert.deepEqual(parseSlashCommand("/new fix the bug\nwith tests"), { name: "new", args: "fix the bug\nwith tests" });
  assert.deepEqual(parseSlashCommand("/compact focus on auth"), { name: "compact", args: "focus on auth" });
  assert.deepEqual(parseSlashCommand("/restart --wait"), { name: "restart", args: "--wait" });
  assert.equal(parseSlashCommand("/unknown foo"), null);
  assert.equal(parseSlashCommand("hello world"), null);
});

test("parseAddDirs handles JSON array and colon-separated paths", () => {
  assert.deepEqual(parseAddDirs('["/a","/b"]'), ["/a", "/b"]);
  assert.deepEqual(parseAddDirs("/a:/b:"), ["/a", "/b"]);
  assert.deepEqual(parseAddDirs(""), []);
});

test("handleSlashCommand executes /model, /new, /compact, /restart, and /status", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-cmd-test-"));
  const home = join(dir, "tg-home");
  const replies = [];
  const calls = [];

  try {
    const models = [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
    ];
    let turnSeq = 0;
    const deps = {
      listAgyModels: async () => models,
      ensureServerRunning: async () => ({ started: false, status: { running: true, status: "running", pid: 101, address: "http://127.0.0.1:5000", auth: "ok", activeTurns: 0 } }),
      getServerStatus: async () => ({ running: true, status: "running", pid: 101, address: "http://127.0.0.1:5000", auth: "ok", activeTurns: 0 }),
      restartSharedServer: async (opts) => {
        calls.push({ op: "restart", force: opts.force, wait: opts.wait });
        return { output: "restarted", status: { running: true, status: "running", pid: 202, address: "http://127.0.0.1:5001", auth: "ok", activeTurns: 0 } };
      },
      syncDiscoveryToSession: async () => null,
      compactConversationDisk: async (id) => {
        calls.push({ op: "disk-compact", id });
        return "compacted";
      },
      runAgyPrintTurn: async (opts) => {
        turnSeq++;
        calls.push({ op: "turn", conversationId: opts.conversationId, model: opts.model, prompt: opts.prompt });
        if (!opts.conversationId) {
          return { conversationId: `conv-new-${turnSeq}`, status: "SUCCESS", response: "READY" };
        }
        return { conversationId: opts.conversationId, status: "SUCCESS", response: "Handoff summary: goal + state." };
      },
    };

    const baseCtx = {
      chatId: "42",
      reply: async (t) => replies.push(t),
      home,
      env: { ...process.env, HOME: dir },
      agyBin: "/fake/agy",
      agent: "assistant",
      heartbeatInfo: () => ({ intervalMin: 55, lastAt: "", nextAt: "2026-01-01T00:55:00Z" }),
      deps,
    };

    // /model switch
    await handleSlashCommand({ name: "model", args: "opus" }, baseCtx);
    assert.match(replies.at(-1), /Model set to: claude-opus-5-5-high/);
    assert.equal((await readAgySession(home)).model, "claude-opus-5-5-high");

    // /new
    await handleSlashCommand({ name: "new", args: "" }, baseCtx);
    assert.match(replies.at(-1), /New conversation: conv-new-1/);
    assert.equal((await readAgySession(home)).conversationId, "conv-new-1");
    assert.equal(calls.at(-1).model, "claude-opus-5-5-high");

    // /compact
    await handleSlashCommand({ name: "compact", args: "keep db changes" }, baseCtx);
    assert.match(replies.at(-1), /Compacted conversation/);
    assert.match(replies.at(-1), /Old: conv-new-1/);
    assert.match(replies.at(-1), /New: conv-new-3/);
    assert.equal((await readAgySession(home)).conversationId, "conv-new-3");
    assert.ok(calls.some((c) => c.op === "disk-compact" && c.id === "conv-new-1"));

    // /restart
    await handleSlashCommand({ name: "restart", args: "" }, baseCtx);
    assert.match(replies.at(-1), /PID: 202/);
    assert.ok(calls.some((c) => c.op === "restart" && c.force === true && c.wait === false));

    // /status
    await handleSlashCommand({ name: "status", args: "" }, baseCtx);
    assert.match(replies.at(-1), /Conversation: conv-new-3/);
    assert.match(replies.at(-1), /Heartbeat: every 55m/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("daemon deduplicates fallback replies and skips heartbeat when busy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-daemon-test-"));
  const home = join(dir, "tg-home");
  const sentMessages = [];
  let serverActiveTurns = 0;
  let turnCount = 0;

  try {
    await updateAgySession({ conversationId: "conv-active", chatId: "99", model: "gemini-4-neon-high" }, { home, env: { HOME: dir } });
    await writeFile(join(home, "heartbeat-prompt.txt"), "Custom tick {{INTERVAL_MIN}}m chat={{CHAT_ID}}", "utf8");

    let registeredCommands = null;
    const fakeApi = {
      setMyCommands: async ({ commands }) => {
        registeredCommands = commands;
        return true;
      },
      sendMessage: async (params) => {
        sentMessages.push(params);
        return { message_id: sentMessages.length };
      },
    };

    const daemon = createAgyTelegramDaemon({
      env: { HOME: dir, TELEGRAM_HOME: home },
      home,
      agyBin: "/fake/agy",
      agent: "assistant",
      heartbeatIntervalMin: 55,
      log: () => {},
      deps: {
        loadToken: async () => "fake:token",
        createTelegramApi: () => fakeApi,
        createPoller: () => ({ start() {}, async stop() {}, status: () => ({ running: true, lockHeld: true }) }),
        ensureServerRunning: async () => ({ started: false, status: { running: true, status: "running", pid: 1, address: "http://127.0.0.1:1", auth: "ok", activeTurns: serverActiveTurns } }),
        getServerStatus: async () => ({ running: true, status: "running", pid: 1, address: "http://127.0.0.1:1", auth: "ok", activeTurns: serverActiveTurns }),
        syncDiscoveryToSession: async () => null,
        runAgyPrintTurn: async (opts) => {
          turnCount++;
          if (turnCount === 1) {
            // Simulate agent already replying via MCP telegram_send_message.
            await writeLastOutbound(home, { chatId: "99", kind: "message" });
            return { conversationId: opts.conversationId, status: "SUCCESS", response: "Should not duplicate" };
          }
          // Turn 2 (heartbeat): agent does NOT call MCP tool, daemon should send fallback.
          return { conversationId: opts.conversationId, status: "SUCCESS", response: `HB ok: ${opts.prompt}` };
        },
      },
    });

    await daemon.start();
    assert.ok(Array.isArray(registeredCommands));
    assert.deepEqual(
      registeredCommands.map((c) => c.command),
      ["model", "new", "compact", "restart", "status", "usage", "plugin", "mcp", "pair", "help"],
    );

    // 1. Incoming chat message where agent replies via MCP -> no duplicate fallback.
    await daemon.onIncomingMessage({
      chatId: "99",
      chatType: "private",
      messageId: 10,
      from: { id: "99", username: "operator" },
      text: "hello",
      attachments: [],
    });
    // Wait briefly for serialized turn to complete.
    for (let i = 0; i < 40 && daemon.isQueueBusy(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(turnCount, 1);
    assert.equal(sentMessages.length, 0);

    // 2. Heartbeat skipped while server reports activeTurns > 0.
    serverActiveTurns = 1;
    const skipped = await daemon.runHeartbeatTick();
    assert.deepEqual(skipped, { skipped: "busy" });
    assert.equal(turnCount, 1);

    // 3. Heartbeat executes when idle and sends fallback report.
    serverActiveTurns = 0;
    const ran = await daemon.runHeartbeatTick();
    assert.equal(ran.ok, true);
    assert.equal(turnCount, 2);
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].text, /Custom tick 55m chat=99/);

    await daemon.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("daemon sends a single deduplicated Telegram alert on auth expiry and resets when auth recovers", async () => {
  assert.equal(isAuthError("You are not logged into Antigravity."), true);
  assert.equal(isAuthError("network timeout"), false);
  assert.equal(isAuthHealthy({ auth: "ok" }), true);
  assert.equal(isAuthHealthy({ auth: "expired" }), false);

  const dir = await mkdtemp(join(tmpdir(), "agy-auth-alert-"));
  const home = join(dir, "tg-home");
  const sent = [];
  let currentAuth = "expired";
  let turns = 0;

  try {
    await updateAgySession({ conversationId: "conv-1", chatId: "77" }, { home, env: { HOME: dir } });
    const daemon = createAgyTelegramDaemon({
      env: { HOME: dir, TELEGRAM_HOME: home, AGY_RELOGIN_HINT: "my-agent relogin" },
      home,
      agyBin: "/fake/agy",
      heartbeatIntervalMin: 0,
      log: () => {},
      deps: {
        loadToken: async () => "fake:token",
        createTelegramApi: () => ({
          sendMessage: async (p) => {
            sent.push(p);
            return { message_id: sent.length };
          },
        }),
        createPoller: () => ({ start() {}, async stop() {}, status: () => ({ running: true, lockHeld: true }) }),
        ensureServerRunning: async () => ({
          started: false,
          status: { running: true, status: "running", pid: 1, address: "http://127.0.0.1:1", auth: currentAuth, activeTurns: 0 },
        }),
        getServerStatus: async () => ({
          running: true,
          status: "running",
          pid: 1,
          address: "http://127.0.0.1:1",
          auth: currentAuth,
          activeTurns: 0,
        }),
        syncDiscoveryToSession: async () => null,
        runAgyPrintTurn: async (opts) => {
          turns++;
          return { conversationId: opts.conversationId, status: "SUCCESS", response: "alive" };
        },
      },
    });

    await daemon.start();
    // Startup sent 1 alert because auth was already "expired".
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /my-agent relogin/);

    // Subsequent heartbeat while still expired pauses without spamming.
    const r1 = await daemon.runHeartbeatTick();
    assert.equal(r1.skipped, "auth");
    assert.equal(r1.alerted, false);
    assert.equal(sent.length, 1);
    assert.equal(turns, 0);

    // Once auth recovers, heartbeat runs and resets alert latch.
    currentAuth = "ok";
    const r2 = await daemon.runHeartbeatTick();
    assert.equal(r2.ok, true);
    assert.equal(turns, 1);

    // If auth expires again later, a fresh alert is emitted once.
    currentAuth = "unauthenticated";
    const r3 = await daemon.runHeartbeatTick();
    assert.equal(r3.skipped, "auth");
    assert.equal(r3.alerted, true);
    assert.equal(sent.length, 3); // 1st alert + alive fallback + 2nd alert

    await daemon.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseInteractiveTuiPsOutput distinguishes live TUI from headless server and print turns", () => {
  const sample = [
    "  101 ??       /Users/tester/.local/bin/agy server run",
    "  102 ??       /Users/tester/.local/bin/agy --agent helper --output-format json -p hi",
    "  103 ttys002  /Users/tester/.local/bin/agy --agent other --continue",
    "  104 ttys003  /Users/tester/.local/bin/agy --agent helper --continue",
  ].join("\n");
  assert.equal(parseInteractiveTuiPsOutput(sample, { agent: "helper" }), true);
  assert.equal(parseInteractiveTuiPsOutput(sample, { agent: "missing" }), false);

  const headlessOnly = [
    "  101 ??       /Users/tester/.local/bin/agy server run",
    "  102 ??       /Users/tester/.local/bin/agy --agent helper -p ping",
    "  103 ttys001  /Users/tester/.local/bin/agy models",
  ].join("\n");
  assert.equal(parseInteractiveTuiPsOutput(headlessOnly, { agent: "helper" }), false);
});

test("daemon routes normal chat to live TUI when attached and falls back to print turn on failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-tui-wake-test-"));
  const home = join(dir, "tg-home");
  const woke = [];
  const printed = [];
  const sent = [];
  let tuiAttached = true;
  let wakeShouldFail = false;

  try {
    await updateAgySession({ conversationId: "conv-live", chatId: "77" }, { home, env: { HOME: dir } });
    const daemon = createAgyTelegramDaemon({
      env: { HOME: dir, TELEGRAM_HOME: home },
      home,
      agyBin: "/fake/agy",
      agent: "helper",
      heartbeatIntervalMin: 0,
      log: () => {},
      deps: {
        loadToken: async () => "fake:token",
        createTelegramApi: () => ({
          sendMessage: async (p) => {
            sent.push(p);
            return { message_id: sent.length };
          },
        }),
        createPoller: () => ({ start() {}, async stop() {}, status: () => ({ running: true, lockHeld: true }) }),
        ensureServerRunning: async () => ({
          started: false,
          status: { running: true, status: "running", pid: 1, address: "http://127.0.0.1:1", auth: "ok", activeTurns: 0 },
        }),
        getServerStatus: async () => ({
          running: true,
          status: "running",
          pid: 1,
          address: "http://127.0.0.1:1",
          auth: "ok",
          activeTurns: 0,
        }),
        syncDiscoveryToSession: async () => null,
        detectInteractiveTui: async () => tuiAttached,
        deliverToAgy: async (payload) => {
          if (wakeShouldFail) throw new Error("agentapi unavailable");
          woke.push(payload);
          return { conversationId: "conv-live" };
        },
        runAgyPrintTurn: async (opts) => {
          printed.push(opts);
          return { conversationId: opts.conversationId, status: "SUCCESS", response: "headless reply" };
        },
      },
    });

    await daemon.start();

    // 1. Live TUI attached -> wakes TUI, does not spawn headless print turn.
    await daemon.onIncomingMessage({
      messageId: 10,
      chatId: "77",
      chatType: "private",
      from: { id: "77", firstName: "Operator" },
      text: "hello console",
      attachments: [],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(woke.length, 1);
    assert.equal(printed.length, 0);

    // 2. Wake fails -> falls back to headless print turn.
    wakeShouldFail = true;
    await daemon.onIncomingMessage({
      messageId: 11,
      chatId: "77",
      chatType: "private",
      from: { id: "77", firstName: "Operator" },
      text: "fallback check",
      attachments: [],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(printed.length, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, "headless reply");

    // 3. No TUI attached -> goes straight to headless print turn.
    wakeShouldFail = false;
    tuiAttached = false;
    await daemon.onIncomingMessage({
      messageId: 12,
      chatId: "77",
      chatType: "private",
      from: { id: "77", firstName: "Operator" },
      text: "headless check",
      attachments: [],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(woke.length, 1);
    assert.equal(printed.length, 2);

    await daemon.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("handleSlashCommand executes /usage, /plugin, /plugins, and /mcp and registers bot commands", async () => {
  assert.deepEqual(parseSlashCommand("/usage"), { name: "usage", args: "" });
  assert.deepEqual(parseSlashCommand("/plugin"), { name: "plugin", args: "" });
  assert.deepEqual(parseSlashCommand("/plugins"), { name: "plugins", args: "" });
  assert.deepEqual(parseSlashCommand("/mcp@aura_bot"), { name: "mcp", args: "" });
  assert.deepEqual(parseSlashCommand("/pair"), { name: "pair", args: "" });
  assert.deepEqual(parseSlashCommand("/pair reset new repo"), { name: "pair", args: "reset new repo" });

  const registered = new Set(TELEGRAM_BOT_COMMANDS.map((c) => c.command));
  assert.equal(registered.has("usage"), true);
  assert.equal(registered.has("plugin"), true);
  assert.equal(registered.has("mcp"), true);
  assert.equal(registered.has("pair"), true);

  const replies = [];
  let pairResetReason = null;
  let pairCancelReason = null;
  const ctx = {
    chatId: "42",
    reply: async (text) => replies.push(text),
    home: "/tmp/unused",
    agyBin: "/fake/agy",
    deps: {
      getAgyUsage: async () => "Gemini Models\tWeekly Limit Remaining\t97%",
      listAgyPlugins: async () => "No plugins installed.",
      listAgyMcp: async () => "NAME  TYPE  STATUS\ntelegram  stdio  enabled",
      createPairController: () => ({
        status: async () => ({
          mainModel: "gemini-4-hydrogen-high",
          workerModel: "gemini-4-neon-medium",
          workerAgent: "pair-worker",
          worker: {
            status: "idle",
            conversationId: "conv-worker-1",
            usage: { turns: 2, totalTokens: 3000, cacheReadTokens: 1200 },
          },
          task: null,
          completedTasks: 1,
        }),
        reset: async ({ reason }) => {
          pairResetReason = reason;
          return { workerModel: "gemini-4-neon-medium", previousConversationId: "conv-worker-1" };
        },
        cancel: async ({ reason }) => {
          pairCancelReason = reason;
          return { taskId: "task_1", reason };
        },
      }),
    },
  };

  await handleSlashCommand(parseSlashCommand("/usage"), ctx);
  assert.match(replies.at(-1), /Weekly Limit Remaining/);

  await handleSlashCommand(parseSlashCommand("/plugin"), ctx);
  assert.equal(replies.at(-1), "No plugins installed.");

  await handleSlashCommand(parseSlashCommand("/plugins"), ctx);
  assert.equal(replies.at(-1), "No plugins installed.");

  await handleSlashCommand(parseSlashCommand("/mcp"), ctx);
  assert.match(replies.at(-1), /telegram\s+stdio\s+enabled/);

  await handleSlashCommand(parseSlashCommand("/pair"), ctx);
  assert.match(replies.at(-1), /Main model: gemini-4-hydrogen-high/);
  assert.match(replies.at(-1), /Worker: gemini-4-neon-medium/);
  assert.match(replies.at(-1), /conv-worker-1/);

  await handleSlashCommand(parseSlashCommand("/pair reset clean slate"), ctx);
  assert.equal(pairResetReason, "clean slate");
  assert.match(replies.at(-1), /Pair worker reset/);

  await handleSlashCommand(parseSlashCommand("/pair cancel stop now"), ctx);
  assert.equal(pairCancelReason, "stop now");
  assert.match(replies.at(-1), /Pair task cancelled: task_1/);

  await handleSlashCommand(parseSlashCommand("/help"), ctx);
  assert.match(replies.at(-1), /\/usage/);
  assert.match(replies.at(-1), /\/plugin/);
  assert.match(replies.at(-1), /\/mcp/);
  assert.match(replies.at(-1), /\/pair \[status\|model\|compact\|reset\|cancel\]/);
});

test("handleSlashCommand executes /pair compact [focus] for compacted and empty-conversation cases", async () => {
  const pairBotCmd = TELEGRAM_BOT_COMMANDS.find((c) => c.command === "pair");
  assert.ok(pairBotCmd);
  assert.match(pairBotCmd.description, /\/pair \[status\|model\|compact\|reset\|cancel\]/);
  assert.deepEqual(parseSlashCommand("/pair compact preserve tests"), {
    name: "pair",
    args: "compact preserve tests",
  });

  const replies = [];
  const compactCalls = [];
  let compactResponse = {
    compacted: true,
    workerModel: "gemini-4-neon-medium",
    previousConversationId: "conv-worker-old",
    conversationId: "conv-worker-new",
    lastCompactAt: "2026-12-08T18:55:00.000Z",
    summary: "A".repeat(700),
  };

  const ctx = {
    chatId: "42",
    reply: async (text) => replies.push(text),
    home: "/tmp/unused",
    agyBin: "/fake/agy",
    deps: {
      createPairController: () => ({
        compact: async ({ focus }) => {
          compactCalls.push(focus);
          return compactResponse;
        },
      }),
    },
  };

  await handleSlashCommand(parseSlashCommand("/pair compact focus text"), ctx);
  assert.deepEqual(compactCalls, ["focus text"]);
  const compactedMsg = replies.at(-1);
  assert.match(compactedMsg, /Compacted Pair worker \(gemini-4-neon-medium\)\./);
  assert.match(compactedMsg, /Old: conv-worker-old/);
  assert.match(compactedMsg, /New: conv-worker-new/);
  assert.ok(compactedMsg.includes(`${"A".repeat(599)}…`), "summary preview should be clipped to 600 chars");
  assert.equal(compactedMsg.includes("A".repeat(600)), false);

  compactResponse = {
    compacted: false,
    workerModel: "gemini-4-neon-medium",
    reason: "No active worker conversation to compact",
  };
  await handleSlashCommand(parseSlashCommand("/pair compact"), ctx);
  assert.deepEqual(compactCalls, ["focus text", ""]);
  assert.equal(replies.at(-1), "No active worker conversation to compact");

  await handleSlashCommand(parseSlashCommand("/pair unknown"), ctx);
  assert.equal(replies.at(-1), "Usage: /pair [status|model|compact|reset|cancel]");
});

test("handleSlashCommand /pair reads live session mainModel and switches worker model via /pair model and pm: callbacks", async () => {
  const models = [
    { id: "gemini-helium-high", label: "Gemini Helium (High)" },
    { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
  ];
  const replies = [];
  const replyOpts = [];
  const capturedOpts = [];
  let workerModel = "gemini-4-neon-medium";
  let workerModelIsOverride = false;
  const setCalls = [];
  const fakePair = {
    status: async () => ({
      mainModel: "gemini-helium-high",
      workerModel,
      defaultWorkerModel: "gemini-4-neon-medium",
      workerModelIsOverride,
      workerAgent: "pair-worker",
      worker: { status: "idle", conversationId: "conv-w-1", usage: { turns: 1, totalTokens: 100, cacheReadTokens: 0 } },
      task: null,
      completedTasks: 0,
    }),
    setWorkerModel: async (m, opts) => {
      setCalls.push({ m, opts });
      const isDefault = !m || m === "default";
      const prev = workerModel;
      workerModelIsOverride = !isDefault;
      workerModel = isDefault ? "gemini-4-neon-medium" : m;
      return {
        changed: prev !== workerModel,
        previousWorkerModel: prev,
        workerModel,
        defaultWorkerModel: "gemini-4-neon-medium",
        isDefault,
        workerConversationId: "conv-w-1",
      };
    },
  };
  const deps = {
    listAgyModels: async () => models,
    readAgySession: async () => ({ model: "gemini-helium-high" }),
    createPairController: (opts) => {
      capturedOpts.push(opts);
      return fakePair;
    },
  };
  const ctx = {
    chatId: "42",
    reply: async (text, opts) => {
      replies.push(text);
      replyOpts.push(opts);
    },
    home: "/tmp/unused",
    agyBin: "/fake/agy",
    deps,
  };

  await handleSlashCommand(parseSlashCommand("/pair status"), ctx);
  assert.equal(capturedOpts.at(-1).mainModel, "gemini-helium-high");
  assert.equal(capturedOpts.at(-1).followMainSession, true);
  assert.match(replies.at(-1), /Main model: gemini-helium-high/);

  // /pair model without args displays keyboard with pm: callbacks.
  await handleSlashCommand(parseSlashCommand("/pair model"), ctx);
  assert.match(replies.at(-1), /Pair worker model: gemini-4-neon-medium \(Gemini 4 Neon \(Medium\)\) \(default\)/);
  assert.equal(replyOpts.at(-1).reply_markup.inline_keyboard[0][0].callback_data, "pm:");
  assert.equal(replyOpts.at(-1).reply_markup.inline_keyboard[1][0].callback_data, "pm:gemini-helium-high");

  // /pair model <substring> switches worker model.
  await handleSlashCommand(parseSlashCommand("/pair model helium"), ctx);
  assert.equal(workerModel, "gemini-helium-high");
  assert.equal(workerModelIsOverride, true);
  assert.match(replies.at(-1), /Pair worker model set to: gemini-helium-high/);
  assert.match(replies.at(-1), /\/pair reset/);

  // /pair status flags override clearly.
  await handleSlashCommand(parseSlashCommand("/pair status"), ctx);
  assert.match(replies.at(-1), /Worker: gemini-helium-high \[override\]/);

  // /pair model default reverts to default.
  await handleSlashCommand(parseSlashCommand("/pair model default"), ctx);
  assert.equal(workerModel, "gemini-4-neon-medium");
  assert.equal(workerModelIsOverride, false);
  assert.match(replies.at(-1), /reset to default \(gemini-4-neon-medium\)/);

  // pm: inline keyboard callback updates worker model.
  const answers = [];
  const edits = [];
  const handled = await handleCallbackQuery(
    { id: "cb-pm-1", data: "pm:gemini-helium-high", messageId: 10 },
    {
      home: "/tmp/unused",
      agyBin: "/fake/agy",
      deps,
      answerCallback: async (text) => answers.push(text),
      editMessage: async (text, opts) => edits.push({ text, opts }),
    },
  );
  assert.equal(handled, true);
  assert.equal(workerModel, "gemini-helium-high");
  assert.match(answers[0], /Gemini Helium \(High\)/);
  assert.match(edits[0].text, /Pair worker model: gemini-helium-high/);
});

test("daemon sends and refreshes typing indicator during print turns and live TUI wake", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-typing-test-"));
  const home = join(dir, "tg-home");
  const typingCalls = [];
  let tuiAttached = false;

  try {
    await updateAgySession({ conversationId: "conv-typing", chatId: "88" }, { home, env: { HOME: dir } });
    const daemon = createAgyTelegramDaemon({
      env: { HOME: dir, TELEGRAM_HOME: home },
      home,
      agyBin: "/fake/agy",
      agent: "helper",
      heartbeatIntervalMin: 0,
      typingRefreshMs: 25,
      log: () => {},
      deps: {
        loadToken: async () => "fake:token",
        createTelegramApi: () => ({
          sendChatAction: async (p) => {
            typingCalls.push(p);
            return true;
          },
          sendMessage: async () => ({ message_id: 1 }),
        }),
        createPoller: () => ({ start() {}, async stop() {}, status: () => ({ running: true, lockHeld: true }) }),
        ensureServerRunning: async () => ({
          started: false,
          status: { running: true, status: "running", pid: 1, address: "http://127.0.0.1:1", auth: "ok", activeTurns: 1 },
        }),
        getServerStatus: async () => ({
          running: true,
          status: "running",
          pid: 1,
          address: "http://127.0.0.1:1",
          auth: "ok",
          activeTurns: 1,
        }),
        syncDiscoveryToSession: async () => null,
        detectInteractiveTui: async () => tuiAttached,
        deliverToAgy: async () => ({ conversationId: "conv-typing" }),
        runAgyPrintTurn: async () => {
          await new Promise((r) => setTimeout(r, 70));
          return { conversationId: "conv-typing", status: "SUCCESS", response: "done" };
        },
      },
    });

    await daemon.start();

    // 1. Headless print turn: sends typing immediately and refreshes until turn ends.
    await daemon.onIncomingMessage({
      messageId: 1,
      chatId: "88",
      chatType: "private",
      from: { id: "88", firstName: "Operator" },
      text: "slow turn",
      attachments: [],
    });
    await new Promise((r) => setTimeout(r, 110));
    const countAfterPrint = typingCalls.length;
    assert.ok(countAfterPrint >= 2, `expected >= 2 typing calls during print turn, got ${countAfterPrint}`);
    assert.equal(typingCalls[0].chat_id, "88");
    assert.equal(typingCalls[0].action, "typing");

    // Verify typing stopped after turn finished.
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(typingCalls.length, countAfterPrint);

    // 2. Live TUI wake: sends typing and stops once outbound reply is recorded.
    tuiAttached = true;
    const beforeWake = typingCalls.length;
    await daemon.onIncomingMessage({
      messageId: 2,
      chatId: "88",
      chatType: "private",
      from: { id: "88", firstName: "Operator" },
      text: "wake turn",
      attachments: [],
    });
    await new Promise((r) => setTimeout(r, 45));
    assert.ok(typingCalls.length > beforeWake, "expected typing calls during live TUI wake");

    await writeLastOutbound(home, { chatId: "88", ts: Date.now() + 10 });
    await new Promise((r) => setTimeout(r, 45));
    const countAfterReply = typingCalls.length;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(typingCalls.length, countAfterReply, "expected wake typing to stop after outbound reply");

    await daemon.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("/model sends inline keyboard and callback query switches and resets model", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-model-kb-test-"));
  const home = join(dir, "tg-home");
  const models = [
    { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
    { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
  ];
  const sent = [];
  const answered = [];
  const edited = [];

  try {
    const kb = buildModelKeyboard(models, "");
    assert.equal(kb.inline_keyboard.length, 3);
    assert.equal(kb.inline_keyboard[0][0].text, "✓ default");
    assert.equal(kb.inline_keyboard[0][0].callback_data, "m:");
    assert.equal(kb.inline_keyboard[2][0].callback_data, "m:gemini-4-hydrogen-high");

    const daemon = createAgyTelegramDaemon({
      env: { HOME: dir, TELEGRAM_HOME: home },
      home,
      agyBin: "/fake/agy",
      agent: "helper",
      heartbeatIntervalMin: 0,
      typingRefreshMs: 0,
      log: () => {},
      deps: {
        loadToken: async () => "fake:token",
        createTelegramApi: () => ({
          sendMessage: async (p) => {
            sent.push(p);
            return { message_id: 100 + sent.length };
          },
          answerCallbackQuery: async (p) => {
            answered.push(p);
            return true;
          },
          editMessageText: async (p) => {
            edited.push(p);
            return true;
          },
        }),
        createPoller: () => ({ start() {}, async stop() {}, status: () => ({ running: true, lockHeld: true }) }),
        ensureServerRunning: async () => ({
          started: false,
          status: { running: true, status: "running", pid: 1, address: "http://127.0.0.1:1", auth: "ok", activeTurns: 0 },
        }),
        getServerStatus: async () => ({
          running: true,
          status: "running",
          pid: 1,
          address: "http://127.0.0.1:1",
          auth: "ok",
          activeTurns: 0,
        }),
        syncDiscoveryToSession: async () => null,
        listAgyModels: async () => models,
      },
    });

    await daemon.start();

    await daemon.onIncomingMessage({
      messageId: 1,
      chatId: "55",
      chatType: "private",
      from: { id: "55", firstName: "Operator" },
      text: "/model",
      attachments: [],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Current model: default/);
    assert.equal(sent[0].reply_markup.inline_keyboard.length, 3);

    // Tap Hydrogen High button
    await daemon.onCallbackQuery({
      id: "cb-1",
      data: "m:gemini-4-hydrogen-high",
      chatId: "55",
      chatType: "private",
      messageId: 101,
      from: { id: "55" },
    });
    assert.equal((await readAgySession(home)).model, "gemini-4-hydrogen-high");
    assert.equal(answered.at(-1).callback_query_id, "cb-1");
    assert.match(answered.at(-1).text, /Gemini 4 Hydrogen/);
    assert.match(edited.at(-1).text, /gemini-4-hydrogen-high/);
    assert.equal(edited.at(-1).reply_markup.inline_keyboard[2][0].text, "✓ Gemini 4 Hydrogen (High)");

    // Tap default button
    await daemon.onCallbackQuery({
      id: "cb-2",
      data: "m:",
      chatId: "55",
      chatType: "private",
      messageId: 101,
      from: { id: "55" },
    });
    assert.equal((await readAgySession(home)).model, "");
    assert.match(edited.at(-1).text, /Current model: default/);
    assert.equal(edited.at(-1).reply_markup.inline_keyboard[0][0].text, "✓ default");

    // Non-model callback ignored
    const handled = await handleCallbackQuery({ id: "cb-3", data: "other:1" }, { home });
    assert.equal(handled, false);

    await daemon.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("daemon skips heartbeat without sending relogin alert on transient auth deadline_exceeded", async () => {
  const transientAuth = "unavailable (deadline_exceeded: context deadline exceeded)";
  assert.equal(isAuthHealthy({ auth: transientAuth }), false);
  assert.equal(isTransientAuthStatus({ auth: transientAuth }), true);
  assert.equal(isTransientAuthStatus({ auth: "expired" }), false);

  const dir = await mkdtemp(join(tmpdir(), "agy-transient-auth-"));
  const home = join(dir, "tg-home");
  const sent = [];

  try {
    await updateAgySession({ conversationId: "conv-t", chatId: "66" }, { home, env: { HOME: dir } });
    const daemon = createAgyTelegramDaemon({
      env: { HOME: dir, TELEGRAM_HOME: home },
      home,
      agyBin: "/fake/agy",
      heartbeatIntervalMin: 0,
      log: () => {},
      deps: {
        loadToken: async () => "fake:token",
        createTelegramApi: () => ({
          sendMessage: async (p) => {
            sent.push(p);
            return { message_id: sent.length };
          },
        }),
        createPoller: () => ({ start() {}, async stop() {}, status: () => ({ running: true, lockHeld: true }) }),
        ensureServerRunning: async () => ({
          started: false,
          status: { running: true, status: "running", pid: 1, address: "http://127.0.0.1:1", auth: transientAuth, activeTurns: 0 },
        }),
        getServerStatus: async () => ({
          running: true,
          status: "running",
          pid: 1,
          address: "http://127.0.0.1:1",
          auth: transientAuth,
          activeTurns: 0,
        }),
        syncDiscoveryToSession: async () => null,
      },
    });

    await daemon.start();
    assert.equal(sent.length, 0);

    const tick = await daemon.runHeartbeatTick();
    assert.equal(tick.skipped, "transient_auth");
    assert.equal(tick.alerted, false);
    assert.equal(sent.length, 0);

    await daemon.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("daemon watches agy-pair events, wakes Main via print turn or live TUI, and drains event files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-pair-watch-"));
  const home = join(dir, "tg-home");
  const eventsDir = join(dir, "pair-events");
  const wakePrompts = [];
  const printPrompts = [];
  let tuiAttached = false;

  try {
    await mkdir(eventsDir, { recursive: true });
    await updateAgySession({ conversationId: "conv-main-pair", chatId: "77" }, { home, env: { HOME: dir } });

    const promptPreview = buildPairWakePrompt(
      [
        {
          type: "report",
          taskId: "t1",
          stepId: "s1",
          stepIndex: 0,
          totalSteps: 2,
          status: "review",
          reportId: "rep_1",
          checkpointHash: "abc123",
          summary: "Step 1 done",
        },
      ],
      { chatId: "77" },
    );
    assert.match(promptPreview, /\[AGY_ROLE: server \| channel=pair-watcher\]/);
    assert.match(promptPreview, /pair_inspect/);
    assert.match(promptPreview, /chat_id="77"/);
    assert.equal(
      tagDaemonServerPrompt("hello", "heartbeat"),
      "[AGY_ROLE: server | channel=heartbeat]\nhello",
    );
    assert.equal(
      tagDaemonServerPrompt("[AGY_ROLE: server | channel=x]\nhello", "heartbeat"),
      "[AGY_ROLE: server | channel=x]\nhello",
    );

    const daemon = createAgyTelegramDaemon({
      env: { HOME: dir, TELEGRAM_HOME: home },
      home,
      agyBin: "/fake/agy",
      agent: "aura",
      heartbeatIntervalMin: 0,
      pairEventsDir: eventsDir,
      pairWatchIntervalMs: 30,
      log: () => {},
      deps: {
        loadToken: async () => "fake:token",
        createTelegramApi: () => ({ sendMessage: async () => ({ message_id: 1 }) }),
        createPoller: () => ({ start() {}, async stop() {}, status: () => ({ running: true, lockHeld: true }) }),
        ensureServerRunning: async () => ({
          started: false,
          status: { running: true, status: "running", pid: 1, address: "http://127.0.0.1:1", auth: "ok", activeTurns: 0 },
        }),
        syncDiscoveryToSession: async () => null,
        detectInteractiveTui: async () => tuiAttached,
        deliverToAgy: async ({ text }) => {
          wakePrompts.push(text);
          return { conversationId: "conv-main-pair" };
        },
        runAgyPrintTurn: async ({ prompt }) => {
          printPrompts.push(prompt);
          return { conversationId: "conv-main-pair", status: "SUCCESS", response: "" };
        },
      },
    });

    await daemon.start();

    // 1. Drop report event while headless -> wakes Main via runAgyPrintTurn.
    await writeFile(
      join(eventsDir, "1000-evt1.json"),
      JSON.stringify({
        eventId: "evt1",
        type: "report",
        taskId: "task_1",
        stepId: "s1",
        stepIndex: 0,
        totalSteps: 1,
        status: "review",
        reportId: "rep_9",
        checkpointHash: "deadbeef",
        summary: "Added feature",
      }),
    );
    for (let i = 0; i < 40 && printPrompts.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(printPrompts.length, 1);
    assert.match(printPrompts[0], /rep_9/);
    assert.deepEqual(await claimPairEvents(eventsDir), []);

    // 2. Drop error event while live TUI attached -> wakes live TUI cleanly.
    tuiAttached = true;
    await writeFile(
      join(eventsDir, "2000-evt2.json"),
      JSON.stringify({
        eventId: "evt2",
        type: "error",
        taskId: "task_2",
        stepId: "s2",
        error: "worker timed out",
      }),
    );
    for (let i = 0; i < 40 && wakePrompts.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(wakePrompts.length, 1);
    assert.match(wakePrompts[0], /worker timed out/);
    assert.equal((await readdir(eventsDir)).length, 0);

    await daemon.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("daemon auto-compacts Main session once sessionUsage reaches threshold (default 400K) and /status shows session tokens", async () => {
  assert.equal(DEFAULT_MAIN_AUTO_COMPACT_TOKENS, 400_000);

  const dir = await mkdtemp(join(tmpdir(), "agy-main-autocompact-"));
  const home = join(dir, "tg-home");
  const printCalls = [];
  const diskCompacts = [];
  const sentMessages = [];

  try {
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "bot-token"), "123456:TESTTOKEN");
    await updateAgySession({ conversationId: "main-conv-1", chatId: "42" }, { home });

    const daemon = createAgyTelegramDaemon({
      home,
      heartbeatIntervalMin: 0,
      pairWatchIntervalMs: 0,
      chatDelivery: "print",
      mainAutoCompactTokens: 400_000,
      deps: {
        loadToken: async () => "123456:TESTTOKEN",
        createTelegramApi: () => ({
          setMyCommands: async () => ({ ok: true }),
          sendChatAction: async () => ({ ok: true }),
          sendMessage: async (args) => {
            sentMessages.push(args);
            return { message_id: sentMessages.length };
          },
        }),
        createPoller: () => ({ start: async () => {}, stop: async () => {} }),
        readAccess: async () => ({ dmPolicy: "pairing", allowFrom: ["42"] }),
        ensureServerRunning: async () => {},
        syncDiscoveryToSession: async () => {},
        compactConversationDisk: async (id) => {
          diskCompacts.push(id);
          return "compacted";
        },
        runAgyPrintTurn: async ({ conversationId, prompt }) => {
          printCalls.push({ conversationId, prompt });
          if (prompt.includes("Produce a concise, self-contained handoff summary")) {
            return {
              conversationId,
              response: "Main summary preserved.",
              usage: { input_tokens: 4_000, output_tokens: 400, total_tokens: 4_400 },
            };
          }
          if (prompt.includes("[COMPACT_HANDOFF from conversation")) {
            return {
              conversationId: "main-conv-compacted-2",
              response: "READY",
              usage: { input_tokens: 1_500, output_tokens: 50, total_tokens: 1_550 },
            };
          }
          return {
            conversationId: conversationId || "main-conv-1",
            response: "Reply from Main",
            usage: { input_tokens: 210_000, output_tokens: 5_000, total_tokens: 215_000 },
          };
        },
      },
    });

    await daemon.start();

    // Turn 1: 215K tokens -> below 400K, no auto-compact yet.
    await daemon.onIncomingMessage({ chatId: "42", messageId: 1, text: "turn 1", from: { id: 42 } });
    for (let i = 0; i < 40 && sentMessages.length < 1; i++) await new Promise((r) => setTimeout(r, 15));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(printCalls.length, 1);
    let sess = await readAgySession(home);
    assert.equal(sess.conversationId, "main-conv-1");
    assert.equal(sess.sessionUsage.totalTokens, 215_000);

    // /status reports session tokens.
    const statusReplies = [];
    await handleSlashCommand(parseSlashCommand("/status"), {
      chatId: "42",
      reply: async (t) => statusReplies.push(t),
      home,
      agyBin: "/fake/agy",
      deps: { getServerStatus: async () => ({ status: "running", pid: 1, activeTurns: 0 }) },
    });
    assert.match(statusReplies[0], /Session tokens: 215000 \/ 400000/);

    // Turn 2: +215K = 430K tokens >= 400K -> triggers background auto-compact after reply.
    await daemon.onIncomingMessage({ chatId: "42", messageId: 2, text: "turn 2", from: { id: 42 } });
    for (let i = 0; i < 60 && diskCompacts.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(printCalls.length, 4); // 2 chat + 1 extract + 1 seed
    assert.deepEqual(diskCompacts, ["main-conv-1"]);
    sess = await readAgySession(home);
    assert.equal(sess.conversationId, "main-conv-compacted-2");
    assert.equal(sess.previousConversationId, "main-conv-1");
    assert.equal(sess.sessionUsage.totalTokens, 1_550);

    await daemon.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("wake delivery mode avoids agy -p for chat, heartbeat, and pair-wake even when model is pinned", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-wake-only-test-"));
  const home = join(dir, "tg-home");
  const eventsDir = join(dir, "pair-events");
  const wakes = [];
  const prints = [];
  const sent = [];
  let failWake = false;

  try {
    await mkdir(eventsDir, { recursive: true });
    await updateAgySession(
      { conversationId: "conv-wake-only", chatId: "91", model: "gemini-4-hydrogen-high" },
      { home, env: { HOME: dir } },
    );

    const daemon = createAgyTelegramDaemon({
      env: { HOME: dir, TELEGRAM_HOME: home },
      home,
      agyBin: "/fake/agy",
      agent: "aura",
      chatDelivery: "wake",
      heartbeatIntervalMin: 0,
      typingRefreshMs: 0,
      pairEventsDir: eventsDir,
      pairWatchIntervalMs: 0,
      log: () => {},
      deps: {
        loadToken: async () => "fake:token",
        createTelegramApi: () => ({
          sendMessage: async (p) => {
            sent.push(p);
            return { message_id: sent.length };
          },
        }),
        createPoller: () => ({ start() {}, async stop() {}, status: () => ({ running: true, lockHeld: true }) }),
        ensureServerRunning: async () => ({
          started: false,
          status: { running: true, status: "running", pid: 1, address: "http://127.0.0.1:1", auth: "ok", activeTurns: 0 },
        }),
        getServerStatus: async () => ({
          running: true,
          status: "running",
          pid: 1,
          address: "http://127.0.0.1:1",
          auth: "ok",
          activeTurns: 0,
        }),
        syncDiscoveryToSession: async () => null,
        detectInteractiveTui: async () => false,
        deliverToAgy: async (payload, opts) => {
          if (failWake) throw new Error("agentapi down");
          wakes.push({ payload, title: opts?.title || "Telegram" });
          return { conversationId: "conv-wake-only" };
        },
        runAgyPrintTurn: async (opts) => {
          prints.push(opts);
          return { conversationId: "conv-wake-only", status: "SUCCESS", response: "print fallback" };
        },
      },
    });

    await daemon.start();

    // 1. Chat message uses wake even with pinned model and no interactive TUI.
    await daemon.onIncomingMessage({
      messageId: 1,
      chatId: "91",
      chatType: "private",
      from: { id: "91", firstName: "Operator" },
      text: "hi via wake",
      attachments: [],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].title, "Telegram");
    assert.equal(prints.length, 0);

    // 2. Heartbeat uses wake with title=Heartbeat and zero agy -p.
    const hb = await daemon.runHeartbeatTick();
    assert.equal(hb.ok, true);
    assert.equal(hb.deliveredVia, "wake");
    assert.equal(wakes.length, 2);
    assert.equal(wakes[1].title, "Heartbeat");
    assert.equal(prints.length, 0);

    // 3. Pair event uses wake with title=Pair and zero agy -p.
    await writeFile(
      join(eventsDir, "1000-evt.json"),
      JSON.stringify({ eventId: "e1", type: "report", taskId: "t1", stepId: "s1", summary: "done" }),
    );
    await daemon.drainPairEvents();
    assert.equal(wakes.length, 3);
    assert.equal(wakes[2].title, "Pair");
    assert.equal(prints.length, 0);

    // 4. Wake error in "wake" mode does NOT silently fall back to agy -p.
    failWake = true;
    await daemon.onIncomingMessage({
      messageId: 2,
      chatId: "91",
      chatType: "private",
      from: { id: "91", firstName: "Operator" },
      text: "should not print",
      attachments: [],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(prints.length, 0);
    assert.match(sent.at(-1).text, /agentapi down/);

    await daemon.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
