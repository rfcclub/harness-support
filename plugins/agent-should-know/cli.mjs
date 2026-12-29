#!/usr/bin/env node
// agent-should-know command line.
//   hook   read one hook event (JSON) on stdin, print the hook output (fails open)
//   watch  follow a transcript and queue notes: watch <transcript-file> [interval-ms]
//   diagnose <fact> <query>  print the stored/retrieved/delivered record per source
// The home folder is AGENT_SHOULD_KNOW_HOME (config.json, state.json, log.jsonl).

import { readFileSync } from 'node:fs'
import { loadCore, handle, follow } from './lib/hook.mjs'

const home = process.env.AGENT_SHOULD_KNOW_HOME
const [cmd, ...args] = process.argv.slice(2)

async function main() {
  if (!home) return
  const core = loadCore(home)
  if (cmd === 'hook') {
    let out = null
    try { out = await handle(core, home, JSON.parse(readFileSync(0, 'utf8'))) } catch {}
    if (out) process.stdout.write(JSON.stringify(out))
  } else if (cmd === 'watch') {
    const interval = Number(args[1]) > 0 ? Number(args[1]) : 2000
    for (;;) {
      try { await follow(core, home, args[0]) } catch {}
      await new Promise(r => setTimeout(r, interval))
    }
  } else if (cmd === 'diagnose') {
    console.log(JSON.stringify(await core.diagnose({ fact: args[0], query: args[1] }), null, 2))
  }
}

main().catch(() => {})
