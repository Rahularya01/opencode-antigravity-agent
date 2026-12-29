import type { LanguageModelV3FinishReason, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { ToolCall, Update } from "../agy/protocol"
import { own } from "../tools/names"
import { artifact, card, output } from "../tools/native"
import type { Call } from "../tools/pending"

const DONE = new Set(["completed", "failed", "cancelled", "canceled"])

const REASONS: Record<string, LanguageModelV3FinishReason["unified"]> = {
  end_turn: "stop",
  cancelled: "stop",
  max_tokens: "length",
  refusal: "content-filter",
}

export const finishReason = (raw: string): LanguageModelV3FinishReason => ({ unified: REASONS[raw] ?? "other", raw })

// Native tools still running when a step ends finish in a later step, so their state outlives one stream.
export type Native = Map<string, { name: string; done: boolean }>

// Turns one step of Antigravity updates into AI SDK stream parts.
export function make(push: (part: LanguageModelV3StreamPart) => void, native: Native, server: string) {
  let open: { type: "text" | "reasoning"; id: string } | undefined
  let serial = 0
  let text = ""

  function close() {
    if (open) push({ type: `${open.type}-end`, id: open.id })
    open = undefined
  }

  function write(type: "text" | "reasoning", delta: string) {
    if (!delta) return
    if (open?.type !== type) {
      close()
      open = { type, id: `${type}-${++serial}` }
      push({ type: `${type}-start`, id: open.id })
    }
    push({ type: `${type}-delta`, id: open.id, delta })
    if (type === "text") text += delta
  }

  // `providerExecuted` tells OpenCode the tool already ran, so it only draws the card.
  function tool(call: ToolCall) {
    // OpenCode runs these itself and draws its own card.
    if (own(call, server) || call.name === "update_steps") return
    const known = native.get(call.toolCallId)
    if (known?.done) return
    const toolCallId = call.toolCallId
    if (!known) {
      const plan = artifact(call)
      if (plan) {
        native.set(toolCallId, { name: "artifact", done: true })
        return write("text", `${text ? "\n\n" : ""}${plan.text}\n\n`)
      }
      close()
      const { name, input } = card(call)
      native.set(toolCallId, { name, done: false })
      push({ type: "tool-call", toolCallId, toolName: name, input: JSON.stringify(input), providerExecuted: true })
    }
    if (!DONE.has(call.status ?? "")) return
    settle(toolCallId, output(call), call.status !== "completed")
  }

  function settle(toolCallId: string, result: string, isError: boolean) {
    const call = native.get(toolCallId)
    if (!call || call.done) return
    call.done = true
    push({ type: "tool-result", toolCallId, toolName: call.name, result, isError })
  }

  return {
    update(update: Update) {
      switch (update.sessionUpdate) {
        case "agent_message_chunk":
          return write("text", update.content?.text ?? "")
        case "agent_thought_chunk":
          return write("reasoning", update.content?.text ?? "")
        case "tool_call":
        case "tool_call_update":
          return tool(update)
        case "plan": {
          const todos = (update.entries ?? []).map((entry) => ({
            content: entry.content,
            status: entry.status,
            priority: "medium",
          }))
          if (todos.length === 0) return
          close()
          const toolCallId = `plan_${crypto.randomUUID()}`
          push({
            type: "tool-call",
            toolCallId,
            toolName: "todowrite",
            input: JSON.stringify({ todos }),
            providerExecuted: true,
          })
          push({ type: "tool-result", toolCallId, toolName: "todowrite", result: "Updated." })
        }
      }
    },
    calls(calls: readonly Call[]) {
      close()
      for (const call of calls)
        push({ type: "tool-call", toolCallId: call.id, toolName: call.name, input: JSON.stringify(call.input) })
    },
    // OpenCode expects a result for every card before the step ends.
    end(result: string) {
      close()
      for (const [id, call] of native) if (!call.done) settle(id, result, false)
    },
    get text() {
      return text
    },
  }
}
