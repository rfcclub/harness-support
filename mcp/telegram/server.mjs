#!/usr/bin/env node
// Shared Telegram MCP server: one zero-dependency stdio server every harness
// can load. Provides bidirectional Telegram text, photo, and file messaging,
// pairing/allowlist access control, durable inbox storage, and optional wake
// notifications or wake commands. Node 20+.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { downloadTelegramFileToDisk, readUploadFile } from "./lib/media.mjs";
import { createPoller, formatWakeText } from "./lib/poller.mjs";
import {
  allowGroup,
  allowUser,
  approvePairingCode,
  loadToken,
  pruneExpiredPairings,
  publicConfig,
  readAccess,
  readConfig,
  readInbox,
  redactToken,
  revokeGroup,
  revokeUser,
  telegramHome,
  writeCursor,
  writeLastOutbound,
} from "./lib/store.mjs";
import {
  createTelegramApi,
  MEDIA_METHOD_MAP,
  splitText,
  TELEGRAM_MAX_CAPTION,
  TELEGRAM_MAX_TEXT,
} from "./lib/telegram-api.mjs";

const VERSION = "0.1.0";
const home = telegramHome();
const apiBase = process.env.TELEGRAM_API_BASE || "https://api.telegram.org";
const pollEnabled = process.env.TELEGRAM_POLL !== "0" && process.env.TELEGRAM_POLL !== "false";
const wakeMethod = (process.env.TELEGRAM_WAKE_METHOD || "").trim();

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const textResult = (value) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
});

function parseWakeArgv() {
  try {
    const raw = JSON.parse(process.env.TELEGRAM_WAKE_ARGV || "null");
    return Array.isArray(raw) && raw.length > 0 && raw.every((x) => typeof x === "string") ? raw : null;
  } catch {
    return null;
  }
}

const wakeArgv = parseWakeArgv();

function runWakeCommand(argv, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      env: { ...process.env, TELEGRAM_HOME: home },
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, 15_000);
    timer.unref?.();
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`wake command exited ${code}: ${stderr.trim().slice(0, 300)}`));
    });
    child.stdin.end(JSON.stringify(payload) + "\n");
  });
}

let cachedToken = "";
let cachedApi = null;
let cachedBot = null;
let poller = null;

async function getApi({ required = true } = {}) {
  const token = await loadToken(home);
  if (!token) {
    if (required) {
      throw new Error(`Telegram bot token is not configured. Set TELEGRAM_BOT_TOKEN or write TELEGRAM_BOT_TOKEN=<token> to ${home}/.env`);
    }
    return null;
  }
  if (!cachedApi || token !== cachedToken) {
    cachedToken = token;
    cachedApi = createTelegramApi({ token, baseUrl: apiBase });
    cachedBot = null;
    if (poller) {
      const oldPoller = poller;
      poller = null;
      await oldPoller.stop();
    }
    if (pollEnabled) {
      poller = createPoller({ api: cachedApi, home, onMessage: onIncomingMessage });
      poller.start();
    }
  }
  return cachedApi;
}

function normalizeChatId(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  throw new Error("chat_id is required");
}

function requirePositiveInt(raw, name) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

