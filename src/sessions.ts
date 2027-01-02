// Follows the session registry of OpenCode's Claude Agent provider (MIT, see NOTICE).
import type {
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3TextPart,
  LanguageModelV3ToolCallPart,
} from "@ai-sdk/provider"
import { randomUUID } from "node:crypto"
import type { Interface as Cli } from "./agy/cli"
import { make as makeHost } from "./agy/host"
import type { ToolCall } from "./agy/protocol"
import { start, type Permission, type Session, type Source } from "./agy/session"
import { content } from "./language-model/convert-message"
import * as Stream from "./language-model/convert-stream"
import { make as makeSystem } from "./language-model/system-prompt"
import * as Usage from "./language-model/usage"
import { build } from "./sync/checkpoints"
import { decide } from "./sync/decide"
import { analyze, type Step, type Plan } from "./sessions/recovery"
import { exclusive, titles, type Queue } from "./sessions/lifecycle"
import { TurnMetrics } from "./sessions/turn"
import * as SessionRecord from "./sync/record"
import * as Names from "./tools/names"
import { make as makePending, type Pending } from "./tools/pending"
import { collect } from "./tools/result"
import { make as makeToolServer } from "./tools/server"

// Only frees memory in the shared process. The next message reopens the conversation in milliseconds.
export const IDLE_MS = 30 * 60_000
// Antigravity fails an MCP call after exactly 180 seconds, but OpenCode tools can wait on the user for hours.
export const PARK_MS = 165_000

export interface Request {
  // Only the chat itself has one. Side calls run in a throwaway conversation.
  readonly sessionID?: string
  // The session OpenCode forked this one from, or the one a side call copies.
  readonly sourceID?: string
  readonly agent: string
  readonly model: string
  readonly effort?: string
  readonly mode: string
  readonly system: { readonly role?: string; readonly instructions?: string }
  readonly prompt: LanguageModelV3Prompt
  readonly tools: readonly LanguageModelV3FunctionTool[]
  readonly emit: (part: LanguageModelV3StreamPart) => void
}

export interface Dependencies {
  readonly cli: Cli
  readonly storage: SessionRecord.Storage
  readonly directory: string
  readonly version: string
  readonly permission: (input: { sessionID: string; agent: string; tool: ToolCall }) => Promise<Permission>
  readonly context: (model: string, size: number) => void
  readonly parkMs?: number
  readonly hostIdleMs?: number
  readonly idleMs?: number
  readonly inactivityMs?: number
  readonly account?: () => string | undefined
  readonly debug?: boolean
}

interface Live {
  readonly session: Session
  readonly pending: Pending
  // The name OpenCode's tools have in Antigravity.
  readonly server: string
  readonly launch: string
  readonly native: Stream.Native
  readonly usage: Usage.Usage
  // Calls OpenCode is running for the turn that is still open.
  waiting?: readonly string[]
  park?: ReturnType<typeof setTimeout>
}

interface Entry extends Queue {
  readonly id?: string
  account?: string
  live?: Live
  record?: SessionRecord.Record
  agent: string
  idle?: ReturnType<typeof setTimeout>
  active?: AbortController
  titles: ReturnType<typeof titles>
  metrics?: TurnMetrics
}

const warn = (error: unknown) => console.warn("Antigravity Agent:", error instanceof Error ? error.message : error)

export type Sessions = ReturnType<typeof make>

