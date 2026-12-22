export * as SessionInbox from "./inbox.js"

import { and, asc, eq, inArray, or } from "drizzle-orm"
import { absurd, Array, Clock, Context, DateTime, Deferred, Duration, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import {
  Compaction,
  CompactionPayload,
  Delivery,
  Info,
  Item,
  MediaInfo,
  MediaUser,
  MediaUserPayload,
  Move,
  MovePayload,
  Synthetic,
  SyntheticPayload,
  User,
  UserPayload,
  Wait,
  WaitPayload,
} from "@opencode/schema/session-inbox"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { SessionDoorbell } from "./doorbell.js"
import { NotFoundError } from "./error.js"
import { SessionEvent } from "./event.js"
import { SessionBlob } from "./blob.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionStored } from "./stored.js"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "./sql.js"
import { SessionHistory } from "./history.js"

type DatabaseService = Database.Interface["db"]

export {
  Compaction,
  CompactionPayload,
  Delivery,
  Info,
  Item,
  MediaInfo,
  MediaUser,
  MediaUserPayload,
  Move,
  MovePayload,
  Synthetic,
  SyntheticPayload,
  User,
  UserPayload,
  Wait,
  WaitPayload,
}

/**
 * Which pending input `promote` may consume: "steer" promotes steers only (a step
 * boundary mid-work), while "input" also allows one queued input when no steers are
 * waiting (the idle boundary, where the Session picks up fresh work).
 */
export type Promotable = "input" | "steer"

/**
 * How far past steers a boundary may reach into the queue: "steer" takes steers only, "control"
 * also takes a control at the queue head while queued prompts stay parked, and "input" also takes
 * a queued prompt there.
 */
export type Reach = Promotable | "control"

const decodeItem = Schema.decodeUnknownSync(Item)
const decodeMediaUser = Schema.decodeUnknownSync(MediaUserPayload)
const decodeStoredUser = Schema.decodeUnknownSync(SessionStored.UserPayload)
const encodeStoredUser = Schema.encodeSync(SessionStored.UserPayload)
const decodeSynthetic = Schema.decodeUnknownSync(SyntheticPayload)
const encodeSynthetic = Schema.encodeSync(SyntheticPayload)
const encodeCompaction = Schema.encodeSync(CompactionPayload)
const decodeMove = Schema.decodeUnknownSync(MovePayload)
const encodeMove = Schema.encodeSync(MovePayload)
const decodeWait = Schema.decodeUnknownSync(WaitPayload)
const encodeWait = Schema.encodeSync(WaitPayload)
/**
 * How long a boundary waits for an editing client before it drops the hold and delivers anyway. Five minutes is
 * long enough for a human to finish an edit, and short enough that a crashed editing client cannot stall the
 * session forever; the timeout drops only the held head item this boundary waited on, never unrelated edits.
 */
const HOLD_TIMEOUT_MS = 5 * 60_000
type PendingRef = { readonly id: SessionMessage.ID; readonly sessionID: SessionSchema.ID }

export class LifecycleConflict extends Schema.TaggedError<LifecycleConflict>()("SessionInbox.LifecycleConflict", {
  id: SessionMessage.ID,
}) {}

function matches<Type extends Item["type"]>(
  stored: Info,
  request: PendingRef & { readonly type: Type },
): stored is Extract<Info, { readonly type: Type }> {
  return stored.sessionID === request.sessionID && stored.type === request.type
}

const fromRow = (row: typeof SessionInboxTable.$inferSelect): Info => ({
  id: row.id,
  sessionID: row.session_id,
  time: { created: DateTime.makeUnsafe(row.time_created) },
  ...decodeItem(row),
})

export const find = Effect.fn("SessionInbox.find")(function* (db: DatabaseService, id: SessionMessage.ID) {
  const row = yield* db.select().from(SessionInboxTable).where(eq(SessionInboxTable.id, id)).get().pipe(Effect.orDie)
  if (row === undefined) return undefined
  const [hydrated] = yield* SessionBlob.hydrateInbox(db, [row])
  return hydrated && fromRow(hydrated)
})

const promotedFromMessage = Effect.fn("SessionInbox.promotedFromMessage")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  id: SessionMessage.ID,
  delivery: Delivery,
) {
  const row = yield* db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, id))
    .get()
    .pipe(Effect.orDie)
  if (row === undefined) return undefined
  if (row.session_id !== sessionID || (row.type !== "user" && row.type !== "synthetic"))
    return yield* new LifecycleConflict({ id })
  const [message] = yield* SessionHistory.decodeMessageRows(db, [row]).pipe(Effect.orDie)
  if (!message) return undefined
  const base = { id, sessionID, time: { created: message.time.created }, delivery }
  if (message.type === "user")
    return User.make({
      ...base,
      type: "user",
      payload: UserPayload.make({
        text: message.text,
        files: message.files,
        agents: message.agents,
        skills: message.skills,
        metadata: message.metadata,
      }),
    })
  if (message.type === "synthetic")
    return Synthetic.make({
      ...base,
      type: "synthetic",
      payload: SyntheticPayload.make({
        text: message.text,
        description: message.description,
        metadata: message.metadata,
      }),
    })
})

