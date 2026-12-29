// Adapted from OpenCode's Claude Agent provider (MIT, see NOTICE).
import type { LanguageModelV3Prompt, LanguageModelV3TextPart, LanguageModelV3ToolCallPart } from "@ai-sdk/provider"
import { groups } from "./fingerprint"
import type { Checkpoint, Record } from "./record"

export function build(input: {
  readonly prompt: LanguageModelV3Prompt
  readonly groups?: ReturnType<typeof groups>
  readonly previous?: Record
  readonly reply: Array<LanguageModelV3TextPart | LanguageModelV3ToolCallPart>
  // Only set when the turn finished, because Antigravity forks after whole turns.
  readonly messageID?: string
}): Checkpoint[] {
  const history = (input.groups ?? groups(input.prompt)).map((group, index): Checkpoint => {
    const previous = input.previous?.history?.[index]
    return { hash: group.hash, messageID: previous?.hash === group.hash ? previous.messageID : undefined }
  })
  const reply = groups([{ role: "assistant", content: input.reply }])[0]
  if (reply) history.push({ hash: reply.hash, messageID: input.messageID })
  return history
}
