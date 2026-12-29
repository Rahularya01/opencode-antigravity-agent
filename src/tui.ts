import type { Plugin } from "@opencode/plugin/tui"
import { RPC_ID, type PickerState } from "./image/picker"

export default {
  id: "local.provider.antigravity.tui",
  setup(ctx) {
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        ...["status", "usage", "doctor", "models"].map((name) => ({
          id: `antigravity.${name}`,
          title: `Antigravity: ${name}`,
          group: "Antigravity",
          palette: true as const,
          async run() {
            const route = ctx.ui.router.current()
            if (route.type !== "session") {
              ctx.ui.toast.show({ message: "Open a session first.", variant: "info" })
              return
            }
            await ctx.client.session
              .command({
                sessionID: route.sessionID,
                name: `antigravity-${name}`,
                text: "",
              })
              .catch(() => ctx.ui.toast.show({ message: "Antigravity command failed.", variant: "error" }))
          },
        })),
        {
          id: "antigravity.image-model",
          title: "Image model: select",
          description: "Choose the default image generation model",
          group: "Antigravity",
          palette: true as const,
          slash: { name: "image-model" },
          async run() {
            let state: PickerState
            try {
              const result = (await ctx.client.rpc.call({
                rpcID: RPC_ID,
                method: "get",
                location: ctx.location,
                input: {},
              })) as { ok?: boolean; output?: PickerState } | PickerState
              state = ("output" in result && result.output ? result.output : result) as PickerState
            } catch {
              ctx.ui.toast.show({ message: "Could not load image models.", variant: "error" })
              return
            }
            if (!state?.models?.length) {
              ctx.ui.toast.show({ message: "No image generation models available.", variant: "info" })
              return
            }
            const choice = await ctx.ui.dialog.select<string>({
              title: "Select image model",
              placeholder: "Filter image models…",
              current: state.selected ?? "",
              options: [
                ...state.models.map((item) => ({
                  title: item.name,
                  value: item.id,
                  description: item.id,
                  category: item.providerName,
                })),
                {
                  title: "OpenCode default",
                  value: "",
                  description: "Clear override and use opencode.json",
                  category: "Default",
                },
              ],
            })
            if (choice === undefined) return
            try {
              await ctx.client.rpc.call({
                rpcID: RPC_ID,
                method: "set",
                location: ctx.location,
                input: { model: choice || null },
              })
              const label = choice
                ? (state.models.find((item) => item.id === choice)?.name ?? choice)
                : "OpenCode default"
              ctx.ui.toast.show({ message: `Image model: ${label}`, variant: "success" })
            } catch {
              ctx.ui.toast.show({ message: "Could not save image model selection.", variant: "error" })
            }
          },
        },
      ],
    }))
  },
} satisfies Plugin.Definition
