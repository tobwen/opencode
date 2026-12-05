import { expect, test } from "bun:test"
import { MouseButton } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { json } from "./fixture/tui-client"

const location = {
  directory: "/tmp/opencode/packages/tui",
  project: { id: "project", directory: "/tmp/opencode", canonical: "/tmp/opencode" },
}

type SessionInput = { id?: string; location?: { directory: string } }

function sessionInfo(record: SessionInput) {
  return {
    ...record,
    location: record.location ?? { directory: location.directory },
    projectID: "project",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
}

// The app opens in a session view without creating anything on the server; the
// first prompt creates that session under the ID the view already shows.
async function launch() {
  const created: SessionInput[] = []
  const prompts: string[] = []

  const setup = await createAppFixture({
    width: 200,
    height: 40,
    // Closing a tab asks first by default; this test closes without the dialog.
    config: {
      animations: false,
      session: { start: "session", confirm_tab_close: false },
      keybinds: { "session.tab.close": "f6" },
    },
    fetch: async (url, request) => {
      if (url.pathname === "/api/fs/list") return json({ location, data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      if (url.pathname === "/api/session" && request.method === "POST") {
        const record = (await request.json()) as SessionInput
        created.push(record)
        return json({ data: sessionInfo(record) })
      }
      if (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
        prompts.push(url.pathname.split("/")[3] ?? "")
        return json({ data: {} })
      }
      if (url.pathname === "/api/session" && request.method === "GET") return json({ data: [] })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      if (/^\/api\/session\/[^/]+$/.test(url.pathname)) {
        const record = created.find((item) => item.id === url.pathname.split("/")[3])
        if (!record) return json({ message: "not found" }, { status: 404 })
        return json({ data: sessionInfo(record) })
      }
      return undefined
    },
  })
  return { setup, created, prompts }
}

test("the app opens in a session view and writes nothing until the first prompt", async () => {
  const run = await launch()
  await using setup = run.setup
  await setup.ready
  // The very first painted frame is already the session view, so the entry screen never flashes.
  expect(setup.captureCharFrame()).not.toContain("▀▀█")
  const frame = await setup.waitForFrame((frame) => frame.includes("New session"), { maxPasses: 200 })
  // A session tab is open, and the home screen with its logo is gone.
  expect(frame).toContain("New session")
  expect(frame).not.toContain("▀▀█")

  // Nothing was created: opening the app must not leave an empty session behind.
  await Bun.sleep(400)
  expect(run.created).toEqual([])

  setup.mockInput.typeText("hello")
  await setup.waitForFrame((frame) => frame.includes("hello"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => run.prompts.length === 1, { maxPasses: 200 })

  // The prompt went to the ID the view was showing, and that ID was created first.
  expect(run.created.map((item) => item.id)).toEqual([run.prompts[0]])
})

test("changing directory before the first prompt creates the session there", async () => {
  const created: SessionInput[] = []
  const target = "/tmp/opencode-elsewhere"
  const setup = await createAppFixture({
    width: 200,
    height: 40,
    // The default this suite covers; the fixture otherwise keeps the home entry screen.
    config: { animations: false, session: { start: "session" } },
    fetch: async (url, request) => {
      // Every endpoint answers for the directory the client asks about, so the
      // catalog of the new directory is registered under that location.
      const asked = url.searchParams.get("location[directory]") ?? location.directory
      const at = {
        directory: asked,
        project: { id: "project", directory: asked, canonical: asked },
      }
      if (url.pathname === "/api/location") return json(at)
      if (url.pathname === "/api/fs/list") return json({ location: at, data: [] })
      if (url.pathname === "/api/agent")
        return json({ location: at, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location: at, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location: at, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      if (url.pathname === "/api/session" && request.method === "POST") {
        const record = (await request.json()) as SessionInput
        created.push(record)
        return json({ data: sessionInfo(record) })
      }
      if (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) return json({ data: {} })
      if (url.pathname === "/api/session" && request.method === "GET") return json({ data: [] })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      if (/^\/api\/session\/[^/]+$/.test(url.pathname)) {
        const record = created.find((item) => item.id === url.pathname.split("/")[3])
        if (!record) return json({ message: "not found" }, { status: 404 })
        return json({ data: sessionInfo(record) })
      }
      return undefined
    },
  })
  await using fixture = setup
  await fixture.ready
  await fixture.waitForFrame((frame) => frame.includes("New session"), { maxPasses: 200 })

  // The session does not exist server-side yet, so /cd belongs to the pending create.
  fixture.mockInput.typeText(`/cd ${target}`)
  await fixture.waitForFrame((frame) => frame.includes(target))
  // Escape closes the directory completion, Enter then submits the command.
  fixture.mockInput.pressEscape()
  fixture.mockInput.pressEnter()
  await Bun.sleep(500)
  expect(created).toEqual([])

  fixture.mockInput.typeText("hello")
  await fixture.waitForFrame((frame) => frame.includes("hello"))
  fixture.mockInput.pressEnter()
  await fixture.waitForFrame(() => created.length === 1, { maxPasses: 200 })
  expect(created[0]?.location?.directory).toBe(target)
}, 20_000)

test("a second new session reuses the unused one", async () => {
  const run = await launch()
  await using setup = run.setup
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("New session"), { maxPasses: 200 })
  const tabs = () => (setup.captureCharFrame().match(/New session - /g) ?? []).length
  const before = tabs()
  expect(before).toBeGreaterThan(0)

  setup.mockInput.typeText("/new")
  await setup.waitForFrame((frame) => frame.includes("/new"))
  setup.mockInput.pressEnter()
  await Bun.sleep(500)
  expect(tabs()).toBe(before)

  // The prompt still lands in that one session.
  setup.mockInput.typeText("hello")
  await setup.waitForFrame((frame) => frame.includes("hello"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => run.prompts.length === 1, { maxPasses: 200 })
  expect(run.created.map((item) => item.id)).toEqual([run.prompts[0]])
})

test("an unused session can be removed from its tab", async () => {
  const run = await launch()
  await using setup = run.setup
  await setup.ready
  const frame = await setup.waitForFrame((frame) => frame.includes("New session - "), { maxPasses: 200 })

  const lines = frame.split("\n")
  const row = lines.findIndex((line) => line.includes("New session - "))
  const column = (lines[row] ?? "").indexOf("New session - ")
  await setup.mockMouse.click(column, row, MouseButton.RIGHT)
  await setup.waitForFrame((frame) => frame.includes("Remove session"), { maxPasses: 200 })
  const menu = setup.captureCharFrame().split("\n")
  const item = menu.findIndex((line) => line.includes("Remove session"))
  await setup.mockMouse.click((menu[item] ?? "").indexOf("Remove session"), item)
  await setup.waitForFrame((frame) => frame.includes("This permanently deletes"), { maxPasses: 200 })
  // The dialog starts on Cancel; move to Remove.
  setup.mockInput.pressTab()
  await Bun.sleep(100)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => !frame.includes("New session - "), { maxPasses: 200 })
  expect(run.created).toEqual([])
}, 20_000)

test("closing the unused session drops it instead of leaving a row", async () => {
  const run = await launch()
  await using setup = run.setup
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("New session"), { maxPasses: 200 })

  // F6 closes the tab; an uncreated session must not survive as a tab.
  setup.mockInput.pressKey("F6")
  await setup.waitForFrame((frame) => !frame.includes("New session"), { maxPasses: 200 })
  await Bun.sleep(300)
  expect(run.created).toEqual([])
})
