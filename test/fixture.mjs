#!/usr/bin/env node
// A scripted stand-in for `agy`. The last text block of a prompt picks what it does, so no model or account is involved.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

const FAKE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])
const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9])

const [command, ...rest] = process.argv.slice(2)
const record = (entry) =>
  process.env.FIXTURE_LOG && appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(entry) + "\n")
if (command === "login") {
  if (rest.includes("--status")) {
    if (existsSync(join(homedir(), "approved"))) console.log("Signed in as test@example.org")
    process.exit(process.env.FIXTURE_SIGNED_OUT ? 1 : 0)
  }
  record({ method: "login", params: { home: homedir() } })
  console.log("  https://accounts.google.com/example")
  const until = Date.now() + 15000
  while (!existsSync(join(homedir(), "approved"))) {
    if (Date.now() > until || existsSync(join(homedir(), "failed"))) process.exit(1)
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  process.exit(0)
}
if (command === "logout") {
  record({ method: "logout", params: { home: homedir() } })
  process.exit(0)
}
if (command === "models") {
  if (existsSync(join(homedir(), "approved"))) console.log("extra\tExtra")
  console.log("Fetching available models...\nexample-low\tExample (Low)\nexample-high\tExample (High)")
  process.exit(0)
}
if (command === "usage") {
  console.log("Example models\tWeekly Limit Remaining\t94%\t2030-01-01T00:00:00Z")
  process.exit(0)
}
if (command === "conversations") {
  record({ method: "clean", params: rest })
  process.exit(0)
}
if (command !== "acp") process.exit(1)
record({ method: "start", params: { home: homedir() } })

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
const options = () => [
  { id: "model", currentValue: "other", options: [{ value: "other" }, { value: "example" }] },
  { id: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
  { id: "mode", currentValue: "default", options: [{ value: "default" }, { value: "plan" }] },
]
let serial = 0
const answers = new Map()
const sessions = new Map()

// One conversation. Several run side by side in one process.
function open(sessionId, server) {
  const s = { sessionId, server, configOptions: options(), turn: undefined }
  const update = (update) => send({ method: "session/update", params: { sessionId, update } })
  const say = (text) =>
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId: `step-${++serial}` })
  const ask = (toolCall) =>
    new Promise((resolve) => {
      const id = `ask-${++serial}`
      answers.set(id, resolve)
      send({
        id,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall,
          options: [
            { kind: "allow_once", optionId: "allow" },
            { kind: "reject_once", optionId: "deny" },
          ],
        },
      })
    })

  async function mcp(method, params, signal) {
    const response = await fetch(server.url, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json", [server.headers[0].name]: server.headers[0].value },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++serial, method, params }),
    })
    const { result, error } = await response.json()
    if (error) throw new Error(error.message)
    return result
  }

  // Reports the call over ACP, makes it over MCP, then repeats the update, as Antigravity does.
  async function call(name, input, signal) {
    const id = `call-${process.pid}-${++serial}`
    const tool = {
      toolCallId: id,
      name: `mcp_${server.name}_${name}`,
      kind: "other",
      title: name,
      rawInput: { ...input, toolSummary: "Fixture" },
    }
    update({ sessionUpdate: "tool_call", status: "in_progress", ...tool })
    if ((await ask(tool)).optionId !== "allow") throw new Error("OpenCode tool was not allowed")
    const result = await mcp("tools/call", { name, arguments: input }, signal)
    update({ sessionUpdate: "tool_call_update", status: "completed", ...tool })
    return result.content.map((part) => part.text ?? part.type).join("")
  }

  async function run(text, prompt, signal) {
    const [verb, ...words] = text.split("\n")[0].split(" ")
    if (verb === "quota") throw new Error("RESOURCE_EXHAUSTED: quota exceeded")
    if (verb === "wait") {
      say("Partial")
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
    }
    // Any OpenCode tool: `opencode read {"path":"a.txt"}`
    if (verb === "opencode") return say(`Result: ${await call(words[0], JSON.parse(words.slice(1).join(" ")), signal)}`)
    if (verb === "call") return say(`Result: ${await call("lookup", { q: words[0] }, signal)}`)
    if (verb === "twice") {
      const first = await call("lookup", { q: "1" }, signal)
      return say(`Results: ${first} ${await call("lookup", { q: "2" }, signal)}`)
    }
    if (verb === "image-ok" || verb === "image-edit" || verb === "image-503") {
      const brainRoot = process.env.FIXTURE_BRAIN_ROOT || join(homedir(), ".gemini", "antigravity-cli", "brain")
      const brainDir = join(brainRoot, sessionId)
      const uploadedDir = join(brainDir, ".user_uploaded")
      mkdirSync(uploadedDir, { recursive: true })
      const images = prompt.filter((block) => block.type === "image")
      for (let i = 0; i < images.length; i++)
        writeFileSync(join(uploadedDir, `uploaded_${i}.jpg`), Buffer.from(images[i].data, "base64"))
      const subagentCall = {
        toolCallId: `img-${++serial}`,
        name: "invoke_subagent",
        kind: "other",
        title: "Run invoke_subagent",
        rawInput: { TypeName: "image-generator", Role: "Image Generator", Prompt: text },
      }
      const allowed = await ask(subagentCall)
      if (allowed.optionId !== "allow") return say("Image generator was denied.")
      if (verb === "image-ok") {
        // Also test that a disallowed tool is rejected by the image runner.
        const shellCall = {
          toolCallId: `sh-${++serial}`,
          name: "run_command",
          kind: "execute",
          title: "Run shell",
          rawInput: { CommandLine: "echo nope" },
        }
        const shellOutcome = await ask(shellCall)
        record({ method: "image-shell-outcome", params: shellOutcome })
        const out = join(brainDir, "generated.png")
        writeFileSync(out, FAKE_PNG)
        return say(out)
      }
      if (verb === "image-edit") {
        const out = join(brainDir, "edited.jpg")
        writeFileSync(out, FAKE_JPEG)
        return say(out)
      }
      return say("Image editing failed (`HTTP 503 UNAVAILABLE: No capacity available for model gemini-nano-banana-3`).")
    }
    if (verb === "native") {
      const tool = {
        toolCallId: `native-${++serial}`,
        name: "write_file",
        kind: "edit",
        title: "File a.txt",
        rawInput: { Path: words[0] ?? "a.txt", Content: "x" },
      }
      update({ sessionUpdate: "tool_call", status: "pending", ...tool })
      const outcome = await ask(tool)
      update({
        sessionUpdate: "tool_call_update",
        status: outcome.optionId === "allow" ? "completed" : "failed",
        ...tool,
      })
      return say(outcome.optionId ?? outcome.outcome)
    }
    say(`Echo: ${text.split("\n")[0]}`)
  }

  s.prompt = async ({ prompt }) => {
    // A second prompt steers the running turn: the first ends and the second carries on.
    if (s.turn) {
      s.turn.handover()
      return new Promise((resolve, reject) => s.turn.done.then(resolve, reject))
    }
    const controller = new AbortController()
    const text = prompt.findLast((block) => block.type === "text").text
    const done = run(text, prompt, controller.signal).then(
      () => {
        update({ sessionUpdate: "session_info_update", title: "Fixture title" })
        update({
          sessionUpdate: "usage_update",
          used: 1000,
          size: 200_000,
          _meta: {
            antigravity: {
              turnUsage: { inputTokens: 100, cachedReadTokens: 850, outputTokens: 50, thoughtTokens: 20 },
            },
          },
        })
        return { stopReason: "end_turn" }
      },
      (error) => {
        if (controller.signal.aborted) return { stopReason: "cancelled" }
        throw error
      },
    )
    const steered = Promise.withResolvers()
    s.turn = { controller, done, handover: () => steered.resolve({ stopReason: "end_turn" }) }
    const finished = done.finally(() => (s.turn = undefined))
    finished.catch(() => {})
    return Promise.race([finished, steered.promise])
  }
  s.mcp = mcp
  sessions.set(sessionId, s)
  return s
}

