// Persistent state, access control, inbox storage, and poller locking for
// the shared Telegram MCP server. Zero external dependencies; Node 20+.
import { randomBytes } from "node:crypto";
import { appendFile, chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";

export const DEFAULT_CONFIG = Object.freeze({
  dmPolicy: "pairing",
  groupPolicy: "allowlist",
  pollTimeoutSec: 25,
  maxDownloadBytes: 20 * 1024 * 1024,
  maxUploadBytes: 50 * 1024 * 1024,
  pairingTtlMinutes: 10,
  maxPendingPairings: 10,
  inboxMaxEntries: 1000,
  allowedSendRoots: [],
});

const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function telegramHome(env = process.env) {
  return env.TELEGRAM_HOME || join(homedir(), ".telegram-mcp");
}

export function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function redactToken(text, token = "") {
  let out = String(text ?? "");
  if (token) out = out.replaceAll(token, "[REDACTED]");
  return out.replace(/bot\d+:[A-Za-z0-9_-]{20,}/g, "bot[REDACTED]");
}

export async function ensureDir(dir, mode = 0o700) {
  await mkdir(dir, { recursive: true, mode });
  await chmod(dir, mode).catch(() => {});
}

export async function writeJsonAtomic(filePath, data, mode = 0o600) {
  await ensureDir(resolve(filePath, ".."), 0o700);
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const payload = JSON.stringify(data, null, 2) + "\n";
  try {
    await writeFile(tmpPath, payload, { mode });
    await chmod(tmpPath, mode).catch(() => {});
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function readJson(filePath, fallback) {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (err?.code === "ENOENT") return fallback;
    throw err;
  }
}

export function parseEnvFile(content) {
  const vars = {};
  for (const rawLine of String(content ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

export async function readConfig(home) {
  const raw = await readJson(join(home, "config.json"), {});
  const cfg = raw && typeof raw === "object" ? raw : {};
  return {
    ...DEFAULT_CONFIG,
    ...cfg,
    dmPolicy: ["pairing", "allowlist", "disabled"].includes(cfg.dmPolicy) ? cfg.dmPolicy : DEFAULT_CONFIG.dmPolicy,
    groupPolicy: ["allowlist", "disabled"].includes(cfg.groupPolicy) ? cfg.groupPolicy : DEFAULT_CONFIG.groupPolicy,
    pollTimeoutSec: positiveInt(cfg.pollTimeoutSec, DEFAULT_CONFIG.pollTimeoutSec),
    maxDownloadBytes: positiveInt(cfg.maxDownloadBytes, DEFAULT_CONFIG.maxDownloadBytes),
    maxUploadBytes: positiveInt(cfg.maxUploadBytes, DEFAULT_CONFIG.maxUploadBytes),
    pairingTtlMinutes: positiveInt(cfg.pairingTtlMinutes, DEFAULT_CONFIG.pairingTtlMinutes),
    maxPendingPairings: positiveInt(cfg.maxPendingPairings, DEFAULT_CONFIG.maxPendingPairings),
    inboxMaxEntries: positiveInt(cfg.inboxMaxEntries, DEFAULT_CONFIG.inboxMaxEntries),
    allowedSendRoots: Array.isArray(cfg.allowedSendRoots)
      ? cfg.allowedSendRoots.filter((r) => typeof r === "string" && r.trim()).map((r) => resolve(r))
      : [],
  };
}

export function publicConfig(cfg) {
  const copy = { ...cfg };
  delete copy.botToken;
  return copy;
}

export async function loadToken(home, env = process.env) {
  const fromEnv = (env.TELEGRAM_BOT_TOKEN || "").trim();
  if (fromEnv) return fromEnv;
  try {
    const envRaw = await readFile(join(home, ".env"), "utf8");
    const parsed = parseEnvFile(envRaw);
    const found = (parsed.TELEGRAM_BOT_TOKEN || "").trim();
    if (found) return found;
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const cfg = await readJson(join(home, "config.json"), {});
  return typeof cfg?.botToken === "string" ? cfg.botToken.trim() : "";
}

// --- Access control & pairing ---

export async function readAccess(home) {
  const raw = await readJson(join(home, "access.json"), {});
  return {
    allowedUsers: Array.isArray(raw?.allowedUsers) ? raw.allowedUsers : [],
    allowedGroups: Array.isArray(raw?.allowedGroups) ? raw.allowedGroups : [],
    pendingPairings: Array.isArray(raw?.pendingPairings) ? raw.pendingPairings : [],
  };
}

export function pruneExpiredPairings(access, nowMs = Date.now()) {
  return {
    ...access,
    pendingPairings: access.pendingPairings.filter((p) => Date.parse(p.expiresAt) > nowMs),
  };
}

export function isUserAllowed(access, userId) {
  const id = String(userId);
  return access.allowedUsers.some((u) => String(u.userId) === id);
}

export function isGroupAllowed(access, chatId) {
  const id = String(chatId);
  return access.allowedGroups.some((g) => String(g.chatId) === id);
}

function generatePairingCode(length = 6) {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += PAIRING_ALPHABET[bytes[i] % PAIRING_ALPHABET.length];
  }
  return out;
}

export async function issuePairingCode(home, user, { ttlMinutes = 10, maxPending = 10, nowMs = Date.now() } = {}) {
  const access = pruneExpiredPairings(await readAccess(home), nowMs);
  const userId = String(user.userId);
  const existing = access.pendingPairings.find((p) => String(p.userId) === userId);
  if (existing) {
    return { code: existing.code, expiresAt: existing.expiresAt, reused: true };
  }
  if (access.pendingPairings.length >= maxPending) {
    access.pendingPairings.shift();
  }
  let code = generatePairingCode(6);
  const used = new Set(access.pendingPairings.map((p) => p.code));
  while (used.has(code)) code = generatePairingCode(6);

  const entry = {
    code,
    userId,
    chatId: String(user.chatId ?? userId),
    username: user.username || undefined,
    firstName: user.firstName || undefined,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlMinutes * 60_000).toISOString(),
  };
  access.pendingPairings.push(entry);
  await writeJsonAtomic(join(home, "access.json"), access);
  return { code, expiresAt: entry.expiresAt, reused: false };
}

export async function approvePairingCode(home, rawCode, nowMs = Date.now()) {
  const code = String(rawCode ?? "").trim().toUpperCase();
  if (!code) throw new Error("code must be a non-empty string");
  const access = pruneExpiredPairings(await readAccess(home), nowMs);
  const idx = access.pendingPairings.findIndex((p) => p.code === code);
  if (idx < 0) throw new Error(`pairing code not found or expired: ${code}`);
  const [pending] = access.pendingPairings.splice(idx, 1);
  const user = upsertAllowedUser(access, {
    userId: pending.userId,
    chatId: pending.chatId,
    username: pending.username,
    firstName: pending.firstName,
  }, nowMs);
  await writeJsonAtomic(join(home, "access.json"), access);
  return user;
}

function upsertAllowedUser(access, info, nowMs = Date.now()) {
  const userId = String(info.userId);
  const existing = access.allowedUsers.find((u) => String(u.userId) === userId);
  const record = {
    userId,
    chatId: info.chatId ? String(info.chatId) : existing?.chatId || userId,
    username: info.username ?? existing?.username,
    firstName: info.firstName ?? existing?.firstName,
    addedAt: existing?.addedAt || new Date(nowMs).toISOString(),
  };
  if (existing) {
    Object.assign(existing, record);
  } else {
    access.allowedUsers.push(record);
  }
  return record;
}

export async function allowUser(home, info) {
  if (!info?.userId && info?.userId !== 0) throw new Error("user_id is required");
  const access = pruneExpiredPairings(await readAccess(home));
  const record = upsertAllowedUser(access, info);
  access.pendingPairings = access.pendingPairings.filter((p) => String(p.userId) !== String(info.userId));
  await writeJsonAtomic(join(home, "access.json"), access);
  return record;
}

export async function revokeUser(home, userId) {
  const id = String(userId ?? "").trim();
  if (!id) throw new Error("user_id is required");
  const access = pruneExpiredPairings(await readAccess(home));
  const before = access.allowedUsers.length;
  access.allowedUsers = access.allowedUsers.filter((u) => String(u.userId) !== id);
  await writeJsonAtomic(join(home, "access.json"), access);
  return access.allowedUsers.length < before;
}

export async function allowGroup(home, { chatId, title }) {
  const id = String(chatId ?? "").trim();
  if (!id) throw new Error("chat_id is required");
  const access = pruneExpiredPairings(await readAccess(home));
  const existing = access.allowedGroups.find((g) => String(g.chatId) === id);
  const record = {
    chatId: id,
    title: title ?? existing?.title,
    addedAt: existing?.addedAt || new Date().toISOString(),
  };
  if (existing) Object.assign(existing, record);
  else access.allowedGroups.push(record);
  await writeJsonAtomic(join(home, "access.json"), access);
  return record;
}

export async function revokeGroup(home, chatId) {
  const id = String(chatId ?? "").trim();
  if (!id) throw new Error("chat_id is required");
  const access = pruneExpiredPairings(await readAccess(home));
  const before = access.allowedGroups.length;
  access.allowedGroups = access.allowedGroups.filter((g) => String(g.chatId) !== id);
  await writeJsonAtomic(join(home, "access.json"), access);
  return access.allowedGroups.length < before;
}

// --- Poller offset & inbox ---

export async function readOffset(home) {
  const data = await readJson(join(home, "offset.json"), { nextUpdateId: 0 });
  return Number.isInteger(data?.nextUpdateId) && data.nextUpdateId > 0 ? data.nextUpdateId : 0;
}

export async function writeOffset(home, nextUpdateId) {
  await writeJsonAtomic(join(home, "offset.json"), { nextUpdateId, updatedAt: new Date().toISOString() });
}

export async function readCursor(home) {
  const data = await readJson(join(home, "cursor.json"), { lastReadId: 0 });
  return Number.isInteger(data?.lastReadId) && data.lastReadId > 0 ? data.lastReadId : 0;
}

export async function writeCursor(home, lastReadId) {
  await writeJsonAtomic(join(home, "cursor.json"), { lastReadId, updatedAt: new Date().toISOString() });
}

export async function writeLastOutbound(home, { chatId, kind = "message" }) {
  await writeJsonAtomic(join(home, "last-outbound.json"), {
    chatId: String(chatId),
    kind,
    ts: Date.now(),
    updatedAt: new Date().toISOString(),
  });
}

export async function readLastOutbound(home) {
  return readJson(join(home, "last-outbound.json"), null);
}

export async function appendInbox(home, entry) {
  await ensureDir(home, 0o700);
  const inboxPath = join(home, "inbox.jsonl");
  await appendFile(inboxPath, JSON.stringify(entry) + "\n", { mode: 0o600 });
  await chmod(inboxPath, 0o600).catch(() => {});
}

export async function readInbox(home, { sinceId = 0, chatId = "", limit = 20, unreadOnly = false } = {}) {
  const lastReadId = await readCursor(home);
  let raw = "";
  try {
    raw = await readFile(join(home, "inbox.jsonl"), "utf8");
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const all = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      all.push(JSON.parse(line));
    } catch {
      // Skip malformed line without losing the rest of the inbox.
    }
  }
  const unreadCount = all.filter((m) => (m.id ?? 0) > lastReadId).length;
  const minId = unreadOnly ? Math.max(sinceId, lastReadId) : sinceId;
  const chatFilter = chatId ? String(chatId) : "";
  const filtered = all.filter((m) => {
    if (minId > 0 && (m.id ?? 0) <= minId) return false;
    if (chatFilter && String(m.chatId) !== chatFilter) return false;
    return true;
  });
  const clampedLimit = Math.min(Math.max(positiveInt(limit, 20), 1), 200);
  const messages = filtered.slice(-clampedLimit);
  return { messages, total: all.length, unreadCount, lastReadId };
}

// --- Attachments ---

export function sanitizeFilename(rawName, fallbackExt = "") {
  const base = basename(String(rawName || "")).replace(/[\x00-\x1f\x7f]/g, "");
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .replace(/_+/g, "_")
    .slice(0, 120);
  const ext = extname(cleaned);
  if (cleaned) {
    if (!ext && fallbackExt) {
      const safeExt = fallbackExt.startsWith(".") ? fallbackExt : `.${fallbackExt}`;
      return `${cleaned.slice(0, 120 - safeExt.length)}${safeExt}`;
    }
    return cleaned;
  }
  const safeExt = fallbackExt ? (fallbackExt.startsWith(".") ? fallbackExt : `.${fallbackExt}`) : "";
  return `file${safeExt}`;
}

export async function resolveAttachmentPath(home, dateStr, messageId, rawFilename, fallbackExt = "") {
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : new Date().toISOString().slice(0, 10);
  const safeMsgId = String(messageId ?? "0").replace(/[^0-9a-zA-Z_-]/g, "") || "0";
  const attachmentsRoot = resolve(home, "attachments");
  const dayDir = resolve(attachmentsRoot, safeDate);
  await ensureDir(dayDir, 0o700);
  const filename = sanitizeFilename(rawFilename, fallbackExt);
  const candidate = resolve(dayDir, `${safeMsgId}-${filename}`);
  if (!candidate.startsWith(attachmentsRoot + sep)) {
    throw new Error("attachment path escapes attachments directory");
  }
  return candidate;
}

// --- Single-poller lock ---

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export async function acquirePollerLock(home) {
  await ensureDir(home, 0o700);
  const lockPath = join(home, "poller.lock");
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n";

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await open(lockPath, "wx", 0o600);
      try {
        await fh.writeFile(payload, "utf8");
      } finally {
        await fh.close();
      }
      let released = false;
      return {
        lockPath,
        release: async () => {
          if (released) return;
          released = true;
          try {
            const current = JSON.parse(await readFile(lockPath, "utf8"));
            if (current?.pid === process.pid) await unlink(lockPath);
          } catch {
            // Lock already removed or replaced.
          }
        },
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      let stale = false;
      try {
        const existing = JSON.parse(await readFile(lockPath, "utf8"));
        if (!isPidAlive(existing?.pid)) stale = true;
      } catch {
        // Corrupt or partially written lock: treat as stale only if older than 5s.
        try {
          const st = await stat(lockPath);
          if (Date.now() - st.mtimeMs > 5_000) stale = true;
        } catch {
          stale = true;
        }
      }
      if (!stale) return null;
      await unlink(lockPath).catch(() => {});
    }
  }
  return null;
}
