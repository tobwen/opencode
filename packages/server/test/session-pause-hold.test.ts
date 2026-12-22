import { expect } from "bun:test"
import { Session } from "@opencode/schema/session"
import { Effect, Schema } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const SessionResponse = Schema.Struct({ data: Schema.toEncoded(Session.Info) })

const setup = Effect.fn(function* () {
  const handler = yield* ServerFetch.make({
    app: { version: "test" },
    database: { path: ":memory:" },
    fs: { filewatcher: false },
  })
  const send = (path: string, body?: unknown, method = "POST") =>
    handler(
      new Request(`http://opencode.local${path}`, {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
  const create = Effect.fn(function* () {
    const response = yield* Effect.promise(() => send("/api/session", {}))
    expect(response.status).toBe(200)
    return Schema.decodeUnknownSync(SessionResponse)(yield* Effect.promise(() => response.json())).data
  })
  return { send, create }
})

const post = Effect.fn(function* (send: (path: string, body?: unknown, method?: string) => Promise<Response>, path: string, body?: unknown, method?: string) {
  return yield* Effect.promise(() => send(path, body, method))
})

// The pause and hold endpoints are exercised here at the HTTP layer on purpose: the TUI tests mock both
// endpoints themselves, so a handler wiring or contract regression (e.g. a missing 404) would slip through
// every client test while the real server behaved differently.
it.live("pause returns 404 for an unknown session and 400 for out-of-range seconds", () =>
  Effect.gen(function* () {
    const { send, create } = yield* setup()
    const missing = yield* post(send, `/api/session/${Session.ID.create()}/pause`, { seconds: 5 })
    expect(missing.status).toBe(404)

    const session = yield* create()
    for (const seconds of [-1, 3601, 1.5]) {
      const response = yield* post(send, `/api/session/${session.id}/pause`, { seconds })
      expect(response.status).toBe(400)
      yield* Effect.promise(() => response.arrayBuffer())
    }
  }).pipe(Effect.scoped),
)

it.live("pause accepts a valid hold of the next boundary and a zero release", () =>
  Effect.gen(function* () {
    const { send, create } = yield* setup()
    const session = yield* create()
    expect((yield* post(send, `/api/session/${session.id}/pause`, { seconds: 30 })).status).toBe(204)
    expect((yield* post(send, `/api/session/${session.id}/pause`, { seconds: 0 })).status).toBe(204)
  }).pipe(Effect.scoped),
)

it.live("hold returns 404 for an unknown session or a prompt that is not pending", () =>
  Effect.gen(function* () {
    const { send, create } = yield* setup()
    const session = yield* create()
    const unknownItem = "msg_does_not_exist"
    const missing = yield* post(send, `/api/session/${Session.ID.create()}/inbox/hold`, {
      held: true,
      inboxID: unknownItem,
      delivery: "steer",
    })
    expect(missing.status).toBe(404)
    const unknown = yield* post(send, `/api/session/${session.id}/inbox/hold`, {
      held: true,
      inboxID: unknownItem,
      delivery: "steer",
    })
    expect(unknown.status).toBe(404)
  }).pipe(Effect.scoped),
)

it.live("hold accepts a pending prompt with its delivery and rejects a mismatched one", () =>
  Effect.gen(function* () {
    const { send, create } = yield* setup()
    const session = yield* create()
    // Synthetic admits without model preparation (no catalog or MCP traffic in tests), which is all the
    // hold semantics need: a pending item with a known ID and delivery.
    const prompted = yield* post(send, `/api/session/${session.id}/synthetic`, {
      text: "Hold me",
      delivery: "queue",
      resume: false,
    })
    expect(prompted.status).toBe(200)
    yield* Effect.promise(() => prompted.arrayBuffer())

    const inboxResponse = yield* post(send, `/api/session/${session.id}/inbox`, undefined, "GET")
    expect(inboxResponse.status).toBe(200)
    const inbox = (yield* Effect.promise(() => inboxResponse.json())) as { data: Array<{ id: string; delivery: string }> }
    expect(inbox.data).toHaveLength(1)
    const item = inbox.data[0]!

    expect((yield* post(send, `/api/session/${session.id}/inbox/hold`, { held: true, inboxID: item.id, delivery: "queue" })).status).toBe(204)
    expect((yield* post(send, `/api/session/${session.id}/inbox/hold`, { held: true, inboxID: item.id, delivery: "steer" })).status).toBe(404)
    expect((yield* post(send, `/api/session/${session.id}/inbox/hold`, { held: false, inboxID: item.id, delivery: "queue" })).status).toBe(204)
  }).pipe(Effect.scoped),
)
