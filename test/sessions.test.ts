import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Permission } from "../src/agy/session"
import * as Current from "../src/current"
import { make, type Request, type Sessions } from "../src/sessions"

const fixture = join(import.meta.dir, "fixture.mjs")
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const tool = {
  type: "function" as const,
  name: "lookup",
  description: "Look something up",
  inputSchema: { type: "object" as const, properties: { q: { type: "string" as const } } },
}

function setup(
  input: {
    parkMs?: number
    account?: () => string
    hostIdleMs?: number
    idleMs?: number
    inactivityMs?: number
    permissionDelay?: number
    permission?: Permission
    storage?: Map<string, any>
    env?: Record<string, string>
  } = {},
) {
  const folder = mkdtempSync(join(tmpdir(), "agy-agent-"))
  const log = join(folder, "log.jsonl")
  const env = { ...process.env, FIXTURE_LOG: log, ...input.env }
  const storage = input.storage ?? new Map<string, any>()
  const asked: unknown[] = []
  const sessions: Sessions = make({
    version: "0",
    account: input.account,
    directory: folder,
    parkMs: input.parkMs,
    hostIdleMs: input.hostIdleMs,
    idleMs: input.idleMs,
    inactivityMs: input.inactivityMs,
    context: () => {},
    permission: async (request) => {
      if (input.permissionDelay) await Bun.sleep(input.permissionDelay)
      asked.push(request.tool.name)
      return input.permission ?? "allow"
    },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => void storage.set(key, value),
      remove: async (key: string) => void storage.delete(key),
    } as never,
    cli: {
      which: () => fixture,
      spawn: (_, args, cwd) => spawn(process.execPath, [fixture, ...args], { cwd, env, stdio: "pipe" }),
      run: (_, args) =>
        new Promise((resolve) => spawn(process.execPath, [fixture, ...args], { env }).on("close", () => resolve(""))),
    },
  })
  cleanups.push(async () => {
    await sessions.close()
    rmSync(folder, { recursive: true, force: true })
  })
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method: string; params: any })
      : []
  return {
    sessions,
    directory: folder,
    storage,
    asked,
    processes: () => calls().filter((call) => call.method === "start").length,
    methods: () =>
      calls()
        .map((call) => call.method)
        .filter((method) => /new|resume|fork|prompt|cancel|clean/.test(method)),
    prompts: () =>
      calls().flatMap((call) => (call.method === "session/prompt" ? [JSON.stringify(call.params.prompt)] : [])),
    calls,
    async run(prompt: LanguageModelV3Prompt, request: Partial<Request> = {}, signal = new AbortController().signal) {
      const parts: LanguageModelV3StreamPart[] = []
      await sessions.run(
        {
          sessionID: "ses_1",
          agent: "build",
          model: "example",
          mode: "default",
          system: { role: "system" },
          prompt,
          tools: [tool],
          emit: (part) => parts.push(part),
          ...request,
        },
        signal,
      )
      return parts
    },
  }
}

const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
const assistant = (text: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text }] })
const text = (parts: LanguageModelV3StreamPart[]) =>
  parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")
const finish = (parts: LanguageModelV3StreamPart[]) => parts.find((part) => part.type === "finish")!
const callsOf = (parts: LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "tool-call")

// The messages OpenCode adds after running a step's tool calls.
function ran(parts: LanguageModelV3StreamPart[], value: string): LanguageModelV3Prompt {
  const calls = callsOf(parts)
  return [
    {
      role: "assistant",
      content: [
        ...(text(parts) ? [{ type: "text" as const, text: text(parts) }] : []),
        ...calls.map((call) => ({
          type: "tool-call" as const,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          input: JSON.parse(call.input),
        })),
      ],
    },
    {
      role: "tool",
      content: calls.map((call) => ({
        type: "tool-result" as const,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: { type: "text" as const, value },
      })),
    },
  ]
}

test("keeps one process and sends only the new message", async () => {
  const t = setup()
  const first = await t.run([user("hello")])
  expect(text(first)).toBe("Echo: hello")
  expect(finish(first).finishReason.unified).toBe("stop")
  expect(finish(first).usage.inputTokens).toEqual({ total: 950, noCache: 100, cacheRead: 850, cacheWrite: 0 })
  expect(finish(first).usage.outputTokens).toEqual({ total: 50, reasoning: 20, text: 30 })
  await t.run([user("hello"), assistant("Echo: hello"), user("again")])
  expect(t.methods()).toEqual(["session/new", "session/prompt", "session/prompt"])
  expect(t.prompts()[1]).toBe(JSON.stringify([{ type: "text", text: "again" }]))
  expect(await t.sessions.title("ses_1", 10)).toBe("Fixture title")
})

