# Changes

## 0.9.0

- On Linux, use `/connect` → **Antigravity Agent** → **Sign in with Google (new account)**. Each sign-in creates a private CLI profile. Complete approval in a browser on the same machine.
- Switch saved accounts with `opencode auth switch antigravity-agent`. OpenCode shows the account email when available and refreshes the model list on switch.
- Signing out of a new Google connection asks `agy` to log out of that profile. Existing CLI connections keep their previous behavior. Start a new chat to keep previous messages private.

## 0.8.0

- On Linux, connect signed-in Antigravity CLI profiles through OpenCode's `/connect` and switch with `opencode auth switch antigravity-agent`. Each profile needs an initial `agy login`. One profile is active at a time.
- Refresh the model list on account changes and separate model caches and conversation links by profile. Start a new chat if earlier messages must stay private.
- Removed `/antigravity-models` and `/antigravity-refresh`. Use `/models` to choose a model and `/antigravity-doctor` to refresh the catalog and check profile and model details.

## 0.7.0

- Add `/image-model` and `Ctrl+P` → **Image model: select** to switch between any active OpenCode image generation model (Nano Banana, ChatGPT, OpenCode, xAI, etc.) via a searchable TUI dialog or interactive form in the Desktop App and Web UI.

## 0.6.4

- Register Nano Banana under a dedicated `antigravity-image` provider (`antigravity-image/nano-banana`) with no `external` integration connection, preventing OpenCode from overwriting its loopback `apiKey` setting when Antigravity Agent is connected via `/connect`.

## 0.6.3

- Pass a placeholder string `apiKey` on `antigravity-agent/nano-banana` so OpenCode's `openai-compatible/images` loader never fails with `Missing auth credential: apiKey`.

## 0.6.2

- Use `@opencode/ai/providers/openai-compatible/images` for `antigravity-agent/nano-banana` so OpenCode never looks up `OPENAI_API_KEY` for the local loopback adapter.

## 0.6.1

- Pass `apiKey: false` on `antigravity-agent/nano-banana` so OpenCode does not require `OPENAI_API_KEY` for the local loopback image adapter.

## 0.6.0

- Add image generation and editing via `antigravity-agent/nano-banana`, backed by Antigravity's built-in `image-generator` subagent over the shared `agy acp` process.
- Serve an authenticated loopback OpenAI Images adapter (`/v1/images/generations` and `/v1/images/edits`) with magic-byte PNG/JPEG/WebP sniffing, up to 16 reference images, single-flight execution, and automatic cleanup of ephemeral conversations and brain folders.
- Add the `imageGeneration` plugin option (enabled by default) and list Nano Banana in `/antigravity-models`.

## 0.5.0

- Use the OpenCode SDK for type checking only. Import runtime model and provider helpers from `@opencode/schema`.
  Audit both the development tree and a fresh installation of the packed plugin.
- Match confirmed MCP requests by name and arguments, and wait for ACP steering acknowledgement before returning results.
- Drain earlier CLI processes during restarts, scope saved links by reported account, and evict idle session state.
- Cancel silent prompts, excluding permission and OpenCode tool waits. Remove stream listeners as each wait ends.
- Reuse history fingerprints within a step and cache MCP descriptions for each offered tool set.
- Add status, model discovery, diagnostics, restart, quota warnings, per-agent effort, aliases and confirmed cleanup.
- Add terminal palette shortcuts, a synthetic history benchmark and a three-platform CI matrix.
- License the plugin under MIT and preserve upstream attribution in `NOTICE`.

See the README for configuration defaults, privacy considerations and known CLI limitations.
