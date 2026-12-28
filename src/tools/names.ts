// Adapted from OpenCode's Claude Agent provider (MIT, see NOTICE).
import { createHash } from "node:crypto"
import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import type { ToolCall } from "../agy/protocol"

export const SERVER = "opencode"
export const PREFIX = `mcp_${SERVER}_`

export function short(name: string) {
  const limit = 64 - PREFIX.length
  if (name.length <= limit && /^[a-zA-Z0-9_-]+$/.test(name)) return name
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 10)
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, limit - 11) + "_" + hash
}

export const original = (name: string, tools: readonly LanguageModelV3FunctionTool[]) =>
  tools.find((tool) => short(tool.name) === name)?.name

export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

// Antigravity calls an OpenCode tool by its own name, or through `call_mcp_tool` when it did not load it up front.
export function invocation(call: ToolCall): { server: string; name: string; input: Record<string, unknown> } | undefined {
  const args = record(call.rawInput ?? call.args)
  if (call.name === "call_mcp_tool") {
    if (typeof args.ServerName !== "string" || typeof args.ToolName !== "string") return
    return { server: args.ServerName, name: args.ToolName, input: record(args.Arguments) }
  }
  if (!call.name?.startsWith(PREFIX)) return
  // Antigravity adds its own label to the arguments. The MCP request does not carry it.
  const { toolSummary: _, ...input } = args
  return { server: SERVER, name: call.name.slice(PREFIX.length), input }
}
