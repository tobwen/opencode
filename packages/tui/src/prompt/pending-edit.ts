import { createSignal } from "solid-js"
import { SessionMessage } from "@opencode/schema/session-message"
import { promptFilesForServer } from "../component/prompt/local-attachment"
import { errorMessage } from "../util/error"
import type { PromptInfo } from "./history"

/**
 * Editing one pending prompt in place - queued or steered, both wait for the model: the composer holds
 * the edited copy until it replaces the original at its position, or the edit is cancelled. The original
 * is never withdrawn before its replacement is admitted, so a failed edit keeps the queue as it was.
 *
 * The host supplies its surface's pieces: the classic session composer adapts its Prompt ref, the mini
 * runtime composer adapts its RunPrompt draft, and each supplies the client calls and status line.
 */
export type PendingEditFile = {
  uri?: string
  data?: string
  mime?: string
  name?: string
  description?: string
  mention?: { start: number; end: number; text: string }
  source?: { type: string; uri?: string }
}

export type PendingEditPayload = {
  text: string
  files?: ReadonlyArray<PendingEditFile>
  agents?: ReadonlyArray<{ name: string; mention?: { start: number; end: number; text: string } }>
  skills?: ReadonlyArray<{ id: string; mention?: { start: number; end: number; text: string } }>
  metadata?: Record<string, unknown>
}

export type PendingEditDelivery = "queue" | "steer"

/**
 * The inbox calls the classic composer needs. The mini surfaces hand in a `PendingEditBackend`, so these three
 * signatures are taken from it: a new client call is added in one place and both surfaces follow.
 */
export type PendingEditInbox = Pick<PendingEditBackend, "list" | "cancel" | "setDelivery">

export type PendingEditComposer = {
  read(): PromptInfo
  write(value: PromptInfo): void
  setNormal(): void
}

/**
 * What the mini surfaces hand in for a pending-prompt edit: the session backend without any composer or
 * notification wiring. `PendingEditInbox` takes its three inbox calls from here.
 */
export type PendingEditBackend = {
  /** The session's pending items, in server order; `payload` is the raw server payload. */
  list(): Promise<Array<{ id: string; type: string; delivery: string; payload: unknown }>>
  cancel(inboxID: string): Promise<unknown>
  setDelivery(inboxID: string, delivery: PendingEditDelivery): Promise<unknown>
  hold(input: { held: boolean; inboxID: string; delivery: PendingEditDelivery }): Promise<void>
  admit(payload: Record<string, unknown>): Promise<unknown>
  sessionID(): string
  revert(): Promise<boolean>
  restore(payload: PendingEditPayload): Promise<PromptInfo>
}

export type PendingEditSession = {
  inbox: PendingEditInbox
  /** Holds or releases delivery of one pending prompt while this client edits it. */
  hold(input: { held: boolean; inboxID: string; delivery: PendingEditDelivery }): Promise<void>
  /** Admits one fresh prompt payload without scheduling execution (`resume: false` is the host's job). */
  admit(payload: Record<string, unknown>): Promise<unknown>
  notify(message: string, variant: "info" | "error"): void
  sessionID(): string
  revert(): boolean
  /** undefined while the host's composer is not mounted; the host parks the stash itself then. */
  composer(): PendingEditComposer | undefined
  /** Parks a draft for a composer that is gone by the time the edit loads (classic tab stash). */
  parkStash?(value: PromptInfo): void
  /** The session's pending user prompts, in server order. */
  pending(): Array<{ id: string; delivery: PendingEditDelivery; payload: PendingEditPayload }>
  restorePrompt(payload: PendingEditPayload): Promise<PromptInfo>
  localServer(): boolean
  /** Where the TUI keeps its own media copies; those are not sources for the server. */
  mediaDirectory(): string
}

type Editing = {
  inboxID: string
  /** How the original waits for the model; its replacement keeps this delivery. */
  delivery: PendingEditDelivery
  metadata: Record<string, unknown> | undefined
  /** What the composer held before the edit; restored on cancel and after a consumed edit. */
  stash: PromptInfo
  /** What the pending prompt loaded as; the pristine check compares against it. */
  loaded: PromptInfo
}

/**
 * The submit hook's input. `text` is the composer's raw text, used for the empty, slash-command and shell
 * checks; `expand` returns the text with tracked pasted parts unfolded, the form an admission needs.
 */
export type PendingEditSubmitInput = {
  mode: "normal" | "shell"
  text: string
  expand(): string
}

