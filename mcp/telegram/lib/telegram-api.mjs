// Thin Telegram Bot API client over Node 20+ native fetch, FormData, and Blob.
// Zero dependencies. Always redacts the bot token from thrown error messages.
import dns from "node:dns";
import { redactToken } from "./store.mjs";

// Avoid slow IPv6 connect fallbacks on networks without IPv6 routing.
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {
  // Ignore if unsupported by runtime.
}

export const TELEGRAM_MAX_TEXT = 4096;
export const TELEGRAM_MAX_CAPTION = 1024;

export const MEDIA_METHOD_MAP = Object.freeze({
  photo: { method: "sendPhoto", field: "photo" },
  document: { method: "sendDocument", field: "document" },
  audio: { method: "sendAudio", field: "audio" },
  voice: { method: "sendVoice", field: "voice" },
  video: { method: "sendVideo", field: "video" },
  animation: { method: "sendAnimation", field: "animation" },
});

export class TelegramApiError extends Error {
  constructor(message, { status = 0, errorCode = 0, retryAfter = 0 } = {}) {
    super(message);
    this.name = "TelegramApiError";
    this.status = status;
    this.errorCode = errorCode;
    this.retryAfter = retryAfter;
  }
}

export function splitText(text, maxLen = TELEGRAM_MAX_TEXT) {
  const input = String(text ?? "");
  if (input.length <= maxLen) return [input];
  const chunks = [];
  let remaining = input;
  while (remaining.length > maxLen) {
    let cut = maxLen;
    // Prefer paragraph, then line, then space boundary in the back half of the chunk.
    const half = Math.floor(maxLen / 2);
    const para = remaining.lastIndexOf("\n\n", maxLen);
    const line = remaining.lastIndexOf("\n", maxLen);
    const space = remaining.lastIndexOf(" ", maxLen);
    if (para >= half) cut = para + 2;
    else if (line >= half) cut = line + 1;
    else if (space >= half) cut = space + 1;

    // Never split a UTF-16 surrogate pair across chunk boundaries.
    const lastCode = remaining.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff && cut > 1) {
      cut -= 1;
    }

    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

function combineSignals(signal, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  let timedOut = false;

  const onAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  }
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    },
  };
}

