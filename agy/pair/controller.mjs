// AGY Pair Mode controller (modeled on rfcclub/pi-fabric-pair).
// Main (Hydrogen High) plans and reviews; a persistent Worker (Neon Medium)
// implements bounded steps while keeping its conversation alive across steps,
// revisions, answers, and tasks. Zero external dependencies; Node 20+.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureCheckpoint,
  checkScope,
  readChangedFileDiff,
  runVerification,
  validateScopeGlobs,
} from "./evidence.mjs";

export const DEFAULT_MAIN_MODEL = "gemini-4-hydrogen-high";
export const DEFAULT_WORKER_MODEL = "gemini-4-neon-medium";
export const DEFAULT_WORKER_AGENT = "pair-worker";
export const DEFAULT_MAX_REVISIONS = 20;
export const DEFAULT_MAX_REVISIONS_PER_STEP = 3;
export const DEFAULT_WORKER_TIMEOUT_SEC = 600;
export const DEFAULT_WORKER_AUTO_COMPACT_TOKENS = 200_000;

export function resolveWorkerAutoCompactTokens(env = process.env, override) {
  if (override !== undefined) return Math.max(0, Number(override) || 0);
  if (env.AGY_PAIR_AUTO_COMPACT_TOKENS !== undefined) {
    return Math.max(0, Number(env.AGY_PAIR_AUTO_COMPACT_TOKENS) || 0);
  }
  return DEFAULT_WORKER_AUTO_COMPACT_TOKENS;
}

export function sessionTokenCount(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const total = Number(usage.totalTokens ?? usage.total_tokens ?? 0);
  const io = Number(usage.inputTokens ?? usage.input_tokens ?? 0) + Number(usage.outputTokens ?? usage.output_tokens ?? 0);
  return Math.max(Number.isFinite(total) ? total : 0, Number.isFinite(io) ? io : 0);
}

const HASH_RE = /^[a-f0-9]{64}$/;
const VALID_MODES = new Set(["every-step", "milestones", "final-only"]);
const VALID_DECISIONS = new Set(["approve", "revise", "answer", "cancel"]);

export function pairHome(env = process.env) {
  return env.AGY_PAIR_HOME || join(env.HOME || homedir(), ".agy-pair");
}

function resolveAgyBin(env = process.env) {
  if (env.AGY_BIN && existsSync(env.AGY_BIN)) return env.AGY_BIN;
  const localBin = join(env.HOME || homedir(), ".local", "bin", "agy");
  if (existsSync(localBin)) return localBin;
  return "agy";
}

function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function writeJsonAtomic(filePath, data, mode = 0o600) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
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

function emptyUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    turns: 0,
  };
}

function addUsage(acc, raw) {
  const base = acc ? { ...emptyUsage(), ...acc } : emptyUsage();
  if (!raw || typeof raw !== "object") return base;
  base.inputTokens += Number(raw.input_tokens ?? raw.inputTokens ?? 0);
  base.outputTokens += Number(raw.output_tokens ?? raw.outputTokens ?? 0);
  base.thinkingTokens += Number(raw.thinking_tokens ?? raw.thinkingTokens ?? 0);
  base.cacheReadTokens += Number(raw.cache_read_tokens ?? raw.cacheReadTokens ?? 0);
  base.totalTokens += Number(raw.total_tokens ?? raw.totalTokens ?? 0);
  base.turns += Number(raw.turns ?? 1);
  return base;
}

/**
 * Extract the last JSON report object from worker output (prefers ```pair-report or ```json fences).
 */
export function parseWorkerReport(rawText, { isFinalStep = false } = {}) {
  const text = String(rawText || "").trim();
  const candidates = [];

  const fenceRe = /```(?:pair-report|json)?\s*\n([\s\S]*?)```/gi;
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    candidates.push(match[1].trim());
  }
  if (text.startsWith("{") && text.endsWith("}")) {
    candidates.push(text);
  }

  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(candidates[i]);
      if (parsed && typeof parsed === "object" && typeof parsed.summary === "string") {
        const kind = ["question", "checkpoint", "blocked", "final_review"].includes(parsed.kind)
          ? parsed.kind
          : isFinalStep
            ? "final_review"
            : "checkpoint";
        return {
          parsed: true,
          kind,
          summary: parsed.summary.slice(0, 8000),
          question: typeof parsed.question === "string" ? parsed.question.slice(0, 4000) : null,
          decisions: Array.isArray(parsed.decisions) ? parsed.decisions.map(String).slice(0, 24) : [],
          changedFiles: Array.isArray(parsed.changedFiles) ? parsed.changedFiles.map(String).slice(0, 200) : [],
          checks: Array.isArray(parsed.checks) ? parsed.checks.slice(0, 32) : [],
          acceptance: Array.isArray(parsed.acceptance) ? parsed.acceptance.slice(0, 32) : [],
          stepComplete: typeof parsed.stepComplete === "boolean" ? parsed.stepComplete : kind === "final_review" || kind === "checkpoint",
        };
      }
    } catch {
      // Try earlier candidate.
    }
  }

  return {
    parsed: false,
    kind: isFinalStep ? "final_review" : "checkpoint",
    summary: text.slice(0, 8000) || "(worker produced empty output)",
    question: null,
    decisions: [],
    changedFiles: [],
    checks: [],
    acceptance: [],
    stepComplete: true,
  };
}

