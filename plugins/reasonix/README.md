# reasonix

## heartbeat

No push path found yet. Reasonix has plugins, hooks, MCP servers and an HTTP and SSE server mode, but no way for a plugin or an MCP server to start a turn in a live interactive session has been confirmed. Until one is, the shared [heartbeat MCP server](../../mcp/heartbeat) gives Reasonix the tools only, and a tick runs when something else starts a turn (for example a scheduler that calls `reasonix run`).
