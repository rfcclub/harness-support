// Shared-server client helpers for Antigravity CLI (agy).
// Talks to `AGY_ENABLE_SHARED_SERVER=1 agy server`, discovers cli-server.json,
// manages agy-session.json atomically, lists/validates models, and executes
// turns/compaction cleanly against the shared server. Zero dependencies; Node 20+.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function telegramHome(env = process.env) {
  return env.TELEGRAM_HOME || join(env.HOME || homedir(), ".telegram-mcp");
}

export function agyAppDataDir(env = process.env) {
  return env.ANTIGRAVITY_APP_DATA_DIR || join(env.HOME || homedir(), ".gemini", "antigravity-cli");
}

export function resolveAgyBin(env = process.env, { fileExists = existsSync } = {}) {
  if (env.AGY_BIN && fileExists(env.AGY_BIN)) return env.AGY_BIN;
  if (env.ANTIGRAVITY_AGENTAPI_EXE && fileExists(env.ANTIGRAVITY_AGENTAPI_EXE)) return env.ANTIGRAVITY_AGENTAPI_EXE;
  const localBin = join(env.HOME || homedir(), ".local", "bin", "agy");
  if (fileExists(localBin)) return localBin;
  return "agy";
}

export function sharedServerEnv(env = process.env) {
  return {
    ...env,
    AGY_ENABLE_SHARED_SERVER: "1",
  };
}

export async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

export async function writeJsonAtomic(filePath, data, mode = 0o600) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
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

export async function readCliServerDiscovery(env = process.env) {
  const path = join(agyAppDataDir(env), "daemon", "cli-server.json");
  const data = await readJsonSafe(path);
  if (!data || typeof data !== "object" || !data.port) return null;
  return {
    path,
    pid: data.pid || null,
    port: Number(data.port),
    lsAddress: `127.0.0.1:${data.port}`,
    csrfToken: data.csrfToken || "",
    exePath: data.exePath || "",
    version: data.version || "",
    mode: data.mode || "",
  };
}

export async function readAgySession(home = telegramHome()) {
  return (await readJsonSafe(join(home, "agy-session.json"))) || {};
}

export async function updateAgySession(patch, { home = telegramHome(), env = process.env } = {}) {
  const sessionPath = join(home, "agy-session.json");
  const prev = (await readJsonSafe(sessionPath)) || {};
  const dataDir = agyAppDataDir(env);
  const next = {
    ...prev,
    ...patch,
    appDataDir: patch.appDataDir || prev.appDataDir || dataDir,
    notifyQueueDir: patch.notifyQueueDir || prev.notifyQueueDir || join(dataDir, "notify-queue"),
    updatedAt: new Date().toISOString(),
  };
  await writeJsonAtomic(sessionPath, next, 0o600);
  return next;
}

export function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/\r/g, "\n");
}

export function parseServerStatus(raw) {
  const text = stripAnsi(raw);
  const out = {
    status: "unknown",
    running: false,
    pid: null,
    address: "",
    mode: "",
    version: "",
    auth: "",
    activeTurns: 0,
    raw: text.trim(),
  };
  for (const line of text.split("\n")) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (key === "status") {
      out.status = val.toLowerCase();
      out.running = out.status === "running";
    } else if (key === "pid") {
      const n = Number(val);
      out.pid = Number.isFinite(n) ? n : null;
    } else if (key === "address") {
      out.address = val;
    } else if (key === "mode") {
      out.mode = val;
    } else if (key === "version") {
      out.version = val;
    } else if (key === "auth") {
      out.auth = val;
    } else if (key === "active turns") {
      const n = Number(val);
      out.activeTurns = Number.isFinite(n) ? n : 0;
    }
  }
  return out;
}

export function parseModelsOutput(raw) {
  const clean = stripAnsi(raw);
  const models = [];
  const seen = new Set();
  for (const rawLine of clean.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Fetching ") || /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(line)) continue;
    const m = /^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/.exec(line);
    if (!m) continue;
    const id = m[1];
    const label = m[2].trim();
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label });
  }
  return models;
}

