import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { connect, RpcError } from "./connection"
import type {
  ConfigOption,
  ContentBlock,
  Initialized,
  McpServer,
  PermissionRequest,
  PromptResult,
  SessionInfo,
  ToolCall,
  Update,
} from "./protocol"

const START_MS = 60_000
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
  readonly child: ChildProcessWithoutNullStreams
  readonly version: string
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

// One `agy acp` process holding one Antigravity conversation.
export async function start(options: Options) {
  const { child, directory: cwd, source } = options
  let id = ""
  let config: readonly ConfigOption[] = []
  let turn: Turn | undefined

  function finish(active: Turn, failure?: Error) {
    if (active.finished) return
    active.finished = true
    active.failure = failure
    active.drained.resolve()
    active.wake?.()
  }

  const push = (event: Event) => {
    if (!turn || turn.finished) return
    turn.events.push(event)
    turn.wake?.()
  }

  const rpc = connect(child, {
    notify(method, params) {
      if (method !== "session/update" || params?.sessionId !== id || !params.update) return
      const update: Update = params.update
      if (update.sessionUpdate === "session_info_update") {
        if (update.title) options.title(update.title)
        return
      }
      push({ type: "update", update })
    },
    async request(method, params: PermissionRequest) {
      if (method !== "session/request_permission") throw new Error(`Unsupported request: ${method}`)
      const option = (kind: string) => params.options.find((item) => item.kind === kind)?.optionId
      const decision = params.sessionId === id && turn && !turn.finished ? await options.permission(params.toolCall) : "deny"
      const optionId = decision === "allow" ? option("allow_once") : option("reject_once")
      if (decision === "cancel" || !optionId) return { outcome: { outcome: "cancelled" } }
      return { outcome: { outcome: "selected", optionId } }
    },
    closed: (error) => turn && finish(turn, error),
  })

  async function initialize() {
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
    const input = {
      cwd,
      mcpServers: options.servers,
      _meta: { antigravity: { systemPrompt: { append: options.system } } },
    }
    const open = (method: string, extra: object = {}) =>
      rpc.request<SessionInfo>(method, { ...input, ...extra }, START_MS)
    if (source.type === "new") return { info: await open("session/new"), restored: true }
    try {
      if (source.type === "resume")
        return { info: { sessionId: source.id, ...(await open("session/resume", { sessionId: source.id })) }, restored: true }
      const _meta = { ...input._meta, jetbrains: { air: { fork: { messageId: source.messageID } } } }
      return { info: await open("session/fork", { sessionId: source.id, _meta }), restored: true }
    } catch (error) {
      // The conversation is gone or cannot be copied, so OpenCode's history starts a new one.
      if (!(error instanceof RpcError)) throw error
      return { info: await open("session/new"), restored: false }
    }
  }

  const opened = await initialize().catch(async (error) => {
    await rpc.stop()
    throw error
  })
  if (!opened.info.sessionId) {
    await rpc.stop()
    throw new Error("Antigravity did not return a conversation ID")
  }
  id = opened.info.sessionId
  config = opened.info.configOptions ?? []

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
      return rpc.closed !== undefined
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
      const timer = setTimeout(() => void rpc.stop(), DRAIN_MS)
      await active.drained.promise
      clearTimeout(timer)
    },
    async stop() {
      if (turn && !turn.finished) await this.cancel()
      await rpc.stop()
    },
  }
}
