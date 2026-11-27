import { expect, test } from "bun:test"
import * as solid from "@opentui/solid"
import { testRender } from "@opentui/solid"
import { withCollapsedMarker } from "../src/plugin/glyph-runtime"

// The wrapper is applied to the module plugins receive, so the test builds the
// same call shape the Solid transform emits for plugin TSX and renders it.
type Element = Parameters<typeof testRender>[0] extends () => infer T ? T : never

function element(runtime: typeof solid, tag: string) {
  return (runtime.createElement as unknown as (name: string) => Element)(tag)
}

function insert(runtime: typeof solid, parent: Element, value: unknown) {
  ;(runtime.insert as unknown as (parent: Element, value: unknown) => void)(parent, value)
}

function insertNode(runtime: typeof solid, parent: Element, child: Element) {
  ;(runtime.insertNode as unknown as (parent: Element, child: Element) => void)(parent, child)
}

async function render(build: (runtime: typeof solid) => Element) {
  const app = await testRender(() => build(withCollapsedMarker(solid)), { width: 30, height: 3 })
  await app.renderOnce()
  return app
}

async function renderPlain(build: (runtime: typeof solid) => Element) {
  const app = await testRender(() => build(solid), { width: 30, height: 3 })
  await app.renderOnce()
  return app
}

// Control: without the wrapper the renderer shows what the plugin drew, so the
// two tests below really measure the wrapper and not the fixture.
//
// The check only works before any test file imports the app: `ensureRuntimePluginSupport`
// installs a process-wide Bun loader that serves the wrapped `@opentui/solid` to every later
// import, so after that an unwrapped render is impossible in the same run.
const runtimeSupportInstalled = () =>
  (globalThis as Record<symbol, unknown>)[Symbol.for("opentui.solid.runtime-plugin-support")] !== undefined

test.skipIf(runtimeSupportInstalled())("renders an unwrapped plugin marker unchanged", async () => {
  const app = await renderPlain((runtime) => {
    const text = element(runtime, "text")
    insert(runtime, text, () => "▶ Magic Context")
    const box = element(runtime, "box")
    insertNode(runtime, box, text)
    return box
  })

  try {
    expect(app.captureCharFrame()).toContain("▶ Magic Context")
  } finally {
    app.renderer.destroy()
  }
})

test("renders a dynamic plugin marker as the host marker", async () => {
  const app = await render((runtime) => {
    const text = element(runtime, "text")
    insert(runtime, text, () => "▶ Magic Context")
    const box = element(runtime, "box")
    insertNode(runtime, box, text)
    return box
  })

  try {
    expect(app.captureCharFrame()).toContain("► Magic Context")
  } finally {
    app.renderer.destroy()
  }
})

test("renders a static plugin marker as the host marker", async () => {
  const app = await render((runtime) => {
    const text = element(runtime, "text")
    insertNode(runtime, text, (runtime.createTextNode as unknown as (value: string) => Element)("▶ AFT"))
    const box = element(runtime, "box")
    insertNode(runtime, box, text)
    return box
  })

  try {
    expect(app.captureCharFrame()).toContain("► AFT")
  } finally {
    app.renderer.destroy()
  }
})
