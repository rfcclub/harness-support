// Independent Git evidence, SHA-256 checkpoint hashing, step scope checking,
// and verification command execution for AGY Pair Mode (modeled on pi-fabric-pair).
// Zero external dependencies; Node 20+.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, posix } from "node:path";

const MAX_DIFF_BYTES = 128 * 1024;
const MAX_CHECK_OUTPUT = 8 * 1024;

function execAsync(cmd, args, { cwd, timeoutMs = 30_000, maxBuffer = 8 << 20, env } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer, env }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      const timedOut = Boolean(err && (err.killed || err.signal === "SIGTERM" || err.code === "ETIMEDOUT"));
      resolve({
        ok: !err,
        code,
        timedOut,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
        error: err ? err.message : null,
      });
    });
  });
}

function clipText(text, maxBytes = MAX_DIFF_BYTES) {
  const str = String(text ?? "");
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return { text: str, truncated: false };
  const clipped = Buffer.from(str, "utf8").subarray(0, maxBytes).toString("utf8");
  return { text: clipped + "\n... [truncated]", truncated: true };
}

/**
 * Parse `git status --porcelain=v1 -uall` output into normalized relative paths.
 */
export function parsePorcelainPaths(raw) {
  const files = [];
  const untracked = [];
  for (const line of String(raw || "").split("\n")) {
    if (!line || line.length < 4) continue;
    const status = line.slice(0, 2);
    let rel = line.slice(3).trim();
    if (rel.includes(" -> ")) rel = rel.split(" -> ").pop().trim();
    if (rel.startsWith('"') && rel.endsWith('"')) {
      try {
        rel = JSON.parse(rel);
      } catch {
        rel = rel.slice(1, -1);
      }
    }
    if (!rel) continue;
    files.push(rel);
    if (status === "??") untracked.push(rel);
  }
  return {
    files: [...new Set(files)].sort(),
    untracked: [...new Set(untracked)].sort(),
  };
}

/**
 * Capture an independent Git checkpoint of `cwd` and compute a deterministic
 * 64-character SHA-256 `checkpointHash` covering HEAD, porcelain status,
 * tracked diff (staged + unstaged), and untracked file contents.
 */
export async function captureCheckpoint(cwd) {
  const headRes = await execAsync("git", ["rev-parse", "HEAD"], { cwd });
  const isGitRepo = headRes.ok;
  if (!isGitRepo) {
    const hash = createHash("sha256").update(`non-git:${cwd}`).digest("hex");
    return {
      isGitRepo: false,
      head: null,
      checkpointHash: hash,
      statusShort: "",
      changedFiles: [],
      diffStat: "",
      diff: "",
      diffTruncated: false,
    };
  }

  const head = headRes.stdout.trim();
  const [statusRes, diffStatRes, diffRes] = await Promise.all([
    execAsync("git", ["status", "--porcelain=v1", "-uall"], { cwd }),
    execAsync("git", ["diff", "HEAD", "--stat"], { cwd }),
    execAsync("git", ["diff", "HEAD", "--no-color"], { cwd }),
  ]);

  const { files: changedFiles, untracked } = parsePorcelainPaths(statusRes.stdout);

  const hasher = createHash("sha256");
  hasher.update("agy-pair-checkpoint-v1\n");
  hasher.update(`head:${head}\n`);
  hasher.update(`status:\n${statusRes.stdout}\n`);
  hasher.update(`diff:\n${diffRes.stdout}\n`);

  for (const rel of untracked) {
    hasher.update(`untracked:${rel}\n`);
    try {
      const content = await readFile(join(cwd, rel));
      hasher.update(content);
      hasher.update("\n");
    } catch {
      hasher.update("<unreadable>\n");
    }
  }

  const clippedDiff = clipText(diffRes.stdout, MAX_DIFF_BYTES);
  return {
    isGitRepo: true,
    head,
    checkpointHash: hasher.digest("hex"),
    statusShort: statusRes.stdout.trim(),
    changedFiles,
    diffStat: diffStatRes.stdout.trim(),
    diff: clippedDiff.text,
    diffTruncated: clippedDiff.truncated,
  };
}

/**
 * Read the diff (or full content if untracked) of a single changed file in `cwd`.
 */
export async function readChangedFileDiff(cwd, relPath) {
  const norm = normalizeScopePath(relPath);
  const diffRes = await execAsync("git", ["diff", "HEAD", "--no-color", "--", norm], { cwd });
  if (diffRes.ok && diffRes.stdout.trim()) {
    return clipText(diffRes.stdout, MAX_DIFF_BYTES).text;
  }
  try {
    const content = await readFile(join(cwd, norm), "utf8");
    return clipText(`--- /dev/null\n+++ b/${norm}\n${content}`, MAX_DIFF_BYTES).text;
  } catch (err) {
    return `Unable to read ${norm}: ${err?.message ?? err}`;
  }
}

function normalizeScopePath(p) {
  const s = String(p || "").trim().replace(/\\/g, "/");
  if (!s) throw new Error("Empty path");
  if (isAbsolute(s) || s.startsWith("/")) throw new Error(`Absolute path not allowed: ${s}`);
  const norm = posix.normalize(s);
  if (norm === ".." || norm.startsWith("../") || norm.includes("/../")) {
    throw new Error(`Parent traversal not allowed in path: ${s}`);
  }
  return norm.replace(/^\.\//, "");
}

/**
 * Validate repository-relative scope globs (rejects absolute paths and `..`).
 */
export function validateScopeGlobs(globs) {
  if (!Array.isArray(globs)) return [];
  return globs.map((g) => normalizeScopePath(g));
}

function globToRegExp(glob) {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

/**
 * Check changed paths against step scope globs. Returns array of out-of-scope paths.
 */
export function checkScope(changedFiles, scopeGlobs) {
  if (!Array.isArray(scopeGlobs) || scopeGlobs.length === 0) return [];
  const regexes = validateScopeGlobs(scopeGlobs).map(globToRegExp);
  const violations = [];
  for (const file of changedFiles || []) {
    const norm = String(file).replace(/\\/g, "/").replace(/^\.\//, "");
    if (!regexes.some((re) => re.test(norm))) {
      violations.push(norm);
    }
  }
  return violations;
}

/**
 * Independently run configured shell verification commands in `cwd`.
 * Each entry can be a string command or `{ name, command, timeoutMs }`.
 */
export async function runVerification(cwd, commands = [], { env } = {}) {
  if (!Array.isArray(commands) || commands.length === 0) return [];
  const results = [];
  for (let i = 0; i < commands.length; i++) {
    const item = typeof commands[i] === "string"
      ? { name: `check-${i + 1}`, command: commands[i], timeoutMs: 120_000 }
      : {
          name: String(commands[i]?.name || `check-${i + 1}`),
          command: String(commands[i]?.command || ""),
          timeoutMs: Number(commands[i]?.timeoutMs || 120_000),
        };
    if (!item.command.trim()) continue;
    const startedAt = Date.now();
    const res = await execAsync("/bin/sh", ["-lc", item.command], {
      cwd,
      timeoutMs: item.timeoutMs,
      env,
    });
    const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n");
    const clipped = clipText(combined, MAX_CHECK_OUTPUT);
    results.push({
      name: item.name,
      command: item.command,
      ok: res.ok,
      exitCode: res.code,
      timedOut: res.timedOut,
      durationMs: Date.now() - startedAt,
      output: clipped.text,
    });
  }
  return results;
}
