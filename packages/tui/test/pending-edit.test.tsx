import { expect, test } from "bun:test"
import { createPendingEdit, type PendingEditPayload } from "../src/prompt/pending-edit"
import type { PromptInfo } from "../src/prompt/history"

type PendingItem = { id: string; delivery: "queue" | "steer"; payload: PendingEditPayload }

const info = (text: string): PromptInfo => ({ text, files: [], agents: [], skills: [], pasted: [] })

/** A fake session backend recording every inbox call and admission, with a scriptable composer. */
function harness(
  items: PendingItem[],
  input?: {
    revert?: boolean
    failAdmit?: Error
    failDelivery?: Error
    failHold?: Error
    failRestore?: Error
    dropOnAdmit?: boolean
    admitGate?: Promise<void>
  },
) {
  const cancels: string[] = []
  const deliveries: Array<{ id: string; delivery: string }> = []
  const admitted: Array<Record<string, unknown>> = []
  const notices: string[] = []
  const holds: boolean[] = []
  let composerText = ""
  let parked: PromptInfo | undefined
  let admitEnteredResolve: () => void = () => {}
  const admitEntered = new Promise<void>((resolve) => (admitEnteredResolve = resolve))
  const pendingEdit = createPendingEdit({
    list: async () =>
      items.map((item) => ({ id: item.id, type: "user", delivery: item.delivery, payload: item.payload })),
    cancel: async (inboxID) => {
      cancels.push(inboxID)
    },
    setDelivery: async (inboxID, delivery) => {
      if (input?.failDelivery) throw input.failDelivery
      deliveries.push({ id: inboxID, delivery })
    },
    hold: async ({ held }) => {
      if (input?.failHold) throw input.failHold
      holds.push(held)
    },
    admit: async (payload) => {
      admitEnteredResolve()
      if (input?.admitGate) await input.admitGate
      if (input?.failAdmit) throw input.failAdmit
      admitted.push(payload)
      // Simulates the model taking the edited original between the admission and the withdrawal.
      if (input?.dropOnAdmit) items.length = 0
    },
    notify: (message) => notices.push(message),
    sessionID: () => "ses_test",
    revert: () => input?.revert ?? false,
    composer: () => ({
      read: () => info(composerText),
      write: (value) => {
        composerText = value.text
      },
      setNormal: () => {},
    }),
    parkStash: (value) => {
      parked = value
    },
    pending: () => items,
    restorePrompt: async (payload) => {
      if (input?.failRestore) throw input.failRestore
      return info(payload.text)
    },
    localServer: () => false,
    // No TUI media copies in the test, so every kept file is a source for the server.
    mediaDirectory: () => "",
  })
  return {
    pendingEdit,
    items,
    cancels,
    deliveries,
    admitted,
    notices,
    holds,
    composer: () => composerText,
    type: (text: string) => {
      composerText = text
    },
    parked,
    admitEntered,
  }
}

const steered: PendingItem = { id: "msg_a", delivery: "steer", payload: { text: "Steered ask" } }
const queued: PendingItem = { id: "msg_b", delivery: "queue", payload: { text: "Queued ask" } }
const second: PendingItem = { id: "msg_c", delivery: "queue", payload: { text: "Third ask" } }

test("an edited steered prompt is re-admitted with steer delivery ahead of the queued prompts after it", async () => {
  const app = harness([steered, queued, second])
  expect(await app.pendingEdit.start({ ...steered })).toBe(true)
  expect(app.composer()).toBe("Steered ask")
  app.type("Steered ask, edited")
  await app.pendingEdit.submit({ mode: "normal", text: "Steered ask, edited", expand: () => "Steered ask, edited" })

  expect(app.admitted.map((item) => [item.delivery, item.text])).toEqual([
    ["steer", "Steered ask, edited"],
    ["queue", "Queued ask"],
    ["queue", "Third ask"],
  ])
  // Every copy got a fresh id, and the originals went last, last first.
  expect(app.cancels).toEqual(["msg_c", "msg_b", "msg_a"])
  expect(app.admitted.every((item) => typeof item.id === "string" && !item.id.startsWith("msg_a"))).toBe(true)
  // The edit is consumed: the composer shows the pre-edit draft again.
  expect(app.composer()).toBe("")
  // A steer edit holds delivery while it is open and releases it once replaced.
  expect(app.holds).toEqual([true, false])
}, 20000)

