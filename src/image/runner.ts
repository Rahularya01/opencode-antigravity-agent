import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { rm } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import type { Interface as Cli } from "../agy/cli"
import type { Host } from "../agy/host"
import type { ConfigOption, ContentBlock, ToolCall } from "../agy/protocol"
import { start as startSession, type Permission } from "../agy/session"
import { record } from "../tools/names"
import { AntigravityImageError, MAX_BYTES, sniff, type ImageBackend, type ImageRequest } from "./bridge"

const DEFAULT_TIMEOUT_MS = 5 * 60_000
const PREFERRED_MODELS = ["gemini-helium", "gemini-4-hydrogen", "gemini-4-neon"]
const SESSION_ID_RE = /^[a-zA-Z0-9][\w-]+$/
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i

const SYSTEM_PROMPT = [
  "You are an image generation helper.",
  'Invoke the built-in image-generator subagent once using invoke_subagent with TypeName "image-generator" to create or edit the requested image using all supplied references.',
  "Wait for image-generator to finish, then reply with only the exact saved image file path or a brief reason if generation failed.",
  "Do not run shell commands, edit files, or invoke any other tool.",
].join(" ")

export interface RunnerDependencies {
  readonly host: Host
  readonly cli: Cli
  readonly directory: string
  readonly ready: () => Promise<void>
  readonly timeoutMs?: number
  readonly brainRoot?: string
}

function isImageGenerator(tool: ToolCall) {
  if (tool.name !== "invoke_subagent") return false
  const args = record(tool.rawInput ?? tool.args)
  return args.TypeName === "image-generator"
}

function pickModel(options: readonly ConfigOption[]) {
  const models = options.find((item) => item.id === "model")
  if (!models?.options?.length) return undefined
  for (const candidate of PREFERRED_MODELS) {
    if (models.options.some((item) => item.value === candidate)) return candidate
  }
  return models.currentValue || models.options[0]?.value
}

function pickEffort(options: readonly ConfigOption[]) {
  const levels = options.find((item) => item.id === "thought_level")
  if (!levels?.options?.length) return undefined
  return levels.options.some((item) => item.value === "low") ? "low" : undefined
}

function isInside(root: string, file: string) {
  const rel = relative(root, file)
  return Boolean(rel) && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)
}

function readValidImage(file: string): Buffer | undefined {
  try {
    const stat = statSync(file)
    if (!stat.isFile() || stat.size < 12 || stat.size > MAX_BYTES) return undefined
    const bytes = readFileSync(file)
    return sniff(bytes) ? bytes : undefined
  } catch {
    return undefined
  }
}