async function start(sessionId, params) {
  const s = open(sessionId, params.mcpServers[0])
  if (s.server) await s.mcp("tools/list", {})
  return { sessionId, configOptions: s.configOptions }
}

const methods = {
  initialize: () => ({
    protocolVersion: 1,
    agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, fork: {}, close: {} } },
  }),
  "session/new": (params) => start(`agy-${process.pid}-${++serial}`, params),
  "session/fork": (params) => start(`fork-${process.pid}-${++serial}`, params),
  "session/resume"(params) {
    if (process.env.FIXTURE_LOST || /^0+-/.test(params.sessionId)) throw new Error("Session not found")
    return start(params.sessionId, params)
  },
  "session/close": ({ sessionId }) => (sessions.delete(sessionId), {}),
  "session/set_config_option"({ sessionId, configId, value }) {
    const { configOptions } = sessions.get(sessionId)
    configOptions.find((option) => option.id === configId).currentValue = value
    return { configOptions }
  },
  "session/prompt": (params) => sessions.get(params.sessionId).prompt(params),
  "session/cancel": ({ sessionId }) => sessions.get(sessionId)?.turn?.controller.abort(new Error("cancelled")),
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line)
  if (!method) {
    answers.get(id)?.(result.outcome)
    continue
  }
  record({ method, params: { ...params, mcpServers: undefined } })
  Promise.resolve()
    .then(() => methods[method](params))
    .then(
      (result) => id !== undefined && send({ id, result }),
      (error) => id !== undefined && send({ id, error: { code: -32000, message: error.message } }),
    )
}
process.exit(0)
