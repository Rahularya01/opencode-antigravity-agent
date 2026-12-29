// The parts of the Agent Client Protocol that `agy acp` uses, plus its `_meta.antigravity` extensions.
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image" | "audio"; mimeType: string; data: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } }

export interface McpServer {
  readonly type: "http"
  readonly name: string
  readonly url: string
  readonly headers: readonly { readonly name: string; readonly value: string }[]
}

export interface ToolCall {
  readonly toolCallId: string
  readonly name?: string
  readonly title?: string
  readonly kind?: string
  readonly status?: string
  readonly rawInput?: unknown
  readonly args?: unknown
  readonly locations?: readonly { readonly path: string }[]
  readonly rawOutput?: unknown
  readonly content?: readonly {
    readonly type: string
    readonly path?: string
    readonly oldText?: string | null
    readonly newText?: string
    readonly content?: { readonly type: string; readonly text?: string }
  }[]
}

export interface TurnUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
  readonly thoughtTokens?: number
}

export type Update =
  | ({ readonly sessionUpdate: "tool_call" | "tool_call_update" } & ToolCall)
  | {
      readonly sessionUpdate: "agent_message_chunk" | "agent_thought_chunk"
      readonly messageId?: string
      readonly content?: { readonly type: string; readonly text?: string }
    }
  | {
      readonly sessionUpdate: "usage_update"
      readonly used?: number
      readonly size?: number
      readonly _meta?: { readonly antigravity?: { readonly turnUsage?: TurnUsage } }
    }
  | { readonly sessionUpdate: "session_info_update"; readonly title?: string }
  | {
      readonly sessionUpdate: "plan"
      readonly entries?: readonly { readonly content: string; readonly status: string }[]
    }

export interface ConfigOption {
  readonly id: string
  readonly currentValue: string
  readonly options: readonly { readonly value: string }[]
}

export interface SessionInfo {
  readonly sessionId?: string
  readonly configOptions?: readonly ConfigOption[]
}

export interface Initialized {
  readonly protocolVersion: number
  readonly agentInfo?: { readonly version?: string }
  readonly agentCapabilities?: {
    readonly mcpCapabilities?: { readonly http?: boolean }
    readonly sessionCapabilities?: { readonly resume?: object; readonly fork?: object }
    readonly _meta?: { readonly antigravity?: { readonly systemPrompt?: { readonly append?: boolean } } }
  }
}

export interface PermissionRequest {
  readonly sessionId: string
  readonly toolCall: ToolCall
  readonly options: readonly { readonly optionId: string; readonly kind: string }[]
}

export interface PromptResult {
  readonly stopReason: string
  readonly usage?: TurnUsage
}
