# Antigravity Agent for OpenCode

Adds **Antigravity Agent** to OpenCode's model picker. It runs the official Antigravity CLI (`agy`) on your machine the
way OpenCode's built-in Claude Agent runs Claude Code: Antigravity thinks, OpenCode runs the tools.

Built for OpenCode 2.6.7 and tested with `agy` 1.6.4 on macOS.

## Set up

1. Install the [Antigravity CLI](https://antigravity.google/docs/cli/using/) and run `agy login`.
2. Add this folder to `plugins` in `opencode.json`:

   ```json
   { "plugins": ["file:///path/to/opencode-antigravity-agent"] }
   ```

3. Restart OpenCode and pick a model under **Antigravity Agent**. Low, medium and high effort are model variants.

`/antigravity-usage` shows how much of your limits is left. The model list refreshes every hour and when you reconnect.

`agy` is looked up in `PATH`, `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and `%LOCALAPPDATA%\agy\bin`. To use
another one, set `OPENCODE_AGY_PATH` or the `executable` option.

### Options

```json
{
  "plugins": [
    {
      "package": "file:///path/to/opencode-antigravity-agent",
      "options": { "executable": "/path/to/agy", "modes": { "build": "accept-edits" } }
    }
  ]
}
```

`modes` picks an Antigravity mode per OpenCode agent: `default`, `accept-edits`, `auto` or `plan`. The `plan` agent uses
`plan` and the rest use `default`. In `accept-edits` and `auto`, Antigravity stops asking about some of its own tools, so
OpenCode's permission rules do not see those calls.

## How it works

The sessions of a project share one `agy acp` process, and each has its own Antigravity conversation.

- **Tools.** Every tool OpenCode offers the agent, including skills, MCP tools, subagents and questions, is served to
  Antigravity by a local MCP server with a random token. A call pauses Antigravity's turn, OpenCode runs the tool with its
  usual permissions and card, and the result goes back into the same turn.
- **Instructions.** The agent's role, `AGENTS.md`, skills and MCP guidance are added after Antigravity's own system
  prompt.
- **History.** Only new messages are sent. An undo or fork copies the Antigravity conversation at the last shared turn.
  When there is none, OpenCode's history starts a new conversation.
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
- **OpenCode tools run one at a time.** Antigravity makes MCP calls in sequence even when the model asks for several.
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
npm run check
npm test              # needs Bun
npm run test:native   # the installed opencode with a scripted agy, in isolated folders
npm run test:live     # two small turns that use your quota
```

Parts of the code are adapted from OpenCode's Claude Agent (MIT, see [NOTICE](NOTICE)). [PLAN.md](PLAN.md) records what was
built and checked.
