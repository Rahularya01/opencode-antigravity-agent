import { PREFIX } from "../tools/names"

export const AGENT_OPTION = "antigravityRole"
export const INSTRUCTIONS_OPTION = "antigravityInstructions"

const runtime =
  "<runtime_info>You are running in OpenCode through the Antigravity CLI. Mention this only when asked.</runtime_info>"

const tools = `# OpenCode tools
Tools whose names start with \`${PREFIX}\` run inside OpenCode, where the user sees them and their permission rules apply. When one of them and a built-in tool can both do a job, use the \`${PREFIX}\` one, including for files, shell commands, search, subagents, skills and questions. Where the instructions below name a tool, they mean the \`${PREFIX}\` tool with that name.`

// Added after Antigravity's own system prompt, which stays as it is.
export function make(input: { readonly role?: string; readonly instructions?: string; readonly tools: boolean }) {
  const blocks = [runtime]
  if (input.tools) blocks.push(tools)
  if (input.role) blocks.push("# Agent role (from OpenCode)\n" + input.role)
  if (input.instructions) blocks.push(input.instructions)
  return blocks.join("\n\n")
}