const MODEL_ALIASES = new Set(["flash_lite", "flash", "pro"]);

export function resolveModelSelection(query, models) {
  const raw = String(query || "").trim();
  if (!raw) return { ok: false, error: "empty model" };
  const lower = raw.toLowerCase();
  if (lower === "default" || lower === "reset" || lower === "auto" || lower === "clear") {
    return { ok: true, model: "", label: "default" };
  }
  if (MODEL_ALIASES.has(lower)) {
    return { ok: true, model: lower, label: lower };
  }
  const exact = models.find((m) => m.id.toLowerCase() === lower);
  if (exact) return { ok: true, model: exact.id, label: exact.label };

  const partial = models.filter(
    (m) => m.id.toLowerCase().includes(lower) || m.label.toLowerCase().includes(lower),
  );
  if (partial.length === 1) {
    return { ok: true, model: partial[0].id, label: partial[0].label };
  }
  if (partial.length > 1) {
    return {
      ok: false,
      error: `ambiguous model "${raw}"`,
      matches: partial.slice(0, 8),
    };
  }
  return { ok: false, error: `unknown model "${raw}"`, matches: [] };
}

function execAsync(cmd, args, { env, cwd, timeoutMs = 30_000, exec = execFile } = {}) {
  return new Promise((resolve, reject) => {
    exec(cmd, args, { env, cwd, timeout: timeoutMs, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
      const detail = stripAnsi(`${stderr || ""}\n${stdout || ""}\n${err.message || ""}`).trim();
      const wrapped = new Error(detail.slice(0, 600));
      wrapped.code = err.code;
      wrapped.stdout = String(stdout || "");
      wrapped.stderr = String(stderr || "");
      reject(wrapped);
    });
  });
}

export async function getServerStatus({ agyBin = resolveAgyBin(), env = process.env, exec = execFile } = {}) {
  const { stdout, stderr } = await execAsync(agyBin, ["server", "status"], {
    env: sharedServerEnv(env),
    timeoutMs: 15_000,
    exec,
  });
  return parseServerStatus(`${stdout}\n${stderr}`);
}

export async function ensureServerRunning({ agyBin = resolveAgyBin(), env = process.env, exec = execFile } = {}) {
  let st = await getServerStatus({ agyBin, env, exec });
  if (st.running) return { started: false, status: st };
  await execAsync(agyBin, ["server", "start"], {
    env: sharedServerEnv(env),
    timeoutMs: 30_000,
    exec,
  });
  st = await getServerStatus({ agyBin, env, exec });
  return { started: true, status: st };
}

export async function restartSharedServer({
  agyBin = resolveAgyBin(),
  force = true,
  wait = false,
  env = process.env,
  exec = execFile,
} = {}) {
  const args = ["server", "restart"];
  if (force) args.push("--force");
  else if (wait) args.push("--wait");
  const { stdout, stderr } = await execAsync(agyBin, args, {
    env: sharedServerEnv(env),
    timeoutMs: 60_000,
    exec,
  });
  const status = await getServerStatus({ agyBin, env, exec });
  return {
    output: stripAnsi(`${stdout}\n${stderr}`).trim(),
    status,
  };
}

export async function listAgyModels({ agyBin = resolveAgyBin(), env = process.env, exec = execFile } = {}) {
  const { stdout, stderr } = await execAsync(agyBin, ["models"], {
    env: sharedServerEnv(env),
    timeoutMs: 30_000,
    exec,
  });
  return parseModelsOutput(`${stdout}\n${stderr}`);
}

export async function getAgyUsage({ agyBin = resolveAgyBin(), env = process.env, exec = execFile } = {}) {
  const { stdout, stderr } = await execAsync(agyBin, ["usage"], {
    env: sharedServerEnv(env),
    timeoutMs: 15_000,
    exec,
  });
  return stripAnsi(stdout || stderr).trim();
}

