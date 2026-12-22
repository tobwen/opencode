export * as SessionPause from "./pause.js"

import { Clock, Context, Deferred, Duration, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { SessionSchema } from "./schema.js"

/**
 * The `/wait` pause state of one server process: the armed request a client asked for, and the deadline a running
 * countdown ends at. Both live in the service below instead of module globals, so two service instances in one
 * process never share pauses. In memory on purpose: a server restart releases every pause, so a forgotten wait
 * cannot keep a session stuck.
 */
export interface Interface {
  /**
   * Arms the next boundary for `seconds`. 0 (or less) cancels both an armed and a running pause, so the session
   * continues now.
   *
   * A request that arrives while a pause is already running replaces that pause: the new duration starts now, which
   * is what "wait 6" typed over "wait 5" means. The returned `restarted` tells the caller to announce the new
   * duration so clients restart their countdown.
   */
  readonly pause: (sessionID: SessionSchema.ID, seconds: number) => Effect.Effect<{ restarted: boolean }>
  /**
   * Starts the armed pause at this boundary and returns how long it runs, or undefined when nothing is armed.
   * Consuming the request here is what makes the wait begin at the interruption instead of when it was typed.
   */
  readonly start: (sessionID: SessionSchema.ID) => Effect.Effect<{ seconds: number } | undefined>
  /**
   * Sets the deadline of a running countdown without waiting. The caller publishes `PauseStarted` next and then
   * waits with `awaitDeadline`, so a `/wait 0` sent right after the announcement still finds the deadline and
   * cancels the pause instead of being lost in the window before it existed.
   */
  readonly begin: (sessionID: SessionSchema.ID, seconds: number) => Effect.Effect<void>
  /**
   * Waits a fresh pause of `seconds` and clears it. Used when a wait arrives as a queued control item, whose
   * duration belongs to that item rather than to an earlier `/wait` request. Resolves like `awaitDeadline`.
   */
  readonly pauseUntil: (sessionID: SessionSchema.ID, seconds: number) => Effect.Effect<boolean>
  /**
   * Waits until the running deadline passes or the pause is cancelled. Resolves true when the wait ended because
   * an interrupt cancelled it (see `interrupt`), false when it expired or a plain `/wait 0` resumed the work —
   * the caller must not fall through to the next boundary in the interrupted case. Costs one map lookup when
   * nothing is paused.
   */
  readonly awaitDeadline: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /**
   * Cancels the pause because the session is being interrupted, and records that fact for the waiting fiber:
   * a wake-up alone looks exactly like `/wait 0`, but the interrupted fiber must fail instead of continuing
   * into the next boundary and running the model. The record is consumed by `awaitDeadline` and cleared by
   * the next armed or running pause.
   */
  readonly interrupt: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Drops both the armed request and the running deadline, and wakes any fiber still waiting on it. */
  readonly release: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPause") {}

export const make = Effect.fn("SessionPause.make")(function* () {
  // The request a client typed but no boundary consumed yet.
  const armed = new Map<SessionSchema.ID, number>()
  // When the running countdown of a session ends, in epoch milliseconds.
  const deadlines = new Map<SessionSchema.ID, number>()
  // Fibers waiting in awaitDeadline, woken whenever a deadline changes so a replacing `/wait` or a `/wait 0`
  // takes effect at once instead of on the next poll.
  const waiters = new Map<SessionSchema.ID, Set<Deferred.Deferred<void>>>()
  // Sessions whose current wait ended by interrupt cancellation; consumed by the waiting fiber (see Interface.interrupt).
  const interrupted = new Set<SessionSchema.ID>()

  const wake = Effect.fn("SessionPause.wake")(function* (sessionID: SessionSchema.ID) {
    const waiting = waiters.get(sessionID)
    if (!waiting) return
    waiters.delete(sessionID)
    yield* Effect.forEach(waiting, (changed) => Deferred.succeed(changed, undefined), { discard: true })
  })

  const setDeadline = Effect.fn("SessionPause.setDeadline")(function* (sessionID: SessionSchema.ID, at: number) {
    // A fresh countdown supersedes any earlier interrupt cancellation of this session.
    interrupted.delete(sessionID)
    deadlines.set(sessionID, at)
    yield* wake(sessionID)
  })

  const pause = Effect.fn("SessionPause.pause")(function* (sessionID: SessionSchema.ID, seconds: number) {
    if (seconds <= 0) {
      armed.delete(sessionID)
      deadlines.delete(sessionID)
      yield* wake(sessionID)
      return { restarted: false }
    }
    if (deadlines.has(sessionID)) {
      // Replacing a running pause: consume the request here instead of leaving it for the next boundary, which
      // would otherwise wait again right after the restarted pause ended.
      armed.delete(sessionID)
      yield* setDeadline(sessionID, (yield* Clock.currentTimeMillis) + seconds * 1000)
      return { restarted: true }
    }
    interrupted.delete(sessionID)
    armed.set(sessionID, seconds)
    return { restarted: false }
  })

  const start = Effect.fn("SessionPause.start")(function* (sessionID: SessionSchema.ID) {
    const seconds = armed.get(sessionID)
    if (seconds === undefined) return undefined
    armed.delete(sessionID)
    yield* setDeadline(sessionID, (yield* Clock.currentTimeMillis) + seconds * 1000)
    return { seconds }
  })

  const begin = Effect.fn("SessionPause.begin")(function* (sessionID: SessionSchema.ID, seconds: number) {
    // The queued item carries the same request as the armed one: consuming it here drops the armed copy, or the
    // next boundary would count down a second time for one `/wait`.
    armed.delete(sessionID)
    yield* setDeadline(sessionID, (yield* Clock.currentTimeMillis) + seconds * 1000)
  })

  const awaitDeadline = Effect.fn("SessionPause.awaitDeadline")(function* (sessionID: SessionSchema.ID) {
    // The deadline this wait most recently observed. The ensuring below clears exactly that one on interruption,
    // so a wait ended by execution.interrupt cannot leave a stale deadline behind that the next `/wait` would
    // misread as a running pause.
    let seen: number | undefined
    const stopped = yield* Effect.gen(function* () {
      while (true) {
        const deadline = deadlines.get(sessionID)
        seen = deadline
        if (deadline === undefined) {
          // No countdown left: either it expired through the wake below, a plain `/wait 0` resumed the work, or
          // an interrupt cancelled it. Only the last case must stop the caller from continuing.
          const stopped = interrupted.has(sessionID)
          interrupted.delete(sessionID)
          return stopped
        }
        const now = yield* Clock.currentTimeMillis
        if (now >= deadline) {
          deadlines.delete(sessionID)
          yield* wake(sessionID)
          return false
        }
        // Sleep until the deadline or the next deadline change, whichever comes first, then re-read the deadline:
        // a replacing `/wait` extends the wait, a `/wait 0` ends it.
        const changed = yield* Deferred.make<void>()
        const waiting = waiters.get(sessionID) ?? new Set<Deferred.Deferred<void>>()
        waiting.add(changed)
        waiters.set(sessionID, waiting)
        yield* Effect.race(Deferred.await(changed), Effect.sleep(Duration.millis(deadline - now))).pipe(
          Effect.ensuring(Effect.sync(() => waiting.delete(changed))),
        )
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (seen !== undefined && deadlines.get(sessionID) === seen) deadlines.delete(sessionID)
        }),
      ),
    )
    return stopped
  })

  const pauseUntil = Effect.fn("SessionPause.pauseUntil")(function* (sessionID: SessionSchema.ID, seconds: number) {
    yield* begin(sessionID, seconds)
    return yield* awaitDeadline(sessionID)
  })

  const interrupt = Effect.fn("SessionPause.interrupt")(function* (sessionID: SessionSchema.ID) {
    armed.delete(sessionID)
    deadlines.delete(sessionID)
    interrupted.add(sessionID)
    yield* wake(sessionID)
  })

  // Drops both the armed request and the running deadline. Called when a session is removed: the maps are keyed
  // by session ID, so without this a deleted session leaves entries behind for the process lifetime.
  const release = Effect.fn("SessionPause.release")(function* (sessionID: SessionSchema.ID) {
    armed.delete(sessionID)
    deadlines.delete(sessionID)
    interrupted.delete(sessionID)
    yield* wake(sessionID)
  })

  return { pause, start, begin, pauseUntil, awaitDeadline, interrupt, release }
})

export const layer = Layer.effect(Service, make())

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
