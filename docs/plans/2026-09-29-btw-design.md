# Async /btw side agent

## Approved scope

`/btw <request>` starts one asynchronous, one-off side agent using a snapshot of the current conversation and the same model. The main agent continues working. The side exchange does not enter the main conversation; only its completion summary does.

The side agent can answer questions, investigate, perform requested external actions such as Linear updates, and make intentionally requested local file edits. It cannot stage, commit, or perform other Git mutations.

## User experience

The command returns immediately. A compact widget above the input shows the request, elapsed time, and latest activity, such as the current tool call. It does not steal focus or stream a full transcript.

On completion, show a compact answer or action summary with success, failure, or cancellation status. `/btw cancel` cancels the active job. Only one job may run at a time; a second request receives a clear busy response. No follow-up conversation or job queue in v1.

The summary becomes available to the main agent on its next model turn, without interrupting an active turn or triggering a turn just to acknowledge completion.

## Authorization and safety

Local reads are allowed by default. Local writes require clear intent in the request, not exact paths. For example, "update the environment file to enable debug logging" authorizes finding and editing the relevant environment file; "why isn't debug logging working?" authorizes investigation only. If several files plausibly match, ask for clarification rather than guessing or writing to all of them.

Restrict the side agent's tools at execution time, including nested tool calls. Do not rely on its prompt alone. No unrestricted shell or indirect route to Git mutations. External capabilities must be deliberately selected; do not expose every installed MCP tool indiscriminately. Configured permissions still apply to external actions.

If the main agent is changing the same file, stop the side edit and report the conflict. A write-conflict check is a guardrail, not filesystem isolation: implementation must determine how main and side writes are observed and coordinated, including the check/write race. Do not claim a strict guarantee for untracked shell commands or external processes. If safe coordination cannot be established for a path, refuse that edit rather than silently permitting it.

Read file contents when needed for the task, but do not display secrets in previews, logs, or summaries. For environment-file changes, report paths and key names, never secret values.

Cancellation does not undo completed external updates or file edits. Failures and cancellation must report completed, failed, and uncertain actions separately. Do not automatically retry mutating external calls whose outcome is unknown.

## Architecture

Preferred approach: an independent SDK agent with a restricted toolset, owned by the extension. A separate Pi process is an alternative but adds plumbing for context transfer and tool access. No worktree is needed for the agreed scope; shared-checkout writes require coordination instead.

At command invocation, capture the conversation snapshot, model, request, and originating session/branch identity. Capture finalized messages only and keep tool-call/result pairs valid if the main agent is mid-turn. The worker uses its own transcript and emits bounded progress events to the widget. Do not reuse main-agent control operations or recursively load the /btw extension into the worker.

On termination, create a concise summary containing the answer, confirmed external actions with identifiers/links where useful, changed file paths, and any failures or uncertain outcomes. Persist/display it in the originating conversation and make it available at the next model request without scheduling an automatic turn. Raw side-agent messages and tool results stay out of main context.

Cancel and clean up the worker on extension shutdown/reload or session replacement. Never deliver a stale result to a different session or branch. Preserve a report of known completed actions where the originating session remains available. Do not automatically resume jobs after restart.

## Implementation questions to resolve

- SDK access to finalized branch context, authenticated model selection, and restricted external tools, including MCP tools registered by other extensions.
- Safe local-write coordination with the main agent; behavior for writes outside the built-in edit/write tools.
- How to request clarification or permission without disrupting the main editor. An ambiguous request must remain non-mutating until clarified; a blocked result asking the user to rerun with clarification is sufficient for v1.
- Correct no-wakeup summary delivery during an active turn and across session/branch changes.

## Verification

Use the repository's existing Node test runner and fake worker/tool events. Cover immediate command return, single-job enforcement, context snapshot isolation, no automatic main turn, summary delivery, cancellation and partial results, restricted direct/nested tools, intent-based edit authorization, ambiguous-file refusal, conflicting-write refusal, secret-safe preview/summary, and lifecycle cleanup. Manually verify the compact widget while the main agent streams output.

## Explicitly out of scope

Multiple concurrent side jobs, interactive side chat, automatic mutation retries, Git mutations, worktrees, and durable job resumption.
