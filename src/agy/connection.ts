import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
  }
}

export const SESSION_NOT_FOUND = -32002

export interface Handlers {
  readonly notify: (method: string, params: any) => void
  // Requests from Antigravity. Anything it throws answers with an error.
  readonly request: (method: string, params: any) => Promise<unknown>
  readonly closed: (error: Error) => void
}

export type Connection = ReturnType<typeof connect>

// Newline-delimited JSON-RPC over the stdio of one `agy acp` process.
export function connect(child: ChildProcessWithoutNullStreams, handlers: Handlers) {
  const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
  let serial = 0
  let closed: Error | undefined
  let stderr = ""

  function close(error: Error) {
    if (closed) return
    closed = error
    for (const call of waiting.values()) call.reject(error)
    waiting.clear()
    handlers.closed(error)
  }

  function send(message: object) {
    if (closed || !child.stdin.writable) return
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
  }

  async function answer(id: number | string, method: string, params: unknown) {
    try {
      send({ id, result: await handlers.request(method, params) })
    } catch (error) {
      send({ id, error: { code: -32601, message: error instanceof Error ? error.message : String(error) } })
    }
  }

  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-2000)
  })
  child.stdin.on("error", () => close(new Error("Antigravity CLI closed its input")))
  child.on("error", (error) => close(new Error(`Could not start Antigravity CLI: ${error.message}`)))
  child.on("close", (code) => {
    const detail = code ? stderr.trim().split("\n").at(-1) : undefined
    close(new Error(`Antigravity CLI stopped${code ? ` with code ${code}` : ""}${detail ? `: ${detail}` : ""}`))
  })
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    if (closed || !line.trim()) return
    let message: any
    try {
      message = JSON.parse(line)
    } catch {
      // A stray log line on stdout must not end the conversation.
      return
    }
    if (message.method !== undefined) {
      if (message.id !== undefined && message.id !== null) return void answer(message.id, message.method, message.params)
      return handlers.notify(message.method, message.params)
    }
    const call = waiting.get(message.id)
    if (!call) return
    waiting.delete(message.id)
    if (message.error) return call.reject(new RpcError(message.error.code, String(message.error.message)))
    call.resolve(message.result)
  })

  return {
    get closed() {
      return closed
    },
    notify: (method: string, params: object) => send({ method, params }),
    request<T>(method: string, params: object, timeout?: number): Promise<T> {
      if (closed) return Promise.reject(closed)
      const id = ++serial
      return new Promise<T>((resolve, reject) => {
        const timer =
          timeout === undefined
            ? undefined
            : setTimeout(() => {
                waiting.delete(id)
                reject(new Error(`Antigravity CLI did not answer ${method} within ${timeout / 1000} seconds`))
              }, timeout)
        const settle =
          <A>(done: (value: A) => void) =>
          (value: A) => {
            clearTimeout(timer)
            done(value)
          }
        waiting.set(id, { resolve: settle(resolve), reject: settle(reject) })
        send({ id, method, params })
      })
    },
    // Closing stdin lets Antigravity save the conversation before it exits.
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => child.kill(), 3000)
        child.once("close", () => {
          clearTimeout(timer)
          resolve()
        })
        if (child.pid === undefined) return resolve()
        child.stdin.end()
      })
    },
  }
}
