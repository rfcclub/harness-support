#!/usr/bin/env node
// Detached background runner for AGY Pair Mode turns spawned from short-lived `agy -p` turns.
// Keeps running after the parent MCP server exits, persists state/report, and emits `.agy-pair/events/`.
import { readFile, unlink } from "node:fs/promises";
import { createPairController } from "./controller.mjs";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--home" && argv[i + 1]) out.home = argv[++i];
    else if (a === "--task-id" && argv[i + 1]) out.taskId = argv[++i];
    else if (a === "--prompt-file" && argv[i + 1]) out.promptFile = argv[++i];
    else if (a === "--final") out.isFinalStep = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.home || !args.taskId || !args.promptFile) {
  process.stderr.write("usage: run-bg.mjs --home <dir> --task-id <id> --prompt-file <path> [--final]\n");
  process.exit(2);
}

const prompt = await readFile(args.promptFile, "utf8");
await unlink(args.promptFile).catch(() => {});

const controller = createPairController({ home: args.home, env: process.env, followMainSession: true });
await controller.executeDetachedTurn({
  taskId: args.taskId,
  prompt,
  isFinalStep: Boolean(args.isFinalStep),
});
