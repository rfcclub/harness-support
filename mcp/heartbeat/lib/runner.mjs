// Background-turn runner for proactive runs: a look at the state the owner is
// responsible for, taken by a model called bare from here, that only prepares
// a proposal. Plain Node ESM with no dependencies.
//
// The model is called with no tools at all (tools=[], tool_choice="none"), so
// the turn cannot send a message, write a file or reach any other tool: all it
// can do is return text. The text is parsed as JSON, and a turn that carried a
// tool call anywhere in its output is discarded whole, because what it says
// beside the call cannot be trusted to be all it did.
//
// The key is this process's own: it is read from the environment variable the
// local config names and put in the request header. The child that fetches the
// request gets an environment built from a short list, so no key, and nothing
// else of the owner's environment, is handed to it.
import { execFile } from "node:child_process";

// ---- pure rules ----

/** What the runner holds; every field is optional and read from config.json. */
export const DEFAULT_RUNNER_CONFIG = Object.freeze({
  model: "claude-haiku-4-5",
  endpoint: "https://api.anthropic.com/v1/messages",
  apiKeyEnv: "ANTHROPIC_API_KEY",
  timeoutMs: 60_000,
  maxTokens: 1024,
  anthropicVersion: "2023-06-01",
});

const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

/**
 * The runner's settings: the model, the endpoint and the name of the
 * environment variable holding the key, all from the local config. A field
 * that is missing or not a non-empty string falls back to the default, so the
 * runner never reads a key it was not told the name of.
 */
export function runnerConfig(cfg = {}) {
  const c = cfg && typeof cfg === "object" && !Array.isArray(cfg) ? cfg : {};
  const positive = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    model: text(c.model) ?? DEFAULT_RUNNER_CONFIG.model,
    endpoint: text(c.endpoint) ?? DEFAULT_RUNNER_CONFIG.endpoint,
    apiKeyEnv: text(c.apiKeyEnv) ?? DEFAULT_RUNNER_CONFIG.apiKeyEnv,
    timeoutMs: positive(c.timeoutMs, DEFAULT_RUNNER_CONFIG.timeoutMs),
    maxTokens: positive(c.maxTokens, DEFAULT_RUNNER_CONFIG.maxTokens),
    anthropicVersion: text(c.anthropicVersion) ?? DEFAULT_RUNNER_CONFIG.anthropicVersion,
  };
}

/** The runner's settings plus the key its config names, or null when it is unset. */
export function resolveRunner(cfg = {}, env = process.env) {
  const settings = runnerConfig(cfg);
  const key = env?.[settings.apiKeyEnv];
  return { ...settings, key: typeof key === "string" && key ? key : null };
}

/**
 * The request for one bare turn. No tools, and a tool choice that refuses
 * them: the model is asked for text only.
 */
export function requestBody({ model, prompt, maxTokens = DEFAULT_RUNNER_CONFIG.maxTokens }) {
  return {
    model,
    max_tokens: maxTokens,
    tools: [],
    tool_choice: { type: "none" },
    messages: [{ role: "user", content: String(prompt ?? "") }],
  };
}

/** The headers for one request. The key goes here, never into a child's env. */
export function requestHeaders({ key, anthropicVersion = DEFAULT_RUNNER_CONFIG.anthropicVersion }) {
  return {
    "content-type": "application/json",
    "x-api-key": key,
    "anthropic-version": anthropicVersion,
  };
}

/** The environment the child that sends the request gets: nothing of the owner's. */
export function childEnv(env = process.env) {
  const out = {};
  if (!env || typeof env !== "object") return out;
  for (const name of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"]) {
    if (typeof env[name] === "string" && env[name]) out[name] = env[name];
  }
  return out;
}

/**
 * Whether one item of a message's content is a tool call, a thinking block or
 * a server tool use: the kinds of item a bare turn must not carry.
 */
function isToolItem(item) {
  if (!item || typeof item !== "object") return false;
  const kind = item.type;
  return kind === "tool_use" || kind === "tool_result" || kind === "server_tool_use"
    || kind === "mcp_tool_use" || kind === "mcp_tool_result" || kind === "tool_reference"
    || kind === "thinking" || kind === "redacted_thinking";
}

/** Whether one content item is text: the only kind of item a bare turn reads. */
function isTextItem(item) {
  return Boolean(item) && typeof item === "object" && item.type === "text" && typeof item.text === "string";
}

/** The text of one content item, or null for anything that is not text. */
function textOf(item) {
  return item?.type === "text" && typeof item.text === "string" ? item.text : null;
}

/**
 * A reason with the key taken out of it. An error message from the endpoint or
 * from the transport can quote back the header it was sent, so a reason is
 * never written down with the key still in it.
 */
export function scrubKey(reason, key) {
  const out = String(reason ?? "");
  if (typeof key !== "string" || !key) return out;
  return out.split(key).join("[redacted]");
}

