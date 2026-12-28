import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import { randomBytes } from "node:crypto"
import { createServer } from "node:http"
import type { McpServer } from "../agy/protocol"
import { original, record, SERVER, short } from "./names"
import type { Result } from "./result"

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"]
const MAX_BODY = 50 * 1024 * 1024

export interface ToolServer {
  readonly servers: readonly McpServer[]
  readonly close: () => void
}

// A loopback MCP server that offers OpenCode's tools to one Antigravity process. It runs nothing itself: `call` waits
// until OpenCode has run the tool.
export async function serve(
  tools: readonly LanguageModelV3FunctionTool[],
  call: (name: string, input: Record<string, unknown>) => Promise<Result>,
): Promise<ToolServer> {
  if (tools.length === 0) return { servers: [], close() {} }
  const token = "Bearer " + randomBytes(32).toString("hex")
  const definitions = tools.map((tool) => ({
    name: short(tool.name),
    description: tool.description,
    inputSchema: tool.inputSchema,
    // Offer the tool by name from the start instead of behind `call_mcp_tool`.
    _meta: { "antigravity/alwaysLoad": true },
  }))

  async function handle(method: string, params: any) {
    if (method === "initialize")
      return {
        protocolVersion: VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[1],
        capabilities: { tools: {} },
        serverInfo: { name: "OpenCode", version: "1.0.0" },
      }
    if (method === "ping") return {}
    if (method === "tools/list") return { tools: definitions }
    if (method !== "tools/call") throw { code: -32601, message: "Unsupported method" }
    const name = original(params?.name, tools)
    if (!name) throw { code: -32602, message: "This tool is no longer available." }
    return call(name, record(params.arguments))
  }

  const server = createServer(async (request, response) => {
    const reject = (status: number) => void response.writeHead(status).end()
    // An Origin header means a web page is calling.
    if (request.headers.origin || request.headers.authorization !== token || request.url !== "/mcp") return reject(403)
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
    const body = await handle(message.method, message.params).then(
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
  return {
    servers: [
      {
        type: "http",
        name: SERVER,
        url: `http://127.0.0.1:${address.port}/mcp`,
        headers: [{ name: "Authorization", value: token }],
      },
    ],
    close() {
      server.close()
      server.closeAllConnections?.()
    },
  }
}
