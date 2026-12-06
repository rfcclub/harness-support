# harness-support

Support code for coding-agent harnesses: mods, plugins, hooks and small runtimes that make a harness work well inside a long-running multi-agent system.

Each folder holds the support for one harness. Nothing here is a dependency of the main system; a harness that needs a capability gets it from its own folder. Capabilities shared by every harness live under `mcp/`.

| Folder | Harness |
|---|---|
| `agy/` | Antigravity CLI |
| `claude/` | Claude Code |
| `codex/` | Codex CLI |
| `pi/` | Pi |
| `omp/` | Omp |
| `reasonix/` | Reasonix |
| `dsh/` | Dsh |
| `mcp/` | MCP servers shared by every harness |

More folders are added when a harness needs support.

## Shared

- [mcp/telegram](mcp/telegram): bidirectional Telegram messaging (text, photos, and files), pairing-based access control, durable inbox, and per-harness wake paths.

## Rules

- English only in code, comments, logs, issues and pull requests.
- Roles, not personal or agent names. No hosts, absolute paths, chat ids or keys in any file.
- No dependency on a third-party harness source tree: ideas and public interfaces only.
- Each change starts as an issue that states the problem, the desired outcome and how it is measured.
