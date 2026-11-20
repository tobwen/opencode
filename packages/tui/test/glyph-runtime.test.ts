import { describe, expect, test } from "bun:test"
import { withCollapsedMarker } from "../src/plugin/glyph-runtime"

// The wrapper only has to translate text values and keep accessors lazy; the real
// renderer is covered by the TUI tests.
describe("withCollapsedMarker", () => {
  test("rewrites static text nodes", () => {
    const seen: string[] = []
    const runtime = {
      createTextNode: (value: string) => {
        seen.push(value)
        return value
      },
      insert: () => undefined,
    } as unknown as Parameters<typeof withCollapsedMarker>[0]

    withCollapsedMarker(runtime).createTextNode("▶ AFT")

    expect(seen).toEqual(["► AFT"])
  })

  test("keeps an accessor lazy and rewrites its value", () => {
    const seen: unknown[] = []
    const runtime = {
      createTextNode: () => undefined,
      insert: (_parent: unknown, value: unknown) => {
        seen.push(value)
      },
    } as unknown as Parameters<typeof withCollapsedMarker>[0]

    let calls = 0
    const accessor = () => {
      calls++
      return "▶ Magic Context"
    }

    withCollapsedMarker(runtime).insert("parent", accessor)
    const passed = seen[0] as () => string

    expect(calls).toBe(0)
    expect(passed()).toBe("► Magic Context")
    expect(calls).toBe(1)
  })

  test("passes non-text values through", () => {
    const seen: unknown[] = []
    const runtime = {
      createTextNode: () => undefined,
      insert: (_parent: unknown, value: unknown) => {
        seen.push(value)
      },
    } as unknown as Parameters<typeof withCollapsedMarker>[0]

    const node = { kind: "renderable" }
    withCollapsedMarker(runtime).insert("parent", node)

    expect(seen[0]).toBe(node)
  })
})
