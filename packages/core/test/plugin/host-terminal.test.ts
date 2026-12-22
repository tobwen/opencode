import { expect } from "bun:test"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import { Effect, Layer } from "effect"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

// The plugin-facing terminal passthrough must forward arguments (and the `visible` flag) faithfully:
// a dropped flag would reveal a terminal the plugin asked to keep hidden, and swapped create fields
// would start the wrong command. The mock records exactly what the service was asked to do.
const calls: unknown[] = []
const recordingPty = Layer.mock(PersistentPty.Service, {
  handoffPrepared: () => false,
  read: (sessionID: string, lines?: number) =>
    Effect.sync(() => {
      calls.push(["read", sessionID, lines])
      return null
    }),
  writeCurrent: (sessionID: string, data: string, options?: { visible?: boolean }) =>
    Effect.sync(() => {
      calls.push(["writeCurrent", sessionID, data, options])
      return null
    }),
  create: (sessionID: string, input: Record<string, unknown>) =>
    Effect.sync(() => {
      calls.push(["create", sessionID, input])
      return {} as never
    }),
})

const it = testEffect(makePluginTestLayer(undefined, undefined, [PersistentPty.node.replace(recordingPty)]))

it.effect("forwards terminal read, write and create arguments to the PTY service", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const host = yield* PluginHost.make(plugins, "test")
    const sessionID = Session.ID.make("ses_host_terminal")

    yield* host.experimental.terminal.read({ sessionID, lines: 12 })
    yield* host.experimental.terminal.write({ sessionID, data: "hello", visible: false })
    yield* host.experimental.terminal.write({ sessionID, data: "again" })
    yield* host.experimental.terminal.create({
      sessionID,
      command: "/bin/sh",
      args: ["-c", "true"],
      cwd: "/workspace",
      title: "build",
      env: { CI: "1" },
    })

    expect(calls).toEqual([
      ["read", sessionID, 12],
      ["writeCurrent", sessionID, "hello", { visible: false }],
      ["writeCurrent", sessionID, "again", { visible: undefined }],
      [
        "create",
        sessionID,
        { command: "/bin/sh", args: ["-c", "true"], cwd: "/workspace", title: "build", env: { CI: "1" } },
      ],
    ])
  }),
)