async function sendMediaHelper({ kind, args }) {
  const api = await getApi();
  const cfg = await readConfig(home);
  const chat_id = normalizeChatId(args.chat_id);
  const filePath = typeof args.file_path === "string" ? args.file_path.trim() : "";
  const remoteMedia = typeof args[kind] === "string"
    ? args[kind].trim()
    : typeof args.media === "string"
      ? args.media.trim()
      : "";

  if (!filePath && !remoteMedia) {
    throw new Error(`provide either file_path or ${kind} (URL or Telegram file_id)`);
  }
  if (filePath && remoteMedia) {
    throw new Error(`provide only one of file_path or ${kind}, not both`);
  }

  let file = null;
  if (filePath) {
    file = await readUploadFile(filePath, {
      maxBytes: cfg.maxUploadBytes,
      allowedRoots: cfg.allowedSendRoots,
      overrideFilename: typeof args.filename === "string" ? args.filename.trim() : "",
    });
  }

  const captionText = typeof args.caption === "string" ? args.caption : "";
  const captionChunks = captionText ? splitText(captionText, TELEGRAM_MAX_CAPTION) : [""];
  const firstCaption = captionChunks[0] || undefined;

  const sent = await api.sendMedia({
    kind,
    chat_id,
    file,
    remoteMedia: remoteMedia || undefined,
    caption: firstCaption,
    parse_mode: args.parse_mode,
    reply_to_message_id: args.reply_to_message_id,
    message_thread_id: args.message_thread_id,
    has_spoiler: args.has_spoiler,
    disable_notification: args.disable_notification,
  });

  const followUpIds = [];
  if (captionChunks.length > 1) {
    const remainder = splitText(captionChunks.slice(1).join(""), TELEGRAM_MAX_TEXT);
    for (const chunk of remainder) {
      const extra = await api.sendMessage({
        chat_id,
        text: chunk,
        parse_mode: args.parse_mode,
        message_thread_id: args.message_thread_id,
        disable_notification: args.disable_notification,
      });
      followUpIds.push(extra.message_id);
    }
  }

  await writeLastOutbound(home, { chatId: chat_id, kind }).catch(() => {});

  return textResult({
    ok: true,
    kind,
    chat_id,
    message_id: sent.message_id,
    follow_up_message_ids: followUpIds.length > 0 ? followUpIds : undefined,
    uploaded_file: file ? { filename: file.filename, sizeBytes: file.sizeBytes, contentType: file.contentType } : undefined,
  });
}

const chatIdSchema = {
  description: "Target Telegram chat ID (user ID for DM or negative chat ID for group)",
  oneOf: [{ type: "string", minLength: 1 }, { type: "number" }],
};

