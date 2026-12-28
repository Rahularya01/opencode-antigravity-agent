# Plan and verification

Goal: use Antigravity from OpenCode the way the built-in Claude Agent uses Claude Code.

## How Claude Agent works (OpenCode 2.6.7)

It uses neither ACP nor a raw API. The Claude Agent SDK starts the local `claude` CLI with Claude Code's own tools turned
off. OpenCode's tools, skills and MCP tools are offered through an in-process MCP server. Each call is parked and
returned to OpenCode as a normal tool call, and its result resumes the same turn.

`agy` has no SDK, but `agy acp` offers what is needed: resume, fork, a system prompt addition, MCP over HTTP and
permission requests.

## Milestones

- [x] 1-9. Provider, ACP transport, chat, safeguards, MCP bridge, tool cards, skills and attachments (0.2).
- [x] 10. Persistent connections and conversation branching: one process per session, resume after a restart, forks at the
  last shared turn, rebuilds from OpenCode's history.
- [x] 11. Usage and catalog: `/antigravity-usage`, hourly and on-connect model refresh, context windows measured in chat.
- [x] 12. Antigravity modes per OpenCode agent through the `modes` option.
- [x] 13. Tests, documentation and package check.
- [x] 14. Claude Agent parity: OpenCode runs its own tools, subagents, compaction, instructions, titles, steering.

0.3 replaces some 0.2 rules on purpose. Subagents, compaction and OpenCode instructions used to be rejected and now work,
as in Claude Agent. The boundary that stays: Antigravity's own prompt, loop and tools are not removed, credentials are not
read, and calls from outside a session are refused.

## Protocol facts this relies on (agy 1.6.4)

- `_meta.antigravity.systemPrompt.append` works on new, resumed and forked sessions.
- `_meta["antigravity/alwaysLoad"]` on an MCP tool offers it by name as `mcp_opencode_<tool>`.
- MCP calls are reported and made one at a time, and fail after 180 seconds. Progress messages do not extend that.
- `session/cancel` during an MCP call leaves the conversation usable.
- `_meta.jetbrains.air.fork.messageId` forks at the end of that message's turn, also from another process.
- A second `session/prompt` during a turn ends the first request at once and continues on the second.

## Verified on macOS with OpenCode 2.6.7

Automated: `npm test` (tool pairing, time limit, interrupt, undo, fork, lost conversation, permissions, side calls) and
`npm run test:native` (real OpenCode with a scripted `agy`).

Live, with Gemini Helium Low: OpenCode `read`, `shell`, `skill` and `subagent` calls; Antigravity's own write, edit and
command tools; resume; fork; Plan agent; interrupt and continue; title; compaction and recall after it; a 172-second
command; `/antigravity-usage`.

Not checked: Windows and Linux, image, audio and video input with a real model, and how cards look in the desktop app.
Only one of the listed models was used.
