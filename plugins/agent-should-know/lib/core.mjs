// Harness-neutral core. A memory source is `{ name, search(query) }` returning
// `[{ text, score, date? }]` (score 0..1). Sources are configured per agent.

import { appendFileSync, mkdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { dirname } from 'node:path'
import { queriesFor, extractCues } from './cues.mjs'
import { MAX_NOTES, drain, enqueue, loadState, saveState } from './queue.mjs'

export const DEFAULTS = { noteThreshold: 0.5, gateThreshold: 0.85, gateBudgetMs: 1500, maxNotes: MAX_NOTES }

const withTimeout = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms).unref?.())])

/** Searches every source for every query. A failing source is reported as an error, never thrown. */
export async function searchAll(sources, queries, budgetMs) {
  const hits = []
  const errors = []
  await Promise.all(
    sources.flatMap(src =>
      queries.map(async q => {
        try {
          for (const h of (await withTimeout(Promise.resolve(src.search(q)), budgetMs)) ?? []) hits.push({ ...h, source: src.name, query: q })
        } catch (e) {
          errors.push({ source: src.name, error: String(e?.message ?? e) })
        }
      }),
    ),
  )
  return { hits, errors }
}

export function createCore({ sources = [], stateFile, logFile, options = {}, now = () => new Date() }) {
  const opt = { ...DEFAULTS, ...options }
  const log = rec => {
    if (!logFile) return
    try {
      mkdirSync(dirname(logFile), { recursive: true })
      appendFileSync(logFile, JSON.stringify({ at: now().toISOString(), ...rec }) + '\n')
    } catch {}
  }

  /** Background path: look up cues in text, queue the notes. Fails open. */
  async function observe(text, { known = '' } = {}) {
    try {
      const queries = queriesFor(text)
      if (!queries.length) return []
      const { hits, errors } = await searchAll(sources, queries, opt.gateBudgetMs * 2)
      for (const e of errors) log({ kind: 'source-error', ...e })
      const knownLower = String(known).toLowerCase()
      const notes = hits
        .filter(h => h.score >= opt.noteThreshold && !knownLower.includes(String(h.text).trim().toLowerCase()))
        .map(h => ({ text: h.text, source: h.source, date: h.date ?? null, score: h.score }))
      const state = enqueue(loadState(stateFile), notes)
      saveState(stateFile, state)
      return notes
    } catch (e) {
      log({ kind: 'observe-skipped', error: String(e?.message ?? e) })
      return []
    }
  }

  /** Takes up to maxNotes queued notes for injection. */
  function take() {
    const { notes, state } = drain(loadState(stateFile), opt.maxNotes)
    if (notes.length) saveState(stateFile, state)
    return notes
  }

  /**
   * Pre-send gate. Blocks only when a question in the message is answered by a
   * memory above the gate threshold. If it cannot decide within the budget, it
   * lets the send through and logs the miss.
   */
  async function gate(message) {
    const questions = extractCues(message).questions
    if (!questions.length) return { block: false }
    try {
      const { hits, errors } = await withTimeout(searchAll(sources, questions, opt.gateBudgetMs), opt.gateBudgetMs + 100)
      for (const e of errors) log({ kind: 'source-error', ...e })
      const answers = []
      for (const q of questions) {
        const best = hits.filter(h => h.query === q && h.score >= opt.gateThreshold).sort((a, b) => b.score - a.score)[0]
        if (best) answers.push({ question: q, text: best.text, source: best.source, date: best.date ?? null })
      }
      if (!answers.length) return { block: false }
      log({ kind: 'block', answers })
      const lines = answers.map(a => `- You asked: "${a.question}" Memory says: ${a.text} (source: ${a.source}${a.date ? `, dated ${a.date}` : ''})`)
      return {
        block: true,
        answers,
        reason: ['[agent-should-know] Memory already answers a question in this message. Revise the message; read live state if the fact may have changed.', ...lines].join('\n'),
      }
    } catch (e) {
      log({ kind: 'gate-timeout', error: String(e?.message ?? e) })
      return { block: false }
    }
  }

  /**
   * Layer diagnosis for a fact the agent did not use. For each source reports
   * stored (a search for the fact finds it), retrieved (it scores above the
   * note threshold for the query that was run) and delivered (it was queued or
   * injected, per the delivered list).
   */
  async function diagnose({ fact, query }) {
    const delivered = loadState(stateFile).delivered.some(n => String(n.text).toLowerCase().includes(String(fact).toLowerCase()))
    const rec = { kind: 'diagnosis', fact, query, sources: {} }
    for (const src of sources) {
      let stored = false
      let retrieved = false
      try {
        const own = (await withTimeout(Promise.resolve(src.search(fact)), opt.gateBudgetMs * 2)) ?? []
        stored = own.some(h => String(h.text).toLowerCase().includes(String(fact).toLowerCase()))
        const byQuery = (await withTimeout(Promise.resolve(src.search(query)), opt.gateBudgetMs * 2)) ?? []
        retrieved = byQuery.some(h => String(h.text).toLowerCase().includes(String(fact).toLowerCase()) && h.score >= opt.noteThreshold)
      } catch (e) {
        rec.sources[src.name] = { error: String(e?.message ?? e) }
        continue
      }
      rec.sources[src.name] = { stored, retrieved, delivered: retrieved && delivered }
    }
    log(rec)
    return rec
  }

  return { observe, take, gate, diagnose, options: opt }
}

