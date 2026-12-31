# heartbeat MCP server

One stdio MCP server that every harness can load. It is the shared part of the heartbeat: tick state, a task queue, a daily log, the tick prompt and an optional memory recall command. Waking the host on a schedule is the job of each harness's own adapter (see below), because each harness accepts a pushed turn in a different way.

No dependencies; Node 20 or newer.

## Tools

| Tool | What it does |
|---|---|
| `heartbeat_status` | State, configuration and queue |
| `heartbeat_tick` | Take the first due task, or report idle (with how many tasks are waiting) |
| `heartbeat_prompt` | The tick prompt: what to do on a scheduled tick |
| `heartbeat_enqueue` | Add a task; `front` puts it first, `not_before` holds it until a time |
| `heartbeat_remove` | Remove one task by id |
| `heartbeat_sleep` | Send no tick for a number of minutes; 0 wakes |
| `heartbeat_clear_queue` | Empty the queue |
| `heartbeat_log` / `heartbeat_read_log` | Append to and read today's log (files and entries both use UTC dates) |
| `heartbeat_recall` | Run the configured recall command with a query |
| `heartbeat_compact` | Idle compaction: compact a session's context after it has been idle for a while. Reports `due`/`disabled`/`not-idle`/`recent`/`daily-budget`; with `idleCompact` configured, requests `POST /rt/<id>/compact` on the serve runtime |
| `proactive_look` | Fingerprint the collected state; an equal fingerprint means no model call |
| `proactive_quiet` | Is a look due after the user was quiet: once per quiet period, counted from the user's last message |
| `proactive_spool` | Spool a prepared proposal for the push gate |
| `proactive_check` | Apply the push gate to a spooled proposal: `push`, `wait`, `expire` or `drop` |
| `proactive_mark_pushed` | Record a push and remove the proposal from the spool |
| `proactive_spool_list` | List the proposals waiting in the spool |

## Proactive runs

A background look prepares a proposal; the push gate decides whether it may
reach the main session. The rules live in `lib/proactive.mjs`:

- **Allowed hours** (default 09:00–21:30, read off the local clock). Outside
  them a proposal `wait`s; a window whose end is before its start wraps
  midnight. A caller that means another zone passes `timeZone`; with none, the
  owner's own clock is what counts. A held proposal is recorded once, however
  many checks it sees: the ledger is searched for a wait for that id, not only
  its last entry, so two held proposals checked in turn do not append on every
  check.
- **Gate**: an expired proposal or one whose source state changed since it was
  prepared `expire`s; an already-handled one is `drop`ped.
- **Claim**: one claim per proposal id, the same fact pushed once, and an
  agent only handles its own work. The ledger is `ledger.json` under
  `HEARTBEAT_HOME`; proposals wait in `spool/`. Only a `pushed` entry claims
  the proposal and its fact: a refusal (another agent's work, a fact already
  pushed) is reported and nothing is removed or recorded, so one agent's check
  can never delete another's proposal or spend its fact.
- **Look fingerprint**: the collected state is hashed (`look.json`) with its
  object keys sorted, so the same state built in another order is the same
  fingerprint; equal fingerprints mean no model call. The read, the compare and
  the record are one step under the shared lock (`lookOnce`), so two looks that
  run at the same time cannot both report a change for the same state.
- **Quiet look**: one look per quiet period. The period is named by the
  user's last message time (reported by the harness, not a session file
  time), so later wakes in it do nothing and a newer message starts a new
  period. The check and the record are one locked step (`quietLookOnce`).

## Background runner

The background turn itself lives in `lib/runner.mjs`: one bare model call
that only prepares a proposal.

- **Two wire formats**, chosen by the `format` field in `config.json`:
  `"anthropic"` (the default) and `"openai"`, an OpenAI-compatible
  `/chat/completions` endpoint. Both obey the same rules below; the format
  only decides the request shape, the header the key travels in and the
  shape the reply is read in.
- **No tools**: the request is sent with `tools: []` and a tool choice that
  refuses them — `{ type: "none" }` for the Anthropic format, the string
  `"none"` for the OpenAI-compatible one — so the turn cannot send a message,
  write a file or reach any other tool. Told to send a message, the turn
  still has nothing to send with.
- **Text only**: the reply's text is parsed as JSON. A turn that carried a
  tool call, a thinking block or an unfinished stop reason is discarded whole,
  as is text that is not a JSON object — what a turn says beside a call cannot
  be trusted to be all it did. On the OpenAI-compatible format that means
  `choices[0].message.content` only: a `tool_calls` or `function_call` field,
  a finish reason naming a call, content that is not a plain string, or any
  other non-text shape discards the turn; the finish reason must be `stop` or
  `length`.
