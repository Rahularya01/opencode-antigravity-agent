import { Integration } from "@opencode/schema/integration"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { profileCli } from "./cli"

export const GOOGLE = Integration.MethodID.make("agy-google")
const TIMEOUT = 5 * 60_000

export async function logout(executable: string | undefined, profile: unknown) {
  if (!executable || typeof profile !== "string" || !/^google-[a-zA-Z0-9]{6}$/.test(profile))
    throw new Error("Cannot sign out of the Antigravity CLI profile.")
  await profileCli(executable, profile).run(executable, ["logout"])
}

// The CLI owns PKCE, the loopback callback and token storage. OpenCode opens the URL.
export async function login(executable: string | undefined, lifetime: AbortSignal) {
  if (!executable) throw new Error("Install the Antigravity CLI before signing in.")
  lifetime.throwIfAborted()
  const root = join(homedir(), ".agy-profiles")
  await mkdir(root, { recursive: true, mode: 0o700 })
  const home = await mkdtemp(join(root, "google-"))
  const profile = basename(home)
  const expiresAt = Date.now() + TIMEOUT
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(TIMEOUT)])
  const link = Promise.withResolvers<string>()
  const failed = () => new Error("Antigravity sign-in failed or expired. Try /connect again.")
  const callback = (async () => {
    try {
      signal.throwIfAborted()
      await new Promise<void>((resolve, reject) => {
        // Prevent agy from launching xdg-open as well as OpenCode. The executable is absolute.
        const child = spawn(executable, ["login"], {
          cwd: home,
          env: { ...process.env, HOME: home, PATH: "/dev/null" },
          stdio: ["ignore", "pipe", "pipe"],
          signal,
        })
        child.on("error", () => reject(failed()))
        child.on("close", (code) => (code === 0 ? resolve() : reject(failed())))
        child.stderr.resume()
        let output = ""
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          output = (output + chunk).slice(-32768)
          const url = output.match(/^\s*(https:\/\/accounts\.google\.com\/\S+)[ \t]*\r?\n/m)?.[1]
          if (url) link.resolve(url)
        })
      })
      const cli = profileCli(executable, profile)
      const status = await cli.run(executable, ["login", "--status"], signal)
      const email = /[\w.+-]+@[\w.-]+/.exec(status)?.[0]
      // Store only an opaque local reference in OpenCode's OAuth envelope.
      return {
        type: "oauth" as const,
        methodID: GOOGLE,
        access: profile,
        refresh: profile,
        expires: Number.MAX_SAFE_INTEGER,
        metadata: { profile, email },
      }
    } catch {
      await rm(home, { recursive: true, force: true }).catch(() => {})
      throw failed()
    }
  })()
  // Handle exits before a URL is printed and avoid an unhandled rejection on cancellation.
  void callback.then(
    () => link.reject(failed()),
    () => link.reject(failed()),
  )
  return {
    mode: "auto" as const,
    url: await link.promise,
    instructions: "Choose your Google account in the browser on this computer, then return to OpenCode.",
    expiresAt,
    callback,
  }
}
