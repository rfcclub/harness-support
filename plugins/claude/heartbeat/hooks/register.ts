import type { EngineInterface, Register } from 'claude-code'

import { DEFAULT_PROMPT, allowedHere, isAsleep, isDue, parseConfig } from './schedule'
import type { TickRecord } from './schedule'

const CHECK_MS = 60_000

/**
 * Heartbeat for Claude Code: every minute, check whether a tick is due and, if
 * so, submit the tick prompt as a turn of its own. The engine starts that turn
 * only once the session is idle, so a tick never interrupts running work.
 * The last tick time is kept in the plugin store per working directory, so a
 * reload or a restart does not tick twice inside one interval.
 *
 * A tick is for a quiet session: none is submitted while the session is busy or
 * waiting on the person, or until a full interval has passed since the last turn
 * of this session's main conversation started or ended. This gate is specific to this mod;
 * the shared schedule rule in `isDue` is unchanged.
 */
// Module state starts over on every reload, so the timer is armed again.
// A host that runs several sessions in one process may load this module once and
// share it, so the state is kept per session id: each session arms its own timer.
const armedCwds = new Map<string, string>()

// The store is shared by every session, so the record is keyed by session too:
// work in another session in the same folder is not this one's activity.
const activityKey = async ($: EngineInterface, cwd: string) => `activity:${cwd}:${await $.session.id()}`

/** Records that the main conversation was just active, once the timer is armed. */
async function markActivity($: EngineInterface): Promise<void> {
  try {
    const armedCwd = armedCwds.get(await $.session.id())
    if (armedCwd === undefined) return
    await $.store.set(await activityKey($, armedCwd), await $.clock.now())
  } catch {}
}

async function arm($: EngineInterface, cwd: string): Promise<void> {
  const sessionId = await $.session.id()
  if (armedCwds.has(sessionId)) return
  armedCwds.set(sessionId, cwd)

  const startedAt = await $.clock.now()
  const home = (await $.env.get('HEARTBEAT_HOME')) || `${(await $.env.get('HOME')) ?? ''}/.heartbeat`
  const key = `tick:${cwd}`
  let checking = false

  const readText = async (path: string): Promise<string | undefined> => {
    try {
      return String(await $.fs.read(path))
    } catch {
      return undefined
    }
  }

  const cfg0 = parseConfig(await readText(`${home}/config.json`), home)
  if (!cfg0.enabled || !allowedHere(cfg0, cwd)) {
    $.ui.status('heartbeat: off here')
  } else {
    const first = new Date(startedAt + cfg0.startDelayMinutes * 60_000)
    $.ui.status(`heartbeat: armed, every ${cfg0.intervalMinutes} min, not before ${first.toLocaleTimeString()}`)
  }

  $.clock.every(CHECK_MS, async () => {
    if (checking) return
    checking = true
    try {
      const cfg = parseConfig(await readText(`${home}/config.json`), home)
      if (!allowedHere(cfg, cwd)) return
      const now = await $.clock.now()
      const due = async () => isDue({ now, startedAt, record: ((await $.store.get(key)) ?? {}) as TickRecord, cfg })
      if (!(await due())) return
      if (isAsleep(await readText(`${home}/state.json`), now)) return
      const activeAt = (await $.store.get(await activityKey($, cwd))) as number | undefined
      if (activeAt != null && now - activeAt < cfg.intervalMinutes * 60_000) return
      // A session that has not reported a state is not held back on that account.
      const status = await $.session.info().then(info => info.state?.status, () => undefined)
      if (status !== undefined && status !== 'idle') return

      // Another session in this folder may have fired while the checks above were awaited.
      if (!(await due())) return
      await $.store.set(key, { lastFireAt: now, pendingSince: now })
      const text = (await readText(cfg.promptFile))?.trim() || DEFAULT_PROMPT
      $.ui.status(`heartbeat: tick queued ${new Date(now).toLocaleTimeString()}`)
      await $.prompt.submit({ text })
      await $.store.set(key, { lastFireAt: now })
    } finally {
      checking = false
    }
  })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    if (e.isInteractive) await arm($, e.cwd)
    return result
  })

  on('turn.start', async ($, e, next) => {
    if (!e.agentId) await markActivity($)
    return next(e)
  })

  // A plugin installed while a session runs may load without a session.start;
  // the first completed turn arms it then.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId) return result
    if (!armedCwds.has(await $.session.id()) && (await $.session.surfaces()).length > 0) await arm($, await $.session.cwd())
    await markActivity($)
    return result
  })
}
