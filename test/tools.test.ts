import { expect, test } from "bun:test"
import { join, resolve } from "node:path"
import { parseModels, parseUsage } from "../src/agy/cli"
import { instructions } from "../src/instructions"
import { content } from "../src/language-model/convert-message"
import * as Names from "../src/tools/names"
import { artifact, asks, card, patch } from "../src/tools/native"
import { make } from "../src/tools/pending"
import { make as makeServer } from "../src/tools/server"
import { format } from "../src/usage-command"

const result = (text: string) => ({ content: [{ type: "text" as const, text }] })

test("pairs a tool call with its MCP request in either order", async () => {
  let waiting = 0
  const pending = make({ waiting: () => waiting++, unreportedMs: 20 })
  pending.report("1", "read", { path: "a" })
  pending.report("2", "read", { path: "b" })
  const second = pending.request("read", { path: "b" })
  expect(waiting).toBe(1)
  expect(pending.take().map((call) => call.id)).toEqual(["2"])
  pending.resolve("2", result("B"))
  expect(await second).toEqual(result("B"))
  const first = pending.request("read", { path: "a" })
  expect(pending.take().map((call) => call.id)).toEqual(["1"])
  pending.resolve("1", result("A"))
  expect(await first).toEqual(result("A"))
  // Updates that follow a result are not new calls.
  pending.report("1", "read", { path: "a" })
  expect(pending.take()).toEqual([])
  // A call Antigravity never reports still reaches OpenCode.
  const silent = pending.request("read", { path: "c" })
  await Bun.sleep(40)
  const [call] = pending.take()
  expect(call).toMatchObject({ name: "read", input: { path: "c" } })
  pending.clear()
  expect((await silent).isError).toBe(true)
})

test("never dispatch speculative arguments or reuse a result for a different request", async () => {
  const p = make({ waiting() {} })
  p.report("b", "read", { path: "b" })
  const c = p.request("read", { path: "c" })
  expect(p.take()).toEqual([])
  p.report("b", "read", { path: "c" })
  p.report("d", "read", { path: "c" })
  const d = p.request("read", { path: "c" })
  expect(p.take().map((call) => call.id)).toEqual(["b", "d"])
  p.resolve("d", result("second"))
  p.resolve("b", result("first"))
  expect(await Promise.all([c, d])).toEqual([result("first"), result("second")])
  p.clear()
})

