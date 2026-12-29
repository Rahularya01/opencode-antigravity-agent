// Adapted from OpenCode's Claude Agent provider (MIT, see NOTICE).
import type { LanguageModelV3FilePart, LanguageModelV3Prompt, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider"
import type { ContentBlock } from "../agy/protocol"
import { file } from "../language-model/convert-message"
import { groups } from "../sync/fingerprint"

export interface Result {
  readonly content: readonly ContentBlock[]
  readonly isError?: boolean
}

export const failed = (text: string): Result => ({ isError: true, content: [{ type: "text", text }] })

export function convert(
  output: LanguageModelV3ToolResultOutput,
  files: readonly LanguageModelV3FilePart[] = [],
): Result {
  const content: ContentBlock[] = []
  const text = (value: string) => content.push({ type: "text", text: value })
  switch (output.type) {
    case "text":
    case "error-text":
      text(output.value)
      break
    case "json":
    case "error-json":
      text(JSON.stringify(output.value))
      break
    case "execution-denied":
      text(output.reason ?? "Tool execution was denied by the user.")
      break
    case "content":
      for (const part of output.value) {
        if (part.type === "text") text(part.text)
        else if (part.type === "image-data" || part.type === "file-data") content.push(file({ ...part, type: "file" }))
        else if (part.type === "image-url" || part.type === "file-url") text(part.url)
        else text(`[A ${part.type} result was left out: Antigravity cannot read it.]`)
      }
      break
  }
  content.push(...files.map((part) => file(part)))
  const isError = output.type === "error-text" || output.type === "error-json" || output.type === "execution-denied"
  return isError ? { content, isError } : { content }
}

// The tool results that follow `start`, and where they end.
export function collect(prompt: LanguageModelV3Prompt, start: number) {
  const results = new Map<string, Result>()
  let end = start
  for (const group of groups(prompt.slice(start))) {
    if (group.role !== "tool") break
    const messages = prompt.slice(start + group.start, start + group.end)
    const tools = messages.flatMap((message) =>
      message.role === "tool" ? message.content.filter((part) => part.type === "tool-result") : [],
    )
    // OpenCode puts the group's media in a following user message; attach it to the group's last result.
    const files = messages.flatMap((message) =>
      message.role === "user" ? message.content.filter((part) => part.type === "file") : [],
    )
    tools.forEach((tool, i) => {
      results.set(tool.toolCallId, convert(tool.output, i === tools.length - 1 ? files : []))
    })
    end = start + group.end
  }
  return { results, end }
}