export type Interface = Effect.Success<ReturnType<typeof make>>

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionInbox") {}

export const make = Effect.fn("SessionInbox.make")(function* () {
  const database = yield* Database.Service
  const db = database.db
  const bus = yield* Bus.Service
  const locks = KeyedMutex.makeUnsafe<SessionSchema.ID>()

  const serialized = <A, E, R>(sessionID: SessionSchema.ID, effect: Effect.Effect<A, E, R>) =>
    locks.withLock(sessionID)(effect)

  // Pending prompts whose delivery waits at its boundary because a client edits them, keyed by inbox item so an
  // edit only holds its own prompt. The state lives in this service instead of module globals, so two service
  // instances in one process never share holds. In memory on purpose: a server restart releases every hold, so
  // no stale state can keep a loop waiting.
  const holds = new Map<SessionSchema.ID, Map<SessionMessage.ID, Delivery>>()
  // Boundaries waiting in awaitHold, woken on every hold or pending-plan change so they re-check at once
  // instead of polling.
  const holdWaiters = new Map<SessionSchema.ID, Set<Deferred.Deferred<void>>>()

  const signalHold = Effect.fn("SessionInbox.signalHold")(function* (sessionID: SessionSchema.ID) {
    const waiting = holdWaiters.get(sessionID)
    if (!waiting) return
    holdWaiters.delete(sessionID)
    yield* Effect.forEach(waiting, (changed) => Deferred.succeed(changed, undefined), { discard: true })
  })

  const held = (sessionID: SessionSchema.ID) => (holds.get(sessionID)?.size ?? 0) > 0
  const heldItem = (sessionID: SessionSchema.ID, inboxID: SessionMessage.ID) =>
    holds.get(sessionID)?.has(inboxID) ?? false

  // Whether this exact pending item (with this delivery) exists, reading only its id/delivery columns —
  // validating a hold must not hydrate every pending prompt's payload just to find one ID.
  const hasPending = Effect.fn("SessionInbox.hasPending")(function* (
    sessionID: SessionSchema.ID,
    inboxID: SessionMessage.ID,
    delivery: Delivery,
  ) {
    const row = yield* db
      .select({ delivery: SessionInboxTable.delivery })
      .from(SessionInboxTable)
      .where(and(eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.id, inboxID)))
      .get()
      .pipe(Effect.orDie)
    return row?.delivery === delivery
  })
  const hold = Effect.fn("SessionInbox.hold")(function* (
    sessionID: SessionSchema.ID,
    inboxID: SessionMessage.ID,
    delivery: Delivery,
  ) {
    const items = holds.get(sessionID) ?? new Map<SessionMessage.ID, Delivery>()
    items.set(inboxID, delivery)
    holds.set(sessionID, items)
    yield* signalHold(sessionID)
  })

  const release = Effect.fn("SessionInbox.release")(function* (
    sessionID: SessionSchema.ID,
    inboxID: SessionMessage.ID,
  ) {
    const items = holds.get(sessionID)
    if (!items) return
    items.delete(inboxID)
    if (items.size === 0) holds.delete(sessionID)
    yield* signalHold(sessionID)
  })

  /** Drops every hold of a session. Called when the session is removed, so its entries cannot outlive it. */
  const releaseAll = Effect.fn("SessionInbox.releaseAll")(function* (sessionID: SessionSchema.ID) {
    holds.delete(sessionID)
    yield* signalHold(sessionID)
  })

  // A delivery change (steer/queue) must follow the held item, or awaitHold would keep waiting for the old scope.
  // Only an existing hold is updated: steering an unheld prompt must not silently create one.
  const updateHold = Effect.fn("SessionInbox.updateHold")(function* (
    sessionID: SessionSchema.ID,
    inboxID: SessionMessage.ID,
    delivery: Delivery,
  ) {
    const items = holds.get(sessionID)
    if (!items?.has(inboxID)) return
    items.set(inboxID, delivery)
    yield* signalHold(sessionID)
  })

  /**
   * Waits while a client edits the first item this boundary would handle, so the edit lands before its
   * delivery. A held later item truncates the promote batch instead of stalling the boundary, so only the head
   * waits here. Gives up after five minutes and drops only that head item's hold, so a crashed editing client
   * neither stalls delivery forever nor cancels edits to other prompts that are still in progress.
   */
  const awaitHold = Effect.fn("SessionInbox.awaitHold")(function* (sessionID: SessionSchema.ID, scope: Scope) {
    const reach: Reach = scope === "steer" ? "steer" : "input"
    const deadline = (yield* Clock.currentTimeMillis) + HOLD_TIMEOUT_MS
    while (true) {
      // Register before reading state: a hold change signaled after registration wakes this waiter, and a
      // change before it is seen by the read below — so no wake-up can land in the gap between reading the
      // plan and sleeping on it (which would stall delivery until the five-minute timeout).
      const changed = yield* Deferred.make<void>()
      const waiting = holdWaiters.get(sessionID) ?? new Set<Deferred.Deferred<void>>()
      waiting.add(changed)
      holdWaiters.set(sessionID, waiting)
      const first = head(plan(yield* pending(db, sessionID), reach))
      if (!first || !heldItem(sessionID, first.id)) {
        waiting.delete(changed)
        return
      }
      const remaining = deadline - (yield* Clock.currentTimeMillis)
      if (remaining <= 0) {
        waiting.delete(changed)
        // Drop only this head item's hold: holds on later prompts belong to edits still in progress.
        yield* release(sessionID, first.id)
        // Say so: delivery resumes, but an edit that never landed needs a trace of why it was dropped.
        yield* Effect.logWarning("released pending-prompt hold after the five-minute edit timeout", {
          sessionID,
          inboxIDs: [first.id],
        })
        return
      }
      // Sleep until the next hold or plan change or the deadline, whichever comes first, then re-check.
      yield* Effect.race(Deferred.await(changed), Effect.sleep(Duration.millis(remaining))).pipe(
        Effect.ensuring(Effect.sync(() => waiting.delete(changed))),
      )
    }
  })
  const publishMutation = <A, E, R>(input: PendingRef, effect: Effect.Effect<A, E, R>) =>
    serialized(input.sessionID, effect).pipe(
      Effect.asVoid,
      // Bus projectors abort their transaction through the defect channel.
      Effect.catchDefect((defect) => (defect instanceof LifecycleConflict ? Effect.fail(defect) : Effect.die(defect))),
    )

  /** First admission wins for matching Session and type, without preparing a new payload. */
  const reconcile = Effect.fn("SessionInbox.reconcile")(function* <Type extends Item["type"]>(request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly type: Type
    readonly delivery: Delivery
  }) {
    const existing =
      (yield* find(db, request.id)) ?? (yield* promotedFromMessage(db, request.sessionID, request.id, request.delivery))
    if (existing === undefined) return undefined
    if (existing.type === "compaction" || !matches(existing, request))
      return yield* new LifecycleConflict({ id: request.id })
    return existing
  })

  /**
   * Admits pending work. `wake` rings the doorbell atomically with the admission; a reconciled
   * duplicate never rings again, so replaying an outbox cannot revive a stopped Session.
   */
  const admit = Effect.fn("SessionInbox.admit")(function* <Type extends Item["type"]>(request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: Item & { readonly type: Type }
    readonly wake?: boolean
  }) {
    const existing = yield* reconcile({ ...request, type: request.item.type, delivery: request.item.delivery })
    if (existing !== undefined) return existing
    const admitted = yield* bus
      .publish(
        SessionEvent.InboxEnqueued,
        {
          inboxID: request.id,
          sessionID: request.sessionID,
          item: request.item,
        },
        request.wake ? { commit: () => SessionDoorbell.ring(db, request.sessionID) } : undefined,
      )
      .pipe(
        Effect.map((event) =>
          Info.make({
            id: request.id,
            sessionID: request.sessionID,
            time: { created: DateTime.makeUnsafe(event.created) },
            ...request.item,
          }),
        ),
        Effect.catchDefect(
          (defect): Effect.Effect<Info, LifecycleConflict | NotFoundError> =>
            defect instanceof NotFoundError
              ? Effect.fail(defect)
              : defect instanceof LifecycleConflict
                ? find(db, request.id).pipe(
                    Effect.flatMap((stored) => (stored === undefined ? Effect.fail(defect) : Effect.succeed(stored))),
                  )
                : Effect.die(defect),
        ),
      )
    if (!matches(admitted, { ...request, type: request.item.type }))
      return yield* new LifecycleConflict({ id: request.id })
    // A new admission can change which item a waiting boundary would deliver first, so wake it to re-plan.
    yield* signalHold(request.sessionID)
    return admitted
  })

  /** Admits a compaction request, coalescing with a pending one. Every accepted request rings the doorbell. */
  const admitCompaction = Effect.fn("SessionInbox.admitCompaction")(function* (input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly delivery: Delivery
    readonly wake?: boolean
  }) {
    const wake = input.wake ?? true
    const coalesced = <A>(item: A) =>
      (wake ? SessionDoorbell.ring(db, input.sessionID) : Effect.void).pipe(Effect.as(item))
    return yield* serialized(
      input.sessionID,
      Effect.gen(function* () {
        const exact = yield* find(db, input.id)
        if (exact) {
          if (exact.type === "compaction" && exact.sessionID === input.sessionID) return yield* coalesced(exact)
          return yield* new LifecycleConflict({ id: input.id })
        }
        if (yield* promotedFromMessage(db, input.sessionID, input.id, input.delivery))
          return yield* new LifecycleConflict({ id: input.id })
        const pending = yield* db
          .select()
          .from(SessionInboxTable)
          .where(and(eq(SessionInboxTable.session_id, input.sessionID), eq(SessionInboxTable.type, "compaction")))
          .orderBy(asc(SessionInboxTable.enqueued_seq))
          .limit(1)
          .get()
          .pipe(Effect.orDie)
        if (pending) {
          const item = fromRow(pending)
          if (item.type === "compaction") return yield* coalesced(item)
          return yield* Effect.die(new Error(`Expected pending compaction ${pending.id}`))
        }
        return yield* admit({
          id: input.id,
          sessionID: input.sessionID,
          item: { type: "compaction", payload: {}, delivery: input.delivery },
          wake,
        })
      }),
    )
  })

  const admitWait = Effect.fn("SessionInbox.admitWait")(function* (input: {
    readonly sessionID: SessionSchema.ID
    readonly seconds: number
    readonly delivery: Delivery
  }) {
    return yield* admit({
      id: SessionMessage.ID.create(),
      sessionID: input.sessionID,
      item: { type: "wait", payload: { seconds: input.seconds }, delivery: input.delivery },
    })
  })

  const cancel = Effect.fn("SessionInbox.cancel")((input: PendingRef) =>
    publishMutation(
      input,
      bus.publish(SessionEvent.InboxCancelled, {
        sessionID: input.sessionID,
        inboxID: input.id,
      }),
    ).pipe(
      // A cancelled prompt can no longer be delivered, so an edit hold on it ends with the cancellation.
      Effect.tap(() => release(input.sessionID, input.id)),
      // Cancelling also re-plans what a waiting boundary would deliver first, held or not.
      Effect.tap(() => signalHold(input.sessionID)),
    ),
  )

  const steer = Effect.fn("SessionInbox.steer")((input: PendingRef) =>
    publishMutation(
      input,
      bus.publish(
        SessionEvent.InboxDeliveryChanged,
        {
          sessionID: input.sessionID,
          inboxID: input.id,
          delivery: "steer",
        },
        { commit: () => SessionDoorbell.ring(db, input.sessionID) },
      ),
    ).pipe(
      // The hold follows the delivery change, or the boundary would keep waiting for the old scope.
      Effect.tap(() => updateHold(input.sessionID, input.id, "steer")),
      // A delivery change re-plans what a waiting boundary would deliver first, held or not.
      Effect.tap(() => signalHold(input.sessionID)),
    ),
  )

  const queue = Effect.fn("SessionInbox.queue")((input: PendingRef) =>
    publishMutation(
      input,
      bus.publish(SessionEvent.InboxDeliveryChanged, {
        sessionID: input.sessionID,
        inboxID: input.id,
        delivery: "queue",
      }),
    ).pipe(
      // The hold follows the delivery change, or the boundary would keep waiting for the old scope.
      Effect.tap(() => updateHold(input.sessionID, input.id, "queue")),
      // A delivery change re-plans what a waiting boundary would deliver first, held or not.
      Effect.tap(() => signalHold(input.sessionID)),
    ),
  )

  /**
   * Cancels every queued wait item of a session. The armed request is what actually pauses; a leftover
   * item would keep the wait visible in the pending list and start a second countdown at a later
   * boundary. Conflict-tolerant: an item another path just consumed is already gone.
   */
  const cancelWaits = (sessionID: SessionSchema.ID) =>
    Effect.gen(function* () {
      // Ask for wait rows only: listing the whole inbox would hydrate every pending prompt's media blobs just to
      // find the waits among them.
      for (const item of yield* waitIDs(db, sessionID)) yield* cancel({ id: item.id, sessionID })
    }).pipe(Effect.ignore)

  /**
   * Promotes pending input into visible messages and returns the promoted count, "parked" when the first
   * item is held by an edit, or undefined when the runner must first handle a pending control.
   * Steered compaction takes priority over pending prompts, without crossing a move.
   * Only the "input" scope may fall through to one queued input.
   */
  const promote = Effect.fn("SessionInbox.promote")((sessionID: SessionSchema.ID, scope: Promotable) =>
    serialized(
      sessionID,
      promoteUnlocked(db, bus, sessionID, scope, (inboxID) => heldItem(sessionID, inboxID)),
    ),
  )

  return {
    list: (sessionID: SessionSchema.ID) => list(db, sessionID),
    serialized,
    promote,
    reconcile,
    admit,
    admitCompaction,
    admitWait,
    cancel,
    cancelWaits,
    steer,
    queue,
    hold,
    release,
    releaseAll,
    held,
    heldItem,
    hasPending,
    awaitHold,
  }
})

