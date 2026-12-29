import type { Sessions } from "./sessions"

type Run = Sessions["run"]

interface Slot {
  run?: Run
  loaded: PromiseWithResolvers<void>
  closing: Promise<unknown>
}

export const RELOAD_MS = 15_000

// OpenCode caches a model for as long as a project is open, but reloads this plugin whenever its files or the plugins
// before it in the config change. A cached model therefore finds the loaded plugin here instead of holding on to the one
// that created it. The map is global because a reload can also load this file again.
const KEY = Symbol.for("opencode-antigravity-agent.current")
const registry = globalThis as { [KEY]?: Map<string, Slot> }
registry[KEY] ??= new Map()
const slots = registry[KEY]

function slotFor(project: string) {
  const slot = slots.get(project) ?? { loaded: Promise.withResolvers<void>(), closing: Promise.resolve() }
  slots.set(project, slot)
  return slot
}

// Returns how to unload it again.
export function load(project: string, run: Run) {
  const slot = slotFor(project)
  slot.run = run
  slot.loaded.resolve()
  return (close: () => Promise<void>) => {
    if (slot.run === run) {
      slot.run = undefined
      slot.loaded = Promise.withResolvers()
    }
    const closing = close()
    slot.closing = Promise.allSettled([slot.closing, closing]).then(() => undefined)
    return closing
  }
}

export async function run(project: string, request: Parameters<Run>[0], signal: AbortSignal, timeout = RELOAD_MS) {
  signal.throwIfAborted()
  const slot = slotFor(project)
  if (!slot.run) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = Promise.withResolvers<never>()
    const abort = () => stop.reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    timer = setTimeout(() => stop.reject(new Error("The Antigravity Agent plugin is not loaded")), timeout)
    try {
      await Promise.race([slot.loaded.promise, stop.promise])
    } finally {
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
    }
  }
  // Two processes must not hold the same conversation.
  await slot.closing
  signal.throwIfAborted()
  if (!slot.run) throw new Error("The Antigravity Agent plugin is not loaded")
  return slot.run(request, signal)
}
