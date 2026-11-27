import { expect, test } from "bun:test"
import { Schema } from "effect"
import { SessionInbox } from "../src/session-inbox.js"

const decodeWait = Schema.decodeUnknownSync(SessionInbox.WaitPayload)
const decodePause = Schema.decodeUnknownSync(SessionInbox.PauseSeconds)

test("a wait item needs whole seconds above zero and within the cap", () => {
  expect(decodeWait({ seconds: 30 })).toEqual({ seconds: 30 })
  expect(decodeWait({ seconds: SessionInbox.MAX_WAIT_SECONDS })).toEqual({
    seconds: SessionInbox.MAX_WAIT_SECONDS,
  })
  // 0 is a release, not a queued item.
  expect(() => decodeWait({ seconds: 0 })).toThrow()
  expect(() => decodeWait({ seconds: 1.5 })).toThrow()
  // A typo like "300000000" must not pause a session for years.
  expect(() => decodeWait({ seconds: SessionInbox.MAX_WAIT_SECONDS + 1 })).toThrow()
})

test("a pause request allows zero to release and stops at the cap", () => {
  expect(decodePause(0)).toBe(0)
  expect(decodePause(SessionInbox.MAX_WAIT_SECONDS)).toBe(SessionInbox.MAX_WAIT_SECONDS)
  expect(() => decodePause(-1)).toThrow()
  expect(() => decodePause(SessionInbox.MAX_WAIT_SECONDS + 1)).toThrow()
})