export const layer = Layer.effect(Service, make())

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Bus.node] })

export const projectAdmitted = Effect.fn("SessionInbox.projectAdmitted")(function* (
  db: DatabaseService,
  request: {
    readonly enqueuedSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: Item
    readonly timeCreated: number
  },
) {
  // Abort the publish transaction with NotFoundError (via defect channel, matching LifecycleConflict)
  // if the Session was removed concurrently, instead of dying on the session_inbox foreign-key constraint.
  const session = yield* db
    .select({ id: SessionTable.id })
    .from(SessionTable)
    .where(eq(SessionTable.id, request.sessionID))
    .get()
    .pipe(Effect.orDie)
  if (session === undefined) return yield* Effect.die(new NotFoundError({ sessionID: request.sessionID }))
  const message = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, request.id))
    .get()
    .pipe(Effect.orDie)
  if (message !== undefined) return yield* Effect.die(new LifecycleConflict({ id: request.id }))
  const payload =
    request.item.type === "user"
      ? encodeStoredUser(yield* SessionBlob.externalizePayload(request.item.payload))
      : request.item.type === "synthetic"
        ? encodeSynthetic(request.item.payload)
        : request.item.type === "compaction"
          ? encodeCompaction(request.item.payload)
          : request.item.type === "wait"
            ? encodeWait(request.item.payload)
            : encodeMove(request.item.payload)
  const stored = yield* db
    .insert(SessionInboxTable)
    .values({
      id: request.id,
      session_id: request.sessionID,
      type: request.item.type,
      payload,
      delivery: request.item.delivery,
      enqueued_seq: request.enqueuedSeq,
      time_created: request.timeCreated,
    })
    .onConflictDoNothing()
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!stored) return yield* Effect.die(new LifecycleConflict({ id: request.id }))
  yield* SessionBlob.recordRefs(
    db,
    { sessionID: request.sessionID, messageID: request.id, seq: request.enqueuedSeq },
    payload,
  )
})

