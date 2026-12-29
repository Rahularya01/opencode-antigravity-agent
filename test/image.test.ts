import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AntigravityImageError,
  sniff,
  start as startBridge,
  TOKEN_HEADER,
  type ImageRequest,
} from "../src/image/bridge"
import { applyDefaultModel } from "../src/image/picker"
import { make as makeRunner } from "../src/image/runner"
import { make as makeSessions } from "../src/sessions"

const fixture = join(import.meta.dir, "fixture.mjs")
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9])
const WEBP = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
])

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

test("applyDefaultModel injects selected image model only when caller omitted model", () => {
  expect(applyDefaultModel({ prompt: "cat" }, "antigravity-image/nano-banana")).toEqual({
    prompt: "cat",
    model: "antigravity-image/nano-banana",
  })
  expect(
    applyDefaultModel({ prompt: "cat", model: "chatgpt/gpt-image-auto" }, "antigravity-image/nano-banana"),
  ).toEqual({
    prompt: "cat",
    model: "chatgpt/gpt-image-auto",
  })
  expect(applyDefaultModel({ prompt: "cat" }, null)).toEqual({ prompt: "cat" })
})

test("sniff detects PNG, JPEG and WebP magic bytes", () => {
  expect(sniff(PNG)).toEqual({ mime: "image/png", format: "png" })
  expect(sniff(JPEG)).toEqual({ mime: "image/jpeg", format: "jpeg" })
  expect(sniff(WEBP)).toEqual({ mime: "image/webp", format: "webp" })
  expect(sniff(Buffer.from("not an image at all"))).toBeUndefined()
  expect(sniff(Buffer.from([0x89, 0x50]))).toBeUndefined()
})

test("bridge enforces auth, origin, input validation, concurrency and MIME sniffing", async () => {
  let received: ImageRequest | undefined
  let gate: PromiseWithResolvers<Buffer> | undefined
  const bridge = await startBridge(async (req) => {
    received = req
    if (gate) return gate.promise
    if (req.prompt === "fail-safe") throw new AntigravityImageError("Antigravity quota limit reached.")
    if (req.prompt === "fail-raw") throw new Error("INTERNAL_SECRET_DETAIL")
    if (req.prompt === "bad-output") return Buffer.from("plain text not image")
    return req.references.length > 0 ? JPEG : PNG
  })
  cleanups.push(() => bridge.close())

  // Missing token and browser Origin are rejected.
  expect((await fetch(`${bridge.baseURL}/images/generations`, { method: "POST" })).status).toBe(403)
  expect(
    (
      await fetch(`${bridge.baseURL}/images/generations`, {
        method: "POST",
        headers: { ...bridge.headers, origin: "https://example.com" },
      })
    ).status,
  ).toBe(403)

  // Unknown path.
  expect((await fetch(`${bridge.baseURL}/other`, { method: "POST", headers: bridge.headers })).status).toBe(404)

  // Generation returns detected output_format and b64_json.
  const gen = await fetch(`${bridge.baseURL}/images/generations`, {
    method: "POST",
    headers: { ...bridge.headers, "content-type": "application/json" },
    body: JSON.stringify({ model: "nano-banana", prompt: "red circle", size: "1024x1024" }),
  })
  expect(gen.status).toBe(200)
  const genBody = (await gen.json()) as { output_format: string; data: { b64_json: string }[] }
  expect(genBody.output_format).toBe("png")
  expect(Buffer.from(genBody.data[0].b64_json, "base64")).toEqual(PNG)
  expect(received).toEqual({ prompt: "red circle", size: "1024x1024", references: [] })

  // Multipart edit sniffs actual JPEG magic bytes even when uploaded with image/png header.
  const form = new FormData()
  form.set("prompt", "turn into blue star")
  form.append("image[]", new Blob([JPEG], { type: "image/png" }), "ref.png")
  const edit = await fetch(`${bridge.baseURL}/images/edits`, {
    method: "POST",
    headers: bridge.headers,
    body: form,
  })
  expect(edit.status).toBe(200)
  const editBody = (await edit.json()) as { output_format: string; data: { b64_json: string }[] }
  expect(editBody.output_format).toBe("jpeg")
  expect(received?.references).toEqual([{ mimeType: "image/jpeg", data: JPEG.toString("base64") }])

  // Masked edits and n > 1 fail with 400.
  const masked = new FormData()
  masked.set("prompt", "edit")
  masked.append("image[]", new Blob([PNG], { type: "image/png" }), "ref.png")
  masked.append("mask", new Blob([PNG], { type: "image/png" }), "mask.png")
  expect(
    (await fetch(`${bridge.baseURL}/images/edits`, { method: "POST", headers: bridge.headers, body: masked })).status,
  ).toBe(400)

  const multi = await fetch(`${bridge.baseURL}/images/generations`, {
    method: "POST",
    headers: { ...bridge.headers, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "two", n: 2 }),
  })
  expect(multi.status).toBe(400)

  // Safe vs raw error messages.
  const safeErr = await fetch(`${bridge.baseURL}/images/generations`, {
    method: "POST",
    headers: { ...bridge.headers, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "fail-safe" }),
  })
  expect(safeErr.status).toBe(400)
  expect(((await safeErr.json()) as { error: { message: string } }).error.message).toContain("quota")

  const rawErr = await fetch(`${bridge.baseURL}/images/generations`, {
    method: "POST",
    headers: { ...bridge.headers, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "fail-raw" }),
  })
  expect(rawErr.status).toBe(400)
  expect(((await rawErr.json()) as { error: { message: string } }).error.message).not.toContain(
    "INTERNAL_SECRET_DETAIL",
  )

  // Non-image backend bytes are rejected.
  const badOut = await fetch(`${bridge.baseURL}/images/generations`, {
    method: "POST",
    headers: { ...bridge.headers, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "bad-output" }),
  })
  expect(badOut.status).toBe(400)

  // Concurrent request rejected with 400.
  gate = Promise.withResolvers<Buffer>()
  const first = fetch(`${bridge.baseURL}/images/generations`, {
    method: "POST",
    headers: { ...bridge.headers, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "slow" }),
  })
  await Bun.sleep(20)
  const second = await fetch(`${bridge.baseURL}/images/generations`, {
    method: "POST",
    headers: { ...bridge.headers, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "concurrent" }),
  })
  expect(second.status).toBe(400)
  expect(((await second.json()) as { error: { message: string } }).error.message).toContain("already running")
  gate.resolve(PNG)
  expect((await first).status).toBe(200)
  expect(bridge.headers[TOKEN_HEADER]).toBeTruthy()
})

