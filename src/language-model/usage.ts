import type { LanguageModelV3Usage } from "@ai-sdk/provider"
import type { TurnUsage } from "../agy/protocol"

const NONE: Required<TurnUsage> = {
  inputTokens: 0,
  outputTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  thoughtTokens: 0,
}

// Antigravity counts a whole turn. One turn spans several OpenCode steps, so each step reports what it added.
export function make() {
  let total = NONE
  let reported = NONE
  let used: number | undefined

  return {
    // A new prompt starts counting from zero.
    reset() {
      total = NONE
      reported = NONE
    },
    update(usage: TurnUsage | undefined, context: number | undefined) {
      if (context !== undefined) used = context
      if (!usage) return
      const next = { ...NONE, ...usage }
      // A message sent during the turn restarts Antigravity's count.
      if (next.outputTokens < total.outputTokens || next.inputTokens < total.inputTokens) reported = NONE
      total = next
    },
    step(): LanguageModelV3Usage {
      const added = (key: keyof TurnUsage) => Math.max(0, total[key] - reported[key])
      const output = added("outputTokens")
      const reasoning = Math.min(output, added("thoughtTokens"))
      const cached = added("cachedReadTokens")
      const written = added("cachedWriteTokens")
      const input = added("inputTokens")
      reported = total
      // OpenCode reads context use from the input count. A step can hold several model calls that each resend the
      // context, so their sum would overstate it.
      const occupied = used === undefined ? input + cached + written : Math.max(0, used - output)
      const cacheRead = Math.min(cached, occupied)
      const cacheWrite = Math.min(written, occupied - cacheRead)
      return {
        inputTokens: { total: occupied, noCache: occupied - cacheRead - cacheWrite, cacheRead, cacheWrite },
        outputTokens: { total: output, reasoning, text: output - reasoning },
      }
    },
  }
}

export type Usage = ReturnType<typeof make>
