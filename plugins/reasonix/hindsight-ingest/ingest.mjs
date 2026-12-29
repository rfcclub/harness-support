// Post-turn ingest for Reasonix: sends one record per finished turn to a
// Hindsight ingest endpoint, from the daemon side, with no model call.
//
// Config (environment):
//   HINDSIGHT_INGEST_URL  full URL of the ingest endpoint (required)
//   HINDSIGHT_BANK_ID     target bank (required)
//   HINDSIGHT_API_TOKEN   bearer token (optional)
//   HINDSIGHT_MCP_HARNESS harness name, default "reasonix"
//
// The endpoint contract is not verified against a live server; the body shape
// is defined here and the URL is operator-supplied.

const MAX_TEXT = 200_000;
const clip = (v) => (typeof v === "string" ? v.slice(0, MAX_TEXT) : "");

export function buildRecord(turn, env = process.env) {
  if (!turn || typeof turn !== "object") throw new Error("turn must be an object");
  const bank = env.HINDSIGHT_BANK_ID;
  if (!bank) throw new Error("HINDSIGHT_BANK_ID is not set");
  const prompt = clip(turn.prompt);
  const response = clip(turn.response);
  if (!prompt && !response) throw new Error("turn has no prompt and no response");
  return {
    harness: env.HINDSIGHT_MCP_HARNESS || "reasonix",
    bank_id: bank,
    session_id: String(turn.sessionId ?? ""),
    cwd: String(turn.cwd ?? ""),
    prompt,
    response,
    ended_at: turn.endedAt ?? new Date().toISOString(),
  };
}

// Never throws: a failed ingest must not fail the turn. Returns { ok, reason? }.
export async function ingestTurn(turn, env = process.env, fetchImpl = fetch) {
  try {
    const url = env.HINDSIGHT_INGEST_URL;
    if (!url) return { ok: false, reason: "HINDSIGHT_INGEST_URL is not set" };
    const record = buildRecord(turn, env);
    const headers = { "content-type": "application/json" };
    if (env.HINDSIGHT_API_TOKEN) headers.authorization = `Bearer ${env.HINDSIGHT_API_TOKEN}`;
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(record),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok ? { ok: true } : { ok: false, reason: `http ${res.status}` };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }
}

// Hook entry: read one turn as JSON from stdin, ingest it, always exit 0.
if (import.meta.url === `file://${process.argv[1]}`) {
  let raw = "";
  for await (const c of process.stdin) raw += c;
  let turn = null;
  try { turn = JSON.parse(raw); } catch { /* reported below */ }
  const r = turn ? await ingestTurn(turn) : { ok: false, reason: "stdin is not JSON" };
  if (!r.ok) process.stderr.write(`hindsight-ingest: ${r.reason}\n`);
}