export async function listAgyPlugins({ agyBin = resolveAgyBin(), env = process.env, exec = execFile } = {}) {
  const { stdout, stderr } = await execAsync(agyBin, ["plugin", "list"], {
    env: sharedServerEnv(env),
    timeoutMs: 15_000,
    exec,
  });
  return stripAnsi(stdout || stderr).trim();
}

export async function listAgyMcp({ agyBin = resolveAgyBin(), env = process.env, exec = execFile } = {}) {
  const { stdout, stderr } = await execAsync(agyBin, ["mcp", "list"], {
    env: sharedServerEnv(env),
    timeoutMs: 15_000,
    exec,
  });
  return stripAnsi(stdout || stderr).trim();
}

export function parseAgyJsonOutput(raw) {
  const text = stripAnsi(raw).trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith("{") && lines[i].endsWith("}")) {
        try {
          return JSON.parse(lines[i]);
        } catch {
          // continue searching
        }
      }
    }
    return null;
  }
}

export function runAgyPrintTurn({
  agyBin = resolveAgyBin(),
  agent = "",
  model = "",
  conversationId = "",
  prompt,
  addDirs = [],
  dangerouslySkipPermissions = true,
  timeoutSec = 900,
  cwd,
  env = process.env,
  spawnFn = spawn,
} = {}) {
  if (!prompt || !String(prompt).trim()) {
    return Promise.reject(new Error("prompt is required"));
  }
  const args = [];
  if (agent) args.push("--agent", agent);
  if (dangerouslySkipPermissions) args.push("--dangerously-skip-permissions");
  if (model) args.push("--model", model);
  if (conversationId) args.push("--conversation", conversationId);
  for (const dir of addDirs) {
    if (dir) args.push("--add-dir", dir);
  }
  if (timeoutSec > 0) args.push("--print-timeout", `${timeoutSec}s`);
  args.push("--output-format", "json", "-p", String(prompt));

  return new Promise((resolve, reject) => {
    const child = spawnFn(agyBin, args, {
      cwd: cwd || undefined,
      env: sharedServerEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const hardMs = timeoutSec > 0 ? (timeoutSec + 30) * 1000 : 0;
    const timer = hardMs > 0
      ? setTimeout(() => {
          child.kill("SIGTERM");
        }, hardMs)
      : null;
    timer?.unref?.();

    child.stdout?.on("data", (chunk) => {
      if (stdout.length < 4 << 20) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 1 << 20) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const parsed = parseAgyJsonOutput(stdout);
      if (code === 0 && parsed) {
        return resolve({
          conversationId: parsed.conversation_id || conversationId || "",
          status: parsed.status || "SUCCESS",
          response: String(parsed.response || "").trim(),
          durationSeconds: parsed.duration_seconds ?? null,
          usage: parsed.usage || null,
          raw: parsed,
        });
      }
      const detail = stripAnsi(`${stderr}\n${stdout}`).trim().slice(0, 600);
      reject(new Error(`agy print turn failed (exit ${code}): ${detail || "no output"}`));
    });
  });
}

export async function compactConversationDisk(conversationId, { agyBin = resolveAgyBin(), env = process.env, exec = execFile } = {}) {
  if (!conversationId) return "";
  try {
    const { stdout, stderr } = await execAsync(agyBin, ["conversations", "compact", "--yes", conversationId], {
      env: sharedServerEnv(env),
      timeoutMs: 30_000,
      exec,
    });
    return stripAnsi(`${stdout}\n${stderr}`).trim();
  } catch (err) {
    return err?.message || "";
  }
}

export async function syncDiscoveryToSession({ home = telegramHome(), env = process.env } = {}) {
  const discovery = await readCliServerDiscovery(env);
  if (!discovery) return null;
  return updateAgySession(
    {
      lsAddress: discovery.lsAddress,
      csrfToken: discovery.csrfToken,
      agentapiExe: discovery.exePath || resolveAgyBin(env),
      serverPid: discovery.pid,
    },
    { home, env },
  );
}
