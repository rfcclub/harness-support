# Asynchronous tool calls: harness survey

Status: survey only. No shared MCP tool exists yet.

The issue says a shared start / wait / list / cancel tool depends on the
contract settled in the ANIMA and Forge work. That contract is not in this
repository, so this change records what each harness does today and stops there.

## How to read this

Every cell is one of:

- **local**: seen in this survey from the installed command line (`--help`
  output of the version in the table). Help text shows a flag exists. It does
  not show how the feature behaves.
- **unchecked**: not verified. Needs a documentation read or a run.

## Versions checked

| Harness | Version | Where |
|---|---|---|
| Claude Code | 2.1.354 | local `--version` |
| Codex | codex-cli 0.179.0 | local `--version` |
| Reasonix | dev build | local `--version` |
| Antigravity | not installed | command not found on the survey machine |

## Findings

| Question | Claude Code | Codex | Reasonix | Antigravity |
|---|---|---|---|---|
| Parallel tool calls in one reply | unchecked | unchecked | unchecked | unchecked |
| Background commands | **local**: `--bg` / `--background` starts a whole session in the background. A background shell command inside a session is unchecked. | **local**: `codex queue` queues a message for an existing session. A background command inside a session is unchecked. | **local**: `reasonix task list/show/status/events/stop/cancel/monitor` exists, so tasks can be listed and cancelled. What starts a task is unchecked. | unchecked |
| How a finished result reaches the model | unchecked | unchecked | **local**: `task events` and `task monitor` exist. Whether results are pushed to the model is unchecked. | unchecked |
| Can an MCP tool do the same | **local**: `--mcp-config` loads MCP servers. Whether a long MCP call can return early and report later is unchecked. | **local**: `codex mcp add/list/get/remove` manages MCP servers. Long-call behavior unchecked. | **local**: `reasonix mcp add/remove/list/import` manages MCP servers. Long-call behavior unchecked. | unchecked |
| Native support, so documentation only | unchecked | unchecked | unchecked | unchecked |

## Not done

- No documentation was read for any harness. Every unchecked cell needs that
  read, plus one local test per harness: start a slow command next to a fast
  one in one reply, and note when and how each result returns.
- Antigravity needs an install before any local test.
- Claude Code's own settings and docs folders were not read: the work machine
  protects them.

## Next step

1. Fill the unchecked cells from current documentation, with a link per claim.
2. Run the one local test per harness and record the result here.
3. When the ANIMA and Forge contract lands, decide per harness: document only
   (native support) or add the shared tool under `mcp/`.

The shared tool contract it must match: one result per call, late output marked
as untrusted, bounded size, off by default.

No stateful rule is added here, so there is no gdp-wired law or seal gate.
