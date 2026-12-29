const modes = ["default", "accept-edits", "auto", "plan"]
const efforts = ["none", "low", "medium", "high", "xhigh", "max"]
const keys = new Set([
  "executable",
  "modes",
  "efforts",
  "aliases",
  "debug",
  "imageGeneration",
  "warmup",
  "sessionIdleMinutes",
  "processIdleMinutes",
  "promptInactivityMinutes",
  "quotaWarningPercent",
  "inputs",
])

export type Input = "text" | "image" | "pdf" | "audio" | "video"
const types: Input[] = ["text", "image", "pdf", "audio", "video"]

export function config(options: Record<string, unknown>) {
  function invalid(key: string): never {
    throw new Error(`Invalid Antigravity option: ${key}`)
  }
  for (const key of Object.keys(options)) if (!keys.has(key)) invalid(key)
  function map(key: string) {
    const value = options[key]
    if (value === undefined) return []
    if (!value || typeof value !== "object" || Array.isArray(value)) invalid(key)
    return Object.entries(value)
  }
  function strings(key: string, allowed?: string[]): Record<string, string> {
    const result: Record<string, string> = Object.create(null)
    for (const [name, value] of map(key)) {
      if (
        !/^[\w.-]+$/.test(name) ||
        typeof value !== "string" ||
        !(allowed ? allowed.includes(value) : /^[\w.-]+$/.test(value))
      )
        invalid(`${key}.${name}`)
      result[name] = value
    }
    return result
  }
  function number(key: string, fallback: number, max = 1440, min = 0) {
    const value = options[key] === undefined ? fallback : options[key]
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) invalid(key)
    return value
  }
  const inputs: Record<string, Input[]> = Object.create(null)
  for (const [model, value] of map("inputs")) {
    if (!Array.isArray(value) || !value.every((v) => types.includes(v))) invalid(`inputs.${model}`)
    inputs[model] = [...new Set<Input>(["text", ...value])]
  }
  const warmup = options.warmup ?? "adaptive"
  if (!["adaptive", "always", "off"].includes(String(warmup)) || typeof warmup !== "string") invalid("warmup")
  const executable = options.executable
  if (executable !== undefined && (typeof executable !== "string" || !executable.trim() || executable.includes("\0")))
    invalid("executable")
  if (options.debug !== undefined && typeof options.debug !== "boolean") invalid("debug")
  if (options.imageGeneration !== undefined && typeof options.imageGeneration !== "boolean") invalid("imageGeneration")
  const mode = strings("modes", modes)
  mode.plan ??= "plan"
  return {
    executable,
    warmup,
    modes: mode,
    efforts: strings("efforts", efforts),
    aliases: strings("aliases"),
    inputs,
    debug: options.debug === true,
    imageGeneration: options.imageGeneration !== false,
    quotaWarningPercent: number("quotaWarningPercent", 10, 100),
    hostIdleMs: number("processIdleMinutes", 60, 1440, 0.1) * 60_000,
    idleMs: number("sessionIdleMinutes", 30, 1440, 0.1) * 60_000,
    inactivityMs: number("promptInactivityMinutes", 5) * 60_000,
  }
}
export type Config = ReturnType<typeof config>
