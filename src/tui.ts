import type { Plugin } from "@opencode/plugin/tui"

export default {
  id: "local.provider.antigravity.tui",
  setup(ctx) {
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: ["status", "usage", "doctor", "models"].map((name) => ({
        id: `antigravity.${name}`,
        title: `Antigravity: ${name}`,
        group: "Antigravity",
        palette: true,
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
    }))
  },
} satisfies Plugin.Definition
