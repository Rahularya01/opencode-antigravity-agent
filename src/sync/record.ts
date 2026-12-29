import type { Plugin } from "@opencode/plugin"

export interface Checkpoint {
  readonly hash: string
  // Antigravity's message ID at the end of a finished turn, where its conversation can be forked.
  readonly messageID?: string
}

export interface Record {
  readonly agySessionID: string
  // Antigravity ties a conversation to the folder it started in.
  readonly directory: string
  readonly history?: readonly Checkpoint[]
  // After a cancel, Antigravity owns the partial reply; history ends at the input it received.
  readonly interrupted?: boolean
  readonly account?: string
}

export type Storage = Pick<Plugin.Context["storage"], "get" | "set" | "remove">

const key = (sessionID: string) => `sessions/${sessionID}`

export function decode(value: unknown): Record | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  const { agySessionID, directory, history, interrupted, account } = value as { [name: string]: unknown }
  if (typeof agySessionID !== "string" || typeof directory !== "string" || !Array.isArray(history)) return
  if (!history.every((item) => item && typeof item === "object" && typeof item.hash === "string")) return
  if (account !== undefined && typeof account !== "string") return
  return { agySessionID, directory, history: history as Checkpoint[], interrupted: interrupted === true, account }
}

export function make(storage: Storage, directory: string) {
  return {
    async get(sessionID: string) {
      const record = decode(await storage.get(key(sessionID)))
      return record?.directory === directory ? record : undefined
    },
    // JSON drops the undefined fields, which storage would reject.
    set: (sessionID: string, record: Record) => storage.set(key(sessionID), JSON.parse(JSON.stringify(record))),
    remove: (sessionID: string) => storage.remove(key(sessionID)),
  }
}
