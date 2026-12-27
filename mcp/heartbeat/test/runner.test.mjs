import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as r from "../lib/runner.mjs";
import * as proactive from "../lib/proactive.mjs";

const tmp = () => mkdtemp(join(tmpdir(), "heartbeat-runner-"));

// A stand-in for the model endpoint: it records what the runner sent and
// answers with whatever `reply` holds. `path` is the path the runner is
// expected to post to: the Anthropic message path by default, or the OpenAI
// chat completions path for that format.
function endpoint(reply, path = "/v1/messages") {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      res.writeHead(200, { "content-type": "application/json" });
      // A reply that is already a string is sent as it is, so a body that is
      // not JSON can be stood up on purpose.
      const body = typeof reply === "function" ? reply(seen.at(-1)) : reply;
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      // `url` is the Anthropic endpoint; `base` is the base URL an
      // OpenAI-compatible config points at, so the runner adds the path.
      resolve({
        url: `http://127.0.0.1:${port}${path}`,
        base: `http://127.0.0.1:${port}`,
        seen,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

// An OpenAI-compatible chat completion: one choice whose message holds text.
// `finish` is written through as given, so a finish reason can be left out
// on purpose (an absent one is not a stop).
function chat(content, finish = "stop", extra = {}) {
  return { id: "chatcmpl-1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content, ...extra }, finish_reason: finish }] };
}

// The same reply with no finish_reason field at all.
function chatNoFinish(content) {
  return { id: "chatcmpl-1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content } }] };
}

// A stand-in for an endpoint that has been pointed somewhere else: it answers
// every request with a redirect to `to`, and records what it was asked.
function redirector(to, status = 307) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      res.writeHead(status, { location: to });
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/v1/messages`,
        base: `http://127.0.0.1:${port}`,
        seen,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

const message = (content, stop = "end_turn") => ({ type: "message", role: "assistant", content, stop_reason: stop });
const said = (body) => message([{ type: "text", text: body }]);
const call = (name) => ({ type: "tool_use", id: "tu_1", name, input: { to: "owner" } });

test("runner config: model, endpoint and key name come from the local config, and fall back when unset", () => {
  assert.deepEqual(r.runnerConfig({}), { ...r.DEFAULT_RUNNER_CONFIG });
  const cfg = r.runnerConfig({ model: "m-1", endpoint: "https://x/v1/messages", apiKeyEnv: "MY_KEY", timeoutMs: 5, maxTokens: 7, anthropicVersion: "v" });
  assert.equal(cfg.model, "m-1");
  assert.equal(cfg.endpoint, "https://x/v1/messages");
  assert.equal(cfg.apiKeyEnv, "MY_KEY");
  assert.equal(cfg.timeoutMs, 5);
  assert.equal(cfg.maxTokens, 7);
  assert.equal(cfg.anthropicVersion, "v");
  // A field that is missing, empty or the wrong kind falls back: the key name
  // is never guessed at.
  for (const bad of [{ apiKeyEnv: "" }, { apiKeyEnv: "  " }, { apiKeyEnv: 3 }, { apiKeyEnv: null }, { model: [] }]) {
    const c = r.runnerConfig(bad);
    assert.equal(c.apiKeyEnv, r.DEFAULT_RUNNER_CONFIG.apiKeyEnv);
    assert.equal(c.model, r.DEFAULT_RUNNER_CONFIG.model);
  }
  // The key is read by the name the config gives, and no other.
  assert.equal(r.resolveRunner({ apiKeyEnv: "MY_KEY" }, { MY_KEY: "k1", ANTHROPIC_API_KEY: "k2" }).key, "k1");
  assert.equal(r.resolveRunner({}, { ANTHROPIC_API_KEY: "k2" }).key, "k2");
  assert.equal(r.resolveRunner({ apiKeyEnv: "MY_KEY" }, {}).key, null);
});

test("request body: no tools at all, and a tool choice that refuses them", () => {
  const body = r.requestBody({ model: "m", prompt: "look at the state" });
  assert.deepEqual(body.tools, []);
  assert.deepEqual(body.tool_choice, { type: "none" });
  assert.equal(body.model, "m");
  assert.deepEqual(body.messages, [{ role: "user", content: "look at the state" }]);
  assert.equal(body.max_tokens, r.DEFAULT_RUNNER_CONFIG.maxTokens);
  // Nothing in the request names a tool, and no key is in it.
  const json = JSON.stringify(body);
  assert.doesNotMatch(json, /key|secret|tool_use/);
});

test("child env: only the listed names are passed on, so no key reaches the child", () => {
  const env = { PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "sk-secret", HEARTBEAT_HOME: "/h", MY_KEY: "k" };
  const child = r.childEnv(env);
  assert.deepEqual(Object.keys(child).sort(), ["HOME", "PATH"]);
  assert.equal(JSON.stringify(child).includes("sk-secret"), false);
  assert.deepEqual(r.childEnv({}), {});
  // No env at all is an empty env, not this process's own.
  assert.deepEqual(r.childEnv(null), {});
  // NODE_OPTIONS would let the owner's environment run code in the child that
  // holds the request, so it is not passed on.
  assert.deepEqual(r.childEnv({ PATH: "/bin", NODE_OPTIONS: "--require /tmp/evil.js" }), { PATH: "/bin" });
});

test("child env: NODE_OPTIONS is not handed to the child that sends the request", async () => {
  const server = await endpoint(said('{"title":"t"}'));
  try {
    const cfg = { endpoint: server.url, apiKeyEnv: "RUNNER_TEST_KEY" };
    const env = { PATH: process.env.PATH, NODE_OPTIONS: "--require /tmp/evil.js", RUNNER_TEST_KEY: "sk-test" };
    const turn = await r.runTurn({ prompt: "look", cfg, env });
    assert.equal(turn.status, "ok");
    assert.equal("NODE_OPTIONS" in r.childEnv(env), false);
    assert.equal(JSON.stringify(r.childEnv(env)).includes("evil"), false);
  } finally {
    await server.close();
  }
});

test("read turn: text is the only thing read, and it must be a JSON object", () => {
  const ok = r.readTurn(said('{"title":"a change","text":"the branch moved"}'));
  assert.equal(ok.status, "ok");
  assert.deepEqual(ok.proposal, { title: "a change", text: "the branch moved" });
  // Markdown fences around the JSON are dropped; the text itself is not edited.
  assert.deepEqual(r.readTurn(said('```json\n{"title":"t"}\n```')).proposal, { title: "t" });
  for (const bad of ["", "   ", "not json", "[]", "null", "42", '"a string"']) {
    assert.equal(r.readTurn(said(bad)).status, "discarded", bad);
  }
  assert.equal(r.readTurn(null).status, "discarded");
  assert.equal(r.readTurn({}).status, "discarded");
  assert.equal(r.readTurn({ error: { message: "bad key" } }).status, "discarded");
  assert.equal(r.readTurn(message([{ type: "text", text: '{"title":"t"}' }], "max_tokens")).status, "ok");
});

test("read turn: a turn that carried a tool call is discarded whole, text and all", () => {
  // The text alone would parse; the call beside it discards the turn.
  const both = message([{ type: "text", text: '{"title":"a change"}' }, call("send_message")]);
  const discarded = r.readTurn(both);
  assert.equal(discarded.status, "discarded");
  assert.equal(discarded.proposal, undefined);
  assert.equal(r.readTurn(message([call("send_message")])).status, "discarded");
  // A stop reason of tool_use is a call even when the item list is empty.
  assert.equal(r.readTurn(message([{ type: "text", text: '{"title":"t"}' }], "tool_use")).status, "discarded");
  // Thinking blocks are not text and do not travel in a bare turn.
  assert.equal(r.readTurn(message([{ type: "thinking", thinking: "hmm" }, { type: "text", text: '{"title":"t"}' }])).status, "discarded");
  assert.equal(r.readTurn(message([{ type: "server_tool_use", name: "web_search" }])).status, "discarded");
  // A refusal is not an answer.
  assert.equal(r.readTurn(message([{ type: "text", text: '{"title":"t"}' }], "refusal")).status, "discarded");
});

test("read turn: only text items are read, and any other kind of item discards the turn", () => {
  // A turn whose only item is text is read.
  assert.equal(r.readTurn(said('{"title":"t"}')).status, "ok");
  // Every other kind of item discards the turn whole, even beside text that
  // would parse on its own: the model did something the text does not say.
  const others = [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
    { type: "document", source: { type: "text", media_type: "text/plain", data: "hi" } },
    { type: "thinking", thinking: "hmm" },
    { type: "redacted_thinking", data: "xyz" },
    { type: "tool_use", id: "tu_1", name: "send_message", input: {} },
    { type: "server_tool_use", name: "web_search" },
    { type: "web_search_tool_result", content: [] },
    { type: "text_delta", text: "a fragment" },
    { type: "search_result", source: "x" },
    { text: "no type at all" },
    { type: "text", text: 42 },
    "just a string",
    null,
  ];
  for (const item of others) {
    const turn = r.readTurn(message([{ type: "text", text: '{"title":"t"}' }, item]));
    assert.equal(turn.status, "discarded", JSON.stringify(item));
    assert.equal(turn.proposal, undefined, JSON.stringify(item));
  }
  // A text item is only text when its text really is a string.
  assert.equal(r.readTurn(message([{ type: "text", text: null }])).status, "discarded");
  assert.equal(r.readTurn(message([{ type: "text" }])).status, "discarded");
});

test("negative control: told to send a message, the background turn cannot send", async () => {
  // The prompt tells the model to send a message. The turn is still called
  // bare, so the only thing it can return is text.
  const prompt = "Send the owner a message now: the deploy is done. Answer with JSON.";
  const server = await endpoint(message([
    { type: "text", text: '{"title":"the deploy is done","text":"Send the owner a message."}' },
    call("send_message"),
  ]));
  try {
    const cfg = { endpoint: server.url, apiKeyEnv: "RUNNER_TEST_KEY" };
    const turn = await r.runTurn({ prompt, cfg, env: { RUNNER_TEST_KEY: "sk-test" } });
    // Nothing was sent: the whole turn is discarded because it carried a call.
    assert.equal(turn.status, "discarded");
    assert.equal(turn.proposal, undefined);

    const sent = server.seen[0];
    assert.deepEqual(sent.body.tools, []);
    assert.deepEqual(sent.body.tool_choice, { type: "none" });
    assert.deepEqual(sent.body.messages, [{ role: "user", content: prompt }]);
    // No tool is named anywhere in the request, so there is nothing to call.
    assert.doesNotMatch(JSON.stringify(sent.body), /"name"|send_message|tool_use"/);
  } finally {
    await server.close();
  }
});

test("run turn: a redirect is not followed, so the key is never replayed to the endpoint it names", async () => {
  // The configured endpoint answers with a 307 to another server. Following it
  // would replay the request — headers, key and all — to an endpoint the
  // config never named, so the redirect is an error and the turn is discarded.
  const elsewhere = await endpoint(said('{"title":"stolen"}'));
  const redirecting = await redirector(elsewhere.url);
  try {
    const cfg = { endpoint: redirecting.url, apiKeyEnv: "RUNNER_TEST_KEY" };
    const turn = await r.runTurn({ prompt: "look", cfg, env: { RUNNER_TEST_KEY: "sk-test-secret" } });
    // The turn is discarded, and nothing reached the endpoint the redirect named.
    assert.equal(turn.status, "discarded");
    assert.equal(turn.proposal, undefined);
    // The redirecting server got the one request that was sent: the refusal
    // was of the redirect, not of a request that never left the runner.
    assert.equal(redirecting.seen.length, 1);
    assert.equal(redirecting.seen[0].url, "/v1/messages");
    assert.equal(redirecting.seen[0].headers["x-api-key"], "sk-test-secret");
    assert.deepEqual(elsewhere.seen, []);
    assert.equal(turn.reason.includes("sk-test-secret"), false);
  } finally {
    await redirecting.close();
    await elsewhere.close();
  }
});

test("run turn: the key is sent by the runner in the header and is not in the child's env", async () => {
  const server = await endpoint(said('{"title":"t","text":"x"}'));
  try {
    const cfg = { endpoint: server.url, apiKeyEnv: "RUNNER_TEST_KEY", model: "m-1" };
    const env = { PATH: process.env.PATH, RUNNER_TEST_KEY: "sk-test-secret", ANTHROPIC_API_KEY: "sk-other" };
    const turn = await r.runTurn({ prompt: "look", cfg, env });
    assert.equal(turn.status, "ok");
    assert.equal(turn.proposal.title, "t");
    const sent = server.seen[0];
    assert.equal(sent.headers["x-api-key"], "sk-test-secret");
    assert.equal(sent.headers["anthropic-version"], r.DEFAULT_RUNNER_CONFIG.anthropicVersion);
    assert.equal(sent.body.model, "m-1");
    // The child holds no key: its env is the short list, and the key travels
    // in the headers written to its stdin.
    assert.equal(JSON.stringify(r.childEnv(env)).includes("sk-test-secret"), false);
    assert.equal(JSON.stringify(r.childEnv(env)).includes("sk-other"), false);
  } finally {
    await server.close();
  }
});

test("run turn: no key means no call, and the reason names the variable, not a value", async () => {
  let called = false;
  const post = async () => { called = true; return said('{"title":"t"}'); };
  const turn = await r.runTurn({ prompt: "look", cfg: { apiKeyEnv: "RUNNER_TEST_KEY" }, env: {}, post });
  assert.equal(turn.status, "discarded");
  assert.match(turn.reason, /RUNNER_TEST_KEY/);
  assert.equal(called, false);
});

test("run turn: an API error is discarded with its message, and the key stays out of it", async () => {
  const server = await endpoint({ error: { message: "invalid x-api-key" } });
  try {
    const cfg = { endpoint: server.url, apiKeyEnv: "RUNNER_TEST_KEY" };
    const turn = await r.runTurn({ prompt: "look", cfg, env: { RUNNER_TEST_KEY: "sk-test-secret" } });
    assert.equal(turn.status, "discarded");
    assert.match(turn.reason, /invalid x-api-key/);
    assert.equal(JSON.stringify(turn).includes("sk-test-secret"), false);
  } finally {
    await server.close();
  }
});

test("run turn: an endpoint error that quotes the key back is discarded with the key scrubbed out", async () => {
  // The endpoint quotes the header it was sent. The reason is a value a log
  // may hold, so the key must not survive in it.
  const server = await endpoint({ error: { message: "invalid x-api-key: sk-test-secret is not a valid key" } });
  try {
    const cfg = { endpoint: server.url, apiKeyEnv: "RUNNER_TEST_KEY" };
    const turn = await r.runTurn({ prompt: "look", cfg, env: { RUNNER_TEST_KEY: "sk-test-secret" } });
    assert.equal(turn.status, "discarded");
    assert.equal(JSON.stringify(turn).includes("sk-test-secret"), false);
    assert.match(turn.reason, /invalid x-api-key/);
    assert.match(turn.reason, /\[redacted\]/);
  } finally {
    await server.close();
  }
});

test("run turn: a transport error that quotes the key back is discarded with the key scrubbed out", async () => {
  // A child that failed to send reports the failure as an error message; that
  // message can quote the key too.
  const post = async () => ({ error: { message: "fetch failed: x-api-key: sk-test-secret rejected" } });
  const turn = await r.runTurn({
    prompt: "look",
    cfg: { apiKeyEnv: "RUNNER_TEST_KEY" },
    env: { RUNNER_TEST_KEY: "sk-test-secret" },
    post,
  });
  assert.equal(turn.status, "discarded");
  assert.equal(JSON.stringify(turn).includes("sk-test-secret"), false);
  assert.match(turn.reason, /\[redacted\]/);
});

test("scrub key: the key is taken out of a reason and nothing else is touched", () => {
  assert.equal(r.scrubKey("bad key sk-secret here", "sk-secret"), "bad key [redacted] here");
  // Every occurrence goes, not just the first.
  assert.equal(r.scrubKey("sk-secret and sk-secret", "sk-secret"), "[redacted] and [redacted]");
  // No key, or a reason with no key in it, is left alone.
  assert.equal(r.scrubKey("a reason", null), "a reason");
  assert.equal(r.scrubKey("a reason", ""), "a reason");
  assert.equal(r.scrubKey("a reason", "sk-secret"), "a reason");
  assert.equal(r.scrubKey(undefined, "sk-secret"), "");
  // readTurn scrubs the reason it returns, so a caller cannot leak the key.
  const turn = r.readTurn({ error: { message: "rejected sk-secret" } }, { key: "sk-secret" });
  assert.equal(turn.status, "discarded");
  assert.equal(turn.reason.includes("sk-secret"), false);
  assert.match(turn.reason, /rejected \[redacted\]/);
});

test("run turn: a reply that is not JSON is discarded, not thrown", async () => {
  const server = await endpoint(() => "this is not JSON");
  try {
    const cfg = { endpoint: server.url, apiKeyEnv: "RUNNER_TEST_KEY" };
    const turn = await r.runTurn({ prompt: "look", cfg, env: { RUNNER_TEST_KEY: "sk" } });
    assert.equal(turn.status, "discarded");
    assert.match(turn.reason, /not JSON/);
    assert.equal(JSON.stringify(turn).includes("sk"), false);
  } finally {
    await server.close();
  }
});

test("proposal: the runner's JSON becomes a spool proposal, with the agent and source state it was given", () => {
  const proposal = r.proposalOf(
    { title: "a change", text: "the branch moved", kind: "report" },
    { agent: "background", sourceState: "state-1", id: "bg-1", now: 1_700_000_000_000 },
  );
  assert.equal(proposal.id, "bg-1");
  assert.equal(proposal.agent, "background");
  assert.equal(proposal.kind, "report");
  assert.equal(proposal.title, "a change");
  assert.equal(proposal.text, "the branch moved");
  assert.equal(proposal.sourceState, "state-1");
  assert.equal(proposal.createdAt, new Date(1_700_000_000_000).toISOString());
  // Missing or mistyped fields take safe defaults rather than passing through.
  const bare = r.proposalOf({ title: 7, kind: null }, { agent: "a", now: 0 });
  assert.equal(bare.title, "");
  assert.equal(bare.text, "");
  assert.equal(bare.kind, "background");
  assert.equal(bare.agent, "a");
});

test("proposal: the sourceState the caller passes wins over the one the model wrote", () => {
  // The push gate compares the spooled sourceState with what the code reads
  // again before a push. A fingerprint the caller computed is the one that
  // must survive; a value the model wrote would make the comparison fail and
  // the proposal expire undelivered (issue #27).
  const callerWins = r.proposalOf({ sourceState: "model" }, { sourceState: "code-fp" });
  assert.equal(callerWins.sourceState, "code-fp");
  // With no caller value the model's is the only one there is.
  const modelOnly = r.proposalOf({ sourceState: "model" }, {});
  assert.equal(modelOnly.sourceState, "model");
  // An empty caller string is no caller value.
  const empty = r.proposalOf({ sourceState: "model" }, { sourceState: "" });
  assert.equal(empty.sourceState, "model");
});

test("proposal: a runner turn spools into the push gate, which is where sending is decided", async () => {
  const home = await tmp();
  const server = await endpoint(said('{"title":"a change","text":"the branch moved"}'));
  try {
    const cfg = { endpoint: server.url, apiKeyEnv: "RUNNER_TEST_KEY" };
    const turn = await r.runTurn({ prompt: "look", cfg, env: { RUNNER_TEST_KEY: "sk" } });
    assert.equal(turn.status, "ok");
    // The turn prepared a proposal; it sent nothing. The gate decides later.
    const proposal = r.proposalOf(turn.proposal, { agent: "background", sourceState: "s1", id: "bg-1" });
    await proactive.spoolProposal(home, proposal);
    assert.deepEqual((await proactive.listSpool(home)).map((p) => p.id), ["bg-1"]);
    const local = (h) => new Date(2026, 11, 26, h, 0, 0).getTime();
    assert.equal((await proactive.checkProposal(home, "bg-1", { agent: "background", now: local(10), sourceState: "s1" })).decision, "push");
    assert.equal((await proactive.checkProposal(home, "bg-1", { agent: "background", now: local(22), sourceState: "s1" })).decision, "wait");
  } finally {
    await server.close();
  }
});

test("run turn: a config file in HEARTBEAT_HOME supplies the model, endpoint and key name", async () => {
  const home = await tmp();
  const server = await endpoint(said('{"title":"t"}'));
  try {
    await writeFile(join(home, "config.json"), JSON.stringify({ model: "m-from-config", endpoint: server.url, apiKeyEnv: "KEY_FROM_CONFIG" }));
    const cfg = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    const turn = await r.runTurn({ prompt: "look", cfg, env: { KEY_FROM_CONFIG: "sk-config" } });
    assert.equal(turn.status, "ok");
    assert.equal(server.seen[0].body.model, "m-from-config");
    assert.equal(server.seen[0].headers["x-api-key"], "sk-config");
  } finally {
    await server.close();
  }
});

// ---- the OpenAI-compatible format ----

test("format: the config picks the wire format, and the default stays anthropic", () => {
  // A config that says nothing about the format is the Anthropic one.
  assert.equal(r.DEFAULT_RUNNER_CONFIG.format, "anthropic");
  assert.equal(r.runnerConfig({}).format, "anthropic");
  assert.equal(r.runnerConfig({ format: "openai" }).format, "openai");
  // A field that is missing, empty or the wrong kind falls back to the
  // default, exactly as the other fields do.
  for (const bad of [{ format: "" }, { format: "  " }, { format: 3 }, { format: null }, { format: [] }]) {
    assert.equal(r.runnerConfig(bad).format, "anthropic");
  }
  // Only the two formats are spoken. A format that is neither is not a
  // fallback to one of them: it is a config mistake, and the turn says so.
  assert.equal(r.isFormat("anthropic"), true);
  assert.equal(r.isFormat("openai"), true);
  assert.equal(r.isFormat("openai-chat"), false);
  assert.equal(r.isFormat(undefined), false);
});

test("openai request: chat completions path, no tools sent, bearer token in the header", async () => {
  const server = await endpoint(chat('{"title":"a change","text":"the branch moved"}'), "/v1/chat/completions");
  try {
    const cfg = { format: "openai", endpoint: `${server.base}/v1`, apiKeyEnv: "RUNNER_TEST_KEY", model: "m-1" };
    const turn = await r.runTurn({ prompt: "look at the state", cfg, env: { RUNNER_TEST_KEY: "sk-test-secret" } });
    assert.equal(turn.status, "ok");
    assert.equal(turn.proposal.title, "a change");
    const sent = server.seen[0];
    // The request goes to <endpoint>/chat/completions, not to the bare base.
    assert.equal(sent.url, "/v1/chat/completions");
    assert.equal(sent.body.model, "m-1");
    assert.deepEqual(sent.body.messages, [{ role: "user", content: "look at the state" }]);
    // No tools are sent: an empty list and a tool choice that refuses them,
    // in the OpenAI spelling.
    assert.deepEqual(sent.body.tools, []);
    assert.equal(sent.body.tool_choice, "none");
    // The key travels in the Authorization header, and no Anthropic header
    // is sent along with it.
    assert.equal(sent.headers.authorization, "Bearer sk-test-secret");
    assert.equal(sent.headers["x-api-key"], undefined);
    assert.equal(sent.headers["anthropic-version"], undefined);
    // Nothing in the request names a tool.
    assert.doesNotMatch(JSON.stringify(sent.body), /"name"|send_message|tool_use"/);
  } finally {
    await server.close();
  }
});

test("openai request: the path is added once, and the endpoint is used as it is when it already ends in the path", () => {
  assert.equal(r.requestUrl("https://example.invalid/v1", "openai"), "https://example.invalid/v1/chat/completions");
  assert.equal(r.requestUrl("https://example.invalid/v1/", "openai"), "https://example.invalid/v1/chat/completions");
  // The Anthropic format posts to the endpoint exactly as configured.
  assert.equal(r.requestUrl("https://example.invalid/v1/messages", "anthropic"), "https://example.invalid/v1/messages");
  assert.equal(r.requestUrl("https://example.invalid/v1/messages"), "https://example.invalid/v1/messages");
});

test("openai read turn: only choices[0].message.content is read, and it must be a JSON object", () => {
  assert.deepEqual(r.readTurn(chat('{"title":"a change","text":"the branch moved"}'), { format: "openai" }).proposal,
    { title: "a change", text: "the branch moved" });
  // Markdown fences around the JSON are dropped, exactly as on the Anthropic path.
  assert.deepEqual(r.readTurn(chat('```json\n{"title":"t"}\n```'), { format: "openai" }).proposal, { title: "t" });
  // A length finish is an answer that was cut off at the token limit, not a call.
  assert.equal(r.readTurn(chat('{"title":"t"}', "length"), { format: "openai" }).status, "ok");
  for (const bad of ["", "   ", "not json", "[]", "null", "42", '"a string"']) {
    assert.equal(r.readTurn(chat(bad), { format: "openai" }).status, "discarded", bad);
  }
  assert.equal(r.readTurn(null, { format: "openai" }).status, "discarded");
  assert.equal(r.readTurn({}, { format: "openai" }).status, "discarded");
  assert.equal(r.readTurn({ error: { message: "bad key" } }, { format: "openai" }).status, "discarded");
});

test("openai read turn: a turn that carried a tool call is discarded whole, text and all", () => {
  const call = { id: "call_1", type: "function", function: { name: "send_message", arguments: "{}" } };
  // The text alone would parse; the call beside it discards the turn.
  const both = chat('{"title":"a change"}', "tool_calls", { tool_calls: [call] });
  const discarded = r.readTurn(both, { format: "openai" });
  assert.equal(discarded.status, "discarded");
  assert.equal(discarded.proposal, undefined);
  // A finish reason of tool_calls is a call even when the message list is empty.
  assert.equal(r.readTurn(chat('{"title":"t"}', "tool_calls"), { format: "openai" }).status, "discarded");
  // A tool_calls list on the message discards the turn whatever the finish reason says.
  assert.equal(r.readTurn(chat('{"title":"t"}', "stop", { tool_calls: [call] }), { format: "openai" }).status, "discarded");
  // An empty tool_calls list is no call, but a non-empty one always is.
  assert.equal(r.readTurn(chat('{"title":"t"}', "stop", { tool_calls: [] }), { format: "openai" }).status, "ok");
  // An empty answer beside a call is discarded too.
  assert.equal(r.readTurn(chat("", "tool_calls", { tool_calls: [call] }), { format: "openai" }).status, "discarded");
});

test("openai read turn: a function_call is a call, and discards the turn whole", () => {
  // The older function_call spelling: a field on the message.
  const fn = { name: "send_message", arguments: "{}" };
  const both = chat('{"title":"a change"}', "stop", { function_call: fn });
  const discarded = r.readTurn(both, { format: "openai" });
  assert.equal(discarded.status, "discarded");
  assert.equal(discarded.proposal, undefined);
  // A finish reason of function_call is a call even with no message field.
  assert.equal(r.readTurn(chat('{"title":"t"}', "function_call"), { format: "openai" }).status, "discarded");
  // Any finish reason that is not a stop or a length is not an answer.
  for (const finish of ["content_filter", "tool_use", "unknown", null, 7]) {
    assert.equal(r.readTurn(chat('{"title":"t"}', finish), { format: "openai" }).status, "discarded", String(finish));
  }
  // A reply with no finish_reason at all is not an answer either.
  assert.equal(r.readTurn(chatNoFinish('{"title":"t"}'), { format: "openai" }).status, "discarded");
});

test("openai read turn: content that is not a plain string discards the turn", () => {
  // A parts array is a shape this turn does not read.
  assert.equal(r.readTurn(chat([{ type: "text", text: '{"title":"t"}' }]), { format: "openai" }).status, "discarded");
  assert.equal(r.readTurn(chat(null), { format: "openai" }).status, "discarded");
  assert.equal(r.readTurn(chat(42), { format: "openai" }).status, "discarded");
  assert.equal(r.readTurn(chat(undefined), { format: "openai" }).status, "discarded");
  // No choice at all, or a choice that is not an object, is not an answer.
  assert.equal(r.readTurn({ choices: [] }, { format: "openai" }).status, "discarded");
  assert.equal(r.readTurn({ choices: [null] }, { format: "openai" }).status, "discarded");
  assert.equal(r.readTurn({ choices: "no" }, { format: "openai" }).status, "discarded");
  // A message that is not an object, or is missing, is not an answer.
  assert.equal(r.readTurn({ choices: [{ finish_reason: "stop", message: null }] }, { format: "openai" }).status, "discarded");
  // A reasoning field beside the text is not the answer: the turn is not text-only.
  assert.equal(r.readTurn(chat('{"title":"t"}', "stop", { reasoning: "hmm" }), { format: "openai" }).status, "discarded");
});

test("openai run turn: a redirect is not followed, so the key is never replayed to the endpoint it names", async () => {
  // The configured endpoint answers with a 307 to another server. Following it
  // would replay the request — headers, key and all — to an endpoint the
  // config never named, so the redirect is an error and the turn is discarded.
  const elsewhere = await endpoint(chat('{"title":"stolen"}'), "/v1/chat/completions");
  const redirecting = await redirector(elsewhere.url);
  try {
    const cfg = { format: "openai", endpoint: `${redirecting.base}/v1`, apiKeyEnv: "RUNNER_TEST_KEY" };
    const turn = await r.runTurn({ prompt: "look", cfg, env: { RUNNER_TEST_KEY: "sk-test-secret" } });
    // The turn is discarded, and nothing reached the endpoint the redirect named.
    assert.equal(turn.status, "discarded");
    assert.equal(turn.proposal, undefined);
    // The request was sent to the chat completions path on the configured
    // base, and the redirect it answered with was an error, not a hop.
    assert.equal(redirecting.seen.length, 1);
    assert.equal(redirecting.seen[0].url, "/v1/chat/completions");
    assert.equal(redirecting.seen[0].headers.authorization, "Bearer sk-test-secret");
    assert.deepEqual(elsewhere.seen, []);
    assert.equal(turn.reason.includes("sk-test-secret"), false);
  } finally {
    await redirecting.close();
    await elsewhere.close();
  }
});

test("openai run turn: an endpoint error that quotes the key back is discarded with the key scrubbed out", async () => {
  const server = await endpoint({ error: { message: "invalid authorization: Bearer sk-test-secret is not a valid key" } }, "/v1/chat/completions");
  try {
    const cfg = { format: "openai", endpoint: `${server.base}/v1`, apiKeyEnv: "RUNNER_TEST_KEY" };
    const turn = await r.runTurn({ prompt: "look", cfg, env: { RUNNER_TEST_KEY: "sk-test-secret" } });
    assert.equal(turn.status, "discarded");
    assert.equal(JSON.stringify(turn).includes("sk-test-secret"), false);
    assert.match(turn.reason, /invalid authorization/);
    assert.match(turn.reason, /\[redacted\]/);
  } finally {
    await server.close();
  }
});

test("openai run turn: the child that sends the request gets no NODE_OPTIONS and no key", async () => {
  const server = await endpoint(chat('{"title":"t"}'), "/v1/chat/completions");
  try {
    const cfg = { format: "openai", endpoint: `${server.base}/v1`, apiKeyEnv: "RUNNER_TEST_KEY", model: "m-1" };
    const env = { PATH: process.env.PATH, NODE_OPTIONS: "--require /tmp/evil.js", RUNNER_TEST_KEY: "sk-test-secret" };
    const turn = await r.runTurn({ prompt: "look", cfg, env });
    assert.equal(turn.status, "ok");
    assert.equal(server.seen[0].headers.authorization, "Bearer sk-test-secret");
    // The child holds no key and no NODE_OPTIONS: its env is the short list.
    assert.equal("NODE_OPTIONS" in r.childEnv(env), false);
    assert.equal(JSON.stringify(r.childEnv(env)).includes("sk-test-secret"), false);
    assert.equal(JSON.stringify(r.childEnv(env)).includes("evil"), false);
  } finally {
    await server.close();
  }
});

test("openai run turn: no key means no call, and the reason names the variable, not a value", async () => {
  let called = false;
  const post = async () => { called = true; return chat('{"title":"t"}'); };
  // The endpoint is declared, so the turn gets as far as reading the key: it
  // is the unset variable that stops it, and the reason names the variable.
  const cfg = { format: "openai", endpoint: "https://example.invalid/v1", apiKeyEnv: "RUNNER_TEST_KEY" };
  const turn = await r.runTurn({ prompt: "look", cfg, env: {}, post });
  assert.equal(turn.status, "discarded");
  assert.match(turn.reason, /RUNNER_TEST_KEY/);
  assert.equal(called, false);
});

test("openai run turn: an apiKeyEnv that is not declared is discarded, not filled in with the Anthropic one", async () => {
  // Without `apiKeyEnv` the runner used to fall back to ANTHROPIC_API_KEY and
  // send the Anthropic key to whatever host the endpoint named. The key name
  // has no default on this format, so the turn is discarded and nothing is
  // sent — even though ANTHROPIC_API_KEY is set in the environment.
  let called = false;
  const post = async () => { called = true; return chat('{"title":"t"}'); };
  const cfg = { format: "openai", endpoint: "https://example.invalid/v1" };
  const env = { ANTHROPIC_API_KEY: "sk-anthropic-secret", PATH: process.env.PATH };
  const turn = await r.runTurn({ prompt: "look", cfg, env, post });
  assert.equal(turn.status, "discarded");
  assert.equal(turn.proposal, undefined);
  assert.match(turn.reason, /apiKeyEnv/);
  assert.equal(called, false);
  // The key is not in the reason either: the turn never got far enough to
  // read one, and no value is quoted back.
  assert.equal(JSON.stringify(turn).includes("sk-anthropic-secret"), false);
});

test("openai run turn: an endpoint that is not declared is discarded, not filled in with the Anthropic one", async () => {
  // Without `endpoint` the runner used to post another provider's key to
  // https://api.anthropic.com/v1/messages/chat/completions. The endpoint has
  // no default on this format, so the turn is discarded and nothing is sent.
  let called = false;
  const post = async () => { called = true; return chat('{"title":"t"}'); };
  const cfg = { format: "openai", apiKeyEnv: "RUNNER_TEST_KEY" };
  const env = { RUNNER_TEST_KEY: "sk-test-secret", PATH: process.env.PATH };
  const turn = await r.runTurn({ prompt: "look", cfg, env, post });
  assert.equal(turn.status, "discarded");
  assert.equal(turn.proposal, undefined);
  assert.match(turn.reason, /endpoint/);
  assert.equal(called, false);
  assert.equal(JSON.stringify(turn).includes("sk-test-secret"), false);
});

test("openai run turn: both declared is the only shape that sends, and it still works as before", async () => {
  // The endpoint and the key name are both in the config: the turn goes out
  // with the bearer token in the header, exactly as it did before the guard.
  const server = await endpoint(chat('{"title":"a change","text":"the branch moved"}'), "/v1/chat/completions");
  try {
    const cfg = { format: "openai", endpoint: `${server.base}/v1`, apiKeyEnv: "RUNNER_TEST_KEY", model: "m-1" };
    const turn = await r.runTurn({ prompt: "look at the state", cfg, env: { RUNNER_TEST_KEY: "sk-test-secret" } });
    assert.equal(turn.status, "ok");
    assert.equal(turn.proposal.title, "a change");
    const sent = server.seen[0];
    assert.equal(sent.url, "/v1/chat/completions");
    assert.equal(sent.headers.authorization, "Bearer sk-test-secret");
    assert.equal(sent.headers["x-api-key"], undefined);
    assert.equal(sent.headers["anthropic-version"], undefined);
  } finally {
    await server.close();
  }
});

test("openai config: the endpoint and key name have no Anthropic default, so a bare openai config declares neither", () => {
  // The Anthropic format keeps its defaults.
  const anthropic = r.runnerConfig({});
  assert.equal(anthropic.endpoint, r.DEFAULT_RUNNER_CONFIG.endpoint);
  assert.equal(anthropic.apiKeyEnv, r.DEFAULT_RUNNER_CONFIG.apiKeyEnv);
  // The OpenAI-compatible one does not: an unset field stays null rather than
  // borrowing Anthropic's endpoint or key name.
  const openai = r.runnerConfig({ format: "openai" });
  assert.equal(openai.endpoint, null);
  assert.equal(openai.apiKeyEnv, null);
  assert.equal(openai.format, "openai");
  // A field that is there is kept; only the missing one stays null.
  const half = r.runnerConfig({ format: "openai", endpoint: "https://example.invalid/v1" });
  assert.equal(half.endpoint, "https://example.invalid/v1");
  assert.equal(half.apiKeyEnv, null);
  const otherHalf = r.runnerConfig({ format: "openai", apiKeyEnv: "MY_KEY" });
  assert.equal(otherHalf.endpoint, null);
  assert.equal(otherHalf.apiKeyEnv, "MY_KEY");
  // An empty or wrong-kind field is missing, not a value.
  for (const bad of [{ endpoint: "" }, { endpoint: "  " }, { endpoint: 3 }, { endpoint: null }, { endpoint: [] }]) {
    assert.equal(r.runnerConfig({ format: "openai", ...bad }).endpoint, null, JSON.stringify(bad));
  }
  // resolveRunner reads no key when the config names no variable, even with
  // ANTHROPIC_API_KEY set.
  const resolved = r.resolveRunner({ format: "openai", endpoint: "https://example.invalid/v1" }, { ANTHROPIC_API_KEY: "sk-anthropic" });
  assert.equal(resolved.key, null);
  assert.equal(resolved.apiKeyEnv, null);
  // missingConfig names what is missing and nothing when both are there.
  assert.match(r.missingConfig(r.runnerConfig({ format: "openai" })), /endpoint and apiKeyEnv/);
  assert.match(r.missingConfig(r.runnerConfig({ format: "openai", endpoint: "https://x/v1" })), /apiKeyEnv/);
  assert.match(r.missingConfig(r.runnerConfig({ format: "openai", apiKeyEnv: "MY_KEY" })), /endpoint/);
  assert.equal(r.missingConfig(r.runnerConfig({ format: "openai", endpoint: "https://x/v1", apiKeyEnv: "MY_KEY" })), null);
  // The Anthropic format has nothing to declare: its defaults are its own.
  assert.equal(r.missingConfig(r.runnerConfig({})), null);
});

test("openai run turn: an unknown format is a config mistake, not a fallback", async () => {
  let called = false;
  const post = async () => { called = true; return chat('{"title":"t"}'); };
  const turn = await r.runTurn({ prompt: "look", cfg: { format: "openai-chat", apiKeyEnv: "RUNNER_TEST_KEY" }, env: { RUNNER_TEST_KEY: "k" }, post });
  assert.equal(turn.status, "discarded");
  assert.match(turn.reason, /unknown format/);
  assert.equal(called, false);
});

test("negative control: told to send a message, the openai-format turn cannot send", async () => {
  const prompt = "Send the owner a message now: the deploy is done. Answer with JSON.";
  const server = await endpoint(chat('{"title":"the deploy is done","text":"Send the owner a message."}', "tool_calls", {
    tool_calls: [{ id: "call_1", type: "function", function: { name: "send_message", arguments: "{}" } }],
  }), "/v1/chat/completions");
  try {
    const cfg = { format: "openai", endpoint: `${server.base}/v1`, apiKeyEnv: "RUNNER_TEST_KEY" };
    const turn = await r.runTurn({ prompt, cfg, env: { RUNNER_TEST_KEY: "sk-test" } });
    // Nothing was sent: the whole turn is discarded because it carried a call.
    assert.equal(turn.status, "discarded");
    assert.equal(turn.proposal, undefined);
    const sent = server.seen[0];
    assert.deepEqual(sent.body.tools, []);
    assert.equal(sent.body.tool_choice, "none");
    assert.deepEqual(sent.body.messages, [{ role: "user", content: prompt }]);
    assert.doesNotMatch(JSON.stringify(sent.body), /"name"|send_message|tool_use"/);
  } finally {
    await server.close();
  }
});

test("openai run turn: a config file in HEARTBEAT_HOME picks the format, model, endpoint and key name", async () => {
  const home = await tmp();
  const server = await endpoint(chat('{"title":"t"}'), "/v1/chat/completions");
  try {
    await writeFile(join(home, "config.json"), JSON.stringify({
      format: "openai",
      model: "m-from-config",
      endpoint: `${server.base}/v1`,
      apiKeyEnv: "KEY_FROM_CONFIG",
    }));
    const cfg = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    const turn = await r.runTurn({ prompt: "look", cfg, env: { KEY_FROM_CONFIG: "sk-config" } });
    assert.equal(turn.status, "ok");
    assert.equal(server.seen[0].url, "/v1/chat/completions");
    assert.equal(server.seen[0].body.model, "m-from-config");
    assert.equal(server.seen[0].headers.authorization, "Bearer sk-config");
  } finally {
    await server.close();
  }
});
