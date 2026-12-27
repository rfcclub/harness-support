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
//
// Two wire formats are spoken, chosen by the local config's `format` field:
// "anthropic" (the default) and "openai" (an OpenAI-compatible
// /chat/completions endpoint). The rules are the same in both: no tools are
// sent, and a reply that carries a tool call, or anything that is not text, is
// discarded whole.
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
  format: "anthropic",
});

/** The wire formats the runner speaks. Anything else in the config is a mistake. */
export const FORMATS = Object.freeze(["anthropic", "openai"]);

const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

/**
 * The runner's settings: the model, the endpoint and the name of the
 * environment variable holding the key, all from the local config. A field
 * that is missing or not a non-empty string falls back to the default, so the
 * runner never reads a key it was not told the name of.
 *
 * The defaults are Anthropic's: the endpoint and the key name belong to that
 * provider. A config that picks the OpenAI-compatible format is pointing at
 * some other host, and there the defaults would be a lie — the Anthropic
 * endpoint would get another provider's key, and the Anthropic key would go
 * to a third-party host. So on that format `endpoint` and `apiKeyEnv` are
 * left as they were found (null when unset) rather than filled in, and
 * `runTurn` refuses the turn before it sends anything.
 */
export function runnerConfig(cfg = {}) {
  const c = cfg && typeof cfg === "object" && !Array.isArray(cfg) ? cfg : {};
  const positive = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const format = text(c.format) ?? DEFAULT_RUNNER_CONFIG.format;
  // The OpenAI-compatible format is a different provider: the Anthropic
  // defaults are not a fallback there.
  const openai = format === "openai";
  const endpoint = text(c.endpoint);
  const apiKeyEnv = text(c.apiKeyEnv);
  return {
    model: text(c.model) ?? DEFAULT_RUNNER_CONFIG.model,
    endpoint: endpoint ?? (openai ? null : DEFAULT_RUNNER_CONFIG.endpoint),
    apiKeyEnv: apiKeyEnv ?? (openai ? null : DEFAULT_RUNNER_CONFIG.apiKeyEnv),
    timeoutMs: positive(c.timeoutMs, DEFAULT_RUNNER_CONFIG.timeoutMs),
    maxTokens: positive(c.maxTokens, DEFAULT_RUNNER_CONFIG.maxTokens),
    anthropicVersion: text(c.anthropicVersion) ?? DEFAULT_RUNNER_CONFIG.anthropicVersion,
    format,
  };
}

/** The runner's settings plus the key its config names, or null when it is unset. */
export function resolveRunner(cfg = {}, env = process.env) {
  const settings = runnerConfig(cfg);
  // No key name means no key: the settings carry null when the config named
  // none, and an unset variable reads as undefined.
  const key = settings.apiKeyEnv ? env?.[settings.apiKeyEnv] : undefined;
  return { ...settings, key: typeof key === "string" && key ? key : null };
}

/**
 * What the config is missing for the format it picked, as a reason to discard
 * the turn, or null when nothing is missing. Only the OpenAI-compatible format
 * needs anything: its endpoint and key name have no default, because the
 * defaults belong to Anthropic and would send one provider's key to the
 * other's host.
 */
export function missingConfig(settings) {
  if (settings.format !== "openai") return null;
  const missing = [];
  if (!settings.endpoint) missing.push("endpoint");
  if (!settings.apiKeyEnv) missing.push("apiKeyEnv");
  if (!missing.length) return null;
  return `openai format needs ${missing.join(" and ")} in the local config`;
}

/** Whether the config names a wire format the runner speaks. */
export function isFormat(value) {
  return FORMATS.includes(value);
}

/**
 * The request for one bare turn. No tools, and a tool choice that refuses
 * them: the model is asked for text only. The OpenAI-compatible form asks the
 * same thing in its own spelling (`tool_choice: "none"`); either way no tool
 * is named anywhere in the request, so there is nothing to call.
 */
export function requestBody({
  model,
  prompt,
  maxTokens = DEFAULT_RUNNER_CONFIG.maxTokens,
  format = DEFAULT_RUNNER_CONFIG.format,
}) {
  const messages = [{ role: "user", content: String(prompt ?? "") }];
  if (format === "openai") {
    return { model, messages, tools: [], tool_choice: "none" };
  }
  return {
    model,
    max_tokens: maxTokens,
    tools: [],
    tool_choice: { type: "none" },
    messages,
  };
}

/**
 * The URL one request goes to. An OpenAI-compatible endpoint is a base URL:
 * the chat completions path is added here, so the config never has to carry
 * the path itself. Anything else is the endpoint exactly as configured.
 */
export function requestUrl(endpoint, format = DEFAULT_RUNNER_CONFIG.format) {
  if (format !== "openai") return endpoint;
  return `${String(endpoint ?? "").replace(/\/+$/, "")}/chat/completions`;
}

/**
 * The headers for one request. The key goes here, never into a child's env:
 * an Anthropic-style `x-api-key` for the Anthropic format, a `Bearer` token
 * for the OpenAI-compatible one.
 */