/**
 * Consume one pending row at promotion. The row's content feeds the projected
 * message insert inside the same event transaction; the deleted row is what
 * makes the table pending-only.
 */
export const projectDelivered = Effect.fn("SessionInbox.projectDelivered")(function* (
  db: DatabaseService,
  input: PendingRef,
) {
  const deleted = yield* db
    .delete(SessionInboxTable)
    .where(and(eq(SessionInboxTable.id, input.id), eq(SessionInboxTable.session_id, input.sessionID)))
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (!deleted) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  return delivered(deleted)
})

/** A consumed row with its payload as stored, so user file refs reach the message without their blobs. */
export type Delivered =
  | { readonly id: SessionMessage.ID; readonly type: "user"; readonly payload: SessionStored.UserPayload }
  | { readonly id: SessionMessage.ID; readonly type: "synthetic"; readonly payload: SyntheticPayload }
  | { readonly id: SessionMessage.ID; readonly type: "compaction" | "move" | "wait" }

const delivered = (row: typeof SessionInboxTable.$inferSelect): Delivered => {
  if (row.type === "user") return { id: row.id, type: "user", payload: decodeStoredUser(row.payload) }
  if (row.type === "synthetic") return { id: row.id, type: "synthetic", payload: decodeSynthetic(row.payload) }
  return { id: row.id, type: row.type }
}

