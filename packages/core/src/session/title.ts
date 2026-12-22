export * as SessionTitle from "./title.js"

import { isDeepStrictEqual } from "node:util"
import { AI, Message, SystemPart } from "@opencode/ai/effect"
import type { Agent } from "@opencode/schema/agent"
import { Context, Data, DateTime, Effect, Layer, Stream } from "effect"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { isExactRootFallback } from "@opencode/util/session-title-fallback"
import { TextBoundary } from "@opencode/util/text-boundary"
import { aiClient } from "../effect/app-node-platform.js"
import { SessionContext } from "./context.js"
import { SessionEvent } from "./event.js"
import { SessionHistory } from "./history.js"
import type { SessionRunnerModel } from "./runner/model.js"
import { SessionSchema } from "./schema.js"
import { SessionUsage } from "./usage.js"
import { SessionStore } from "./store.js"

const MAX_LENGTH = 100
const MAX_CONTEXT_LENGTH = 8_000
const MAX_FIRST_MESSAGE_LENGTH = 2_000
// The title moved on while the model was naming it; the newer title wins.
class TitleChanged extends Data.TaggedError("SessionTitle.TitleChanged") {}

/**
 * Sessions whose last attempt failed before a title was set. The runner starts another attempt on the next turn
 * while the session has no title; without this one provider error would leave it without a name for good.
 * In memory on purpose: a restart drops the retry, as it drops every pause, so a provider that is down cannot keep
 * scheduling work forever.
 */
const failed = new Set<SessionSchema.ID>()

/** Whether the last attempt for this session failed, so the next turn should try again. */
export const failedFor = (sessionID: SessionSchema.ID) => failed.has(sessionID)

/**
 * Forgets a failed attempt, e.g. when its session is removed. Without this the set grows for the process
 * lifetime with one entry per session that ever failed to get a title.
 */
export const forget = (sessionID: SessionSchema.ID) => {
  failed.delete(sessionID)
}

