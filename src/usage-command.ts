import type { Plugin } from "@opencode/plugin"
import { parseUsage, type Interface as Cli, type Limit } from "./agy/cli"
import type { Sessions } from "./sessions"
import type { Catalog } from "./provider"
import type { Config } from "./config"
import { decode } from "./sync/record"

export function format(limits: readonly Limit[], threshold = 0) {
  if (limits.length === 0) return "Antigravity reported no usage limits."
  return limits
    .map((limit) => {
      const reset = limit.resets ? new Date(limit.resets) : undefined
      const when = reset && !Number.isNaN(reset.getTime()) ? `, resets ${reset.toLocaleString()}` : ""
      const low = threshold > 0 && /^\d+(\.\d+)?%$/.test(limit.remaining) && parseFloat(limit.remaining) <= threshold
      return `${low ? "Low quota · " : ""}${limit.group} · ${limit.window}: ${limit.remaining} left${when}`
    })
    .join("\n")
}

export function describe(state: ReturnType<Sessions["status"]>, catalog: ReturnType<Catalog["status"]>) {
  const m = state.metrics
  return [
    catalog.problem ?? `Connected · ${catalog.models.length} models`,
    `CLI ${state.version ?? "version unknown"} · ${state.running ? "started" : "idle"} · ${state.draining} draining`,
    `${state.active} active / ${state.retained} retained · ${state.starts} starts · ${state.rebuilds} rebuilds`,
    `ACP startup ${state.startupMs} ms · debugging ${state.debug ? "on" : "off"}`,
    catalog.refreshed && `Catalog updated ${new Date(catalog.refreshed).toLocaleString()}`,
    m && `${m.model} · ${m.effort ?? "default effort"} · ${m.mode} · ${m.source}`,
    m && `Context ${m.used ?? "?"} / ${m.size ?? "?"} tokens`,
    m && `First token ${m.firstMs ?? "–"} ms · elapsed ${m.elapsedMs ?? "–"} ms · history ${m.syncMs} ms`,
    m && `OpenCode tools: ${m.tools} (${m.toolsMs} ms waiting) · Antigravity native: ${m.native}`,
  ]
    .filter(Boolean)
    .join("\n")
}

