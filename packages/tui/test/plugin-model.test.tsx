import { expect, test } from "bun:test"
import { createPluginContext, type Registry, type usePluginHost } from "../src/plugin/api"
import { model, renderLocal } from "./fixture/local"

// Eagerly read host services need a shape; model access goes through the real LocalProvider.
function pluginModel(local: ReturnType<typeof usePluginHost>["local"]) {
  const host = {
    app: {},
    client: {},
    keymap: {},
    shortcuts: {},
    keymapState: {},
    sessionTabs: {},
    // The host context reads these while building; without them the test host shape is incomplete.
    paths: { home: "/home/test", state: "/state/test" },
    route: { data: { type: "home" } },
    local,
  } as unknown as ReturnType<typeof usePluginHost>
  const registry: Registry = { has: () => false, set() {}, remove() {}, active: () => true }
  return createPluginContext({ host, id: "test", options: undefined, owned: [], registry }).ui.model
}

test("plugins read and select variants of the selected model", async () => {
  await using setup = await renderLocal({ models: [model("first", ["low", "high"])] })
  const selected = pluginModel(setup.local)

  expect(selected.current()).toEqual({ providerID: "provider", modelID: "first", variant: undefined })
  expect(selected.variant.list()).toEqual(["low", "high"])

  expect(selected.variant.set("high")).toBe(true)
  expect(selected.current()?.variant).toBe("high")
  expect(setup.local.model.variant.current()).toBe("high")

  expect(selected.variant.set(undefined)).toBe(true)
  expect(selected.current()?.variant).toBeUndefined()
})

test("plugins cannot select unavailable variants or variants without a model", async () => {
  await using setup = await renderLocal({ models: [model("first", ["low", "high"])] })
  const selected = pluginModel(setup.local)
  expect(selected.variant.set("max")).toBe(false)
  expect(selected.current()?.variant).toBeUndefined()

  await using empty = await renderLocal({ models: [] })
  const none = pluginModel(empty.local)
  expect(none.current()).toBeUndefined()
  expect(none.variant.list()).toEqual([])
  expect(none.variant.set(undefined)).toBe(false)
})

// `ui.model.set` needs the data layer and the switchModel call on top of the local selection; this builder
// supplies fakes for both and records what the server would have been asked to do.
function pluginModelSet(
  local: ReturnType<typeof usePluginHost>["local"],
  fake: {
    recordModel: (sessionID: string, model: { providerID: string; id: string; variant?: string }) => boolean
    isAdmitted: (sessionID: string) => boolean
    ensure?: (sessionID: string) => Promise<unknown>
    switchModel?: (input: unknown) => Promise<unknown>
    route?: { type: string; sessionID?: string }
  },
) {
  const calls: unknown[] = []
  const host = {
    app: {},
    client: {
      api: {
        session: {
          switchModel: async (input: unknown) => {
            calls.push(input)
            return fake.switchModel ? fake.switchModel(input) : undefined
          },
        },
      },
    },
    keymap: {},
    shortcuts: {},
    keymapState: {},
    sessionTabs: {},
    paths: { home: "/home/test", state: "/state/test" },
    route: { data: fake.route ?? { type: "session", sessionID: "ses_model_set" } },
    local,
    data: {
      session: {
        recordModel: fake.recordModel,
        isAdmitted: fake.isAdmitted,
        ensure: fake.ensure ?? (async () => undefined),
      },
    },
  } as unknown as ReturnType<typeof usePluginHost>
  const registry: Registry = { has: () => false, set() {}, remove() {}, active: () => true }
  const model = createPluginContext({ host, id: "test", options: undefined, owned: [], registry }).ui.model
  return { model, calls }
}

const target = { providerID: "provider", modelID: "second", variant: "high" }

test("model.set refuses without an active session and never calls the server", async () => {
  await using setup = await renderLocal({ models: [model("first", []), model("second", ["high"])] })
  const { model: selected, calls } = pluginModelSet(setup.local, {
    recordModel: () => true,
    isAdmitted: () => false,
    route: { type: "home" },
  })
  expect(await selected.set(target)).toBe(false)
  expect(calls).toEqual([])
})

test("model.set refuses a model the catalog does not offer and never calls the server", async () => {
  await using setup = await renderLocal({ models: [model("first", [])] })
  const { model: selected, calls } = pluginModelSet(setup.local, {
    recordModel: () => true,
    isAdmitted: () => false,
  })
  expect(await selected.set(target)).toBe(false)
  expect(calls).toEqual([])
})

test("model.set on a merely admitted session rides the pending create without a server switch", async () => {
  await using setup = await renderLocal({ models: [model("first", []), model("second", ["high"])] })
  const recorded: unknown[] = []
  const { model: selected, calls } = pluginModelSet(setup.local, {
    recordModel: (sessionID, picked) => {
      recorded.push([sessionID, picked])
      return true
    },
    isAdmitted: () => true,
  })
  expect(await selected.set(target)).toBe(true)
  expect(recorded).toEqual([
    ["ses_model_set", { providerID: "provider", id: "second", variant: "high" }],
  ])
  expect(calls).toEqual([])
})

test("model.set ensures an admitted session whose create is in flight, then switches on the server", async () => {
  await using setup = await renderLocal({ models: [model("first", []), model("second", ["high"])] })
  const ensured: string[] = []
  const { model: selected, calls } = pluginModelSet(setup.local, {
    recordModel: () => false,
    isAdmitted: () => true,
    ensure: async (sessionID) => {
      ensured.push(sessionID)
    },
  })
  expect(await selected.set(target)).toBe(true)
  expect(ensured).toEqual(["ses_model_set"])
  expect(calls).toEqual([
    { sessionID: "ses_model_set", model: { providerID: "provider", id: "second", variant: "high" } },
  ])
})

test("model.set on a created session switches on the server and propagates failures", async () => {
  await using setup = await renderLocal({ models: [model("first", []), model("second", ["high"])] })
  const ok = pluginModelSet(setup.local, { recordModel: () => false, isAdmitted: () => false })
  expect(await ok.model.set(target)).toBe(true)
  expect(ok.calls).toEqual([
    { sessionID: "ses_model_set", model: { providerID: "provider", id: "second", variant: "high" } },
  ])

  const failing = pluginModelSet(setup.local, {
    recordModel: () => false,
    isAdmitted: () => false,
    switchModel: async () => {
      throw new Error("server refused")
    },
  })
  await expect(failing.model.set(target)).rejects.toThrow("server refused")
})
