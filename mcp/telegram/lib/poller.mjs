// Long-polling worker for incoming Telegram updates.
// Enforces a single-poller lock, access/pairing gates, media download,
// durable inbox persistence, and wake callbacks.
import { downloadMessageMedia } from "./media.mjs";
import {
  acquirePollerLock,
  appendInbox,
  isGroupAllowed,
  isUserAllowed,
  issuePairingCode,
  readAccess,
  readConfig,
  readOffset,
  writeOffset,
} from "./store.mjs";

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function formatSender(from) {
  if (!from) return "unknown";
  if (from.username) return `@${from.username}`;
  const full = [from.firstName, from.lastName].filter(Boolean).join(" ").trim();
  return full || `user:${from.id}`;
}

export function formatWakeText(entry) {
  const sender = formatSender(entry.from);
  const where = entry.chatType === "private" ? `chat_id=${entry.chatId}` : `group="${entry.chatTitle || entry.chatId}" chat_id=${entry.chatId}`;
  const header = `[telegram from ${sender} (${where}, message_id=${entry.messageId}${entry.edited ? ", edited" : ""})]`;
  const lines = [header];
  if (entry.replyToMessageId) lines.push(`(reply to message_id=${entry.replyToMessageId})`);
  if (entry.text) lines.push(entry.text);
  for (const att of entry.attachments || []) {
    if (att.path) {
      const kb = att.sizeBytes ? `, ${Math.max(1, Math.round(att.sizeBytes / 1024))} KB` : "";
      lines.push(`Attachment [${att.kind}]: ${att.path} (${att.mimeType || "application/octet-stream"}${kb})`);
    } else if (att.skippedReason) {
      lines.push(`Attachment [${att.kind}]: skipped (${att.skippedReason})`);
    } else if (att.error) {
      lines.push(`Attachment [${att.kind}]: download failed (${att.error})`);
    }
  }
  if (!entry.text && (!entry.attachments || entry.attachments.length === 0)) {
    lines.push("(non-text update)");
  }
  lines.push(`(Reply using telegram_send_message / telegram_send_photo / telegram_send_document with chat_id="${entry.chatId}")`);
  return lines.join("\n");
}

