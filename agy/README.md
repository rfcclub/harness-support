# agy

Support adapters for Antigravity CLI (`agy`).

## telegram

See [agy/telegram](telegram/README.md): records the active `agy` session via hooks and wakes it through `agentapi send-message` (plus compact inline thread previews) when incoming Telegram messages arrive at the shared [telegram MCP server](../mcp/telegram).
