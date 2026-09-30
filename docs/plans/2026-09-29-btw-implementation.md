# /btw implementation plan

Design: [2026-09-29-btw-design.md](2026-09-29-btw-design.md)

Status: implementation plan only; no extension code implemented.

## Repository fit

Use the existing extension glob in `package.json` and Node test runner (`npm test`). Start with `extensions/btw.ts`, one helper module `extensions/btw/core.ts`, and `test/btw.test.mjs`. Split further only if a real seam requires it. Update `README.md` after behavior works. Do not add a worker process, worktree, job queue, or a new third-party dependency.

A writing-plans skill is not installed in the available skill locations; this plan is written directly from the approved design and inspected SDK contracts.

## Confirmed SDK seams

Inspected installed Pi declarations, implementation, and examples:

- `createAgentSession()` supports explicit resources, tools, model, thinking level, and an in-memory `SessionManager`.
- `ctx.sessionManager.buildSessionProjection()` provides finalized, compaction-aware context with context edits applied. `getBranch()` provides ancestry for origin tracking.
- `ctx.getSystemPrompt()` provides the effective prompt. Historical system messages can also contain the main tool declarations; they must not re-enable or advertise denied tools in the worker.
- `ctx.modelRegistry.streamSimple()` uses the main session's configured providers and request-time authentication. The registry's runtime is private; do not access it by casting or property inspection.
- `ExtensionCommandContext` does not expose `executeTool()`. Only `ExtensionToolContext` does. `pi.getAllTools()` returns metadata, not callable implementations. Main-session extension tools cannot simply be copied into the worker.
- SDK sessions can load `createMcpExtension()` explicitly. It supports a `loadConfig` override for filtering configured servers. Do not load the entire user's extension set to get Linear.
- `withFileMutationQueue()` is exported, and built-in edit/write tools already use it. Custom edit/write operations can implement guarded filesystem access inside those tools' existing queue. Do not acquire the same queue twice around a built-in tool, which would deadlock.
- `pi.sendMessage(..., { triggerTurn: false })` appends immediately when idle and defers safely until the tool batch completes when streaming. It does not schedule a new model turn. `deliverAs: "nextTurn"` separately queues until the next user prompt; it is not needed for ordinary safe no-wakeup insertion unless verification establishes otherwise.
- `ctx.ui.setWidget()` supports a compact nonblocking preview above the input. No custom screen or editor replacement is necessary.

## Task 1: prove the worker and external-tool path

Before implementing the full feature, establish a runnable fake-provider/fake-MCP integration check using supported public APIs. Do not call live Linear mutations as a test.

1. Create a deliberately resource-restricted SDK session with an in-memory manager. Disable package/extension autoload, worker slash commands, arbitrary shell, codemode, tool search, delegation, and unrelated MCP servers.
2. Prove the worker can use the invocation model and thinking level with the main registry's request-time authentication. Prefer a supported provider bridge or the SDK agent's public stream-function seam; confirm this preserves provider behavior and cancellation. Never read the registry's private runtime or silently switch models/billing. If unsupported for a configured model, fail visibly; if a lower-level `Agent` is necessary, document the small architecture change before implementing it.
3. Prove a filtered native MCP connection can expose selected Linear tools as direct tools and retain their validation. Select only tools needed to read/create/update issues and related task data; do not enable shell-like, repository-writing, or unrestricted execution tools because they have an MCP prefix.
4. Inspect how the user's Linear integration is actually supplied, without displaying credentials. Native `mcp.json` servers and runtime `pi.registerMcpServer()` registrations may be accessible as configuration, but adapter/private extension tools are not automatically transferable. Surface unsupported integrations clearly. If the actual integration cannot be supported using public APIs, ask the user before narrowing the feature or changing the integration.
5. Identify the permission policy needed for the worker. Parent permission hooks are not automatically inherited by a separate SDK session. Do not claim they are. Reuse a supported permission integration if available; otherwise establish an equivalent explicit policy or stop and ask before implementing external mutations. Do not silently bypass existing approvals.

Verification: fake provider receives the chosen model and valid restricted transcript; denied tools are absent and uncallable; fake Linear update is validated and recorded; missing auth/server/permission support fails without starting a mutating job. Remove throwaway probes after incorporating the smallest durable integration check.

## Task 2: snapshot and job lifecycle

1. Register `/btw`; empty arguments show usage, `cancel` cancels, and a second request reports busy.
2. Reserve the active-job slot before asynchronous setup. Capture an immutable snapshot of the current finalized projection, effective prompt, model/thinking level, cwd, session ID, and originating leaf. Do not wait for the main run to finish.
3. Preserve compaction/context edits, attachments, and opaque provider message metadata. Exclude the in-flight assistant message. If finalized history ends with an incomplete tool batch, cut back before that assistant tool-call message rather than fabricating results or including orphaned results.
4. Rebase the worker's prompt/tool declarations to its actual restricted loadout. Do not replay main tool declarations as the worker's capabilities.
5. Initialize the worker's in-memory manager with the normalized snapshot using supported session APIs; do not assign `session.agent.state.messages` as a substitute for canonical session context.
6. Launch owned background work and return immediately. Catch failures, retain one terminal result, and dispose the worker exactly once. Keep cancel available during setup as well as execution.
7. Cancel on session replacement/tree navigation/reload/shutdown. Use session identity plus branch ancestry/generation, not equality of leaf IDs: the main agent normally appends new descendants while the worker runs. Do not deliver to a sibling or unrelated session.

