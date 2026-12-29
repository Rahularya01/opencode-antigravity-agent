import { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"
import packageJson from "../package.json" with { type: "json" }
import { real, type Interface as Cli } from "./agy/cli"
import type { ToolCall } from "./agy/protocol"
import type { Permission } from "./agy/session"
import * as Current from "./current"
import * as Instructions from "./instructions"
import { AGENT_HEADER, FORK_HEADER, KIND_HEADER, make as makeModel } from "./language-model/model"
import * as AntigravityProvider from "./provider"
import { make as makeSessions } from "./sessions"
import { asks } from "./tools/native"
import * as UsageCommand from "./usage-command"

const { ID } = AntigravityProvider
const TITLE_MS = 30_000
// Projects that used Antigravity this recently start its process before the first message.
const RECENT_MS = 7 * 24 * 60 * 60_000
const MODES = new Set(["default", "accept-edits", "auto", "plan"])

function parseModes(value: unknown): Record<string, string> {
  // Antigravity's plan mode backs up the limits of OpenCode's Plan agent.
  const modes: Record<string, string> = { plan: "plan" }
  if (!value || typeof value !== "object") return modes
  for (const [agent, mode] of Object.entries(value)) {
    if (!MODES.has(mode)) throw new Error(`Antigravity mode for "${agent}" must be one of ${[...MODES].join(", ")}`)
    modes[agent] = mode
  }
  return modes
}

// Tests pass a fake `agy` here.
export const make = (fake?: Cli) =>
  Plugin.define({
    id: "local.provider.antigravity",
    async setup(ctx) {
      const lifetime = new AbortController()
      const modes = parseModes(ctx.options.modes)
      const cli = fake ?? real(typeof ctx.options.executable === "string" ? ctx.options.executable : undefined)
      const scope = { providerID: ID }

      async function permission(input: { sessionID: string; agent: string; tool: ToolCall }): Promise<Permission> {
        try {
          for (const ask of asks(input.tool, ctx.location.directory))
            await ctx.permission.assert({ sessionID: input.sessionID, agent: input.agent || undefined, ...ask } as never)
          return "allow"
        } catch (error) {
          // A rule or a rejection with feedback refuses one call. A plain rejection stops the turn.
          return (error as { _tag?: string } | undefined)?._tag === "Tool.Error" ? "deny" : "cancel"
        }
      }

      const catalog = await AntigravityProvider.register(ctx, cli, lifetime.signal)
      const sessions = makeSessions({
        cli,
        permission,
        storage: ctx.storage,
        directory: ctx.location.directory,
        version: packageJson.version,
        context: catalog.context,
      })
      const usedKey = `used/${createHash("sha256").update(ctx.location.directory).digest("hex").slice(0, 16)}`
      let marked = 0
      const run: typeof sessions.run = (request, signal) => {
        // Hourly is precise enough.
        if (Date.now() - marked > 60 * 60_000) {
          marked = Date.now()
          void ctx.storage.set(usedKey, marked).catch(() => {})
        }
        return sessions.run(request, signal)
      }
      const project = JSON.stringify([ctx.location.directory, ctx.location.workspaceID])
      const unload = Current.load(project, run)
      // The first real message reports any problem.
      const warm = () => void (cli.which() && sessions.warm().catch(() => {}))
      const used = await ctx.storage.get(usedKey)
      if (typeof used === "number" && Date.now() - used < RECENT_MS) warm()
      await Instructions.register(ctx, ID)
      await UsageCommand.register(ctx, cli)

      await ctx.aisdk.hook(
        "sdk",
        (event) => {
          if (event.model.providerID !== ID) return
          event.sdk = {
            languageModel: (modelID: string) =>
              makeModel(modelID, {
                provider: ID,
                run: (request, signal) => Current.run(project, request, signal),
                mode: (agent) => modes[agent] ?? "default",
              }),
          }
        },
        scope,
      )
      await ctx.session.hook(
        "model.request",
        async (event) => {
          event.headers[KIND_HEADER] = event.kind
          event.headers[AGENT_HEADER] = event.agent
          if (event.kind !== "primary") return
          const session = await ctx.session.get({ sessionID: event.sessionID })
          if (session.fork) event.headers[FORK_HEADER] = session.fork.sessionID
        },
        scope,
      )
      // Antigravity already retries API failures. Replaying the turn here would spend the quota twice.
      await ctx.session.hook(
        "retry",
        (event) => {
          event.decision = { retry: false }
        },
        scope,
      )
      // Antigravity names its conversations at no extra cost.
      await ctx.session.hook(
        "title",
        async (event) => {
          const title = await sessions.title(event.sessionID, TITLE_MS)
          if (title) return void (event.result = title)
          const messages = await ctx.session.context({ sessionID: event.sessionID })
          const first = messages.find((message) => message.type === "user")
          event.result = first?.text.trim().split(/\r?\n/)[0]?.slice(0, 72) || "Antigravity chat"
        },
        scope,
      )
      // A finished subagent is rarely messaged again, so its conversation closes early unless its own work can still wake it.
      await ctx.session.hook("experimental.idle", async (event) => {
        if (event.background.length > 0) return
        const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined)
        if (session?.parentID) sessions.retire(event.sessionID)
      })

      void (async () => {
        const events = ctx.event.subscribe({
          types: [
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.created",
            "session.model.selected",
            "session.deleted",
            "credential.switched",
          ],
          signal: lifetime.signal,
        })
        for await (const event of events) {
          if (event.type === "session.deleted") await sessions.remove(event.data.sessionID)
          // The user may have just signed in, or switched account.
          else if (event.type === "credential.switched") {
            if (event.data.integrationID !== ID) continue
            void sessions.recycle()
            void catalog.refresh()
          } else if (event.type === "session.created") {
            if (event.data.model?.providerID === ID && event.data.location.directory === ctx.location.directory) warm()
          } else if (event.type === "session.model.selected") {
            if (event.data.model.providerID !== ID) continue
            const session = await ctx.session.get({ sessionID: event.data.sessionID }).catch(() => undefined)
            if (session?.location.directory === ctx.location.directory) warm()
          } else sessions.idle(event.data.sessionID)
        }
      })().catch((error) => {
        if (!lifetime.signal.aborted) console.warn("Antigravity Agent: event subscription stopped.", error)
      })

      return async () => {
        lifetime.abort()
        await unload(sessions.close)
      }
    },
  })

export default make()
