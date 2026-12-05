import { isSessionNotFoundError } from "@opencode/client"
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
    data.session.abandon(sessionID)
    return
  }
  try {
    await client.api.session.remove({ sessionID })
  } catch (error) {
    if (!isSessionNotFoundError(error)) throw error
  }
  data.session.forget(sessionID)
}
