import { RpcError } from "./connection"
import { START_MS, type Host } from "./host"
import type { ConfigOption, ContentBlock, McpServer, PermissionRequest, PromptResult, SessionInfo, ToolCall, Update } from "./protocol"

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
}

export interface Settings {
  readonly model: string
  readonly effort?: string
  readonly mode: string
}

interface Turn {
  readonly events: Event[]
  readonly drained: PromiseWithResolvers<void>
  // A message sent during a turn is a second prompt. Antigravity ends the first one at once and goes on with the last.
  prompts: number
  finished: boolean
  failure?: Error
  wake?: () => void
}

export type Session = Awaited<ReturnType<typeof start>>

// One Antigravity conversation in the project's shared process.
export async function start(options: Options) {
  const { directory: cwd, source, host } = options
  const { rpc, listeners } = await host.get()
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
        if (!(error instanceof RpcError)) void host.recycle()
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
      if (!(error instanceof RpcError)) throw error
      return { info: await request("session/new"), restored: false }
    }
  }

  const opened = await open()
  if (!opened.info.sessionId) throw new Error("Antigravity did not return a conversation ID")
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
      const decision = turn && !turn.finished ? await options.permission(params.toolCall) : "deny"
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
    if (!option?.options.some((item) => item.value === value))
      throw new Error(`Antigravity does not offer ${configId.replace("_", " ")} "${value}" here`)
    const info = await rpc.request<SessionInfo>("session/set_config_option", { sessionId: id, configId, value }, START_MS)
    config = info.configOptions ?? config
  }

  function prompt(active: Turn, content: readonly ContentBlock[]) {
    const number = ++active.prompts
    rpc.request<PromptResult>("session/prompt", { sessionId: id, prompt: content }).then(
      (result) => {
        if (number !== active.prompts) return
        if (turn === active) push({ type: "end", result })
        finish(active)
      },
      (error) => finish(active, error),
    )
  }

  return {
    id,
    // False when Antigravity could not restore the conversation and started an empty one.
    restored: opened.restored,
    get ended() {
      return ended || rpc.closed !== undefined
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
      if (turn && !turn.finished) throw new Error("Antigravity is still finishing the previous turn")
      turn = { events: [], drained: Promise.withResolvers<void>(), prompts: 0, finished: false }
      prompt(turn, content)
    },
    steer(content: readonly ContentBlock[]) {
      if (turn && !turn.finished) prompt(turn, content)
    },
    toolsWaiting: () => push({ type: "tools" }),
    async next(signal: AbortSignal): Promise<Event> {
      const active = turn
      if (!active) throw new Error("No Antigravity turn to read")
      while (true) {
        signal.throwIfAborted()
        const event = active.events.shift()
        if (event) return event
        if (active.finished) throw active.failure ?? new Error("Antigravity stopped before finishing its reply")
        await new Promise<void>((resolve) => {
          active.wake = resolve
          signal.addEventListener("abort", () => resolve(), { once: true })
        })
      }
    },
    // Antigravity owns the partial reply. Wait for it to settle before another prompt.
    async cancel() {
      const active = turn
      if (!active || active.finished) return
      rpc.notify("session/cancel", { sessionId: id })
      const timer = setTimeout(() => {
        // Other sessions share the process, so give up on this turn alone and replace the process once they are done.
        ended = true
        finish(active, new Error("Antigravity did not stop its turn"))
        void host.recycle()
      }, DRAIN_MS)
      await active.drained.promise
      clearTimeout(timer)
    },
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
