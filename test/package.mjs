import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const folder = mkdtempSync(join(tmpdir(), "oc-agy-package-"))
try {
  const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { encoding: "utf8" })
  const [packed] = JSON.parse(npm("pack", "--ignore-scripts", "--json", "--pack-destination", folder))
  npm("install", "--prefix", folder, "--ignore-scripts", "--no-audit", "--no-fund", join(folder, packed.filename))
  // Consumers do not inherit this project's npm overrides. Audit their actual install separately.
  console.log(npm("audit", "--prefix", folder).trim())
  const plugin = join(folder, "node_modules", packed.name)
  execFileSync(process.execPath, ["test/native.mjs"], {
    stdio: "inherit",
    env: { ...process.env, TEST_INSTALLED_PLUGIN: plugin },
  })
} finally {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
}
