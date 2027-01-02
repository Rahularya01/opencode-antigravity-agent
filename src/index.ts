import type { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"
import packageJson from "../package.json" with { type: "json" }
import { real, type Interface as Cli } from "./agy/cli"
import type { ToolCall } from "./agy/protocol"
import type { Permission } from "./agy/session"
import * as Current from "./current"
import { AntigravityImageError, start as startImageBridge, type ImageBackend } from "./image/bridge"
import * as ImagePicker from "./image/picker"
import { make as makeImageRunner } from "./image/runner"
import * as Instructions from "./instructions"
import { AGENT_HEADER, FORK_HEADER, KIND_HEADER, make as makeModel } from "./language-model/model"
import * as AntigravityProvider from "./provider"
import { make as makeSessions } from "./sessions"
import { asks } from "./tools/native"
import * as UsageCommand from "./usage-command"
import { config } from "./config"

const { ID } = AntigravityProvider
const TITLE_MS = 30_000
// Projects that used Antigravity this recently start its process before the first message.
const RECENT_MS = 7 * 24 * 60 * 60_000

// Tests pass a fake `agy` here.
export function make(fake?: Cli): Plugin.Plugin {
  return {
    id: "local.provider.antigravity",
    async setup(ctx) {
      const lifetime = new AbortController()
      const options = config(ctx.options)
      const { modes } = options
      const cli = fake ?? real(options.executable)
      for (const [agent, mode] of Object.entries(modes))
        if (mode === "auto" || mode === "accept-edits")
          console.warn(`Antigravity Agent: ${agent} uses ${mode}. Some native calls bypass OpenCode approval.`)
      const scope = { providerID: ID }

      async function permission(input: { sessionID: string; agent: string; tool: ToolCall }): Promise<Permission> {
        try {
          for (const ask of asks(input.tool, ctx.location.directory))
            await ctx.permission.assert({
              sessionID: input.sessionID,
              agent: input.agent || undefined,
              ...ask,
              metadata: { ...ask.metadata, runtime: "Antigravity CLI" },
            })
          return "allow"
        } catch (error) {
          // A rule or a rejection with feedback refuses one call. A plain rejection stops the turn.
          return (error as { _tag?: string } | undefined)?._tag === "Tool.Error" ? "deny" : "cancel"
        }
      }

      let imageBackend: ImageBackend | undefined
      const imageBridge = options.imageGeneration
        ? await startImageBridge(async (request, signal) => {
            if (!imageBackend) throw new AntigravityImageError("Antigravity image generation is still starting.")
            return imageBackend(request, signal)
          })
        : undefined
      try {
        const catalog = await AntigravityProvider.register(ctx, cli, lifetime.signal, options, imageBridge)
        const sessions = makeSessions({
          cli,
          permission,
          storage: ctx.storage,
          directory: ctx.location.directory,
          version: packageJson.version,
          context: catalog.context,
          account: catalog.account,
          hostIdleMs: options.hostIdleMs,
          idleMs: options.idleMs,
          inactivityMs: options.inactivityMs,
          debug: options.debug,
        })
        imageBackend = makeImageRunner({
          host: sessions.host,
          cli,
          directory: ctx.location.directory,
          ready: catalog.ready,
        })
        catalog.onChange(sessions.recycle)
        const usedKey = `used/${createHash("sha256").update(ctx.location.directory).digest("hex").slice(0, 16)}`
        let marked = 0
        const run: typeof sessions.run = async (request, signal) => {
          await catalog.ready()
          // Hourly is precise enough.
          if (Date.now() - marked > 60 * 60_000) {
            marked = Date.now()
            void ctx.storage.set(usedKey, marked).catch(() => {})
          }
          const model = catalog.resolve(request.model)
          return sessions.run(
            {
              ...request,
              model,
              mode: modes[request.agent] ?? "default",
              effort: request.effort ?? options.efforts[request.agent],
            },
            signal,
          )
        }
        const project = JSON.stringify([ctx.location.directory, ctx.location.workspaceID])
        const unload = Current.load(project, run)
        // The first real message reports any problem.
        const warm = () =>
          void (
            options.warmup !== "off" &&
            cli.which() &&
            catalog
              .ready()
              .then(sessions.warm)
              .catch(() => {})
          )
        const used = await ctx.storage.get(usedKey)
        if (options.warmup === "always" || (typeof used === "number" && Date.now() - used < RECENT_MS)) warm()
        await Instructions.register(ctx, ID)
        const commands = await UsageCommand.register(ctx, cli, sessions, catalog, options, lifetime.signal)
        const imagePicker = await ImagePicker.register(ctx)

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
            if (title) {
              event.result = title
              return
            }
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
              "form.replied",
              "form.cancelled",
            ],
            signal: lifetime.signal,
          })
          for await (const event of events) {
            if (event.type === "form.replied" || event.type === "form.cancelled") {
              const submitted = event.type === "form.replied"
              const answer = submitted ? event.data.answer : undefined
              void imagePicker
                .settle(
                  event.data.id,
                  event.data.sessionID,
                  typeof answer?.model === "string" ? answer.model : undefined,
                  submitted,
                )
                .then((handled) => {
                  if (!handled)
                    return commands.settle(
                      event.data.id,
                      event.data.sessionID,
                      submitted && answer?.action === "delete",
                    )
                })
                .catch(() => console.warn("Antigravity form handling failed."))
            } else if (event.type === "session.deleted")
              await sessions
                .remove(event.data.sessionID)
                .catch(() => console.warn("Antigravity session removal failed."))
            // The user may have just signed in, or switched account.
            else if (event.type === "credential.switched") {
              if (event.data.integrationID !== ID) continue
              void sessions.recycle()
              void catalog.switched()
            } else if (event.type === "session.created") {
              if (event.data.model?.providerID === ID && event.data.location.directory === ctx.location.directory)
                warm()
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
          await imageBridge?.close()
          await unload(sessions.close)
        }
      } catch (error) {
        lifetime.abort()
        await imageBridge?.close()
        throw error
      }
    },
  }
}

export default make()