function findGeneratedImage(sessionDir: string, replyText: string): Buffer | undefined {
  const resolvedDir = resolve(sessionDir)
  // Primary: newest valid image file written directly into the session's top-level brain directory.
  // Uploaded references live under `.user_uploaded/`, so scanning top-level files avoids input echoes.
  if (existsSync(resolvedDir)) {
    const candidates: { file: string; mtimeMs: number }[] = []
    for (const entry of readdirSync(resolvedDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith(".")) continue
      const file = join(resolvedDir, entry.name)
      try {
        const stat = statSync(file)
        if (stat.size >= 12 && stat.size <= MAX_BYTES && (IMAGE_EXT_RE.test(entry.name) || readValidImage(file)))
          candidates.push({ file, mtimeMs: stat.mtimeMs })
      } catch {
        // Ignore transient entries.
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const candidate of candidates) {
      const bytes = readValidImage(candidate.file)
      if (bytes) return bytes
    }
  }

  // Fallback: path mentioned in the final assistant reply, strictly confined inside sessionDir (and never `.user_uploaded`).
  const matches = replyText.match(/(?:\/|[A-Za-z]:[\\/])[^\s"'`<>|]+\.(?:png|jpe?g|webp)/gi) ?? []
  for (const match of matches) {
    const candidate = resolve(match)
    if (!isInside(resolvedDir, candidate)) continue
    const parts = relative(resolvedDir, candidate).split(sep)
    if (parts.some((part) => part === ".user_uploaded" || part === ".system_generated")) continue
    const bytes = readValidImage(candidate)
    if (bytes) return bytes
  }
  return undefined
}

function classifyFailure(replyText: string): string {
  if (/503|capacity|overloaded|unavailable/i.test(replyText))
    return "Antigravity image generation is temporarily at capacity. Try again shortly."
  if (/quota|rate.?limit|resource.?exhausted/i.test(replyText))
    return "Antigravity quota limit reached. Check `/antigravity-usage`."
  if (/policy|safety|blocked|refus|prohibit|violat/i.test(replyText))
    return "Antigravity declined the image request due to content policy."
  if (/unauthenticated|unauthorized|signed out|login/i.test(replyText))
    return "Antigravity CLI is signed out. Run `agy login` in a terminal."
  return "Antigravity did not produce an image."
}

function buildPrompt(request: ImageRequest): ContentBlock[] {
  const blocks: ContentBlock[] = request.references.map((ref) => ({
    type: "image",
    mimeType: ref.mimeType,
    data: ref.data,
  }))
  const lines = [request.prompt]
  if (request.size && request.size !== "auto") lines.push(`Requested dimensions: ${request.size}`)
  if (request.references.length > 0)
    lines.push(
      `Edit or combine using all ${request.references.length} attached reference image${request.references.length === 1 ? "" : "s"} via image-generator.`,
    )
  blocks.push({ type: "text", text: lines.join("\n") })
  return blocks
}

export function make(deps: RunnerDependencies): ImageBackend {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS

  return async function generate(request: ImageRequest, signal: AbortSignal): Promise<Buffer> {
    try {
      await deps.ready()
    } catch (error) {
      throw new AntigravityImageError(error instanceof Error ? error.message : "Antigravity CLI is not ready.")
    }

    const cli = deps.cli.snapshot?.() ?? deps.cli
    const brainRoot = deps.brainRoot ?? join(cli.home ?? homedir(), ".gemini", "antigravity-cli", "brain")
    const deadline = AbortSignal.timeout(timeoutMs)
    const combined = AbortSignal.any([signal, deadline])
    combined.throwIfAborted()

    const session = await startSession({
      host: deps.host,
      directory: deps.directory,
      source: { type: "new" },
      servers: [],
      system: SYSTEM_PROMPT,
      permission: async (tool): Promise<Permission> => (isImageGenerator(tool) ? "allow" : "deny"),
      title: () => {},
      inactivityMs: timeoutMs,
    })

    let replyText = ""
    try {
      const options = session.options()
      const model = pickModel(options)
      const effort = pickEffort(options)
      if (model) await session.configure({ model, effort, mode: "default" })

      session.begin(buildPrompt(request))
      while (true) {
        const event = await session.next(combined)
        if (event.type === "update" && event.update.sessionUpdate === "agent_message_chunk")
          replyText += event.update.content?.text ?? ""
        if (event.type === "end") break
      }

      if (!SESSION_ID_RE.test(session.id))
        throw new AntigravityImageError("Antigravity returned an invalid session ID.")
      const bytes = findGeneratedImage(join(brainRoot, session.id), replyText)
      if (!bytes) throw new AntigravityImageError(classifyFailure(replyText))
      return bytes
    } catch (error) {
      if (deadline.aborted && !signal.aborted)
        throw new AntigravityImageError("Antigravity image generation timed out. Try again.")
      if (signal.aborted) throw new AntigravityImageError("Antigravity image request was cancelled.")
      if (error instanceof AntigravityImageError) throw error
      const detail = error instanceof Error ? error.message : String(error)
      throw new AntigravityImageError(classifyFailure(detail))
    } finally {
      await session.stop().catch(() => {})
      if (SESSION_ID_RE.test(session.id)) {
        const executable = cli.which()
        if (executable) await cli.run(executable, ["conversations", "clean", "--yes", session.id]).catch(() => {})
        await rm(join(brainRoot, session.id), { recursive: true, force: true }).catch(() => {})
      }
    }
  }
}
