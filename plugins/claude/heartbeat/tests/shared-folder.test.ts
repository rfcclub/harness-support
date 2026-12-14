import { expect, mock, test } from 'claude-code/testing'

const HOME = '/tmp/heartbeat-test-home'
const CWD = '/work/project'
const MIN = 60_000
const START = 1_000_000

test('a tick claimed by another session in the folder while this one was checking is not repeated', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const store = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  mock.env(on, { HOME })
  on('session.id', () => ({ value: 'session-a' }))
  on('fs.read', (_, e) => {
    if (e.path !== `${HOME}/.heartbeat/config.json`) throw new Error('ENOENT')
    return { value: JSON.stringify({ startDelayMinutes: 0 }) }
  })
  // The other session fires while this one is still asking about its own state.
  let raced = 0
  on('session.info', () => {
    raced += 1
    store.set(`tick:${CWD}`, { lastFireAt: START + MIN })
    return { value: { state: { status: 'idle' } } } as never
  })
  const submitted: string[] = []
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  await clock.advance(MIN)

  expect(raced).toBeGreaterThan(0)
  expect(submitted).toEqual([])
})
