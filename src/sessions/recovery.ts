import type { Request } from "../sessions"
import { boundary } from "../sync/decide"
import { groups } from "../sync/fingerprint"
import type * as SessionRecord from "../sync/record"
import type { Source } from "../agy/session"
import type { Result } from "../tools/result"

export interface Plan {
  readonly source: Source
  readonly start: number
  readonly results?: ReadonlyMap<string, Result>
  readonly history?: readonly SessionRecord.Checkpoint[]
}

// Cache only within this request. OpenCode can edit old messages in place.
export function analyze(request: Request) {
  const since = performance.now()
  const history = groups(request.prompt)
  const launch = JSON.stringify([request.system, request.tools])
  return {
    ...request,
    history,
    launch,
    syncMs: Math.round(performance.now() - since),
    branch(record?: SessionRecord.Record): Plan {
      const shared = boundary(request.prompt, record, history)
      if (!record || !shared) return { source: { type: "new" }, start: 0, history: [] }
      return {
        source: { type: "fork", id: record.agySessionID, messageID: shared.messageID },
        start: shared.start,
        history: shared.history,
      }
    },
  }
}
export type Step = ReturnType<typeof analyze>
