import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import * as store from "../lib/store.mjs";

const tmp = () => mkdtemp(join(tmpdir(), "tg-store-"));

test("loadToken respects env > .env > config.json and publicConfig strips botToken", async () => {
  const home = await tmp();
  await writeFile(join(home, "config.json"), JSON.stringify({ botToken: "111:from_config", dmPolicy: "allowlist" }));
  assert.equal(await store.loadToken(home, {}), "111:from_config");

  const cfg = await store.readConfig(home);
  assert.equal(cfg.dmPolicy, "allowlist");
  assert.equal(store.publicConfig(cfg).botToken, undefined);

  await writeFile(join(home, ".env"), '# comment\nTELEGRAM_BOT_TOKEN="222:from_dotenv"\n');
  assert.equal(await store.loadToken(home, {}), "222:from_dotenv");
  assert.equal(await store.loadToken(home, { TELEGRAM_BOT_TOKEN: "333:from_env" }), "333:from_env");
});

test("redactToken scrubs explicit token and bot-url token patterns", () => {
  const tok = "123456789:ABCdefGHIjklMNOpqrsTUVwxyz1234";
  const raw = `fetch failed for https://api.telegram.org/bot${tok}/getMe (token=${tok})`;
  const clean = store.redactToken(raw, tok);
  assert.ok(!clean.includes(tok));
  assert.ok(!clean.includes("ABCdefGHI"));
});

test("pairing lifecycle issues, reuses, approves, and rejects expired codes", async () => {
  const home = await tmp();
  const t0 = Date.parse("2026-01-01T00:00:00Z");

  const first = await store.issuePairingCode(home, { userId: "42", chatId: "42", username: "tester" }, { ttlMinutes: 5, nowMs: t0 });
  assert.equal(first.code.length, 6);
  assert.equal(first.reused, false);

  const second = await store.issuePairingCode(home, { userId: "42", chatId: "42" }, { ttlMinutes: 5, nowMs: t0 + 10_000 });
  assert.equal(second.code, first.code);
  assert.equal(second.reused, true);

  await assert.rejects(() => store.approvePairingCode(home, first.code, t0 + 6 * 60_000), /not found or expired/);

  const approved = await store.approvePairingCode(home, first.code.toLowerCase(), t0 + 60_000);
  assert.equal(approved.userId, "42");
  assert.equal(approved.username, "tester");

  const access = await store.readAccess(home);
  assert.equal(store.isUserAllowed(access, "42"), true);
  assert.equal(access.pendingPairings.length, 0);

  assert.equal(await store.revokeUser(home, "42"), true);
  assert.equal(store.isUserAllowed(await store.readAccess(home), "42"), false);
});

test("group allowlist add and revoke", async () => {
  const home = await tmp();
  await store.allowGroup(home, { chatId: "-100123", title: "Ops" });
  assert.equal(store.isGroupAllowed(await store.readAccess(home), "-100123"), true);
  assert.equal(await store.revokeGroup(home, "-100123"), true);
  assert.equal(store.isGroupAllowed(await store.readAccess(home), "-100123"), false);
});

test("inbox append, filter, cursor, and malformed line tolerance", async () => {
  const home = await tmp();
  await store.appendInbox(home, { id: 10, chatId: "1", text: "first" });
  await store.appendInbox(home, { id: 11, chatId: "2", text: "second" });
  await writeFile(join(home, "inbox.jsonl"), (await readFile(join(home, "inbox.jsonl"), "utf8")) + "not-json\n");
  await store.appendInbox(home, { id: 12, chatId: "1", text: "third" });

  const all = await store.readInbox(home);
  assert.equal(all.total, 3);
  assert.equal(all.unreadCount, 3);

  const chat1 = await store.readInbox(home, { chatId: "1" });
  assert.deepEqual(chat1.messages.map((m) => m.id), [10, 12]);

  await store.writeCursor(home, 11);
  const unread = await store.readInbox(home, { unreadOnly: true });
  assert.equal(unread.unreadCount, 1);
  assert.deepEqual(unread.messages.map((m) => m.id), [12]);
});

test("sanitizeFilename and resolveAttachmentPath block traversal", async () => {
  const home = await tmp();
  assert.equal(store.sanitizeFilename("../../etc/passwd"), "passwd");
  assert.equal(store.sanitizeFilename("...hidden", ".png"), "hidden.png");
  assert.equal(store.sanitizeFilename("", ".jpg"), "file.jpg");

  const resolved = await store.resolveAttachmentPath(home, "2026-12-06", 99, "../../../secret.pdf");
  assert.ok(resolved.startsWith(join(home, "attachments") + sep));
  assert.ok(resolved.endsWith("99-secret.pdf"));
});

test("poller lock prevents duplicate live owners and recovers stale locks", async () => {
  const home = await tmp();
  const lock1 = await store.acquirePollerLock(home);
  assert.ok(lock1);

  const lock2 = await store.acquirePollerLock(home);
  assert.equal(lock2, null);

  await lock1.release();

  // Write a stale lock pointing at an impossible PID.
  const lockPath = join(home, "poller.lock");
  await writeFile(lockPath, JSON.stringify({ pid: 99999999, startedAt: new Date().toISOString() }), { mode: 0o600 });
  const lock3 = await store.acquirePollerLock(home);
  assert.ok(lock3);
  const mode = (await stat(lockPath)).mode & 0o777;
  assert.equal(mode, 0o600);
  await lock3.release();
});