test("hands a tool to OpenCode and continues the same turn with its result", async () => {
  const t = setup()
  const prompt: LanguageModelV3Prompt = [user("twice")]
  const first = await t.run(prompt)
  expect(finish(first).finishReason.unified).toBe("tool-calls")
  expect(callsOf(first)).toMatchObject([{ toolName: "lookup", input: '{"q":"1"}' }])
  expect(callsOf(first)[0]!.providerExecuted).toBeUndefined()
  prompt.push(...ran(first, "A"))
  const second = await t.run(prompt)
  expect(callsOf(second)).toMatchObject([{ toolName: "lookup", input: '{"q":"2"}' }])
  prompt.push(...ran(second, "B"))
  expect(text(await t.run(prompt))).toBe("Results: A B")
  expect(t.methods()).toEqual(["session/new", "session/prompt"])
  // OpenCode asks for permission itself when it runs the tool.
  expect(t.asked).toEqual([])
})

test("a message sent while tools run steers the open turn", async () => {
  const t = setup()
  const first = await t.run([user("call x")])
  const last = await t.run([user("call x"), ...ran(first, "A"), user("also this")])
  expect(text(last)).toBe("Result: A")
  expect(t.prompts()[1]).toContain("also this")
})

test("a tool slower than the MCP limit is delivered in a new prompt", async () => {
  const t = setup({ parkMs: 50 })
  const first = await t.run([user("call x")])
  await Bun.sleep(300)
  expect(t.methods()).toEqual(["session/new", "session/prompt", "session/cancel"])
  const last = await t.run([user("call x"), ...ran(first, "LATE")])
  expect(finish(last).finishReason.unified).toBe("stop")
  expect(t.methods()).toEqual(["session/new", "session/prompt", "session/cancel", "session/prompt"])
  expect(t.prompts()[1]).toContain("LATE")
  expect(t.prompts()[1]).toContain("did not cancel")
})

test("OpenCode stopping during a tool ends the turn at once", async () => {
  const t = setup()
  const first = await t.run([user("call x")])
  t.sessions.idle("ses_1")
  const next = await t.run([user("call x"), ...ran(first, "stopped"), user("new plan")])
  expect(text(next)).toBe("Echo: new plan")
  expect(t.methods()).toEqual(["session/new", "session/prompt", "session/cancel", "session/prompt"])
})

test("an interrupt cancels the turn and keeps the conversation", async () => {
  const t = setup()
  const abort = new AbortController()
  const running = t.run([user("wait")], {}, abort.signal)
  while (!t.methods().includes("session/prompt")) await Bun.sleep(10)
  abort.abort()
  expect(running).rejects.toThrow()
  await running.catch(() => {})
  expect(text(await t.run([user("wait"), assistant("Partial"), user("go on")]))).toBe("Echo: go on")
  expect(t.methods()).toEqual(["session/new", "session/prompt", "session/cancel", "session/prompt"])
  expect(t.prompts()[1]).not.toContain("Partial")
})

test("an undo forks at the last shared turn", async () => {
  const t = setup()
  const one: LanguageModelV3Prompt = [user("one")]
  await t.run(one)
  const two: LanguageModelV3Prompt = [...one, assistant("Echo: one"), user("two")]
  await t.run(two)
  await t.run([...one, assistant("Echo: one"), user("other")])
  expect(t.methods()).toEqual(["session/new", "session/prompt", "session/prompt", "session/fork", "session/prompt"])
  const fork = t.calls().find((call) => call.method === "session/fork")!
  expect(fork.params._meta.jetbrains.air.fork.messageId).toBe("step-3")
  expect(t.prompts()[2]).toBe(JSON.stringify([{ type: "text", text: "other" }]))
})

test("an edit without a shared turn rebuilds from OpenCode's history", async () => {
  const t = setup()
  await t.run([user("one")])
  await t.run([user("changed"), assistant("Something else"), user("next")])
  expect(t.methods()).toEqual(["session/new", "session/prompt", "session/new", "session/prompt"])
  expect(t.prompts()[1]).toContain("<conversation-checkpoint>")
  expect(t.prompts()[1]).toContain("Something else")
})

test("resumes after a restart, and rebuilds when Antigravity lost the conversation", async () => {
  const storage = new Map<string, any>()
  const first = setup({ storage })
  await first.run([user("one")])
  await first.sessions.close()
  const saved = storage.get("sessions/ses_1")
  const prompt = [user("one"), assistant("Echo: one"), user("two")]

  // A record from another folder must not be reused.
  const moved = setup({ storage })
  await moved.run(prompt)
  expect(moved.methods()[0]).toBe("session/new")

  const lost = setup({ storage, env: { FIXTURE_LOST: "1" } })
  storage.set("sessions/ses_1", { ...saved, directory: lost.directory })
  await lost.run(prompt)
  expect(lost.methods()).toEqual(["session/resume", "session/new", "session/prompt"])
  expect(lost.prompts()[0]).toContain("Echo: one")
})

