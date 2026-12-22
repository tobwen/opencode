// oxlint-disable-next-line no-restricted-imports -- the plugin runtime hands this module to plugins via withCollapsedMarker, which strips the banned resize helpers; this file never calls them itself.
import * as solid from "@opentui/solid"
import { ensurePluginRuntime, provides } from "@opencode/plugin/runtime"
import { Plugin, PluginContextProvider, usePlugin } from "@opencode/plugin/tui"
import { ensureRuntimePluginSupport } from "@opentui/solid/runtime-plugin-support/configure"
import { withCollapsedMarker } from "./glyph-runtime"

ensurePluginRuntime()
ensureRuntimePluginSupport({
  additional: {
    "@opencode/plugin/tui": { Plugin, PluginContextProvider, usePlugin },
    // A plugin draws its own sidebar marker, and the Solid transform bakes it into
    // the text the plugin hands the renderer. Handing plugins this instance is the
    // one point every plugin text value crosses.
    "@opentui/solid": withCollapsedMarker(solid),
  },
  preserve: provides,
})