test("the tool server needs its token and refuses web pages and unknown tools", async () => {
  const name = "server.with/odd names"
  const server = makeServer()
  const tools = [{ type: "function" as const, name, inputSchema: { type: "object" as const } }]
  const id = Names.server("ses_1", tools)
  const [{ url, headers }] = (await server.offer(id, tools, async (tool) => result(tool))) as [any]
  const rpc = (method: string, params: object, extra: Record<string, string> = {}) =>
    fetch(url, {
      method: "POST",
      headers: { Authorization: headers[0]!.value, ...extra },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    })
  try {
    expect((await rpc("tools/list", {}, { Authorization: "Bearer no" })).status).toBe(403)
    expect((await rpc("tools/list", {}, { Origin: "https://example.com" })).status).toBe(403)
    const list = (await (await rpc("tools/list", {})).json()) as any
    expect(list.result.tools[0].name).toMatch(/^[\w-]+$/)
    expect(list.result.tools[0]._meta).toEqual({ "antigravity/alwaysLoad": true })
    expect(((await (await rpc("tools/call", { name: Names.short(name, id) })).json()) as any).result).toEqual(
      result(name),
    )
    expect(((await (await rpc("tools/call", { name: "shell" })).json()) as any).error.code).toBe(-32602)
    // Another session's name does not open these tools, and closing the session takes them away.
    const other = await fetch(url.replace(id, "opencode_other"), {
      method: "POST",
      headers: { Authorization: headers[0]!.value },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
    expect(((await other.json()) as any).result.tools).toEqual([])
    server.withdraw(id)
    expect(((await (await rpc("tools/call", { name: Names.short(name, id) })).json()) as any).error.code).toBe(-32602)
    expect(await server.offer("empty", [], async () => result(""))).toEqual([])
  } finally {
    await server.close()
  }
})

test("maps Antigravity's tools to OpenCode permissions", () => {
  const ask = (name: string, rawInput: object) =>
    asks({ toolCallId: "1", name, rawInput }, "/work/app").map((item) => [item.action, ...item.resources])
  expect(ask("write_file", { Path: "/work/app/src/a.ts", Content: "x" })).toEqual([["edit", join("src", "a.ts")]])
  expect(ask("write_file", { Path: "/work/app/..hidden", Content: "x" })).toEqual([["edit", "..hidden"]])
  expect(ask("edit_file", { Path: "/etc/hosts", Target: "a", Replacement: "b" })).toEqual([
    ["external_directory", resolve("/etc/*")],
    ["edit", resolve("/etc/hosts")],
  ])
  expect(ask("read_file", { Path: "../other/.env" })).toEqual([
    ["external_directory", resolve("/work/other/*")],
    ["read", resolve("/work/other/.env")],
  ])
  expect(ask("run_command", { CommandLine: "rm -rf x" })).toEqual([["shell", "rm -rf x"]])
  expect(ask("call_mcp_tool", { ServerName: "blender", ToolName: "render" })).toEqual([["blender_render", "*"]])
  expect(ask("define_subagent", {})).toEqual([["antigravity_define_subagent", "*"]])
})

test("draws Antigravity's tools as OpenCode cards", () => {
  const edit = {
    toolCallId: "1",
    name: "edit_file",
    rawInput: { Path: "a.ts", Target: "a\nold\nz", Replacement: "a\nnew\nz" },
  }
  expect(patch(edit)).toBe("*** Begin Patch\n*** Update File: a.ts\n@@\n a\n-old\n+new\n z\n*** End Patch")
  expect(card(edit).name).toBe("patch")
  expect(card({ toolCallId: "1", name: "read_file", rawInput: { Path: "a", StartLine: 5, EndLine: 9 } })).toEqual({
    name: "read",
    input: { path: "a", offset: 5, limit: 5 },
  })
  const secret = card({
    toolCallId: "1",
    name: "call_mcp_tool",
    rawInput: { ServerName: "x", ToolName: "y", Arguments: { token: "SECRET" } },
  })
  expect(JSON.stringify(secret)).not.toContain("SECRET")
  const plan = {
    toolCallId: "1",
    name: "write_file",
    rawInput: { Content: "# Plan", ArtifactMetadata: { UserFacing: true } },
  }
  expect(artifact(plan)).toEqual({ text: "# Plan" })
  expect(artifact(edit)).toBeUndefined()
})

test("reads the model list and usage limits", () => {
  expect(parseModels("Fetching...\nx-high\tX (High)\nx-low\tX (Low)\nplain\tPlain (Beta)\n")).toEqual([
    { id: "x", name: "X", efforts: ["low", "high"] },
    { id: "plain", name: "Plain (Beta)", efforts: [] },
  ])
  const limits = parseUsage(
    "G\tWeekly Limit Remaining\t94%\t2030-01-01T00:00:00Z\nG\tFive Hour Limit Remaining\t100%\t\n",
  )
  expect(limits[1]).toEqual({ group: "G", window: "Five Hour Limit", remaining: "100%" })
  expect(format(limits)).toContain("G · Weekly Limit: 94% left, resets ")
  expect(format([])).toContain("no usage limits")
})

test("passes on OpenCode's instructions without its prompt, date and environment", () => {
  const metadata = {
    experimental: {
      instructions: [
        { key: "core/date", text: "DATE" },
        { key: "core/environment", text: "ENV" },
        { key: "skills", text: "SKILLS" },
      ],
    },
  }
  expect(instructions([{ text: "PROMPT" }, { text: "joined", metadata }, { text: "PLUGIN" }])).toBe("SKILLS\n\nPLUGIN")
})

test("sends attachments and never starts an Antigravity command", () => {
  const blocks = content([
    {
      role: "user",
      content: [
        { type: "text", text: "/etc/hosts is broken" },
        { type: "file", mediaType: "image/png", data: "AQ==" },
        { type: "file", mediaType: "application/pdf", filename: "a.pdf", data: "Ag==" },
        { type: "file", mediaType: "application/zip", filename: "b.zip", data: "Ag==" },
      ],
    },
  ])
  expect(blocks[0]).toEqual({ type: "text", text: "User message: /etc/hosts is broken" })
  expect(blocks[1]).toEqual({ type: "image", mimeType: "image/png", data: "AQ==" })
  expect(blocks[3]).toMatchObject({ type: "resource", resource: { mimeType: "application/pdf", blob: "Ag==" } })
  expect(JSON.stringify(blocks.at(-1))).toContain("left out")
})