test("a tool result that arrives after a reload goes to the resumed conversation", async () => {
  const storage = new Map<string, any>()
  const old = setup({ storage })
  const first = await old.run([user("call x")])
  await old.sessions.close()
  const next = setup({ storage })
  const saved = storage.get("sessions/ses_1")
  storage.set("sessions/ses_1", { ...saved, directory: next.directory })
  const last = await next.run([user("call x"), ...ran(first, "EDITED")])
  expect(finish(last).finishReason.unified).toBe("stop")
  expect(next.methods()).toEqual(["session/resume", "session/prompt"])
  expect(next.prompts()[0]).toContain("EDITED")
})

test("a cached model uses the plugin that is loaded now", async () => {
  const signal = new AbortController().signal
  const calls: string[] = []
  const closed = Promise.withResolvers<void>()
  const unload = Current.load("p", async () => void calls.push("old"))
  await Current.run("p", {} as Request, signal)
  void unload(() => closed.promise.then(() => void calls.push("closed")))
  const waiting = Current.run("p", {} as Request, signal)
  const stop = Current.load("p", async () => void calls.push("new"))
  await Bun.sleep(20)
  expect(calls).toEqual(["old"])
  closed.resolve()
  await waiting
  expect(calls).toEqual(["old", "closed", "new"])
  await stop(async () => {})
  expect(Current.run("p", {} as Request, signal, 10)).rejects.toThrow("not loaded")
  expect(Current.run("p", {} as Request, AbortSignal.abort(new Error("stopped")), 10)).rejects.toThrow()
})

test("a change of instructions resumes in the same process", async () => {
  const t = setup()
  await t.run([user("one")])
  await t.run([user("one"), assistant("Echo: one"), user("two")], { system: { role: "another role" } })
  expect(t.methods()).toEqual(["session/new", "session/prompt", "session/resume", "session/prompt"])
  expect(t.processes()).toBe(1)
})

test("sessions share one process and keep their tools and replies apart", async () => {
  const t = setup()
  const [a, b] = await Promise.all([t.run([user("call a")]), t.run([user("call b")], { sessionID: "ses_2" })])
  expect(callsOf(a)).toMatchObject([{ input: '{"q":"a"}' }])
  expect(callsOf(b)).toMatchObject([{ input: '{"q":"b"}' }])
  const [first, second] = await Promise.all([
    t.run([user("call a"), ...ran(a, "A")]),
    t.run([user("call b"), ...ran(b, "B")], { sessionID: "ses_2" }),
  ])
  expect([text(first), text(second)]).toEqual(["Result: A", "Result: B"])
  expect(t.processes()).toBe(1)
})

test("stopping one session leaves the others running", async () => {
  const t = setup()
  const abort = new AbortController()
  const running = t.run([user("wait")], {}, abort.signal).catch(() => "stopped")
  const other = await t.run([user("call x")], { sessionID: "ses_2" })
  while (!t.prompts().some((prompt) => prompt.includes("wait"))) await Bun.sleep(10)
  abort.abort()
  expect(await running).toBe("stopped")
  await t.sessions.remove("ses_1")
  expect(text(await t.run([user("call x"), ...ran(other, "X")], { sessionID: "ses_2" }))).toBe("Result: X")
  expect(t.processes()).toBe(1)
})

test("warming starts the process that the first message uses", async () => {
  const t = setup()
  await Promise.all([t.sessions.warm(), t.sessions.warm()])
  expect(t.processes()).toBe(1)
  await t.run([user("hello")])
  expect(t.processes()).toBe(1)
  // Only the resume that signs in, then the real conversation.
  expect(t.methods()).toEqual(["session/resume", "session/new", "session/prompt"])
})

test("inactivity cancels only the stuck turn and never retries it", async () => {
  const t = setup({ inactivityMs: 100 })
  await expect(t.run([user("wait")])).rejects.toThrow("stopped responding")
  expect(t.methods()).toEqual(["session/new", "session/prompt", "session/cancel"])
  expect(text(await t.run([user("next")]))).toBe("Echo: next")
})

test("permission and parked tool waits are excluded from inactivity", async () => {
  const t = setup({ inactivityMs: 100, permissionDelay: 180 })
  expect(text(await t.run([user("native")]))).toBe("allow")
  const tool = await t.run([user("call x")])
  await Bun.sleep(180)
  expect(text(await t.run([user("call x"), ...ran(tool, "ok")]))).toBe("Result: ok")
})

