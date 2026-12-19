#!/usr/bin/env node
// AGY Pair Mode MCP Server (stdio JSON-RPC, zero dependencies, Node 20+).
// Exposes pair_status, pair_dispatch, pair_peek, pair_inspect, pair_decide,
// pair_cancel, pair_reset, and pair_compact to Main (Hydrogen High) while delegating bounded
// coding steps to a persistent Worker (Neon Medium).
import { createInterface } from "node:readline";
import { createPairController } from "./controller.mjs";

const VERSION = "0.1.0";
const controller = createPairController({ followMainSession: true });

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const textResult = (value, isError = false) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

const TOOLS = [
  {
    name: "pair_status",
    description:
      "Inspect Pair mode status: live Main/Worker models, persistent worker conversationId, current task/step, pending report, and token usage.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "pair_dispatch",
    description:
      "Dispatch a bounded multi-step coding plan to the persistent Pair worker. Reuses the worker's conversation across tasks for warm prompt cache.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string", description: "Optional idempotency key" },
        objective: { type: "string", description: "Clear task objective" },
        cwd: { type: "string", description: "Workspace/worktree directory where worker edits files" },
        context: { type: "string", description: "Relevant facts, decisions, and file references" },
        constraints: { type: "array", items: { type: "string" }, description: "Mandatory constraints" },
        verification: {
          type: "array",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  name: { type: "string" },
                  command: { type: "string" },
                  timeoutMs: { type: "number" },
                },
                required: ["command"],
              },
            ],
          },
          description: "Independent shell verification commands run by the controller after worker reports",
        },
        mode: {
          type: "string",
          enum: ["every-step", "milestones", "final-only"],
          description: "Review mode (default: every-step)",
        },
        wait: {
          type: "boolean",
          description: "Wait synchronously for the worker step to finish (default: false, runs in background)",
        },
        steps: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              instructions: { type: "string" },
              scope: { type: "array", items: { type: "string" }, description: "Repo-relative globs allowed for this step" },
              acceptance: { type: "array", items: { type: "string" } },
            },
            required: ["id", "title", "instructions"],
          },
        },
      },
      required: ["objective", "steps"],
      additionalProperties: false,
    },
  },
  {
    name: "pair_peek",
    description:
      "Inspect the running worker without disturbing it: status, elapsed time, pid, and live git changed files.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "pair_inspect",
    description:
      "Inspect a finalized worker report together with independent Git evidence, SHA-256 checkpointHash, scope violations, and verification check results.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Optional task ID guard" },
        reportId: { type: "string", description: "Report ID (defaults to latest report)" },
        file: { type: "string", description: "Optional changed relative file path to read diff/content" },
        includeDiff: { type: "boolean", description: "Include full git diff in response (default: false)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "pair_decide",
    description:
      "Decide on a pending worker report: approve (requires exact checkpointHash), revise (sends concrete feedback to the SAME worker conversation), answer (answers worker question), or cancel.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        reportId: { type: "string" },
        action: { type: "string", enum: ["approve", "revise", "answer", "cancel"] },
        feedback: { type: "string", description: "Review rationale, concrete revision instructions, or answer" },
        checkpointHash: { type: "string", description: "Exact 64-char SHA-256 checkpointHash from pair_inspect (required for approve)" },
        steps: {
          type: "array",
          description: "Optional replacement steps for revise (re-planning)",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              instructions: { type: "string" },
              scope: { type: "array", items: { type: "string" } },
              acceptance: { type: "array", items: { type: "string" } },
            },
            required: ["id", "title", "instructions"],
          },
        },
        wait: { type: "boolean", description: "Wait synchronously for next worker turn (default: false)" },
      },
      required: ["action", "feedback"],
      additionalProperties: false,
    },
  },
  {
    name: "pair_cancel",
    description: "Abort a running worker turn and cancel the active Pair task.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "pair_reset",
    description: "Reset the persistent worker conversationId so the next task starts a fresh worker session.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "pair_compact",
    description:
      "Compact the persistent worker conversation into a fresh session by summarizing prior context and seeding a new conversation.",
    inputSchema: {
      type: "object",
      properties: {
        focus: {
          type: "string",
          description: "Optional focus or priorities to emphasize in the compaction summary",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "pair_model",
    description:
      "Inspect or switch the Pair worker model at runtime (e.g. 'gemini-helium-high', 'gemini-4-neon-medium', or 'default' to revert to AGY_PAIR_WORKER_MODEL). Persisted in .agy-pair/state.json and applies to the next worker turn without restart.",
    inputSchema: {
      type: "object",
      properties: {
        model: {
          type: "string",
          description: "Model ID to set for the Pair worker, or 'default' to clear override. Omit to inspect.",
        },
        reason: { type: "string", description: "Optional reason for changing the worker model" },
      },
      additionalProperties: false,
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "pair_status":
      return textResult(await controller.status());
    case "pair_dispatch":
      return textResult(await controller.dispatch(args));
    case "pair_peek":
      return textResult(await controller.peek());
    case "pair_inspect":
      return textResult(await controller.inspect(args));
    case "pair_decide":
      return textResult(await controller.decide(args));
    case "pair_cancel":
      return textResult(await controller.cancel(args));
    case "pair_reset":
      return textResult(await controller.reset(args));
    case "pair_compact":
      return textResult(await controller.compact(args));
    case "pair_model":
      if (args.model === undefined || args.model === null) {
        const st = await controller.status();
        return textResult({
          mainModel: st.mainModel,
          workerModel: st.workerModel,
          defaultWorkerModel: st.defaultWorkerModel,
          workerModelIsOverride: st.workerModelIsOverride,
          workerConversationId: st.worker?.conversationId || null,
        });
      }
      return textResult(await controller.setWorkerModel(args.model, { reason: args.reason || "MCP pair_model" }));
    default:
      return textResult(`Unknown tool: ${name}`, true);
  }
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }
  if (method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "agy-pair", version: VERSION },
      },
    });
  }
  if (method === "ping") {
    return send({ jsonrpc: "2.0", id, result: {} });
  }
  if (method === "tools/list") {
    return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  }
  if (method === "tools/call") {
    try {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      return send({ jsonrpc: "2.0", id, result });
    } catch (err) {
      return send({
        jsonrpc: "2.0",
        id,
        result: textResult(`Error: ${err?.message ?? err}`, true),
      });
    }
  }
  if (id !== undefined) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  void handleRequest(msg);
});
