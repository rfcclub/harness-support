import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const HOME = '/tmp/heartbeat-test-home'
const CWD = '/work/project'
const MIN = 60_000

type Files = Record<string, string>

function world(on: On, files: Files) {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  mock.env(on, { HOME })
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
  await clock.advance(1 * MIN)
  expect(submitted).toEqual(['tick text'])
})

test('a tick recorded before a restart is not repeated inside the interval', async ($, on) => {
  const clock = mock.clock(on, { now: 10 * MIN })
  mock.store(on, { [`tick:${CWD}`]: { lastFireAt: 0 } })
  mock.env(on, { HOME })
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
