export * as SessionPause from "./pause.js"

import { Clock, Effect } from "effect"
import type { SessionSchema } from "./schema.js"

/**
 * The `/wait` pause. `armed` holds the seconds a client asked for; the next boundary consumes them and starts the
 * countdown there, so a wait typed during a long step still waits in full before the next action.
 * In memory on purpose: a server restart releases every pause, so a forgotten wait cannot keep a session stuck.
 */
const armed = new Map<SessionSchema.ID, number>()
const deadlines = new Map<SessionSchema.ID, number>()

/**
 * Arms the next boundary for `seconds`. 0 (or less) cancels both an armed and a running pause, so the session
 * continues now.
 *
 * A request that arrives while a pause is already running replaces that pause: the new duration starts now, which is
 * what "wait 6" typed over "wait 5" means. The returned `restarted` tells the caller to announce the new duration so
 * clients restart their countdown.
 */
export const pause = Effect.fn("SessionPause.pause")(function* (sessionID: SessionSchema.ID, seconds: number) {
  if (seconds <= 0) {
    armed.delete(sessionID)
    deadlines.delete(sessionID)
    return { restarted: false }
  }
  if (deadlines.has(sessionID)) {
    // Replacing a running pause: consume the request here instead of leaving it for the next boundary, which would
    // otherwise wait again right after the restarted pause ended.
    armed.delete(sessionID)
    deadlines.set(sessionID, (yield* Clock.currentTimeMillis) + seconds * 1000)
    return { restarted: true }
  }
  armed.set(sessionID, seconds)
  return { restarted: false }
})

/**
 * Starts the armed pause at this boundary and returns how long it runs, or undefined when nothing is armed.
 * Consuming the request here is what makes the wait begin at the interruption instead of when it was typed.
 */
export const start = Effect.fn("SessionPause.start")(function* (sessionID: SessionSchema.ID) {
  const seconds = armed.get(sessionID)
  if (seconds === undefined) return undefined
  armed.delete(sessionID)
  deadlines.set(sessionID, (yield* Clock.currentTimeMillis) + seconds * 1000)
  return { seconds }
})

/**
 * Waits a fresh pause of `seconds` and clears it. Used when a wait arrives as a queued control item, whose duration
 * belongs to that item rather than to an earlier `/wait` request.
 */
export const pauseUntil = Effect.fn("SessionPause.pauseUntil")(function* (
  sessionID: SessionSchema.ID,
  seconds: number,
) {
  // The queued item carries the same request as the armed one: consuming it here drops the armed copy,
  // or the next boundary would count down a second time for one `/wait`.
  armed.delete(sessionID)
  deadlines.set(sessionID, (yield* Clock.currentTimeMillis) + seconds * 1000)
  yield* awaitDeadline(sessionID)
})

/**
 * Drops both the armed request and the running deadline. Called when a session is removed: the maps are keyed by
 * session ID, so without this a deleted session leaves two entries behind for the process lifetime.
 */
export const release = (sessionID: SessionSchema.ID) => {
  armed.delete(sessionID)
  deadlines.delete(sessionID)
}

/**
 * Waits until the running deadline passes or `/wait 0` clears it. Costs one map lookup when nothing is paused.
 * The deadline is re-read on every poll, so a replacing `/wait` takes effect without restarting this wait.
 */
export const awaitDeadline = Effect.fn("SessionPause.awaitDeadline")(function* (sessionID: SessionSchema.ID) {
  while (true) {
    const deadline = deadlines.get(sessionID)
    if (deadline === undefined) return
    const now = yield* Clock.currentTimeMillis
    if (now >= deadline) {
      deadlines.delete(sessionID)
      return
    }
    yield* Effect.sleep(Math.min(deadline - now, 100))
  }
})
