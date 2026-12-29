import { expect, test } from "bun:test"
import { config } from "../src/config"
import { format } from "../src/usage-command"
import { identity } from "../src/provider"
import { titles } from "../src/sessions/lifecycle"
import { explain } from "../src/language-model/errors"

test("credential errors never echo raw CLI details", () => {
  const problem = explain(new Error("unauthorized: PRIVATE"))
  expect(problem).toMatchObject({ category: "authentication" })
  expect(problem.message).not.toContain("PRIVATE")
  expect(explain(new Error("RESOURCE_EXHAUSTED"))).toMatchObject({ category: "quota" })
})

test("options validate mode, effort, capability and idle bounds", () => {
  expect(config({}).modes.plan).toBe("plan")
  expect(config({}).imageGeneration).toBe(true)
  expect(config({ imageGeneration: false }).imageGeneration).toBe(false)
  expect(config({ promptInactivityMinutes: 0 }).inactivityMs).toBe(0)
  expect(config({ inputs: { fast: ["image"] } }).inputs.fast).toEqual(["text", "image"])
  for (const bad of [
    { wrong: 1 },
    { modes: { x: "no" } },
    { efforts: { plan: "fast" } },
    { imageGeneration: "yes" },
    { processIdleMinutes: -1 },
    { sessionIdleMinutes: Infinity },
    { inputs: { x: ["music"] } },
  ])
    expect(() => config(bad)).toThrow("Invalid Antigravity option")
})

test("identity has no raw email and is stable across status wording", () => {
  const key = identity("Logged in: user@example.org")
  expect(key).toHaveLength(64)
  expect(key).toBe(identity("Account USER@example.org"))
  expect(identity("Signed in")).toBeUndefined()
})

test("quota warnings respect the configured percentage", () => {
  const limits = [{ group: "Model", window: "Daily", remaining: "5%" }]
  expect(format(limits, 5)).toContain("Low quota")
  expect(format(limits, 0)).not.toContain("Low quota")
})

test("title listeners settle separately on timeout and close", async () => {
  const t = titles()
  const a = t.get(1000)
  expect(await t.get(5)).toBeUndefined()
  t.finish("title")
  expect(await a).toBe("title")
  expect(await t.get(50)).toBe("title")
})
