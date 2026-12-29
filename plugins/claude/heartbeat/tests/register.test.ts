import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const HOME = '/tmp/heartbeat-test-home'
const CWD = '/work/project'
const SESSION = 'session-a'
const MIN = 60_000

type Files = Record<string, string>

function world(on: On, files: Files) {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  mock.env(on, { HOME })
  on('session.id', () => ({ value: SESSION }))
  const submitted: string[] = []
  on('fs.read', (_, e) => {
    const text = files[e.path]
    if (text === undefined) throw new Error('ENOENT')
    return { value: text }
  })
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  return { clock, submitted }
}

test('ticks once after the start delay, then waits a full interval', async ($, on) => {
  const { clock, submitted } = world(on, {
    [`${HOME}/.heartbeat/config.json`]: JSON.stringify({ intervalMinutes: 60, startDelayMinutes: 5 }),
    [`${HOME}/.heartbeat/prompt.md`]: 'tick text\n',
  })
  on('ui.status', () => ({ value: undefined }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  await clock.advance(4 * MIN)
  expect(submitted).toEqual([])
  await clock.advance(1 * MIN)
  expect(submitted).toEqual(['tick text'])
  await clock.advance(30 * MIN)
  expect(submitted).toHaveLength(1)
  await clock.advance(30 * MIN)
  expect(submitted).toEqual(['tick text', 'tick text'])
})

test('uses the default prompt when no prompt file exists', async ($, on) => {
  const { clock, submitted } = world(on, {
    [`${HOME}/.heartbeat/config.json`]: JSON.stringify({ startDelayMinutes: 0 }),
  })
  on('ui.status', () => ({ value: undefined }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await clock.advance(1 * MIN)
  expect(submitted).toHaveLength(1)
  expect(submitted[0]).toContain('[heartbeat] Scheduled tick.')
})

test('a non-interactive session never ticks', async ($, on) => {
  const { clock, submitted } = world(on, {
    [`${HOME}/.heartbeat/config.json`]: JSON.stringify({ startDelayMinutes: 0 }),
  })
  await $.session.start({ cwd: CWD, surface: null, isInteractive: false })
  await clock.advance(120 * MIN)
  expect(submitted).toEqual([])
})

test('disabled or outside onlyIn never ticks', async ($, on) => {
  const files: Files = {
    [`${HOME}/.heartbeat/config.json`]: JSON.stringify({ startDelayMinutes: 0, onlyIn: ['/work/other'] }),
  }
  const { clock, submitted } = world(on, files)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await clock.advance(120 * MIN)
  expect(submitted).toEqual([])
  files[`${HOME}/.heartbeat/config.json`] = JSON.stringify({ startDelayMinutes: 0, enabled: false })
  await clock.advance(120 * MIN)
  expect(submitted).toEqual([])
})

test('a plugin loaded mid-session arms on the first completed turn', async ($, on) => {
  const { clock, submitted } = world(on, {
    [`${HOME}/.heartbeat/config.json`]: JSON.stringify({ startDelayMinutes: 0 }),
    [`${HOME}/.heartbeat/prompt.md`]: 'tick text',
  })
  const statuses: unknown[] = []
  on('ui.status', (_, e) => {
    statuses.push(e)
    return { value: undefined }
  })
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('session.cwd', () => ({ value: CWD }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await clock.advance(5 * MIN)
  expect(submitted).toEqual([])
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  expect(statuses.length).toBeGreaterThan(0)
  await clock.advance(59 * MIN)
  expect(submitted).toEqual([])
  await clock.advance(1 * MIN)
  expect(submitted).toEqual(['tick text'])
})

test('a tick recorded before a restart is not repeated inside the interval', async ($, on) => {
  const clock = mock.clock(on, { now: 10 * MIN })
  mock.store(on, { [`tick:${CWD}`]: { lastFireAt: 0 } })
  mock.env(on, { HOME })
  on('session.id', () => ({ value: SESSION }))
  const submitted: string[] = []
  on('fs.read', (_, e) => {
    if (e.path.endsWith('config.json')) return { value: JSON.stringify({ startDelayMinutes: 0 }) }
    throw new Error('ENOENT')
  })
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await clock.advance(49 * MIN)
  expect(submitted).toEqual([])
  await clock.advance(1 * MIN)
  expect(submitted).toHaveLength(1)
})

function activityWorld(on: On, state: { status: 'busy' | 'waiting' | 'idle' }) {
  const w = world(on, {
    [`${HOME}/.heartbeat/config.json`]: JSON.stringify({ intervalMinutes: 60, startDelayMinutes: 5 }),
    [`${HOME}/.heartbeat/prompt.md`]: 'tick text',
  })
  on('ui.status', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: CWD }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('session.info', () => ({ value: { transcriptPath: '', state: { status: state.status } } }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  return w
}

const done = (turnId: string, agentId?: string) =>
  ({ answer: 'done', durationMs: 1, isAborted: false, turnId, reason: 'answer' as const, ...(agentId ? { agentId } : {}) })

test('a turn restarts the quiet interval, from its start and from its end', async ($, on) => {
  const { clock, submitted } = activityWorld(on, { status: 'idle' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  await clock.advance(4 * MIN)
  await $.turn.start({ text: 'work', turnId: 't1' })
  await clock.advance(30 * MIN)
  await $.turn.complete(done('t1'))
  await clock.advance(59 * MIN)
  expect(submitted).toEqual([])
  await clock.advance(1 * MIN)
  expect(submitted).toEqual(['tick text'])

  await clock.advance(50 * MIN)
  await $.turn.start({ text: 'more', turnId: 't2' })
  await clock.advance(59 * MIN)
  expect(submitted).toHaveLength(1)
})

test('a subagent turn does not count as activity of the main conversation', async ($, on) => {
  const { clock, submitted } = activityWorld(on, { status: 'idle' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await clock.advance(4 * MIN)
  await $.turn.complete(done('s1', 'agent-1'))
  await clock.advance(1 * MIN)
  expect(submitted).toEqual(['tick text'])
})

test('no tick while the session is busy or waiting on the person', async ($, on) => {
  const state: { status: 'busy' | 'waiting' | 'idle' } = { status: 'busy' }
  const { clock, submitted } = activityWorld(on, state)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await clock.advance(180 * MIN)
  expect(submitted).toEqual([])
  state.status = 'waiting'
  await clock.advance(60 * MIN)
  expect(submitted).toEqual([])
  state.status = 'idle'
  await clock.advance(1 * MIN)
  expect(submitted).toEqual(['tick text'])
})

test('activity recorded by another session in the same folder does not hold this tick', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  // What a second session in the same folder leaves in the shared store, both
  // keyed by its own session id and under the older folder-only key.
  mock.store(on, { [`activity:${CWD}:session-b`]: 1_000_000, [`activity:${CWD}`]: 1_000_000 })
  mock.env(on, { HOME })
  on('session.id', () => ({ value: SESSION }))
  const submitted: string[] = []
  on('fs.read', (_, e) => {
    if (e.path.endsWith('config.json')) return { value: JSON.stringify({ startDelayMinutes: 5 }) }
    throw new Error('ENOENT')
  })
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await clock.advance(5 * MIN)
  expect(submitted).toHaveLength(1)
})

test('no tick while the shared state says to sleep', async ($, on) => {
  const files: Files = {
    [`${HOME}/.heartbeat/config.json`]: JSON.stringify({ startDelayMinutes: 0 }),
    [`${HOME}/.heartbeat/prompt.md`]: 'tick text',
    [`${HOME}/.heartbeat/state.json`]: JSON.stringify({ sleep_until: new Date(1_000_000 + 30 * MIN).toISOString() }),
  }
  const { clock, submitted } = world(on, files)
  on('ui.status', () => ({ value: undefined }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await clock.advance(29 * MIN)
  expect(submitted).toEqual([])
  await clock.advance(1 * MIN)
  expect(submitted).toEqual(['tick text'])
})

test('two sessions in different folders loaded into one module each get their own tick', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  mock.env(on, { HOME })
  let sessionId = 'session-a'
  on('session.id', () => ({ value: sessionId }))
  const submitted: string[] = []
  on('fs.read', (_, e) => {
    if (e.path.endsWith('config.json')) return { value: JSON.stringify({ startDelayMinutes: 0 }) }
    throw new Error('ENOENT')
  })
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/work/one', surface: 'terminal', isInteractive: true })
  sessionId = 'session-b'
  await $.session.start({ cwd: '/work/two', surface: 'terminal', isInteractive: true })
  await clock.advance(1 * MIN)
  expect(submitted).toHaveLength(2)
})
