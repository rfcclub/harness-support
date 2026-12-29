// Cue extraction: the cheap, deterministic first pass. A small model may refine
// the result, but a quiet turn must cost no model call, so this runs first.

const STOP = new Set(['I', 'The', 'A', 'An', 'This', 'That', 'It', 'We', 'You', 'If', 'And', 'But', 'So', 'Do', 'Does', 'Is', 'Are', 'Can', 'Could', 'Should', 'Would', 'What', 'Which', 'Where', 'When', 'Who', 'How', 'Why', 'Please', 'Also', 'Then', 'Now'])

const sentences = text => String(text ?? '').split(/(?<=[.?!])\s+|\n+/).map(s => s.trim()).filter(Boolean)

export function extractCues(text) {
  const out = { names: [], questions: [], claims: [], commitments: [] }
  const seen = new Set()
  for (const s of sentences(text)) {
    if (s.endsWith('?')) out.questions.push(s)
    else if (/\b(is|are|was|were|currently|runs?|uses?|lives?|has|have)\b/i.test(s) && /\b(now|currently|today|already|always|still)\b|\bis\b/i.test(s)) out.claims.push(s)
    if (/\b(I will|I'll|I am going to|next I|will do|todo|to do)\b/i.test(s)) out.commitments.push(s)
    // Mid-sentence capitalised words and identifiers with `-`, `_` or digits.
    for (const m of s.matchAll(/(?<!^)(?<![.?!]\s)\b([A-Z][A-Za-z0-9]{2,}|[a-z]+(?:[-_][a-z0-9]+)+)\b/g)) {
      const n = m[1]
      if (STOP.has(n) || seen.has(n)) continue
      seen.add(n)
      out.names.push(n)
    }
  }
  return out
}

/** The queries worth searching for a piece of text: each question alone, then claims, then names. */
export function queriesFor(text, limit = 6) {
  const c = extractCues(text)
  const qs = [...c.questions, ...c.claims, ...c.commitments]
  if (c.names.length) qs.push(c.names.slice(0, 5).join(' '))
  return [...new Set(qs)].slice(0, limit)
}
