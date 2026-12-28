import { Model, Provider, type Plugin } from "@opencode/plugin"
import { parseModels, type CatalogModel, type Interface as Cli } from "./agy/cli"

export const ID = Provider.ID.make("antigravity-agent")
export const NAME = "Antigravity Agent"
const PACKAGE = "@local/antigravity-agent"
const CATALOG_KEY = "models"
const REFRESH_MS = 60 * 60_000

type Problem = { readonly message: string; readonly url?: string }

export interface Catalog {
  readonly refresh: () => Promise<void>
  // Antigravity reports a model's window only while it runs.
  readonly context: (model: string, size: number) => void
}

export async function register(ctx: Plugin.Context, cli: Cli, signal: AbortSignal): Promise<Catalog> {
  const load = async () => {
    const saved = await ctx.storage.get(CATALOG_KEY)
    return Array.isArray(saved) ? (saved as unknown as CatalogModel[]) : []
  }
  let models = await load()
  let refreshing: Promise<void> | undefined

  await ctx.integration.transform((editor) => {
    editor.update(ID, (integration) => {
      integration.name = NAME
    })
    editor.method.update({ integrationID: ID, method: { id: "agy-login", type: "external", label: "Antigravity CLI" } })
  })
  await ctx.provider.transform((editor) => {
    editor.add({
      info: {
        ...Provider.Info.empty(ID),
        name: NAME,
        // A listed model means `agy` is signed in, so there is nothing left to connect.
        activation: models.length > 0 ? "enabled" : "auto",
        package: `aisdk:${PACKAGE}`,
      },
      models: models.map((model) => ({
        ...Model.Info.default(ID, Model.ID.make(model.id)),
        name: model.name,
        capabilities: { tools: true, input: ["text", "image", "pdf", "audio", "video"], output: ["text"] },
        // Antigravity does not report output limits. 0 means unknown in OpenCode.
        limit: { context: model.contextWindow ?? 1_000_000, output: 0 },
        // The subscription covers usage.
        cost: [],
        variants: model.efforts.map((effort) => ({ id: Model.VariantID.make(effort), settings: { effort } })),
      })),
    })
  })

  async function update(next: CatalogModel[]) {
    if (JSON.stringify(next) === JSON.stringify(models)) return
    models = next
    await ctx.storage.set(CATALOG_KEY, JSON.parse(JSON.stringify(next)))
    await ctx.provider.reload()
  }

  async function report(problem?: Problem) {
    const connection = await ctx.integration.connection.active(ID)
    if (!connection) return
    await ctx.integration.connection.status({
      integrationID: ID,
      connection,
      status: problem && { status: "needs_auth", ...problem },
    })
  }

  async function check() {
    const executable = cli.which()
    if (!executable)
      return report({
        message: "Antigravity CLI is not installed. Install it, then run `agy login`.",
        url: "https://antigravity.google/docs/cli",
      })
    try {
      await cli.run(executable, ["login", "--status"], signal)
    } catch {
      if (signal.aborted) return
      return report({ message: "Antigravity CLI is signed out. Run `agy login` in a terminal." })
    }
    const listed = parseModels(await cli.run(executable, ["models"], signal))
    if (listed.length === 0) return report({ message: "Antigravity CLI listed no models. Run `agy models` to check." })
    // Another project may have measured a window since this one loaded.
    const saved = await load()
    await update(
      listed.map((model) => {
        const contextWindow = saved.find((item) => item.id === model.id)?.contextWindow
        return contextWindow === undefined ? model : { ...model, contextWindow }
      }),
    )
    await report()
  }

  function refresh() {
    refreshing ??= check()
      .catch((error) => {
        if (!signal.aborted) console.warn("Antigravity Agent: could not refresh models.", error)
      })
      .finally(() => {
        refreshing = undefined
      })
    return refreshing
  }

  // Without a saved list there is no model to pick, so the first start waits for it. Later ones refresh behind the scenes.
  if (models.length === 0 && cli.which()) await refresh()
  else void refresh()
  const timer = setInterval(refresh, REFRESH_MS)
  timer.unref?.()
  signal.addEventListener("abort", () => clearInterval(timer), { once: true })

  return {
    refresh,
    context(id, size) {
      const model = models.find((item) => item.id === id)
      if (!model || model.contextWindow === size) return
      void update(models.map((item) => (item.id === id ? { ...item, contextWindow: size } : item))).catch(() => {})
    },
  }
}
