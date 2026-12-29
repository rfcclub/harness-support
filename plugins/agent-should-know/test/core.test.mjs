import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCore } from '../lib/core.mjs'
import { extractCues } from '../lib/cues.mjs'
import { drain, emptyState, enqueue } from '../lib/queue.mjs'
import { handle } from '../lib/hook.mjs'

const dir = () => mkdtempSync(join(tmpdir(), 'asw-'))
const src = (name, rows) => ({
  name,
  search: q => rows.filter(r => r.when.test(q)).map(r => ({ text: r.text, score: r.score, date: r.date })),
})

const episodic = src('episodic', [{ when: /deploy host/i, text: 'The deploy host is the build box.', score: 0.95, date: '2026-11-02' }])
const longterm = src('long-term', [{ when: /backup schedule/i, text: 'Backups run nightly.', score: 0.9, date: '2026-11-10' }])

function make(sources, options) {
  const d = dir()
  return { d, core: createCore({ sources, options, stateFile: join(d, 'state.json'), logFile: join(d, 'log.jsonl') }) }
}

test('cues: questions, names and commitments', () => {
  const c = extractCues('Next I will restart the worker. Which deploy host should I use for Atlas?')
  assert.deepEqual(c.questions, ['Which deploy host should I use for Atlas?'])
  assert.ok(c.names.includes('Atlas'))
  assert.equal(c.commitments.length, 1)
})

test('gate blocks questions memory answers, names the source, lets the third through', async () => {
  const { core } = make([episodic, longterm])
  const a = await core.gate('Which deploy host should I use?')
  assert.equal(a.block, true)
  assert.match(a.reason, /source: episodic/)
  assert.match(a.reason, /dated 2026-11-02/)
  const b = await core.gate('What is the backup schedule for the colony?')
  assert.equal(b.block, true)
  assert.match(b.reason, /source: long-term/)
  const c = await core.gate('Which colour should the logo be?')
  assert.equal(c.block, false)
})

test('gate ignores a weak match and a message with no question', async () => {
  const weak = src('s', [{ when: /./, text: 'maybe', score: 0.5 }])
  const { core } = make([weak])
  assert.equal((await core.gate('Which deploy host?')).block, false)
  assert.equal((await core.gate('I will use the deploy host.')).block, false)
})

test('gate fails open on a slow or failing source, and logs it', async () => {
  const slow = { name: 'slow', search: () => new Promise(r => setTimeout(() => r([{ text: 'x', score: 1 }]), 400)) }
  const bad = { name: 'bad', search: () => { throw new Error('down') } }
  const { core, d } = make([slow, bad], { gateBudgetMs: 50 })
  assert.equal((await core.gate('Which deploy host?')).block, false)
  assert.match(readFileSync(join(d, 'log.jsonl'), 'utf8'), /source-error/)
})

test('queue: at most three notes per delivery, none repeated', () => {
  const notes = [1, 2, 3, 4, 5].map(i => ({ text: `fact ${i}`, source: 's', score: i / 10 }))
  let s = enqueue(emptyState(), notes)
  s = enqueue(s, notes)
  assert.equal(s.pending.length, 5)
  const first = drain(s, 3)
  assert.deepEqual(first.notes.map(n => n.text), ['fact 5', 'fact 4', 'fact 3'])
  const again = enqueue(first.state, notes)
  const second = drain(again, 3)
  assert.deepEqual(second.notes.map(n => n.text), ['fact 2', 'fact 1'])
  assert.equal(drain(enqueue(second.state, notes), 3).notes.length, 0)
})

test('observe queues a note once; a reminder arrives after 20 tool calls with no owner message', async () => {
  const { core, d } = make([episodic])
  const transcript = join(d, 't.jsonl')
  writeFileSync(transcript, '')
  const line = text => JSON.stringify({ message: { content: [{ type: 'text', text }] } }) + '\n'
  let got = null
  for (let i = 0; i < 22; i++) {
    appendFileSync(transcript, line(i === 10 ? 'Which deploy host runs the build?' : `step ${i} done`))
    const out = await handle(core, d, { hook_event_name: 'PostToolUse', transcript_path: transcript })
    if (out && !got) got = { i, out }
    else if (out) assert.fail('note repeated')
  }
  assert.equal(got.i, 10)
  assert.match(got.out.hookSpecificOutput.additionalContext, /deploy host is the build box.*episodic.*2026-11-02/)
})

test('a quiet turn makes no source call', async () => {
  let calls = 0
  const { core } = make([{ name: 's', search: () => { calls++; return [] } }])
  await core.observe('ok, done.')
  assert.equal(calls, 0)
})

test('pre-send hook output denies with the reason; unrelated tools pass', async () => {
  const { core, d } = make([episodic])
  const out = await handle(core, d, { hook_event_name: 'PreToolUse', tool_input: { text: 'Which deploy host should I use?' } })
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(await handle(core, d, { hook_event_name: 'PreToolUse', tool_input: { command: 'ls' } }), null)
})

test('diagnosis states stored / retrieved / delivered per source', async () => {
  const stored = { name: 'stored-only', search: q => (/Atlas/.test(q) ? [{ text: 'Atlas uses port 9', score: 0.9 }] : []) }
  const blind = { name: 'empty', search: () => [] }
  const { core } = make([stored, blind])
  const r = await core.diagnose({ fact: 'Atlas uses port 9', query: 'which port' })
  assert.deepEqual(r.sources['stored-only'], { stored: true, retrieved: false, delivered: false })
  assert.deepEqual(r.sources.empty, { stored: false, retrieved: false, delivered: false })
  const ok = await core.diagnose({ fact: 'Atlas uses port 9', query: 'Atlas port' })
  assert.deepEqual(ok.sources['stored-only'], { stored: true, retrieved: true, delivered: false })
  await core.observe('What port does Atlas use?')
  core.take()
  const d3 = await core.diagnose({ fact: 'Atlas uses port 9', query: 'Atlas port' })
  assert.equal(d3.sources['stored-only'].delivered, true)
})