export const projectCancelled = Effect.fn("SessionInbox.projectCancelled")(function* (
  db: DatabaseService,
  input: PendingRef,
) {
  const deleted = yield* db
    .delete(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.id, input.id),
        eq(SessionInboxTable.session_id, input.sessionID),
        or(eq(SessionInboxTable.delivery, "queue"), eq(SessionInboxTable.delivery, "steer")),
      ),
    )
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!deleted) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  yield* SessionBlob.releaseMessage(db, input.sessionID, input.id)
})

export const projectDeliveryChanged = Effect.fn("SessionInbox.projectDeliveryChanged")(function* (
  db: DatabaseService,
  input: PendingRef & { readonly delivery: Delivery },
) {
  const updated = yield* db
    .update(SessionInboxTable)
    .set({ delivery: input.delivery })
    .where(
      and(
        eq(SessionInboxTable.id, input.id),
        eq(SessionInboxTable.session_id, input.sessionID),
        eq(SessionInboxTable.delivery, input.delivery === "steer" ? "queue" : "steer"),
      ),
    )
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!updated) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

const listRows = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  db
    .select()
    .from(SessionInboxTable)
    .where(eq(SessionInboxTable.session_id, sessionID))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)

export const list = Effect.fn("SessionInbox.list")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return (yield* SessionBlob.hydrateInbox(db, yield* listRows(db, sessionID))).map(fromRow)
})

