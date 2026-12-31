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
- **docs**: stated in the linked current documentation. Not run locally.
- **local (tested)**: an Antigravity cell backed by a run inside a live session
  and the tool schemas seen there, not by help text. Its timings and limits
  come from that run.
- **unchecked**: not verified. Needs a documentation read or a run.

## Versions checked

| Harness | Version | Where |
|---|---|---|
| Claude Code | 2.1.354 | local `--version` |
| Codex | codex-cli 0.179.0 | local `--version` |
| Reasonix | dev build (no version or commit printed by `--version`) | local `--version` |
| Antigravity | agy 1.6.5 | local `--version`, tested inside an active Antigravity session |

## Findings

| Question | Claude Code | Codex | Reasonix | Antigravity |
|---|---|---|---|---|
| Parallel tool calls in one reply | unchecked. **docs**: the [tools reference](https://code.claude.com/docs/en/tools-reference.md) says nothing about parallel calls of one reply (its only parallel mention is subagent fan-out for web search). Not run locally. | **docs** ([Codex config reference](https://learn.chatgpt.com/docs/config-file/config-reference), reached from developers.openai.com by redirect): `mcp_servers.<id>.supports_parallel_tool_calls` marks every tool of an MCP server as safe to run in parallel; default false. So MCP calls run one at a time unless the server opts in. Parallel calls of built-in tools are unchecked. Not run locally. | unchecked | **docs**: not documented; the closest page covers `parallel()` for subagents ([dynamic workflows](https://antigravity.google/docs/dynamic-workflows/)). **local (tested)** (agy 1.6.5): yes. Three `run_command` calls in one reply (3 s, instant, 1 s) all started in the same second. The instant one returned at t+0, the 1 s one at t+1, and the 3 s one went to the background and finished at t+3. Several `read_file` and `call_mcp_tool` calls also run in one reply. |
| Background commands | **docs** ([tools reference](https://code.claude.com/docs/en/tools-reference.md#background-commands), [interactive mode](https://code.claude.com/docs/en/interactive-mode)): the Bash tool takes `run_in_background: true` and returns a task ID at once. Output goes to a file the model reads. `/tasks` lists and stops tasks. A foreground command past its timeout can move to the background. Limits: 30 min default and 2 h max in unattended runs, including `-p` with `--input-format stream-json`; 10 min default for `-p` with a text prompt; none in a local interactive session. `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` turns it off. Not run locally. Also **local**: `--bg` starts a whole session in the background. | **local**: `codex queue` queues a message for an existing session. A background command inside a session is unchecked. | **local**: `reasonix task list/show/status/events/stop/cancel/monitor` exists, so tasks can be listed and cancelled. What starts a task is unchecked. | **local (tested)**: yes. `run_command` takes `WaitMsBeforeAsync` (500-10000 ms), `IsDaemon` and `NotificationTimeoutSeconds`. A command running past the wait moves to the background and returns a task ID and log reference. `manage_task` supports `list`, `status`, `send_input`, `kill`. The `schedule` tool gives one-shot timers and recurring prompts. **docs**: `/tasks` monitors background shell execution ([CLI reference](https://antigravity.google/docs/cli/reference/)); `/schedule` runs timers and cron jobs as background tasks ([schedule](https://antigravity.google/docs/commands/schedule/)); the `Stop` hook reports `fullyIdle` ([hooks](https://antigravity.google/docs/hooks/)). |
| How a finished result reaches the model | **docs**: for MCP calls the result reaches Claude when the call ends (see the MCP row). Other tools unchecked | unchecked | **local**: `task events` and `task monitor` exist. Whether results are pushed to the model is unchecked. | **local (tested)**: the runtime injects a system message with task ID, duration, exit code and stdout (or a truncated preview with a log reference) and wakes the model. No polling. `NotificationTimeoutSeconds` sends a still-running notice. **docs**: for `/schedule` the agent receives the instruction as a high-priority notification; delivery for background commands is not documented. |
| Can an MCP tool do the same | **docs** ([MCP](https://code.claude.com/docs/en/mcp.md#automatic-backgrounding-of-long-tool-calls)): an MCP call in the main conversation running past 2 minutes moves to a background task and the result reaches Claude when the call ends (`CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` changes the limit, `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` turns it off). Not backgrounded: subagent calls, and non-interactive mode unless `CLAUDE_AUTO_BACKGROUND_TASKS=1`. A server can also use the MCP tasks extension (Claude Code 2.1.304 or later), so the call returns when the server accepts the job. Per-call limit: `timeout` per server or `MCP_TOOL_TIMEOUT`. Not run locally. | **local**: `codex mcp add/list/get/remove` manages MCP servers. **docs** ([Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), reached from the developers.openai.com page by redirect): `tool_timeout_sec` sets the per-call limit for a server, default 60 s. The page lists no background or task option for MCP tools. Background delivery of a late result is unchecked. Not run locally. | **local**: `reasonix mcp add/remove/list/import` manages MCP servers. Long-call behavior unchecked. | **docs** ([MCP](https://antigravity.google/docs/mcp/)): per tool, `tools.<toolName>.background` accepts `off` (default) or `always`; 180 s per call, 300 s to connect (`timeoutSeconds`); result delivery not documented. **local (tested)**: `call_mcp_tool` has no background or timeout parameter. Slow-MCP test not run. |
| Native support, so documentation only | **docs**, partial: background Bash commands are documented (see the row above) and MCP auto-backgrounding (see the MCP row). Gap: subagent calls and non-interactive runs are not covered unless `CLAUDE_AUTO_BACKGROUND_TASKS=1` is set, so those cases may still need a shared tool. Other tools unchecked | unchecked | unchecked | **local (tested)**, partial: yes for shell commands (`run_command` + `manage_task`) and timers (`schedule`). Unchecked for arbitrary MCP tools. |

## Not done

- Documentation was read for Claude Code background commands and MCP calls, and for
  Antigravity (docs cells above). Every other unchecked cell needs that read, plus one local test per harness: start a slow command next to a fast
  one in one reply, and note when and how each result returns.
- Antigravity: the slow MCP call test and background MCP result delivery are still unchecked. Its `local` cells come from one run and the tool schemas seen in that session.
- Claude Code's own settings folders and installed docs were not read: the work
  machine protects them. The docs cells come from the public documentation
  pages only, and no background command was run locally, so the limits there
  may differ for the installed version.

## Next step

1. Fill the unchecked cells from current documentation, with a link per claim.
2. Run the one local test per harness and record the result here.
3. When the ANIMA and Forge contract lands, decide per harness: document only
   (native support) or add the shared tool under `mcp/`.

The shared tool contract it must match: one result per call, late output marked
as untrusted, bounded size, off by default.

No stateful rule is added here, so there is no gdp-wired law or seal gate.
