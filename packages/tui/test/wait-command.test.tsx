import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

test("/wait arms the next boundary, defaults to 30 seconds, and /wait 0 releases it", async () => {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width: 100, height: 30, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const ready = Promise.withResolvers<void>()
  const events = createEventStream()
  const pauses: number[] = []
  // Created before typing, so the test can wait for the server call instead of racing the fetch.
  const arrival = new Map<number, PromiseWithResolvers<void>>([
    [30, Promise.withResolvers<void>()],
    [5, Promise.withResolvers<void>()],
    [0, Promise.withResolvers<void>()],
  ])
  const pause = (seconds: number) => {
    pauses.push(seconds)
    arrival.get(seconds)?.resolve()
  }
  const sessionID = "ses_wait"
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const calls = createFetch(async (url, request) => {
    if (url.pathname === `/api/session/${sessionID}`)
      return json({
        data: {
          id: sessionID,
          projectID: "project",
          title: "Wait fixture",
          model: { providerID: "demo", id: "model" },
          location: { directory },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        },
      })
    if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: [], cursor: {} })
    if (url.pathname === `/api/session/${sessionID}/inbox` || url.pathname === `/api/session/${sessionID}/permission`)
      return json({ data: [] })
    if (url.pathname === "/api/agent")
      return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
    if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
    if (url.pathname === "/api/model")
      return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
    if (url.pathname === `/api/session/${sessionID}/pause` && request.method === "POST") {
      pause(Number((await request.json()).seconds))
      return new Response(null, { status: 204 })
    }
    return undefined
  }, events)
  const server = Bun.serve({ port: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: { get: async () => ({ animations: false }), update: async () => ({}) },
      packages: { prepare: async () => ({ directory: "" }) },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
      args: { sessionID },
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  try {
    await ready.promise
    await setup.waitForFrame((frame) => frame.includes("Demo Model"))

    // A bare `/wait` uses the 30 second default.
    await setup.mockInput.typeText("/wait")
    // A bare "/wait" leaves the command autocomplete open, so the first Enter picks the
    // command and the second one submits it.
    setup.mockInput.pressEnter()
    setup.mockInput.pressEnter()
    await arrival.get(30)!.promise
    expect(pauses).toEqual([30])

    // Nothing counts down before the boundary announces it.
    await setup.renderOnce()
    expect(setup.captureCharFrame()).not.toContain("Waiting")

    events.emit({
      id: "evt_pause",
      type: "session.pause.started",
      created: Date.now(),
      data: { sessionID, seconds: 30 },
    })
    const waiting = await setup.waitForFrame((frame) => frame.includes("Waiting 30s"))
    expect(waiting).toContain("before the next action")
    expect(waiting).not.toContain("Pausing 30s")

    // An explicit number is honoured.
    await setup.mockInput.typeText("/wait 5")
    setup.mockInput.pressEnter()
    await arrival.get(5)!.promise
    expect(pauses).toEqual([30, 5])

    // `/wait 0` continues at once and clears the countdown.
    await setup.mockInput.typeText("/wait 0")
    setup.mockInput.pressEnter()
    await arrival.get(0)!.promise
    await setup.waitForFrame((frame) => !frame.includes("Waiting"))
    expect(pauses).toEqual([30, 5, 0])

    // Text after the seconds is not a supported argument and never reaches the server.
    await setup.mockInput.typeText("/wait 5 pruefe X")
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Usage: /wait"))
    expect(pauses).toEqual([30, 5, 0])
  } finally {
    setup.renderer.destroy()
    await task
    await server.stop()
  }
}, 30000)
