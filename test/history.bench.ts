import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { groups } from "../src/sync/fingerprint"
import { decide } from "../src/sync/decide"
import { build } from "../src/sync/checkpoints"

for (const length of [100, 500, 1000]) {
  const prompt: LanguageModelV3Prompt = Array.from({ length }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: [{ type: "text", text: `${i} ${"x".repeat(2000)}` }],
  }))
  const previous = { directory: ".", agySessionID: "test", history: groups(prompt) }
  const median = (reuse: boolean) => {
    const samples = Array.from({ length: 15 }, () => {
      const start = performance.now()
      const shared = reuse ? groups(prompt) : undefined
      decide(prompt, previous, shared)
      build({ prompt, previous, groups: shared, reply: [] })
      return performance.now() - start
    })
    return samples.sort((a, b) => a - b)[7].toFixed(2)
  }
  console.log(`${length} messages: separate ${median(false)} ms, shared ${median(true)} ms (median)`)
}