/**
 * The model's answer to a bare turn, read as JSON, or the reason it is not
 * one. Only text is read. A response that carries a tool call, a thinking
 * block, an item that is not text or an unfinished stop reason is discarded
 * whole, as is a response whose text is not a JSON object: a turn that called
 * a tool cannot be trusted to have done only what its text says. The key, when
 * one is given, is scrubbed out of the reason.
 */
export function readTurn(response, { key } = {}) {
  const discarded = (reason) => ({ status: "discarded", reason: scrubKey(reason, key) });
  if (!response || typeof response !== "object") return discarded("no response");
  if (response.error) return discarded(`api error: ${response.error.message ?? "unknown"}`);
  // A bare turn is one message with a stop reason that says it finished.
  if (response.stop_reason === "tool_use") return discarded("tool_use");
  if (response.stop_reason !== "end_turn" && response.stop_reason !== "max_tokens") {
    return discarded(`unfinished turn: ${String(response.stop_reason)}`);
  }
  const content = Array.isArray(response.content) ? response.content : [];
  if (content.some(isToolItem)) return discarded("tool call in the output");
  // Text is the only kind of item a bare turn may carry. Any other kind is
  // discarded rather than skipped over: what the model said beside it cannot
  // be trusted to be all it did.
  if (!content.every(isTextItem)) return discarded("not a text item in the output");
  const body = content.map(textOf).filter((t) => t !== null).join("\n");
  if (!body.trim()) return discarded("no text");
  const read = parseProposalText(body);
  return read.status === "ok" ? read : discarded(read.reason);
}

/**
 * The model's text as a JSON object. Only the text is read: markdown fences
 * around it are dropped, anything else is not guessed at.
 */
export function parseProposalText(text) {
  const raw = String(text ?? "").replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
  if (!raw) return { status: "discarded", reason: "no text" };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "discarded", reason: "not JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { status: "discarded", reason: "not a JSON object" };
  return { status: "ok", proposal: parsed };
}

// ---- transport ----

// The child only sends the request and prints the response body: it is given
// the headers (and so the key) on stdin, and nothing else of this process.
// A redirect is an error, not a hop: following one would replay the headers,
// key and all, to an endpoint the config never named.
const FETCHER = `
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", async () => {
  const { url, headers, body } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  try {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), redirect: "error" });
    process.stdout.write(await res.text());
  } catch (err) {
    process.stdout.write(JSON.stringify({ error: { message: String(err && err.message || err) } }));
  }
});
`;

/**
 * Sends one request and returns the parsed response body. The request is sent
 * by a child process that holds no key: the key travels in the headers, which
 * are written to its stdin and are not in its environment.
 */
export function postJson({ endpoint, headers, body, timeoutMs = DEFAULT_RUNNER_CONFIG.timeoutMs, env = process.env }) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ["--input-type=module", "-e", FETCHER],
      { env: childEnv(env), timeout: timeoutMs, maxBuffer: 1 << 22 },
      (err, stdout) => {
        if (err) return reject(new Error(err.killed ? "the runner timed out" : `the runner failed: ${err.message}`));
        try {
          resolve(JSON.parse(stdout));
        } catch {
          // A body that is not JSON is a reply that cannot be read, not a crash.
          resolve({ error: { message: "the runner got a response that is not JSON" } });
        }
      },
    );
    child.stdin.end(JSON.stringify({ url: endpoint, headers, body }));
  });
}

/**
 * One background turn: call the model bare with `prompt`, and read its answer
 * as a proposal. Returns { status: "ok", proposal } or { status: "discarded",
 * reason } — the reason is a value a log may hold, never the key.
 */
export async function runTurn({ prompt, cfg, env = process.env, post = postJson }) {
  const settings = resolveRunner(cfg, env);
  if (!settings.key) return { status: "discarded", reason: `no key: ${settings.apiKeyEnv} is unset` };
  const body = requestBody({ model: settings.model, prompt, maxTokens: settings.maxTokens });
  const response = await post({
    endpoint: settings.endpoint,
    headers: requestHeaders({ key: settings.key, anthropicVersion: settings.anthropicVersion }),
    body,
    timeoutMs: settings.timeoutMs,
    env,
  });
  return readTurn(response, { key: settings.key });
}

/** The proposal the runner's JSON names, as the spool wants it. */
export function proposalOf(parsed, { agent = "background", sourceState, id, now = Date.now() } = {}) {
  const at = new Date(now).toISOString();
  return {
    id: id ?? `bg-${now.toString(36)}`,
    agent,
    kind: typeof parsed.kind === "string" ? parsed.kind : "background",
    title: typeof parsed.title === "string" ? parsed.title : "",
    text: typeof parsed.text === "string" ? parsed.text : "",
    sourceState: typeof parsed.sourceState === "string" ? parsed.sourceState : sourceState,
    createdAt: at,
  };
}
