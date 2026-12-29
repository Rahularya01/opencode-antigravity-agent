import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

export const MAX_BYTES = 48 * 1024 * 1024
export const MAX_REFERENCES = 16
export const TOKEN_HEADER = "x-local-image-token"

export type ImageMime = "image/png" | "image/jpeg" | "image/webp"
export type ImageFormat = "png" | "jpeg" | "webp"

export interface ImageReference {
  readonly mimeType: ImageMime
  readonly data: string
}

export interface ImageRequest {
  readonly prompt: string
  readonly size?: string
  readonly references: readonly ImageReference[]
}

export type ImageBackend = (request: ImageRequest, signal: AbortSignal) => Promise<Buffer>

export class AntigravityImageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AntigravityImageError"
  }
}

export function sniff(bytes: Buffer): { readonly mime: ImageMime; readonly format: ImageFormat } | undefined {
  if (bytes.length < 12) return undefined
  if (bytes.readUInt32BE(0) === 0x89504e47) return { mime: "image/png", format: "png" }
  if (bytes.readUInt16BE(0) === 0xffd8) return { mime: "image/jpeg", format: "jpeg" }
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP")
    return { mime: "image/webp", format: "webp" }
  return undefined
}

function decodeDataUrl(value: string): ImageReference {
  const match = /^data:image\/(?:png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(value)
  if (!match) throw new AntigravityImageError("Only local PNG, JPEG, or WebP reference images are supported.")
  const bytes = Buffer.from(match[1], "base64")
  const detected = sniff(bytes)
  if (!detected) throw new AntigravityImageError("Use up to 16 PNG, JPEG, or WebP reference images.")
  return { mimeType: detected.mime, data: bytes.toString("base64") }
}

async function parseMultipart(body: Buffer, contentType: string) {
  const form = await new Response(new Uint8Array(body), { headers: { "content-type": contentType } }).formData()
  if (form.has("mask"))
    throw new AntigravityImageError("Masked edits are not supported by Antigravity image generation.")
  const references: ImageReference[] = []
  for (const [key, entry] of form) {
    if (!/^image(\[\d*\])?$/.test(key) || typeof entry === "string") continue
    if (references.length >= MAX_REFERENCES)
      throw new AntigravityImageError("Use up to 16 PNG, JPEG, or WebP reference images.")
    const bytes = Buffer.from(await entry.arrayBuffer())
    const detected = sniff(bytes)
    if (!detected) throw new AntigravityImageError("Use up to 16 PNG, JPEG, or WebP reference images.")
    references.push({ mimeType: detected.mime, data: bytes.toString("base64") })
  }
  if (references.length === 0) throw new AntigravityImageError("No reference images received.")
  const prompt = form.get("prompt")
  const size = form.get("size")
  const n = form.get("n")
  return {
    prompt: typeof prompt === "string" ? prompt : undefined,
    size: typeof size === "string" ? size : undefined,
    n: typeof n === "string" ? n : undefined,
    references,
  }
}

function parseJson(body: Buffer, isEdit: boolean) {
  let data: Record<string, unknown>
  try {
    const parsed = JSON.parse(body.toString("utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected JSON object")
    data = parsed as Record<string, unknown>
  } catch {
    throw new AntigravityImageError("Invalid image request payload.")
  }
  if (data.mask !== undefined)
    throw new AntigravityImageError("Masked edits are not supported by Antigravity image generation.")
  const references: ImageReference[] = []
  if (isEdit) {
    if (!Array.isArray(data.images) || data.images.length === 0)
      throw new AntigravityImageError("No reference images received.")
    if (data.images.length > MAX_REFERENCES)
      throw new AntigravityImageError("Use up to 16 PNG, JPEG, or WebP reference images.")
    for (const item of data.images) {
      const url = typeof item === "string" ? item : (item as { image_url?: unknown } | null)?.image_url
      if (typeof url !== "string")
        throw new AntigravityImageError("Only local PNG, JPEG, or WebP reference images are supported.")
      references.push(decodeDataUrl(url))
    }
  }
  return {
    prompt: typeof data.prompt === "string" ? data.prompt : undefined,
    size: typeof data.size === "string" ? data.size : undefined,
    n: data.n,
    references,
  }
}

export function makeHandler(backend: ImageBackend) {
  let busy = false

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    const fail = (status: number, message: string) => {
      if (res.destroyed || res.writableEnded) return
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message } }))
    }
    const url = (req.url ?? "").split("?")[0]
    if (req.method !== "POST" || !/^\/v1\/images\/(generations|edits)$/.test(url))
      return fail(404, "Unknown image endpoint")
    // Return 400 so OpenCode does not auto-retry 409, 429, or 5xx responses.
    if (busy) return fail(400, "An Antigravity image request is already running.")
    busy = true
    const abort = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) abort.abort(new Error("Client disconnected"))
    }
    res.once("close", onClose)
    try {
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buffer.length
        if (total > MAX_BYTES) return fail(413, "Image request too large.")
        chunks.push(buffer)
      }
      const body = Buffer.concat(chunks)
      const isEdit = url.endsWith("/edits")
      const contentType = req.headers["content-type"] ?? ""
      const parsed =
        isEdit && /^multipart\/form-data/i.test(contentType)
          ? await parseMultipart(body, contentType)
          : parseJson(body, isEdit)
      if (!parsed.prompt?.trim()) return fail(400, "Provide a prompt for image generation.")
      if (parsed.n !== undefined && Number(parsed.n) !== 1)
        return fail(400, "Antigravity image generation creates one image per request.")

      const bytes = await backend(
        { prompt: parsed.prompt.trim(), size: parsed.size, references: parsed.references },
        abort.signal,
      )
      if (bytes.length < 12 || bytes.length > MAX_BYTES)
        throw new AntigravityImageError("Antigravity returned an empty or oversized image.")
      const detected = sniff(bytes)
      if (!detected) throw new AntigravityImageError("Antigravity returned an unsupported image format.")
      if (res.destroyed || res.writableEnded) return
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          created: Math.floor(Date.now() / 1000),
          output_format: detected.format,
          data: [{ b64_json: bytes.toString("base64") }],
        }),
      )
    } catch (error) {
      const message =
        error instanceof AntigravityImageError
          ? error.message
          : "Antigravity image request failed. Check `/antigravity-doctor` and try again."
      fail(400, message)
    } finally {
      res.off("close", onClose)
      busy = false
    }
  }
}

export interface ImageBridge {
  readonly baseURL: string
  readonly headers: Readonly<Record<string, string>>
  readonly close: () => Promise<void>
}

export async function start(backend: ImageBackend): Promise<ImageBridge> {
  const token = randomBytes(32).toString("hex")
  const handle = makeHandler(backend)
  const server = createServer((req, res) => {
    // Reject browser requests (Origin header) and unauthenticated callers.
    if (req.headers.origin || req.headers[TOKEN_HEADER] !== token) {
      res.writeHead(403).end()
      return
    }
    void handle(req, res)
  })
  server.requestTimeout = 60_000
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  server.unref()
  const address = server.address()
  if (!address || typeof address === "string") {
    server.close()
    throw new Error("Could not start the local Antigravity image server")
  }
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    headers: { [TOKEN_HEADER]: token },
    async close() {
      server.close()
      server.closeAllConnections?.()
    },
  }
}
