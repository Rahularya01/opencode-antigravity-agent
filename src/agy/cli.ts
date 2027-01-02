import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { accessSync, constants, statSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { promisify } from "node:util"

export interface CatalogModel {
  readonly id: string
  readonly name: string
  readonly efforts: readonly string[]
  readonly contextWindow?: number
}

export interface Limit {
  readonly group: string
  readonly window: string
  readonly remaining: string
  readonly resets?: string
}

// Everything that reaches outside OpenCode. Tests swap it for a fake `agy`.
export interface Interface {
  readonly selectProfile?: (profile: string) => void
  readonly snapshot?: () => Interface
  readonly home?: string
  readonly which: () => string | undefined
  readonly spawn: (executable: string, args: readonly string[], cwd: string) => ChildProcessWithoutNullStreams
  readonly run: (executable: string, args: readonly string[], signal?: AbortSignal) => Promise<string>
}

function find(configured?: string) {
  const name = process.platform === "win32" ? "agy.exe" : "agy"
  // A background service often starts without the shell's PATH, so the usual install folders are checked too.
  const folders = [
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
    join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "agy", "bin")] : []),
  ]
  const candidates = configured ? [resolve(configured)] : folders.map((folder) => resolve(folder, name))
  return candidates.find((file) => {
    try {
      accessSync(file, constants.X_OK)
      return statSync(file).isFile()
    } catch {
      return false
    }
  })
}

function instance(configured: string | undefined, home: string): Interface {
  const env = home === homedir() ? process.env : { ...process.env, HOME: home }
  return {
    home,
    which: () => find(configured || process.env.OPENCODE_AGY_PATH),
    spawn: (executable, args, cwd) => spawn(executable, args, { cwd, env, windowsHide: true, stdio: "pipe" }),
    run: async (executable, args, signal) => {
      const result = await promisify(execFile)(executable, args, {
        signal,
        windowsHide: true,
        timeout: 30_000,
        encoding: "utf8",
        cwd: home,
        env,
      })
      return result.stdout
    },
  }
}

export const PROFILE = /^[a-zA-Z0-9_-]{1,64}$/

export function profileCli(configured: string | undefined, profile: string) {
  if (!PROFILE.test(profile)) throw new Error("Invalid Antigravity profile")
  return instance(configured, profile === "default" ? homedir() : join(homedir(), ".agy-profiles", profile))
}

export function real(configured?: string): Interface {
  let current = instance(configured, homedir())
  return {
    which: current.which,
    snapshot: () => current,
    selectProfile(profile) {
      current = profileCli(configured, profile)
    },
    spawn: (...args) => current.spawn(...args),
    run: (...args) => current.run(...args),
  }
}

const EFFORT = /-(none|low|medium|high|xhigh|max)$/

// `agy models` prints one `slug<TAB>label` row per effort. OpenCode shows one model with effort variants.
export function parseModels(text: string): CatalogModel[] {
  const models = new Map<string, { id: string; name: string; efforts: string[] }>()
  for (const line of text.split(/\r?\n/)) {
    const match = /^([\w.-]+)\t(.+)$/.exec(line)
    if (!match) continue
    const [, slug, label] = match as unknown as [string, string, string]
    const effort = EFFORT.exec(slug)?.[1]
    const id = effort ? slug.slice(0, -effort.length - 1) : slug
    const name = effort ? label.replace(/ \([^()]+\)$/, "") : label
    const model = models.get(id) ?? { id, name, efforts: [] }
    if (effort && !model.efforts.includes(effort)) model.efforts.push(effort)
    models.set(id, model)
  }
  const order = ["none", "low", "medium", "high", "xhigh", "max"]
  for (const model of models.values()) model.efforts.sort((a, b) => order.indexOf(a) - order.indexOf(b))
  return [...models.values()]
}

export function parseUsage(text: string): Limit[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const [group, window, remaining, resets] = line.split("\t").map((field) => field.trim())
    if (!group || !window || !remaining) return []
    return [{ group, window: window.replace(/ Remaining$/, ""), remaining, ...(resets ? { resets } : {}) }]
  })
}
