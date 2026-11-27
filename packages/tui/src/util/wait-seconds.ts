import { MAX_WAIT_SECONDS } from "@opencode/schema/session-inbox"

/** Pause used by a bare `/wait`. */
export const DEFAULT_WAIT_SECONDS = 30

/**
 * The pause a `/wait` argument asks for, or undefined when the text is not a whole number of seconds within the
 * server's cap. Plain digits only: `Number()` would also read "1e3" and "0x10", which are typos here, not
 * durations, and a rejected request must never start an unexpected pause.
 */
export function parseWaitSeconds(raw: string): number | undefined {
  const text = raw.trim()
  if (text === "") return DEFAULT_WAIT_SECONDS
  if (!/^\d+$/.test(text)) return undefined
  const seconds = Number(text)
  return seconds <= MAX_WAIT_SECONDS ? seconds : undefined
}