export async function register(
  ctx: Plugin.Context,
  cli: Cli,
  sessions: Sessions,
  catalog: Catalog,
  options: Config,
  signal: AbortSignal,
) {
  const pending = new Map<string, { sessionID: string; conversation: string; expires: number }>()
  const show = (sessionID: string, title: string, description: string, confirm = false) =>
    ctx.session.form.create({
      sessionID,
      title: `Antigravity · ${title}`,
      fields: [
        {
          key: "action",
          type: "string",
          title,
          description,
          options: [
            { value: "close", label: confirm ? "Cancel" : "Close" },
            ...(confirm ? [{ value: "delete", label: "Delete this Antigravity conversation" }] : []),
          ],
        },
      ],
    })
  const list = () => {
    const items = catalog
      .status()
      .models.map(
        (m) => `${m.name} (${m.id}) · ${m.efforts.join(", ") || "default"} · context ${m.contextWindow ?? "unknown"}`,
      )
    if (items.length > 0 && options.imageGeneration)
      items.push("Nano Banana (antigravity-image/nano-banana) · image generation")
    return items.join("\n")
  }
  await ctx.command.transform((editor) => {
    function add(name: string, title: string, read: (sessionID: string) => string | Promise<string>) {
      editor.add({
        name: `antigravity-${name}`,
        description: `Antigravity: ${title}`,
        async execute({ sessionID }) {
          await show(sessionID, title, await read(sessionID))
        },
      })
    }
    add("usage", "Usage limits", async () => {
      const executable = cli.which()
      if (!executable) return "Check your Antigravity CLI installation and executable path."
      try {
        return format(parseUsage(await cli.run(executable, ["usage"], signal)), options.quotaWarningPercent)
      } catch {
        return "Could not read usage. Check `agy login --status` and `agy usage`."
      }
    })
    add("status", "Session status", (id) => describe(sessions.status(id), catalog.status()))
    add("models", "Available models", () => list() || catalog.status().problem || "No models found.")
    add("refresh", "Refresh models", async () => {
      await catalog.refresh()
      return catalog.status().problem ?? list()
    })
    add("debug", "Toggle diagnostics", () =>
      sessions.toggleDebug()
        ? "Local timing and tool counts enabled. Prompts and tool arguments are excluded."
        : "Diagnostics disabled.",
    )
    add("restart", "Restart the CLI", async () => {
      await sessions.recycle()
      await catalog.switched()
      const problem = catalog.status().problem
      if (problem) return problem
      await sessions.warm()
      return "A new process is ready. Existing turns can finish on the previous process."
    })
    add("doctor", "Connection checks", async () => {
      if (!cli.which()) return "CLI missing or not executable. Check OPENCODE_AGY_PATH and the executable option."
      await catalog.refresh()
      const state = catalog.status()
      const checks = ["CLI executable found", state.problem ?? `Signed in · ${state.models.length} models`]
      try {
        await ctx.storage.get("models")
        checks.push("Plugin storage readable")
      } catch {
        checks.push("Plugin storage read failed")
      }
      if (!state.problem) {
        try {
          await sessions.check()
          checks.push("ACP initialized · local MCP ping passed")
        } catch {
          checks.push("ACP or MCP failed. Check `agy update` and loopback access.")
        }
      }
      for (const [agent, mode] of Object.entries(options.modes))
        if (mode === "auto" || mode === "accept-edits") checks.push(`${agent}: ${mode} can skip OpenCode approval.`)
      return checks.join("\n")
    })
    add("conversations", "Saved conversations", async (id) => {
      const lines: string[] = []
      let after: string | undefined
      do {
        const page = await ctx.storage.scan({ prefix: "sessions/", after, limit: 100 })
        for (const item of page.entries) {
          const record = decode(item.value)
          if (!record || record.directory !== ctx.location.directory || record.account !== catalog.account()) continue
          lines.push(
            `${item.key === `sessions/${id}` ? "Current · " : ""}${item.key.slice(9)} → ${record.agySessionID}`,
          )
        }
        after = page.next
      } while (after && lines.length < 100)
      return lines.length
        ? [...lines, "Use /antigravity-clean in the target session to remove its saved copy."].join("\n")
        : "No linked conversations."
    })
    editor.add({
      name: "antigravity-clean",
      description: "Confirm deletion of this session’s Antigravity copy",
      async execute({ sessionID }) {
        const record = await sessions.record(sessionID)
        if (!record) {
          await show(sessionID, "Cleanup", "No linked conversation.")
          return
        }
        const form = await show(
          sessionID,
          "Delete saved copy?",
          `Permanently delete ${record.agySessionID} from Antigravity? OpenCode keeps the chat and can rebuild it. Confirm within 2 minutes.`,
          true,
        )
        for (const [key, value] of pending)
          if (value.expires <= Date.now() || value.sessionID === sessionID) pending.delete(key)
        pending.set(form.id, { sessionID, conversation: record.agySessionID, expires: Date.now() + 120_000 })
      },
    })
  })
  return {
    async settle(id: string, sessionID: string, confirmed: boolean) {
      const action = pending.get(id)
      if (!action || action.sessionID !== sessionID) return
      pending.delete(id)
      if (!confirmed || signal.aborted) return
      if (action.expires <= Date.now()) return show(sessionID, "Cleanup", "Confirmation expired.")
      try {
        await catalog.ready()
        await sessions.clean(sessionID, action.conversation)
      } catch {
        return show(sessionID, "Cleanup", "Could not confirm deletion. Check the session and try again when idle.")
      }
      await show(sessionID, "Cleanup", "Deleted the saved Antigravity copy.")
    },
  }
}
