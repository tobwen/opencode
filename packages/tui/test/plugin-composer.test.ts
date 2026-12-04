import { expect, test } from "bun:test"
import { createComposerApi, createPluginContext, type Registry, type usePluginHost } from "../src/plugin/api"
import {
  registerComposer,
  stashedPromptText,
  takeDraft,
} from "../src/component/prompt/draft-stash"
import { emptyPrompt } from "../src/prompt/history"
import type { PromptRef } from "../src/component/prompt"

function fakeComposer(): PromptRef {
  const ref: PromptRef = {
    focused: false,
    current: emptyPrompt(),
    mode: "normal",
    setMode() {},
    set(prompt) {
      ref.current = prompt
    },
    reset() {
      ref.current = emptyPrompt()
    },
    blur() {},
    focus() {},
    submit() {},
  }
  return ref
}

// Each test uses its own session key: the draft stash is module-global.
function freshSession(name: string) {
  const sessionID = `ses_composer_${name}`
  takeDraft(sessionID)
  return sessionID
}

test("append writes into the mounted composer after anything already typed", () => {
  const sessionID = freshSession("mounted")
  const composer = fakeComposer()
  const unregister = registerComposer(sessionID, composer)
  const api = createComposerApi("wcwidth")

  expect(api.append(sessionID, "first snippet")).toBe(true)
  expect(composer.current.text).toBe("first snippet")
  expect(api.append(sessionID, "second snippet")).toBe(true)
  // A blank line keeps two snippets apart, like an appended prompt.
  expect(composer.current.text).toBe("first snippet\n\nsecond snippet")
  expect(api.current(sessionID)).toBe("first snippet\n\nsecond snippet")

  unregister()
})

test("set replaces the composer text and keeps the cursor at the end", () => {
  const sessionID = freshSession("replace")
  const composer = fakeComposer()
  const unregister = registerComposer(sessionID, composer)
  const api = createComposerApi("wcwidth")

  api.append(sessionID, "old")
  expect(api.set(sessionID, "new")).toBe(true)
  expect(composer.current.text).toBe("new")

  unregister()
})

test("a session without a mounted tab receives text in its stashed draft", () => {
  const sessionID = freshSession("stashed")
  const api = createComposerApi("wcwidth")

  // No tab shows this session: the text waits in the draft the tab restores on mount.
  expect(api.append(sessionID, "snippet")).toBe(false)
  expect(api.current(sessionID)).toBe("snippet")
  expect(stashedPromptText(sessionID)).toBe("snippet")
  // Reading the draft does not consume it.
  expect(takeDraft(sessionID)?.prompt.text).toBe("snippet")

  expect(api.set(sessionID, "replaced")).toBe(false)
  expect(api.current(sessionID)).toBe("replaced")
})

test("the plugin context targets the active session and honours an explicit one", () => {
  const active = freshSession("active")
  const other = freshSession("other")
  const api = createComposerApi("wcwidth")
  const host = {
    app: { version: "test", channel: "test" },
    client: {},
    keymap: {},
    shortcuts: {},
    keymapState: {},
    sessionTabs: {},
    paths: { home: "/home/test", state: "/state/test" },
    composer: api,
    route: { data: { type: "session", sessionID: active } },
  } as unknown as ReturnType<typeof usePluginHost>
  const registry: Registry = { has: () => false, set() {}, remove() {}, active: () => true }
  const composer = createPluginContext({ host, id: "test", options: undefined, owned: [], registry }).ui.composer

  expect(composer.append("into active")).toBe(false)
  expect(api.current(active)).toBe("into active")
  expect(composer.append("into other", { sessionID: other })).toBe(false)
  expect(api.current(other)).toBe("into other")
  expect(composer.current()).toBe("into active")
  expect(composer.current({ sessionID: other })).toBe("into other")
})

test("outside a session route the composer API has nothing to write to", () => {
  const api = createComposerApi("wcwidth")
  const host = {
    app: { version: "test", channel: "test" },
    client: {},
    keymap: {},
    shortcuts: {},
    keymapState: {},
    sessionTabs: {},
    paths: { home: "/home/test", state: "/state/test" },
    composer: api,
    route: { data: { type: "home" } },
  } as unknown as ReturnType<typeof usePluginHost>
  const registry: Registry = { has: () => false, set() {}, remove() {}, active: () => true }
  const composer = createPluginContext({ host, id: "test", options: undefined, owned: [], registry }).ui.composer

  expect(composer.append("nowhere")).toBe(false)
  expect(composer.set("nowhere")).toBe(false)
  expect(composer.current()).toBeUndefined()
})

test("the context hands plugins the config directory for user-editable files", () => {
  const api = createComposerApi("wcwidth")
  const host = {
    app: { version: "test", channel: "test" },
    client: {},
    keymap: {},
    shortcuts: {},
    keymapState: {},
    sessionTabs: {},
    paths: { home: "/home/test", state: "/state/test" },
    configDirectory: "/home/test/.config/opencode",
    composer: api,
    route: { data: { type: "home" } },
  } as unknown as ReturnType<typeof usePluginHost>
  const registry: Registry = { has: () => false, set() {}, remove() {}, active: () => true }
  const context = createPluginContext({ host, id: "test", options: undefined, owned: [], registry })
  expect(context.paths).toEqual({ home: "/home/test", state: "/state/test", config: "/home/test/.config/opencode" })
})
