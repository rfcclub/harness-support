# omp

## heartbeat

Planned, not yet tested. The shared [heartbeat MCP server](../../mcp/heartbeat) covers state, queue, log, prompt and recall. Omp is expected to take the same extension as Pi; this is checked when the Pi extension is tested.

The wake path is an extension: a timer that, when a tick is due by the shared schedule rule, calls `sendUserMessage(prompt, { deliverAs: "followUp" })`, so the tick is queued after any running turn instead of interrupting it. This folder gets the extension once it has been run against a live session.
