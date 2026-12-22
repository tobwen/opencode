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
   * the caller must not fall through to the next boundary in the interrupted case. Returns false without
   * suspending when nothing is paused.
   */
  readonly awaitDeadline: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /**
   * Cancels the pause because the session is being interrupted, and records that fact for the waiting fiber:
   * a wake-up alone looks exactly like `/wait 0`, but the interrupted fiber must fail instead of continuing
   * into the next boundary and running the model. Recorded as an epoch advance (see the implementation), so a
   * `/wait` typed after the interrupt cannot erase the marker before the waiter consumes it, and a marker no
   * waiter consumed cannot leak into a later wait.
   */
  readonly interrupt: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Drops the armed request, the running deadline and the interrupt epoch, and wakes any fiber waiting on it. */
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
  // How often each session was interrupted. A waiter compares the epoch it started in against the current
  // one: an advance while it waited means an interrupt cancelled its countdown. Counting (instead of a
  // boolean flag) means a `/wait` typed after the interrupt cannot erase the marker before the waiter reads
  // it, and a marker with no waiter cannot leak into the next wait, which starts in the new epoch.
  const epochs = new Map<SessionSchema.ID, number>()

  const wake = Effect.fn("SessionPause.wake")(function* (sessionID: SessionSchema.ID) {
    const waiting = waiters.get(sessionID)
    if (!waiting) return
    waiters.delete(sessionID)
    yield* Effect.forEach(waiting, (changed) => Deferred.succeed(changed, undefined), { discard: true })
  })

  const setDeadline = Effect.fn("SessionPause.setDeadline")(function* (sessionID: SessionSchema.ID, at: number) {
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
    // Captured before the first suspension, when no other fiber can interleave: an interrupt that already
    // happened belongs to this wait's starting epoch and must not count as interrupting it; only an advance
    // after this point does.
    const epochAtStart = epochs.get(sessionID) ?? 0
    // The deadline this wait most recently observed. The ensuring below clears exactly that one on interruption,
    // so a wait ended by execution.interrupt cannot leave a stale deadline behind that the next `/wait` would
    // misread as a running pause.
    let seen: number | undefined
    const stopped = yield* Effect.gen(function* () {
      while (true) {
        // Register before reading state: a wake-up after registration lands on this deferred, and a change
        // before it is seen by the reads below — so no cancellation can land in the gap between reading the
        // deadline and sleeping on it (which would delay it until the old deadline passed).
        const changed = yield* Deferred.make<void>()
        const waiting = waiters.get(sessionID) ?? new Set<Deferred.Deferred<void>>()
        waiting.add(changed)
        waiters.set(sessionID, waiting)
        // An interrupt that landed while this wait was already running ends it now, even if a fresh `/wait`
        // has since set a new deadline: the interrupted turn must stop, not fall through to the next boundary.
        if ((epochs.get(sessionID) ?? 0) !== epochAtStart) {
          waiting.delete(changed)
          return true
        }
        const deadline = deadlines.get(sessionID)
        seen = deadline
        if (deadline === undefined) {
          waiting.delete(changed)
          return false
        }
        const now = yield* Clock.currentTimeMillis
        if ((epochs.get(sessionID) ?? 0) !== epochAtStart) {
          waiting.delete(changed)
          return true
        }
        if (now >= deadline) {
          if (deadlines.get(sessionID) === deadline) deadlines.delete(sessionID)
          waiting.delete(changed)
          yield* wake(sessionID)
          return false
        }
        // Sleep until the deadline or the next deadline change, whichever comes first, then re-read the deadline:
        // a replacing `/wait` extends the wait, a `/wait 0` ends it.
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
    epochs.set(sessionID, (epochs.get(sessionID) ?? 0) + 1)
    yield* wake(sessionID)
  })

  // Drops the armed request, the running deadline and the interrupt epoch. Called when a session is removed:
  // the maps are keyed by session ID, so without this a deleted session leaves entries behind for the process
  // lifetime.
  const release = Effect.fn("SessionPause.release")(function* (sessionID: SessionSchema.ID) {
    armed.delete(sessionID)
    deadlines.delete(sessionID)
    epochs.delete(sessionID)
    yield* wake(sessionID)
  })

  return { pause, start, begin, pauseUntil, awaitDeadline, interrupt, release }
})

export const layer = Layer.effect(Service, make())

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
