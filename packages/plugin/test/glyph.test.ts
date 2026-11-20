import { describe, expect, test } from "bun:test"
import { replaceCollapsedGlyph } from "../src/runtime"

// Both spellings matter: AFT stores '\u25b6' as an escape, Magic Context uses the
// character itself. A rewrite has to see them alike.
describe("replaceCollapsedGlyph", () => {
  test("rewrites the character itself", () => {
    expect(replaceCollapsedGlyph('const a = "▶ open"')).toBe('const a = "► open"')
  })

  test("rewrites the escape form in both cases", () => {
    expect(replaceCollapsedGlyph("const a = '\\u25b6 open'")).toBe("const a = '\\u25BA open'")
    expect(replaceCollapsedGlyph("const a = '\\u25B6 open'")).toBe("const a = '\\u25BA open'")
  })

  test("rewrites the code point form", () => {
    expect(replaceCollapsedGlyph("const a = '\\u{25b6} open'")).toBe("const a = '\\u{25BA} open'")
  })

  test("leaves every other marker alone", () => {
    expect(replaceCollapsedGlyph("▼ ► ▶︎")).toBe("▼ ► ►︎")
  })
})