/** Reads text appended to a file since `offset`. Returns the new text and offset. */
export function readSince(file, offset) {
  let size
  try {
    size = statSync(file).size
  } catch {
    return { text: '', offset }
  }
  if (size < offset) offset = 0
  if (size === offset) return { text: '', offset }
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.alloc(size - offset)
    readSync(fd, buf, 0, buf.length, offset)
    return { text: buf.toString('utf8'), offset: size }
  } finally {
    closeSync(fd)
  }
}

/** Text of the new assistant and user turns in a JSONL transcript chunk. */
export function transcriptText(chunk) {
  const parts = []
  for (const line of chunk.split('\n')) {
    if (!line.trim()) continue
    try {
      const m = JSON.parse(line)?.message
      const c = m?.content
      if (typeof c === 'string') parts.push(c)
      else if (Array.isArray(c)) for (const b of c) if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text)
    } catch {}
  }
  return parts.join('\n')
}

/** Sources from config: `{ name, file }` (JSONL of {text,date}) or `{ name, command }` (prints a JSON array). */
export function sourcesFromConfig(text, { execFileSync } = {}) {
  let cfg = {}
  try { cfg = JSON.parse(text ?? '{}') } catch {}
  const out = []
  for (const s of Array.isArray(cfg.sources) ? cfg.sources : []) {
    if (!s || typeof s.name !== 'string') continue
    if (typeof s.file === 'string') out.push({ name: s.name, search: q => fileSearch(s.file, q) })
    else if (Array.isArray(s.command) && execFileSync)
      out.push({ name: s.name, search: q => JSON.parse(execFileSync(s.command[0], [...s.command.slice(1), q], { timeout: 5000, encoding: 'utf8' })) })
  }
  return { sources: out, options: cfg.options ?? {} }
}

const words = t => new Set(String(t).toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])

export function fileSearch(file, query) {
  const q = words(query)
  if (!q.size) return []
  let lines = []
  try { lines = readFileSync(file, 'utf8').split('\n') } catch { return [] }
  const hits = []
  for (const l of lines) {
    if (!l.trim()) continue
    let e
    try { e = JSON.parse(l) } catch { continue }
    if (typeof e?.text !== 'string') continue
    const w = words(e.text)
    let n = 0
    for (const x of q) if (w.has(x)) n++
    if (n) hits.push({ text: e.text, date: e.date ?? null, score: n / q.size })
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, 3)
}
