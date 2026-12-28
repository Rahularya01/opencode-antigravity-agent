// Adapted from OpenCode's Claude Agent provider (MIT, see NOTICE).
import type { Plugin } from "@opencode/plugin"
import { AGENT_OPTION, INSTRUCTIONS_OPTION } from "./language-model/system-prompt"
import { record } from "./tools/names"

// Antigravity writes its own date and environment, so OpenCode's would repeat them.
const SUPPLIED = new Set(["core/date", "core/environment"])

export async function register(ctx: Plugin.Context, providerID: string) {
  for (const kind of ["context", "generate", "compaction"] as const)
    await ctx.session.hook(
      kind,
      async (event) => {
        const agent = await ctx.agent.get({ agentID: event.agent })
        // Read the role from the resolved agent, not by guessing which prompt text is a built-in.
        event.options[AGENT_OPTION] = agent.data.system ?? ""
        event.options[INSTRUCTIONS_OPTION] = instructions(event.system)
      },
      { providerID },
    )
}

// The first part is OpenCode's own prompt, which Antigravity's prompt replaces.
export function instructions(system: readonly { readonly text: string; readonly metadata?: unknown }[]) {
  return system
    .slice(1)
    .flatMap((part) => {
      const sources = record(record(part.metadata).experimental).instructions
      if (!Array.isArray(sources)) return [part.text]
      return sources.flatMap((source) =>
        typeof source?.text === "string" && !SUPPLIED.has(source.key) ? [source.text as string] : [],
      )
    })
    .filter(Boolean)
    .join("\n\n")
}