export interface Interface {
  /** Generates an initial title or regenerates one from bounded conversation history. */
  readonly generate: (sessionID: SessionSchema.ID, options?: { readonly retry?: boolean }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionTitle") {}

const truncate = (value: string) =>
  value.length <= MAX_LENGTH ? value : `${TextBoundary.head(value, MAX_LENGTH - 3)}...`
// Framing the input as text to name keeps models from answering or carrying out the request instead.
const messagePrompt = (text: string, currentTitle?: string) =>
  `Here is the first message of the conversation:\n\n<message>\n${text}\n</message>\n\n${
    currentTitle
      ? `Current title: ${truncate(currentTitle)}\nReply with only a different title.`
      : "Reply with only the title."
  }`
const conversationPrompt = (text: string, currentTitle: string) =>
  `Here is the conversation so far:\n\n<conversation>\n${text}\n</conversation>\n\nCurrent title: ${truncate(currentTitle)}\nReply with only a different title.`
export const isUntitled = (session: SessionSchema.Info) =>
  isExactRootFallback({
    title: session.title,
    time: { created: DateTime.toEpochMillis(session.time.created) },
  })

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const llm = yield* AI.Service
    const context = yield* SessionContext.Service
    const store = yield* SessionStore.Service
    const db = (yield* Database.Service).db
    // Generations in flight per session; a rename committed meanwhile marks them stale, even when it keeps the same text.
    const inFlight = new Map<SessionSchema.ID, Set<{ renamed: boolean }>>()
    // Location layers are rebuilt; remove the projector with this layer so it does not outlive it.
    const unproject = yield* bus.project(SessionEvent.Renamed, (event) =>
      Effect.sync(() => {
        inFlight.get(event.data.sessionID)?.forEach((watch) => {
          watch.renamed = true
        })
      }),
    )
    yield* Effect.addFinalizer(() => unproject)

    const attempt = Effect.fn("SessionTitle.attempt")(function* (input: {
      readonly session: SessionSchema.Info
      readonly agent: Agent.Info
      readonly text: string
      readonly model: SessionRunnerModel.Resolved
    }) {
      const chunks: Array<{ id: string; text: string }> = []
      const commentary = new Set<string>()
      let attemptFailed = false
      let usage: SessionUsage.Recorded | undefined
      const recordUsage = Effect.suspend(() =>
        usage
          ? bus.publish(SessionEvent.UsageRecorded, {
              sessionID: input.session.id,
              source: "title",
              ...usage,
            })
          : Effect.void,
      )
      const prepared = yield* context.request.title({
        session: input.session,
        agent: input.agent.id,
        model: input.model,
        system: input.agent.system ? [SystemPart.make(input.agent.system)] : [],
        messages: [Message.user(input.text)],
      })
      if (prepared.event.result !== undefined) return prepared.event.result
      const metadataKey = prepared.request.model.api.metadataKey ?? prepared.request.model.provider
      yield* llm.stream(prepared.request, prepared.options).pipe(
        Stream.runForEach((event) => {
          // Responses can classify a text block only when it ends; filter after the stream completes.
          if (event.type === "text-start" || event.type === "text-delta" || event.type === "text-end") {
            const phase = event.native?.[metadataKey]?.phase
            if (phase === "commentary") commentary.add(event.id)
            if (phase === "final_answer" || phase === null) commentary.delete(event.id)
          }
          if (event.type === "text-delta") chunks.push({ id: event.id, text: event.text })
          if (event.type === "finish") {
            const step = SessionUsage.record(event.usage, input.model.cost)
            usage = usage ? SessionUsage.add(usage, step) : step
          }
          return Effect.void
        }),
        // The failure is swallowed into the local failure flag, but it must stay diagnosable: without this log a
        // provider or quota problem would leave the session untitled with no trace of why.
        Effect.catchTag("AI.Error", (error) =>
          Effect.gen(function* () {
            attemptFailed = true
            yield* Effect.logWarning("session title generation failed", {
              sessionID: input.session.id,
              error: error.message,
            })
          }),
        ),
        Effect.onInterrupt(() => recordUsage.pipe(Effect.asVoid)),
      )
      yield* recordUsage
      if (attemptFailed) return
      return chunks
        .filter((chunk) => !commentary.has(chunk.id))
        .map((chunk) => chunk.text)
        .join("")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
    })

    const generate = Effect.fn("SessionTitle.generate")(function* (
      sessionID: SessionSchema.ID,
      options?: { readonly retry?: boolean },
    ) {
      const watch = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const watch = { renamed: false }
          inFlight.set(sessionID, (inFlight.get(sessionID) ?? new Set()).add(watch))
          return watch
        }),
        (watch) =>
          Effect.sync(() => {
            const watches = inFlight.get(sessionID)
            watches?.delete(watch)
            if (watches?.size === 0) inFlight.delete(sessionID)
          }),
      )
      const session = yield* store.get(sessionID)
      if (!session) {
        failed.delete(sessionID)
        return
      }
      const firstUser = yield* SessionHistory.firstUserMessage(db, session.id)
      if (!firstUser) {
        failed.delete(sessionID)
        return
      }
      const currentTitle = session.title && !isUntitled(session) ? session.title : undefined
      // An automatic retry left over from a failed attempt must not overwrite a title set since: the user
      // renamed the session after the failure, so retrying is no longer a retry but a regeneration nobody
      // asked for. An explicit regeneration (no `retry` option, e.g. renaming to "" in the UI) still runs —
      // the user asked for a new title themselves — and clears the flag through its normal paths.
      if (options?.retry && currentTitle && failed.has(sessionID)) {
        failed.delete(sessionID)
        return
      }
      const text = currentTitle
        ? yield* store.context(session.id).pipe(
            Effect.map((messages) => {
              const original = `Original request:\n${TextBoundary.head(firstUser.text, MAX_FIRST_MESSAGE_LENGTH)}`
              const recent = messages
                .flatMap((message) => {
                  if (message.type === "user" && message.id !== firstUser.id) return [`User: ${message.text.trim()}`]
                  if (message.type !== "assistant") return []
                  const text = message.content
                    .flatMap((part) => (part.type === "text" ? [part.text.trim()] : []))
                    .filter(Boolean)
                    .join("\n")
                  return text ? [`Assistant: ${text}`] : []
                })
                .join("\n\n")
              if (!recent) return conversationPrompt(original, currentTitle)
              const prefix = `${original}\n\nRecent conversation:\n`
              const budget = MAX_CONTEXT_LENGTH - conversationPrompt("", currentTitle).length - prefix.length
              return conversationPrompt(`${prefix}${TextBoundary.tail(recent, budget)}`, currentTitle)
            }),
            Effect.orElseSucceed(() => messagePrompt(firstUser.text, currentTitle)),
          )
        : messagePrompt(firstUser.text)
      const selection = yield* context.selectTitle(session)
      if (!selection) {
        failed.delete(sessionID)
        return
      }
      const title =
        (yield* attempt({ session, agent: selection.agent, text, model: selection.selected })) ??
        (selection.primary && !isDeepStrictEqual(selection.selected.ref, selection.primary.ref)
          ? yield* attempt({ session, agent: selection.agent, text, model: selection.primary })
          : undefined)
      if (!title) {
        // A rename that landed while this attempt ran wins over the failed attempt: the session has a title
        // now, so there is nothing left to retry and the next turn must not overwrite the user's choice.
        if (watch.renamed) failed.delete(sessionID)
        else failed.add(sessionID)
        return
      }
      failed.delete(sessionID)
      const expectedSequence = (yield* Bus.latestSequence(db, sessionID)) + 1
      const current = yield* store.get(sessionID)
      if (!current || watch.renamed || current.title !== session.title || current.title === truncate(title)) return
      yield* bus
        .publish(
          SessionEvent.Renamed,
          {
            sessionID: session.id,
            title: truncate(title),
          },
          { commit: (sequence) => (sequence === expectedSequence ? Effect.void : Effect.fail(new TitleChanged())) },
        )
        .pipe(Effect.catchTag("SessionTitle.TitleChanged", () => Effect.void))
    }, Effect.scoped)
    return Service.of({ generate })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, aiClient, SessionContext.node, SessionStore.node, Database.node],
})
