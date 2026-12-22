# session/pause

## POST /api/session/{sessionID}/pause

Hold the session's next step or idle boundary for the given seconds, so a prompt can be finished before the model continues. A later request with zero seconds releases an active pause at once. Not persisted: a server restart resumes immediately.

Body:
- `seconds: number`

Returns: nothing
