import type { Plugin } from "@opencode/plugin"
import { parseUsage, type Interface as Cli, type Limit } from "./agy/cli"

export function format(limits: readonly Limit[]) {
  if (limits.length === 0) return "Antigravity reported no usage limits."
  return limits
    .map((limit) => {
      const reset = limit.resets ? new Date(limit.resets) : undefined
      const when = reset && !Number.isNaN(reset.getTime()) ? `, resets ${reset.toLocaleString()}` : ""
      return `${limit.group} · ${limit.window}: ${limit.remaining} left${when}`
    })
    .join("\n")
}

// `agy usage` reads the account's limits without calling a model.
export async function register(ctx: Plugin.Context, cli: Cli) {
  await ctx.command.transform((editor) =>
    editor.add({
      name: "antigravity-usage",
      description: "Show your Antigravity usage limits",
      async execute({ sessionID }) {
        const executable = cli.which()
        if (!executable) throw new Error("Install the Antigravity CLI and run `agy login` first")
        const description = format(parseUsage(await cli.run(executable, ["usage"])))
        // A form shows at once in every client and, unlike a message, never reaches the model.
        await ctx.session.form.create({
          sessionID,
          title: "Antigravity usage",
          fields: [
            {
              key: "usage",
              type: "string",
              title: "Usage limits",
              description,
              options: [{ value: "close", label: "Close" }],
            },
          ],
        })
      },
    }),
  )
}
