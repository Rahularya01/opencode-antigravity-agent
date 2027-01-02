# Antigravity Agent for OpenCode

Adds **Antigravity Agent** to OpenCode's model picker. It runs the official Antigravity CLI (`agy`) on your machine the
way OpenCode's built-in Claude Agent runs Claude Code: Antigravity thinks, OpenCode runs the tools.

Built for OpenCode 2.6.7 and tested with `agy` 1.6.4 on macOS.

## Set up

1. Install the [Antigravity CLI](https://antigravity.google/docs/cli/using/). On macOS and Windows, run `agy login`.
2. Install the plugin from npm:

   ```sh
   opencode plugin add opencode-antigravity-agent
   ```

3. On Linux, sign in via `/connect` → **Antigravity Agent** or use your existing CLI login.
4. Pick a model under **Antigravity Agent** and run `/antigravity-doctor`. Use `/reload` if needed.
   Effort levels are model variants.

For local development, use a folder entry in `opencode.json` instead of the GitHub install:

```json
{ "plugins": ["file:///path/to/opencode-antigravity-agent"] }
```

The model list refreshes every hour and when you reconnect. After changing accounts outside OpenCode, run
`/antigravity-restart` before sending another message.

### Multiple accounts (Linux)

1. In OpenCode, open `/connect` → **Antigravity Agent** → **Sign in with Google (new account)**.
2. Choose your Google account in the browser on the computer running OpenCode. The CLI receives the callback
   on localhost. Return to OpenCode after approval. Repeat for each additional account.
3. Use `opencode auth switch antigravity-agent` to pick a saved account. OpenCode shows the email when
   `agy login --status` provides one. Start a new chat if earlier messages must stay private.

Each sign-in creates its own private home under `~/.agy-profiles/`. The CLI manages Google tokens;
OpenCode saves a profile reference. The browser flow expires after five minutes. Starting another sign-in
in the same project stops the previous attempt. `opencode auth logout` asks the CLI to sign out
of the selected Google profile and keeps its conversation files.

#### Existing accounts and remote machines

Choose **Use an existing Antigravity CLI login** and enter `default` for your normal `agy login`, or enter
an existing profile name. For a remote machine without a local browser, create a profile manually
(letters, numbers, `_` or `-`, up to 64 characters):

```sh
mkdir -p -m 700 "$HOME/.agy-profiles/work"
HOME="$HOME/.agy-profiles/work" agy login --no-browser
opencode auth login antigravity-agent --method agy-login --answer profile=work
```

Use `opencode auth list` to list connections. OpenCode may assign numbered labels to existing CLI logins;
`/antigravity-doctor` shows the active profile. One account is active at a time.

Only the CLI child processes use the profile's `HOME`, including for settings, conversations and generated images.
For an existing CLI login, `opencode auth logout` removes the reference and leaves the CLI login intact.
With no saved connection the plugin uses the normal CLI home. To sign out of `work` itself, run
`HOME="$HOME/.agy-profiles/work" agy logout`. Other platforms retain the normal CLI login.

### Commands

Use OpenCode's `/models` to choose a model. `/antigravity-doctor` replaces `/antigravity-refresh` and
`/antigravity-models` for a fresh catalog with IDs, aliases, efforts and observed context limits.
Commands open local forms without calling a model. The terminal command palette also offers status, usage and doctor.

| Command | Result |
| --- | --- |
| `/antigravity-status` | Last catalog check, process counts, session recovery, context, first token and tool wait times |
| `/antigravity-doctor` | Check the executable, sign-in, catalog, storage, ACP and the authenticated loopback MCP endpoint |
| `/antigravity-usage` | Read quota and reset times, highlighting low percentages |
| `/antigravity-restart` | Start a fresh CLI process while existing turns drain |
| `/antigravity-debug` | Toggle local timing logs for this project until plugin reload |
| `/antigravity-conversations` | Show saved session links for this folder and account |
| `/antigravity-clean` | Confirm permanent removal of this idle session's linked Antigravity copy. OpenCode keeps its chat. |
| `/image-model` | Pick the default image generation model across all providers (searchable modal in TUI / `Ctrl+P`, interactive form in Desktop App & Web). |

Timing logs contain model settings, counts and durations. They exclude prompts, account identifiers, tool arguments and results.
First token includes reasoning. Tool wait includes the time OpenCode spends waiting for a person. Usage warnings appear
when you check usage; the plugin doesn't poll your subscription in the background.

`agy` is looked up in `PATH`, `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and `%LOCALAPPDATA%\agy\bin`. To use
another one, set `OPENCODE_AGY_PATH` or the `executable` option.

### Options

```json
{
  "plugins": [
    {
      "package": "file:///path/to/opencode-antigravity-agent",
      "options": {
        "warmup": "adaptive",
        "processIdleMinutes": 60,
        "sessionIdleMinutes": 30,
        "promptInactivityMinutes": 5,
        "quotaWarningPercent": 10,
        "modes": { "plan": "plan" },
        "efforts": { "build": "low" },
        "imageGeneration": true,
        "debug": false
      }
    }
  ]
}
```

`modes` picks an Antigravity mode per OpenCode agent: `default`, `accept-edits`, `auto` or `plan`. The `plan` agent uses
`plan` and the rest use `default`. In `accept-edits` and `auto`, Antigravity stops asking about some of its own tools, so
OpenCode's permission rules do not see those calls.

- **Warmup**: `adaptive` starts the CLI for recently used projects and on model selection. `always` warms every project
  at setup. `off` defers startup until a request or an explicit check. Idle limits accept 0.1–1440 minutes.
- **Inactivity**: `promptInactivityMinutes` cancels a silent prompt without replaying it. Set `0` to disable. OpenCode
  tool waits and pending permission decisions pause this timer. A long native CLI tool that reports no updates can time out.
- **Effort**: `efforts` sets defaults by agent. A selected variant wins. Use a level listed for the chosen model.
- **Aliases**: `"aliases": { "quick": "example" }` adds a picker entry for the model ID `example` when present.
  Replace `example` with an ID from `/antigravity-doctor`. Real IDs take precedence.
- **Input types**: `agy models` only reports names and effort levels. To limit what OpenCode offers for a model,
  use `"inputs": { "example": ["text", "image"] }`. Text is always enabled. Other supported values are `audio`, `video`
  and `pdf`. Without an override the plugin offers all five transport formats; actual support depends on the model.
- **Image generation**: Enabled by default (`"imageGeneration": true`). Registers `antigravity-image/nano-banana` as an OpenCode image model backed by Antigravity's built-in `image-generator` subagent over the shared `agy acp` process. Set `"imageGeneration": false` to disable it. To make it your default image model in OpenCode:

  ```json
  { "experimental": { "image_generate": { "model": "antigravity-image/nano-banana" } } }
  ```

  Limits: one image per request, one request at a time, up to 16 PNG/JPEG/WebP references (48 MiB total), no masked edits, and dimensions are passed as prompt guidance. Ephemeral conversations and their local brain folders are cleaned up after each request.
- **Quota**: set `quotaWarningPercent` to `0` to disable low-quota highlighting. Unknown options are rejected.

## How it works

The sessions of a project share one `agy acp` process, and each has its own Antigravity conversation.

- **Tools.** Every tool OpenCode offers the agent, including skills, MCP tools, subagents and questions, is served to
  Antigravity by a local MCP server with a random token. A call pauses Antigravity's turn, OpenCode runs the tool with its
  usual permissions and card, and the result goes back into the same turn.
- **Instructions.** The agent's role, `AGENTS.md`, skills and MCP guidance are added after Antigravity's own system
  prompt.
- **History.** Only new messages are sent. An undo or fork copies the Antigravity conversation at the last shared turn.
  When there is none, OpenCode's history starts a new conversation.
- **Accounts.** When `agy login --status` includes an email address, a local hash distinguishes catalog caches and
  saved links. The first request after upgrading may rebuild older untagged history. Switching accounts can resend the
  current OpenCode chat to the new account. Start a separate chat if the history must stay private. When the CLI omits
  identity, account-specific cache isolation is unavailable.
- **Compaction** runs in a copy of the conversation, which is then deleted.
- **Speed.** Starting the process and signing in takes about four seconds. A project that used Antigravity in the last
  week does this when it opens, and any project does it when you pick an Antigravity model. After that, opening or
  resuming a conversation takes milliseconds. The rest of the wait is Antigravity itself: each model call takes
  2 to 3 seconds, also without OpenCode, and a task needs one per round of tools. Gemini Hydrogen and Helium on low effort
  were the quickest.
- **Reloads.** OpenCode reloads this plugin when its files or the plugins before it in the config change. Chats go on
  afterwards. Only a reply being written at that moment stops.
- **Lifetime.** The process stops after an idle hour (it uses about 260 MB) and the next message starts it again.

### Differences from Claude Agent

- **Antigravity keeps its built-in tools.** Claude Agent turns Claude Code's off. Google's
  [terms](https://antigravity.google/terms/) (section 6) forbid using the CLI as a raw model behind another agent loop,
  so this plugin leaves Antigravity's prompt, loop and tools in place and asks it to prefer OpenCode's. When it does use
  its own, the request is checked against your OpenCode `edit`, `shell`, `read`, `external_directory` and similar rules,
  and the call shows as a card.
- **Tool ordering.** Antigravity usually issues MCP requests sequentially. The plugin batches requests already received,
  matching exact tool names and arguments before dispatch.
- **Long tools split the turn.** Antigravity drops an MCP call after 180 seconds. After 165 the plugin pauses the turn and
  sends the result in a new prompt, so slow commands and unanswered questions still work.
- **No web search provider.** Antigravity cannot search without a model call.

### Limits to know about

- Antigravity decides when to ask. It does not ask for things its own settings allow, for writes to the system temp
  folder, or for its own plan files, so OpenCode's rules do not cover those.
- It also loads your own Antigravity skills, rules and MCP servers.
- It only works inside an OpenCode session, not for one-off generation calls.
- Deleting an OpenCode session leaves the Antigravity conversation. `agy conversations clean` removes old ones.

## Develop

```sh
npm ci --ignore-scripts
npm audit
npm run check
npm run lint
npm run bench         # local synthetic history benchmark, no model calls
npm test              # needs Bun
npm run test:native   # the installed opencode with a scripted agy, in isolated folders
npm run test:package  # pack, install in a temporary folder and run the native checks (macOS/Linux)
npm run test:live     # two small turns that use your quota
```

The runtime uses `@opencode/schema` directly. Keep its version aligned with the development-only `@opencode/plugin` SDK.
The npm overrides for `glob`, `minimatch` and `tar` address advisories in the SDK's tooling. Recheck them when upgrading
the SDK. `npm run test:package` audits a fresh consumer install, where npm does not apply these overrides.

[PLAN.md](PLAN.md) records what was built and checked.

## License

Licensed under the [MIT License](LICENSE). Portions adapted from OpenCode's Claude Agent retain their original
MIT copyright and license in [NOTICE](NOTICE).