function buildStepPrompt({ task, step, stepIndex, isResume, workerModel = DEFAULT_WORKER_MODEL, extraHeader = "", feedback = "" }) {
  const lines = [`[AGY_ROLE: worker | model=${workerModel}]`];
  if (!isResume) {
    lines.push("[AGY PAIR WORKER ASSIGNMENT]");
    lines.push(`Task ID: ${task.id}`);
    lines.push(`Objective: ${task.objective}`);
    lines.push(`Workspace: ${task.cwd}`);
    lines.push(`Review mode: ${task.mode}`);
    if (task.context) lines.push(`Context:\n${task.context}`);
    if (task.constraints?.length) {
      lines.push("Mandatory constraints:");
      for (const c of task.constraints) lines.push(`- ${c}`);
    }
    lines.push("Plan overview:");
    for (let i = 0; i < task.steps.length; i++) {
      const s = task.steps[i];
      const mark = i < stepIndex ? "done" : i === stepIndex ? "CURRENT" : "pending";
      lines.push(`${i + 1}. [${mark}] (${s.id}) ${s.title}`);
    }
  } else {
    lines.push(`[AGY PAIR ${extraHeader || "CONTINUE"}]`);
    lines.push(`Task ID: ${task.id}`);
  }

  if (feedback) {
    lines.push(`\nMain feedback:\n${feedback}`);
  }

  const isFinal = stepIndex >= task.steps.length - 1;
  lines.push(`\nCurrent step (${stepIndex + 1}/${task.steps.length}): ${step.id} — ${step.title}`);
  lines.push(`Instructions:\n${step.instructions}`);
  if (step.scope?.length) {
    lines.push(`Allowed file scope (do NOT edit outside these globs): ${step.scope.join(", ")}`);
  }
  if (step.acceptance?.length) {
    lines.push("Acceptance criteria:");
    for (const a of step.acceptance) lines.push(`- ${a}`);
  }

  lines.push(
    [
      "\nRules:",
      "- Implement ONLY the current step. Never run git push.",
      "- If blocked on a material decision, stop and report kind=\"question\" or kind=\"blocked\" without guessing.",
      `- End your response with a \`\`\`pair-report JSON block: {"kind":"${isFinal ? "final_review" : "checkpoint"}|question|blocked","summary":"...","decisions":[...],"changedFiles":[...],"checks":[{"name":"...","result":"pass|fail|not_run","detail":"..."}],"acceptance":[{"criterion":"...","met":true,"evidence":"..."}],"stepComplete":true}`,
    ].join("\n"),
  );
  return lines.join("\n");
}

function buildCompactExtractPrompt(focus = "") {
  const trimmedFocus = String(focus || "").trim();
  const lines = [
    "[AGY PAIR WORKER COMPACTION — EXTRACT]",
    "Summarize the current worker session so a fresh Neon Medium worker conversation can continue without losing context.",
    "Do not edit files or run unnecessary tools. Return only a concise, structured handoff covering:",
    "1. Modified files and key code changes",
    "2. Technical decisions made and rationale",
    "3. Active constraints, conventions, and scope boundaries",
    "4. Test and verification state (what passed, failed, or was not run)",
    "5. Open items, remaining steps, or blockers",
  ];
  if (trimmedFocus) {
    lines.push("", `Priority focus: ${trimmedFocus}`);
  }
  return lines.join("\n");
}

function buildCompactSeedPrompt(summary, oldId) {
  return [
    "[AGY PAIR WORKER COMPACTION — SEED]",
    `You are resuming as the persistent AGY Pair Worker in a fresh compacted session (previous conversation: ${oldId}).`,
    "Internalize the handoff summary below and reply briefly confirming you are ready for the next instruction. Do not edit any files.",
    "",
    summary,
  ].join("\n");
}

function workerChildEnv(env = process.env) {
  return {
    ...env,
    AGY_ENABLE_SHARED_SERVER: env.AGY_PAIR_SHARED_SERVER ?? "1",
    TELEGRAM_AGY_SKIP_SESSION_RECORD: "1",
    AGY_PAIR_WORKER: "1",
  };
}

function recordKnownWorkerId(worker, conversationId) {
  if (!worker || !conversationId) return;
  const id = String(conversationId).trim();
  if (!id) return;
  const existing = Array.isArray(worker.knownConversationIds) ? worker.knownConversationIds : [];
  const merged = [...existing.filter((x) => x && x !== id), id];
  worker.knownConversationIds = merged.slice(-20);
}

function telegramSessionPath(env = process.env) {
  const tgHome = env.TELEGRAM_HOME || join(env.HOME || homedir(), ".telegram-mcp");
  return join(tgHome, "agy-session.json");
}

async function snapshotMainSession(env = process.env) {
  return readJsonSafe(telegramSessionPath(env));
}

async function restoreMainSessionIfHijacked(env, prevSession, workerConversationId) {
  if (!workerConversationId) return false;
  const sessionPath = telegramSessionPath(env);
  const current = await readJsonSafe(sessionPath);
  if (!current || current.conversationId !== workerConversationId) return false;
  const restoredId =
    prevSession?.conversationId && prevSession.conversationId !== workerConversationId
      ? prevSession.conversationId
      : "";
  await writeJsonAtomic(
    sessionPath,
    {
      ...current,
      conversationId: restoredId,
      updatedAt: new Date().toISOString(),
    },
    0o600,
  ).catch(() => {});
  return true;
}

function defaultCompactDisk({ agyBin, conversationId, env }) {
  if (!conversationId) return Promise.resolve("");
  return new Promise((resolve) => {
    const child = spawn(agyBin, ["conversations", "compact", "--yes", conversationId], {
      env: workerChildEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }, 30_000);
    timer.unref?.();
    child.stdout.on("data", (chunk) => {
      if (out.length < 16384) out += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (out.length < 16384) out += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve(err?.message || "");
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(out.trim());
    });
  });
}

function defaultRunWorker({
  agyBin,
  model,
  agent,
  conversationId,
  cwd,
  prompt,
  timeoutSec,
  env,
  onSpawn,
}) {
  return new Promise((resolve, reject) => {
    const args = ["--model", model, "--dangerously-skip-permissions", "--output-format", "json"];
    if (agent) args.push("--agent", agent);
    if (conversationId) args.push(`--conversation=${conversationId}`);
    if (timeoutSec > 0) args.push(`--print-timeout=${timeoutSec}s`);
    args.push("-p", prompt);

    const child = spawn(agyBin, args, {
      cwd: cwd || undefined,
      env: workerChildEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (typeof onSpawn === "function") onSpawn(child);

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 16384) stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal) {
        return reject(new Error(`worker terminated by signal ${signal}`));
      }
      const trimmed = stdout.trim();
      let parsed = null;
      if (trimmed) {
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
          for (let i = lines.length - 1; i >= 0; i--) {
            try {
              parsed = JSON.parse(lines[i]);
              break;
            } catch {
              // continue
            }
          }
        }
      }
      if (code !== 0) {
        const msg = parsed?.error || stderr.trim() || trimmed || `agy worker exited with code ${code}`;
        return reject(new Error(msg));
      }
      resolve({
        conversationId: parsed?.conversation_id || conversationId || "",
        response: parsed?.response ?? trimmed,
        durationSeconds: parsed?.duration_seconds ?? null,
        numTurns: parsed?.num_turns ?? 1,
        usage: parsed?.usage ?? null,
      });
    });
  });
}