const tools = {
  telegram_status: {
    description: "Get Telegram bot connectivity, poller status, inbox unread counts, access lists, and pending pairing codes",
    inputSchema: { type: "object", properties: {} },
    run: async () => {
      const cfg = await readConfig(home);
      const access = pruneExpiredPairings(await readAccess(home));
      const inbox = await readInbox(home, { limit: 1 });
      const api = await getApi({ required: false });
      let bot = cachedBot;
      let botError = null;
      if (api && !bot) {
        try {
          bot = await api.getMe();
          cachedBot = bot;
        } catch (err) {
          botError = String(err?.message ?? err);
        }
      }
      return textResult({
        configured: Boolean(api),
        home,
        bot: bot ? { id: bot.id, username: bot.username, first_name: bot.first_name } : null,
        botError,
        poller: poller ? poller.status() : { running: false, lockHeld: false },
        inbox: { total: inbox.total, unreadCount: inbox.unreadCount, lastReadId: inbox.lastReadId },
        access,
        config: publicConfig(cfg),
      });
    },
  },

  telegram_inbox: {
    description: "Read incoming Telegram messages (including downloaded photo/file attachment paths) from the local inbox",
    inputSchema: {
      type: "object",
      properties: {
        since_id: { type: "integer", minimum: 0, description: "Return only messages with id > since_id" },
        chat_id: chatIdSchema,
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of messages to return (default 20)" },
        unread_only: { type: "boolean", description: "Only return messages newer than the read cursor" },
        mark_read: { type: "boolean", description: "Advance the read cursor to the newest returned message" },
      },
    },
    run: async (args) => {
      const res = await readInbox(home, {
        sinceId: Number(args.since_id || 0),
        chatId: args.chat_id !== undefined && args.chat_id !== null ? String(args.chat_id) : "",
        limit: args.limit,
        unreadOnly: args.unread_only === true,
      });
      let newCursor = res.lastReadId;
      if (args.mark_read === true && res.messages.length > 0) {
        const newestId = res.messages.at(-1)?.id || 0;
        if (newestId > res.lastReadId) {
          await writeCursor(home, newestId);
          newCursor = newestId;
        }
      }
      return textResult({ ...res, lastReadId: newCursor });
    },
  },

  telegram_send_message: {
    description: "Send a text message to a Telegram chat; long texts are split automatically at 4096-character boundaries",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: chatIdSchema,
        text: { type: "string", minLength: 1, description: "Message text to send" },
        parse_mode: { type: "string", enum: ["HTML", "Markdown", "MarkdownV2"] },
        reply_to_message_id: { type: "integer", minimum: 1 },
        message_thread_id: { type: "integer", minimum: 1 },
        disable_notification: { type: "boolean" },
      },
      required: ["chat_id", "text"],
    },
    run: async (args) => {
      const api = await getApi();
      const chat_id = normalizeChatId(args.chat_id);
      if (typeof args.text !== "string" || !args.text.trim()) {
        throw new Error("text must be a non-empty string");
      }
      const chunks = splitText(args.text, TELEGRAM_MAX_TEXT);
      const sentIds = [];
      for (let i = 0; i < chunks.length; i++) {
        const res = await api.sendMessage({
          chat_id,
          text: chunks[i],
          parse_mode: args.parse_mode,
          reply_to_message_id: i === 0 ? args.reply_to_message_id : undefined,
          message_thread_id: args.message_thread_id,
          disable_notification: args.disable_notification,
        });
        sentIds.push(res.message_id);
      }
      await writeLastOutbound(home, { chatId: chat_id, kind: "message" }).catch(() => {});
      return textResult({
        ok: true,
        chat_id,
        message_id: sentIds[0],
        message_ids: sentIds,
        chunks: sentIds.length,
      });
    },
  },

  telegram_send_photo: {
    description: "Send a photo to a Telegram chat from a local file_path (uploaded via multipart/form-data) or a remote URL/file_id",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: chatIdSchema,
        file_path: { type: "string", minLength: 1, description: "Local path to an image file" },
        photo: { type: "string", minLength: 1, description: "Remote image URL or Telegram file_id" },
        filename: { type: "string", minLength: 1, description: "Optional upload filename override" },
        caption: { type: "string", description: "Optional photo caption (auto-continues as text if over 1024 chars)" },
        parse_mode: { type: "string", enum: ["HTML", "Markdown", "MarkdownV2"] },
        reply_to_message_id: { type: "integer", minimum: 1 },
        message_thread_id: { type: "integer", minimum: 1 },
        has_spoiler: { type: "boolean" },
        disable_notification: { type: "boolean" },
      },
      required: ["chat_id"],
    },
    run: (args) => sendMediaHelper({ kind: "photo", args }),
  },

  telegram_send_document: {
    description: "Send any file or uncompressed image to a Telegram chat from a local file_path or a remote URL/file_id",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: chatIdSchema,
        file_path: { type: "string", minLength: 1, description: "Local path to the file to upload" },
        document: { type: "string", minLength: 1, description: "Remote file URL or Telegram file_id" },
        filename: { type: "string", minLength: 1, description: "Optional filename presented to the recipient" },
        caption: { type: "string", description: "Optional caption" },
        parse_mode: { type: "string", enum: ["HTML", "Markdown", "MarkdownV2"] },
        reply_to_message_id: { type: "integer", minimum: 1 },
        message_thread_id: { type: "integer", minimum: 1 },
        disable_notification: { type: "boolean" },
      },
      required: ["chat_id"],
    },
    run: (args) => sendMediaHelper({ kind: "document", args }),
  },

  telegram_send_media: {
    description: "Send audio, voice, video, animation, photo, or document from a local file_path or remote URL/file_id",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: chatIdSchema,
        kind: { type: "string", enum: Object.keys(MEDIA_METHOD_MAP) },
        file_path: { type: "string", minLength: 1 },
        media: { type: "string", minLength: 1, description: "Remote media URL or Telegram file_id" },
        filename: { type: "string", minLength: 1 },
        caption: { type: "string" },
        parse_mode: { type: "string", enum: ["HTML", "Markdown", "MarkdownV2"] },
        reply_to_message_id: { type: "integer", minimum: 1 },
        message_thread_id: { type: "integer", minimum: 1 },
        has_spoiler: { type: "boolean" },
        disable_notification: { type: "boolean" },
      },
      required: ["chat_id", "kind"],
    },
    run: (args) => {
      if (!MEDIA_METHOD_MAP[args.kind]) throw new Error(`unsupported media kind: ${args.kind}`);
      return sendMediaHelper({ kind: args.kind, args });
    },
  },

  telegram_edit_message: {
    description: "Edit the text of a previously sent Telegram message",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: chatIdSchema,
        message_id: { type: "integer", minimum: 1 },
        text: { type: "string", minLength: 1 },
        parse_mode: { type: "string", enum: ["HTML", "Markdown", "MarkdownV2"] },
      },
      required: ["chat_id", "message_id", "text"],
    },
    run: async (args) => {
      const api = await getApi();
      const chat_id = normalizeChatId(args.chat_id);
      const message_id = requirePositiveInt(args.message_id, "message_id");
      if (typeof args.text !== "string" || !args.text.trim()) throw new Error("text must be non-empty");
      await api.editMessageText({ chat_id, message_id, text: args.text, parse_mode: args.parse_mode });
      return textResult({ ok: true, chat_id, message_id });
    },
  },

  telegram_delete_message: {
    description: "Delete a Telegram message by chat_id and message_id",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: chatIdSchema,
        message_id: { type: "integer", minimum: 1 },
      },
      required: ["chat_id", "message_id"],
    },
    run: async (args) => {
      const api = await getApi();
      const chat_id = normalizeChatId(args.chat_id);
      const message_id = requirePositiveInt(args.message_id, "message_id");
      await api.deleteMessage({ chat_id, message_id });
      return textResult({ ok: true, chat_id, message_id });
    },
  },

  telegram_react: {
    description: "Set or clear an emoji reaction on a Telegram message",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: chatIdSchema,
        message_id: { type: "integer", minimum: 1 },
        emoji: { type: "string", description: "Emoji to set (omit or pass empty string to clear reaction)" },
        is_big: { type: "boolean" },
      },
      required: ["chat_id", "message_id"],
    },
    run: async (args) => {
      const api = await getApi();
      const chat_id = normalizeChatId(args.chat_id);
      const message_id = requirePositiveInt(args.message_id, "message_id");
      const emoji = typeof args.emoji === "string" ? args.emoji.trim() : "";
      await api.setMessageReaction({ chat_id, message_id, emoji, is_big: args.is_big });
      return textResult({ ok: true, chat_id, message_id, emoji: emoji || null });
    },
  },

  telegram_send_chat_action: {
    description: "Broadcast a temporary chat action (such as typing, upload_photo, or upload_document)",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: chatIdSchema,
        action: {
          type: "string",
          enum: ["typing", "upload_photo", "record_video", "upload_video", "record_voice", "upload_voice", "upload_document"],
        },
        message_thread_id: { type: "integer", minimum: 1 },
      },
      required: ["chat_id"],
    },
    run: async (args) => {
      const api = await getApi();
      const chat_id = normalizeChatId(args.chat_id);
      const action = args.action || "typing";
      await api.sendChatAction({ chat_id, action, message_thread_id: args.message_thread_id });
      return textResult({ ok: true, chat_id, action });
    },
  },

  telegram_download_file: {
    description: "Download a Telegram file by file_id into the local attachments directory",
    inputSchema: {
      type: "object",
      properties: {
        file_id: { type: "string", minLength: 1 },
        filename: { type: "string", minLength: 1, description: "Optional preferred filename" },
      },
      required: ["file_id"],
    },
    run: async (args) => {
      const api = await getApi();
      const cfg = await readConfig(home);
      if (typeof args.file_id !== "string" || !args.file_id.trim()) {
        throw new Error("file_id must be a non-empty string");
      }
      const saved = await downloadTelegramFileToDisk({
        api,
        home,
        fileId: args.file_id.trim(),
        filename: typeof args.filename === "string" ? args.filename.trim() : "",
        maxBytes: cfg.maxDownloadBytes,
      });
      return textResult({ ok: true, ...saved });
    },
  },

  telegram_pair_approve: {
    description: "Approve a pending 6-character Telegram pairing code (only run after terminal operator confirmation)",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", minLength: 1, description: "6-character pairing code shown to the Telegram user" },
      },
      required: ["code"],
    },
    run: async (args) => {
      const user = await approvePairingCode(home, args.code);
      let notified = false;
      const api = await getApi({ required: false });
      if (api && user.chatId) {
        try {
          await api.sendMessage({ chat_id: user.chatId, text: "Connected. Your Telegram account is now paired." });
          notified = true;
        } catch {
          notified = false;
        }
      }
      return textResult({ ok: true, approved: user, notified });
    },
  },

  telegram_access: {
    description: "List or modify allowed Telegram users and groups (only run after terminal operator confirmation)",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "allow_user", "revoke_user", "allow_group", "revoke_group"] },
        user_id: { oneOf: [{ type: "string", minLength: 1 }, { type: "number" }] },
        chat_id: chatIdSchema,
        username: { type: "string" },
        first_name: { type: "string" },
        title: { type: "string" },
      },
      required: ["action"],
    },
    run: async (args) => {
      switch (args.action) {
        case "list":
          return textResult(pruneExpiredPairings(await readAccess(home)));
        case "allow_user":
          return textResult({
            ok: true,
            user: await allowUser(home, {
              userId: args.user_id,
              chatId: args.chat_id,
              username: args.username,
              firstName: args.first_name,
            }),
          });
        case "revoke_user":
          return textResult({ ok: true, removed: await revokeUser(home, args.user_id) });
        case "allow_group":
          return textResult({ ok: true, group: await allowGroup(home, { chatId: args.chat_id, title: args.title }) });
        case "revoke_group":
          return textResult({ ok: true, removed: await revokeGroup(home, args.chat_id) });
        default:
          throw new Error(`unsupported action: ${args.action}`);
      }
    },
  },
};

