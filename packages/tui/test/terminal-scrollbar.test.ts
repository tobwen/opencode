import { expect, test } from "bun:test"
import { scrollThumb } from "../src/component/terminal-pane"

test("no thumb while the screen fits", () => {
  expect(scrollThumb({ offset: 0, total: 24, visible: 24 }, 24)).toBeUndefined()
  expect(scrollThumb({ offset: 0, total: 10, visible: 24 }, 24)).toBeUndefined()
  expect(scrollThumb({ offset: 0, total: 100, visible: 24 }, 0)).toBeUndefined()
  expect(scrollThumb({ offset: 0, total: 100, visible: 0 }, 24)).toBeUndefined()
})

test("a full track of scrollback fills the track", () => {
  expect(scrollThumb({ offset: 0, total: 1200, visible: 24 }, 24)).toEqual({ top: 23, height: 1 })
})

test("half the scrollback scrolled back sits in the middle", () => {
  const thumb = scrollThumb({ offset: 50, total: 124, visible: 24 }, 24)
  expect(thumb).toBeDefined()
  expect(thumb!.height).toBe(5)
  expect(thumb!.top).toBe(10)
})

test("the live screen puts the thumb at the bottom", () => {
  const thumb = scrollThumb({ offset: 0, total: 124, visible: 24 }, 24)
  expect(thumb).toEqual({ top: 19, height: 5 })
})

test("the oldest scrollback puts the thumb at the top", () => {
  const thumb = scrollThumb({ offset: 100, total: 124, visible: 24 }, 24)
  expect(thumb).toEqual({ top: 0, height: 5 })
})

test("an offset beyond the scrollback stays inside the track", () => {
  expect(scrollThumb({ offset: 500, total: 124, visible: 24 }, 24)).toEqual({ top: 0, height: 5 })
  expect(scrollThumb({ offset: -5, total: 124, visible: 24 }, 24)).toEqual({ top: 19, height: 5 })
})

test("a thumb never disappears on a tall scrollback", () => {
  const thumb = scrollThumb({ offset: 0, total: 100000, visible: 24 }, 24)
  expect(thumb).toEqual({ top: 23, height: 1 })
})