/** Promotable inbox rows across Sessions, oldest first by admission order. */
export const listPromotable = Effect.fn("SessionInbox.listPromotable")(function* (
  db: DatabaseService,
  sessionIDs: ReadonlyArray<SessionSchema.ID>,
) {
  if (sessionIDs.length === 0) return []
  const rows = yield* db
    .select({
      sessionID: SessionInboxTable.session_id,
      type: SessionInboxTable.type,
      delivery: SessionInboxTable.delivery,
    })
    .from(SessionInboxTable)
    .where(
      and(inArray(SessionInboxTable.session_id, sessionIDs), inArray(SessionInboxTable.type, ["user", "synthetic"])),
    )
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)
  return rows.flatMap((row) => {
    if (row.type !== "user" && row.type !== "synthetic") return []
    if (row.delivery !== "steer" && row.delivery !== "queue") return []
    return [{ sessionID: row.sessionID, type: row.type, delivery: row.delivery }]
  })
})

/** {@link list} for clients that fetch media themselves: files stored in `blob` stay `media:` refs. */
export const listWithRefs = Effect.fn("SessionInbox.listWithRefs")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const kept = yield* SessionBlob.keepInboxRefs(db, yield* listRows(db, sessionID))
  return kept.rows.map((row): MediaInfo => {
    if (row.type !== "user") return fromRow(row)
    const payload = decodeMediaUser(row.payload)
    return MediaUser.make({
      id: row.id,
      sessionID: row.session_id,
      time: { created: DateTime.makeUnsafe(row.time_created) },
      type: "user",
      payload: payload.files ? { ...payload, files: SessionBlob.describe(payload.files, kept.meta) } : payload,
      delivery: row.delivery,
    })
  })
})