test("plain Enter on an edited queued prompt requeues it instead of sending it to the model", async () => {
  const app = harness([queued, second])
  await app.pendingEdit.start({ ...queued })
  app.type("Queued ask, edited")
  await app.pendingEdit.submit({ mode: "normal", text: "Queued ask, edited", expand: () => "Queued ask, edited" })

  expect(app.admitted.map((item) => item.delivery)).toEqual(["queue", "queue"])
  expect(app.cancels).toEqual(["msg_c", "msg_b"])
  expect(app.deliveries).toEqual([])
  // A queue edit now also holds its idle-boundary delivery while it is open.
  expect(app.holds).toEqual([true, false])
}, 20000)

test("an unchanged queued edit cancels instead of rewriting", async () => {
  const app = harness([queued])
  await app.pendingEdit.start({ ...queued })
  await app.pendingEdit.submit({ mode: "normal", text: "Queued ask", expand: () => "Queued ask" })

  expect(app.admitted).toEqual([])
  expect(app.cancels).toEqual([])
  expect(app.pendingEdit.editing()).toBeUndefined()
}, 20000)

test("an unchanged steered edit steers the original on plain Enter", async () => {
  const app = harness([steered, queued])
  await app.pendingEdit.start({ ...steered })
  await app.pendingEdit.submit({ mode: "normal", text: "Steered ask", expand: () => "Steered ask" })

  expect(app.deliveries).toEqual([{ id: "msg_a", delivery: "steer" }])
  expect(app.admitted).toEqual([])
  expect(app.cancels).toEqual([])
  expect(app.composer()).toBe("")
  expect(app.holds).toEqual([true, false])
}, 20000)

test("a failed steer on an unchanged edit keeps the edit open and says why", async () => {
  const app = harness([steered, queued], { failDelivery: new Error("inbox busy") })
  await app.pendingEdit.start({ ...steered })
  const outcome = await app.pendingEdit.submit({ mode: "normal", text: "Steered ask", expand: () => "Steered ask" })

  // The prompt is still pending: the edit must not look consumed.
  expect(outcome).toBe("handled")
  expect(app.pendingEdit.editing()).toBeDefined()
  expect(app.composer()).toBe("Steered ask")
  expect(app.notices).toEqual(["failed to steer the pending prompt: inbox busy"])
  // The hold stays until the edit ends, so nothing delivers it behind the failure.
  expect(app.holds).toEqual([true])
}, 20000)

test("a rejected hold cancels the edit instead of racing the delivery", async () => {
  const app = harness([steered], { failHold: new Error("no such item") })
  const started = await app.pendingEdit.start({ ...steered })

  expect(started).toBe(false)
  expect(app.pendingEdit.editing()).toBeUndefined()
  expect(app.composer()).toBe("")
  expect(app.notices).toEqual(["failed to hold the pending prompt: no such item"])
}, 20000)

test("an edit whose prompt left the queue keeps the typed text and parks the pre-edit draft", async () => {
  const app = harness([{ ...steered, payload: { ...steered.payload, metadata: { kept: true } } }])
  await app.pendingEdit.start({ ...steered })
  app.type("Steered ask, edited")
  app.items.length = 0
  app.pendingEdit.clearIfGone()
  await app.pendingEdit.submit({ mode: "normal", text: "Steered ask, edited", expand: () => "Steered ask, edited" })

  expect(app.admitted).toEqual([])
  expect(app.cancels).toEqual([])
  expect(app.pendingEdit.editing()).toBeUndefined()
  expect(app.composer()).toBe("Steered ask, edited")
}, 20000)

test("a staged revert blocks starting an edit", async () => {
  const app = harness([queued], { revert: true })
  expect(await app.pendingEdit.start({ ...queued })).toBe(false)
  expect(app.notices.length).toBe(1)
  expect(app.admitted).toEqual([])
}, 20000)

