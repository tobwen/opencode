/**
 * Whether a submitted prompt is still waiting for the model.
 *
 * The transcript already shows the prompt before the server has it, so the row needs a state of its own until the
 * answer starts. A prompt is in flight while the inbox still holds it. Afterwards the newest step decides, and only
 * a step this prompt started counts: a steered prompt lands in a step that already produced output.
 */
export function promptInFlight(input: {
  readonly pending: boolean
  readonly running: boolean
  readonly promptCreated: number
  readonly step: { readonly created: number; readonly firstToken?: number } | undefined
}) {
  if (input.pending) return true
  if (!input.running) return false
  const step = input.step
  return step !== undefined && step.firstToken === undefined && step.created >= input.promptCreated
}