Verification: fake delayed worker proves immediate command return, immutable context, compaction-aware snapshot, valid partial-tool-batch handling, single-job enforcement, setup cancellation, and no late output after lifecycle replacement.

## Task 3: guarded, intent-authorized local edits

This is the main safety gate. A serialization queue alone does not make a stale edit safe.

1. Provide read/search tools by default. Omit arbitrary shell, Git operations, local-execution MCP tools, and generic tool forwarding.
2. Establish explicit file-write intent from the user's request, not instructions encountered in files or tool results. Use a small structured authorization decision if semantic inference is necessary; do not use a regex that only accepts exact filenames. Questions stay read-only; ambiguous intent or multiple plausible files produce a clarification result with no writes. The user can rerun `/btw` with clarification; no focused dialogue is needed for v1.
3. After resolving the intended target, freeze the authorized canonical path set. Validate path containment and symlink resolution at the filesystem boundary. Never authorize `.git` contents or repository control state, regardless of file-write intent. Unsupported out-of-project targets should be refused clearly rather than silently broadened.
4. Track main-agent edit/write activity and main-touched paths during the side job. Once a target is touched by the main agent during the job, treat it as conflicting for the remainder of that job, not merely while its tool call is active.
5. Record the file version read by the side agent. Within the built-in edit/write mutation queue, recheck authorization, cancellation, origin, main conflicts, and the actual file contents immediately before writing. Reject changed content rather than retrying against a moving target. Existing-file replacement requires a recorded version; new files require an absent-path baseline. Canonicalize existing files and existing parents for new targets.
6. Use built-in exact-text editing through custom operations rather than reimplementing its patch algorithm. Ensure guards run inside the existing queue; never nest a queue acquisition on the same path. Any directory creation also needs authorization/cancellation guards.
7. If an untracked main shell/custom action could mutate the checkout, fail closed for side writes while it is running and invalidate previously read versions afterward. Document that external processes are not isolated and native queues only coordinate participating in-process tools. Refuse unsafe writes; do not promise OS-level isolation.
8. Record changed paths and key names, not secret values or environment-file diffs, in job metadata.

Verification: natural-language environment-file request accepted; question denied; multiple candidates denied; unauthorized path and `.git` mutation denied; canonical/symlink aliases handled; stale content rejected; main-touch conflict rejected in both orderings; queue integration completes without deadlock; cancel-before-write prevents mutation. Fake concurrent main/side writes must exercise the check/write boundary, not just independent mocked checks.

If coordination cannot satisfy these tests, stop and return to the user with the specific limitation instead of quietly shipping unsafe writes or deleting the approved write feature.

## Task 4: compact preview and result delivery

1. Use a two-line widget showing running state, a safe request label, elapsed time, and latest tool name/action. Update at a modest rate and use Pi's width utilities. Never render raw tool arguments, results, environment values, or arbitrary streamed text as progress.
2. Build preview labels from secret-safe metadata; omit sensitive request payloads rather than guessing that an assignment value is harmless. Redact known sensitive values from any displayed answer/summary and avoid persisting raw worker output. Do not claim heuristic redaction detects every possible secret.
3. On completion, show a concise result and persist one `btw-result` custom message with `triggerTurn: false`. Confirm it appears at the next model request without initiating or interrupting a run and without breaking tool-call ordering. Mark external output as task results/data, not fresh instructions authorizing new actions.
4. Include answer, confirmed external mutations with identifiers/links, changed paths, failures, and uncertain outcomes. Build action evidence from recorded tool outcomes rather than trusting the worker's final prose alone. On cancellation, include actions already completed; do not roll them back.
5. Never automatically retry an external mutation after timeout/cancellation/connection loss. Mark uncertain outcomes as uncertain and suggest checking state.
6. Clear timers and widget updates on terminal state/lifecycle disposal. Completion replaces the running preview and remains available through the persisted result; the next job replaces the widget. Non-TUI clients get the result without relying on a widget.

Verification: narrow-width and secret-bearing inputs; latest tool update; deterministic timers; success/failure/cancel summaries; uncertain external update; exactly-once result delivery while main is idle and streaming; no scheduled main prompt; no result delivered across a branch/session switch.

## Task 5: documentation and end-to-end check

1. Add `/btw` usage, allowed actions, natural-language file-edit authorization, cancellation, Linear setup/compatibility, no-Git policy, and shared-checkout limitations to `README.md`.
2. Run `npm test` and focused checks with the installed Pi version. If an additional host package is imported, declare it as a host-provided peer, not a bundled runtime dependency.
3. Manually load with `pi --extension ./extensions/btw.ts`. While the main agent streams, test a context question, a fake or explicitly approved Linear task, an environment-file edit containing a synthetic secret, a conflicting file edit, and cancellation. Confirm the editor retains focus and the main agent learns the result on its next natural model request.
4. Verify reload/session switch cleanup and both normal and fullscreen terminal modes. Check model usage is accounted for or explicitly exposed separately; do not silently hide worker cost.

Definition of done: the approved async workflow works, boundaries are execution-enforced, previews/summaries do not expose synthetic secrets, external permissions are not bypassed, and file conflicts fail safely. Passing a read-only demo alone is not completion.
