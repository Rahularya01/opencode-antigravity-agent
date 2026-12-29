import type { Plugin } from "@opencode/plugin"

export const RPC_ID = "antigravity.image-model"
const STORAGE_KEY = "image-model"
const CLEAR = ""

export interface ImageModelEntry {
  readonly id: string
  readonly name: string
  readonly providerID: string
  readonly providerName: string
}

export interface PickerState {
  readonly selected: string | null
  readonly models: readonly ImageModelEntry[]
}

const MODEL_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    providerID: { type: "string" },
    providerName: { type: "string" },
  },
  required: ["id", "name", "providerID", "providerName"],
} as const

const RPC_DEFINITION = {
  id: RPC_ID,
  events: {},
  methods: {
    get: {
      input: { type: "object", properties: {} },
      output: {
        type: "object",
        properties: {
          selected: { type: ["string", "null"] },
          models: { type: "array", items: MODEL_SCHEMA },
        },
        required: ["selected", "models"],
      },
    },
    set: {
      input: {
        type: "object",
        properties: {
          model: { type: ["string", "null"] },
        },
        required: ["model"],
      },
      output: {
        type: "object",
        properties: {
          selected: { type: ["string", "null"] },
        },
        required: ["selected"],
      },
    },
  },
} as const

export function applyDefaultModel(input: unknown, selected: string | null): unknown {
  if (!selected || !input || typeof input !== "object" || Array.isArray(input)) return input
  const record = input as Record<string, unknown>
  if (typeof record.model === "string" && record.model.trim()) return input
  return { ...record, model: selected }
}

export async function register(ctx: Plugin.Context) {
  const saved = await ctx.storage.get(STORAGE_KEY).catch(() => undefined)
  let selected: string | null = typeof saved === "string" && saved.includes("/") ? saved : null
  const pending = new Map<string, { sessionID: string; expires: number }>()

  async function listModels(): Promise<ImageModelEntry[]> {
    const [{ data: models }, { data: providers }] = await Promise.all([
      ctx.model.list({ types: ["image"] }),
      ctx.provider.list(),
    ])
    const names = new Map(providers.map((provider) => [provider.id, provider.name]))
    return models
      .filter((model) => model.enabled && model.type === "image")
      .map((model) => ({
        id: `${model.providerID}/${model.id}`,
        name: model.name,
        providerID: model.providerID,
        providerName: names.get(model.providerID) ?? model.providerID,
      }))
  }

  async function select(model: string | null): Promise<string | null> {
    const next = model?.trim() || null
    if (next === null || next === "default" || next === "auto") {
      selected = null
      await ctx.storage.remove(STORAGE_KEY).catch(() => {})
      return null
    }
    const available = await listModels()
    const match = available.find((item) => item.id === next)
    if (!match) throw new Error(`Image model not found: ${next}`)
    selected = match.id
    await ctx.storage.set(STORAGE_KEY, selected).catch(() => {})
    return selected
  }

  async function state(): Promise<PickerState> {
    const models = await listModels()
    return { selected, models }
  }

  await ctx.tool.hook("execute.before", (event) => {
    if (event.tool !== "generate_image") return
    event.input = applyDefaultModel(event.input, selected)
  })

  await ctx.rpc.register(RPC_DEFINITION, {
    async get() {
      const current = await state()
      return { selected: current.selected, models: [...current.models] }
    },
    async set(input) {
      const raw = (input as { model?: string | null })?.model ?? null
      return { selected: await select(raw) }
    },
  })

  const notice = (sessionID: string, title: string, description: string) =>
    ctx.session.form.create({
      sessionID,
      title,
      fields: [{ key: "action", type: "string", title, description, options: [{ value: "close", label: "Close" }] }],
    })

  await ctx.command.transform((editor) => {
    editor.add({
      name: "image-model",
      description: "Select the default image generation model",
      async execute({ sessionID, prompt }) {
        const arg = typeof prompt?.text === "string" ? prompt.text.trim() : ""
        if (arg) {
          try {
            const next = await select(arg)
            await notice(
              sessionID,
              "Image model updated",
              next ? `Default image model set to ${next}.` : "Cleared override. Using OpenCode's configured default.",
            )
          } catch (error) {
            await notice(sessionID, "Image model", error instanceof Error ? error.message : "Could not update model.")
          }
          return
        }
        const current = await state()
        if (current.models.length === 0) {
          await notice(sessionID, "Image model", "No image generation models are currently available.")
          return
        }
        const form = await ctx.session.form.create({
          sessionID,
          title: "Select image model",
          fields: [
            {
              key: "model",
              type: "string",
              title: "Image generation model",
              description: current.selected
                ? `Current override: ${current.selected}`
                : "Using OpenCode's configured default image model.",
              options: [
                ...current.models.map((item) => ({
                  value: item.id,
                  label: `${item.name} · ${item.providerName}${item.id === current.selected ? " (current)" : ""}`,
                })),
                {
                  value: CLEAR,
                  label: `OpenCode default (clear override)${current.selected ? "" : " (current)"}`,
                },
              ],
            },
          ],
        })
        for (const [key, value] of pending)
          if (value.expires <= Date.now() || value.sessionID === sessionID) pending.delete(key)
        pending.set(form.id, { sessionID, expires: Date.now() + 300_000 })
      },
    })
  })

  return {
    async settle(id: string, sessionID: string, model: string | undefined, submitted: boolean) {
      const entry = pending.get(id)
      if (!entry || entry.sessionID !== sessionID) return false
      pending.delete(id)
      if (!submitted || entry.expires <= Date.now()) return true
      try {
        await select(model ?? null)
      } catch {
        await notice(sessionID, "Image model", "Selected image model is no longer available.")
      }
      return true
    },
  }
}
