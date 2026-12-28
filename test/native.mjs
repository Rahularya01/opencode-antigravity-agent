// Runs the installed OpenCode with this plugin and a scripted `agy`. No account, model or user data is involved.
//   node test/native.mjs [path to opencode]
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const home = realpathSync(mkdtempSync(join(tmpdir(), "oc-agy-test-")))
const project = join(home, "project")
const log = join(home, "log.jsonl")
const agy = join(home, "agy")
const env = { ...process.env, OPENCODE_AGY_PATH: agy, FIXTURE_LOG: log }
for (const name of ["DATA", "CONFIG", "STATE", "CACHE"]) env[`XDG_${name}_HOME`] = join(home, name.toLowerCase())

function run(prompt, ...args) {
  const result = spawnSync(
    process.argv[2] || "opencode",
    ["run", "--standalone", "--format", "json", "--model", "antigravity-agent/example#low", ...args, prompt],
    { cwd: project, env, encoding: "utf8", timeout: 90_000 },
  )
  if (result.error) throw result.error
  const events = result.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
  const failure = events.find((event) => event.type === "error")
  assert(!failure && events.length > 0, JSON.stringify(failure) ?? result.stderr.slice(-2000))
  return {
    session: events[0].sessionID,
    text: events.filter((event) => event.type === "text").map((event) => event.part.text).join(""),
    tools: events.filter((event) => event.type === "tool_use").map((event) => event.part),
  }
}
const calls = (method) =>
  existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((call) => call.method === method)
    : []

try {
  mkdirSync(project)
  writeFileSync(agy, `#!/bin/sh\nexec "${process.execPath}" "${join(root, "test", "fixture.mjs")}" "$@"\n`)
  chmodSync(agy, 0o755)
  writeFileSync(join(project, "note.txt"), "NOTE_CONTENT")
  writeFileSync(join(project, "AGENTS.md"), "PROJECT_RULE")
  writeFileSync(
    join(project, "opencode.json"),
    JSON.stringify({
      plugins: [pathToFileURL(root).href],
      permissions: [{ action: "edit", resource: "secret.txt", effect: "deny" }],
    }),
  )

  const first = run('opencode read {"path":"note.txt"}')
  assert.equal(first.tools.length, 1, "OpenCode runs the tool exactly once")
  assert.equal(first.tools[0].tool, "read")
  assert(first.text.includes("NOTE_CONTENT"), "the result reaches Antigravity")
  const system = calls("session/new")[0].params._meta.antigravity.systemPrompt.append
  assert(system.includes("PROJECT_RULE") && system.includes("mcp_opencode_"))
  assert(calls("session/set_config_option").some((call) => call.params.value === "low"))

  const second = run("hello again", "--session", first.session, "--file", join(project, "note.txt"))
  assert(second.text.includes("Echo:"))
  assert.equal(calls("session/new").length, 1, "the conversation is resumed, not rebuilt")
  // The all-zero ID only signs Antigravity in ahead of the first message.
  const resumes = calls("session/resume").map((call) => call.params.sessionId)
  assert.equal(resumes.filter((id) => !id.startsWith("00000000-")).length, 1)
  assert(resumes.some((id) => id.startsWith("00000000-")), "a project that used Antigravity warms it at start")
  const prompt = JSON.stringify(calls("session/prompt").at(-1).params.prompt)
  assert(prompt.includes("NOTE_CONTENT") && !prompt.includes("conversation-checkpoint"))

  run("in a fork", "--session", first.session, "--fork")
  assert.equal(calls("session/fork").length, 1, "an OpenCode fork copies the conversation")

  const denied = run("native secret.txt")
  assert(denied.text.includes("deny"), "an OpenCode deny rule covers Antigravity's own tools")
  assert.equal(denied.tools[0].tool, "patch")
  assert(run("native allowed.txt").text.includes("allow"))
  console.log("Native OpenCode: tools, instructions, effort, resume, fork, attachments and permissions passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
