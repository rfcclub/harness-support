import type { EngineInterface, Register } from 'claude-code'

import { DEFAULT_PROMPT, allowedHere, isDue, parseConfig } from './schedule'
import type { TickRecord } from './schedule'

const CHECK_MS = 60_000

/**
 * Heartbeat for Claude Code: every minute, check whether a tick is due and, if
 * so, submit the tick prompt as a turn of its own. The engine starts that turn
 * only once the session is idle, so a tick never interrupts running work.
 * The last tick time is kept in the plugin store per working directory, so a
 * reload or a restart does not tick twice inside one interval.
 */
// Module state starts over on every reload, so the timer is armed again.
let armed = false

async function arm($: EngineInterface, cwd: string): Promise<void> {
  if (armed) return
  armed = true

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
      const record = ((await $.store.get(key)) ?? {}) as TickRecord
      const now = await $.clock.now()
      if (!isDue({ now, startedAt, record, cfg })) return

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

  // A plugin installed while a session runs may load without a session.start;
  // the first completed turn arms it then.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (!armed && !e.agentId && (await $.session.surfaces()).length > 0) await arm($, await $.session.cwd())
    return result
  })
}