async function notifyMainQueue(env, noticeText) {
  try {
    const tgHome = env.TELEGRAM_HOME || join(env.HOME || homedir(), ".telegram-mcp");
    const session = await readJsonSafe(join(tgHome, "agy-session.json"));
    if (!session?.notifyQueueDir || !session?.conversationId) return;
    await mkdir(session.notifyQueueDir, { recursive: true, mode: 0o700 });
    const filename = `${Date.now()}-${randomBytes(3).toString("hex")}.json`;
    const entry = {
      ts: Date.now(),
      channel: "agy-pair",
      source: "pair-worker",
      text: String(noticeText).slice(0, 240),
    };
    await writeFile(join(session.notifyQueueDir, filename), JSON.stringify(entry) + "\n", { mode: 0o600 });
  } catch {
    // Best-effort inline notice only.
  }
}

function validateSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error("steps must be a non-empty array");
  }
  const seen = new Set();
  return steps.map((s, idx) => {
    if (!s || typeof s !== "object") throw new Error(`steps[${idx}] must be an object`);
    const id = String(s.id || `step-${idx + 1}`).trim();
    if (!id || seen.has(id)) throw new Error(`duplicate or empty step id: ${id}`);
    seen.add(id);
    const title = String(s.title || "").trim();
    const instructions = String(s.instructions || "").trim();
    if (!title) throw new Error(`steps[${idx}].title is required`);
    if (!instructions) throw new Error(`steps[${idx}].instructions is required`);
    const scope = s.scope ? validateScopeGlobs(s.scope) : [];
    const acceptance = Array.isArray(s.acceptance) ? s.acceptance.map(String).filter(Boolean) : [];
    return { id, title, instructions, scope, acceptance };
  });
}

