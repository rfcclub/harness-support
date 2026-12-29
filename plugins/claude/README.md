# claude

## heartbeat

A Claude Code plugin with a mod that keeps a session working on a schedule, plus the shared [heartbeat MCP server](../../mcp/heartbeat).

Every minute the mod checks whether a tick is due. When one is, it submits the tick prompt with `$.prompt.submit`. Claude Code starts that prompt as a turn of its own once the session is idle, so a tick never interrupts running work, and no launch flag or session-scoped scheduled task is needed.

- Only interactive sessions tick; `claude -p` and SDK runs do not.
- The last tick time is kept in the plugin store per working directory, so a reload or a restart does not tick twice within one interval, and two sessions in the same directory share one schedule. Claiming a tick is best-effort: the store is read and then written, so two sessions that reach that point at the same moment can both send it.
- Configuration and the prompt are the shared ones in `HEARTBEAT_HOME` (see the MCP server's README). Use `onlyIn` to keep the heartbeat to the project where it should run.

### Install

From a clone of this repository:

```sh
claude plugin marketplace add <path to this repository>
claude plugin install heartbeat@harness-support
```

A marketplace added from a folder is read in place, so `/reload-plugins` picks up edits. The plugin's MCP server entry points at `../../../mcp/heartbeat/server.mjs` inside the clone.

### Check and test

```sh
claude plugin validate plugins/claude/heartbeat
claude plugin test plugins/claude/heartbeat
```

## agent-should-know

A Claude Code plugin that wires the shared [agent-should-know core](../agent-should-know) to hooks. `UserPromptSubmit` and `PostToolUse` add queued memory notes to the context. `PreToolUse` on tools whose name matches `send|reply|post|message` runs the pre-send gate and denies a message that asks a question memory answers.

```sh
claude plugin install agent-should-know@harness-support
```

Set `AGENT_SHOULD_KNOW_HOME` (see the core's README); the hooks point at `../../agent-should-know/cli.mjs` inside the clone.
