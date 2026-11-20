import { describe, expect, test } from "bun:test"
import { withCollapsedMarker } from "../src/plugin/glyph-runtime"

// The wrapper only has to translate text values and keep accessors lazy; the real
// renderer is covered by glyph-runtime-render.test.tsx.
describe("withCollapsedMarker", () => {
  const recording = () => {
    const seen: unknown[] = []
    const runtime = {
      createTextNode: (value: string) => {
        seen.push(value)
        return value
      },
      insert: (_parent: unknown, value: unknown) => {
        seen.push(value)
      },
    } as unknown as Parameters<typeof withCollapsedMarker>[0]
    return { runtime, seen }
  }

  test("rewrites static text nodes", () => {
    const { runtime, seen } = recording()

    withCollapsedMarker(runtime).createTextNode("▶ AFT")

    expect(seen).toEqual(["► AFT"])
  })

  test("keeps an accessor lazy and rewrites its value", () => {
    const { runtime, seen } = recording()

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

  test("rewrites strings inside an array", () => {
    const { runtime, seen } = recording()

    withCollapsedMarker(runtime).insert("parent", ["▶ one", { kind: "node" }, "▶ two"])

    expect(seen[0]).toEqual(["► one", { kind: "node" }, "► two"])
  })

  test("keeps an unchanged array identical", () => {
    const { runtime, seen } = recording()
    const value = ["plain", { kind: "node" }]

    withCollapsedMarker(runtime).insert("parent", value)

    expect(seen[0]).toBe(value)
  })

  test("passes non-text values through", () => {
    const { runtime, seen } = recording()
    const node = { kind: "renderable" }

    withCollapsedMarker(runtime).insert("parent", node)

    expect(seen[0]).toBe(node)
  })

  test("leaves a runtime without the text entry points untouched", () => {
    const runtime = { createElement: () => ({}) } as unknown as Parameters<typeof withCollapsedMarker>[0]

    expect(withCollapsedMarker(runtime)).toBe(runtime)
  })
})
