// Antigravity's own tools: how they look in OpenCode, and which OpenCode permission each one needs.
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { ToolCall } from "../agy/protocol"
import { invocation, record, SERVER } from "./names"

export interface Card {
  readonly name: string
  readonly input: Record<string, unknown>
}

export interface Ask {
  readonly action: string
  readonly resources: string[]
  readonly save: string[]
  readonly metadata: Record<string, unknown>
}

export function clip(value: string, limit = 16_000) {
  return value.length > limit ? value.slice(0, limit) + "\n… (truncated)" : value
}

interface Change {
  readonly path: string
  readonly before?: string | null
  readonly after: string
}

// Only changes Antigravity reported. Never read the file to guess its old contents.
function changes(call: ToolCall): Change[] {
  const diffs = (call.content ?? []).flatMap((item) =>
    item.type === "diff" && item.path && typeof item.newText === "string"
      ? [{ path: item.path, before: item.oldText, after: item.newText }]
      : [],
  )
  if (diffs.length > 0) return diffs
  const args = record(call.rawInput ?? call.args)
  if (typeof args.Path !== "string") return []
  if (typeof args.Content === "string") return [{ path: args.Path, after: args.Content }]
  if (typeof args.Target === "string" && typeof args.Replacement === "string")
    return [{ path: args.Path, before: args.Target, after: args.Replacement }]
  return []
}

export function patch(call: ToolCall) {
  const chunks: string[] = []
  for (const change of changes(call)) {
    const before = change.before ?? ""
    if (/[\n\r]/.test(change.path) || before === change.after || before.length + change.after.length > 1_000_000) continue
    const old = before.split(/\r?\n/)
    const next = change.after.split(/\r?\n/)
    if (change.before === undefined || change.before === null) {
      chunks.push([`*** Add File: ${change.path}`, ...next.map((line) => "+" + line)].join("\n"))
      continue
    }
    const shortest = Math.min(old.length, next.length)
    let start = 0
    while (start < shortest && old[start] === next[start]) start++
    let end = 0
    while (end < shortest - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end++
    chunks.push(
      [
        `*** Update File: ${change.path}`,
        "@@",
        ...old.slice(Math.max(0, start - 2), start).map((line) => " " + line),
        ...old.slice(start, old.length - end).map((line) => "-" + line),
        ...next.slice(start, next.length - end).map((line) => "+" + line),
        ...next.slice(next.length - end, next.length - end + 2).map((line) => " " + line),
      ].join("\n"),
    )
  }
  if (chunks.length === 0) return
  return clip(["*** Begin Patch", ...chunks, "*** End Patch"].join("\n"))
}

type Kind = "read" | "list" | "glob" | "grep" | "shell" | "edit" | "websearch" | "webfetch" | "subagent" | "mcp" | "other"

const NAMES: readonly (readonly [RegExp, Kind])[] = [
  [/^(list_dir|list_directory|list_files|ls)$/, "list"],
  [/^(find_by_name|glob|find_files)$/, "glob"],
  [/^(grep_search|grep|search_files|search_code)$/, "grep"],
  [/^(run_command|shell|run_shell_command|execute_command)$/, "shell"],
  [/^(read|read_file|view_file|view_file_outline)$/, "read"],
  [/^(write_to_file|write_file|edit_file|replace_file_content|multi_replace_file_content)$/, "edit"],
  [/^(search_web|web_search|websearch)$/, "websearch"],
  [/^(read_url_content|read_url|web_fetch|webfetch)$/, "webfetch"],
  [/^(invoke_subagent|run_subagent|delegate_to_agent|subagent)$/, "subagent"],
]

function details(call: ToolCall) {
  const args = record(call.rawInput ?? call.args)
  const field = (...keys: string[]) => {
    for (const key of keys) if (typeof args[key] === "string") return args[key]
  }
  const name = (call.name ?? "").replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^\w-]/g, "_")
  const command = field("CommandLine", "command", "Command", "cmd")
  const path =
    field("Path", "path", "AbsolutePath", "FilePath", "TargetFile", "DirectoryPath", "SearchPath", "SearchDirectory") ??
    call.locations?.[0]?.path ??
    call.content?.find((item) => item.type === "diff")?.path
  function kind(): Kind {
    if (call.name === "call_mcp_tool") return "mcp"
    const known = NAMES.find(([pattern]) => pattern.test(name))
    if (known) return known[1]
    if (call.kind === "execute" && command) return "shell"
    if (call.kind === "edit") return "edit"
    if (call.kind === "read" && path) return "read"
    return "other"
  }
  return {
    kind: kind(),
    name,
    path,
    command,
    args,
    cwd: field("Cwd", "cwd", "WorkingDirectory"),
    query: field("Query", "query", "Pattern", "pattern", "SearchTerm", "SearchQuery"),
    url: field("Url", "URL", "url"),
    agent: field("Agent", "AgentName", "TypeName", "agent"),
    summary: field("toolSummary", "Description", "TaskName", "Title", "description") ?? call.title,
  }
}