- **The key stays with the runner**: the model, the endpoint and the *name* of
  the environment variable holding the key come from `config.json`
  (`model`, `endpoint`, `apiKeyEnv`, `format`). The key is read from that
  variable and put in the request header — `x-api-key` for the Anthropic
  format, `Authorization: Bearer` for the OpenAI-compatible one — and is
  scrubbed out of any reason the runner reports. The child that sends the
  request gets an environment built from a short list (no key, no
  `NODE_OPTIONS`), and a redirect is an error rather than a hop, so the key is
  never replayed to an endpoint the config never named.
- **No cross-provider default**: the defaults for `endpoint` and `apiKeyEnv`
  are Anthropic's. On the OpenAI-compatible format they are not filled in: a
  config that names neither sends nothing and discards the turn, so one
  provider's key never reaches another provider's host.

## Configuration

Everything lives under `HEARTBEAT_HOME` (default `~/.heartbeat`). Nothing in this folder is committed.

- `config.json` (all fields optional):
  ```json
  { "enabled": true, "intervalMinutes": 60, "startDelayMinutes": 5, "promptFile": "<path>", "onlyIn": ["<project dir>"], "model": "<model>", "endpoint": "<url>", "apiKeyEnv": "<VAR NAME>", "format": "anthropic" }
  ```
- **Idle compaction** (`idleCompact`, off unless `enabled` is true): compact a session's context after it has been idle for a while, the way Claude Code does automatically. A timer in the server checks every `HEARTBEAT_IDLE_COMPACT_CHECK_MS` (default 60000; `0` turns the timer off, the tool still works) and calls `heartbeat_compact`'s rule:
  ```json
  { "idleCompact": { "enabled": true, "idleMinutes": 60, "maxPerDay": 4, "serveUrl": "http://127.0.0.1:8787", "tokenFile": "~/.anima/secrets/reasonix-serve-token", "runtimeId": "r1" } }
  ```
  It posts `POST /rt/<runtimeId>/compact` with the bearer token (the same route the Telegram bridge's `/compact` uses). A serve build without the route answers 404 and the tool reports `compacted: false` instead of throwing. `HEARTBEAT_SERVE_URL` / `HEARTBEAT_SERVE_TOKEN_FILE` are fallbacks for the two settings.
  `onlyIn` limits ticking to hosts started in those directories (or below them); without it every host ticks.
  `format` is `"anthropic"` (the default) or `"openai"`; for `"openai"` the
  `endpoint` is the base URL and `/chat/completions` is added by the runner.
  On `"openai"` both `endpoint` and `apiKeyEnv` must be declared: they have no
  Anthropic default there, because that default would send the Anthropic key
  to a third-party host, or another provider's key to Anthropic. A config
  that leaves either out discards the turn before anything is sent.
- `prompt.md`: the tick prompt. Without it a generic English prompt is used. Keep your own prompt here, outside any repository.
- `state.json`, `queue.json`, `logs/YYYY/MM/YYYY-MM-DD.md`: written by the server.

Environment:

| Variable | Meaning |
|---|---|
| `HEARTBEAT_HOME` | Where the files above live |
| `HEARTBEAT_RECALL_ARGV` | JSON array: the recall command; the query is appended as the last argument |
| `HEARTBEAT_WAKE_METHOD` | Optional. A JSON-RPC notification method the host accepts as user input. When set, the server sends `{ "text": <tick prompt> }` with this method each time a tick is due |
| `HEARTBEAT_WAKE_CHECK_MS` | How often a due tick is checked (default 60000) |

## How each harness wakes

| Harness | Wake path | Folder |
|---|---|---|
| Claude Code | A mod: a timer plus `$.prompt.submit`, which starts a turn once the session is idle. No tick is sent while the session is busy or waiting on the person, or until a full interval has passed since the last turn | [plugins/claude/heartbeat](../../plugins/claude/heartbeat) |
| Codex CLI | Only a build that accepts a user-input notification from an MCP server; set `HEARTBEAT_WAKE_METHOD` to that method. A stock build has no push path | [codex](../../plugins/codex) |
| Pi, Omp | An extension: a timer plus `sendUserMessage` with `deliverAs: "followUp"` (planned, untested) | [pi](../../plugins/pi), [omp](../../plugins/omp) |
| Reasonix | No push path found yet | [reasonix](../../plugins/reasonix) |

## Register it

Claude Code: the `plugins/claude/heartbeat` plugin registers it. Other harnesses: add a stdio server that runs `node <repo>/mcp/heartbeat/server.mjs`.

## Test

```sh
cd mcp/heartbeat && npm test
```
