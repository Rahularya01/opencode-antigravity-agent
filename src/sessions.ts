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
import { boundary, decide } from "./sync/decide"
import * as SessionRecord from "./sync/record"
import * as Names from "./tools/names"
import { make as makePending, type Pending } from "./tools/pending"
import { collect, type Result } from "./tools/result"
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

interface Entry {
  queue: Promise<unknown>
  live?: Live
  record?: SessionRecord.Record
  agent: string
  idle?: ReturnType<typeof setTimeout>
  active?: AbortController
  title?: string
  titled?: (title: string) => void
}

interface Plan {
  readonly source: Source
  readonly start: number
  readonly results?: ReadonlyMap<string, Result>
}

// Settings that need the conversation reopened to change. Model, effort and mode change on the open one.
const launch = (request: Request) => JSON.stringify([request.system, request.tools])

const warn = (error: unknown) => console.warn("Antigravity Agent:", error instanceof Error ? error.message : error)

export type Sessions = ReturnType<typeof make>

export function make(deps: Dependencies) {
  const entries = new Map<string, Entry>()
  const temporary = new Set<Entry>()
  const records = SessionRecord.make(deps.storage, deps.directory)
  const host = makeHost({ ...deps, idleMs: deps.hostIdleMs })
  const toolServer = makeToolServer()
  let closed = false

  function entryFor(sessionID?: string) {
    const existing = sessionID === undefined ? undefined : entries.get(sessionID)
    if (existing) return existing
    const entry: Entry = { queue: Promise.resolve(), agent: "" }
    if (sessionID === undefined) temporary.add(entry)
    else entries.set(sessionID, entry)
    return entry
  }

  function exclusive<A>(entry: Entry, run: () => Promise<A>): Promise<A> {
    const result = entry.queue.then(run)
    entry.queue = result.catch(() => {})
    return result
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

  function arm(entry: Entry, delay = IDLE_MS) {
    clearTimeout(entry.idle)
    entry.idle = setTimeout(() => void exclusive(entry, () => stop(entry)).catch(warn), delay)
    entry.idle.unref?.()
  }

  async function closeEntry(entry: Entry) {
    entry.active?.abort(new Error("OpenCode reloaded its plugins during this reply. Send a message to continue."))
    await exclusive(entry, () => stop(entry)).catch(warn)
    clearTimeout(entry.idle)
  }

  async function open(entry: Entry, request: Request, source: Source): Promise<Live> {
    let session: Session | undefined
    const pending = makePending({ waiting: () => session?.toolsWaiting() })
    const server = Names.server(request.sessionID ?? randomUUID(), request.tools)
    const servers = await toolServer.offer(server, request.tools, (name, input) => pending.request(name, input))
    try {
      session = await start({
        host,
        directory: deps.directory,
        source,
        servers,
        system: makeSystem(request.system, servers.length > 0 ? server : undefined),
        async permission(tool) {
          // OpenCode asks for its own tools when it runs them.
          if (Names.own(tool, server)) return "allow"
          // A side call only writes text, such as a summary.
          if (!request.sessionID) return "deny"
          const decision = await deps.permission({ sessionID: request.sessionID, agent: entry.agent, tool })
          // The user said no without a reason, which stops the turn as it does for OpenCode's own tools.
          if (decision === "cancel") void session?.cancel()
          return decision
        },
        title(title) {
          entry.title = title
          entry.titled?.(title)
        },
      })
    } catch (error) {
      toolServer.withdraw(server)
      throw error
    }
    return { session, pending, server, launch: launch(request), native: new Map(), usage: Usage.make() }
  }

  const sourceRecord = async (sessionID: string) => entries.get(sessionID)?.record ?? (await records.get(sessionID))

  // Continue from the latest finished turn both sides share, in a copy of that conversation.
  function branch(request: Request, record?: SessionRecord.Record): Plan & { history: readonly SessionRecord.Checkpoint[] } {
    const shared = boundary(request.prompt, record)
    if (!record || !shared) return { source: { type: "new" }, start: 0, history: [] }
    return {
      source: { type: "fork", id: record.agySessionID, messageID: shared.messageID },
      start: shared.start,
      history: shared.history,
    }
  }

  async function prepare(entry: Entry, request: Request): Promise<Plan & { history?: readonly SessionRecord.Checkpoint[] }> {
    if (!request.sessionID) return branch(request, request.sourceID ? await sourceRecord(request.sourceID) : undefined)

    const live = entry.live
    if (live) {
      // A change of agent, tools or instructions waits for an open turn to end. A step without tools (the step limit)
      // does not, because the open conversation still offers them.
      const parked = live.waiting && live.session.running && request.tools.length > 0
      if (live.session.ended || (live.launch !== launch(request) && !parked)) await stop(entry)
    }
    entry.record ??= await records.get(request.sessionID)
    const decision = decide(request.prompt, entry.record)
    if (decision.kind === "fresh" || decision.kind === "changed") {
      await stop(entry)
      const previous = entry.record
      entry.record = undefined
      if (decision.kind === "changed") return branch(request, previous)
      if (!previous && request.sourceID) return branch(request, await sourceRecord(request.sourceID))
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

  async function turn(entry: Entry, request: Request, signal: AbortSignal) {
    const plan = await prepare(entry, request)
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
    const previous = session.restored ? (entry.record?.history ?? plan.history) : undefined
    const stream = Stream.make(request.emit, live.native, live.server)
    const reply: Array<LanguageModelV3TextPart | LanguageModelV3ToolCallPart> = []
    let state: "failed" | "finished" | "parked" | "interrupted" = "failed"
    let messageID: string | undefined
    // Set before the first await, so a failure cannot leave the old record next to new input.
    const save = async () => {
      if (!request.sessionID) return
      if (state === "failed") entry.record = undefined
      else {
        if (stream.text) reply.unshift({ type: "text", text: stream.text })
        const history = build({
          prompt: request.prompt,
          previous: previous && { agySessionID: session.id, directory: deps.directory, history: previous },
          reply: state === "interrupted" ? [] : reply,
          messageID: state === "finished" ? messageID : undefined,
        })
        entry.record = {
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
      if (plan.results) {
        // The user wrote while the tools ran. Send it first, so it reaches the model together with the results.
        if (input.length > 0) session.steer(input)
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
          request.emit({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage: usage.step() })
          state = "parked"
          live.waiting = calls.map((call) => call.id)
          // Cancelling costs no model call, and the next step hands the results over in a new prompt.
          live.park = setTimeout(() => {
            session.cancel().then(() => pending.clear(), warn)
          }, deps.parkMs ?? PARK_MS)
          return
        }
        if (event.type === "end") {
          stream.end("Antigravity ended the turn without reporting a result.")
          request.emit({ type: "finish", finishReason: Stream.finishReason(event.result.stopReason), usage: usage.step() })
          state = "finished"
          pending.clear()
          return
        }
        const update = event.update
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          const call = Names.own(update, live.server)
          if (call) {
            const name = Names.original(call.name, request.tools, live.server)
            if (update.status === "failed") pending.drop(update.toolCallId)
            else if (name) pending.report(update.toolCallId, name, call.input)
          }
        }
        if (update.sessionUpdate === "agent_message_chunk" && update.messageId) messageID = update.messageId
        if (update.sessionUpdate === "usage_update") {
          usage.update(update._meta?.antigravity?.turnUsage, update.used)
          if (update.size) deps.context(request.model, update.size)
        }
        stream.update(update)
      }
    } catch (error) {
      if (signal.aborted) state = "interrupted"
      throw error
    } finally {
      try {
        if (state === "failed" || state === "interrupted") await interrupt(entry)
      } finally {
        await save()
      }
    }
  }

  async function discard(entry: Entry) {
    const id = entry.live?.session.id
    await stop(entry).catch(warn)
    temporary.delete(entry)
    const executable = deps.cli.which()
    if (id && executable) await deps.cli.run(executable, ["conversations", "clean", "--yes", id]).catch(warn)
  }

  return {
    run(request: Request, signal: AbortSignal) {
      if (closed) return Promise.reject(new Error("Antigravity Agent stopped"))
      const entry = entryFor(request.sessionID)
      return exclusive(entry, async () => {
        clearTimeout(entry.idle)
        const active = new AbortController()
        entry.active = active
        entry.agent = request.agent
        try {
          await turn(entry, request, AbortSignal.any([signal, active.signal]))
        } finally {
          entry.active = undefined
          if (!request.sessionID) void discard(entry)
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
      if (entry.title) return Promise.resolve(entry.title)
      return new Promise<string | undefined>((resolve) => {
        const timer = setTimeout(() => resolve(undefined), timeout)
        entry.titled = (title) => {
          clearTimeout(timer)
          resolve(title)
        }
      })
    },
    async close() {
      closed = true
      await Promise.all([...entries.values(), ...temporary].map(closeEntry))
      entries.clear()
      await host.stop()
      await toolServer.close()
    },
    warm: () => host.warm(),
    recycle: () => host.recycle(),
  }
}
