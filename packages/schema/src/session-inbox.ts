export * as SessionInbox from "./session-inbox.js"

import { Schema } from "effect"
import { Location } from "./location.js"
import { Project } from "./project.js"
import { Attachment, Prompt } from "./prompt.js"
import { DateTimeUtcFromMillis, optional, RelativePath } from "./schema.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"

export const Delivery = Schema.Literals(["steer", "queue"]).annotate({
  identifier: "Session.Inbox.Delivery",
  description:
    "steer delivers before the agent's next model call, even mid-work. queue waits until the agent finishes its current work, then delivers one queued item at a time. Sending defaults to steer.",
})
export type Delivery = typeof Delivery.Type

export interface UserPayload extends Schema.Schema.Type<typeof UserPayload> {}
export const UserPayload = Schema.Struct({
  ...Prompt.fields,
  metadata: Schema.Record(Schema.String, Schema.Unknown).pipe(optional),
}).annotate({ identifier: "Session.Inbox.UserPayload" })

/** A {@link UserPayload} whose files may stay on the server, for clients that opt into `experimental-media-uri`. */
export interface MediaUserPayload extends Schema.Schema.Type<typeof MediaUserPayload> {}
export const MediaUserPayload = Schema.Struct({
  ...UserPayload.fields,
  files: Schema.Array(Attachment).pipe(optional),
}).annotate({ identifier: "Session.Inbox.MediaUserPayload" })

/**
 * Longest single pause a client may request. A larger value is a typo, not an intent, and a session that looks hung
 * for days is worse than a rejected request.
 */
export const MAX_WAIT_SECONDS = 3600

/** A pause request: whole seconds, where 0 releases an active pause. */
export const PauseSeconds = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_WAIT_SECONDS }))

/** A queued wait: whole seconds above zero; 0 is a release, not an item. */
export const WaitSeconds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_WAIT_SECONDS }))

export interface SyntheticPayload extends Schema.Schema.Type<typeof SyntheticPayload> {}
export const SyntheticPayload = Schema.Struct({
  text: Schema.String,
  description: Schema.String.pipe(optional),
  metadata: Schema.Record(Schema.String, Schema.Unknown).pipe(optional),
}).annotate({ identifier: "Session.Inbox.SyntheticPayload" })

export interface CompactionPayload extends Schema.Schema.Type<typeof CompactionPayload> {}
export const CompactionPayload = Schema.Struct({}).annotate({ identifier: "Session.Inbox.CompactionPayload" })

/**
 * A `/wait` pause as a queued control item. It appears in the pending list like a prompt, but the runner consumes it
 * without a model request: a wait is a pause, not a message.
 */
export interface WaitPayload extends Schema.Schema.Type<typeof WaitPayload> {}
export const WaitPayload = Schema.Struct({
  seconds: WaitSeconds,
}).annotate({ identifier: "Session.Inbox.WaitPayload" })

export interface MovePayload extends Schema.Schema.Type<typeof MovePayload> {}
export const MovePayload = Schema.Struct({
  location: Location.Ref,
  projectID: Project.ID,
  subpath: RelativePath.pipe(optional),
}).annotate({ identifier: "Session.Inbox.MovePayload" })

const UserItem = Schema.Struct({ type: Schema.tag("user"), payload: UserPayload, delivery: Delivery })
const SyntheticItem = Schema.Struct({ type: Schema.tag("synthetic"), payload: SyntheticPayload, delivery: Delivery })
const CompactionItem = Schema.Struct({
  type: Schema.tag("compaction"),
  payload: CompactionPayload,
  delivery: Delivery,
})
const WaitItem = Schema.Struct({ type: Schema.tag("wait"), payload: WaitPayload, delivery: Delivery })
const MoveItem = Schema.Struct({ type: Schema.tag("move"), payload: MovePayload, delivery: Delivery })

export const Item = Schema.Union([UserItem, SyntheticItem, CompactionItem, WaitItem, MoveItem]).pipe(
  Schema.toTaggedUnion("type"),
  Schema.annotate({ identifier: "Session.Inbox.Item" }),
)
export type Item = typeof Item.Type

const Enqueued = {
  id: SessionMessage.ID,
  sessionID: SessionID,
  time: Schema.Struct({ created: DateTimeUtcFromMillis }),
}

export interface User extends Schema.Schema.Type<typeof User> {}
export const User = Schema.Struct({ ...Enqueued, ...UserItem.fields }).annotate({ identifier: "Session.Inbox.User" })

/** A {@link User} whose files may stay on the server, for clients that opt into `experimental-media-uri`. */
export interface MediaUser extends Schema.Schema.Type<typeof MediaUser> {}
export const MediaUser = Schema.Struct({ ...User.fields, payload: MediaUserPayload }).annotate({
  identifier: "Session.Inbox.MediaUser",
})

export interface Synthetic extends Schema.Schema.Type<typeof Synthetic> {}
export const Synthetic = Schema.Struct({ ...Enqueued, ...SyntheticItem.fields }).annotate({
  identifier: "Session.Inbox.Synthetic",
})

export interface Compaction extends Schema.Schema.Type<typeof Compaction> {}
export const Compaction = Schema.Struct({ ...Enqueued, ...CompactionItem.fields }).annotate({
  identifier: "Session.Inbox.Compaction",
})

export interface Wait extends Schema.Schema.Type<typeof Wait> {}
export const Wait = Schema.Struct({ ...Enqueued, ...WaitItem.fields }).annotate({ identifier: "Session.Inbox.Wait" })

/** A control item: consumed by the runner, never turned into a message. */
export const Control = Schema.Union([Compaction, Wait]).pipe(
  Schema.toTaggedUnion("type"),
  Schema.annotate({ identifier: "Session.Inbox.Control" }),
)
export type Control = typeof Control.Type

export interface Move extends Schema.Schema.Type<typeof Move> {}
export const Move = Schema.Struct({ ...Enqueued, ...MoveItem.fields }).annotate({ identifier: "Session.Inbox.Move" })

export const Info = Schema.Union([User, Synthetic, Compaction, Wait, Move]).pipe(
  Schema.toTaggedUnion("type"),
  Schema.annotate({ identifier: "Session.Inbox.Info" }),
)
export type Info = typeof Info.Type

/** {@link Info} with {@link MediaUser} for clients that opt into `experimental-media-uri`. */
export const MediaInfo = Schema.Union([MediaUser, Synthetic, Compaction, Wait, Move]).pipe(
  Schema.toTaggedUnion("type"),
  Schema.annotate({ identifier: "Session.Inbox.MediaInfo" }),
)
export type MediaInfo = typeof MediaInfo.Type
