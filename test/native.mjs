// Runs the installed OpenCode with this plugin and a scripted `agy`. No account, model or user data is involved.
//   node test/native.mjs [path to opencode]
import assert from "node:assert/strict"
import { OpenCode } from "@opencode/client/promise"
import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const home = realpathSync(mkdtempSync(join(tmpdir(), "oc-agy-test-")))
const project = join(home, "project")
const log = join(home, "log.jsonl")
const config = join(project, "opencode.json")
const agy = join(home, "agy")
const env = { ...process.env, HOME: home, OPENCODE_AGY_PATH: agy, FIXTURE_LOG: log }
delete env.OPENAI_API_KEY
for (const name of ["DATA", "CONFIG", "STATE", "CACHE"]) env[`XDG_${name}_HOME`] = join(home, name.toLowerCase())

function run(prompt, ...args) {
  const result = spawnSync(
    process.argv[2] || "opencode",
    ["run", "--standalone", "--format", "json", "--model", "antigravity-agent/example#low", ...args, prompt],
    { cwd: project, env, encoding: "utf8", timeout: 90_000 },
  )
  if (result.error) throw result.error
  const events = result.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line))
  const failure = events.find((event) => event.type === "error")
  assert(!failure && events.length > 0, JSON.stringify(failure) ?? result.stderr.slice(-2000))
  return {
    session: events[0].sessionID,
    text: events
      .filter((event) => event.type === "text")
      .map((event) => event.part.text)
      .join(""),
    tools: events.filter((event) => event.type === "tool_use").map((event) => event.part),
  }
}
// A change of the configured plugins makes a running OpenCode unload this one and load it again.
async function reload() {
  const server = spawn(process.argv[2] || "opencode", ["serve", "--port", "0"], {
    cwd: project,
    env,
    stdio: ["ignore", "pipe", "ignore"],
  })
  try {
    let output = ""
    const [url, password] = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`OpenCode did not start: ${output}`)), 30_000)
      server.stdout.on("data", (chunk) => {
        output += chunk
        const found = [/https?:\/\/[\d.\w]+:\d+/.exec(output)?.[0], /server password (\S+)/.exec(output)?.[1]]
        if (!found[0] || !found[1]) return
        clearTimeout(timer)
        resolve(found)
      })
    })
    const client = OpenCode.make({
      baseUrl: url,
      headers: { Authorization: "Basic " + Buffer.from(`opencode:${password}`).toString("base64") },
    })
    const model = { providerID: "antigravity-agent", id: "quick" }
    const { id: sessionID } = await client.session.create({ location: { directory: project }, model })
    const ask = async (text) => {
      await client.session.prompt({ sessionID, text })
      await client.experimental.session.wait({ sessionID })
      const reply = (await client.session.context({ sessionID }))
        .filter((message) => message.type === "assistant")
        .at(-1)
      assert(!reply.error, JSON.stringify(reply.error))
      return reply.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("")
    }
    assert((await ask("before")).includes("Echo:"))
    const promptCount = calls("session/prompt").length
    for (const [name, expected] of Object.entries({
      status: "Context 1000 / 200000",
      usage: "94%",
      doctor: "local MCP ping passed",
      conversations: "Current",
      clean: "Permanently delete",
      debug: "enabled",
      restart: "new process",
    })) {
      await client.session.command({ sessionID, name: `antigravity-${name}`, text: "" })
      const forms = await client.session.form.list({ sessionID })
      const form = forms.at(-1)
      assert(form?.fields[0].description.includes(expected), `${name}: ${JSON.stringify(forms)}`)
      if (name === "doctor") assert(form.fields[0].description.includes("quick"))
      await client.session.form.cancel({ sessionID, formID: form.id })
    }
    assert.equal(calls("session/prompt").length, promptCount, "commands do not call a model")
    assert.equal(calls("clean").length, 0, "cancel keeps the saved conversation")
    await client.session.command({ sessionID, name: "antigravity-clean", text: "" })
    const confirmation = (await client.session.form.list({ sessionID })).at(-1)
    await client.session.form.reply({ sessionID, formID: confirmation.id, answer: { action: "delete" } })
    for (let i = 0; i < 100 && !calls("clean").length; i++) await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(calls("clean").length, 1, "confirmation deletes only the scripted CLI copy")
    assert.equal(calls("clean")[0].params.length, 3)
    await ask("after cleanup")
    const imageModels = await client.model.list({ location: { directory: project }, types: ["image"] })
    assert(
      imageModels.data.some((m) => m.providerID === "antigravity-image" && m.id === "nano-banana"),
      "Nano Banana is registered as an OpenCode image model",
    )
    const rpcGet = await client.rpc.call({
      rpcID: "antigravity.image-model",
      method: "get",
      location: { directory: project },
      input: {},
    })
    assert(
      rpcGet.output.models.some((m) => m.id === "antigravity-image/nano-banana"),
      JSON.stringify(rpcGet),
    )
    const rpcSet = await client.rpc.call({
      rpcID: "antigravity.image-model",
      method: "set",
      location: { directory: project },
      input: { model: "antigravity-image/nano-banana" },
    })
    assert.equal(rpcSet.output.selected, "antigravity-image/nano-banana", JSON.stringify(rpcSet))
    await client.rpc.call({
      rpcID: "antigravity.image-model",
      method: "set",
      location: { directory: project },
      input: { model: null },
    })
    // Adding or removing a plugin restarts every plugin after it.
    const settings = JSON.parse(readFileSync(config, "utf8"))
    const other = join(home, "other")
    mkdirSync(other)
    writeFileSync(
      join(other, "package.json"),
      '{ "name": "other", "type": "module", "main": "index.js", "exports": "./index.js" }',
    )
    writeFileSync(join(other, "index.js"), 'export default { id: "other", setup() {} }\n')
    writeFileSync(config, JSON.stringify({ ...settings, plugins: [other, ...settings.plugins] }))
    await new Promise((resolve) => setTimeout(resolve, 2000))
    const started = calls("start").length
    assert((await ask("after")).includes("Echo:"), "a chat goes on after a reload")
    // The tool itself changes the config, so the reload happens while the turn waits for its result.
    const script =
      "const f='opencode.json',fs=require('fs'),c=JSON.parse(fs.readFileSync(f));c.plugins.shift();fs.writeFileSync(f,JSON.stringify(c))"
    const command = `node -e "${script}" && sleep 3 && echo EDITED`
    await ask(`opencode shell ${JSON.stringify({ command })}`)
    const prompt = JSON.stringify(calls("session/prompt").at(-1).params.prompt)
    assert(prompt.includes("EDITED"), "a result that arrives after a reload still reaches Antigravity")
    return { started, ended: calls("start").length }
  } finally {
    const exited = new Promise((resolve) => server.once("exit", resolve))
    server.kill()
    await exited
  }
}
const calls = (method) =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((call) => call.method === method)
    : []