async function onIncomingMessage(entry) {
  const payload = { text: formatWakeText(entry), message: entry };
  if (wakeMethod) {
    send({ jsonrpc: "2.0", method: wakeMethod, params: payload });
  }
  if (wakeArgv) {
    await runWakeCommand(wakeArgv, payload);
  }
}

async function maybeStartPoller() {
  if (!pollEnabled || poller) return;
  await getApi({ required: false });
}

async function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => id !== undefined && send({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => id !== undefined && send({ jsonrpc: "2.0", id, error: { code, message } });

  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "telegram", version: VERSION },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: Object.entries(tools).map(([name, t]) => ({
          name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });
    case "tools/call": {
      const tool = tools[params?.name];
      if (!tool) return fail(-32602, `unknown tool: ${params?.name}`);
      try {
        return reply(await tool.run(params?.arguments ?? {}));
      } catch (err) {
        const safeMsg = redactToken(String(err?.message ?? err), cachedToken);
        return reply({ ...textResult(safeMsg), isError: true });
      }
    }
    default:
      if (method?.startsWith("notifications/")) return;
      return fail(-32601, `method not found: ${method}`);
  }
}

let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (poller) await poller.stop();
  process.exit(code);
}

process.on("SIGINT", () => { shutdown(0); });
process.on("SIGTERM", () => { shutdown(0); });

maybeStartPoller().catch((err) => {
  process.stderr.write(`[telegram-mcp] startup poller check failed: ${redactToken(err?.message ?? err, cachedToken)}\n`);
});

const inFlight = new Set();
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
  }
  const p = handle(msg).catch((err) => {
    process.stderr.write(`[telegram-mcp] ${redactToken(err?.message ?? err, cachedToken)}\n`);
  }).finally(() => {
    inFlight.delete(p);
  });
  inFlight.add(p);
});
rl.on("close", async () => {
  await Promise.allSettled([...inFlight]);
  await shutdown(0);
});
