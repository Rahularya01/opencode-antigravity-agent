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

export interface Handlers {
  readonly notify: (method: string, params: unknown) => void
  // Requests from Antigravity. Anything it throws answers with an error.
  readonly request: (method: string, params: unknown) => Promise<unknown>
  readonly closed: (error: Error) => void
}

export type Connection = ReturnType<typeof connect>

// Newline-delimited JSON-RPC over the stdio of one `agy acp` process.
export function connect(child: ChildProcessWithoutNullStreams, handlers: Handlers) {
  const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  let serial = 0
  let closed: Error | undefined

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

  child.stderr.resume()
  child.stdin.on("error", () => close(new Error("Antigravity CLI closed its input")))
  child.on("error", (error) => close(new Error(`Could not start Antigravity CLI: ${error.message}`)))
  child.on("close", (code) => {
    close(new Error(`Antigravity CLI stopped${code ? ` with code ${code}` : ""}. Run /antigravity-doctor.`))
  })
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    if (closed || !line.trim()) return
    let message: Record<string, unknown>
    try {
      message = JSON.parse(line)
    } catch {
      // A stray log line on stdout must not end the conversation.
      return
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) return
    if (typeof message.method === "string") {
      if (typeof message.id === "string" || typeof message.id === "number")
        return void answer(message.id, message.method, message.params)
      return handlers.notify(message.method, message.params)
    }
    if (typeof message.id !== "number") return
    const call = waiting.get(message.id)
    if (!call) return
    waiting.delete(message.id)
    if (message.error) {
      const error = message.error as Record<string, unknown>
      return call.reject(new RpcError(Number(error.code), String(error.message)))
    }
    if (!("result" in message)) return call.reject(new Error("Missing Antigravity RPC result"))
    call.resolve(message.result)
  })

  return {
    get closed() {
      return closed
    },
    notify: (method: string, params: object) => send({ method, params }),
    request<T>(method: string, params: object, timeout?: number): Promise<T> {
      if (closed) return Promise.reject(closed)
      if (!child.stdin.writable) return Promise.reject(new Error("Antigravity CLI input is closed"))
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
        waiting.set(id, { resolve: settle((value: unknown) => resolve(value as T)), reject: settle(reject) })
        send({ id, method, params })
      })
    },
    // Closing stdin lets Antigravity save the conversation before it exits.
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return
      await new Promise<void>((resolve) => {
        if (child.pid === undefined) return resolve()
        const timer = setTimeout(() => child.kill(), 3000)
        const force = setTimeout(() => child.kill("SIGKILL"), 6000)
        child.once("close", () => {
          clearTimeout(timer)
          clearTimeout(force)
          resolve()
        })
        child.stdin.end()
      })
    },
  }
}
