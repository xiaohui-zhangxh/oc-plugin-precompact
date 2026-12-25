export type PrecompactConfig = {
  /** Share of the model window at which a turn start compacts first, in (0, 1]. */
  trigger: number
  triggerLabel: string
  log: boolean
  dryRun: boolean
  skipChildSessions: boolean
  warning?: string
}

export const DEFAULT_TRIGGER_PERCENT = 50

export function parseTrigger(value: unknown): { fraction: number; label: string } | null {
  let percent: number | undefined
  if (typeof value === "number") {
    percent = value
  } else if (typeof value === "string") {
    const match = value.trim().match(/^(\d+(?:\.\d+)?)%$/)
    if (!match) return null
    percent = Number(match[1])
  }
  if (percent === undefined || !Number.isFinite(percent) || percent <= 0 || percent > 100) return null
  return { fraction: percent / 100, label: `${percent}%` }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/**
 * Reads options from the plugin entry:
 * `{ "precompact": { "trigger": "50%", "log": true, "dryRun": false, "skipChildSessions": false } }`.
 * Missing or invalid values fall back to defaults so a typo never blocks a turn.
 */
export function parsePrecompactOptions(options: unknown): PrecompactConfig {
  const root = record(options)
  const raw = record(root?.precompact) ?? root ?? {}
  const parsed = parseTrigger(raw.trigger)
  const trigger = parsed ?? { fraction: DEFAULT_TRIGGER_PERCENT / 100, label: `${DEFAULT_TRIGGER_PERCENT}%` }
  const warning =
    raw.trigger !== undefined && parsed === null
      ? `invalid precompact.trigger ${JSON.stringify(raw.trigger)}; using ${trigger.label}`
      : undefined
  return {
    trigger: trigger.fraction,
    triggerLabel: trigger.label,
    log: typeof raw.log === "boolean" ? raw.log : true,
    dryRun: raw.dryRun === true,
    skipChildSessions: raw.skipChildSessions === true,
    ...(warning ? { warning } : {}),
  }
}