test("a failed admission withdraws the copies and leaves the originals queued", async () => {
  const app = harness([queued, second], { failAdmit: new Error("boom") })
  await app.pendingEdit.start({ ...queued })
  app.type("Queued ask, edited")
  await app.pendingEdit.submit({ mode: "normal", text: "Queued ask, edited", expand: () => "Queued ask, edited" })

  expect(app.admitted).toEqual([])
  expect(app.cancels).toEqual([])
  expect(app.notices.some((notice) => notice.includes("boom"))).toBe(true)
  expect(app.pendingEdit.editing()).toBeDefined()
}, 20000)

test("cancelling an edit restores the pre-edit draft and leaves the queue alone", async () => {
  const app = harness([queued])
  await app.pendingEdit.start({ ...queued })
  app.pendingEdit.cancel()

  expect(app.composer()).toBe("")
  expect(app.cancels).toEqual([])
  expect(app.admitted).toEqual([])
  expect(app.pendingEdit.editing()).toBeUndefined()
  expect(app.holds).toEqual([true, false])
}, 20000)

test("a prompt delivered between admission and withdrawal withdraws its copy instead of delivering twice", async () => {
  const app = harness([queued, second], { dropOnAdmit: true })
  await app.pendingEdit.start({ ...queued })
  app.type("Queued ask, edited")
  await app.pendingEdit.submit({ mode: "normal", text: "Queued ask, edited", expand: () => "Queued ask, edited" })

  // Copies were admitted before the loss was visible; the edited copy is withdrawn again, and only the
  // untouched prompt behind it keeps its replacement.
  expect(app.admitted).toHaveLength(2)
  const editedCopy = String(app.admitted[0].id)
  expect(app.cancels).toContain(editedCopy)
  expect(app.notices.some((notice) => notice.includes("delivered meanwhile"))).toBe(true)
  // Nothing restored the pre-edit draft: the typed text stays in the composer.
  expect(app.composer()).toBe("Queued ask, edited")
  expect(app.pendingEdit.editing()).toBeUndefined()
}, 20000)

test("an emptied pending prompt is withdrawn instead of queued empty", async () => {
  const app = harness([queued, second])
  await app.pendingEdit.start({ ...queued })
  app.type("")
  await app.pendingEdit.submit({ mode: "normal", text: "", expand: () => "" })

  // Nothing left to deliver: the original is cancelled, nothing is admitted, the pre-edit draft returns.
  expect(app.cancels).toEqual(["msg_b"])
  expect(app.admitted).toEqual([])
  expect(app.composer()).toBe("")
  expect(app.pendingEdit.editing()).toBeUndefined()
  expect(app.holds).toEqual([true, false])
}, 20000)

test("a failed restore releases the hold and leaves the composer untouched", async () => {
  const app = harness([steered], { failRestore: new Error("media unreadable") })
  expect(await app.pendingEdit.start({ ...steered })).toBe(false)
  // Hold taken, then given back: the prompt must not stay blocked until its timeout.
  expect(app.holds).toEqual([true, false])
  expect(app.pendingEdit.editing()).toBeUndefined()
  expect(app.composer()).toBe("")
  expect(app.notices.some((notice) => notice.includes("failed to load"))).toBe(true)
})

test("cancelling during a replacement withdraws the copies and leaves the originals queued", async () => {
  const gate = Promise.withResolvers<void>()
  const app = harness([steered, queued], { admitGate: gate.promise })
  await app.pendingEdit.start({ ...steered })
  app.type("Steered ask, edited")
  const submitted = app.pendingEdit.submit({
    mode: "normal",
    text: "Steered ask, edited",
    expand: () => "Steered ask, edited",
  })
  await app.admitEntered
  app.pendingEdit.cancel()
  gate.resolve()
  await submitted

  // The admitted copy is withdrawn again; the originals were never touched.
  expect(app.admitted).toHaveLength(1)
  expect(app.cancels).toEqual([String(app.admitted[0]?.id)])
  expect(app.pendingEdit.editing()).toBeUndefined()
  expect(app.composer()).toBe("")
})