export const moveIDs = Effect.fn("SessionInbox.moveIDs")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(and(eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.type, "move")))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)
})

/** IDs of pending wait items, without hydrating the prompts around them. */
export const waitIDs = Effect.fn("SessionInbox.waitIDs")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(and(eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.type, "wait")))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)
})

/** A pending prompt, promoted by id. */
export type Prompt = {
  readonly id: SessionMessage.ID
  readonly type: "user" | "synthetic"
  readonly delivery: Delivery
}

/** A pending control the runner handles itself; only a move's and a wait's payload is read. */
export type Control =
  | { readonly id: SessionMessage.ID; readonly type: "compaction"; readonly delivery: Delivery }
  | {
      readonly id: SessionMessage.ID
      readonly type: "move"
      readonly delivery: Delivery
      readonly payload: MovePayload
    }
  | {
      readonly id: SessionMessage.ID
      readonly type: "wait"
      readonly delivery: Delivery
      readonly payload: WaitPayload
    }

/** What a boundary decides on. */
export type Promotion = Prompt | Control

/**
 * What one boundary does with the pending inbox: handle a control first, promote prompts, or
 * nothing, either because every pending item is parked in the queue or because none is pending.
 */
export type Boundary =
  | { readonly _tag: "Control"; readonly item: Control }
  | { readonly _tag: "Promote"; readonly items: Array.NonEmptyReadonlyArray<Prompt> }
  | { readonly _tag: "Parked" }
  | { readonly _tag: "Empty" }

/**
 * Plans one boundary over the pending items in admission order. Steers go first: a steered
 * compaction ahead of every steered prompt before the first steered move, otherwise the steered
 * prompts up to the first steered control. With no steers, the queue head goes alone, if the
 * reach allows its kind.
 */
export function plan(pending: ReadonlyArray<Promotion>, reach: Reach): Boundary {
  const steers = pending.filter((item) => item.delivery === "steer")
  const prompts = Array.takeWhile(steers, isPrompt)
  const control = steers.find(isControl)
  // A move changes the context's Location: never pull compaction across it. Within that boundary,
  // compact before promoting even earlier steers so their text stays verbatim after the checkpoint,
  // not inside its summary.
  if (control && (prompts.length === 0 || control.type === "compaction")) return { _tag: "Control", item: control }
  if (Array.isReadonlyArrayNonEmpty(prompts)) return { _tag: "Promote", items: prompts }
  const queued = pending.find((item) => item.delivery === "queue")
  if (!queued) return { _tag: "Empty" }
  if (isPrompt(queued)) return reach === "input" ? { _tag: "Promote", items: [queued] } : { _tag: "Parked" }
  return reach === "steer" ? { _tag: "Parked" } : { _tag: "Control", item: queued }
}

/** Whether a drain has work at this boundary. */
export const drainable = (boundary: Boundary) => boundary._tag === "Control" || boundary._tag === "Promote"

/** The item this boundary handles first, if any. */
export const head = (boundary: Boundary): Promotion | undefined =>
  boundary._tag === "Control" ? boundary.item : boundary._tag === "Promote" ? boundary.items[0] : undefined

const kind = (type: Item["type"]): "prompt" | "control" => {
  switch (type) {
    case "user":
    case "synthetic":
      return "prompt"
    case "compaction":
    case "wait":
    case "move":
      return "control"
    default:
      return absurd(type)
  }
}

const isPrompt = (item: Promotion): item is Prompt => kind(item.type) === "prompt"

const isControl = (item: Promotion): item is Control => kind(item.type) === "control"

