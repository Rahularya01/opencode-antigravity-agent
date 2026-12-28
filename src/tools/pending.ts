import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { failed, type Result } from "./result"

export interface Call {
  readonly id: string
  readonly name: string
  input: Record<string, unknown>
}

interface Entry extends Call {
  // Handed to OpenCode as a tool call.
  taken: boolean
  answer?: (result: Result) => void
  result?: Result
}

interface Request {
  readonly name: string
  readonly input: Record<string, unknown>
  readonly answer: (result: Result) => void
  readonly timer: ReturnType<typeof setTimeout>
}

// Antigravity reports a call over ACP and then makes it over MCP. The two carry no shared ID, so they are paired by name
// and arguments. Parallel calls are reported together but made one at a time.
export function make(input: {
  // An MCP request waits for a result OpenCode does not have yet.
  readonly waiting: () => void
  // How long an MCP request may stay unreported before it gets an ID of its own.
  readonly unreportedMs?: number
}) {
  const calls: Entry[] = []
  const requests: Request[] = []
  // Antigravity keeps sending updates for a call after its result.
  const settled = new Set<string>()

  function remove(entry: Entry) {
    calls.splice(calls.indexOf(entry), 1)
    settled.add(entry.id)
  }

  function pair(entry: Entry, request: Request) {
    clearTimeout(request.timer)
    requests.splice(requests.indexOf(request), 1)
    // The MCP request holds the arguments Antigravity finally settled on.
    if (!entry.taken) entry.input = request.input
    if (entry.result) {
      remove(entry)
      return request.answer(entry.result)
    }
    entry.answer = request.answer
    if (!entry.taken) input.waiting()
  }

  function find<T extends { name: string; input: Record<string, unknown> }>(items: readonly T[], like: Omit<Call, "id">) {
    const named = items.filter((item) => item.name === like.name)
    return named.find((item) => isDeepStrictEqual(item.input, like.input)) ?? named[0]
  }

  function report(id: string, name: string, args: Record<string, unknown>) {
    if (settled.has(id)) return
    const known = calls.find((call) => call.id === id)
    if (known) {
      if (!known.taken && !known.answer) known.input = args
      return
    }
    const entry: Entry = { id, name, input: args, taken: false }
    calls.push(entry)
    const request = find(requests, entry)
    if (request) pair(entry, request)
  }

  return {
    report,
    // Antigravity gave up on a call before making it, for example because its arguments were invalid.
    drop(id: string) {
      const entry = calls.find((call) => call.id === id)
      if (entry && !entry.answer) remove(entry)
    },
    request(name: string, args: Record<string, unknown>) {
      return new Promise<Result>((answer) => {
        const timer = setTimeout(() => report(`agy_${randomUUID()}`, name, args), input.unreportedMs ?? 3000)
        const request = { name, input: args, answer, timer }
        requests.push(request)
        const entry = find(
          calls.filter((call) => !call.answer),
          request,
        )
        if (entry) pair(entry, request)
      })
    },
    // Every reported call OpenCode has not seen, so it can run parallel calls together.
    take(): Call[] {
      const fresh = calls.filter((call) => !call.taken)
      for (const call of fresh) call.taken = true
      return fresh.map(({ id, name, input }) => ({ id, name, input }))
    },
    resolve(id: string, result: Result) {
      const entry = calls.find((call) => call.id === id)
      if (!entry) return
      entry.result = result
      if (!entry.answer) return
      remove(entry)
      entry.answer(result)
    },
    // Only after the turn was cancelled: an earlier answer could start another model call.
    clear() {
      for (const request of requests.splice(0)) {
        clearTimeout(request.timer)
        request.answer(failed("Cancelled."))
      }
      for (const entry of [...calls]) {
        remove(entry)
        entry.answer?.(failed("Cancelled."))
      }
    },
  }
}

export type Pending = ReturnType<typeof make>