test("idle entries release memory and restore their saved history", async () => {
  const t = setup({ idleMs: 40 })
  await t.run([user("one")])
  await Bun.sleep(200)
  expect(t.sessions.status("ses_1").retained).toBe(0)
  await t.run([user("one"), assistant("Echo: one"), user("two")])
  expect(t.methods()).toContain("session/resume")
  expect(t.prompts()[1]).not.toContain("Echo: one")
})

test("new process handles new work while an older turn drains", async () => {
  const t = setup()
  const first = await t.run([user("call x")])
  await t.sessions.recycle()
  await t.run([user("next")], { sessionID: "ses_2" })
  expect(t.processes()).toBe(2)
  expect(t.sessions.status("ses_2").draining).toBe(1)
  expect(text(await t.run([user("call x"), ...ran(first, "A")]))).toBe("Result: A")
  expect(t.sessions.status("ses_2").draining).toBe(0)
})

test("a different account cannot resume or delete the previous conversation", async () => {
  let account = "one"
  const t = setup({ account: () => account })
  await t.run([user("one")])
  const old = await t.sessions.record("ses_1")
  account = "two"
  await t.sessions.recycle()
  await expect(t.sessions.clean("ses_1", old!.agySessionID)).rejects.toThrow("changed")
  await t.run([user("one"), assistant("Echo: one"), user("two")])
  expect(t.methods()).toEqual(["session/new", "session/prompt", "session/new", "session/prompt"])
  const record = await t.sessions.record("ses_1")
  expect(record?.account).toBe("two")
  await t.sessions.clean("ses_1", record!.agySessionID)
  expect(t.methods().at(-1)).toBe("clean")
  expect(await t.sessions.record("ses_1")).toBeUndefined()
})

test("replacing the process waits for running turns and keeps conversations", async () => {
  const t = setup()
  const first = await t.run([user("call x")])
  await t.sessions.recycle()
  const history: LanguageModelV3Prompt = [user("call x"), ...ran(first, "A")]
  expect(text(await t.run(history))).toBe("Result: A")
  await Bun.sleep(200)
  expect(text(await t.run([...history, assistant("Result: A"), user("next")]))).toBe("Echo: next")
  expect(t.processes()).toBe(2)
  expect(t.methods()).toEqual(["session/new", "session/prompt", "session/resume", "session/prompt"])
})

test("session setup can take longer than the host idle timeout", async () => {
  const t = setup({ hostIdleMs: 40, env: { FIXTURE_OPEN_DELAY: "150" } })
  expect(text(await t.run([user("slow setup")]))).toBe("Echo: slow setup")
  expect(t.processes()).toBe(1)
})

test("an idle process stops, but not during a turn", async () => {
  const t = setup({ hostIdleMs: 60 })
  const first = await t.run([user("call x")])
  await Bun.sleep(250)
  const history: LanguageModelV3Prompt = [user("call x"), ...ran(first, "A")]
  expect(text(await t.run(history))).toBe("Result: A")
  expect(t.processes()).toBe(1)
  await Bun.sleep(400)
  expect(text(await t.run([...history, assistant("Result: A"), user("next")]))).toBe("Echo: next")
  expect(t.processes()).toBe(2)
})

test("a side call runs in a copy that is deleted afterwards", async () => {
  const t = setup()
  await t.run([user("one")])
  const history = [user("one"), assistant("Echo: one")]
  expect(text(await t.run([...history, user("summarize")], { sessionID: undefined, sourceID: "ses_1" }))).toBe(
    "Echo: summarize",
  )
  while (!t.methods().includes("clean")) await Bun.sleep(10)
  expect(t.methods()).toEqual(["session/new", "session/prompt", "session/fork", "session/prompt", "clean"])
  // The chat's own conversation is untouched.
  await t.run([...history, user("two")])
  expect(t.methods().at(-1)).toBe("session/prompt")
})

test.each([
  ["allow", "allow", false],
  ["deny", "deny", true],
] as const)("Antigravity's own tools ask OpenCode first: %s", async (permission, reply, isError) => {
  const t = setup({ permission })
  const parts = await t.run([user("native")])
  expect(t.asked).toEqual(["write_file"])
  expect(callsOf(parts)).toMatchObject([{ toolName: "patch", providerExecuted: true }])
  expect(parts.find((part) => part.type === "tool-result")).toMatchObject({ isError })
  expect(text(parts)).toBe(reply)
})

test("a plain rejection stops the turn", async () => {
  const t = setup({ permission: "cancel" })
  await t.run([user("native")])
  expect(t.methods()).toContain("session/cancel")
})

test("a failed prompt surfaces its error and the next one starts clean", async () => {
  const t = setup()
  expect(t.run([user("quota")])).rejects.toThrow("RESOURCE_EXHAUSTED")
  await Bun.sleep(200)
  expect(text(await t.run([user("quota"), user("hello")]))).toBe("Echo: hello")
})
