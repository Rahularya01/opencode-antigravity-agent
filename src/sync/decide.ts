// Adapted from OpenCode's Claude Agent provider (MIT, see NOTICE).
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { groups as group } from "./fingerprint"
import type { Checkpoint, Record } from "./record"

export type Decision = { readonly kind: "fresh" | "changed" | "catch-up" | "continue"; readonly start: number }

// Compares OpenCode's history with what the Antigravity conversation has already seen.
export function decide(prompt: LanguageModelV3Prompt, record?: Record, standard?: ReturnType<typeof group>): Decision {
  const saved = record?.history ?? []
  const groups = record?.interrupted ? group(prompt, saved) : (standard ?? group(prompt))
  if (saved.length === 0) return { kind: "fresh", start: 0 }

  let matched = 0
  while (matched < saved.length && matched < groups.length) {
    if (saved[matched]!.hash !== groups[matched]!.hash) break
    matched++
  }
  if (matched === 0) return { kind: "fresh", start: 0 }
  // An undo or edit needs its own branch, or a rebuild when no safe checkpoint survives.
  if (matched < saved.length) return { kind: "changed", start: 0 }

  // Antigravity's transcript owns the interrupted reply, not OpenCode's partial copy.
  while (record?.interrupted && groups[matched]?.role === "assistant") {
    const reply = prompt[groups[matched]!.start]!
    if (reply.role !== "assistant" || reply.content.some((part) => part.type === "tool-call" && !part.providerExecuted))
      break
    matched++
  }
  const start = groups[matched]?.start ?? prompt.length
  if (record?.interrupted && start === prompt.length) return { kind: "changed", start: 0 }
  return { kind: groups.slice(matched).some((item) => item.role !== "user") ? "catch-up" : "continue", start }
}

export interface Boundary {
  readonly messageID: string
  readonly start: number
  readonly history: readonly Checkpoint[]
}

// The latest finished turn both sides share. A branch must not end between a tool call and its result.
export function boundary(prompt: LanguageModelV3Prompt, record?: Record, groups = group(prompt)): Boundary | undefined {
  const history = record?.history ?? []
  const pending = new Set<string>()
  let found: Boundary | undefined
  for (let i = 0; i < groups.length; i++) {
    const item = groups[i]!
    // Undo can resubmit identical input; keep the current user group for the new turn.
    if (i === groups.length - 1 && item.role === "user") break
    const checkpoint = history[i]
    if (!checkpoint || checkpoint.hash !== item.hash) break
    for (const message of prompt.slice(item.start, item.end)) {
      if (message.role === "system") continue
      for (const part of message.content) {
        if (part.type === "tool-call" && !part.providerExecuted) pending.add(part.toolCallId)
        if (part.type === "tool-result") pending.delete(part.toolCallId)
      }
    }
    if (checkpoint.messageID && pending.size === 0)
      found = { messageID: checkpoint.messageID, start: item.end, history: history.slice(0, i + 1) }
  }
  return found
}