export function createPendingEdit(input: PendingEditSession) {
  const [editing, setEditing] = createSignal<Editing>()
  let flight = 0

  // A JSON round-trip: the composer content is plain data, and structuredClone rejects the live store proxy.
  const clone = (value: PromptInfo): PromptInfo => JSON.parse(JSON.stringify(value))

  /** Releases the hold taken by `start`; a failed release only leaves the boundary waiting until its timeout. */
  const releaseHold = (item: Pick<Editing, "inboxID" | "delivery">) =>
    void input.hold({ held: false, inboxID: item.inboxID, delivery: item.delivery }).catch(() => undefined)

  /** True when a staged revert blocks an edit; says so, because the reason is not visible in the composer. */
  const blockedByRevert = () => {
    if (!input.revert()) return false
    input.notify("Commit or discard the staged revert before editing a pending prompt", "error")
    return true
  }

  /** Loads the pending prompt into the composer; the current draft is held in the editing state. */
  const start = async (item: { id: string; delivery: PendingEditDelivery; payload: PendingEditPayload }) => {
    if (editing() || blockedByRevert()) return false
    const box = input.composer()
    if (!box) return false
    // Delivery of the edited pending prompt waits at its boundary until the edit is done. Without the hold the
    // prompt could be delivered while the composer still holds it, so a rejected hold cancels the attempt.
    try {
      await input.hold({ held: true, inboxID: item.id, delivery: item.delivery })
    } catch (error) {
      input.notify(`failed to hold the pending prompt: ${errorMessage(error)}`, "error")
      return false
    }
    const stash = clone(box.read())
    const loaded = await input.restorePrompt(item.payload)
    // The host's composer may be gone while the images were read back.
    const target = input.composer()
    if (!target) {
      input.parkStash?.(stash)
      releaseHold({ inboxID: item.id, delivery: item.delivery })
      return false
    }
    setEditing({
      inboxID: item.id,
      delivery: item.delivery,
      metadata: item.payload.metadata,
      loaded,
      stash,
    })
    target.setNormal()
    target.write(clone(loaded))
    return true
  }

  /** Ends the edit and puts back what the composer held before it. */
  const cancel = () => {
    const state = editing()
    if (!state) return
    setEditing(undefined)
    releaseHold(state)
    input.composer()?.write(clone(state.stash))
  }

  /** Ends the edit keeping the typed text: the prompt left the queue, so there is nothing to replace. */
  const clearIfGone = () => {
    const state = editing()
    if (state && !input.pending().some((item) => item.id === state.inboxID)) {
      setEditing(undefined)
      releaseHold(state)
    }
  }

  /** The composer content as a fresh admission, carrying the original's metadata across clients. */
  const editedAdmission = (text: string, delivery: PendingEditDelivery) => {
    const state = editing()!
    const content = input.composer()!.read()
    return {
      id: SessionMessage.ID.create(),
      sessionID: input.sessionID(),
      text,
      files: promptFilesForServer(content.files, input.localServer(), input.mediaDirectory()),
      agents: content.agents?.length ? content.agents : undefined,
      skills: content.skills?.length
        ? content.skills.map((skill) => ({ id: skill.id, mention: skill.mention }))
        : undefined,
      metadata: state.metadata,
      delivery,
      resume: false,
    }
  }

  const pristine = () => {
    const state = editing()!
    const content = input.composer()!.read()
    // Files compare by name only: a restored media ref becomes a data URI in the composer, so byte-level
    // comparison would call an untouched edit changed. A same-named different file slips through as
    // "unchanged" - benign, since then the edit just cancels and leaves the queue alone.
    const names = (files?: ReadonlyArray<{ name?: string }>) =>
      (files ?? [])
        .map((file) => file.name ?? "")
        .sort()
        .join("|")
    return (
      state.loaded.text === content.text &&
      names(state.loaded.files) === names(content.files) &&
      JSON.stringify(state.loaded.agents ?? []) === JSON.stringify(content.agents ?? []) &&
      JSON.stringify(state.loaded.skills ?? []) === JSON.stringify(content.skills ?? [])
    )
  }

  /** True when the composer holds nothing at all: no text, no files, no agents, no skills. */
  const emptyContent = () => {
    const content = input.composer()!.read()
    return content.text.trim() === "" && !content.files?.length && !content.agents?.length && !content.skills?.length
  }

  /** The user emptied the prompt: withdraw it instead of queueing nothing. */
  const deletePending = async () => {
    const state = editing()!
    const attempt = ++flight
    await input.inbox.cancel(state.inboxID).catch(() => undefined)
    if (attempt !== flight) return
    setEditing(undefined)
    releaseHold(state)
    // The edit is consumed like a submitted one: the pre-edit draft comes back.
    input.composer()?.write(clone(state.stash))
  }

  /**
   * The pending prompts from the edited one on, re-admitted with fresh IDs (each keeping its delivery),
   * then the originals withdrawn - so the edit replaces the original at its position.
   */
  const replacePending = async (text: string) => {
    const state = editing()!
    const attempt = ++flight
    // Built while the composer is alive; the awaits below must not read it again.
    const edited = editedAdmission(text, state.delivery)
    try {
      if (blockedByRevert()) return
      const pending = await input.inbox.list()
      if (pending.some((item) => item.delivery === "queue" && item.type !== "user")) {
        input.notify("A queued compaction or move blocks editing a pending prompt", "error")
        return
      }
      const items = pending.filter(
        (item): item is typeof item & { payload: PendingEditPayload; delivery: PendingEditDelivery } =>
          item.type === "user",
      )
      const position = items.findIndex((item) => item.id === state.inboxID)
      if (position < 0) {
        // Delivered or deleted meanwhile: the typed text stays in the composer, the queue is untouched.
        setEditing(undefined)
        return
      }
      if (pristine()) {
        cancel()
        return
      }

      const suffix = items.slice(position)
      const admitted: string[] = []
      const withdraw = async () => {
        for (const id of admitted) await input.inbox.cancel(id).catch(() => undefined)
      }

      for (const item of suffix) {
        const replacement =
          item.id === state.inboxID
            ? edited
            : {
                id: SessionMessage.ID.create(),
                sessionID: input.sessionID(),
                text: item.payload.text,
                files: item.payload.files?.map(storedFile),
                agents: item.payload.agents?.length ? [...item.payload.agents] : undefined,
                skills: item.payload.skills?.length ? [...item.payload.skills] : undefined,
                metadata: item.payload.metadata,
                delivery: item.delivery,
                resume: false,
              }
        try {
          await input.admit(replacement)
        } catch (error) {
          await withdraw()
          if (attempt === flight) input.notify(`failed to update the pending prompt: ${errorMessage(error)}`, "error")
          return
        }
        admitted.push(replacement.id)
      }

      // Every copy is in, so the originals must go, last first, or the queue holds both.
      // The server answers 204 for an item it already delivered, so the only honest test is the pending list:
      // the edited original missing means the model took it before the swap.
      const afterAdmit = await input.inbox.list()
      const deliveredMeanwhile = !afterAdmit.some((item) => item.id === state.inboxID)
      if (deliveredMeanwhile) await input.inbox.cancel(edited.id).catch(() => undefined)
      for (const item of [...suffix].reverse()) {
        if (deliveredMeanwhile && item.id === state.inboxID) continue
        await input.inbox.cancel(item.id).catch(() => undefined)
      }

      if (attempt !== flight) return
      setEditing(undefined)
      if (deliveredMeanwhile) {
        // The replacement is withdrawn; the typed text stays so nothing is lost.
        input.notify("the pending prompt was delivered meanwhile - your text stays in the composer", "info")
        return
      }
      // The edit is consumed: the composer returns to what it held before the edit.
      input.composer()?.write(clone(state.stash))
    } catch (error) {
      if (attempt === flight) input.notify(`failed to update the pending prompt: ${errorMessage(error)}`, "error")
    } finally {
      // The hold covers the whole replacement, originals included, so nothing races it.
      releaseHold(state)
    }
  }

  /**
   * Runs before every composer submit while an edit is armed. Returns "handled" when the edit consumed
   * (or blocked) the submit - the composer already shows the right content - and "pass" when the submit
   * should flow on unchanged. Both submit keys behave the same: the edited text goes back where the
   * original waits, never straight to the model. An unchanged queued edit steers the original on plain
   * Enter, as an empty submit does.
   */
  const submit = async (input_: PendingEditSubmitInput): Promise<"handled" | "pass"> => {
    const state = editing()
    if (!state) return "pass"
    if (input_.mode === "shell") {
      input.notify("finish the pending prompt edit first: send it, or cancel it", "info")
      return "handled"
    }
    const trimmed = input_.text.trim()
    // A slash command typed during an edit must not consume the edited text, and the stash cannot come
    // back around it: block until the edit is sent or cancelled.
    if (trimmed.startsWith("/")) {
      input.notify("finish the pending prompt edit first: send it, or cancel it", "info")
      return "handled"
    }
    if (pristine()) {
      if (state.delivery === "queue") {
        cancel()
        return "handled"
      }
      // Unchanged steered edit: keep steering the original, like an empty submit steers the first one.
      try {
        await input.inbox.setDelivery(state.inboxID, "steer")
      } catch (error) {
        // The prompt stays queued. Say so and keep the edit open, so the user can retry or cancel instead of
        // believing the submit went through.
        input.notify(`failed to steer the pending prompt: ${errorMessage(error)}`, "error")
        return "handled"
      }
      setEditing(undefined)
      releaseHold(state)
      input.composer()?.write(clone(state.stash))
      return "handled"
    }
    // Emptied out and nothing left to deliver (an image-only edit still has files): drop the item.
    if (emptyContent()) {
      await deletePending()
      return "handled"
    }
    await replacePending(input_.expand())
    return "handled"
  }

  return { editing, start, cancel, clearIfGone, submit }
}

// A stored file re-admits by the URI it came from, so a file:// reference keeps its provenance instead
// of turning into an inline snapshot.
function storedFile(file: PendingEditFile) {
  return {
    uri: fileUri(file),
    name: file.name,
    description: file.description,
    mention: file.mention,
  }
}

/** The fetchable URI of a pending file: the uri it was read from, its own uri, else its inline bytes. */
export function fileUri(file: PendingEditFile): string {
  if (file.source?.type === "uri" && file.source.uri) return file.source.uri
  if (file.uri) return file.uri
  return `data:${file.mime ?? ""};base64,${file.data ?? ""}`
}
