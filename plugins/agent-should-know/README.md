# agent-should-know

A reminder process shared by every harness. It makes an agent remember at the moment it speaks. (#5)

The core is harness-neutral: it extracts cues, searches the memory sources, keeps the note queue and answers "should this outgoing message be held?". A thin adapter per harness wires it to that harness's hooks. The Claude Code adapter is in [`plugins/claude/agent-should-know`](../claude/agent-should-know).

## What it does

- **Cues** (`lib/cues.mjs`): questions, claims, commitments and proper names, found without a model. A quiet turn makes no source call and no model call.
- **Background notes**: new transcript text and the owner's message are searched across all sources. Notes with a score at or above `noteThreshold` are queued. The prompt-submit and after-tool-call hooks add at most three notes to the context, best first. A note is never delivered twice. Each note carries its source and date, and is labelled as memory, not live state.
- **Pre-send gate**: a question in an outgoing message that a memory answers with a score at or above `gateThreshold` denies the send. The reason states the remembered answer, its source and date. If the sources do not answer within `gateBudgetMs`, the send goes through and the miss is logged. The gate never writes the reply.
- **Diagnosis** (`diagnose <fact> <query>`): for each source, whether the fact is stored, retrieved by the query and delivered. A log line (`log.jsonl`) is kept for every block, skipped lookup and diagnosis.

Background work fails open: a lookup that cannot be computed is skipped and logged.

## Configuration

Set `AGENT_SHOULD_KNOW_HOME` to a folder holding `config.json`. Sources are per agent:

```json
{
  "sources": [
    { "name": "episodic", "file": "episodic.jsonl" },
    { "name": "long-term", "command": ["memory-search", "--json"] }
  ],
  "options": { "noteThreshold": 0.5, "gateThreshold": 0.85, "gateBudgetMs": 1500 }
}
```

- `file`: a JSONL file of `{ "text", "date" }` rows, matched by shared words.
- `command`: a program that gets the query as its last argument and prints a JSON array of `{ "text", "score", "date" }` (score 0 to 1).

State (`state.json`: queue, delivered notes, transcript offset) and the log live in the same folder. Without the variable set, the hooks do nothing.

## Not done yet

- The small model that filters facts the agent already shows it knows. Today a note is dropped only when it is already queued or delivered.
- The daily "questions memory could answer" metric and its baseline: the log holds every block, but no job totals them.
- Whether a deny reliably makes the agent revise instead of retry unchanged (the blocking ambiguity in the issue) is not measured.

## Test

```sh
cd plugins/agent-should-know && npm test
```
