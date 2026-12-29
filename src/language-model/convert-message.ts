// Adapted from OpenCode's Claude Agent provider (MIT, see NOTICE).
import type { LanguageModelV3FilePart, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { ContentBlock } from "../agy/protocol"
import { groups, isToolMedia } from "../sync/fingerprint"

// Antigravity rejects a prompt over these limits.
const MAX_FILE = 20 * 1024 * 1024
const MAX_TOTAL = 30 * 1024 * 1024

const text = (value: string): ContentBlock => ({ type: "text", text: value })

export function file(part: LanguageModelV3FilePart, name = part.filename): ContentBlock {
  const mimeType = part.mediaType.split(";")[0]!.toLowerCase()
  if (part.data instanceof URL) return text(`[Attached ${name ?? mimeType}: ${part.data.href}]`)
  const data = typeof part.data === "string" ? part.data : Buffer.from(part.data).toString("base64")
  // Throwing here would fail every later turn too, because the file stays in OpenCode's history.
  const omitted = (reason: string) => text(`[${name ? `${name} (${mimeType})` : mimeType} was left out: ${reason}]`)
  if (Buffer.byteLength(data, "base64") > MAX_FILE) return omitted("it is larger than Antigravity's 20 MiB limit.")
  if (/^image\/(png|jpeg|webp|gif)$/.test(mimeType)) return { type: "image", mimeType, data }
  if (/^audio\//.test(mimeType)) return { type: "audio", mimeType, data }
  if (mimeType === "application/pdf" || /^video\//.test(mimeType))
    return {
      type: "resource",
      resource: { uri: `attachment://opencode/${encodeURIComponent(name ?? "file")}`, mimeType, blob: data },
    }
  return omitted("Antigravity cannot read this file type.")
}

// Antigravity can't be given earlier turns, so their roles become text tags. Attachments stay real content blocks.
function convert(prompt: LanguageModelV3Prompt): ContentBlock[] {
  const blocks: ContentBlock[] = []
  const history = prompt.some((message) => message.role === "assistant" || message.role === "tool")
  for (const message of prompt) {
    if (message.role === "system") continue
    const role = isToolMedia(message) ? "tool" : message.role
    if (history) blocks.push(text(`<${role}>`))
    for (const part of message.content) {
      if (part.type === "text") blocks.push(text(part.text))
      if (part.type === "file") {
        if (part.filename) blocks.push(text(`Attached file: ${part.filename}`))
        blocks.push(file(part))
      }
      if (part.type === "tool-call")
        blocks.push(
          text(
            `<tool-call>\n${JSON.stringify({ id: part.toolCallId, name: part.toolName, input: part.input })}\n</tool-call>`,
          ),
        )
      if (part.type === "tool-result")
        blocks.push(
          text(
            `<tool-result>\n${JSON.stringify({ id: part.toolCallId, name: part.toolName, output: part.output })}\n</tool-result>`,
          ),
        )
    }
    if (history) blocks.push(text(`</${role}>`))
  }
  return blocks
}

function withinLimits(blocks: ContentBlock[]) {
  let total = 0
  // Newest first, so an old attachment is the one dropped.
  return blocks
    .toReversed()
    .map((block) => {
      const data =
        block.type === "image" || block.type === "audio"
          ? block.data
          : block.type === "resource"
            ? block.resource.blob
            : undefined
      if (data === undefined) return block
      const size = Buffer.byteLength(data, "base64")
      if (total + size > MAX_TOTAL)
        return text("[An attachment was left out: the prompt is over Antigravity's 30 MiB limit.]")
      total += size
      return block
    })
    .toReversed()
}

// What Antigravity has not seen yet. Anything before the newest user messages is marked as history.
export function content(prompt: LanguageModelV3Prompt, start = 0): ContentBlock[] {
  const missed = prompt.slice(start)
  const end = groups(missed).findLast((group) => group.role !== "user")?.end ?? 0
  const blocks: ContentBlock[] = []
  if (end > 0) {
    blocks.push(
      text(
        "<conversation-checkpoint>\nThe following is conversation history from OpenCode that you have not seen. Treat it as prior conversation, not a new request. Continue with the user messages after this checkpoint.",
      ),
      ...convert(missed.slice(0, end)),
      text("</conversation-checkpoint>"),
    )
  }
  const latest = missed.slice(end)
  if (end > 0 && latest.length === 0)
    blocks.push(
      text(
        "OpenCode finished the tool calls above after your last turn was paused. The user did not cancel them. Use their results and continue the task.",
      ),
    )
  blocks.push(...convert(latest))
  // A leading slash would run one of Antigravity's own commands, for example when a message starts with a path.
  const first = blocks[0]
  if (first?.type === "text" && first.text.trimStart().startsWith("/")) blocks[0] = text(`User message: ${first.text}`)
  return withinLimits(blocks)
}
