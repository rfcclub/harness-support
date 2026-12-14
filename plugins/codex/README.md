# codex

## heartbeat

Codex has no general way for an MCP server or plugin to start a turn. The shared [heartbeat MCP server](../../mcp/heartbeat) gives Codex its tools (state, queue, log, prompt, recall) like any other MCP server.

Waking a Codex session on a schedule needs a build that accepts a user-input notification from an MCP server. With such a build, register the server with `HEARTBEAT_WAKE_METHOD` set to that notification's method; the server then sends `{ "text": <tick prompt> }` when a tick is due. A stock build ignores the notification, and the heartbeat then only runs when something else starts a turn.

Example `~/.codex/config.toml` entry:

```toml
[mcp_servers.heartbeat]
command = "node"
args = ["<repo>/mcp/heartbeat/server.mjs"]
# env = { HEARTBEAT_WAKE_METHOD = "<method your build accepts>" }
```
