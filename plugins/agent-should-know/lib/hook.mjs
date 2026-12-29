// Maps one harness hook event (Claude Code hook JSON) to a core call and
// returns the JSON the harness expects, or null for "no output".

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCore, readSince, sourcesFromConfig, transcriptText } from './core.mjs'
import { loadState, renderNotes, saveState } from './queue.mjs'

export function loadCore(home) {
  let text
  try { text = readFileSync(join(home, 'config.json'), 'utf8') } catch {}
  const { sources, options } = sourcesFromConfig(text, { execFileSync })
  return createCore({ sources, options, stateFile: join(home, 'state.json'), logFile: join(home, 'log.jsonl') })
}

const MESSAGE_FIELDS = ['message', 'text', 'content', 'body']

export function outgoingText(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return ''
  return MESSAGE_FIELDS.map(f => toolInput[f]).filter(v => typeof v === 'string').join('\n')
}

/** Follows the transcript from the saved offset and queues notes for what is new. */
export async function follow(core, home, transcriptPath, extra = '') {
  const file = join(home, 'state.json')
  const st = loadState(file)
  let text = extra
  if (transcriptPath) {
    const r = readSince(transcriptPath, st.offset ?? 0)
    text += '\n' + transcriptText(r.text)
    saveState(file, { ...loadState(file), offset: r.offset })
  }
  if (text.trim()) await core.observe(text, { known: '' })
}

export async function handle(core, home, event) {
  const name = event?.hook_event_name
  if (name === 'PreToolUse') {
    const msg = outgoingText(event.tool_input)
    if (!msg) return null
    const g = await core.gate(msg)
    if (!g.block) return null
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: g.reason } }
  }
  if (name === 'UserPromptSubmit' || name === 'PostToolUse') {
    try {
      await follow(core, home, event.transcript_path, name === 'UserPromptSubmit' ? String(event.prompt ?? '') : '')
    } catch {}
    const text = renderNotes(core.take())
    if (!text) return null
    return { hookSpecificOutput: { hookEventName: name, additionalContext: text } }
  }
  return null
}
