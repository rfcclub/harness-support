import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeLastOutbound } from "../../../mcp/telegram/lib/store.mjs";
import { handleSlashCommand, parseSlashCommand } from "../commands.mjs";
import {
  createAgyTelegramDaemon,
  isAuthError,
  isAuthHealthy,
  parseAddDirs,
  parseInteractiveTuiPsOutput,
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
      ["model", "new", "compact", "restart", "status", "help"],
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
