// Two small turns with your real Antigravity account. They use quota, so they need --live.
//   node test/live.mjs --live [path to opencode] [model]
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const [opencode = "opencode", model = "gemini-helium#low"] = process.argv.slice(2).filter((arg) => arg !== "--live")
if (!process.argv.includes("--live")) throw new Error("Pass --live to spend quota on two real turns")
// Antigravity writes to the system temp folder without asking, so the project lives elsewhere.
const project = mkdtempSync(join(homedir(), ".oc-agy-live-"))

function run(prompt, ...args) {
  const result = spawnSync(
    opencode,
    ["run", "--standalone", "--archived", "--format", "json", "--model", `antigravity-agent/${model}`, ...args, prompt],
    { cwd: project, encoding: "utf8", timeout: 180_000 },
  )
  if (result.error) throw result.error
  const events = result.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line))
  assert(
    !events.some((event) => event.type === "error") && events.length > 0,
    result.stdout.slice(-2000) + result.stderr.slice(-2000),
  )
  return {
    session: events[0].sessionID,
    text: events
      .filter((event) => event.type === "text")
      .map((event) => event.part.text)
      .join(""),
    tools: events.filter((event) => event.type === "tool_use").map((event) => event.part.tool),
  }
}

try {
  const marker = randomUUID().slice(0, 8)
  writeFileSync(join(project, "note.txt"), `Marker: ${marker}`)
  writeFileSync(
    join(project, "opencode.json"),
    JSON.stringify({ plugins: [pathToFileURL(fileURLToPath(new URL("../", import.meta.url))).href] }),
  )
  const first = run("Read note.txt with OpenCode's read tool, then reply with only the marker.")
  assert(first.tools.includes("read") && first.text.includes(marker), JSON.stringify(first))
  const second = run("Repeat the marker without calling a tool.", "--session", first.session)
  assert(second.tools.length === 0 && second.text.includes(marker), JSON.stringify(second))
  console.log("Live: an OpenCode tool call and a resumed conversation passed.")
} finally {
  rmSync(project, { recursive: true, force: true })
}
