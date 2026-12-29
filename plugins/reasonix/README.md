# reasonix

## heartbeat

No push path found yet. Reasonix has plugins, hooks, MCP servers and an HTTP and SSE server mode, but no way for a plugin or an MCP server to start a turn in a live interactive session has been confirmed. Until one is, the shared [heartbeat MCP server](../../mcp/heartbeat) gives Reasonix the tools only, and a tick runs when something else starts a turn (for example a scheduler that calls `reasonix run`).

## hindsight-ingest

[`hindsight-ingest/ingest.mjs`](hindsight-ingest/ingest.mjs) sends one record per finished turn to a Hindsight ingest endpoint, so the model never has to call anything. Run it from a post-turn hook of the daemon with the turn as JSON on stdin (`sessionId`, `cwd`, `prompt`, `response`, `endedAt`). It always exits 0, so a failed ingest never fails a turn.

Set `HINDSIGHT_INGEST_URL`, `HINDSIGHT_BANK_ID`, and optionally `HINDSIGHT_API_TOKEN` and `HINDSIGHT_MCP_HARNESS` (default `reasonix`).

Not done here: the daemon side (calling this from the turn finalizer) lives outside this repo, the endpoint path and body of the Hindsight plugin were not verified, and the gitlog seed is not covered. Test: `node --test plugins/reasonix/hindsight-ingest/ingest.test.mjs`.
