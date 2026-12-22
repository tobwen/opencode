import { isSessionNotFoundError } from "@opencode/client"
import { forgetDraft } from "../component/prompt/draft-stash"
import type { useClient } from "../context/client"
import type { useData } from "../context/data"

type Client = ReturnType<typeof useClient>
type Data = ReturnType<typeof useData>

/**
 * Deletes a session and forgets it locally, so lists and tabs stop showing it.
 * A session that only exists in this client is dropped without a request, and a
 * session the server no longer has counts as deleted.
 * Throws when the server refuses for another reason, so the caller reports the cause.
 */
export async function deleteSession(client: Client, data: Data, sessionID: string): Promise<void> {
  if (data.session.isAdmitted(sessionID)) {
    // Abandon only succeeds when no create is already in flight. If one is, let it land on the server first
    // and remove the now-real session below — forgetting it locally would let it resurrect after the delete.
    if (data.session.abandon(sessionID)) {
      forgetDraft(sessionID)
      return
    }
    await data.session.ensure(sessionID)
  }
  try {
    await client.api.session.remove({ sessionID })
  } catch (error) {
    if (!isSessionNotFoundError(error)) throw error
  }
  data.session.forget(sessionID)
  forgetDraft(sessionID)
}
