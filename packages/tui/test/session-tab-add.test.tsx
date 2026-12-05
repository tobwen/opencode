import { expect, test } from "bun:test"
import { MouseButton } from "@opentui/core"
import { mkdirSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createAppFixture } from "./fixture/app"
import { json } from "./fixture/tui-client"

const location = {
  directory: "/tmp/opencode/packages/tui",
  project: { id: "project", directory: "/tmp/opencode", canonical: "/tmp/opencode" },
}

type SessionInput = { id?: string }

function sessionInfo(record: SessionInput) {
  return {
    ...record,
    location,
    projectID: "project",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
}

// Every session-scoped endpoint a session view or the tab prefetch may call. A
// session that exists only in this client must never reach any of them.
async function launch(options: { state?: string; tabs?: boolean } = {}) {
  const missing: string[] = []
  const created: SessionInput[] = []
  const setup = await createAppFixture({
    width: 200,
    height: 40,
    environment: { PATH: "/usr/bin" },
    ...(options.state ? { state: options.state } : {}),
    config: {
      animations: false,
      session: { start: "session", confirm_tab_close: true },
      ...(options.tabs ? { tabs: { mode: "on", layout: "vertical" as const } } : {}),
    },
    fetch: async (url, request) => {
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
      if (url.pathname === "/api/session" && request.method === "GET") return json({ data: [] })
      if (url.pathname === "/api/session/active") return json({ data: {} })
      const scoped = url.pathname.match(/^\/api\/session\/([^/]+)\/(message|inbox|permission|form|view|environment)$/)
      if (scoped) {
        // Anything but a created session is unknown to the server, exactly like the real API.
        if (!created.some((item) => item.id === scoped[1])) {
          missing.push(url.pathname)
          return json({ _tag: "SessionNotFoundError", sessionID: scoped[1], message: `Session not found: ${scoped[1]}` }, { status: 404 })
        }
        return json({ data: [] })
      }
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      if (/^\/api\/session\/[^/]+$/.test(url.pathname)) {
        const id = url.pathname.split("/")[3] ?? ""
        const record = created.find((item) => item.id === id)
        if (!record) {
          missing.push(url.pathname)
          return json({ _tag: "SessionNotFoundError", sessionID: id, message: `Session not found: ${id}` }, { status: 404 })
        }
        return json({ data: sessionInfo(record) })
      }
      return undefined
    },
  })
  return { setup, created, missing }
}

test("a session added from the vertical tab rail is never requested from the server", async () => {
  const run = await launch({ tabs: true })
  await using setup = run.setup
  await setup.ready
  const frame = await setup.waitForFrame((frame) => frame.includes("+"), { maxPasses: 200 })

  const lines = frame.split("\n")
  // The rail renders its add affordance as a row starting with a plus.
  const row = lines.findIndex((line) => line.trim().startsWith("+ "))
  expect(row).toBeGreaterThanOrEqual(0)
  await setup.mockMouse.click((lines[row] ?? "").indexOf("+"), row)
  await Bun.sleep(900)

  const after = setup.captureCharFrame()
  await Bun.write("/work/projekte/dev/opencode/opencode/.tmp/tab-add.txt", after)
  expect(after).not.toContain("Session not found")
  expect(run.missing).toEqual([])
  expect(run.created).toEqual([])
})

test("removing an unused session asks once and never for the close", async () => {
  const run = await launch({ tabs: true })
  await using setup = run.setup
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("+ "), { maxPasses: 200 })

  const railRow = (text: string) => {
    const lines = setup.captureCharFrame().split("\n")
    return { lines, row: lines.findIndex((line) => line.includes(text)) }
  }
  const plus = railRow("+ ")
  await setup.mockMouse.click((plus.lines[plus.row] ?? "").indexOf("+"), plus.row)
  await setup.waitForFrame((frame) => frame.includes("New session"), { maxPasses: 200 })
  const tabRow = railRow("New session")
  expect(tabRow.row).toBeGreaterThanOrEqual(0)

  // Right-click the tab to reach its menu, then remove it.
  await setup.mockMouse.click((tabRow.lines[tabRow.row] ?? "").indexOf("New session"), tabRow.row, MouseButton.RIGHT)
  const menu = await setup.waitForFrame((frame) => frame.includes("Remove session"), { maxPasses: 100 })
  const menuRow = menu.split("\n").findIndex((line) => line.includes("Remove session"))
  expect(menuRow).toBeGreaterThanOrEqual(0)
  await setup.mockMouse.click((menu.split("\n")[menuRow] ?? "").indexOf("Remove session"), menuRow)
  const confirm = await setup.waitForFrame((frame) => frame.includes("This permanently deletes"), { maxPasses: 100 })
  const buttonRow = confirm.split("\n").findIndex((line) => line.includes("Cancel") && line.includes("Remove"))
  expect(buttonRow).toBeGreaterThanOrEqual(0)
  await setup.mockMouse.click((confirm.split("\n")[buttonRow] ?? "").indexOf("Remove"), buttonRow)
  // Dialogs paint on the next frame, so render before judging what is on screen.
  await setup.renderOnce()
  await Bun.sleep(150)
  await setup.renderOnce()

  const after = setup.captureCharFrame()
  // The removal is the confirmation; a second "Close tab" dialog must not appear,
  // so the tab is gone right away instead of waiting for another answer.
  expect(after).not.toContain("Close tab")
  expect(after).not.toContain("Remove session")
  expect(after).not.toContain("New session - ")
  expect(run.created).toEqual([])
})

test("a restored tab for a session that never existed closes without an error", async () => {
  const state = path.join(os.tmpdir(), `opencode-tabs-${crypto.randomUUID()}`)
  mkdirSync(path.join(state, "latest", "tui"), { recursive: true })
  // A previous run left a tab for a session that was never created.
  writeFileSync(
    path.join(state, "latest", "tui", "plugin.session-tabs.json"),
    JSON.stringify({ tabs: [{ sessionID: "ses_never_created" }], active: "ses_never_created" }),
  )
  const run = await launch({ state, tabs: true })
  await using setup = run.setup
  await setup.ready
  await Bun.sleep(1200)
  const frame = setup.captureCharFrame()
  await Bun.write("/work/projekte/dev/opencode/opencode/.tmp/tab-restore.txt", frame)
  expect(frame).not.toContain("Session not found")
})