export function createPairController({
  home = pairHome(),
  env = process.env,
  agyBin = resolveAgyBin(env),
  mainModel,
  followMainSession = false,
  workerModel = env.AGY_PAIR_WORKER_MODEL || DEFAULT_WORKER_MODEL,
  workerAgent = env.AGY_PAIR_WORKER_AGENT ?? DEFAULT_WORKER_AGENT,
  timeoutSec = Number(env.AGY_PAIR_TIMEOUT_SEC || DEFAULT_WORKER_TIMEOUT_SEC),
  autoCompactTokens,
  runWorker = defaultRunWorker,
  detachBackground = runWorker === defaultRunWorker,
  compactDisk = (conversationId) => defaultCompactDisk({ agyBin, conversationId, env }),
  notifyMain = (text) => notifyMainQueue(env, text),
} = {}) {
  const explicitMainModel = typeof mainModel === "string" && mainModel.trim() ? mainModel.trim() : "";
  const fallbackMainModel = env.AGY_PAIR_MAIN_MODEL || DEFAULT_MAIN_MODEL;
  const defaultWorkerModel = String(workerModel || DEFAULT_WORKER_MODEL).trim() || DEFAULT_WORKER_MODEL;
  const resolvedAutoCompactTokens = resolveWorkerAutoCompactTokens(env, autoCompactTokens);
  const statePath = join(home, "state.json");
  const reportsDir = join(home, "reports");
  const eventsDir = join(home, "events");
  const jobsDir = join(home, "jobs");
  const runBgPath = join(dirname(fileURLToPath(import.meta.url)), "run-bg.mjs");

  let activeChild = null;
  let activePromise = null;
  let activeRunMeta = null;
  let compactInFlight = false;

  async function emitPairEvent(payload) {
    try {
      await mkdir(eventsDir, { recursive: true, mode: 0o700 });
      const eventId = makeId("evt");
      const event = {
        eventId,
        ts: Date.now(),
        createdAt: new Date().toISOString(),
        ...payload,
      };
      await writeJsonAtomic(join(eventsDir, `${event.ts}-${eventId}.json`), event, 0o600);
      return event;
    } catch {
      return null;
    }
  }

  async function resolveMainModel() {
    if (explicitMainModel) return explicitMainModel;
    if (followMainSession) {
      const sess = await snapshotMainSession(env);
      if (sess && typeof sess.model === "string" && sess.model.trim()) {
        return sess.model.trim();
      }
    }
    return fallbackMainModel;
  }

  function normalizeWorkerOverride(value) {
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }

  function activeWorkerModel(state) {
    return normalizeWorkerOverride(state?.workerModelOverride) || defaultWorkerModel;
  }

  async function loadState() {
    const [existing, resolvedMainModel] = await Promise.all([
      readJsonSafe(statePath),
      resolveMainModel(),
    ]);
    if (existing && typeof existing === "object") {
      const workerModelOverride = normalizeWorkerOverride(existing.workerModelOverride);
      return {
        version: 1,
        mainModel: resolvedMainModel,
        workerModelOverride,
        workerModel: workerModelOverride || defaultWorkerModel,
        workerAgent,
        worker: {
          status: "idle",
          conversationId: null,
          cwd: null,
          usage: emptyUsage(),
          sessionUsage: emptyUsage(),
          lastError: null,
          ...(existing.worker || {}),
        },
        task: existing.task || null,
        history: Array.isArray(existing.history) ? existing.history : [],
      };
    }
    return {
      version: 1,
      mainModel: resolvedMainModel,
      workerModelOverride: null,
      workerModel: defaultWorkerModel,
      workerAgent,
      worker: {
        status: "idle",
        conversationId: null,
        cwd: null,
        usage: emptyUsage(),
        sessionUsage: emptyUsage(),
        lastError: null,
      },
      task: null,
      history: [],
    };
  }

  async function saveState(state) {
    state.mainModel = await resolveMainModel();
    state.workerModelOverride = normalizeWorkerOverride(state.workerModelOverride);
    state.workerModel = state.workerModelOverride || defaultWorkerModel;
    state.workerAgent = workerAgent;
    state.updatedAt = new Date().toISOString();
    await writeJsonAtomic(statePath, state, 0o600);
    return state;
  }

  async function saveReport(report) {
    await mkdir(reportsDir, { recursive: true, mode: 0o700 });
    await writeJsonAtomic(join(reportsDir, `${report.reportId}.json`), report, 0o600);
  }

  async function loadReport(reportId) {
    return readJsonSafe(join(reportsDir, `${reportId}.json`));
  }

  async function runInProcessTurn({ prompt, isFinalStep, isBackground }) {
    const state = await loadState();
    const task = state.task;
    if (!task) throw new Error("No active task");

    const step = task.steps[task.stepIndex];
    const currentWorkerModel = activeWorkerModel(state);
    const startedAt = Date.now();
    const attemptId = makeId("att");

    state.worker.status = "working";
    state.worker.cwd = task.cwd;
    state.worker.lastError = null;
    task.status = "running";
    task.updatedAt = new Date().toISOString();
    await saveState(state);

    activeRunMeta = {
      taskId: task.id,
      stepId: step.id,
      stepIndex: task.stepIndex,
      attemptId,
      startedAt,
      pid: null,
      cancelled: false,
    };

    const runPromise = (async () => {
      try {
        const targetConversationId = state.worker.conversationId || "";
        const prevMainSession = targetConversationId ? null : await snapshotMainSession(env);
        const res = await runWorker({
          agyBin,
          model: currentWorkerModel,
          agent: workerAgent,
          conversationId: targetConversationId,
          cwd: task.cwd,
          prompt,
          timeoutSec,
          env,
          onSpawn: (child) => {
            activeChild = child;
            if (activeRunMeta) activeRunMeta.pid = child.pid || null;
            if (child.pid) {
              void loadState().then((s) => {
                s.worker.pid = child.pid;
                return saveState(s);
              }).catch(() => {});
            }
          },
        });

        const fresh = await loadState();
        fresh.worker.pid = null;
        if (res.conversationId) {
          recordKnownWorkerId(fresh.worker, res.conversationId);
        }
        if (!fresh.task || fresh.task.id !== task.id || fresh.task.status === "cancelled") {
          if (res.conversationId && !targetConversationId) {
            fresh.worker.conversationId = res.conversationId;
          }
          fresh.worker.status = "idle";
          await saveState(fresh);
          if (!targetConversationId && res.conversationId) {
            await restoreMainSessionIfHijacked(env, prevMainSession, res.conversationId);
          }
          return { cancelled: true };
        }

        if (res.conversationId) {
          fresh.worker.conversationId = res.conversationId;
        }
        if (!targetConversationId && res.conversationId) {
          await saveState(fresh);
          await restoreMainSessionIfHijacked(env, prevMainSession, res.conversationId);
        }
        fresh.worker.usage = addUsage(fresh.worker.usage, res.usage || { turns: res.numTurns || 1 });
        fresh.worker.sessionUsage = addUsage(fresh.worker.sessionUsage, res.usage || { turns: res.numTurns || 1 });
        fresh.task.usage = addUsage(fresh.task.usage, res.usage || { turns: res.numTurns || 1 });

        const parsed = parseWorkerReport(res.response, { isFinalStep });
        const checkpoint = await captureCheckpoint(fresh.task.cwd);
        const currentStep = fresh.task.steps[fresh.task.stepIndex];
        const scopeViolations = checkScope(checkpoint.changedFiles, currentStep.scope);
        const verificationResults =
          parsed.kind === "question" || parsed.kind === "blocked"
            ? []
            : await runVerification(fresh.task.cwd, fresh.task.verification, { env });

        const reportId = makeId("rep");
        const report = {
          reportId,
          taskId: fresh.task.id,
          stepId: currentStep.id,
          stepIndex: fresh.task.stepIndex,
          attemptId,
          createdAt: new Date().toISOString(),
          durationMs: Date.now() - startedAt,
          workerModel: currentWorkerModel,
          workerConversationId: fresh.worker.conversationId,
          kind: parsed.kind,
          parsedStructured: parsed.parsed,
          summary: parsed.summary,
          question: parsed.question,
          decisions: parsed.decisions,
          workerChangedFiles: parsed.changedFiles,
          workerChecks: parsed.checks,
          acceptance: parsed.acceptance,
          stepComplete: parsed.stepComplete,
          checkpoint: {
            isGitRepo: checkpoint.isGitRepo,
            head: checkpoint.head,
            checkpointHash: checkpoint.checkpointHash,
            changedFiles: checkpoint.changedFiles,
            diffStat: checkpoint.diffStat,
            diff: checkpoint.diff,
            diffTruncated: checkpoint.diffTruncated,
          },
          scopeViolations,
          verificationResults,
          usage: res.usage || null,
        };
        await saveReport(report);

        const nextStatus =
          parsed.kind === "question"
            ? "question"
            : parsed.kind === "blocked"
              ? "blocked"
              : "review";

        fresh.task.status = nextStatus;
        fresh.task.latestReportId = reportId;
        fresh.task.latestCheckpointHash = checkpoint.checkpointHash;
        fresh.task.updatedAt = new Date().toISOString();
        fresh.worker.status = nextStatus;
        await saveState(fresh);

        if (isBackground) {
          await emitPairEvent({
            type: "report",
            taskId: fresh.task.id,
            stepId: currentStep.id,
            stepIndex: fresh.task.stepIndex,
            totalSteps: fresh.task.steps.length,
            status: nextStatus,
            kind: parsed.kind,
            reportId,
            checkpointHash: checkpoint.checkpointHash,
            summary: parsed.summary.slice(0, 400),
            scopeViolations,
            verificationFailed: verificationResults.filter((v) => !v.ok).map((v) => v.name),
          });
          if (typeof notifyMain === "function") {
            const vFail = verificationResults.filter((v) => !v.ok).length;
            const vText = verificationResults.length
              ? `, checks=${verificationResults.length - vFail}/${verificationResults.length}`
              : "";
            await notifyMain(
              `Pair ${nextStatus} (${currentStep.id}): ${parsed.summary.slice(0, 120)}${vText} [report=${reportId}]`,
            );
          }
        }

        return { report };
      } catch (err) {
        const fresh = await loadState();
        fresh.worker.pid = null;
        if (fresh.task && fresh.task.id === task.id && fresh.task.status !== "cancelled") {
          fresh.task.status = "error";
          fresh.task.lastError = err?.message ?? String(err);
          fresh.task.updatedAt = new Date().toISOString();
          fresh.worker.status = "error";
          fresh.worker.lastError = fresh.task.lastError;
          await saveState(fresh);
          if (isBackground) {
            await emitPairEvent({
              type: "error",
              taskId: fresh.task.id,
              stepId: step.id,
              stepIndex: fresh.task.stepIndex,
              totalSteps: fresh.task.steps.length,
              status: "error",
              error: fresh.task.lastError.slice(0, 400),
            });
            if (typeof notifyMain === "function") {
              await notifyMain(`Pair worker error (${step.id}): ${fresh.task.lastError.slice(0, 140)}`);
            }
          }
        }
        throw err;
      } finally {
        activeChild = null;
        activePromise = null;
        activeRunMeta = null;
      }
    })();

    activePromise = runPromise;
    return runPromise;
  }

  async function executeWorkerTurn({ prompt, isFinalStep, isBackground }) {
    if (isBackground && detachBackground) {
      const state = await loadState();
      const task = state.task;
      if (!task) throw new Error("No active task");

      const attemptId = makeId("att");
      state.worker.status = "working";
      state.worker.cwd = task.cwd;
      state.worker.lastError = null;
      task.status = "running";
      task.updatedAt = new Date().toISOString();
      await saveState(state);

      await mkdir(jobsDir, { recursive: true, mode: 0o700 });
      const promptFile = join(jobsDir, `${task.id}-${attemptId}.prompt`);
      await writeFile(promptFile, prompt, { mode: 0o600 });

      const args = [runBgPath, "--home", home, "--task-id", task.id, "--prompt-file", promptFile];
      if (isFinalStep) args.push("--final");
      const child = spawn(process.execPath, args, {
        detached: true,
        stdio: "ignore",
        env: {
          ...env,
          AGY_BIN: agyBin,
          AGY_PAIR_HOME: home,
          AGY_PAIR_MAIN_MODEL: state.mainModel,
          AGY_PAIR_WORKER_MODEL: activeWorkerModel(state),
          AGY_PAIR_WORKER_AGENT: workerAgent,
          AGY_PAIR_TIMEOUT_SEC: String(timeoutSec),
          TELEGRAM_AGY_SKIP_SESSION_RECORD: "1",
          AGY_PAIR_WORKER: "1",
        },
      });
      child.unref();
      return Promise.resolve({ async: true, runnerPid: child.pid || null });
    }
    return runInProcessTurn({ prompt, isFinalStep, isBackground });
  }

  async function executeDetachedTurn({ taskId, prompt, isFinalStep = false }) {
    const state = await loadState();
    if (!state.task || state.task.id !== taskId) {
      throw new Error(`Detached task mismatch: expected ${taskId}, got ${state.task?.id || "none"}`);
    }
    return runInProcessTurn({ prompt, isFinalStep, isBackground: true });
  }

  async function status() {
    const state = await loadState();
    const running = Boolean(activePromise);
    return {
      mainModel: state.mainModel,
      workerModel: state.workerModel,
      defaultWorkerModel,
      workerModelIsOverride: Boolean(state.workerModelOverride),
      workerAgent: state.workerAgent,
      worker: {
        status: running ? "working" : state.worker.status,
        conversationId: state.worker.conversationId,
        ...(state.worker.previousConversationId ? { previousConversationId: state.worker.previousConversationId } : {}),
        ...(state.worker.lastCompactAt ? { lastCompactAt: state.worker.lastCompactAt } : {}),
        cwd: state.worker.cwd,
        pid: activeRunMeta?.pid ?? state.worker.pid ?? null,
        elapsedSec: activeRunMeta ? Math.round((Date.now() - activeRunMeta.startedAt) / 1000) : null,
        usage: state.worker.usage,
        sessionUsage: state.worker.sessionUsage || emptyUsage(),
        autoCompactTokens: resolvedAutoCompactTokens,
        lastError: state.worker.lastError,
      },
      task: state.task
        ? {
            id: state.task.id,
            requestId: state.task.requestId,
            objective: state.task.objective,
            cwd: state.task.cwd,
            mode: state.task.mode,
            status: running ? "running" : state.task.status,
            stepIndex: state.task.stepIndex,
            totalSteps: state.task.steps.length,
            currentStep: state.task.steps[state.task.stepIndex]
              ? {
                  id: state.task.steps[state.task.stepIndex].id,
                  title: state.task.steps[state.task.stepIndex].title,
                }
              : null,
            revisions: state.task.revisions,
            stepRevisions: state.task.stepRevisions,
            latestReportId: state.task.latestReportId || null,
            latestCheckpointHash: state.task.latestCheckpointHash || null,
            lastError: state.task.lastError || null,
            updatedAt: state.task.updatedAt,
          }
        : null,
      completedTasks: state.history.length,
    };
  }

  async function dispatch({
    requestId = makeId("req"),
    objective,
    cwd = env.AGY_CWD || process.cwd(),
    steps,
    constraints = [],
    context = "",
    verification = [],
    mode = "every-step",
    wait = false,
  }) {
    if (!objective || !String(objective).trim()) throw new Error("objective is required");
    if (!VALID_MODES.has(mode)) throw new Error(`mode must be one of: ${[...VALID_MODES].join(", ")}`);
    const validSteps = validateSteps(steps);

    let state = await loadState();
    if (state.task && state.task.requestId === requestId) {
      return {
        deduplicated: true,
        taskId: state.task.id,
        status: state.task.status,
        latestReportId: state.task.latestReportId || null,
      };
    }
    if (activePromise || (state.task && !["completed", "cancelled", "error"].includes(state.task.status))) {
      throw new Error(
        `Worker already has an active task (${state.task?.id || "running"}, status=${state.task?.status || "working"}). Decide or cancel it first.`,
      );
    }

    if (
      resolvedAutoCompactTokens > 0 &&
      state.worker.conversationId &&
      sessionTokenCount(state.worker.sessionUsage) >= resolvedAutoCompactTokens
    ) {
      await compact({
        focus: "Auto-compacted before new task after reaching token threshold",
      }).catch(() => {});
      state = await loadState();
    }

    const taskId = makeId("task");
    const task = {
      id: taskId,
      requestId: String(requestId),
      objective: String(objective).trim(),
      cwd: String(cwd),
      mode,
      constraints: Array.isArray(constraints) ? constraints.map(String).filter(Boolean) : [],
      context: String(context || ""),
      verification: Array.isArray(verification) ? verification : [],
      steps: validSteps,
      stepIndex: 0,
      status: "running",
      revisions: 0,
      stepRevisions: 0,
      maxRevisions: Math.max(DEFAULT_MAX_REVISIONS, validSteps.length * 2),
      maxRevisionsPerStep: DEFAULT_MAX_REVISIONS_PER_STEP,
      latestReportId: null,
      latestCheckpointHash: null,
      lastError: null,
      usage: emptyUsage(),
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    state.task = task;
    await saveState(state);

    const currentWorkerModel = activeWorkerModel(state);
    const prompt = buildStepPrompt({
      task,
      step: task.steps[0],
      stepIndex: 0,
      isResume: false,
      workerModel: currentWorkerModel,
    });

    const promise = executeWorkerTurn({
      prompt,
      isFinalStep: task.steps.length === 1,
      isBackground: !wait,
    });

    if (wait) {
      const outcome = await promise;
      return {
        taskId,
        workerModel: currentWorkerModel,
        workerConversationId: outcome.report?.workerConversationId || null,
        status: outcome.report ? (outcome.report.kind === "question" ? "question" : outcome.report.kind === "blocked" ? "blocked" : "review") : "cancelled",
        reportId: outcome.report?.reportId || null,
        checkpointHash: outcome.report?.checkpoint?.checkpointHash || null,
        summary: outcome.report?.summary || null,
        changedFiles: outcome.report?.checkpoint?.changedFiles || [],
        scopeViolations: outcome.report?.scopeViolations || [],
        verificationResults: outcome.report?.verificationResults || [],
      };
    }

    promise.catch(() => {});
    return {
      taskId,
      workerModel: currentWorkerModel,
      workerConversationId: state.worker.conversationId,
      status: "running",
      stepId: task.steps[0].id,
      async: true,
    };
  }

  async function peek() {
    const state = await loadState();
    const cwd = state.task?.cwd || state.worker.cwd;
    let liveGit = null;
    if (cwd && existsSync(cwd)) {
      const cp = await captureCheckpoint(cwd).catch(() => null);
      if (cp) {
        liveGit = {
          changedFiles: cp.changedFiles,
          diffStat: cp.diffStat,
        };
      }
    }
    return {
      running: Boolean(activePromise),
      workerModel: state.workerModel,
      workerConversationId: state.worker.conversationId,
      status: activePromise ? "working" : state.worker.status,
      pid: activeRunMeta?.pid ?? state.worker.pid ?? null,
      taskId: activeRunMeta?.taskId ?? state.task?.id ?? null,
      stepId: activeRunMeta?.stepId ?? state.task?.steps?.[state.task.stepIndex]?.id ?? null,
      elapsedSec: activeRunMeta ? Math.round((Date.now() - activeRunMeta.startedAt) / 1000) : null,
      liveGit,
      latestReportId: state.task?.latestReportId || null,
    };
  }

  async function inspect({ taskId, reportId, file, includeDiff = false } = {}) {
    const state = await loadState();
    const targetReportId = reportId || state.task?.latestReportId;
    if (!targetReportId) throw new Error("No report available to inspect");
    const report = await loadReport(targetReportId);
    if (!report) throw new Error(`Report not found: ${targetReportId}`);
    if (taskId && report.taskId !== taskId) {
      throw new Error(`Report ${targetReportId} belongs to task ${report.taskId}, not ${taskId}`);
    }

    let stale = false;
    let currentHash = report.checkpoint?.checkpointHash || null;
    if (state.task?.cwd && existsSync(state.task.cwd)) {
      const live = await captureCheckpoint(state.task.cwd).catch(() => null);
      if (live) {
        currentHash = live.checkpointHash;
        stale = currentHash !== report.checkpoint?.checkpointHash;
      }
    }

    let fileDiff = null;
    if (file && state.task?.cwd) {
      fileDiff = await readChangedFileDiff(state.task.cwd, file);
    }

    return {
      reportId: report.reportId,
      taskId: report.taskId,
      stepId: report.stepId,
      stepIndex: report.stepIndex,
      createdAt: report.createdAt,
      durationMs: report.durationMs,
      workerModel: report.workerModel,
      workerConversationId: report.workerConversationId,
      kind: report.kind,
      summary: report.summary,
      question: report.question,
      decisions: report.decisions,
      acceptance: report.acceptance,
      workerChecks: report.workerChecks,
      stepComplete: report.stepComplete,
      checkpointHash: report.checkpoint?.checkpointHash || null,
      currentCheckpointHash: currentHash,
      stale,
      changedFiles: report.checkpoint?.changedFiles || [],
      diffStat: report.checkpoint?.diffStat || "",
      diff: includeDiff ? report.checkpoint?.diff || "" : undefined,
      fileDiff: fileDiff ?? undefined,
      scopeViolations: report.scopeViolations || [],
      verificationResults: report.verificationResults || [],
      usage: report.usage || null,
    };
  }

  async function decide({
    taskId,
    reportId,
    action,
    feedback,
    checkpointHash,
    steps,
    wait = false,
  }) {
    if (!VALID_DECISIONS.has(action)) {
      throw new Error(`action must be one of: ${[...VALID_DECISIONS].join(", ")}`);
    }
    if (!feedback || !String(feedback).trim()) {
      throw new Error("feedback is required");
    }
    if (activePromise) {
      throw new Error("Worker is currently running; wait or pair_cancel before deciding");
    }

    const state = await loadState();
    const task = state.task;
    if (!task) throw new Error("No active task");
    if (taskId && task.id !== taskId) throw new Error(`Active task is ${task.id}, not ${taskId}`);
    const targetReportId = reportId || task.latestReportId;
    if (!targetReportId) throw new Error("No pending report to decide on");
    const report = await loadReport(targetReportId);
    if (!report) throw new Error(`Report not found: ${targetReportId}`);

    if (action === "cancel") {
      task.status = "cancelled";
      task.cancelReason = String(feedback);
      task.completedAt = new Date().toISOString();
      task.updatedAt = task.completedAt;
      state.history.push({ id: task.id, objective: task.objective, status: "cancelled", completedAt: task.completedAt });
      state.worker.status = "idle";
      await saveState(state);
      return { taskId: task.id, status: "cancelled", reason: task.cancelReason };
    }

    if (action === "approve") {
      if (!HASH_RE.test(String(checkpointHash || ""))) {
        throw new Error("Approval requires the exact 64-character checkpointHash from pair_inspect");
      }
      if (checkpointHash !== report.checkpoint?.checkpointHash) {
        throw new Error(`CHECKPOINT_MISMATCH: expected ${report.checkpoint?.checkpointHash}, got ${checkpointHash}`);
      }
      const live = await captureCheckpoint(task.cwd);
      if (live.checkpointHash !== checkpointHash) {
        throw new Error(`STALE_CHECKPOINT: workspace changed since report ${targetReportId} (live=${live.checkpointHash})`);
      }
      const failedChecks = (report.verificationResults || []).filter((v) => !v.ok);
      if (failedChecks.length > 0) {
        throw new Error(
          `VERIFICATION_FAILED: cannot approve with failing checks (${failedChecks.map((c) => c.name).join(", ")})`,
        );
      }

      const nextIndex = task.stepIndex + 1;
      if (nextIndex >= task.steps.length) {
        task.status = "completed";
        task.completedAt = new Date().toISOString();
        task.updatedAt = task.completedAt;
        state.history.push({
          id: task.id,
          objective: task.objective,
          status: "completed",
          completedAt: task.completedAt,
          usage: task.usage,
        });
        state.worker.status = "idle";
        await saveState(state);
        return {
          taskId: task.id,
          status: "completed",
          checkpointHash,
          workerConversationId: state.worker.conversationId,
          usage: task.usage,
        };
      }

      task.stepIndex = nextIndex;
      task.stepRevisions = 0;
      task.status = "running";
      task.updatedAt = new Date().toISOString();
      await saveState(state);

      const prompt = buildStepPrompt({
        task,
        step: task.steps[nextIndex],
        stepIndex: nextIndex,
        isResume: true,
        workerModel: activeWorkerModel(state),
        extraHeader: "NEXT STEP APPROVED",
        feedback: `Previous step approved (${feedback}). Proceed to the next step.`,
      });
      const promise = executeWorkerTurn({
        prompt,
        isFinalStep: nextIndex >= task.steps.length - 1,
        isBackground: !wait,
      });
      if (wait) {
        const outcome = await promise;
        return {
          taskId: task.id,
          status: outcome.report ? "review" : "cancelled",
          stepId: task.steps[nextIndex].id,
          reportId: outcome.report?.reportId || null,
          checkpointHash: outcome.report?.checkpoint?.checkpointHash || null,
          summary: outcome.report?.summary || null,
        };
      }
      promise.catch(() => {});
      return {
        taskId: task.id,
        status: "running",
        stepId: task.steps[nextIndex].id,
        workerConversationId: state.worker.conversationId,
        async: true,
      };
    }

    if (action === "revise") {
      if (task.revisions >= task.maxRevisions) {
        throw new Error(`Task revision limit reached (${task.maxRevisions})`);
      }
      if (steps) {
        const validated = validateSteps(steps);
        if (validated.length <= task.stepIndex) {
          throw new Error("Replacement steps must cover at least through the current stepIndex");
        }
        task.steps = validated;
        task.stepRevisions = 0;
      } else if (task.stepRevisions >= task.maxRevisionsPerStep) {
        throw new Error(
          `Step revision limit reached (${task.maxRevisionsPerStep}). Provide replacement steps to re-plan, or cancel.`,
        );
      } else {
        task.stepRevisions += 1;
      }
      task.revisions += 1;
      task.status = "running";
      task.updatedAt = new Date().toISOString();
      await saveState(state);

      const step = task.steps[task.stepIndex];
      const prompt = buildStepPrompt({
        task,
        step,
        stepIndex: task.stepIndex,
        isResume: true,
        workerModel: activeWorkerModel(state),
        extraHeader: "REVISION REQUESTED",
        feedback: String(feedback),
      });
      const promise = executeWorkerTurn({
        prompt,
        isFinalStep: task.stepIndex >= task.steps.length - 1,
        isBackground: !wait,
      });
      if (wait) {
        const outcome = await promise;
        return {
          taskId: task.id,
          status: outcome.report ? "review" : "cancelled",
          revisions: task.revisions,
          reportId: outcome.report?.reportId || null,
          checkpointHash: outcome.report?.checkpoint?.checkpointHash || null,
          summary: outcome.report?.summary || null,
        };
      }
      promise.catch(() => {});
      return {
        taskId: task.id,
        status: "running",
        revisions: task.revisions,
        workerConversationId: state.worker.conversationId,
        async: true,
      };
    }

    // action === "answer"
    task.status = "running";
    task.updatedAt = new Date().toISOString();
    await saveState(state);

    const step = task.steps[task.stepIndex];
    const prompt = buildStepPrompt({
      task,
      step,
      stepIndex: task.stepIndex,
      isResume: true,
      workerModel: activeWorkerModel(state),
      extraHeader: "ANSWER FROM MAIN",
      feedback: String(feedback),
    });
    const promise = executeWorkerTurn({
      prompt,
      isFinalStep: task.stepIndex >= task.steps.length - 1,
      isBackground: !wait,
    });
    if (wait) {
      const outcome = await promise;
      return {
        taskId: task.id,
        status: outcome.report ? "review" : "cancelled",
        reportId: outcome.report?.reportId || null,
        checkpointHash: outcome.report?.checkpoint?.checkpointHash || null,
        summary: outcome.report?.summary || null,
      };
    }
    promise.catch(() => {});
    return {
      taskId: task.id,
      status: "running",
      workerConversationId: state.worker.conversationId,
      async: true,
    };
  }

  async function cancel({ reason = "Cancelled by Main" } = {}) {
    if (activeChild) {
      try {
        activeChild.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    const state = await loadState();
    if (state.worker?.pid) {
      try {
        process.kill(state.worker.pid, "SIGTERM");
      } catch {
        // ignore
      }
      state.worker.pid = null;
    }
    if (state.task && !["completed", "cancelled"].includes(state.task.status)) {
      state.task.status = "cancelled";
      state.task.cancelReason = String(reason);
      state.task.completedAt = new Date().toISOString();
      state.task.updatedAt = state.task.completedAt;
      state.history.push({
        id: state.task.id,
        objective: state.task.objective,
        status: "cancelled",
        completedAt: state.task.completedAt,
      });
    }
    state.worker.status = "idle";
    await saveState(state);
    return {
      cancelled: true,
      taskId: state.task?.id || null,
      reason: String(reason),
    };
  }

  async function reset({ reason = "Reset by Main" } = {}) {
    if (activePromise) {
      await cancel({ reason: `Reset: ${reason}` });
    }
    const state = await loadState();
    const prevConv = state.worker.conversationId;
    recordKnownWorkerId(state.worker, prevConv);
    state.worker.conversationId = null;
    state.worker.status = "idle";
    state.worker.sessionUsage = emptyUsage();
    state.worker.lastError = null;
    if (state.task && ["completed", "cancelled", "error"].includes(state.task.status)) {
      state.task = null;
    }
    await saveState(state);
    return {
      reset: true,
      previousConversationId: prevConv,
      workerModel: state.workerModel,
      reason: String(reason),
    };
  }

  async function compact({ focus = "" } = {}) {
    if (activePromise || compactInFlight) {
      throw new Error("Worker is currently running; wait or pair_cancel before compacting");
    }
    const state = await loadState();
    if (state.task && state.task.status === "running") {
      throw new Error(
        `Worker task ${state.task.id} is currently running; wait or pair_cancel before compacting`,
      );
    }
    const oldId = state.worker.conversationId;
    if (!oldId) {
      return {
        compacted: false,
        workerModel: state.workerModel,
        reason: "No active worker conversation to compact",
      };
    }

    compactInFlight = true;
    try {
      const currentWorkerModel = activeWorkerModel(state);
      const cwd = state.worker.cwd || state.task?.cwd || env.AGY_CWD || process.cwd();
      const extractTimeout = timeoutSec > 0 ? Math.min(timeoutSec, 300) : timeoutSec;
      const seedTimeout = timeoutSec > 0 ? Math.min(timeoutSec, 180) : timeoutSec;

      const extracted = await runWorker({
        agyBin,
        model: currentWorkerModel,
        agent: workerAgent,
        conversationId: oldId,
        cwd,
        prompt: buildCompactExtractPrompt(focus),
        timeoutSec: extractTimeout,
        env,
      });
      const summary = String(extracted?.response || "").trim();
      if (!summary) {
        throw new Error("Worker compaction returned an empty summary");
      }

      const prevMainSession = await snapshotMainSession(env);
      const seeded = await runWorker({
        agyBin,
        model: currentWorkerModel,
        agent: workerAgent,
        conversationId: "",
        cwd,
        prompt: buildCompactSeedPrompt(summary, oldId),
        timeoutSec: seedTimeout,
        env,
      });
      if (!seeded?.conversationId) {
        throw new Error("Worker compaction did not return a new conversationId");
      }

      const fresh = await loadState();
      fresh.worker.usage = addUsage(fresh.worker.usage, extracted.usage || { turns: extracted.numTurns || 1 });
      fresh.worker.usage = addUsage(fresh.worker.usage, seeded.usage || { turns: seeded.numTurns || 1 });
      fresh.worker.sessionUsage = addUsage(emptyUsage(), seeded.usage || { turns: seeded.numTurns || 1 });
      fresh.worker.previousConversationId = oldId;
      fresh.worker.conversationId = seeded.conversationId;
      recordKnownWorkerId(fresh.worker, oldId);
      recordKnownWorkerId(fresh.worker, seeded.conversationId);
      const lastCompactAt = new Date().toISOString();
      fresh.worker.lastCompactAt = lastCompactAt;
      await saveState(fresh);
      await restoreMainSessionIfHijacked(env, prevMainSession, seeded.conversationId);

      if (typeof compactDisk === "function") {
        await Promise.resolve(compactDisk(oldId)).catch(() => {});
      }

      return {
        compacted: true,
        workerModel: fresh.workerModel,
        previousConversationId: oldId,
        conversationId: seeded.conversationId,
        lastCompactAt,
        summary,
      };
    } finally {
      compactInFlight = false;
    }
  }

  async function setWorkerModel(model, { reason = "Updated worker model" } = {}) {
    if (activePromise || compactInFlight) {
      throw new Error("Worker is currently running; wait or pair_cancel before changing worker model");
    }
    const state = await loadState();
    if (state.task && state.task.status === "running") {
      throw new Error(
        `Worker task ${state.task.id} is currently running; wait or pair_cancel before changing worker model`,
      );
    }
    const raw = String(model ?? "").trim();
    const lower = raw.toLowerCase();
    const isDefault = !raw || lower === "default" || lower === "reset" || lower === "auto" || lower === "clear";
    if (!isDefault && (/\s/.test(raw) || raw.startsWith("-"))) {
      throw new Error(`Invalid worker model ID: ${raw}`);
    }
    const previousWorkerModel = activeWorkerModel(state);
    state.workerModelOverride = isDefault ? null : raw;
    await saveState(state);
    return {
      changed: previousWorkerModel !== state.workerModel,
      previousWorkerModel,
      workerModel: state.workerModel,
      defaultWorkerModel,
      isDefault,
      workerConversationId: state.worker.conversationId || null,
      reason: String(reason),
    };
  }

  return {
    home,
    status,
    dispatch,
    peek,
    inspect,
    decide,
    cancel,
    reset,
    compact,
    setWorkerModel,
    executeDetachedTurn,
  };
}