export function make(deps: Dependencies) {
  const entries = new Map<string, Entry>()
  const temporary = new Set<Entry>()
  const records = SessionRecord.make(deps.storage, deps.directory)
  const host = makeHost({ ...deps, idleMs: deps.hostIdleMs })
  const toolServer = makeToolServer()
  let closed = false
  let debug = deps.debug ?? false
  let rebuilds = 0
  const account = () => deps.account?.()

  function entryFor(sessionID?: string) {
    const existing = sessionID === undefined ? undefined : entries.get(sessionID)
    if (existing) return existing
    const entry: Entry = {
      id: sessionID,
      queue: Promise.resolve(),
      queued: 0,
      agent: "",
      titles: titles(),
      account: account(),
    }
    if (sessionID === undefined) temporary.add(entry)
    else entries.set(sessionID, entry)
    return entry
  }

  // The turn ends before its calls are answered, because an answer could start another model call.
  async function interrupt(entry: Entry) {
    const live = entry.live
    if (!live) return
    clearTimeout(live.park)
    live.waiting = undefined
    await live.session.cancel()
    live.pending.clear()
  }

  async function stop(entry: Entry) {
    const live = entry.live
    if (!live) return
    entry.live = undefined
    clearTimeout(live.park)
    await live.session.stop()
    live.pending.clear()
    toolServer.withdraw(live.server)
  }

  function arm(entry: Entry, delay = deps.idleMs ?? IDLE_MS) {
    clearTimeout(entry.idle)
    const timer = setTimeout(
      () =>
        void exclusive(entry, async () => {
          if (entry.idle !== timer || entry.queued > 1) return
          await stop(entry)
          if (entry.queued === 1 && entry.id && entries.get(entry.id) === entry) {
            entry.titles.finish()
            entries.delete(entry.id)
          }
        }).catch(warn),
      delay,
    )
    entry.idle = timer
    timer.unref?.()
  }

  async function closeEntry(entry: Entry) {
    entry.titles.finish()
    entry.active?.abort(new Error("OpenCode reloaded its plugins during this reply. Send a message to continue."))
    await exclusive(entry, () => stop(entry)).catch(warn)
    clearTimeout(entry.idle)
  }

  async function open(entry: Entry, request: Step, source: Source): Promise<Live> {
    let session: Session | undefined
    const pending = makePending({ waiting: () => session?.toolsWaiting() })
    const server = Names.server(request.sessionID ?? randomUUID(), request.tools)
    const servers = await toolServer.offer(server, request.tools, (name, input) => pending.request(name, input))
    try {
      session = await start({
        host,
        inactivityMs: deps.inactivityMs ?? 300_000,
        directory: deps.directory,
        source,
        servers,
        system: makeSystem(request.system, servers.length > 0 ? server : undefined),
        async permission(tool) {
          // OpenCode asks for its own tools when it runs them.
          if (Names.own(tool, server)) return "allow"
          // A side call only writes text, such as a summary.
          if (!entry.id) return "deny"
          return deps.permission({ sessionID: entry.id, agent: entry.agent, tool })
        },
        title(title) {
          entry.titles.finish(title)
        },
      })
    } catch (error) {
      toolServer.withdraw(server)
      throw error
    }
    return { session, pending, server, launch: request.launch, native: new Map(), usage: Usage.make() }
  }

  async function sourceRecord(sessionID: string) {
    const record = entries.get(sessionID)?.record ?? (await records.get(sessionID))
    return record?.account === account() ? record : undefined
  }

  async function prepare(entry: Entry, request: Step): Promise<Plan> {
    if (!request.sessionID) return request.branch(request.sourceID ? await sourceRecord(request.sourceID) : undefined)
    if (entry.account !== account()) {
      await stop(entry)
      entry.record = undefined
      entry.account = account()
      entry.metrics = undefined
    }

    const live = entry.live
    if (live) {
      // A change of agent, tools or instructions waits for an open turn to end. A step without tools (the step limit)
      // does not, because the open conversation still offers them.
      const parked = live.waiting && live.session.running && request.tools.length > 0
      if (live.session.ended || (live.launch !== request.launch && !parked)) await stop(entry)
    }
    entry.record ??= await sourceRecord(request.sessionID)
    const decision = decide(request.prompt, entry.record, request.history)
    if (decision.kind === "fresh" || decision.kind === "changed") {
      await stop(entry)
      const previous = entry.record
      entry.record = undefined
      if (decision.kind === "changed") return request.branch(previous)
      if (!previous && request.sourceID) return request.branch(await sourceRecord(request.sourceID))
      return { source: { type: "new" }, start: 0 }
    }
    const plan: Plan = { source: { type: "resume", id: entry.record!.agySessionID }, start: decision.start }
    const open = entry.live
    if (!open?.waiting) return plan
    const { results, end } = collect(request.prompt, decision.start)
    // The turn was cancelled at the time limit, so the results go in a new prompt instead.
    if (!open.session.running || !open.waiting.every((id) => results.has(id))) {
      await interrupt(entry)
      return plan
    }
    return { ...plan, start: end, results }
  }

  async function turn(entry: Entry, inputRequest: Request, signal: AbortSignal) {
    signal.throwIfAborted()
    const started = performance.now()
    const request = analyze(inputRequest)
    const plan = await prepare(entry, request)
    const opening = !entry.live
    let start = plan.start
    signal.throwIfAborted()
    if (!entry.live) {
      entry.live = await open(entry, request, plan.source)
      if (!entry.live.session.restored) start = 0
    }
    const live = entry.live
    const { session, pending, usage } = live
    signal.throwIfAborted()
    // Before any input, so the whole step uses the settings the user picked.
    if (!plan.results) await session.configure(request)
    clearTimeout(live.park)
    live.waiting = undefined

    const input = content(request.prompt, start)
    const rebuilt = opening && !session.restored
    if (rebuilt) rebuilds++
    const previous = rebuilt ? undefined : (entry.record?.history ?? plan.history)
    if (!plan.results || !entry.metrics) {
      entry.metrics = new TurnMetrics(request, started, rebuilt ? "rebuilt" : opening ? plan.source.type : "continued")
    }
    const metrics = entry.metrics
    metrics.resume(request, started)
    const stream = Stream.make(request.emit, live.native, live.server)
    const reply: Array<LanguageModelV3TextPart | LanguageModelV3ToolCallPart> = []
    let state: "failed" | "finished" | "parked" | "interrupted" = "failed"
    let messageID: string | undefined
    // Set before the first await, so a failure cannot leave the old record next to new input.
    const save = async () => {
      if (!request.sessionID || entry.account !== account()) return
      if (state === "failed") entry.record = undefined
      else {
        if (stream.text) reply.unshift({ type: "text", text: stream.text })
        const history = build({
          prompt: request.prompt,
          groups: request.history,
          previous: previous && { agySessionID: session.id, directory: deps.directory, history: previous },
          reply: state === "interrupted" ? [] : reply,
          messageID: state === "finished" ? messageID : undefined,
        })
        entry.record = {
          account: entry.account,
          agySessionID: session.id,
          directory: deps.directory,
          history,
          interrupted: state === "interrupted",
        }
      }
      if (entry.record) await records.set(request.sessionID, entry.record)
      else await records.remove(request.sessionID)
    }

    try {
      if (entry.account !== account()) throw new Error("Antigravity account changed. Send your message again.")
      if (plan.results) {
        // The user wrote while the tools ran. Send it first, so it reaches the model together with the results.
        if (input.length > 0) await session.steer(input, signal)
        for (const [id, result] of plan.results) pending.resolve(id, result)
      } else {
        usage.reset()
        live.native.clear()
        session.begin(input)
      }
      while (true) {
        const event = await session.next(signal)
        if (event.type === "tools") {
          const calls = pending.take()
          if (calls.length === 0) continue
          for (const call of calls)
            reply.push({ type: "tool-call", toolCallId: call.id, toolName: call.name, input: call.input })
          stream.end("Still running in Antigravity.")
          stream.calls(calls)
          request.emit({
            type: "finish",
            finishReason: { unified: "tool-calls", raw: "tool_use" },
            usage: usage.step(),
          })
          state = "parked"
          metrics.park(calls.length)
          live.waiting = calls.map((call) => call.id)
          // Cancelling costs no model call, and the next step hands the results over in a new prompt.
          live.park = setTimeout(() => {
            session.cancel().then(() => pending.clear(), warn)
          }, deps.parkMs ?? PARK_MS)
          return
        }
        if (event.type === "end") {
          stream.end("Antigravity ended the turn without reporting a result.")
          request.emit({
            type: "finish",
            finishReason: Stream.finishReason(event.result.stopReason),
            usage: usage.step(),
          })
          state = "finished"
          pending.clear()
          return
        }
        const update = event.update
        metrics.update(update)
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          const call = Names.own(update, live.server)
          if (!call && update.sessionUpdate === "tool_call") metrics.native++
          if (call) {
            const name = Names.original(call.name, request.tools, live.server)
            if (update.status === "failed") pending.drop(update.toolCallId)
            else if (name) pending.report(update.toolCallId, name, call.input)
          }
        }
        if (update.sessionUpdate === "agent_message_chunk" && update.messageId) messageID = update.messageId
        if (update.sessionUpdate === "usage_update") {
          usage.update(update._meta?.antigravity?.turnUsage, update.used)
          if (update.size && entry.account === account()) deps.context(request.model, update.size)
        }
        stream.update(update)
      }
    } catch (error) {
      if (signal.aborted) state = "interrupted"
      throw error
    } finally {
      metrics.elapsedMs = Math.round(performance.now() - metrics.started)
      if (debug) console.info("Antigravity Agent", { state, ...metrics })
      try {
        if (state === "failed" || state === "interrupted") await interrupt(entry)
      } finally {
        await save()
      }
    }
  }

  async function discard(entry: Entry, cli: typeof deps.cli) {
    const id = entry.live?.session.id
    await stop(entry).catch(warn)
    temporary.delete(entry)
    const executable = cli.which()
    if (id && executable) await cli.run(executable, ["conversations", "clean", "--yes", id]).catch(warn)
  }

  return {
    run(request: Request, signal: AbortSignal) {
      if (closed) return Promise.reject(new Error("Antigravity Agent stopped"))
      const entry = entryFor(request.sessionID)
      return exclusive(entry, async () => {
        clearTimeout(entry.idle)
        entry.idle = undefined
        if (closed) throw new Error("Antigravity Agent stopped")
        const active = new AbortController()
        entry.active = active
        entry.agent = request.agent
        const cli = deps.cli.snapshot?.() ?? deps.cli
        try {
          await turn(entry, request, AbortSignal.any([signal, active.signal]))
        } finally {
          entry.active = undefined
          if (!request.sessionID) void discard(entry, cli)
          // Subagents, permission prompts and questions can outlast IDLE_MS, so idle() starts the timer for those.
          else if (!entry.live?.waiting) arm(entry)
        }
      })
    },
    // OpenCode stopped running the session, so a turn still waiting for tool results will not get them.
    idle(sessionID: string) {
      const entry = entries.get(sessionID)
      if (!entry?.live?.waiting || entry.active) return
      void exclusive(entry, async () => {
        if (!entry.live?.waiting) return
        await interrupt(entry)
        arm(entry)
      }).catch(warn)
    },
    // Closes the conversation in the background. It stays saved, so the next request resumes it.
    retire(sessionID: string) {
      const entry = entries.get(sessionID)
      if (entry && !entry.active) arm(entry, 0)
    },
    async remove(sessionID: string) {
      const entry = entries.get(sessionID)
      entries.delete(sessionID)
      if (entry) await closeEntry(entry)
      await records.remove(sessionID)
    },
    // Antigravity names a conversation on its own during the first turn.
    title(sessionID: string, timeout: number) {
      const entry = entryFor(sessionID)
      if (!entry.live && !entry.queued) arm(entry, timeout + 1000)
      return entry.titles.get(timeout)
    },
    status(sessionID: string) {
      const list = [...entries.values(), ...temporary]
      return {
        ...host.stats(),
        rebuilds,
        debug,
        retained: list.length,
        active: list.filter((e) => e.active || e.live?.session.running).length,
        metrics: entries.get(sessionID)?.metrics,
      }
    },
    toggleDebug() {
      debug = !debug
      return debug
    },
    async check() {
      await host.get()
      await toolServer.check()
    },
    async clean(sessionID: string, expected: string) {
      const entry = entryFor(sessionID)
      if (entry.queued || entry.live?.waiting) throw new Error("Wait for this session to finish first.")
      return exclusive(entry, async () => {
        const record = await sourceRecord(sessionID)
        const cli = deps.cli.snapshot?.() ?? deps.cli
        const executable = cli.which()
        if (!executable || record?.agySessionID !== expected || !/^[a-zA-Z0-9][\w-]+$/.test(expected))
          throw new Error("Conversation changed. Check /antigravity-conversations again.")
        await stop(entry)
        await cli.run(executable, ["conversations", "clean", "--yes", expected])
        entry.record = undefined
        await records.remove(sessionID)
      }).finally(() => {
        if (!entry.queued) arm(entry, 0)
      })
    },
    record: sourceRecord,
    async close() {
      closed = true
      await Promise.all([...entries.values(), ...temporary].map(closeEntry))
      entries.clear()
      await host.stop()
      await toolServer.close()
    },
    warm: () => host.warm(),
    recycle: () => host.recycle(),
    host,
  }
}
