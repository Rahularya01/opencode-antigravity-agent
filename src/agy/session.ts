import { RpcError } from "./connection"
import { START_MS, type Host } from "./host"
import type {
  ConfigOption,
  ContentBlock,
  McpServer,
  PermissionRequest,
  PromptResult,
  SessionInfo,
  ToolCall,
  Update,
} from "./protocol"

const DRAIN_MS = 10_000

export type Source =
  | { readonly type: "new" }
  | { readonly type: "resume"; readonly id: string }
  | { readonly type: "fork"; readonly id: string; readonly messageID: string }

export type Event =
  | { readonly type: "update"; readonly update: Update }
  // OpenCode has to run at least one tool before the turn can go on.
  | { readonly type: "tools" }
  | { readonly type: "end"; readonly result: PromptResult }

export type Permission = "allow" | "deny" | "cancel"

export interface Options {
  readonly host: Host
  readonly directory: string
  readonly source: Source
  readonly servers: readonly McpServer[]
  readonly system: string
  readonly permission: (tool: ToolCall) => Promise<Permission>
  readonly title: (title: string) => void
  readonly inactivityMs?: number
}

export interface Settings {
  readonly model: string
  readonly effort?: string
  readonly mode: string
}

interface Turn {
  permissions: number
  readonly events: Event[]
  readonly drained: PromiseWithResolvers<void>
  // A message sent during a turn is a second prompt. Antigravity ends the first one at once and goes on with the last.
  prompts: number
  response?: Promise<void>
  finished: boolean
  failure?: Error
  wake?: () => void
}

export type Session = Awaited<ReturnType<typeof start>>

