import { createSignal } from "solid-js"
import { SessionMessage } from "@opencode/schema/session-message"
import { promptFilesForServer } from "../component/prompt/local-attachment"
import { errorMessage } from "../util/error"
import type { PromptInfo } from "./history"

/**
 * Editing one pending prompt in place - queued or steered, both wait for the model: the composer holds
 * the edited copy until it replaces the original at its position, or the edit is cancelled. The original
 * is never withdrawn before its replacement is admitted, so a failed edit withdraws the copies it already
 * admitted and leaves the pending list as it was.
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

export type PendingEditComposer = {
  read(): PromptInfo
  write(value: PromptInfo): void
  setNormal(): void
}

/**
 * The session backend the mini surfaces hand in: the inbox calls below plus hold/admit and the prompt restore,
 * without any composer or notification wiring. Mini adapters compose it into a `PendingEditSession`.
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
/**
 * Everything an edit needs from its host surface: the inbox calls (taken from the session backend shape the mini
 * surfaces hand in as `PendingEditBackend`), the host's own composer adapter, and its status line. Classic and
 * mini build the same object shape, so a new client call is added in one place and both surfaces follow.
 */
export type PendingEditSession = {
  /** The session's pending items, in server order; `payload` is the raw server payload. */
  list(): Promise<Array<{ id: string; type: string; delivery: string; payload: unknown }>>
  cancel(inboxID: string): Promise<unknown>
  setDelivery(inboxID: string, delivery: PendingEditDelivery): Promise<unknown>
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
  /**
   * Puts back what the composer held before the edit — unless the user typed over the submitted text during
   * the flight, in which case their newer text wins and the stash is dropped instead of discarding it.
   * `submittedText` is the composer text at submit time: typing the edit itself happens before that point
   * and must not block the restore.
   */
  const restoreStash = (state: Editing, submittedText: string) => {
    const box = input.composer()
    if (!box) return
    if (box.read().text !== submittedText) return
    box.write(clone(state.stash))
  }

  /** True when a staged revert blocks an edit; says so, because the reason is not visible in the composer. */
  const blockedByRevert = () => {
    if (!input.revert()) return false
    input.notify("Commit or discard the staged revert before editing a pending prompt", "error")
    return true
  }

  // Guards the window between the editing() check and the state being set at the end of `start`: two starts
  // in the same tick would both pass the check, and the second would overwrite the first and leak its hold.
  let starting = false

  /** Loads the pending prompt into the composer; the current draft is held in the editing state. */
  const start = async (item: { id: string; delivery: PendingEditDelivery; payload: PendingEditPayload }) => {
    if (editing() || starting || blockedByRevert()) return false
    const box = input.composer()
    if (!box) return false
    starting = true
    // A cancel/dispose during the awaits below bumps flight; re-checking it keeps a disposed session from
    // resurrecting this edit (with its hold) once the restore resolves.
    const attempt = ++flight
    try {
      // Delivery of the edited pending prompt waits at its boundary until the edit is done. Without the hold the
      // prompt could be delivered while the composer still holds it, so a rejected hold cancels the attempt.
      try {
        await input.hold({ held: true, inboxID: item.id, delivery: item.delivery })
      } catch (error) {
        input.notify(`failed to hold the pending prompt: ${errorMessage(error)}`, "error")
        return false
      }
      if (attempt !== flight) {
        releaseHold({ inboxID: item.id, delivery: item.delivery })
        return false
      }
      const stash = clone(box.read())
      let loaded: PromptInfo
      try {
        loaded = await input.restorePrompt(item.payload)
      } catch (error) {
        // The hold is already taken: give it back, or the prompt stays blocked until its timeout.
        releaseHold({ inboxID: item.id, delivery: item.delivery })
        input.notify(`failed to load the pending prompt: ${errorMessage(error)}`, "error")
        return false
      }
      if (attempt !== flight) {
        releaseHold({ inboxID: item.id, delivery: item.delivery })
        return false
      }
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
    } finally {
      starting = false
    }
  }

  /** Ends the edit and puts back what the composer held before it. */
  const cancel = () => {
    // Invalidate first, even when no edit is armed yet: a `start()` still restoring the prompt re-checks
    // flight after its awaits and must not resurrect the edit (or leak its hold) after this cancel.
    flight++
    const state = editing()
    if (!state) return
    setEditing(undefined)
    releaseHold(state)
    input.composer()?.write(clone(state.stash))
  }

  /** Ends the edit keeping the typed text: the prompt left the pending list, so there is nothing to replace. */
  const clearIfGone = () => {
    const state = editing()
    if (state && !input.pending().some((item) => item.id === state.inboxID)) {
      flight++
      setEditing(undefined)
      releaseHold(state)
      input.notify("the pending prompt was delivered meanwhile - your text stays in the composer", "info")
    }
  }

  /** The composer content as a fresh admission, carrying the original's metadata across clients. */
  const editedAdmission = (text: string, delivery: PendingEditDelivery, content: PromptInfo) => {
    const state = editing()!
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

  const pristine = (content: PromptInfo) => {
    const state = editing()!
    // Files compare by name only: a restored media ref becomes a data URI in the composer, so byte-level
    // comparison would call an untouched edit changed. A same-named different file slips through as
    // "unchanged" - benign, since then the edit just cancels and leaves the pending list alone.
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

  /** True when the composer snapshot holds nothing at all: no text, no files, no agents, no skills. */
  const emptyContent = (content: PromptInfo) =>
    content.text.trim() === "" && !content.files?.length && !content.agents?.length && !content.skills?.length

  /** The user emptied the prompt: withdraw it instead of queueing nothing. */
  const deletePending = async (content: PromptInfo) => {
    const state = editing()!
    const attempt = ++flight
    try {
      await input.cancel(state.inboxID)
    } catch (error) {
      // The prompt is still pending: keep the edit (and its hold) open so the user can retry or cancel
      // explicitly, instead of pretending the prompt was deleted while it delivers with its old text.
      if (attempt === flight) input.notify(`failed to delete the pending prompt: ${errorMessage(error)}`, "error")
      return
    }
    if (attempt !== flight) return
    setEditing(undefined)
    releaseHold(state)
    // The edit is consumed like a submitted one: the pre-edit draft comes back.
    restoreStash(state, content.text)
  }

  /**
   * The pending prompts from the edited one on, re-admitted with fresh IDs (each keeping its delivery),
   * then the originals withdrawn - so the edit replaces the original at its position.
   *
   * The work runs in readable phases: first decide what to do (blocked, gone, unchanged, replace) without
   * writing to the server, then admit every copy, then withdraw the originals. A cancel during the flight
   * bumps `flight`; every phase re-checks it and withdraws the copies it already admitted, so an early cancel
   * never leaves duplicates and never touches the originals. Once the originals are withdrawn the swap is
   * complete, and a late cancel reports that the edit was applied. The hold is released only when the edit
   * actually ends; on failure paths where the edit stays open, the hold stays with it.
   */
  const replacePending = async (text: string, content: PromptInfo) => {
    const state = editing()!
    const attempt = ++flight
    const stale = () => attempt !== flight
    // Built while the composer is alive; the awaits below must not read it again.
    const edited = editedAdmission(text, state.delivery, content)
    let ended = false
    try {
      if (blockedByRevert()) return
      const pending = await input.list()
      if (stale()) return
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
        ended = true
        input.notify("the pending prompt was delivered meanwhile - your text stays in the composer", "info")
        return
      }
      if (pristine(content)) {
        cancel()
        return
      }

      const suffix = items.slice(position)
      const admitted: Array<string> = []
      // Copies are independent inbox items, so withdrawing them needs no order; parallel cancels keep a long
      // suffix from costing one round-trip per prompt on the error path. Returns the first failure, if any.
      const withdraw = async () => {
        let failure: unknown
        await Promise.all(
          admitted.map((id) =>
            input.cancel(id).catch((error) => {
              failure ??= error
            }),
          ),
        )
        return failure
      }
      // Withdraws admitted copies and names a failure instead of swallowing it: a copy that stays queued
      // delivers its (possibly stale) text later, which the user must hear about.
      const withdrawCopies = async () => {
        const failure = await withdraw()
        if (failure)
          input.notify(
            `failed to withdraw the already-admitted copies: ${errorMessage(failure)} - they may still be queued`,
            "error",
          )
      }

      for (const item of suffix) {
        if (stale()) {
          await withdrawCopies()
          return
        }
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
          await withdrawCopies()
          if (!stale()) input.notify(`failed to update the pending prompt: ${errorMessage(error)}`, "error")
          return
        }
        admitted.push(replacement.id)
      }

      // Every copy is in, so the originals must go, last first, or the queue holds both.
      // The server answers 204 for an item it already delivered, so the only honest test is the pending list:
      // the edited original missing means the model took it before the swap.
      if (stale()) {
        await withdrawCopies()
        return
      }
      let afterAdmit: Awaited<ReturnType<typeof input.list>>
      try {
        afterAdmit = await input.list()
      } catch (error) {
        // Without the pending list the swap cannot be finished safely: withdraw the copies again (best
        // effort, failures named by the helper) and keep the edit open instead of leaving copies queued
        // next to the originals.
        await withdrawCopies()
        if (!stale())
          input.notify(`failed to check the pending prompts after admitting the edited copy: ${errorMessage(error)}`, "error")
        return
      }
      if (stale()) {
        await withdrawCopies()
        return
      }
      const deliveredMeanwhile = !afterAdmit.some((item) => item.id === state.inboxID)
      let failure: unknown
      if (deliveredMeanwhile) {
        await input.cancel(edited.id).catch((error) => {
          failure ??= error
        })
      }
      // The originals are independent inbox items with no order between them server-side: cancel in parallel
      // (started last-first, as before) instead of paying one round-trip per prompt, collecting failures.
      await Promise.all(
        [...suffix]
          .reverse()
          .filter((item) => !(deliveredMeanwhile && item.id === state.inboxID))
          .map((item) =>
            input.cancel(item.id).catch((error) => {
              failure ??= error
            }),
          ),
      )

      if (stale()) {
        // The originals are already withdrawn and the copies admitted: the cancel came too late to undo the
        // swap. Say so instead of silently leaving the edited text queued under a restored stash.
        input.notify("the edit was already applied - cancelling came too late, the edited text replaced the original", "info")
        if (failure) input.notify(`failed to withdraw a replaced pending prompt: ${errorMessage(failure)}`, "error")
        return
      }
      setEditing(undefined)
      ended = true
      if (failure) {
        // A copy or an original could not be withdrawn and may still sit in the queue: say so instead of
        // silently leaving a duplicate behind.
        input.notify(`failed to withdraw a replaced pending prompt: ${errorMessage(failure)}`, "error")
      }
      if (deliveredMeanwhile) {
        // The replacement is withdrawn; the typed text stays so nothing is lost.
        input.notify("the pending prompt was delivered meanwhile - your text stays in the composer", "info")
        return
      }
      // The edit is consumed: the composer returns to what it held before the edit.
      restoreStash(state, content.text)
    } catch (error) {
      if (!stale()) input.notify(`failed to update the pending prompt: ${errorMessage(error)}`, "error")
    } finally {
      // Only an ended edit drops its hold; failure paths above keep the edit (and its hold) open for a retry.
      if (ended) releaseHold(state)
    }
  }

  /**
   * Runs before every composer submit while an edit is armed. Returns "handled" when the edit consumed
   * (or blocked) the submit - the composer already shows the right content - and "pass" when the submit
   * should flow on unchanged. Both submit keys behave the same: the edited text goes back where the
   * original waits, never straight to the model. An unchanged queued edit cancels the edit and leaves the
   * original queued; an unchanged steered edit keeps steering the original.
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
    // One snapshot for every check below: reading the composer again inside each helper could mix contents
    // from different moments while the user keeps typing during the async work.
    const content = input.composer()!.read()
    if (pristine(content)) {
      if (state.delivery === "queue") {
        cancel()
        return "handled"
      }
      // Unchanged steered edit: keep steering the original, like an empty submit steers the first one.
      // Guarded by flight like the other async endings: a cancel during the await (and a new edit started
      // after it) must not let this branch end the new edit or release the wrong hold.
      const attempt = ++flight
      try {
        await input.setDelivery(state.inboxID, "steer")
      } catch (error) {
        // The prompt stays pending with its old delivery. Say so and keep the edit open, so the user can
        // retry or cancel instead of believing the submit went through.
        if (attempt === flight)
          input.notify(`failed to steer the pending prompt: ${errorMessage(error)}`, "error")
        return "handled"
      }
      if (attempt !== flight) return "handled"
      setEditing(undefined)
      releaseHold(state)
      restoreStash(state, content.text)
      return "handled"
    }
    // Emptied out and nothing left to deliver (an image-only edit still has files): drop the item.
    if (emptyContent(content)) {
      await deletePending(content)
      return "handled"
    }
    await replacePending(input_.expand(), content)
    return "handled"
  }

  /**
   * Ends the edit without touching the composer, because the session is being left: releases the hold so the
   * prompt's delivery is not stalled until its timeout, and invalidates any in-flight replace like `cancel`.
   * Hosts call this from their cleanup; saving the stash first (classic) stays the host's job.
   */
  const dispose = () => {
    const state = editing()
    flight++
    if (!state) return
    setEditing(undefined)
    releaseHold(state)
  }

  return { editing, start, cancel, clearIfGone, submit, dispose }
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
