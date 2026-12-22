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
export function withCollapsedMarker(runtime: typeof import("@opentui/solid")): typeof import("@opentui/solid") {
  // A future OpenTUI may rename these. Leaving the runtime untouched keeps the
  // plugin UI working; only the marker stays as the plugin drew it.
  if (typeof runtime.createTextNode !== "function" || typeof runtime.insert !== "function") return runtime
  const rewriteValue = (value: unknown): unknown => {
    if (typeof value === "string") return replaceCollapsedGlyph(value)
    if (typeof value === "function") return () => rewriteValue((value as () => unknown)())
    if (!Array.isArray(value)) return value
    const mapped = value.map(rewriteValue)
    // Solid compares the inserted value by identity, so an unchanged list must
    // stay the same array.
    return mapped.some((item, index) => item !== value[index]) ? mapped : value
  }
  const wrapped = {
    ...runtime,
    createTextNode: (value: string) => runtime.createTextNode(rewriteValue(value) as string),
    insert: (parent: unknown, accessor: unknown, ...rest: unknown[]) =>
      (runtime.insert as (...args: unknown[]) => unknown)(parent, rewriteValue(accessor), ...rest),
  } as Record<string, unknown>
  // The host bans per-component resize listeners (one shared dimension signal instead; see the lint rule
  // for `packages/tui/src/**`). Handing these two helpers to plugins would invite exactly that pattern in
  // every plugin, so the wrapped module simply does not carry them.
  delete wrapped.useTerminalDimensions
  delete wrapped.onResize
  return wrapped as typeof import("@opentui/solid")
}