async function signIn(client, directory) {
  const target = { integrationID: "antigravity-agent", location: { directory } }
  const oauth = client.integration.oauth
  const begin = async () => {
    const { data } = await oauth.connect({ ...target, methodID: "agy-google" })
    assert.equal(data.mode, "auto")
    assert.equal(data.url, "https://accounts.google.com/example")
    const folder = calls("login").at(-1).params.home
    assert(folder.startsWith(join(home, ".agy-profiles", "google-")))
    return { folder, attempt: { ...target, attemptID: data.attemptID } }
  }
  const cancelled = await begin()
  await oauth.cancel(cancelled.attempt)
  const failed = await begin()
  writeFileSync(join(failed.folder, "failed"), "")
  const wait = async (attempt) => {
    for (let i = 0; i < 100; i++) {
      const { data } = await oauth.status(attempt)
      if (data.status !== "pending") return data.status
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.fail("OAuth did not settle")
  }
  assert.equal(await wait(failed.attempt), "failed")
  assert(!existsSync(failed.folder))
  assert(!existsSync(cancelled.folder))
  const success = await begin()
  writeFileSync(join(success.folder, "approved"), "")
  assert.equal(await wait(success.attempt), "complete")
  const { data } = await client.integration.get(target)
  assert.equal(data.connections.filter((item) => item.method === "oauth").length, 1)
  const account = data.connections.find((item) => item.label === "test@example.org")
  assert(account)
  const extra = async () =>
    (await client.model.list({ location: target.location })).data.some(
      (model) => model.providerID === target.integrationID && model.id === "extra",
    )
  const checkCatalog = async (expected) => {
    for (let i = 0; i < 60; i++) {
      if ((await extra()) === expected) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.fail(`Expected signed-in model availability: ${expected}`)
  }
  await checkCatalog(true)
  await client.credential.remove({ credentialID: account.id })
  await checkCatalog(false)
  assert.equal(calls("logout").at(-1)?.params.home, success.folder)
  const next = await begin()
  writeFileSync(join(next.folder, "approved"), "")
  assert.equal(await wait(next.attempt), "complete")
  await checkCatalog(true)
  return next.folder
}

async function imageGeneration() {
  const globalDir = join(home, "config", "opencode")
  mkdirSync(globalDir, { recursive: true })
  writeFileSync(
    join(globalDir, "opencode.json"),
    JSON.stringify({ plugins: [pathToFileURL(process.env.TEST_INSTALLED_PLUGIN || root).href] }),
  )
  const server = spawn(process.argv[2] || "opencode", ["serve", "--port", "0"], {
    cwd: project,
    env,
    stdio: ["ignore", "pipe", "ignore"],
  })
  try {
    let output = ""
    const [url, password] = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`OpenCode did not start: ${output}`)), 30_000)
      server.stdout.on("data", (chunk) => {
        output += chunk
        const found = [/https?:\/\/[\d.\w]+:\d+/.exec(output)?.[0], /server password (\S+)/.exec(output)?.[1]]
        if (!found[0] || !found[1]) return
        clearTimeout(timer)
        resolve(found)
      })
    })
    const client = OpenCode.make({
      baseUrl: url,
      headers: { Authorization: "Basic " + Buffer.from(`opencode:${password}`).toString("base64") },
    })
    await client.location.get({ location: { directory: globalDir } })
    for (let i = 0; i < 40; i++) {
      const list = await client.model.list({ location: { directory: globalDir }, types: ["image"] })
      if (list.data.some((m) => m.providerID === "antigravity-image" && m.id === "nano-banana")) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const generated = await client.experimental.generate.image({
      model: { providerID: "antigravity-image", id: "nano-banana" },
      prompt: "image-ok",
      aspect: "1:1",
    })
    assert.equal(generated.images.length, 1, "Nano Banana generates one image through OpenCode")
    assert.equal(generated.images[0].mime, "image/png")
    const edited = await client.experimental.generate.image({
      model: { providerID: "antigravity-image", id: "nano-banana" },
      prompt: "image-edit",
      images: [{ data: generated.images[0].data, mime: generated.images[0].mime }],
    })
    assert.equal(edited.images.length, 1, "Nano Banana edits a reference image through OpenCode")
    assert.equal(edited.images[0].mime, "image/jpeg")
    if (process.platform === "linux") return await signIn(client, globalDir)
  } finally {
    const exited = new Promise((resolve) => server.once("exit", resolve))
    server.kill()
    await exited
  }
}

