import type { Step } from "./recovery"
import type { Update } from "../agy/protocol"

// One turn can span several OpenCode steps. Retain numeric observations, never
// the prompt, schemas, raw protocol messages or tool arguments.
export class TurnMetrics {
  readonly model: string
  readonly effort?: string
  readonly mode: string
  syncMs: number
  firstMs?: number
  elapsedMs?: number
  used?: number
  size?: number
  toolStart?: number
  toolsMs = 0
  tools = 0
  native = 0

  constructor(
    step: Step,
    readonly started: number,
    readonly source: string,
  ) {
    this.model = step.model
    this.effort = step.effort
    this.mode = step.mode
    this.syncMs = step.syncMs
  }

  park(count: number) {
    this.tools += count
    this.toolStart = performance.now()
  }

  resume(step: Step, now: number) {
    if (this.toolStart === undefined) return
    this.toolsMs += Math.round(now - this.toolStart)
    this.toolStart = undefined
    this.syncMs += step.syncMs
  }

  update(event: Update) {
    if (event.sessionUpdate === "agent_message_chunk" || event.sessionUpdate === "agent_thought_chunk")
      this.firstMs ??= Math.round(performance.now() - this.started)
    if (event.sessionUpdate === "usage_update") {
      this.used = event.used ?? this.used
      this.size = event.size ?? this.size
    }
  }
}
