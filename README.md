# Antigravity Agent for OpenCode

An independent local plugin for OpenCode 2.6.7. Select **Antigravity Agent**
in the normal model picker, choose a model and optional effort, and use the
main composer. The official Google `agy acp` process owns the turn and model
execution. No API key or OAuth credential is extracted by the plugin. For
connected OpenCode MCP tools, the plugin opens a temporary authenticated
loopback HTTP bridge during a turn; it closes when the turn ends.

## Start here

1. Install [Google Antigravity CLI](https://antigravity.google/docs/cli/using/).
   The expected Windows path is `%LOCALAPPDATA%\agy\bin\agy.exe`. On macOS
   and Linux the expected path is `~/.local/bin/agy` (untested).
2. Run `agy login` in a trusted terminal if needed. Check `agy login --status`
   and `agy models`. The plugin checks those commands on load and registers
   the CLI as an external login. Google handles sign-in. Use `/reload` after
   signing in, signing out or changing accounts.
3. This workspace already loads the plugin from `.opencode/opencode.jsonc`.
   For another trusted project, add the **directory** containing this
   package to its `opencode.jsonc`, keeping any existing plugins:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["./opencode-antigravity-agent"]
   }
   ```

   For the tarball, install it into a local folder with
   `npm install --prefix ./extensions --ignore-scripts ./opencode-antigravity-agent-0.1.0.tgz`
   and use `./extensions/node_modules/opencode-antigravity-agent` as the path.
4. Run `opencode models` or open the picker in a new chat. Search for
   `Antigravity Agent` or `gemini-4-neon`. Use **Plan** for planning. Other
   OpenCode agents use Antigravity's **default** permission mode.

Example CLI turn (uses Antigravity quota):

```sh
opencode run --agent plan --model "antigravity-agent/gemini-4-neon#low" "Review the README and suggest one improvement."
```

Use the model IDs available to your account. `agy usage` shows actual limits.
The plugin does not estimate subscription pricing. To disable it, remove
the path from `plugins` or add `"-local.provider.antigravity"` after it.

## Boundaries

- This is for a trusted, single-user local OpenCode server. Keep it off
  shared servers. The CLI uses the account on the machine running OpenCode.
  The plugin doesn't read OAuth credentials. The official CLI has access
  to the local workspace, its configured tools, rules, environment and MCP servers.
- The integration forwards only the current admitted user turn, its resolved
  attachments, and explicitly selected skills. OpenCode user prompts can also
  be submitted by API clients or commands; this is not proof of a human
  sender. Do not use it as a raw model endpoint or automate another agent
  loop through it. See [Google's terms, section 6](https://antigravity.google/terms/)
  and [FAQ](https://antigravity.google/docs/faq/#privacy-and-usage-policies).
- Antigravity manages tools and memory. OpenCode system instructions, custom
  agent instructions, previous provider messages, and arbitrary tool schemas
  are not forwarded. Connected OpenCode MCP servers are exposed as tools via
  a per-turn loopback bridge with a random bearer token; server credentials
  and OAuth tokens are never passed to the CLI. Tool calls and results appear
  as native provider-executed tool cards (`providerExecuted` prevents OpenCode
  from executing them a second time). Diff previews are shown as patch
  previews without local re-application; plan updates are rendered in chat.
  Text results are saved in OpenCode history (up to 16,000 characters per tool).
  Unknown tool types use a generic card. Antigravity's own settings control
  actions it can perform without asking. OpenCode file and shell permission
  rules do not sandbox the CLI. Use trusted workspaces. Requests requiring
  approval use the original OpenCode MCP action when available, otherwise
  `antigravity.approve`; only allow-once is forwarded. Reject or cancel
  unclear requests. Avoid unattended modes.
- Supported composer inputs: text, explicitly selected skills (passed as text),
  and resolved user attachments — images, audio accepted by the CLI, PDFs, and
  UTF-8 text files up to 20 MiB each and 30 MiB total. Binary or unsupported
  attachments are rejected. OpenCode `@agent` mentions and subagent requests
  are rejected because execution stays inside Antigravity.
- Each turn starts a new ACP process and loads the saved conversation ID.
  Only the ID, directory and last message ID are saved in plugin storage.
  Both applications may keep chat history. Deleting an OpenCode session
  does not delete the CLI's conversation. A new OpenCode chat starts fresh.
  Forks and rewinds do not copy or rewind Antigravity history. After a
  rewind, account change or move, start a fresh chat.
- Send one message at a time. Stateless generation and OpenCode compaction
  are unsupported. Titles use local text. No automatic retry. Stop requests
  cancel the ACP turn; interrupted actions may already have run.
  The initial connection timeout is 60 seconds per request and the turn
  limit is 30 minutes. The 1M context setting is an OpenCode placeholder;
  model limits and context management belong to the CLI.
- This package is independent of the optional `/antigravity` Desktop panel
  and the existing delegation tools. Those use separate conversations.

## Development

Run `npm ci --ignore-scripts`, `npm run check` and `npm test` (requires Bun).
The guard test checks the local CLI catalog without starting inference.
Run `node test/native.mjs /absolute/path/to/opencode-cli.exe` with Node
to exercise OpenCode against the isolated mock agent, including MCP relay
and attachment delivery. `node test/live.mjs <opencode-cli> --live` performs
one opt-in live turn that verifies a temporary MCP tool and attachment and
uses a small amount of quota. Tests create archived sessions and clean up
their temporary projects. `npm pack` produces the installable archive.
Review [PLAN.md](PLAN.md) for verification details.
