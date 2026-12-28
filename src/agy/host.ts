import type { Interface as Cli } from "./cli"
import { connect, type Connection } from "./connection"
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
  let stale = false

  const busy = (backend: Backend) => [...backend.listeners.values()].some((listener) => listener.busy())

  async function start(closed: () => void): Promise<Backend> {
    const executable = options.cli.which()
    if (!executable) throw new Error("Install the Antigravity CLI and run `agy login` first")
    const listeners = new Map<string, Listener>()
    const rpc = connect(options.cli.spawn(executable, ["acp"], options.directory), {
      notify(method, params) {
        if (method === "session/update" && params?.update) listeners.get(params.sessionId)?.update(params.update)
      },
      async request(method, params) {
        if (method !== "session/request_permission") throw new Error(`Unsupported request: ${method}`)
        return listeners.get(params.sessionId)?.permission(params) ?? { outcome: { outcome: "cancelled" } }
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
      const can = init.agentCapabilities
      if (
        init.protocolVersion !== 1 ||
        !can?.mcpCapabilities?.http ||
        !can.sessionCapabilities?.resume ||
        !can.sessionCapabilities.fork
      )
        throw new Error("This Antigravity CLI is too old for OpenCode. Run `agy update`.")
      return { rpc, listeners }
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
    stale = false
    const backend = await stopping?.catch(() => undefined)
    await backend?.rpc.stop()
  }

  async function settle() {
    const checked = current
    const backend = await checked?.catch(() => undefined)
    if (current === checked && !(backend && busy(backend))) await stop()
  }

  function touch() {
    if (stale) return void settle()
    clearTimeout(idle)
    idle = setTimeout(async () => {
      await settle()
      if (current) touch()
    }, options.idleMs ?? HOST_IDLE_MS)
    idle.unref?.()
  }

  async function get(): Promise<Backend> {
    if (stale) await settle()
    current ??= launch()
    touch()
    return current
  }

  return {
    get,
    touch,
    stop,
    // Signs in ahead of the first message. Resuming a conversation that does not exist does that and saves nothing.
    async warm() {
      if (current) return
      const { rpc } = await get()
      await rpc
        .request(
          "session/resume",
          { sessionId: "00000000-0000-4000-8000-000000000000", cwd: options.directory, mcpServers: [] },
          START_MS,
        )
        .catch(() => {})
    },
    // The account changed or a conversation is stuck. Other sessions finish their turns first.
    async recycle() {
      if (!current) return
      stale = true
      await settle()
    },
  }
}
