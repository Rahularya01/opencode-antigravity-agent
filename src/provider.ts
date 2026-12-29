import type { Plugin } from "@opencode/plugin"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { parseModels, type CatalogModel, type Interface as Cli } from "./agy/cli"
import { createHash } from "node:crypto"
import type { Config } from "./config"

export const ID = Provider.ID.make("antigravity-agent")
export const NAME = "Antigravity Agent"
export const IMAGE_PROVIDER_ID = Provider.ID.make("antigravity-image")
export const IMAGE_PROVIDER_NAME = "Antigravity Image"
export const IMAGE_MODEL_ID = "nano-banana"
const PACKAGE = "@local/antigravity-agent"
const IMAGE_PACKAGE = "@opencode/ai/providers/openai-compatible/images"
const REFRESH_MS = 60 * 60_000

export interface ImageEndpoint {
  readonly baseURL: string
  readonly headers: Readonly<Record<string, string>>
}

type Problem = { readonly message: string; readonly url?: string }

export interface Catalog {
  readonly resolve: (id: string) => string
  readonly status: () => { models: CatalogModel[]; problem?: string; refreshed?: number }
  readonly account: () => string | undefined
  readonly ready: () => Promise<void>
  readonly switched: () => Promise<void>
  readonly onChange: (fn: () => Promise<void>) => void
  readonly refresh: () => Promise<void>
  // Antigravity reports a model's window only while it runs.
  readonly context: (model: string, size: number) => void
}

export function identity(status: string) {
  const email = /[\w.+-]+@[\w.-]+/.exec(status)?.[0]
  return email ? createHash("sha256").update(email.toLowerCase()).digest("hex") : undefined
}

export async function register(
  ctx: Plugin.Context,
  cli: Cli,
  signal: AbortSignal,
  options: Config,
  image?: ImageEndpoint,
): Promise<Catalog> {
  let account: string | undefined
  let initialized = false
  let change: (() => Promise<void>) | undefined
  let problem: string | undefined
  let refreshed: number | undefined
  const key = () => `models/${account ?? "default"}`
  const load = async () => {
    const saved = await ctx.storage.get(key())
    if (!Array.isArray(saved)) return []
    return saved.filter(
      (item) =>
        item &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        Array.isArray(item.efforts) &&
        item.efforts.every((e: unknown) => typeof e === "string"),
    ) as unknown as CatalogModel[]
  }
  let models: CatalogModel[] = []
  const available = () => [
    ...models,
    ...Object.entries(options.aliases).flatMap(([alias, id]) => {
      const target = models.find((m) => m.id === id)
      return !target || models.some((m) => m.id === alias)
        ? []
        : [{ ...target, id: alias, name: `${alias} · ${target.name}` }]
    }),
  ]
  let refreshing: Promise<void> | undefined
  let switching: Promise<void> | undefined
  const loaded = Promise.withResolvers<void>()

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
      models: available().map((model) => ({
        ...Model.Info.default(ID, Model.ID.make(model.id)),
        name: model.name,
        capabilities: {
          tools: true,
          input: options.inputs[model.id] ??
            options.inputs[options.aliases[model.id]] ?? ["text", "image", "pdf", "audio", "video"],
          output: ["text"],
        },
        // Antigravity does not report output limits. 0 means unknown in OpenCode.
        limit: { context: model.contextWindow ?? 1_000_000, output: 0 },
        // The subscription covers usage.
        cost: [],
        variants: model.efforts.map((effort) => ({ id: Model.VariantID.make(effort), settings: { effort } })),
      })),
    })
    // Register Nano Banana on a provider without an `external` integration connection so OpenCode does not
    // overwrite its loopback `apiKey` setting with an empty credential.
    if (models.length > 0 && image) {
      editor.add({
        info: {
          ...Provider.Info.empty(IMAGE_PROVIDER_ID),
          name: IMAGE_PROVIDER_NAME,
          activation: "enabled",
          package: IMAGE_PACKAGE,
          settings: { baseURL: image.baseURL, apiKey: "local" },
          headers: { ...image.headers },
        },
        models: [
          {
            ...Model.Info.default(IMAGE_PROVIDER_ID, Model.ID.make(IMAGE_MODEL_ID)),
            type: "image" as const,
            name: "Nano Banana",
            package: IMAGE_PACKAGE,
            capabilities: { tools: false, input: ["text", "image"], output: ["image"] },
            limit: { context: 0, output: 0 },
            cost: [],
            variants: [],
          },
        ],
      })
    }
  })

  async function update(next: CatalogModel[]) {
    if (JSON.stringify(next) === JSON.stringify(models)) return
    models = next
    await ctx.storage.set(key(), JSON.parse(JSON.stringify(next)))
    await ctx.provider.reload()
  }

  async function report(issue?: Problem) {
    problem = issue?.message
    const connection = await ctx.integration.connection.active(ID)
    if (!connection) return
    await ctx.integration.connection.status({
      integrationID: ID,
      connection,
      status: issue && { status: "needs_auth", ...issue },
    })
  }

  async function check() {
    const executable = cli.which()
    if (!executable) {
      if (initialized) await change?.()
      initialized = false
      account = undefined
      if (models.length) {
        models = []
        await ctx.provider.reload()
      }
      return report({
        message: "Antigravity CLI is not installed. Install it, then run `agy login`.",
        url: "https://antigravity.google/docs/cli",
      })
    }
    let status: string
    try {
      status = await cli.run(executable, ["login", "--status"], signal)
    } catch (error) {
      if (signal.aborted) return
      if ((error as { code?: unknown })?.code !== 1) throw error
      if (initialized) await change?.()
      initialized = false
      account = undefined
      models = []
      await ctx.provider.reload()
      return report({ message: "Antigravity CLI is signed out. Run `agy login` in a terminal." })
    }
    const next = identity(status)
    if (!initialized || next !== account) {
      const switched = initialized
      account = next
      initialized = true
      if (switched) await change?.()
      models = await load()
      if (switched || models.length) await ctx.provider.reload()
      if (models.length) loaded.resolve()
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
    refreshed = Date.now()
    await report()
  }

  function refresh() {
    refreshing ??= check()
      .catch(() => {
        if (!signal.aborted) {
          problem = "Could not refresh Antigravity models. Check `agy login --status` and `agy models`."
          console.warn(problem)
        }
      })
      .finally(() => {
        loaded.resolve()
        refreshing = undefined
      })
    return refreshing
  }

  void refresh()
  await loaded.promise
  const timer = setInterval(refresh, REFRESH_MS)
  timer.unref?.()
  signal.addEventListener("abort", () => clearInterval(timer), { once: true })

  return {
    refresh,
    resolve: (id) => (models.some((m) => m.id === id) ? id : (options.aliases[id] ?? id)),
    account: () => account,
    ready: async () => {
      await switching
      if (!initialized && problem) throw new Error(problem)
    },
    switched() {
      const prior = switching ?? refreshing
      const task = Promise.resolve(prior)
        .then(refresh)
        .finally(() => {
          if (switching === task) switching = undefined
        })
      switching = task
      return task
    },
    onChange(fn) {
      change = fn
    },
    status: () => ({ models: available(), problem, refreshed }),
    context(id, size) {
      const model = models.find((item) => item.id === id)
      if (!model || model.contextWindow === size) return
      void update(models.map((item) => (item.id === id ? { ...item, contextWindow: size } : item))).catch(() => {})
    },
  }
}
