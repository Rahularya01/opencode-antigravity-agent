import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import type { Request } from "../sessions"
import { explain } from "./errors"
import { AGENT_OPTION, INSTRUCTIONS_OPTION, make as makeSystem } from "./system-prompt"

export const KIND_HEADER = "x-opencode-antigravity-kind"
export const AGENT_HEADER = "x-opencode-antigravity-agent"
export const FORK_HEADER = "x-opencode-antigravity-fork-source"
export const SESSION_HEADER = "x-opencode-session-id"

export interface Dependencies {
  readonly provider: string
  readonly mode: (agent: string) => string
  readonly run: (request: Request, signal: AbortSignal) => Promise<void>
}

export function make(modelId: string, deps: Dependencies): LanguageModelV3 {
  return {
    specificationVersion: "v3",
    provider: deps.provider,
    modelId,
    supportedUrls: {},
    doGenerate: () => Promise.reject(new Error("Antigravity Agent models only support streaming")),
    async doStream(options: LanguageModelV3CallOptions) {
      const headers = options.headers ?? {}
      const kind = headers[KIND_HEADER]
      const session = headers[SESSION_HEADER]
      // Antigravity runs as an agent in a session. It is not an inference endpoint for other callers.
      if (!session || (kind !== "primary" && kind !== "compaction" && kind !== "generate"))
        throw new Error("Antigravity Agent only works in an OpenCode session")
      const abort = new AbortController()
      const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
      const tools =
        options.toolChoice?.type === "none"
          ? []
          : (options.tools ?? []).filter((tool): tool is LanguageModelV3FunctionTool => tool.type === "function")
      const settings = options.providerOptions?.[deps.provider]
      const string = (value: unknown) => (typeof value === "string" && value ? value : undefined)
      const primary = kind === "primary"
      const agent = headers[AGENT_HEADER] ?? ""
      let cancelled = false
      let task: Promise<void>
      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        start: (controller) => {
          controller.enqueue({ type: "stream-start", warnings: [] })
          task = deps
            .run(
              {
                sessionID: primary ? session : undefined,
                sourceID: primary ? headers[FORK_HEADER] : session,
                agent,
                model: modelId,
                effort: string(settings?.effort),
                mode: deps.mode(agent),
                system: makeSystem({
                  role: string(settings?.[AGENT_OPTION]),
                  instructions: string(settings?.[INSTRUCTIONS_OPTION]),
                  tools: tools.length > 0,
                }),
                prompt: options.prompt,
                tools,
                emit: (part) => {
                  if (!cancelled) controller.enqueue(part)
                },
              },
              signal,
            )
            .then(
              () => {
                if (!cancelled) controller.close()
              },
              (error) => {
                if (!cancelled) controller.error(signal.aborted ? error : explain(error))
              },
            )
        },
        cancel: () => {
          cancelled = true
          abort.abort()
          return task
        },
      })
      return { stream }
    },
  }
}