export function requestHeaders({
  key,
  anthropicVersion = DEFAULT_RUNNER_CONFIG.anthropicVersion,
  format = DEFAULT_RUNNER_CONFIG.format,
}) {
  if (format === "openai") {
    return { "content-type": "application/json", authorization: `Bearer ${key}` };
  }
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

/** The Anthropic message shape: one message with a stop reason that finished. */
function readAnthropicTurn(response, discarded) {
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

// The finish reasons an OpenAI-compatible endpoint gives that mean "it
// stopped and said its answer". A `tool_calls` or `function_call` finish is a
// call, not an answer, and so is every other value: a reply the runner cannot
// read as an answer is discarded rather than guessed at.
const OPENAI_STOP_REASONS = ["stop", "length"];

/**
 * The OpenAI-compatible chat completion shape: one choice whose message holds
 * text and nothing else. A `tool_calls` or `function_call` on the message, a
 * finish reason that names a call, content that is not a plain string (an
 * array of parts, or absent) or any other field that is not text discards the
 * whole turn, exactly as the Anthropic path does.
 */
function readOpenAiTurn(response, discarded) {
  const choices = Array.isArray(response.choices) ? response.choices : [];
  const choice = choices[0];
  if (!choice || typeof choice !== "object") return discarded("no choice in the response");
  if (choice.finish_reason === "tool_calls" || choice.finish_reason === "function_call") {
    return discarded("tool_calls");
  }
  if (!OPENAI_STOP_REASONS.includes(choice.finish_reason)) {
    return discarded(`unfinished turn: ${String(choice.finish_reason)}`);
  }
  const message = choice.message;
  if (!message || typeof message !== "object") return discarded("no message in the response");
  // A call anywhere on the message discards the turn, text and all: what the
  // model said beside a call cannot be trusted to be all it did.
  if (message.tool_calls !== undefined && message.tool_calls !== null) {
    if (!Array.isArray(message.tool_calls) || message.tool_calls.length > 0) return discarded("tool_calls");
  }
  if (message.function_call !== undefined && message.function_call !== null) return discarded("function_call");
  // Text is the only thing read. Content that is not a plain string — parts,
  // a number, nothing at all — is a shape this turn does not read.
  if (typeof message.content !== "string") return discarded("not a text item in the output");
  if (!message.content.trim()) return discarded("no text");
  // Reasoning is a separate field some OpenAI-compatible endpoints add. It is
  // not the answer, and a turn that carries it is not text-only.
  if (message.reasoning !== undefined && message.reasoning !== null && message.reasoning !== "") {
    return discarded("not a text item in the output");
  }
  const read = parseProposalText(message.content);
  return read.status === "ok" ? read : discarded(read.reason);
}

/**
 * The model's answer to a bare turn, read as JSON, or the reason it is not
 * one. Only text is read. A response that carries a tool call, a thinking
 * block, an item that is not text or an unfinished stop reason is discarded
 * whole, as is a response whose text is not a JSON object: a turn that called
 * a tool cannot be trusted to have done only what its text says. The key, when
 * one is given, is scrubbed out of the reason.
 *
 * `format` picks the wire shape the answer is read in: "anthropic" (the
 * default) or "openai". The rules are the same in both.
 */
export function readTurn(response, { key, format = DEFAULT_RUNNER_CONFIG.format } = {}) {
  const discarded = (reason) => ({ status: "discarded", reason: scrubKey(reason, key) });
  if (!response || typeof response !== "object") return discarded("no response");
  if (response.error) return discarded(`api error: ${response.error.message ?? "unknown"}`);
  if (format === "openai") return readOpenAiTurn(response, discarded);
  return readAnthropicTurn(response, discarded);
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
  // A format the runner does not speak is a config mistake, not a fallback:
  // guessing at the wire shape would send the key to an endpoint shaped for
  // the other one.
  if (!isFormat(settings.format)) {
    return { status: "discarded", reason: `unknown format: ${String(settings.format)}` };
  }
  // An OpenAI-compatible config that does not name its own endpoint and key
  // variable is refused before anything is sent: falling back to the Anthropic
  // defaults would send the Anthropic key to a third-party host, or another
  // provider's key to Anthropic.
  const missing = missingConfig(settings);
  if (missing) return { status: "discarded", reason: missing };
  if (!settings.key) return { status: "discarded", reason: `no key: ${settings.apiKeyEnv} is unset` };
  const body = requestBody({
    model: settings.model,
    prompt,
    maxTokens: settings.maxTokens,
    format: settings.format,
  });
  const response = await post({
    endpoint: requestUrl(settings.endpoint, settings.format),
    headers: requestHeaders({
      key: settings.key,
      anthropicVersion: settings.anthropicVersion,
      format: settings.format,
    }),
    body,
    timeoutMs: settings.timeoutMs,
    env,
  });
  return readTurn(response, { key: settings.key, format: settings.format });
}

/**
 * The proposal the runner's JSON names, as the spool wants it.
 *
 * The source state is the one the code read: a caller that passes one keeps
 * it, because the push gate compares the spooled state with the state read
 * again before a push. The model's own sourceState is used only when the
 * caller passes none.
 */
export function proposalOf(parsed, { agent = "background", sourceState, id, now = Date.now() } = {}) {
  const at = new Date(now).toISOString();
  const callerState = typeof sourceState === "string" && sourceState !== "" ? sourceState : undefined;
  const modelState = typeof parsed.sourceState === "string" ? parsed.sourceState : undefined;
  return {
    id: id ?? `bg-${now.toString(36)}`,
    agent,
    kind: typeof parsed.kind === "string" ? parsed.kind : "background",
    title: typeof parsed.title === "string" ? parsed.title : "",
    text: typeof parsed.text === "string" ? parsed.text : "",
    sourceState: callerState ?? modelState,
    createdAt: at,
  };
}
