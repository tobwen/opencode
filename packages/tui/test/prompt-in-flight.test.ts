import { expect, test } from "bun:test"
import { promptInFlight } from "../src/routes/session/prompt-in-flight"

const step = (created: number, firstToken?: number) => ({ created, firstToken })

test("stays in flight while the inbox holds the prompt, whatever the step says", () => {
  expect(promptInFlight({ pending: true, running: false, promptCreated: 10, step: undefined })).toBe(true)
  expect(promptInFlight({ pending: true, running: true, promptCreated: 10, step: step(20, 30) })).toBe(true)
})

test("ends once no turn is running, so a failed or empty turn cannot stay grey", () => {
  expect(promptInFlight({ pending: false, running: false, promptCreated: 10, step: step(20) })).toBe(false)
})

test("stays in flight while the step this prompt started has no first token", () => {
  expect(promptInFlight({ pending: false, running: true, promptCreated: 10, step: step(20) })).toBe(true)
  expect(promptInFlight({ pending: false, running: true, promptCreated: 10, step: step(10) })).toBe(true)
})

test("ends with the first token of that step", () => {
  expect(promptInFlight({ pending: false, running: true, promptCreated: 10, step: step(20, 25) })).toBe(false)
})

test("ends for a steered prompt, whose step was already producing output before it landed", () => {
  expect(promptInFlight({ pending: false, running: true, promptCreated: 30, step: step(20, 25) })).toBe(false)
  expect(promptInFlight({ pending: false, running: true, promptCreated: 30, step: step(20) })).toBe(false)
})

test("does not read an earlier step as this prompt's answer", () => {
  expect(promptInFlight({ pending: false, running: true, promptCreated: 40, step: step(20, 25) })).toBe(false)
  expect(promptInFlight({ pending: false, running: true, promptCreated: 40, step: undefined })).toBe(false)
})
