// Inbound media extraction/download and outbound local file validation for Telegram.
import { chmod, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, extname, sep } from "node:path";
import { resolveAttachmentPath } from "./store.mjs";

const EXT_TO_MIME = Object.freeze({
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".xml": "application/xml",
  ".html": "text/html",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".tgs": "application/x-tgsticker",
});

const MIME_TO_EXT = Object.freeze({
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
  "text/csv": ".csv",
  "application/zip": ".zip",
  "audio/mpeg": ".mp3",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/wav": ".wav",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
});

export function guessMimeType(filename) {
  const ext = extname(String(filename || "")).toLowerCase();
  return EXT_TO_MIME[ext] || "application/octet-stream";
}

export function guessExtFromMime(mimeType) {
  const base = String(mimeType || "").split(";")[0].trim().toLowerCase();
  return MIME_TO_EXT[base] || "";
}

export function extractMediaDescriptors(message, maxBytes = 20 * 1024 * 1024) {
  if (!message || typeof message !== "object") return [];
  const items = [];

  if (Array.isArray(message.photo) && message.photo.length > 0) {
    // Prefer the highest-resolution photo within maxBytes; fall back to largest overall.
    const sorted = [...message.photo].sort((a, b) => {
      const areaDiff = (a.width || 0) * (a.height || 0) - (b.width || 0) * (b.height || 0);
      return areaDiff !== 0 ? areaDiff : (a.file_size || 0) - (b.file_size || 0);
    });
    const within = sorted.filter((p) => !p.file_size || p.file_size <= maxBytes);
    const chosen = within.at(-1) || sorted.at(-1);
    items.push({
      kind: "photo",
      fileId: chosen.file_id,
      fileUniqueId: chosen.file_unique_id,
      filename: "photo.jpg",
      mimeType: "image/jpeg",
      sizeBytes: chosen.file_size || null,
      width: chosen.width || null,
      height: chosen.height || null,
    });
  }

  if (message.animation) {
    const a = message.animation;
    items.push({
      kind: "animation",
      fileId: a.file_id,
      fileUniqueId: a.file_unique_id,
      filename: a.file_name || `animation${guessExtFromMime(a.mime_type) || ".mp4"}`,
      mimeType: a.mime_type || "video/mp4",
      sizeBytes: a.file_size || null,
      width: a.width || null,
      height: a.height || null,
      duration: a.duration || null,
    });
  } else if (message.document) {
    const d = message.document;
    items.push({
      kind: "document",
      fileId: d.file_id,
      fileUniqueId: d.file_unique_id,
      filename: d.file_name || `document${guessExtFromMime(d.mime_type)}`,
      mimeType: d.mime_type || guessMimeType(d.file_name),
      sizeBytes: d.file_size || null,
    });
  }

  if (message.audio) {
    const a = message.audio;
    items.push({
      kind: "audio",
      fileId: a.file_id,
      fileUniqueId: a.file_unique_id,
      filename: a.file_name || `audio${guessExtFromMime(a.mime_type) || ".mp3"}`,
      mimeType: a.mime_type || "audio/mpeg",
      sizeBytes: a.file_size || null,
      duration: a.duration || null,
      title: a.title || undefined,
    });
  }

  if (message.voice) {
    const v = message.voice;
    items.push({
      kind: "voice",
      fileId: v.file_id,
      fileUniqueId: v.file_unique_id,
      filename: `voice${guessExtFromMime(v.mime_type) || ".ogg"}`,
      mimeType: v.mime_type || "audio/ogg",
      sizeBytes: v.file_size || null,
      duration: v.duration || null,
    });
  }

  if (message.video) {
    const v = message.video;
    items.push({
      kind: "video",
      fileId: v.file_id,
      fileUniqueId: v.file_unique_id,
      filename: v.file_name || `video${guessExtFromMime(v.mime_type) || ".mp4"}`,
      mimeType: v.mime_type || "video/mp4",
      sizeBytes: v.file_size || null,
      width: v.width || null,
      height: v.height || null,
      duration: v.duration || null,
    });
  }

  if (message.video_note) {
    const v = message.video_note;
    items.push({
      kind: "video_note",
      fileId: v.file_id,
      fileUniqueId: v.file_unique_id,
      filename: "video_note.mp4",
      mimeType: "video/mp4",
      sizeBytes: v.file_size || null,
      duration: v.duration || null,
    });
  }

  if (message.sticker) {
    const s = message.sticker;
    const ext = s.is_video ? ".webm" : s.is_animated ? ".tgs" : ".webp";
    items.push({
      kind: "sticker",
      fileId: s.file_id,
      fileUniqueId: s.file_unique_id,
      filename: `sticker${ext}`,
      mimeType: guessMimeType(`sticker${ext}`),
      sizeBytes: s.file_size || null,
      emoji: s.emoji || undefined,
    });
  }

  return items;
}

