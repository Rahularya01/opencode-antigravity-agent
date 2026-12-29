# Changes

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
