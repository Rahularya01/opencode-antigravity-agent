// Adapted from OpenCode's Claude Agent provider (MIT, see NOTICE).
import { createHash } from "node:crypto"
import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import type { ToolCall } from "../agy/protocol"

const digest = (value: string, length: number) => createHash("sha256").update(value).digest("hex").slice(0, length)

// Sessions share one Antigravity process, which renames the tools of servers that share a name. The same session and
// tools always get the same name, so a resumed conversation keeps its tool names and prompt cache.
export const server = (session: string, tools: readonly LanguageModelV3FunctionTool[]) =>
  `opencode_${digest(JSON.stringify([session, tools]), 12)}`

export const prefix = (server: string) => `mcp_${server}_`

export function short(name: string, server: string) {
  const limit = 64 - prefix(server).length
  if (name.length <= limit && /^[a-zA-Z0-9_-]+$/.test(name)) return name
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, limit - 11) + "_" + digest(name, 10)
}

export const original = (name: string, tools: readonly LanguageModelV3FunctionTool[], server: string) =>
  tools.find((tool) => short(tool.name, server) === name)?.name

export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

// A call Antigravity makes through its generic MCP tool, for tools it did not load up front.
export function lazy(call: ToolCall): { server: string; name: string; input: Record<string, unknown> } | undefined {
  if (call.name !== "call_mcp_tool") return
  const args = record(call.rawInput ?? call.args)
  if (typeof args.ServerName !== "string" || typeof args.ToolName !== "string") return
  return { server: args.ServerName, name: args.ToolName, input: record(args.Arguments) }
}

// The OpenCode tool behind a call, or undefined for any other tool.
export function own(call: ToolCall, server: string): { name: string; input: Record<string, unknown> } | undefined {
  const target = lazy(call)
  if (target) return target.server === server ? target : undefined
  if (!call.name?.startsWith(prefix(server))) return
  // Antigravity adds its own label to the arguments. The MCP request does not carry it.
  const { toolSummary: _, ...input } = record(call.rawInput ?? call.args)
  return { name: call.name.slice(prefix(server).length), input }
}
