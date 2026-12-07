import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createTelegramApi, splitText } from "../lib/telegram-api.mjs";

const TEST_TOKEN = "123456789:TEST_SECRET_TOKEN_ABCDEF1234567890";

async function withMockServer(handler, fn) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("splitText respects boundaries and never splits UTF-16 surrogate pairs", () => {
  assert.deepEqual(splitText("hello", 10), ["hello"]);
  assert.deepEqual(splitText("alpha\n\nbeta\n\ngamma", 10), ["alpha\n\n", "beta\n\n", "gamma"]);

  // Each fire emoji is 2 UTF-16 code units. A maxLen of 5 would cut mid-surrogate if unhandled.
  const emojis = "🔥🔥🔥🔥🔥";
  const parts = splitText(emojis, 5);
  assert.equal(parts.join(""), emojis);
  for (const p of parts) {
    assert.ok(p.length <= 5);
    assert.equal(p.length % 2, 0);
  }
});

test("createTelegramApi handles JSON calls, multipart uploads, downloads, limits, and token redaction", async () => {
  const seen = [];
  await withMockServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    seen.push({ method: req.method, url: req.url, contentType: req.headers["content-type"], body });

    if (req.url === `/bot${TEST_TOKEN}/sendPhoto`) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { message_id: 77 } }));
      return;
    }
    if (req.url === `/bot${TEST_TOKEN}/sendMessage`) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error_code: 400, description: `bad chat for bot${TEST_TOKEN}` }));
      return;
    }
    if (req.url === `/file/bot${TEST_TOKEN}/photos/test.jpg`) {
      res.writeHead(200, { "Content-Type": "image/jpeg" });
      res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      return;
    }
    if (req.url === `/file/bot${TEST_TOKEN}/docs/huge.bin`) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.write(Buffer.alloc(1024, 1));
      res.write(Buffer.alloc(1024, 2));
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  }, async (baseUrl) => {
    const api = createTelegramApi({ token: TEST_TOKEN, baseUrl });

    const photoRes = await api.sendMedia({
      kind: "photo",
      chat_id: "100",
      file: { buffer: Buffer.from("fake-png"), filename: "shot.png", contentType: "image/png" },
      caption: "check this",
    });
    assert.equal(photoRes.message_id, 77);
    const multipartReq = seen[0];
    assert.match(multipartReq.contentType, /^multipart\/form-data; boundary=/);
    const rawMultipart = multipartReq.body.toString("utf8");
    assert.match(rawMultipart, /name="photo"; filename="shot\.png"/);
    assert.match(rawMultipart, /fake-png/);
    assert.match(rawMultipart, /check this/);

    // Token must be redacted from API errors.
    await assert.rejects(
      () => api.sendMessage({ chat_id: "bad", text: "hi" }),
      (err) => {
        assert.ok(!err.message.includes(TEST_TOKEN));
        assert.equal(err.errorCode, 400);
        return true;
      },
    );

    // Download happy path + traversal rejection + streaming size cap.
    const dl = await api.downloadFile("photos/test.jpg", { maxBytes: 100 });
    assert.deepEqual(dl.buffer, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    assert.equal(dl.contentType, "image/jpeg");

    await assert.rejects(() => api.downloadFile("../etc/passwd"), /invalid Telegram file_path/);
    await assert.rejects(() => api.downloadFile("docs/huge.bin", { maxBytes: 512 }), /exceeds download limit/);
    api.close();
  });
});

test("createTelegramApi does not stall sendMessage behind an in-flight getUpdates long-poll", async () => {
  let releasePoll = null;
  let pollStarted = null;
  const pollStartedPromise = new Promise((resolve) => {
    pollStarted = resolve;
  });

  await withMockServer(async (req, res) => {
    for await (const _ of req) {
      // drain
    }
    if (req.url === `/bot${TEST_TOKEN}/getUpdates`) {
      pollStarted();
      await new Promise((resolve) => {
        releasePoll = resolve;
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: [] }));
      return;
    }
    if (req.url === `/bot${TEST_TOKEN}/sendMessage`) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { message_id: 99 } }));
      return;
    }
    res.writeHead(404);
    res.end();
  }, async (baseUrl) => {
    const api = createTelegramApi({ token: TEST_TOKEN, baseUrl });
    try {
      const pollPromise = api.getUpdates({ offset: 1, timeout: 10 });
      await pollStartedPromise;

      const t0 = Date.now();
      const sent = await api.sendMessage({ chat_id: "100", text: "fast" });
      const elapsed = Date.now() - t0;
      assert.equal(sent.message_id, 99);
      assert.ok(elapsed < 1000, `sendMessage stalled behind getUpdates (${elapsed}ms)`);

      releasePoll();
      const updates = await pollPromise;
      assert.deepEqual(updates, []);
    } finally {
      releasePoll?.();
      api.close();
    }
  });
});
