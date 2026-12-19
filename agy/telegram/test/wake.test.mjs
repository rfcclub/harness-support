import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { handleHookEvent } from "../session-hook.mjs";
import { deliverToAgy } from "../wake.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WAKE_SCRIPT = join(HERE, "..", "wake.mjs");
const HOOK_SCRIPT = join(HERE, "..", "session-hook.mjs");

const tmp = () => mkdtemp(join(tmpdir(), "agy-tg-"));

function runScript(scriptPath, stdinData, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdinData);
  });
}

test("session-hook records agy-session.json with mode 0600, records outbound notices, and drains inline", async () => {
  const root = await tmp();
  const tgHome = join(root, "tg-home");
  const appDataDir = join(root, "agy-data");

  const env = {
    TELEGRAM_HOME: tgHome,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_CONVERSATION_ID: "conv-123",
    ANTIGRAVITY_AGENTAPI_EXE: "/usr/local/bin/agy",
    ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:54321",
    ANTIGRAVITY_CSRF_TOKEN: "secret-csrf-xyz",
    TELEGRAM_AGY_DRAIN_NOTIFY: "1",
  };

  // SessionStart writes agy-session.json.
  const r1 = await runScript(HOOK_SCRIPT, JSON.stringify({ hookEventName: "SessionStart", conversationId: "conv-123" }), env);
  assert.equal(r1.code, 0);
  assert.deepEqual(JSON.parse(r1.stdout), {});

  const sessionPath = join(tgHome, "agy-session.json");
  const session = JSON.parse(await readFile(sessionPath, "utf8"));
  assert.equal(session.conversationId, "conv-123");
  assert.equal(session.lsAddress, "127.0.0.1:54321");
  assert.equal(session.csrfToken, "secret-csrf-xyz");
  assert.equal((await stat(sessionPath)).mode & 0o777, 0o600);

  // Subsequent hook run without LS/CSRF env vars (normal for AGY hooks) updates conversationId
  // while preserving previously registered LS address and CSRF token.
  const hookEnvWithoutCreds = {
    TELEGRAM_HOME: tgHome,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_LS_ADDRESS: "",
    ANTIGRAVITY_CSRF_TOKEN: "",
    TELEGRAM_AGY_DRAIN_NOTIFY: "1",
  };
  await runScript(HOOK_SCRIPT, JSON.stringify({ hookEventName: "PreInvocation", conversationId: "conv-456" }), hookEnvWithoutCreds);
  const updated = JSON.parse(await readFile(sessionPath, "utf8"));
  assert.equal(updated.conversationId, "conv-456");
  assert.equal(updated.lsAddress, "127.0.0.1:54321");
  assert.equal(updated.csrfToken, "secret-csrf-xyz");

  // PostToolUse captures call_mcp_tool telegram_send_photo (with stringified Arguments) and ignores errors.
  await handleHookEvent({
    hookEventName: "PostToolUse",
    conversationId: "conv-123",
    toolCall: {
      name: "call_mcp_tool",
      args: {
        ServerName: "telegram",
        ToolName: "telegram_send_photo",
        Arguments: JSON.stringify({ chat_id: "7001", file_path: "/tmp/chart.png", caption: "daily metrics" }),
      },
    },
  }, env);

  await handleHookEvent({
    hookEventName: "PostToolUse",
    conversationId: "conv-123",
    error: "network failed",
    toolCall: {
      name: "telegram_send_message",
      args: { chat_id: "7001", text: "should not appear" },
    },
  }, env);

  // PostInvocation drains queue into injectSteps.userMessage.
  const drained = await handleHookEvent({ hookEventName: "PostInvocation", conversationId: "conv-123" }, env);
  assert.equal(drained.injectSteps.length, 1);
  assert.match(drained.injectSteps[0].userMessage, /`telegram · sent → 7001: \[photo: chart\.png\] daily metrics`/);
  assert.ok(!drained.injectSteps[0].userMessage.includes("should not appear"));

  // Second drain is empty.
  assert.deepEqual(await handleHookEvent({ hookEventName: "PostInvocation", conversationId: "conv-123" }, env), {});
});

