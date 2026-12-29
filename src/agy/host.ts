import type { Interface as Cli } from "./cli"
import { connect, type Connection } from "./connection"
import { record } from "../tools/names"
import type { Initialized, PermissionRequest, Update } from "./protocol"

export const START_MS = 60_000
export const HOST_IDLE_MS = 60 * 60_000

export interface Listener {
  readonly busy: () => boolean
  readonly update: (update: Update) => void
  readonly permission: (request: PermissionRequest) => Promise<unknown>
  readonly closed: (error: Error) => void
}

export interface Backend {
  readonly rpc: Connection
  readonly listeners: Map<string, Listener>
  retired: boolean
}

export type Host = ReturnType<typeof make>

// One `agy acp` process for every session of a project. Antigravity signs in when its first conversation opens, which
// takes seconds. After that, opening or resuming one takes milliseconds.
export function make(options: {
  readonly cli: Cli
  readonly version: string
  readonly directory: string
  readonly idleMs?: number
}) {
  let current: Promise<Backend> | undefined
  let idle: ReturnType<typeof setTimeout> | undefined
  let operations = 0
  const draining = new Set<Backend>()
  let starts = 0
  let startupMs = 0
  let version: string | undefined

  const busy = (backend: Backend) => [...backend.listeners.values()].some((listener) => listener.busy())

  async function start(closed: () => void): Promise<Backend> {
    const since = performance.now()
    const executable = options.cli.which()
    if (!executable) throw new Error("Install the Antigravity CLI and run `agy login` first")
    const listeners = new Map<string, Listener>()
    const rpc = connect(options.cli.spawn(executable, ["acp"], options.directory), {
      notify(method, params) {
        const { sessionId, update } = record(params)
        if (method !== "session/update" || typeof sessionId !== "string") return
        const event = record(update)
        if (typeof event.sessionUpdate !== "string") return
        if (event.sessionUpdate.startsWith("tool_call") && typeof event.toolCallId !== "string") return
        if (event.sessionUpdate === "plan" && !Array.isArray(event.entries)) return
        listeners.get(sessionId)?.update(event as unknown as Update)
      },
      async request(method, params) {
        if (method !== "session/request_permission") throw new Error(`Unsupported request: ${method}`)
        const request = record(params)
        if (
          typeof request.sessionId !== "string" ||
          !Array.isArray(request.options) ||
          typeof record(request.toolCall).toolCallId !== "string"
        )
          return { outcome: { outcome: "cancelled" } }
        return (
          listeners.get(request.sessionId)?.permission(request as unknown as PermissionRequest) ?? {
            outcome: { outcome: "cancelled" },
          }
        )
      },
      closed(error) {
        closed()
        for (const listener of listeners.values()) listener.closed(error)
        listeners.clear()
      },
    })
    try {
      const init = await rpc.request<Initialized>(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "opencode-antigravity-agent", version: options.version },
        },
        START_MS,
      )
      const can = init?.agentCapabilities
      if (
        init?.protocolVersion !== 1 ||
        !can?.mcpCapabilities?.http ||
        !can.sessionCapabilities?.resume ||
        !can.sessionCapabilities.fork
      )
        throw new Error("This Antigravity CLI is too old for OpenCode. Run `agy update`.")
      starts++
      startupMs = Math.round(performance.now() - since)
      version = init.agentInfo?.version
      return { rpc, listeners, retired: false }
    } catch (error) {
      await rpc.stop()
      throw error
    }
  }

  function launch() {
    // An old process may exit after its replacement started, so it only ever clears itself.
    const forget = () => {
      if (current === mine) current = undefined
    }
    const mine: Promise<Backend> = start(() => forget())
    mine.catch(forget)
    return mine
  }

  async function stop() {
    clearTimeout(idle)
    const stopping = current
    current = undefined
    const backend = await stopping?.catch(() => undefined)
    await Promise.all([backend, ...draining].map((item) => item?.rpc.stop()))
    draining.clear()
  }

  async function settle(timer: ReturnType<typeof setTimeout>) {
    const checked = current
    const backend = await checked?.catch(() => undefined)
    if (idle === timer && !operations && current === checked && backend && !busy(backend)) {
      backend.retired = true
      current = undefined
      await backend.rpc.stop()
    }
  }

  function touch() {
    for (const backend of draining) {
      if (busy(backend)) continue
      draining.delete(backend)
      void backend.rpc.stop()
    }
    if (!current || operations) return
    clearTimeout(idle)
    const timer = setTimeout(async () => {
      await settle(timer)
      if (idle === timer && current) touch()
    }, options.idleMs ?? HOST_IDLE_MS)
    idle = timer
    idle.unref?.()
  }

  // Before session/new or session/resume returns there is no listener to report a busy turn.
  async function withActivity<T>(run: () => Promise<T>): Promise<T> {
    operations++
    clearTimeout(idle)
    idle = undefined
    try {
      return await run()
    } finally {
      operations--
      touch()
    }
  }

  async function get(): Promise<Backend> {
    current ??= launch()
    touch()
    return current
  }

  return {
    get,
    withActivity,
    touch,
    stop,
    stats: () => ({ starts, startupMs, version, running: !!current, draining: draining.size }),
    // Signs in ahead of the first message. Resuming a conversation that does not exist does that and saves nothing.
    async warm() {
      if (current) return
      await withActivity(async () => {
        const { rpc } = await get()
        await rpc
          .request(
            "session/resume",
            { sessionId: "00000000-0000-4000-8000-000000000000", cwd: options.directory, mcpServers: [] },
            START_MS,
          )
          .catch(() => {})
      })
    },
    // The account changed or a conversation is stuck. Other sessions finish their turns first.
    async recycle(expected?: Backend) {
      const previous = current
      if (expected && ((await previous?.catch(() => undefined)) !== expected || previous !== current)) return
      current = undefined
      clearTimeout(idle)
      const backend = await previous?.catch(() => undefined)
      if (!backend) return
      backend.retired = true
      draining.add(backend)
      touch()
    },
  }
}