try {
  mkdirSync(project)
  writeFileSync(agy, `#!/bin/sh\nexec "${process.execPath}" "${join(root, "test", "fixture.mjs")}" "$@"\n`)
  chmodSync(agy, 0o755)
  writeFileSync(join(project, "note.txt"), "NOTE_CONTENT")
  writeFileSync(join(project, "AGENTS.md"), "PROJECT_RULE")
  writeFileSync(
    config,
    JSON.stringify({
      plugins: [
        {
          package: pathToFileURL(process.env.TEST_INSTALLED_PLUGIN || root).href,
          options: { aliases: { quick: "example" }, efforts: { build: "low" } },
        },
      ],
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
  assert(
    resumes.some((id) => id.startsWith("00000000-")),
    "a project that used Antigravity warms it at start",
  )
  const prompt = JSON.stringify(calls("session/prompt").at(-1).params.prompt)
  assert(prompt.includes("NOTE_CONTENT") && !prompt.includes("conversation-checkpoint"))

  run("in a fork", "--session", first.session, "--fork")
  assert.equal(calls("session/fork").length, 1, "an OpenCode fork copies the conversation")

  const denied = run("native secret.txt")
  assert(denied.text.includes("deny"), "an OpenCode deny rule covers Antigravity's own tools")
  assert.equal(denied.tools[0].tool, "patch")
  assert(run("native allowed.txt").text.includes("allow"))

  const processes = await reload()
  assert(processes.ended > processes.started, "the reload during a tool started a new process")
  const signedIn = await imageGeneration()
  if (process.platform === "linux") {
    assert(run("signed in").text.includes("Echo:"))
    assert.equal(calls("start").at(-1).params.home, signedIn)
    const auth = (action, ...args) => {
      const result = spawnSync(
        process.argv[2] || "opencode",
        ["auth", "--standalone", action, "antigravity-agent", ...args],
        { cwd: project, env, encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] },
      )
      assert.equal(result.status, 0, result.stderr)
    }
    for (const profile of ["work", "personal"]) {
      mkdirSync(join(home, ".agy-profiles", profile), { recursive: true })
      auth("login", "--method", "agy-login", "--answer", `profile=${profile}`)
      assert(run("profile test").text.includes("Echo:"))
      assert.equal(calls("start").at(-1).params.home, join(home, ".agy-profiles", profile))
    }
    auth("switch", "Antigravity Agent")
    assert(run("switch test").text.includes("Echo:"))
    assert.equal(calls("start").at(-1).params.home, join(home, ".agy-profiles", "work"))
  }
  console.log(
    "Native OpenCode: tools, instructions, effort, resume, fork, attachments, permissions, image generation and reloads passed.",
  )
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