test("wake.mjs queues inline preview and invokes agentapi with session env, redacting CSRF on failure", async () => {
  const root = await tmp();
  const tgHome = join(root, "tg-home");
  const appDataDir = join(root, "agy-data");
  const binDir = join(appDataDir, "bin");
  const capturedPath = join(root, "agentapi-call.json");

  await writeFile(join(root, "placeholder"), "");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(binDir, { recursive: true });
  await mkdir(tgHome, { recursive: true });

  // Fake executable agentapi shim that logs argv and AGY env vars.
  const fakeAgentApi = join(binDir, "agentapi");
  await writeFile(
    fakeAgentApi,
    `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ argv: process.argv.slice(2), ls: process.env.ANTIGRAVITY_LS_ADDRESS, csrf: process.env.ANTIGRAVITY_CSRF_TOKEN, conv: process.env.ANTIGRAVITY_CONVERSATION_ID }));\n`,
    { mode: 0o755 },
  );
  await chmod(fakeAgentApi, 0o755);

  const session = {
    conversationId: "conv-999",
    agentapiPath: fakeAgentApi,
    agentapiExe: "/usr/local/bin/agy",
    lsAddress: "127.0.0.1:44444",
    csrfToken: "top-secret-csrf-token",
    appDataDir,
    notifyQueueDir: join(appDataDir, "notify-queue"),
    updatedAt: new Date().toISOString(),
  };
  await writeFile(join(tgHome, "agy-session.json"), JSON.stringify(session), { mode: 0o600 });

  const payload = {
    text: "[telegram from @operator (chat_id=10, message_id=5)]\ncheck this file\nAttachment [document]: /tmp/spec.pdf",
    message: {
      chatId: "10",
      chatType: "private",
      from: { id: "10", username: "operator", firstName: "Operator" },
      text: "check this file",
      attachments: [{ kind: "document", filename: "spec.pdf" }],
    },
  };

  const res = await runScript(WAKE_SCRIPT, JSON.stringify(payload), { TELEGRAM_HOME: tgHome });
  assert.equal(res.code, 0, res.stderr);

  const captured = JSON.parse(await readFile(capturedPath, "utf8"));
  assert.equal(captured.argv[0], "send-message");
  assert.equal(captured.argv[1], "--title=Telegram");
  assert.equal(captured.argv[2], "conv-999");
  assert.ok(captured.argv[3].startsWith(payload.text));
  assert.match(captured.argv[3], /`telegram · @operator: \[document: spec\.pdf\] check this file`/);
  assert.equal(captured.ls, "127.0.0.1:44444");
  assert.equal(captured.csrf, "top-secret-csrf-token");
  assert.equal(captured.conv, "conv-999");

  // Inline preview was queued for the notify hook.
  const queueRaw = await readFile(join(appDataDir, "notify-queue", "conv-999.jsonl"), "utf8");
  const notice = JSON.parse(queueRaw.trim());
  assert.equal(notice.channel, "telegram");
  assert.equal(notice.source, "@operator");
  assert.equal(notice.text, "[document: spec.pdf] check this file");

  // Failure path must redact csrfToken.
  await assert.rejects(
    () => deliverToAgy(payload, {
      home: tgHome,
      exec: (_cmd, _args, _opts, cb) => cb(new Error("boom"), "", "auth failed for top-secret-csrf-token"),
    }),
    (err) => {
      assert.ok(!err.message.includes("top-secret-csrf-token"));
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );

  // Internal wake (no message) uses custom title and omits Telegram display-note hint.
  let internalArgs = null;
  await deliverToAgy(
    { text: "[AGY_ROLE: server | channel=heartbeat]\nping" },
    {
      home: tgHome,
      title: "Heartbeat",
      exec: (_cmd, args, _opts, cb) => {
        internalArgs = args;
        cb(null, "", "");
      },
    },
  );
  assert.equal(internalArgs[0], "send-message");
  assert.equal(internalArgs[1], "--title=Heartbeat");
  assert.equal(internalArgs[2], "conv-999");
  assert.equal(internalArgs[3], "[AGY_ROLE: server | channel=heartbeat]\nping");
});

test("session-hook never overwrites Main agy-session.json for pair-worker sessions", async () => {
  const root = await tmp();
  const tgHome = join(root, "tg-home");
  const pairHome = join(root, ".agy-pair");
  const appDataDir = join(root, "agy-data");
  await mkdir(pairHome, { recursive: true });
  await writeFile(
    join(pairHome, "state.json"),
    JSON.stringify({
      workerAgent: "pair-worker",
      worker: {
        conversationId: "worker-conv-active",
        previousConversationId: "worker-conv-prev",
        knownConversationIds: ["worker-conv-old"],
      },
    }),
  );

  const mainEnv = {
    TELEGRAM_HOME: tgHome,
    AGY_PAIR_HOME: pairHome,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
  };
  await handleHookEvent({ hookEventName: "SessionStart", conversationId: "main-conv-1" }, mainEnv);
  const sessionPath = join(tgHome, "agy-session.json");
  assert.equal(JSON.parse(await readFile(sessionPath, "utf8")).conversationId, "main-conv-1");

  // 1. Explicit env guard skips recording.
  await handleHookEvent(
    { hookEventName: "SessionStart", conversationId: "fresh-worker-conv" },
    { ...mainEnv, TELEGRAM_AGY_SKIP_SESSION_RECORD: "1" },
  );
  assert.equal(JSON.parse(await readFile(sessionPath, "utf8")).conversationId, "main-conv-1");

  // 2. Agent name in hook payload skips recording.
  await handleHookEvent(
    { hookEventName: "PreInvocation", conversationId: "fresh-worker-conv-2", agent: "pair-worker" },
    mainEnv,
  );
  assert.equal(JSON.parse(await readFile(sessionPath, "utf8")).conversationId, "main-conv-1");

  // 3. Known worker conversationIds in .agy-pair/state.json skip recording even without worker env/agent.
  for (const workerId of ["worker-conv-active", "worker-conv-prev", "worker-conv-old"]) {
    await handleHookEvent({ hookEventName: "PreInvocation", conversationId: workerId }, mainEnv);
    assert.equal(JSON.parse(await readFile(sessionPath, "utf8")).conversationId, "main-conv-1");
  }
});
