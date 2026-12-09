import { expect, test } from "bun:test"
import { Effect, Layer, Logger, References } from "effect"
import { Logging } from "../src/observability/logging.js"

const messages: string[] = []
const capture = Logger.make((options) => {
  messages.push(String(options.message))
})

// The provider that reads OPENCODE_LOG_LEVEL, as `observability.layer` wires it. Built per run, because the layer
// value is created when it is evaluated and would otherwise keep the level of the first test.
const level = () => Layer.succeed(References.MinimumLogLevel, Logging.minimumLogLevel())

const logged = Effect.gen(function* () {
  yield* Effect.logDebug("debug message")
  yield* Effect.logInfo("info message")
})

const levels = () =>
  Effect.gen(function* () {
    messages.length = 0
    yield* logged
    return [...messages]
  }).pipe(Effect.provide(Logger.layer([capture])), Effect.provide(level()), Effect.runPromise)

test("OPENCODE_LOG_LEVEL decides which levels reach the logger", async () => {
  const previous = process.env.OPENCODE_LOG_LEVEL
  try {
    delete process.env.OPENCODE_LOG_LEVEL
    expect(await levels()).toEqual(["info message"])
    process.env.OPENCODE_LOG_LEVEL = "debug"
    expect(await levels()).toEqual(["debug message", "info message"])
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_LOG_LEVEL
    else process.env.OPENCODE_LOG_LEVEL = previous
  }
})

test("minimumLogLevel maps the environment name and ignores an unknown one", () => {
  const previous = process.env.OPENCODE_LOG_LEVEL
  try {
    process.env.OPENCODE_LOG_LEVEL = "WARN"
    expect(Logging.minimumLogLevel()).toBe("Warn")
    process.env.OPENCODE_LOG_LEVEL = "nonsense"
    expect(Logging.minimumLogLevel()).toBe("Info")
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_LOG_LEVEL
    else process.env.OPENCODE_LOG_LEVEL = previous
  }
})