export function createTelegramApi({
  token,
  baseUrl = "https://api.telegram.org",
  fetchImpl = globalThis.fetch,
  defaultTimeoutMs = 45_000,
}) {
  if (!token) throw new Error("Telegram bot token is required");
  const normalizedBase = baseUrl.replace(/\/+$/, "");

  async function parseTelegramResponse(res, method) {
    const raw = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Non-JSON response (e.g. proxy error page)
    }
    if (!res.ok || !parsed?.ok) {
      const desc = parsed?.description || raw.slice(0, 300) || `HTTP ${res.status}`;
      const errorCode = Number(parsed?.error_code || res.status || 0);
      const retryAfter = Number(parsed?.parameters?.retry_after || 0);
      throw new TelegramApiError(
        redactToken(`Telegram ${method} failed (${errorCode}): ${desc}`, token),
        { status: res.status, errorCode, retryAfter },
      );
    }
    return parsed.result;
  }

  async function call(method, params = {}, { signal, timeoutMs = defaultTimeoutMs, headers: extraHeaders } = {}) {
    const url = `${normalizedBase}/bot${token}/${method}`;
    const body = {};
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) body[k] = v;
    }
    const req = combineSignals(signal, timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(extraHeaders || {}) },
        body: JSON.stringify(body),
        signal: req.signal,
      });
      return await parseTelegramResponse(res, method);
    } catch (err) {
      if (err instanceof TelegramApiError) throw err;
      if (req.didTimeout()) throw new TelegramApiError(`Telegram ${method} timed out after ${timeoutMs}ms`);
      if (signal?.aborted) throw err;
      throw new TelegramApiError(redactToken(`Telegram ${method} error: ${err?.message ?? err}`, token));
    } finally {
      req.cleanup();
    }
  }

  async function callMultipart(method, fields = {}, files = {}, { signal, timeoutMs = Math.max(defaultTimeoutMs, 120_000) } = {}) {
    const url = `${normalizedBase}/bot${token}/${method}`;
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null) continue;
      form.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    }
    for (const [fieldName, file] of Object.entries(files)) {
      if (!file) continue;
      const blob = new Blob([file.buffer], { type: file.contentType || "application/octet-stream" });
      form.append(fieldName, blob, file.filename || "file");
    }
    const req = combineSignals(signal, timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        body: form,
        signal: req.signal,
      });
      return await parseTelegramResponse(res, method);
    } catch (err) {
      if (err instanceof TelegramApiError) throw err;
      if (req.didTimeout()) throw new TelegramApiError(`Telegram ${method} timed out after ${timeoutMs}ms`);
      if (signal?.aborted) throw err;
      throw new TelegramApiError(redactToken(`Telegram ${method} error: ${err?.message ?? err}`, token));
    } finally {
      req.cleanup();
    }
  }

  async function downloadFile(remoteFilePath, { maxBytes = 20 * 1024 * 1024, signal, timeoutMs = 60_000 } = {}) {
    const cleanPath = String(remoteFilePath || "").replace(/^\/+/, "");
    if (!cleanPath || cleanPath.split("/").some((seg) => seg === ".." || seg === ".")) {
      throw new TelegramApiError("invalid Telegram file_path");
    }
    const encodedPath = cleanPath.split("/").map(encodeURIComponent).join("/");
    const url = `${normalizedBase}/file/bot${token}/${encodedPath}`;
    const req = combineSignals(signal, timeoutMs);
    try {
      const res = await fetchImpl(url, { method: "GET", signal: req.signal });
      if (!res.ok) {
        throw new TelegramApiError(`Telegram file download failed (HTTP ${res.status})`, { status: res.status });
      }
      const headerLen = Number(res.headers?.get?.("content-length") || 0);
      if (headerLen > maxBytes) {
        await res.body?.cancel?.().catch(() => {});
        throw new TelegramApiError(`file size ${headerLen} exceeds download limit ${maxBytes}`);
      }
      const contentType = res.headers?.get?.("content-type") || "application/octet-stream";
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new TelegramApiError(`file stream exceeds download limit ${maxBytes}`);
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
        const buffer = Buffer.concat(chunks, total);
        return { buffer, contentType, sizeBytes: buffer.byteLength };
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.byteLength > maxBytes) {
        throw new TelegramApiError(`file size ${buffer.byteLength} exceeds download limit ${maxBytes}`);
      }
      return { buffer, contentType, sizeBytes: buffer.byteLength };
    } catch (err) {
      if (err instanceof TelegramApiError) throw err;
      if (req.didTimeout()) throw new TelegramApiError(`Telegram file download timed out after ${timeoutMs}ms`);
      if (signal?.aborted) throw err;
      throw new TelegramApiError(redactToken(`Telegram file download error: ${err?.message ?? err}`, token));
    } finally {
      req.cleanup();
    }
  }

  function buildReplyParams(replyToMessageId) {
    if (!replyToMessageId) return undefined;
    return { message_id: Number(replyToMessageId) };
  }

  return {
    call,
    callMultipart,
    downloadFile,
    getMe: (opts) => call("getMe", {}, opts),
    getUpdates: ({ offset, timeout = 25, limit = 100, allowedUpdates } = {}, opts = {}) =>
      call(
        "getUpdates",
        {
          offset: offset > 0 ? offset : undefined,
          timeout,
          limit,
          allowed_updates: allowedUpdates,
        },
        {
          ...opts,
          // Keep long-poll off the shared keep-alive socket pool so outbound
          // sendMessage / sendMedia calls never stall behind getUpdates.
          headers: { Connection: "close", ...(opts.headers || {}) },
          timeoutMs: opts.timeoutMs ?? (timeout + 15) * 1000,
        },
      ),
    getFile: ({ file_id }, opts) => call("getFile", { file_id }, opts),
    sendMessage: ({ chat_id, text, parse_mode, reply_to_message_id, message_thread_id, disable_notification }, opts) =>
      call(
        "sendMessage",
        {
          chat_id,
          text,
          parse_mode,
          reply_parameters: buildReplyParams(reply_to_message_id),
          message_thread_id,
          disable_notification,
        },
        opts,
      ),
    editMessageText: ({ chat_id, message_id, text, parse_mode }, opts) =>
      call("editMessageText", { chat_id, message_id: Number(message_id), text, parse_mode }, opts),
    deleteMessage: ({ chat_id, message_id }, opts) =>
      call("deleteMessage", { chat_id, message_id: Number(message_id) }, opts),
    setMessageReaction: ({ chat_id, message_id, emoji, is_big }, opts) =>
      call(
        "setMessageReaction",
        {
          chat_id,
          message_id: Number(message_id),
          reaction: emoji ? [{ type: "emoji", emoji }] : [],
          is_big: is_big === true ? true : undefined,
        },
        opts,
      ),
    sendChatAction: ({ chat_id, action = "typing", message_thread_id }, opts) =>
      call("sendChatAction", { chat_id, action, message_thread_id }, opts),
    setMyCommands: ({ commands, scope, language_code }, opts) =>
      call("setMyCommands", { commands, scope, language_code }, opts),
    deleteMyCommands: ({ scope, language_code } = {}, opts) =>
      call("deleteMyCommands", { scope, language_code }, opts),
    setChatMenuButton: ({ chat_id, menu_button }, opts) =>
      call("setChatMenuButton", { chat_id, menu_button }, opts),
    sendMedia: ({ kind, chat_id, file, remoteMedia, caption, parse_mode, reply_to_message_id, message_thread_id, has_spoiler, disable_notification }, opts) => {
      const mapping = MEDIA_METHOD_MAP[kind];
      if (!mapping) throw new Error(`unsupported media kind: ${kind}`);
      const fields = {
        chat_id,
        caption,
        parse_mode,
        reply_parameters: buildReplyParams(reply_to_message_id),
        message_thread_id,
        has_spoiler: has_spoiler === true && (kind === "photo" || kind === "video" || kind === "animation") ? true : undefined,
        disable_notification,
      };
      if (file) {
        return callMultipart(mapping.method, fields, { [mapping.field]: file }, opts);
      }
      return call(mapping.method, { ...fields, [mapping.field]: remoteMedia }, opts);
    },
  };
}
