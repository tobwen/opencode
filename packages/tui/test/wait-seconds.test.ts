import { expect, test } from "bun:test"
import { MAX_WAIT_SECONDS } from "@opencode/schema/session-inbox"
import { DEFAULT_WAIT_SECONDS, parseWaitSeconds } from "../src/util/wait-seconds"

test("a bare /wait asks for the default", () => {
  expect(parseWaitSeconds("")).toBe(DEFAULT_WAIT_SECONDS)
  expect(parseWaitSeconds("   ")).toBe(DEFAULT_WAIT_SECONDS)
})

test("plain digits are accepted, including the release and the cap", () => {
  expect(parseWaitSeconds("5")).toBe(5)
  expect(parseWaitSeconds(" 7 ")).toBe(7)
  expect(parseWaitSeconds("0")).toBe(0)
  expect(parseWaitSeconds(String(MAX_WAIT_SECONDS))).toBe(MAX_WAIT_SECONDS)
})

test("anything Number() would also read is rejected as a typo", () => {
  // 1000 and 16 seconds would be a surprise, not a duration the user asked for.
  expect(parseWaitSeconds("1e3")).toBeUndefined()
  expect(parseWaitSeconds("0x10")).toBeUndefined()
  expect(parseWaitSeconds("+5")).toBeUndefined()
  expect(parseWaitSeconds("5.0")).toBeUndefined()
  expect(parseWaitSeconds("-5")).toBeUndefined()
  expect(parseWaitSeconds("5 pruefe X")).toBeUndefined()
})

test("a value past the cap is rejected so the session cannot look hung for years", () => {
  expect(parseWaitSeconds(String(MAX_WAIT_SECONDS + 1))).toBeUndefined()
  expect(parseWaitSeconds("99999")).toBeUndefined()
})
