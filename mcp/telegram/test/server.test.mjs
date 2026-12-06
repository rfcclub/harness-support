import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "server.mjs");
const TEST_TOKEN = "987654321:MOCK_BOT_TOKEN_FOR_TESTS_123456";

function startMcp(env = {}) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const messages = [];
  const waiters = [];
  let buf = "";
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      messages.push(msg);
      for (const w of [...waiters]) {
        if (w.match(msg)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(msg);
        }
      }
    }
  });
  const waitFor = (match, ms = 5000) => new Promise((resolve, reject) => {
    const found = messages.find(match);
    if (found) return resolve(found);
    const t = setTimeout(() => reject(new Error(`timed out waiting for message; stderr=${stderr}`)), ms);
    waiters.push({ match, resolve: (m) => { clearTimeout(t); resolve(m); } });
  });
  let nextId = 1;
  const call = async (method, params) => {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return waitFor((m) => m.id === id);
  };
  const tool = async (name, args = {}) => {
    const res = await call("tools/call", { name, arguments: args });
    const raw = res.result?.content?.[0]?.text;
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* plain error string */ }
    return { ...res.result, text: raw, json: parsed };
  };
  const stop = () => new Promise((resolve) => {
    child.once("exit", resolve);
    child.stdin.end();
  });
  return { call, tool, messages, waitFor, stop, getStderr: () => stderr };
}

function createMockTelegram() {
  const pendingUpdates = [];
  const calls = [];
  const files = new Map();
  let nextMsgId = 500;

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks);
    const prefix = `/bot${TEST_TOKEN}/`;
    const filePrefix = `/file/bot${TEST_TOKEN}/`;

    if (req.url.startsWith(filePrefix)) {
      const rel = decodeURIComponent(req.url.slice(filePrefix.length));
      const entry = files.get(rel);
      if (!entry) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "Content-Type": entry.contentType });
      res.end(entry.buffer);
      return;
    }

    if (!req.url.startsWith(prefix)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }));
      return;
    }

    const method = req.url.slice(prefix.length);
    const ct = req.headers["content-type"] || "";
    const parsedBody = ct.includes("application/json") && rawBody.length > 0 ? JSON.parse(rawBody.toString("utf8")) : null;
    calls.push({ method, contentType: ct, body: parsedBody, rawBody });

    const ok = (result) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result }));
    };

    if (method === "getMe") return ok({ id: 999, is_bot: true, first_name: "TestBot", username: "test_mcp_bot" });
    if (method === "getUpdates") {
      const offset = Number(parsedBody?.offset || 0);
      const batch = pendingUpdates.filter((u) => u.update_id >= offset);
      if (batch.length > 0) return ok(batch);
      // Short poll wait so test shuts down promptly.
      setTimeout(() => {
        const later = pendingUpdates.filter((u) => u.update_id >= offset);
        ok(later);
      }, 40);
      return;
    }
    if (method === "getFile") {
      const fid = parsedBody?.file_id;
      const hit = [...files.entries()].find(([, v]) => v.fileId === fid);
      if (!hit) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error_code: 400, description: "file not found" }));
        return;
      }
      return ok({ file_id: fid, file_path: hit[0], file_size: hit[1].buffer.byteLength });
    }
    if (["sendMessage", "sendPhoto", "sendDocument", "sendAudio", "sendVoice", "sendVideo", "sendAnimation"].includes(method)) {
      return ok({ message_id: nextMsgId++ });
    }
    if (["editMessageText", "deleteMessage", "setMessageReaction", "sendChatAction"].includes(method)) {
      return ok(true);
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error_code: 404, description: `unknown method ${method}` }));
  });

  return {
    server,
    calls,
    pushUpdate: (u) => pendingUpdates.push(u),
    addFile: (remotePath, { fileId, buffer, contentType }) => files.set(remotePath, { fileId, buffer, contentType }),
    start: async () => {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

const tmp = () => mkdtemp(join(tmpdir(), "tg-mcp-"));

test("initialize, tools/list, and unconfigured status work without a bot token", async () => {
  const home = await tmp();
  const s = startMcp({ TELEGRAM_HOME: home, TELEGRAM_BOT_TOKEN: "" });
  const init = await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  assert.equal(init.result.serverInfo.name, "telegram");
  assert.deepEqual(init.result.capabilities, { tools: {} });

  const list = await s.call("tools/list", {});
  const names = list.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "telegram_access",
    "telegram_delete_message",
    "telegram_download_file",
    "telegram_edit_message",
    "telegram_inbox",
    "telegram_pair_approve",
    "telegram_react",
    "telegram_send_chat_action",
    "telegram_send_document",
    "telegram_send_media",
    "telegram_send_message",
    "telegram_send_photo",
    "telegram_status",
  ]);

  const st = await s.tool("telegram_status");
  assert.equal(st.json.configured, false);
  assert.equal((await s.call("nope", {})).error.code, -32601);
  assert.equal((await s.call("tools/call", { name: "nope", arguments: {} })).error.code, -32602);
  await s.stop();
});