// One Antigravity conversation in the project's shared process.
export async function start(options: Options) {
  const { directory: cwd, source, host } = options
  const backend = await host.get()
  const { rpc, listeners } = backend
  let timeout: ReturnType<typeof setTimeout> | undefined
  function watch() {
    clearTimeout(timeout)
    if (!turn?.wake || turn.permissions || !options.inactivityMs) return
    timeout = setTimeout(() => {
      if (!turn?.wake) return
      turn.failure = new Error(
        "Antigravity stopped responding. The turn was cancelled. Use /antigravity-restart if this persists.",
      )
      turn.wake()
    }, options.inactivityMs)
  }
  let turn: Turn | undefined
  let ended = false

  function finish(active: Turn, failure?: Error) {
    if (active.finished) return
    active.finished = true
    active.failure = failure
    active.drained.resolve()
    active.wake?.()
    host.touch()
  }

  const push = (event: Event) => {
    if (!turn || turn.finished) return
    turn.events.push(event)
    turn.wake?.()
  }

  async function open() {
    const input = {
      cwd,
      mcpServers: options.servers,
      _meta: { antigravity: { systemPrompt: { append: options.system } } },
    }
    const request = (method: string, extra: object = {}) =>
      rpc.request<SessionInfo>(method, { ...input, ...extra }, START_MS).catch((error) => {
        // No answer means the process is stuck, so the next attempt gets a new one.
        if (!(error instanceof RpcError)) void host.recycle(backend)
        throw error
      })
    if (source.type === "new") return { info: await request("session/new"), restored: true }
    try {
      if (source.type === "resume") {
        const info = await request("session/resume", { sessionId: source.id })
        return { info: { ...info, sessionId: source.id }, restored: true }
      }
      const _meta = { ...input._meta, jetbrains: { air: { fork: { messageId: source.messageID } } } }
      return { info: await request("session/fork", { sessionId: source.id, _meta }), restored: true }
    } catch (error) {
      // The conversation is gone or cannot be copied, so OpenCode's history starts a new one.
      if (
        !(error instanceof RpcError) ||
        /quota|unauthenticated|unauthorized|rate.?limit|credential|resource.?exhausted/i.test(error.message)
      )
        throw error
      return { info: await request("session/new"), restored: false }
    }
  }

  const opened = await open()
  if (typeof opened.info?.sessionId !== "string" || !opened.info.sessionId)
    throw new Error("Antigravity did not return a conversation ID")
  const id = opened.info.sessionId
  let config: readonly ConfigOption[] = opened.info.configOptions ?? []
  const listener = {
    busy: () => !!turn && !turn.finished,
    update(update: Update) {
      if (update.sessionUpdate !== "session_info_update") return push({ type: "update", update })
      if (update.title) options.title(update.title)
    },
    async permission(params: PermissionRequest) {
      const option = (kind: string) => params.options.find((item) => item.kind === kind)?.optionId
      const active = turn
      if (!active || active.finished) return { outcome: { outcome: "cancelled" } }
      active.permissions++
      watch()
      let decision: Permission
      try {
        decision = await options.permission(params.toolCall)
      } finally {
        active.permissions--
        if (active === turn) watch()
      }
      if (active !== turn || active.finished) return { outcome: { outcome: "cancelled" } }
      // A late answer for a cancelled turn must never cancel the next one.
      if (decision === "cancel") void cancel()
      const optionId = decision === "allow" ? option("allow_once") : option("reject_once")
      if (decision === "cancel" || !optionId) return { outcome: { outcome: "cancelled" } }
      return { outcome: { outcome: "selected", optionId } }
    },
    closed(error: Error) {
      ended = true
      if (turn) finish(turn, error)
    },
  }
  listeners.set(id, listener)

  async function select(configId: string, value: string) {
    const option = config.find((item) => item.id === configId)
    if (option?.currentValue === value) return
    if (!option?.options?.some((item) => item.value === value))
      throw new Error(`Antigravity does not offer ${configId.replace("_", " ")} "${value}" here`)
    const info = await rpc.request<SessionInfo>(
      "session/set_config_option",
      { sessionId: id, configId, value },
      START_MS,
    )
    config = info.configOptions ?? config
  }

  function prompt(active: Turn, content: readonly ContentBlock[]) {
    const number = ++active.prompts
    active.response = rpc.request<PromptResult>("session/prompt", { sessionId: id, prompt: content }).then(
      (result) => {
        if (number !== active.prompts) return
        if (typeof result?.stopReason !== "string")
          return finish(active, new Error("Invalid Antigravity prompt response"))
        if (turn === active) push({ type: "end", result })
        finish(active)
      },
      (error) => {
        if (number === active.prompts) finish(active, error)
      },
    )
  }

  async function cancel() {
    const active = turn
    if (!active || active.finished) return
    rpc.notify("session/cancel", { sessionId: id })
    const timer = setTimeout(() => {
      ended = true
      finish(active, new Error("Antigravity did not stop its turn"))
      void host.recycle(backend)
    }, DRAIN_MS)
    await active.drained.promise
    clearTimeout(timer)
  }

  return {
    id,
    // False when Antigravity could not restore the conversation and started an empty one.
    restored: opened.restored,
    options: () => config,
    get ended() {
      return ended || rpc.closed !== undefined || (backend.retired && (!turn || turn.finished))
    },
    get running() {
      return !!turn && !turn.finished
    },
    async configure(settings: Settings) {
      await select("model", settings.model)
      if (settings.effort) await select("thought_level", settings.effort)
      await select("mode", settings.mode)
    },
    begin(content: readonly ContentBlock[]) {
      if (backend.retired) throw new Error("Antigravity restarted during setup. Send your message again.")
      if (turn && !turn.finished) throw new Error("Antigravity is still finishing the previous turn")
      turn = { events: [], drained: Promise.withResolvers<void>(), prompts: 0, permissions: 0, finished: false }
      prompt(turn, content)
    },
    async steer(content: readonly ContentBlock[], signal: AbortSignal) {
      if (!turn || turn.finished) throw new Error("Antigravity finished before the new message arrived")
      // ACP and MCP travel over different transports. Wait for the handover acknowledgement
      // before releasing the HTTP response, or the first prompt can finish ahead of the second.
      const previous = turn.response
      prompt(turn, content)
      const stop = Promise.withResolvers<never>()
      const abort = () => stop.reject(signal.reason)
      const timer = setTimeout(
        () => stop.reject(new Error("Antigravity did not acknowledge the new message")),
        DRAIN_MS,
      )
      signal.addEventListener("abort", abort, { once: true })
      try {
        signal.throwIfAborted()
        await Promise.race([previous, stop.promise])
      } finally {
        signal.removeEventListener("abort", abort)
        clearTimeout(timer)
      }
    },
    toolsWaiting: () => push({ type: "tools" }),
    async next(signal: AbortSignal): Promise<Event> {
      const active = turn
      if (!active) throw new Error("No Antigravity turn to read")
      while (true) {
        signal.throwIfAborted()
        if (active.failure && !active.finished) throw active.failure
        const event = active.events.shift()
        if (event) return event
        if (active.finished) throw active.failure ?? new Error("Antigravity stopped before finishing its reply")
        await new Promise<void>((resolve) => {
          const wake = () => {
            signal.removeEventListener("abort", wake)
            active.wake = undefined
            clearTimeout(timeout)
            resolve()
          }
          active.wake = wake
          signal.addEventListener("abort", wake, { once: true })
          watch()
        })
      }
    },
    // Antigravity owns the partial reply. Wait for it to settle before another prompt.
    cancel,
    async stop() {
      await this.cancel()
      ended = true
      // A newer opening of the same conversation may already be listening.
      if (listeners.get(id) !== listener) return
      listeners.delete(id)
      if (!rpc.closed) await rpc.request("session/close", { sessionId: id }, DRAIN_MS).catch(() => {})
    },
  }
}
