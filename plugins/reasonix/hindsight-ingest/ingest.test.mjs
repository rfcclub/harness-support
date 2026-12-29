import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { buildRecord, ingestTurn } from "./ingest.mjs";

const env = { HINDSIGHT_BANK_ID: "bank-1", HINDSIGHT_INGEST_URL: "" };
const turn = { sessionId: "s1", cwd: "/w", prompt: "hi", response: "yo" };

test("record defaults the harness to reasonix and carries the bank", () => {
  const r = buildRecord(turn, env);
  assert.equal(r.harness, "reasonix");
  assert.equal(r.bank_id, "bank-1");
  assert.equal(r.response, "yo");
});

test("record needs a bank and some text", () => {
  assert.throws(() => buildRecord(turn, {}));
  assert.throws(() => buildRecord({ sessionId: "s" }, env));
});

test("a turn is posted once with the token", async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      seen.push({ auth: req.headers.authorization, body: JSON.parse(b) });
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/ingest`;
  const r = await ingestTurn(turn, { ...env, HINDSIGHT_INGEST_URL: url, HINDSIGHT_API_TOKEN: "t" });
  server.close();
  assert.equal(r.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].auth, "Bearer t");
  assert.equal(seen[0].body.prompt, "hi");
});

test("failures are reported, never thrown", async () => {
  assert.equal((await ingestTurn(turn, env)).ok, false);
  const bad = async () => ({ ok: false, status: 500 });
  const r = await ingestTurn(turn, { ...env, HINDSIGHT_INGEST_URL: "http://x" }, bad);
  assert.deepEqual(r, { ok: false, reason: "http 500" });
  const boom = async () => { throw new Error("down"); };
  assert.equal((await ingestTurn(turn, { ...env, HINDSIGHT_INGEST_URL: "http://x" }, boom)).reason, "down");
});
