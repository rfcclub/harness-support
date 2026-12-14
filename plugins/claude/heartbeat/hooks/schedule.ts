// The schedule rule and configuration parsing, kept in step with
// mcp/heartbeat/lib/core.mjs (a mod cannot import files outside its folder).

export const DEFAULT_PROMPT = [
  '[heartbeat] Scheduled tick.',
  '1. If work is unfinished (a running script, a task you were given), continue it first.',
  '2. Take tasks from the queue with heartbeat_tick, one after another, until it reports idle or you have done five.',
  '3. If the queue has nothing due, read the live state of the work you are responsible for, queue concrete next steps and take them. If there is truly nothing, you may call heartbeat_sleep.',
  '4. Keep every standing rule. Ask before destructive or irreversible actions.',
  '5. Report to the owner only when there is a result worth reporting; otherwise stay silent.',
].join('\n')

export type HeartbeatConfig = {
  enabled: boolean
  intervalMinutes: number
  startDelayMinutes: number
  promptFile: string
  onlyIn: string[] | null
}

export type TickRecord = { lastFireAt?: number; pendingSince?: number }

const positive = (value: unknown, fallback: number): number => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** Parses the text of <home>/config.json; missing or invalid fields take defaults. */
export function parseConfig(text: string | undefined, home: string): HeartbeatConfig {
  let raw: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(text ?? '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>
  } catch {}
  const delay = Number(raw.startDelayMinutes)
  return {
    enabled: raw.enabled !== false,
    intervalMinutes: positive(raw.intervalMinutes, 60),
    startDelayMinutes: raw.startDelayMinutes !== undefined && delay >= 0 ? delay : 5,
    promptFile: typeof raw.promptFile === 'string' && raw.promptFile ? raw.promptFile : `${home}/prompt.md`,
    onlyIn: Array.isArray(raw.onlyIn) ? raw.onlyIn.filter((p): p is string => typeof p === 'string' && p !== '') : null,
  }
}

export function allowedHere(cfg: HeartbeatConfig, cwd: string): boolean {
  if (!cfg.onlyIn) return true
  const norm = (p: string) => p.replace(/\/+$/, '')
  return cfg.onlyIn.some(root => cwd === norm(root) || cwd.startsWith(norm(root) + '/'))
}

/** Whether <home>/state.json, as `heartbeat_sleep` writes it, asks for quiet at `now`. */
export function isAsleep(stateText: string | undefined, now: number): boolean {
  try {
    return Date.parse(JSON.parse(stateText ?? '{}')?.sleep_until ?? '') > now
  } catch {
    return false
  }
}

export function isDue(a: { now: number; startedAt: number; record: TickRecord; cfg: HeartbeatConfig }): boolean {
  const { now, startedAt, record, cfg } = a
  if (!cfg.enabled) return false
  const interval = cfg.intervalMinutes * 60_000
  if (now - startedAt < cfg.startDelayMinutes * 60_000) return false
  if (record.pendingSince != null && now - record.pendingSince < interval) return false
  return record.lastFireAt == null || now - record.lastFireAt >= interval
}