export function createPoller({
  api,
  home,
  onMessage = async () => {},
  onCallbackQuery = null,
  lockRetryMs = 5_000,
  log = (msg) => process.stderr.write(`[telegram-mcp] ${msg}\n`),
}) {
  let controller = null;
  let loopPromise = null;
  let lock = null;
  let state = { running: false, lockHeld: false, lastPollAt: null, lastError: null, receivedCount: 0 };

  async function handleCallback(cq) {
    if (typeof onCallbackQuery !== "function") return;
    const msg = cq?.message;
    const chat = msg?.chat;
    const from = cq?.from;
    if (!chat || !from || from.is_bot) return;

    const cfg = await readConfig(home);
    const access = await readAccess(home);
    const chatType = chat.type || "private";
    const userId = String(from.id);
    const chatId = String(chat.id);
    const allowedUser = isUserAllowed(access, userId);

    if (chatType === "private") {
      if (cfg.dmPolicy === "disabled" || !allowedUser) return;
    } else if (chatType === "group" || chatType === "supergroup") {
      if (cfg.groupPolicy !== "allowlist" || !isGroupAllowed(access, chatId) || !allowedUser) return;
    } else {
      return;
    }

    try {
      await onCallbackQuery({
        id: String(cq.id),
        data: String(cq.data || ""),
        chatId,
        chatType,
        messageId: msg.message_id || null,
        from: {
          id: userId,
          username: from.username || null,
          firstName: from.first_name || null,
          lastName: from.last_name || null,
        },
      });
    } catch (err) {
      log(`callback_query handler failed: ${err?.message ?? err}`);
    }
  }

  async function handleUpdate(update, signal) {
    if (update.callback_query) {
      await handleCallback(update.callback_query);
      return;
    }
    const isEdited = Boolean(update.edited_message);
    const msg = update.message || update.edited_message;
    if (!msg || !msg.chat || !msg.from || msg.from.is_bot) return;

    const cfg = await readConfig(home);
    const access = await readAccess(home);
    const chatType = msg.chat.type || "private";
    const userId = String(msg.from.id);
    const chatId = String(msg.chat.id);
    const allowedUser = isUserAllowed(access, userId);

    if (chatType === "private") {
      if (cfg.dmPolicy === "disabled") return;
      if (!allowedUser) {
        if (cfg.dmPolicy === "pairing" && !isEdited) {
          const issued = await issuePairingCode(
            home,
            {
              userId,
              chatId,
              username: msg.from.username,
              firstName: msg.from.first_name,
            },
            { ttlMinutes: cfg.pairingTtlMinutes, maxPending: cfg.maxPendingPairings },
          );
          try {
            await api.sendMessage(
              {
                chat_id: chatId,
                text: [
                  `Pairing required. Your code is: ${issued.code}`,
                  `Ask the terminal operator to approve it with telegram_pair_approve.`,
                  `Expires in ${cfg.pairingTtlMinutes} minutes.`,
                ].join("\n"),
              },
              { signal },
            );
          } catch (err) {
            log(`failed to send pairing code: ${err?.message ?? err}`);
          }
        }
        return;
      }
    } else if (chatType === "group" || chatType === "supergroup") {
      if (cfg.groupPolicy !== "allowlist") return;
      if (!isGroupAllowed(access, chatId) || !allowedUser) return;
    } else {
      return;
    }

    const attachments = await downloadMessageMedia({
      api,
      home,
      message: msg,
      maxBytes: cfg.maxDownloadBytes,
      signal,
    });

    const entry = {
      id: update.update_id,
      updateId: update.update_id,
      messageId: msg.message_id,
      chatId,
      chatType,
      chatTitle: msg.chat.title || null,
      messageThreadId: msg.message_thread_id || null,
      from: {
        id: userId,
        username: msg.from.username || null,
        firstName: msg.from.first_name || null,
        lastName: msg.from.last_name || null,
      },
      date: msg.date ? new Date(msg.date * 1000).toISOString() : new Date().toISOString(),
      edited: isEdited,
      text: msg.text || msg.caption || "",
      replyToMessageId: msg.reply_to_message?.message_id || null,
      mediaGroupId: msg.media_group_id || null,
      attachments,
    };

    await appendInbox(home, entry);
    state.receivedCount += 1;

    try {
      await onMessage(entry);
    } catch (err) {
      log(`wake callback failed: ${err?.message ?? err}`);
    }
  }

  async function runLoop(signal) {
    let backoffMs = 1_000;
    try {
      while (!signal.aborted) {
        if (!lock) {
          lock = await acquirePollerLock(home);
          state.lockHeld = Boolean(lock);
          if (!lock) {
            await sleep(lockRetryMs, signal);
            continue;
          }
        }

        const cfg = await readConfig(home);
        let nextUpdateId = await readOffset(home);
        try {
          const updates = await api.getUpdates(
            {
              offset: nextUpdateId,
              timeout: cfg.pollTimeoutSec,
              allowedUpdates: typeof onCallbackQuery === "function"
                ? ["message", "edited_message", "callback_query"]
                : ["message", "edited_message"],
            },
            { signal },
          );
          state.lastPollAt = new Date().toISOString();
          state.lastError = null;
          backoffMs = 1_000;

          if (Array.isArray(updates)) {
            for (const update of updates) {
              if (signal.aborted) break;
              try {
                await handleUpdate(update, signal);
              } catch (err) {
                log(`update ${update?.update_id} failed: ${err?.message ?? err}`);
              }
              if (Number.isInteger(update?.update_id)) {
                nextUpdateId = Math.max(nextUpdateId, update.update_id + 1);
                await writeOffset(home, nextUpdateId);
              }
            }
          }
        } catch (err) {
          if (signal.aborted) break;
          state.lastError = String(err?.message ?? err);
          let waitMs = backoffMs;
          if (err?.retryAfter > 0) {
            waitMs = (err.retryAfter + 1) * 1000;
          } else if (err?.errorCode === 409) {
            waitMs = 10_000;
          } else {
            backoffMs = Math.min(backoffMs * 2, 30_000);
          }
          log(`poll error: ${state.lastError}; retrying in ${Math.round(waitMs / 1000)}s`);
          await sleep(waitMs, signal);
        }
      }
    } finally {
      if (lock) {
        await lock.release();
        lock = null;
      }
      state.running = false;
      state.lockHeld = false;
    }
  }

  return {
    start() {
      if (state.running) return;
      controller = new AbortController();
      state.running = true;
      loopPromise = runLoop(controller.signal);
    },
    async stop() {
      if (!controller) return;
      controller.abort();
      await loopPromise?.catch(() => {});
      controller = null;
      loopPromise = null;
    },
    status() {
      return { ...state };
    },
  };
}
