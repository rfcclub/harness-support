// The note queue. Rules (stateful, so each is covered by a test):
//  - a note is never delivered twice (keyed by its text and source);
//  - one delivery carries at most `max` notes, best score first;
//  - every note carries its source and date.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export const MAX_NOTES = 3

export const noteKey = n => `${n.source}\u0000${String(n.text).trim().toLowerCase()}`

/** Pure: adds notes to a state, skipping any already queued or delivered. */
export function enqueue(state, notes) {
  const known = new Set([...state.pending, ...state.delivered].map(noteKey))
  const pending = [...state.pending]
  for (const n of notes) {
    if (!n || !n.text || !n.source) continue
    const k = noteKey(n)
    if (known.has(k)) continue
    known.add(k)
    pending.push({ text: n.text, source: n.source, date: n.date ?? null, score: n.score ?? 0 })
  }
  return { ...state, pending }
}

/** Pure: takes up to `max` notes, best first. Returns the notes and the new state. */
export function drain(state, max = MAX_NOTES) {
  const sorted = [...state.pending].sort((a, b) => b.score - a.score)
  const take = sorted.slice(0, max)
  const keys = new Set(take.map(noteKey))
  return {
    notes: take,
    state: { ...state, pending: state.pending.filter(n => !keys.has(noteKey(n))), delivered: [...state.delivered, ...take] },
  }
}

export const emptyState = () => ({ pending: [], delivered: [], offset: 0 })

export function loadState(file) {
  try {
    const s = JSON.parse(readFileSync(file, 'utf8'))
    return { ...emptyState(), ...s }
  } catch {
    return emptyState()
  }
}

export function saveState(file, state) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(state))
}

/** Text added to the agent's context. Labelled as memory, not live state. */
export function renderNotes(notes) {
  if (!notes.length) return ''
  const lines = notes.map(n => `- ${n.text} (source: ${n.source}${n.date ? `, dated ${n.date}` : ''})`)
  return ['[agent-should-know] Remembered facts. These are memory, not live state; read the live state before acting on them.', ...lines].join('\n')
}