/** Reads the pending inbox and plans its next boundary. */
export const boundary = Effect.fn("SessionInbox.boundary")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  reach: Reach,
) {
  return plan(yield* pending(db, sessionID), reach)
})

/** Which pending rows count: "input" means any item in either delivery mode. */
export type Scope = "input" | Delivery

export const has = Effect.fn("SessionInbox.has")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  scope: Scope,
) {
  const row = yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.session_id, sessionID),
        scope === "input"
          ? or(eq(SessionInboxTable.delivery, "steer"), eq(SessionInboxTable.delivery, "queue"))
          : eq(SessionInboxTable.delivery, scope),
      ),
    )
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row !== undefined
})

const publish = Effect.fn("SessionInbox.publish")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  items: ReadonlyArray<Prompt>,
) {
  yield* Effect.forEach(
    items,
    (item) =>
      bus
        .publish(SessionEvent.InboxDelivered, {
          sessionID,
          inboxID: item.id,
        })
        .pipe(
          Effect.catchDefect((defect) =>
            defect instanceof LifecycleConflict
              ? promotedFromMessage(db, sessionID, item.id, item.delivery).pipe(
                  Effect.flatMap((stored) => (stored !== undefined ? Effect.void : Effect.die(defect))),
                  Effect.orDie,
                )
              : Effect.die(defect),
          ),
        ),
    { discard: true },
  )
  return items.length
})

const promoteUnlocked = (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  scope: Promotable,
  // Whether a client is editing this item right now; checked again under the inbox lock (see below).
  heldItem: (inboxID: SessionMessage.ID) => boolean,
) =>
  Effect.gen(function* () {
    const next = plan(yield* pending(db, sessionID), scope)
    if (next._tag === "Control") return undefined
    if (next._tag !== "Promote") return 0
    // Publish only up to (not including) the first held item: delivering the whole batch would hand a later
    // prompt to the model while a client is still editing it. When even the head is held, report "parked" so
    // the runner waits on the hold and retries here instead of running a model step with no new input.
    const firstHeld = next.items.findIndex((item) => heldItem(item.id))
    if (firstHeld === 0) return "parked" as const
    const batch = firstHeld === -1 ? next.items : next.items.slice(0, firstHeld)
    const promoted = yield* publish(db, bus, sessionID, batch)
    if (batch[0]!.delivery === "steer") return promoted
    // Admission does not take the inbox lock: steers admitted while the queued prompt was
    // published join it at this boundary. The same hold truncation applies to them.
    const joined = plan(yield* pending(db, sessionID), "steer")
    if (joined._tag !== "Promote") return promoted
    const joinedHeld = joined.items.findIndex((item) => heldItem(item.id))
    const joinedBatch = joinedHeld === -1 ? joined.items : joined.items.slice(0, joinedHeld)
    return promoted + (joinedBatch.length > 0 ? yield* publish(db, bus, sessionID, joinedBatch) : 0)
  })

/** The service's `promote`, for callers holding the database and bus. */
export const promote = Effect.fn("SessionInbox.promote")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  scope: Promotable,
) {
  const inbox = yield* Service
  return yield* inbox.serialized(
    sessionID,
    promoteUnlocked(db, bus, sessionID, scope, (inboxID) => inbox.heldItem(sessionID, inboxID)),
  )
})

const pending = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  db
    .select({
      id: SessionInboxTable.id,
      type: SessionInboxTable.type,
      delivery: SessionInboxTable.delivery,
      payload: SessionInboxTable.payload,
    })
    .from(SessionInboxTable)
    .where(eq(SessionInboxTable.session_id, sessionID))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie, Effect.map(Array.map(promotion)))

const promotion = (
  row: Pick<typeof SessionInboxTable.$inferSelect, "id" | "type" | "delivery" | "payload">,
): Promotion => {
  if (row.type === "move") return { id: row.id, type: "move", delivery: row.delivery, payload: decodeMove(row.payload) }
  // A wait is a control whose duration the runner reads, like a move's destination.
  if (row.type === "wait") return { id: row.id, type: "wait", delivery: row.delivery, payload: decodeWait(row.payload) }
  if (row.type === "compaction") return { id: row.id, type: "compaction", delivery: row.delivery }
  return { id: row.id, type: row.type, delivery: row.delivery }
}