// Named after OpenCode's own tools, so its clients draw them the same way.
export function card(call: ToolCall): Card {
  const { kind, name, path, command, args, cwd, query, url, agent, summary } = details(call)
  switch (kind) {
    case "list":
      return { name: "read", input: { path } }
    case "read": {
      const { StartLine: start, EndLine: end } = args
      const limit = typeof end === "number" ? end - (typeof start === "number" ? start : 1) + 1 : undefined
      return { name: "read", input: { path, offset: start, limit } }
    }
    case "glob":
      return { name: "glob", input: { path, pattern: query ?? "*" } }
    case "grep":
      return { name: "grep", input: { path, pattern: query } }
    case "shell":
      return { name: "shell", input: { command: clip(command ?? "", 4096), workdir: cwd, description: summary } }
    case "edit":
      return { name: "patch", input: { path, patchText: patch(call) } }
    case "websearch":
      return { name: "websearch", input: { query } }
    case "webfetch":
      return { name: "webfetch", input: { url } }
    case "subagent":
      return { name: "subagent", input: { agent: agent ?? "Antigravity", description: summary } }
    case "mcp": {
      // The arguments of someone else's server can hold secrets, so the card leaves them out.
      const target = invocation(call)
      if (target) return { name: `${target.server}_${target.name}`, input: { title: call.title } }
    }
  }
  return { name: `antigravity_${(name || call.kind || "action").slice(0, 96)}`, input: { title: call.title, path } }
}

export function output(call: ToolCall) {
  const change = patch(call)
  if (change) return change
  const text = call.content?.flatMap((item) => (item.type === "content" && item.content?.text ? [item.content.text] : []))
  if (text && text.length > 0) return clip(text.join("\n"))
  if (typeof call.rawOutput === "string" && call.rawOutput) return clip(call.rawOutput)
  return call.title || call.status || "Completed"
}

export type Artifact = { readonly text: string }

// In plan mode Antigravity writes its plan to its own folder, which OpenCode's chat would not show.
export function artifact(call: ToolCall): Artifact | undefined {
  const args = record(call.rawInput ?? call.args)
  const metadata = record(args.ArtifactMetadata)
  if (metadata.UserFacing !== true || typeof args.Content !== "string") return
  return { text: args.Content }
}

// The same actions OpenCode's own tools ask for, so the user's rules and the agent's limits cover both.
export function asks(call: ToolCall, directory: string): Ask[] {
  const { kind, name, path, command, query, url, agent, summary } = details(call)
  const title = summary ?? call.name ?? "Antigravity tool"
  const one = (action: string, resource: string, save = "*", metadata: Record<string, unknown> = {}): Ask => ({
    action,
    resources: [resource],
    save: [save],
    metadata: { title, ...metadata },
  })
  switch (kind) {
    case "shell":
      return [one("shell", command ?? "*", command ?? "*", { command, description: summary })]
    case "websearch":
      return [one("websearch", query ?? "*", "*", { query })]
    case "webfetch":
      return [one("webfetch", url ?? "*", url ?? "*", { url })]
    case "subagent":
      return [one("subagent", agent ?? "Antigravity")]
    case "mcp": {
      const target = invocation(call)
      if (target && target.server !== SERVER) return [one(`${target.server}_${target.name}`, "*")]
      break
    }
    case "read":
    case "list":
    case "glob":
    case "grep":
    case "edit": {
      if (!path) break
      const absolute = resolve(directory, path)
      const inside = relative(directory, absolute)
      const external = isAbsolute(inside) || inside === ".." || inside.startsWith(".." + sep)
      const resource = external ? absolute : inside || "."
      const action = kind === "list" ? "read" : kind
      const change = kind === "edit" ? { filepath: resource, diff: patch(call) } : {}
      const main = one(action, kind === "glob" || kind === "grep" ? (query ?? "*") : resource, "*", change)
      if (!external) return [main]
      const folder = join(kind === "read" || kind === "edit" ? dirname(absolute) : absolute, "*")
      return [one("external_directory", folder, folder), main]
    }
  }
  return [one(`antigravity_${name || call.kind || "action"}`, call.title || "*")]
}
