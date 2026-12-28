import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import { randomBytes } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { McpServer } from "../agy/protocol"
import { original, record, short } from "./names"
import type { Result } from "./result"

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"]
const MAX_BODY = 50 * 1024 * 1024

type Call = (name: string, input: Record<string, unknown>) => Promise<Result>

interface Offer {
  readonly tools: readonly LanguageModelV3FunctionTool[]
  readonly call: Call
}

export type ToolServer = ReturnType<typeof make>

// A loopback MCP server that offers each session's tools to Antigravity under its own path. It runs nothing itself:
// `call` waits until OpenCode has run the tool. The address stays the same for its whole life, because Antigravity
// renames the tools of a server that moves.
export function make() {
  const token = "Bearer " + randomBytes(32).toString("hex")
  const offers = new Map<string, Offer>()
  let listening: Promise<{ server: Server; port: number }> | undefined

  async function handle(name: string, method: string, params: any) {
    if (method === "initialize")
      return {
        protocolVersion: VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[1],
        capabilities: { tools: {} },
        serverInfo: { name: "OpenCode", version: "1.0.0" },
      }
    if (method === "ping") return {}
    const offer = offers.get(name)
    if (method === "tools/list")
      return {
        tools: (offer?.tools ?? []).map((tool) => ({
          name: short(tool.name, name),
          description: tool.description,
          inputSchema: tool.inputSchema,
          // Offer the tool by name from the start instead of behind `call_mcp_tool`.
          _meta: { "antigravity/alwaysLoad": true },
        })),
      }
    if (method !== "tools/call") throw { code: -32601, message: "Unsupported method" }
    const tool = offer && original(params?.name, offer.tools, name)
    if (!tool) throw { code: -32602, message: "This tool is no longer available." }
    return offer.call(tool, record(params.arguments))
  }

  async function listen() {
    const server = createServer(async (request, response) => {
      const reject = (status: number) => void response.writeHead(status).end()
      const name = /^\/mcp\/(\w+)$/.exec(request.url ?? "")?.[1]
      // An Origin header means a web page is calling.
      if (request.headers.origin || request.headers.authorization !== token || !name) return reject(403)
      if (request.method !== "POST") return reject(405)
      const chunks: Buffer[] = []
      let size = 0
      try {
        for await (const chunk of request) {
          size += chunk.length
          if (size > MAX_BODY) return reject(413)
          chunks.push(chunk)
        }
      } catch {
        return
      }
      let message: any
      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      } catch {
        return reject(400)
      }
      if (message?.id === undefined || message.id === null) return reject(202)
      const body = await handle(name, message.method, message.params).then(
        (result) => ({ result }),
        (error) => ({ error: { code: error?.code ?? -32603, message: String(error?.message ?? error) } }),
      )
      if (response.destroyed) return
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }))
    })
    // A parked call stays open for minutes.
    server.requestTimeout = 0
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Could not start the local OpenCode tool server")
    return { server, port: address.port }
  }

  return {
    async offer(name: string, tools: readonly LanguageModelV3FunctionTool[], call: Call): Promise<McpServer[]> {
      if (tools.length === 0) return []
      listening ??= listen().catch((error) => {
        listening = undefined
        throw error
      })
      const { port } = await listening
      offers.set(name, { tools, call })
      return [
        { type: "http", name, url: `http://127.0.0.1:${port}/mcp/${name}`, headers: [{ name: "Authorization", value: token }] },
      ]
    },
    withdraw: (name: string) => void offers.delete(name),
    async close() {
      offers.clear()
      const active = await listening?.catch(() => undefined)
      active?.server.close()
      active?.server.closeAllConnections?.()
    },
  }
}
