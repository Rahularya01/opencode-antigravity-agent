# Antigravity Agent for OpenCode 2.6.7

Goal: use the native provider and chat UI to interact with a local, unmodified
Antigravity agent. The CLI owns authentication, model execution, tools, and
conversation history. Keep the existing Desktop panel available independently.

## Implementation checklist

- [x] 1. Provider: register an external login, discover `agy models`, group
  effort variants and check the OpenCode provider and model APIs.
- [x] 2. ACP: implement stdio framing, lifecycle, model selection, per-session
  conversation references, cancellation, and reconnection via `session/load`.
- [x] 3. Chat: accept direct user turns only, render streamed text and tool
  status, and handle interactive permission requests. Test using a local fixture.
- [x] 4. Account and workspace safeguards: reject auxiliary generation and
  autonomous continuations, prevent replay, suppress retries, and verify errors.
- [x] 5. Release: type-check, run tests, check the installed package and real
  CLI, document limitations and installation, and enable for this workspace.

## Acceptance criteria

Use the native picker and composer without a second inference service. No
token extraction, impersonation, HTTP inference endpoint, or replacement of
Antigravity tools. Do not send OpenCode history, system prompts or tool schemas.
Fail closed when the intended user turn or session cannot be identified.
Test safe failure paths before sending a small live prompt. Record what is
verified and what still requires Desktop interaction.

## Verification record

- Windows, OpenCode 2.6.7: external login and provider registered; eight
  model families from 23 CLI entries. No change to the default model.
- TypeScript and eight automated tests passed. A separate native CLI test
  exercised the provider with two synthetic prompts, effort selection,
  streaming, session reload, and rejection of stale replay output.
- One live Gemini Neon Low Plan turn read this document with the official
  agent's file tool and returned a streamed answer in OpenCode.
- Native activity update: a live main-chat preview produced five `tool_use`
  records. `providerExecuted` keeps OpenCode from executing those calls a
  second time. The separate Desktop panel has its own presentation.
- Desktop visual checks remain manual: open a new local session, select
  Antigravity Agent, choose a model and effort, and confirm the main chat
  streams text. On a disposable project, reject an action that requires
  approval and verify it did not execute. Permissions were tested with
  simulated ACP requests. Other models have been discovered, not exercised.

## References

- [OpenCode Claude Agent, v2.6.7](https://github.com/anomalyco/opencode/tree/v2.6.7/packages/core/src/plugin/provider/claude-agent)
- [OpenCode server plugins](https://opencode.ai/docs/build/plugins/server/)
- [Google Antigravity terms, section 6](https://antigravity.google/terms/)
- [Google ACP guide](https://antigravity.google/docs/ide/extensions/acp/)

## Extension milestones

- [x] 6. Bridge connected OpenCode MCP tools with a per-turn loopback server and
  open-once approvals using the original OpenCode MCP permission action.
- [x] 7. Render provider-executed tool cards, ACP diff previews and plan updates.
- [x] 8. Send explicitly selected OpenCode skills as text (selected skills only).
- [x] 9. Send resolved text, image, audio and PDF attachments with size checks.
- [ ] 10. Persistent connections and explicit Antigravity session branching
  remain future work. Each turn still starts a fresh ACP process and loads the
  saved conversation.
- [ ] 11. A dedicated quota/status UI and automatic catalog refresh remain future
  work; `agy usage` is still the source for limits.
- [x] 12. Preserve Plan used by OpenCode's plan agent and Default permissions.
  Additional Antigravity modes remain future work.
- [x] 13. Run regression tests, update documentation and verify the package.

## Extension verification

- Native CLI fixture covers MCP bridging, authentication, attachment delivery,
  effort selection, streaming, session reload and replay suppression.
- Live Gemini Neon Low Plan turn verified a user attachment and an `example_check`
  MCP tool round-trip; the tool was recorded as `example_check`, not as prose.
- 13 automated tests and TypeScript checks pass. The repository excludes local
  `node_modules`, generated tarballs and machine-specific configuration.