test("end-to-end pairing, inbound photo & document download, wake method/argv, and outbound media uploads", async () => {
  const home = await tmp();
  const wakeOutFile = join(home, "wake-captured.jsonl");
  const mock = createMockTelegram();
  const baseUrl = await mock.start();

  const photoBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
  const pdfBytes = Buffer.from("%PDF-1.4\nhello document\n%%EOF\n");
  mock.addFile("photos/img_42.jpg", { fileId: "photo_big_1", buffer: photoBytes, contentType: "image/jpeg" });
  mock.addFile("documents/report.pdf", { fileId: "doc_pdf_1", buffer: pdfBytes, contentType: "application/pdf" });

  await writeFile(join(home, ".env"), `TELEGRAM_BOT_TOKEN=${TEST_TOKEN}\n`, { mode: 0o600 });
  await writeFile(join(home, "config.json"), JSON.stringify({ pollTimeoutSec: 1 }));

  const wakeScript = `import { appendFileSync, readFileSync } from "node:fs"; appendFileSync(${JSON.stringify(wakeOutFile)}, readFileSync(0, "utf8"));`;
  const s = startMcp({
    TELEGRAM_HOME: home,
    TELEGRAM_API_BASE: baseUrl,
    TELEGRAM_WAKE_METHOD: "host/telegram",
    TELEGRAM_WAKE_ARGV: JSON.stringify([process.execPath, "-e", wakeScript]),
  });

  try {
    // 1. Unknown user sends DM -> triggers pairing code, does NOT enter inbox or wake.
    mock.pushUpdate({
      update_id: 100,
      message: {
        message_id: 1,
        date: 1765050000,
        chat: { id: 7001, type: "private" },
        from: { id: 7001, is_bot: false, first_name: "Operator", username: "operator" },
        text: "hi bot",
      },
    });

    // Wait until the bot replies with a pairing code.
    let pairingCode = "";
    for (let i = 0; i < 40; i++) {
      const sent = mock.calls.find((c) => c.method === "sendMessage" && String(c.body?.chat_id) === "7001");
      if (sent) {
        const m = sent.body.text.match(/Your code is:\s*([A-Z0-9]{6})/);
        if (m) { pairingCode = m[1]; break; }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(pairingCode.length, 6);
    assert.equal((await s.tool("telegram_inbox")).json.total, 0);

    // 2. Approve pairing code via terminal MCP tool.
    const approved = await s.tool("telegram_pair_approve", { code: pairingCode });
    assert.equal(approved.json.ok, true);
    assert.equal(approved.json.approved.userId, "7001");
    assert.equal(approved.json.notified, true);

    // 3. Approved user sends a photo with caption and a PDF document.
    mock.pushUpdate({
      update_id: 101,
      message: {
        message_id: 2,
        date: 1765050010,
        chat: { id: 7001, type: "private" },
        from: { id: 7001, is_bot: false, first_name: "Operator", username: "operator" },
        caption: "look at this screenshot",
        photo: [
          { file_id: "photo_small_1", file_unique_id: "s1", width: 90, height: 90, file_size: 4 },
          { file_id: "photo_big_1", file_unique_id: "b1", width: 1280, height: 720, file_size: photoBytes.byteLength },
        ],
      },
    });
    mock.pushUpdate({
      update_id: 102,
      message: {
        message_id: 3,
        date: 1765050020,
        chat: { id: 7001, type: "private" },
        from: { id: 7001, is_bot: false, first_name: "Operator", username: "operator" },
        caption: "quarterly report",
        document: {
          file_id: "doc_pdf_1",
          file_unique_id: "d1",
          file_name: "report.pdf",
          mime_type: "application/pdf",
          file_size: pdfBytes.byteLength,
        },
      },
    });

    const wake1 = await s.waitFor((m) => m.method === "host/telegram" && m.params?.message?.updateId === 101);
    const wake2 = await s.waitFor((m) => m.method === "host/telegram" && m.params?.message?.updateId === 102);

    assert.equal(wake1.params.message.attachments.length, 1);
    assert.equal(wake1.params.message.attachments[0].kind, "photo");
    assert.deepEqual(await readFile(wake1.params.message.attachments[0].path), photoBytes);
    assert.match(wake1.params.text, /Attachment \[photo\]:/);

    assert.equal(wake2.params.message.attachments.length, 1);
    assert.equal(wake2.params.message.attachments[0].kind, "document");
    assert.deepEqual(await readFile(wake2.params.message.attachments[0].path), pdfBytes);

    // Wait briefly for wake argv command output.
    let wakeLines = [];
    for (let i = 0; i < 30; i++) {
      try {
        wakeLines = (await readFile(wakeOutFile, "utf8")).trim().split("\n").filter(Boolean);
        if (wakeLines.length >= 2) break;
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(wakeLines.length, 2);

    // 4. Verify inbox unread_only + mark_read.
    const inbox1 = await s.tool("telegram_inbox", { unread_only: true, mark_read: true });
    assert.equal(inbox1.json.messages.length, 2);
    assert.equal(inbox1.json.lastReadId, 102);
    const inbox2 = await s.tool("telegram_inbox", { unread_only: true });
    assert.equal(inbox2.json.messages.length, 0);

    // 5. Outbound long text splits automatically (>4096 chars).
    const longText = "a".repeat(4500);
    const sentLong = await s.tool("telegram_send_message", { chat_id: "7001", text: longText });
    assert.equal(sentLong.json.ok, true);
    assert.equal(sentLong.json.chunks, 2);

    // 6. Outbound local photo with long caption (>1024 chars) uploads multipart + sends follow-up text.
    const uploadImg = join(home, "diagram.png");
    await writeFile(uploadImg, Buffer.from("PNG_DATA"));
    const sentPhoto = await s.tool("telegram_send_photo", {
      chat_id: "7001",
      file_path: uploadImg,
      caption: "x".repeat(1200),
    });
    assert.equal(sentPhoto.json.ok, true);
    assert.equal(sentPhoto.json.uploaded_file.filename, "diagram.png");
    assert.equal(sentPhoto.json.follow_up_message_ids.length, 1);

    // 7. Outbound local document with custom filename.
    const uploadDoc = join(home, "notes.txt");
    await writeFile(uploadDoc, "important notes");
    const sentDoc = await s.tool("telegram_send_document", {
      chat_id: "7001",
      file_path: uploadDoc,
      filename: "release-notes.txt",
      caption: "attached",
    });
    assert.equal(sentDoc.json.ok, true);
    assert.equal(sentDoc.json.uploaded_file.filename, "release-notes.txt");

    // 8. Reaction, edit, delete, download_file.
    assert.equal((await s.tool("telegram_react", { chat_id: "7001", message_id: 2, emoji: "👍" })).json.ok, true);
    assert.equal((await s.tool("telegram_edit_message", { chat_id: "7001", message_id: 500, text: "updated" })).json.ok, true);
    assert.equal((await s.tool("telegram_delete_message", { chat_id: "7001", message_id: 500 })).json.ok, true);
    const dlRes = await s.tool("telegram_download_file", { file_id: "doc_pdf_1", filename: "manual.pdf" });
    assert.equal(dlRes.json.ok, true);
    assert.deepEqual(await readFile(dlRes.json.path), pdfBytes);

    // 9. Status reports bot identity & running poller without leaking token.
    const st = await s.tool("telegram_status");
    assert.equal(st.json.configured, true);
    assert.equal(st.json.bot.username, "test_mcp_bot");
    assert.equal(st.json.poller.lockHeld, true);
    assert.ok(!st.text.includes(TEST_TOKEN));
  } finally {
    await s.stop();
    await mock.stop();
  }

  // Graceful shutdown must release poller.lock.
  await assert.rejects(() => stat(join(home, "poller.lock")), { code: "ENOENT" });
});

test("enforces group allowlist and upload restrictions (allowedSendRoots & maxUploadBytes)", async () => {
  const home = await tmp();
  const allowedDir = await tmp();
  const blockedDir = await tmp();
  const mock = createMockTelegram();
  const baseUrl = await mock.start();

  await writeFile(join(home, ".env"), `TELEGRAM_BOT_TOKEN=${TEST_TOKEN}\n`, { mode: 0o600 });
  await writeFile(join(home, "config.json"), JSON.stringify({
    pollTimeoutSec: 1,
    maxUploadBytes: 32,
    allowedSendRoots: [allowedDir],
  }));

  const s = startMcp({
    TELEGRAM_HOME: home,
    TELEGRAM_API_BASE: baseUrl,
    TELEGRAM_WAKE_METHOD: "host/telegram",
  });

  try {
    // Allow user 8001, but do not allow group -100999 yet.
    await s.tool("telegram_access", { action: "allow_user", user_id: "8001", username: "ops" });

    mock.pushUpdate({
      update_id: 200,
      message: {
        message_id: 10,
        date: 1765050100,
        chat: { id: -100999, type: "supergroup", title: "Ops Room" },
        from: { id: 8001, is_bot: false, username: "ops" },
        text: "blocked group message",
      },
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await s.tool("telegram_inbox")).json.total, 0);

    // Now allow the group and send another message.
    await s.tool("telegram_access", { action: "allow_group", chat_id: "-100999", title: "Ops Room" });
    mock.pushUpdate({
      update_id: 201,
      message: {
        message_id: 11,
        date: 1765050110,
        chat: { id: -100999, type: "supergroup", title: "Ops Room" },
        from: { id: 8001, is_bot: false, username: "ops" },
        text: "allowed group message",
      },
    });
    const wake = await s.waitFor((m) => m.method === "host/telegram" && m.params?.message?.updateId === 201);
    assert.equal(wake.params.message.chatTitle, "Ops Room");
    assert.equal(wake.params.message.text, "allowed group message");

    // Upload outside allowedSendRoots is rejected.
    const outsideFile = join(blockedDir, "secret.txt");
    await writeFile(outsideFile, "nope");
    const rOutside = await s.tool("telegram_send_document", { chat_id: "8001", file_path: outsideFile });
    assert.equal(rOutside.isError, true);
    assert.match(rOutside.text, /allowedSendRoots/);

    // Upload inside allowedSendRoots exceeding maxUploadBytes is rejected.
    const bigFile = join(allowedDir, "big.bin");
    await writeFile(bigFile, Buffer.alloc(64, 7));
    const rBig = await s.tool("telegram_send_document", { chat_id: "8001", file_path: bigFile });
    assert.equal(rBig.isError, true);
    assert.match(rBig.text, /exceeds upload limit/);

    // Small file inside allowedSendRoots succeeds.
    const okFile = join(allowedDir, "ok.txt");
    await writeFile(okFile, "ok");
    const rOk = await s.tool("telegram_send_document", { chat_id: "8001", file_path: okFile });
    assert.equal(rOk.json.ok, true);
  } finally {
    await s.stop();
    await mock.stop();
  }
});
