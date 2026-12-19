import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createPairController,
  DEFAULT_MAIN_MODEL,
  DEFAULT_WORKER_AGENT,
  DEFAULT_WORKER_AUTO_COMPACT_TOKENS,
  DEFAULT_WORKER_MODEL,
  parseWorkerReport,
} from "../controller.mjs";
import { checkScope } from "../evidence.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

async function makeTempGitRepo() {
  const dir = await mkdtemp(join(tmpdir(), "agy-pair-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  await writeFile(join(dir, "README.md"), "# demo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

test("parseWorkerReport extracts fenced pair-report JSON and falls back cleanly", () => {
  const raw = [
    "Implemented step 1.",
    "```pair-report",
    JSON.stringify({
      kind: "checkpoint",
      summary: "Added src/app.js",
      changedFiles: ["src/app.js"],
      decisions: ["Used plain ESM"],
      stepComplete: true,
    }),
    "```",
  ].join("\n");
  const parsed = parseWorkerReport(raw);
  assert.equal(parsed.parsed, true);
  assert.equal(parsed.kind, "checkpoint");
  assert.equal(parsed.summary, "Added src/app.js");
  assert.deepEqual(parsed.changedFiles, ["src/app.js"]);

  const fallback = parseWorkerReport("Plain text response without fence", { isFinalStep: true });
  assert.equal(fallback.parsed, false);
  assert.equal(fallback.kind, "final_review");
  assert.equal(fallback.summary, "Plain text response without fence");
});

test("checkScope flags out-of-scope edits and rejects traversal globs", () => {
  assert.deepEqual(checkScope(["src/a.js", "test/a.test.js"], ["src/**", "test/*.test.js"]), []);
  assert.deepEqual(checkScope(["src/a.js", "README.md"], ["src/**"]), ["README.md"]);
  assert.throws(() => checkScope(["a.js"], ["../secret.txt"]), /Parent traversal/);
});

test("full lifecycle: persistent Neon Medium worker, checkpoint fencing, revise, approve, and reset", async () => {
  const repoDir = await makeTempGitRepo();
  const homeDir = await mkdtemp(join(tmpdir(), "agy-pair-home-"));
  const calls = [];
  const notices = [];

  try {
    const controller = createPairController({
      home: homeDir,
      notifyMain: async (msg) => notices.push(msg),
      runWorker: async ({ model, agent, conversationId, cwd, prompt }) => {
        calls.push({ model, agent, conversationId, prompt });
        const turn = calls.length;
        if (turn === 1) {
          await writeFile(join(cwd, "src.txt"), "v1\n", "utf8");
          return {
            conversationId: "worker-conv-001",
            response: '```pair-report\n{"kind":"checkpoint","summary":"Created src.txt v1","changedFiles":["src.txt"],"stepComplete":true}\n```',
            usage: { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 0, total_tokens: 1200 },
          };
        }
        if (turn === 2) {
          await writeFile(join(cwd, "src.txt"), "v2\n", "utf8");
          return {
            conversationId: "worker-conv-001",
            response: '```pair-report\n{"kind":"checkpoint","summary":"Updated src.txt to v2","changedFiles":["src.txt"],"stepComplete":true}\n```',
            usage: { input_tokens: 1200, output_tokens: 150, cache_read_tokens: 900, total_tokens: 1350 },
          };
        }
        await writeFile(join(cwd, "step2.txt"), "done\n", "utf8");
        return {
          conversationId: "worker-conv-001",
          response: '```pair-report\n{"kind":"final_review","summary":"Completed step 2","changedFiles":["step2.txt"],"stepComplete":true}\n```',
          usage: { input_tokens: 1400, output_tokens: 120, cache_read_tokens: 1100, total_tokens: 1520 },
        };
      },
    });

    // Default model configuration matches Hydrogen High (Main) + Neon Medium (Worker).
    const initStatus = await controller.status();
    assert.equal(initStatus.mainModel, DEFAULT_MAIN_MODEL);
    assert.equal(initStatus.workerModel, DEFAULT_WORKER_MODEL);

    // 1. Dispatch 2-step plan synchronously (wait: true).
    const d1 = await controller.dispatch({
      requestId: "req-1",
      objective: "Build demo files",
      cwd: repoDir,
      verification: [{ name: "check-src", command: "test -f src.txt" }],
      wait: true,
      steps: [
        { id: "s1", title: "Create src.txt", instructions: "Write src.txt", scope: ["src.txt"] },
        { id: "s2", title: "Create step2.txt", instructions: "Write step2.txt", scope: ["src.txt", "step2.txt"] },
      ],
    });
    assert.equal(d1.workerModel, "gemini-4-neon-medium");
    assert.equal(d1.workerConversationId, "worker-conv-001");
    assert.equal(d1.status, "review");
    assert.equal(d1.verificationResults[0].ok, true);
    assert.deepEqual(d1.scopeViolations, []);
    assert.equal(calls[0].model, "gemini-4-neon-medium");
    assert.equal(calls[0].conversationId, "");

    // 2. Inspect report & verify wrong checkpointHash is rejected.
    const r1 = await controller.inspect({ reportId: d1.reportId, file: "src.txt" });
    assert.equal(r1.stale, false);
    assert.match(r1.fileDiff, /v1/);
    await assert.rejects(
      () =>
        controller.decide({
          taskId: d1.taskId,
          reportId: d1.reportId,
          action: "approve",
          feedback: "bad hash",
          checkpointHash: "0".repeat(64),
        }),
      /CHECKPOINT_MISMATCH/,
    );

    // 3. Revise step 1 -> must reuse the SAME persistent worker conversation!
    const rev = await controller.decide({
      taskId: d1.taskId,
      reportId: d1.reportId,
      action: "revise",
      feedback: "Update src.txt to v2",
      wait: true,
    });
    assert.equal(calls[1].conversationId, "worker-conv-001");
    assert.equal(rev.revisions, 1);

    // 4. Dirty workspace after report -> approve must fail closed with STALE_CHECKPOINT.
    await writeFile(join(repoDir, "extra.tmp"), "dirty\n", "utf8");
    await assert.rejects(
      () =>
        controller.decide({
          taskId: d1.taskId,
          reportId: rev.reportId,
          action: "approve",
          feedback: "approve stale",
          checkpointHash: rev.checkpointHash,
        }),
      /STALE_CHECKPOINT/,
    );
    await rm(join(repoDir, "extra.tmp"));

    // 5. Approve step 1 -> automatically advances to step 2 on the SAME worker conversation!
    const step2 = await controller.decide({
      taskId: d1.taskId,
      reportId: rev.reportId,
      action: "approve",
      feedback: "v2 looks good",
      checkpointHash: rev.checkpointHash,
      wait: true,
    });
    assert.equal(calls[2].conversationId, "worker-conv-001");
    assert.equal(step2.stepId, "s2");

    // 6. Approve final step -> task completes and accumulates cache-read usage.
    const done = await controller.decide({
      taskId: d1.taskId,
      reportId: step2.reportId,
      action: "approve",
      feedback: "ship it",
      checkpointHash: step2.checkpointHash,
    });
    assert.equal(done.status, "completed");
    assert.equal(done.usage.cacheReadTokens, 2000);
    assert.equal(done.usage.turns, 3);

    // 7. Reset clears worker conversationId.
    const resetRes = await controller.reset({ reason: "new repo" });
    assert.equal(resetRes.previousConversationId, "worker-conv-001");
    const afterReset = await controller.status();
    assert.equal(afterReset.worker.conversationId, null);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("compact(): no-op when no active worker conversationId exists", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "agy-pair-compact-noop-"));
  let workerCalls = 0;
  let diskCalls = 0;

  try {
    const controller = createPairController({
      home: homeDir,
      runWorker: async () => {
        workerCalls += 1;
        return { conversationId: "unexpected", response: "unexpected" };
      },
      compactDisk: async () => {
        diskCalls += 1;
      },
    });

    const before = await controller.status();
    assert.equal("previousConversationId" in before.worker, false);
    assert.equal("lastCompactAt" in before.worker, false);

    const res = await controller.compact({ focus: "tests" });
    assert.deepEqual(res, {
      compacted: false,
      workerModel: DEFAULT_WORKER_MODEL,
      reason: "No active worker conversation to compact",
    });
    assert.equal(workerCalls, 0);
    assert.equal(diskCalls, 0);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("compact(): rejects when worker is actively running or task status is running", async () => {
  const repoDir = await makeTempGitRepo();
  const homeDir = await mkdtemp(join(tmpdir(), "agy-pair-compact-guard-"));
  let releaseWorker;
  let markStarted;
  const workerStarted = new Promise((resolve) => {
    markStarted = resolve;
  });

  try {
    const controller = createPairController({
      home: homeDir,
      runWorker: () =>
        new Promise((resolve) => {
          releaseWorker = () =>
            resolve({
              conversationId: "worker-conv-busy",
              response: '```pair-report\n{"kind":"final_review","summary":"Done","stepComplete":true}\n```',
            });
          markStarted();
        }),
    });

    await controller.dispatch({
      requestId: "req-busy",
      objective: "Busy task",
      cwd: repoDir,
      wait: false,
      steps: [{ id: "s1", title: "Step 1", instructions: "Do work" }],
    });
    await workerStarted;

    // Guard 1: activePromise in flight.
    await assert.rejects(() => controller.compact(), /currently running/i);

    // Guard 2: separate controller instance sees persisted state.task.status === "running".
    const peerController = createPairController({ home: homeDir });
    await assert.rejects(() => peerController.compact(), /currently running/i);

    releaseWorker();
    // Wait briefly for background turn to settle before cleanup.
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("compact(): runs extract + seed, accumulates usage, updates status, and calls compactDisk best-effort", async () => {
  const repoDir = await makeTempGitRepo();
  const homeDir = await mkdtemp(join(tmpdir(), "agy-pair-compact-flow-"));
  const calls = [];
  const compactedDiskIds = [];

  try {
    const controller = createPairController({
      home: homeDir,
      compactDisk: async (id) => {
        compactedDiskIds.push(id);
        throw new Error("simulated disk compact failure");
      },
      runWorker: async (params) => {
        calls.push(params);
        if (calls.length === 1) {
          await writeFile(join(params.cwd, "work.txt"), "hello\n", "utf8");
          return {
            conversationId: "worker-conv-old",
            response: '```pair-report\n{"kind":"final_review","summary":"Wrote work.txt","stepComplete":true}\n```',
            usage: { input_tokens: 500, output_tokens: 100, total_tokens: 600 },
          };
        }
        if (calls.length === 2) {
          return {
            conversationId: "worker-conv-old",
            response: "## Handoff\n- Modified: work.txt\n- Tests: passing",
            usage: { input_tokens: 400, output_tokens: 80, total_tokens: 480 },
          };
        }
        return {
          conversationId: "worker-conv-new",
          response: "Ready to continue.",
          usage: { input_tokens: 200, output_tokens: 20, total_tokens: 220 },
        };
      },
    });

    await controller.dispatch({
      requestId: "req-compact",
      objective: "Create work.txt",
      cwd: repoDir,
      wait: true,
      steps: [{ id: "s1", title: "Write work.txt", instructions: "Write work.txt", scope: ["work.txt"] }],
    });

    const result = await controller.compact({ focus: "preserve work.txt invariants" });
    assert.equal(result.compacted, true);
    assert.equal(result.workerModel, DEFAULT_WORKER_MODEL);
    assert.equal(result.previousConversationId, "worker-conv-old");
    assert.equal(result.conversationId, "worker-conv-new");
    assert.match(result.lastCompactAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(result.summary, "## Handoff\n- Modified: work.txt\n- Tests: passing");

    // Extract turn assertions.
    assert.equal(calls[1].conversationId, "worker-conv-old");
    assert.equal(calls[1].model, DEFAULT_WORKER_MODEL);
    assert.equal(calls[1].agent, DEFAULT_WORKER_AGENT);
    assert.equal(calls[1].cwd, repoDir);
    assert.match(calls[1].prompt, /preserve work\.txt invariants/);

    // Seed turn assertions.
    assert.equal(calls[2].conversationId, "");
    assert.equal(calls[2].model, DEFAULT_WORKER_MODEL);
    assert.equal(calls[2].agent, DEFAULT_WORKER_AGENT);
    assert.equal(calls[2].cwd, repoDir);
    assert.match(calls[2].prompt, /worker-conv-old/);
    assert.match(calls[2].prompt, /Modified: work\.txt/);

    // Best-effort disk compaction was invoked with oldId (and its error did not fail compact()).
    assert.deepEqual(compactedDiskIds, ["worker-conv-old"]);

    // Status exposes updated conversationId, previousConversationId, lastCompactAt, and accumulated usage.
    const st = await controller.status();
    assert.equal(st.worker.conversationId, "worker-conv-new");
    assert.equal(st.worker.previousConversationId, "worker-conv-old");
    assert.equal(st.worker.lastCompactAt, result.lastCompactAt);
    assert.equal(st.worker.usage.inputTokens, 1100);
    assert.equal(st.worker.usage.outputTokens, 200);
    assert.equal(st.worker.usage.totalTokens, 1300);
    assert.equal(st.worker.usage.turns, 3);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("compact(): throws on empty extract summary or missing seeded conversationId", async () => {
  const repoDir = await makeTempGitRepo();
  const homeDir = await mkdtemp(join(tmpdir(), "agy-pair-compact-err-"));
  let mode = "init";

  try {
    const controller = createPairController({
      home: homeDir,
      runWorker: async () => {
        if (mode === "init") {
          return {
            conversationId: "worker-conv-err",
            response: '```pair-report\n{"kind":"final_review","summary":"Init","stepComplete":true}\n```',
          };
        }
        if (mode === "empty-extract") {
          return { conversationId: "worker-conv-err", response: "   " };
        }
        if (mode === "missing-seed-id") {
          mode = "seed-no-id";
          return { conversationId: "worker-conv-err", response: "Valid summary" };
        }
        return { conversationId: "", response: "Seeded without id" };
      },
    });

    await controller.dispatch({
      requestId: "req-err",
      objective: "Init worker",
      cwd: repoDir,
      wait: true,
      steps: [{ id: "s1", title: "Init", instructions: "Init" }],
    });

    mode = "empty-extract";
    await assert.rejects(() => controller.compact(), /empty summary/i);

    mode = "missing-seed-id";
    await assert.rejects(() => controller.compact(), /did not return a new conversationId/i);

    // Original conversationId remains intact after failed compactions.
    const st = await controller.status();
    assert.equal(st.worker.conversationId, "worker-conv-err");
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("mcp-server exposes pair_compact tool with optional focus schema", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "agy-pair-mcp-"));
  const serverPath = join(__dirname, "..", "mcp-server.mjs");

  try {
    const child = spawn(process.execPath, [serverPath], {
      env: { ...process.env, AGY_PAIR_HOME: homeDir },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses = [];
    let buffer = "";
    const waitForId = (targetId) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for MCP id=${targetId}`)), 5000);
        timer.unref();
        const check = () => {
          const found = responses.find((r) => r.id === targetId);
          if (found) {
            clearTimeout(timer);
            resolve(found);
            return;
          }
          setTimeout(check, 5).unref();
        };
        check();
      });

    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        responses.push(JSON.parse(line));
      }
    });
    child.on("error", (err) => {
      throw err;
    });

    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "pair_compact", arguments: { focus: "check noop" } },
      }) + "\n",
    );
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "pair_model", arguments: { model: "gemini-helium-high", reason: "mcp test" } },
      }) + "\n",
    );
    const listResp = await waitForId(1);
    const callResp = await waitForId(2);
    const setCallResp = await waitForId(3);

    // Query pair_model only after the write completes.
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "pair_model", arguments: {} },
      }) + "\n",
    );
    const inspectCallResp = await waitForId(4);
    child.kill("SIGTERM");

    const compactTool = listResp.result.tools.find((t) => t.name === "pair_compact");
    assert.ok(compactTool, "pair_compact should be in tools/list");
    assert.equal(compactTool.inputSchema.properties.focus.type, "string");
    assert.equal(compactTool.inputSchema.additionalProperties, false);

    const modelTool = listResp.result.tools.find((t) => t.name === "pair_model");
    assert.ok(modelTool, "pair_model should be in tools/list");
    assert.equal(modelTool.inputSchema.properties.model.type, "string");
    assert.equal(modelTool.inputSchema.additionalProperties, false);

    const payload = JSON.parse(callResp.result.content[0].text);
    assert.equal(payload.compacted, false);
    assert.match(payload.reason, /No active worker conversation/);

    const setResp = JSON.parse(setCallResp.result.content[0].text);
    assert.equal(setResp.workerModel, "gemini-helium-high");
    assert.equal(setResp.isDefault, false);

    const inspectModelResp = JSON.parse(inspectCallResp.result.content[0].text);
    assert.equal(inspectModelResp.workerModel, "gemini-helium-high");
    assert.equal(inspectModelResp.workerModelIsOverride, true);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("background dispatch emits durable report and error events in home/events/", async () => {
  const repoDir = await makeTempGitRepo();
  const homeDir = await mkdtemp(join(tmpdir(), "agy-pair-events-"));
  let failNext = false;

  try {
    const controller = createPairController({
      home: homeDir,
      runWorker: async ({ cwd }) => {
        if (failNext) throw new Error("boom on step 2");
        await writeFile(join(cwd, "bg.txt"), "ok\n", "utf8");
        return {
          conversationId: "worker-bg-1",
          response: '```pair-report\n{"kind":"checkpoint","summary":"Background step 1 ready","stepComplete":true}\n```',
        };
      },
    });

    const d = await controller.dispatch({
      requestId: "req-bg-evt",
      objective: "Background event test",
      cwd: repoDir,
      wait: false,
      steps: [
        { id: "s1", title: "Step 1", instructions: "Write bg.txt" },
        { id: "s2", title: "Step 2", instructions: "Fail cleanly" },
      ],
    });
    assert.equal(d.async, true);

    const eventsDir = join(homeDir, "events");
    let files = [];
    for (let i = 0; i < 40; i++) {
      files = await readdir(eventsDir).catch(() => []);
      if (files.some((f) => f.endsWith(".json"))) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(files.length, 1);
    const reportEvt = JSON.parse(await readFile(join(eventsDir, files[0]), "utf8"));
    assert.equal(reportEvt.type, "report");
    assert.equal(reportEvt.taskId, d.taskId);
    assert.equal(reportEvt.stepId, "s1");
    assert.equal(reportEvt.status, "review");
    assert.ok(reportEvt.reportId);
    assert.match(reportEvt.checkpointHash, /^[a-f0-9]{64}$/);
    await rm(join(eventsDir, files[0]));

    // Trigger step 2 error in background
    failNext = true;
    await controller.decide({
      taskId: d.taskId,
      reportId: reportEvt.reportId,
      action: "approve",
      feedback: "proceed to fail test",
      checkpointHash: reportEvt.checkpointHash,
      wait: false,
    });

    for (let i = 0; i < 40; i++) {
      files = await readdir(eventsDir).catch(() => []);
      if (files.some((f) => f.endsWith(".json"))) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(files.length, 1);
    const errEvt = JSON.parse(await readFile(join(eventsDir, files[0]), "utf8"));
    assert.equal(errEvt.type, "error");
    assert.equal(errEvt.stepId, "s2");
    assert.match(errEvt.error, /boom on step 2/);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("first-turn worker spawn and compact restore agy-session.json if hijacked and record knownConversationIds", async () => {
  const repoDir = await makeTempGitRepo();
  const root = await mkdtemp(join(tmpdir(), "agy-pair-tg-guard-"));
  const homeDir = join(root, ".agy-pair");
  const tgHome = join(root, ".telegram-mcp");
  await mkdir(tgHome, { recursive: true });
  const sessionPath = join(tgHome, "agy-session.json");
  await writeFile(sessionPath, JSON.stringify({ conversationId: "main-aura-conv" }), "utf8");

  let nextWorkerConv = "worker-fresh-1";
  try {
    const controller = createPairController({
      home: homeDir,
      env: { ...process.env, TELEGRAM_HOME: tgHome },
      runWorker: async ({ cwd, conversationId, prompt }) => {
        if (!conversationId) {
          // Simulate cli-server running session-hook without client env on brand-new worker conversation.
          await writeFile(sessionPath, JSON.stringify({ conversationId: nextWorkerConv }), "utf8");
        }
        if (prompt.includes("Produce a concise, self-contained handoff summary")) {
          return { conversationId, response: "Summary of worker progress." };
        }
        if (prompt.includes("[AGY PAIR WORKER COMPACTION")) {
          return { conversationId: nextWorkerConv, response: "READY" };
        }
        await writeFile(join(cwd, "guard.txt"), "ok\n", "utf8");
        return {
          conversationId: conversationId || nextWorkerConv,
          response: '```pair-report\n{"kind":"checkpoint","summary":"Done","stepComplete":true}\n```',
        };
      },
    });

    const dispatched = await controller.dispatch({
      requestId: "req-guard-1",
      objective: "Guard test",
      cwd: repoDir,
      wait: true,
      steps: [{ id: "s1", title: "Step 1", instructions: "Create guard.txt" }],
    });
    assert.equal(dispatched.workerConversationId, "worker-fresh-1");
    assert.equal(JSON.parse(await readFile(sessionPath, "utf8")).conversationId, "main-aura-conv");

    await controller.decide({
      taskId: dispatched.taskId,
      reportId: dispatched.reportId,
      action: "approve",
      feedback: "good",
      checkpointHash: dispatched.checkpointHash,
      wait: true,
    });

    nextWorkerConv = "worker-fresh-2";
    const compacted = await controller.compact({ focus: "guard" });
    assert.equal(compacted.conversationId, "worker-fresh-2");
    assert.equal(JSON.parse(await readFile(sessionPath, "utf8")).conversationId, "main-aura-conv");

    const state = JSON.parse(await readFile(join(homeDir, "state.json"), "utf8"));
    assert.deepEqual(state.worker.knownConversationIds, ["worker-fresh-1", "worker-fresh-2"]);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("defaultRunWorker passes TELEGRAM_AGY_SKIP_SESSION_RECORD=1 and AGY_PAIR_WORKER=1 to agy child", async () => {
  const repoDir = await makeTempGitRepo();
  const root = await mkdtemp(join(tmpdir(), "agy-pair-env-"));
  const homeDir = join(root, ".agy-pair");
  const tgHome = join(root, ".telegram-mcp");
  const capturedPath = join(root, "worker-env.json");
  const fakeAgy = join(root, "fake-agy.mjs");

  await writeFile(
    fakeAgy,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({
  skip: process.env.TELEGRAM_AGY_SKIP_SESSION_RECORD,
  pairWorker: process.env.AGY_PAIR_WORKER,
}));
console.log(JSON.stringify({
  conversation_id: "worker-env-conv",
  response: '\`\`\`pair-report\\n{"kind":"checkpoint","summary":"Env ok","stepComplete":true}\\n\`\`\`',
}));
`,
    "utf8",
  );
  await chmod(fakeAgy, 0o755);

  try {
    const controller = createPairController({
      home: homeDir,
      agyBin: fakeAgy,
      env: { ...process.env, TELEGRAM_HOME: tgHome },
    });
    const res = await controller.dispatch({
      requestId: "req-env-1",
      objective: "Verify child env",
      cwd: repoDir,
      wait: true,
      steps: [{ id: "s1", title: "Step 1", instructions: "No-op" }],
    });
    assert.equal(res.workerConversationId, "worker-env-conv");
    const captured = JSON.parse(await readFile(capturedPath, "utf8"));
    assert.equal(captured.skip, "1");
    assert.equal(captured.pairWorker, "1");
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("auto-compact runs before new dispatch once worker sessionUsage hits threshold (default 200K) and degrades safely on error", async () => {
  assert.equal(DEFAULT_WORKER_AUTO_COMPACT_TOKENS, 200_000);

  const repoDir = await makeTempGitRepo();
  const homeDir = await mkdtemp(join(tmpdir(), "agy-pair-autocompact-"));
  const calls = [];
  const diskCompacts = [];
  let failCompact = false;

  try {
    const controller = createPairController({
      home: homeDir,
      autoCompactTokens: 200_000,
      compactDisk: async (id) => {
        diskCompacts.push(id);
      },
      runWorker: async ({ conversationId, prompt }) => {
        calls.push({ conversationId, prompt });
        if (prompt.includes("[AGY PAIR WORKER COMPACTION — EXTRACT]")) {
          if (failCompact) throw new Error("transient compact failure");
          return {
            conversationId,
            response: "Summary: step 1 done.",
            usage: { input_tokens: 5_000, output_tokens: 500, total_tokens: 5_500 },
          };
        }
        if (prompt.includes("[AGY PAIR WORKER COMPACTION — SEED]")) {
          return {
            conversationId: "worker-conv-compacted-1",
            response: "READY",
            usage: { input_tokens: 1_200, output_tokens: 50, total_tokens: 1_250 },
          };
        }
        if (calls.length === 1) {
          return {
            conversationId: "worker-conv-heavy-1",
            response: '```pair-report\n{"kind":"final_review","summary":"Heavy task done","stepComplete":true}\n```',
            usage: { input_tokens: 195_000, output_tokens: 10_000, total_tokens: 205_000 },
          };
        }
        return {
          conversationId: conversationId || "worker-conv-next",
          response: '```pair-report\n{"kind":"final_review","summary":"Second task done","stepComplete":true}\n```',
          usage: { input_tokens: 15_000, output_tokens: 1_000, total_tokens: 16_000 },
        };
      },
    });

    const st0 = await controller.status();
    assert.equal(st0.worker.autoCompactTokens, 200_000);

    // Task 1 exceeds 200K sessionUsage (205K) and completes cleanly.
    const d1 = await controller.dispatch({
      requestId: "ac-req-1",
      objective: "Heavy first task",
      cwd: repoDir,
      wait: true,
      steps: [{ id: "s1", title: "Step 1", instructions: "Do work" }],
    });
    await controller.decide({
      taskId: d1.taskId,
      reportId: d1.reportId,
      action: "approve",
      feedback: "LGTM",
      checkpointHash: d1.checkpointHash,
    });

    const st1 = await controller.status();
    assert.equal(st1.worker.conversationId, "worker-conv-heavy-1");
    assert.equal(st1.worker.sessionUsage.totalTokens, 205_000);

    // Task 2 dispatch triggers automatic compaction before starting on the compacted conversation.
    const d2 = await controller.dispatch({
      requestId: "ac-req-2",
      objective: "Second task after auto-compact",
      cwd: repoDir,
      wait: true,
      steps: [{ id: "s1", title: "Step 1", instructions: "Do next work" }],
    });
    assert.equal(d2.workerConversationId, "worker-conv-compacted-1");
    assert.deepEqual(diskCompacts, ["worker-conv-heavy-1"]);
    assert.equal(calls[1].conversationId, "worker-conv-heavy-1");
    assert.equal(calls[2].conversationId, "");
    assert.equal(calls[3].conversationId, "worker-conv-compacted-1");

    await controller.decide({
      taskId: d2.taskId,
      reportId: d2.reportId,
      action: "approve",
      feedback: "LGTM",
      checkpointHash: d2.checkpointHash,
    });

    const st2 = await controller.status();
    // sessionUsage reset at compact (1,250) + task 2 (16,000) = 17,250 < 200,000; lifetime usage keeps all turns.
    assert.equal(st2.worker.sessionUsage.totalTokens, 17_250);
    assert.ok(st2.worker.usage.totalTokens >= 205_000 + 5_500 + 1_250 + 16_000);

    // Transient compact failure must not break dispatch.
    const controller2 = createPairController({
      home: await mkdtemp(join(tmpdir(), "agy-pair-ac-err-")),
      autoCompactTokens: 100,
      runWorker: async ({ conversationId, prompt }) => {
        if (prompt.includes("[AGY PAIR WORKER COMPACTION — EXTRACT]")) throw new Error("compact down");
        return {
          conversationId: conversationId || "conv-fallback-1",
          response: '```pair-report\n{"kind":"final_review","summary":"Ok","stepComplete":true}\n```',
          usage: { input_tokens: 200, output_tokens: 20, total_tokens: 220 },
        };
      },
    });
    const t1 = await controller2.dispatch({
      requestId: "err-1",
      objective: "First",
      cwd: repoDir,
      wait: true,
      steps: [{ id: "s1", title: "S1", instructions: "Go" }],
    });
    await controller2.decide({
      taskId: t1.taskId,
      reportId: t1.reportId,
      action: "approve",
      feedback: "ok",
      checkpointHash: t1.checkpointHash,
    });
    const t2 = await controller2.dispatch({
      requestId: "err-2",
      objective: "Second still runs",
      cwd: repoDir,
      wait: true,
      steps: [{ id: "s1", title: "S1", instructions: "Go" }],
    });
    assert.equal(t2.workerConversationId, "conv-fallback-1");
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("setWorkerModel persists override across restarts and followMainSession tracks live session model", async () => {
  const repoDir = await makeTempGitRepo();
  const homeDir = await mkdtemp(join(tmpdir(), "agy-pair-model-"));
  const tgDir = await mkdtemp(join(tmpdir(), "agy-pair-tg-"));
  const calls = [];

  try {
    await writeFile(
      join(tgDir, "agy-session.json"),
      JSON.stringify({ conversationId: "main-1", model: "gemini-helium-high" }),
      "utf8",
    );
    const env = { HOME: tgDir, TELEGRAM_HOME: tgDir, AGY_PAIR_MAIN_MODEL: "gemini-4-hydrogen-high" };

    const makeCtrl = () =>
      createPairController({
        home: homeDir,
        env,
        followMainSession: true,
        runWorker: async ({ model, conversationId, prompt }) => {
          calls.push({ model, prompt });
          return {
            conversationId: conversationId || "worker-m-1",
            response: '```pair-report\n{"kind":"final_review","summary":"Ok","stepComplete":true}\n```',
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          };
        },
      });

    const c1 = makeCtrl();
    const s0 = await c1.status();
    assert.equal(s0.mainModel, "gemini-helium-high");
    assert.equal(s0.workerModel, DEFAULT_WORKER_MODEL);
    assert.equal(s0.workerModelIsOverride, false);

    // Reject invalid model IDs.
    await assert.rejects(() => c1.setWorkerModel("bad model"), /Invalid worker model ID/);
    await assert.rejects(() => c1.setWorkerModel("--flag"), /Invalid worker model ID/);

    const updated = await c1.setWorkerModel("gemini-helium-high", { reason: "test switch" });
    assert.equal(updated.changed, true);
    assert.equal(updated.previousWorkerModel, DEFAULT_WORKER_MODEL);
    assert.equal(updated.workerModel, "gemini-helium-high");
    assert.equal(updated.isDefault, false);

    // Fresh controller instance picks up persisted override and live mainModel.
    await writeFile(
      join(tgDir, "agy-session.json"),
      JSON.stringify({ conversationId: "main-1", model: "gemini-4-carbon-high" }),
      "utf8",
    );
    const c2 = makeCtrl();
    const s1 = await c2.status();
    assert.equal(s1.mainModel, "gemini-4-carbon-high");
    assert.equal(s1.workerModel, "gemini-helium-high");
    assert.equal(s1.workerModelIsOverride, true);

    const d = await c2.dispatch({
      requestId: "model-test-1",
      objective: "Verify overridden worker model",
      cwd: repoDir,
      wait: true,
      steps: [{ id: "s1", title: "Run", instructions: "Reply ok" }],
    });
    assert.equal(d.workerModel, "gemini-helium-high");
    assert.equal(calls[0].model, "gemini-helium-high");
    assert.match(calls[0].prompt, /\[AGY_ROLE: worker \| model=gemini-helium-high\]/);

    const rep = await c2.inspect({ reportId: d.reportId });
    assert.equal(rep.workerModel, "gemini-helium-high");

    // Reset back to default.
    const cleared = await c2.setWorkerModel("default");
    assert.equal(cleared.isDefault, true);
    assert.equal(cleared.workerModel, DEFAULT_WORKER_MODEL);
    const s2 = await makeCtrl().status();
    assert.equal(s2.workerModel, DEFAULT_WORKER_MODEL);
    assert.equal(s2.workerModelIsOverride, false);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
    await rm(tgDir, { recursive: true, force: true });
  }
});
