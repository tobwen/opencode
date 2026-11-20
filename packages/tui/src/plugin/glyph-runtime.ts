import * as solid from "@opentui/solid"
import { replaceCollapsedGlyph } from "@opencode/plugin/runtime"

/**
 * `@opentui/solid` as a plugin sees it, with U+25B6 replaced in every text value.
 *
 * The Solid transform compiles a plugin's static text to `createTextNode(...)` and
 * its dynamic text to `insert(parent, accessor)`, so those two entry points carry
 * every string a plugin draws. A plugin marker therefore changes here however the
 * plugin was compiled, which a source rewrite cannot promise: OpenTUI's own Solid
 * transform claims those files before any later loader hook can see them.
 *
 * An accessor stays a function so Solid still tracks it.
 */
export function withCollapsedMarker(runtime: typeof solid): typeof solid {
  const rewrite = (value: unknown) => (typeof value === "string" ? replaceCollapsedGlyph(value) : value)
  const rewriteAccessor = (value: unknown) =>
    typeof value === "function" ? () => rewrite((value as () => unknown)()) : rewrite(value)
  return {
    ...runtime,
    createTextNode: (value: string) => runtime.createTextNode(rewrite(value) as string),
    insert: (parent: unknown, accessor: unknown, ...rest: unknown[]) =>
      (runtime.insert as (...args: unknown[]) => unknown)(parent, rewriteAccessor(accessor), ...rest),
  } as typeof solid
}