export async function downloadTelegramFileToDisk({
  api,
  home,
  fileId,
  filename,
  mimeType = "",
  dateStr = new Date().toISOString().slice(0, 10),
  messageId = `dl-${Date.now()}`,
  maxBytes = 20 * 1024 * 1024,
  signal,
}) {
  const fileInfo = await api.getFile({ file_id: fileId }, { signal });
  if (!fileInfo?.file_path) {
    throw new Error("Telegram getFile returned no file_path");
  }
  if (fileInfo.file_size && fileInfo.file_size > maxBytes) {
    throw new Error(`file size ${fileInfo.file_size} exceeds download limit ${maxBytes}`);
  }
  const downloaded = await api.downloadFile(fileInfo.file_path, { maxBytes, signal });
  const remoteExt = extname(fileInfo.file_path);
  const fallbackExt = remoteExt || guessExtFromMime(mimeType || downloaded.contentType);
  const localPath = await resolveAttachmentPath(home, dateStr, messageId, filename || basename(fileInfo.file_path), fallbackExt);
  await writeFile(localPath, downloaded.buffer, { mode: 0o600 });
  await chmod(localPath, 0o600).catch(() => {});
  return {
    path: localPath,
    filename: basename(localPath),
    mimeType: mimeType || downloaded.contentType,
    sizeBytes: downloaded.sizeBytes,
    remoteFilePath: fileInfo.file_path,
  };
}

export async function downloadMessageMedia({ api, home, message, maxBytes = 20 * 1024 * 1024, signal }) {
  const descriptors = extractMediaDescriptors(message, maxBytes);
  if (descriptors.length === 0) return [];
  const dateStr = message.date ? new Date(message.date * 1000).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
  const attachments = [];

  for (const desc of descriptors) {
    if (desc.sizeBytes && desc.sizeBytes > maxBytes) {
      attachments.push({
        ...desc,
        path: null,
        skippedReason: `exceeds_size_limit (${desc.sizeBytes} > ${maxBytes})`,
      });
      continue;
    }
    try {
      const saved = await downloadTelegramFileToDisk({
        api,
        home,
        fileId: desc.fileId,
        filename: desc.filename,
        mimeType: desc.mimeType,
        dateStr,
        messageId: message.message_id,
        maxBytes,
        signal,
      });
      attachments.push({
        kind: desc.kind,
        fileId: desc.fileId,
        path: saved.path,
        filename: saved.filename,
        mimeType: saved.mimeType,
        sizeBytes: saved.sizeBytes,
        width: desc.width ?? undefined,
        height: desc.height ?? undefined,
        duration: desc.duration ?? undefined,
        emoji: desc.emoji ?? undefined,
        title: desc.title ?? undefined,
      });
    } catch (err) {
      attachments.push({
        ...desc,
        path: null,
        error: String(err?.message ?? err),
      });
    }
  }
  return attachments;
}

export async function readUploadFile(rawFilePath, { maxBytes = 50 * 1024 * 1024, allowedRoots = [], overrideFilename = "" } = {}) {
  if (typeof rawFilePath !== "string" || !rawFilePath.trim()) {
    throw new Error("file_path must be a non-empty string");
  }
  let resolved;
  try {
    resolved = await realpath(rawFilePath);
  } catch (err) {
    throw new Error(`cannot access file_path: ${err?.code || err?.message}`);
  }
  if (allowedRoots.length > 0) {
    const resolvedRoots = await Promise.all(allowedRoots.map((r) => realpath(r).catch(() => r)));
    const ok = resolvedRoots.some((root) => resolved === root || resolved.startsWith(root + sep));
    if (!ok) throw new Error("file_path is outside allowedSendRoots");
  }
  const st = await stat(resolved);
  if (!st.isFile()) throw new Error("file_path must point to a regular file");
  if (st.size === 0) throw new Error("file is empty");
  if (st.size > maxBytes) throw new Error(`file size ${st.size} exceeds upload limit ${maxBytes}`);
  const buffer = await readFile(resolved);
  const filename = (overrideFilename && basename(overrideFilename)) || basename(resolved);
  const contentType = guessMimeType(filename);
  return { buffer, filename, contentType, sizeBytes: buffer.byteLength, resolvedPath: resolved };
}
