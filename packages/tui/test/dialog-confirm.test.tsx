/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { ConfigProvider } from "../src/config"
import { ThemeProvider } from "../src/context/theme"
import { Keymap } from "../src/context/keymap"
import { DialogProvider, useDialog } from "../src/ui/dialog"
import { onMount } from "solid-js"
import { ToastProvider } from "../src/ui/toast"
import { DialogConfirm } from "../src/ui/dialog-confirm"
import { emptyThemeSource } from "./fixture/fixture"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"


// The dialog only becomes modal (and its Enter binding live) when opened through the dialog stack,
// so mount it the way the app does instead of rendering it directly.
function Host(props: {
  initial?: "confirm" | "cancel"
  onConfirm: () => void
  onCancel: () => void
}) {
  const dialog = useDialog()
  onMount(() => {
    dialog.replace(() => (
      <DialogConfirm
        title="Delete session?"
        message="This cannot be undone."
        initial={props.initial}
        onConfirm={props.onConfirm}
        onCancel={props.onCancel}
      />
    ))
  })
  return null
}

async function setup(input: { initial?: "confirm" | "cancel"; confirmDefault: "confirm" | "cancel" }) {
  const calls: string[] = []
  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={createTuiResolvedConfig({ dialog: { confirm_default: input.confirmDefault } })}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <ToastProvider>
            <Keymap.Provider>
              <DialogProvider>
                <Host initial={input.initial} onConfirm={() => calls.push("confirm")} onCancel={() => calls.push("cancel")} />
              </DialogProvider>
            </Keymap.Provider>
            </ToastProvider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 60, height: 24 },
  )
  app.renderer.start()
  await app.waitForFrame((frame) => frame.includes("Delete session?"))
  return { app, calls }
}

// The per-dialog `initial` overrides the configured default; without it the config decides. Enter runs
// whichever button is active, so it proves which one started selected.
test("an explicit initial button wins over the configured confirm default", async () => {
  const { app, calls } = await setup({ initial: "cancel", confirmDefault: "confirm" })
  try {
    app.mockInput.pressEnter()
    await app.renderOnce()
    expect(calls).toEqual(["cancel"])
  } finally {
    app.renderer.destroy()
  }
})

test("the configured confirm default selects confirm when no initial is given", async () => {
  const { app, calls } = await setup({ confirmDefault: "confirm" })
  try {
    app.mockInput.pressEnter()
    await app.renderOnce()
    expect(calls).toEqual(["confirm"])
  } finally {
    app.renderer.destroy()
  }
})

test("the configured cancel default selects cancel when no initial is given", async () => {
  const { app, calls } = await setup({ confirmDefault: "cancel" })
  try {
    app.mockInput.pressEnter()
    await app.renderOnce()
    expect(calls).toEqual(["cancel"])
  } finally {
    app.renderer.destroy()
  }
})