test("runner shares the warm ACP host, locks permissions to image-generator, handles edits and 503s, and cleans up", async () => {
  const folder = mkdtempSync(join(tmpdir(), "agy-img-test-"))
  const brainRoot = join(folder, "brain")
  const log = join(folder, "log.jsonl")
  const env = { ...process.env, FIXTURE_LOG: log, FIXTURE_BRAIN_ROOT: brainRoot }
  const cli = {
    which: () => fixture,
    spawn: (_: string, args: readonly string[], cwd: string) =>
      spawn(process.execPath, [fixture, ...args], { cwd, env, stdio: "pipe" }),
    run: (_: string, args: readonly string[]) =>
      new Promise<string>((resolve) =>
        spawn(process.execPath, [fixture, ...args], { env }).on("close", () => resolve("")),
      ),
  }
  const sessions = makeSessions({
    version: "0",
    directory: folder,
    context: () => {},
    permission: async () => "allow",
    storage: {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
    } as never,
    cli,
  })
  const runner = makeRunner({
    host: sessions.host,
    cli,
    directory: folder,
    ready: async () => {},
    brainRoot,
  })
  cleanups.push(async () => {
    await sessions.close()
    rmSync(folder, { recursive: true, force: true })
  })

  // Generate via ACP: allows image-generator, denies run_command, returns PNG, cleans brain dir & conversation.
  const generated = await runner(
    { prompt: "image-ok", size: "1024x1024", references: [] },
    new AbortController().signal,
  )
  expect(generated).toEqual(PNG)

  // Edit via ACP: passes reference as inline image block, returns edited JPEG (not `.user_uploaded/`), cleans up.
  const edited = await runner(
    { prompt: "image-edit", references: [{ mimeType: "image/png", data: PNG.toString("base64") }] },
    new AbortController().signal,
  )
  expect(edited).toEqual(JPEG)

  // Capacity error (503) during edit: does NOT return `.user_uploaded/` reference, throws capacity error, cleans up.
  await expect(
    runner(
      { prompt: "image-503", references: [{ mimeType: "image/png", data: PNG.toString("base64") }] },
      new AbortController().signal,
    ),
  ).rejects.toThrow("temporarily at capacity")

  const calls = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { method: string; params: any })
  // One shared ACP process across all three image runs.
  expect(calls.filter((c) => c.method === "start")).toHaveLength(1)
  // Disallowed native shell tool was denied.
  expect(calls.find((c) => c.method === "image-shell-outcome")?.params).toMatchObject({ optionId: "deny" })
  // All three ephemeral conversations were cleaned via `agy conversations clean`.
  expect(calls.filter((c) => c.method === "clean")).toHaveLength(3)
  // No leftover brain directories remain on disk.
  expect(existsSync(brainRoot) ? readdirSync(brainRoot) : []).toEqual([])
})
