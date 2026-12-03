# Background agents implementation plan

Design: [2026-12-02-agents-design.md](2026-12-02-agents-design.md)

Status: implementation plan only; no extension code yet.

## Repository fit

Use the existing Node test runner (`npm test`) and the `/btw` patterns:

- **Swappable child runner.** `registerAgents(pi, startChild = runChild)` mirrors `registerBtw(pi, worker)`, so tests drive everything with a fake child and make no model calls.
- **SDK-gated tests.** Tests that need the real SDK use a scripted `registry.streamSimple`, as in `test/btw-plugins.test.mjs`. They are skipped unless `PI_BTW_TEST_SDK` points at the SDK's `dist/index.js`.
- **Reuse from `btw`.** Use `snapshot()` from `extensions/btw/core.ts` for fork context, and the session setup in `extensions/btw/worker.ts`.

No new dependencies.

**Develop the entry point at `extensions/agents/index.ts`.** The `pi-plugins` package is installed from this working tree, and its `./extensions/*.ts` glob would load a half-built `extensions/agents.ts` into every live Pi session. For manual checks, use `pi --no-extensions -e extensions/agents/index.ts`. Task 8 moves the file to `extensions/agents.ts`.

Each task ends with `npm test` passing and one commit using the message given.

## SDK seams confirmed on Pi 1.6.0

- **Child sessions:** `createAgentSession()` with `DefaultResourceLoader`, `ModelRuntime`, and `SessionManager`, as `btw/worker.ts` builds them. Request-time auth comes from `ctx.modelRegistry.streamSimple`.
- **`SessionManager`:**
  - `create(cwd, dir, { id })` writes `<timestamp>_<id>.jsonl`. Look files up by the `_<id>.jsonl` suffix.
  - Hex IDs pass `assertValidSessionId`.
  - Nothing is written until the first user or assistant message, so entries appended before then are flushed with it.
  - `open(path)`, `forkFrom(src, cwd, dir, { id })`, `appendCustomEntry(type, data)`, `appendMessage()`, `getHeader().parentSession`.
- **`AgentSession`:** `prompt()`, `steer()`, `sendCustomMessage(msg, { triggerTurn, deliverAs })`, `abort()`, `waitForIdle()`, `isStreaming`, and `subscribe()`, whose events include `agent_end`, `message_end`, and `tool_execution_start`.
- **Main session:**
  - `pi.sendMessage(msg, { deliverAs: "steer" | "nextTurn", triggerTurn })`;
  - `pi.on("tool_call")` returns `{ block, reason }`;
  - `registerMessageRenderer()`, `ctx.ui.setWidget()`, `ctx.ui.custom({ overlay: true })`, `ctx.ui.select()`.
- **Lifecycle events:** `session_shutdown` reasons are `quit | reload | new | resume | fork`. `session_start` reasons are `startup | reload | new | resume | fork`.
- **Tools:** `ToolDefinition` has `execute(id, params, signal, onUpdate, ctx)`, `renderCall`, `renderResult`, and `executionMode`. `ctx` carries `model`, `thinkingLevel`, `sessionManager`, `modelRegistry`, `hasUI`, and `getSystemPrompt()`.
- **Models:** `modelRegistry.find(provider, id)` and `getAvailable()`.
- **Orphaned tool calls:** Pi fills a call with no result with "No result provided". This lets an interrupted child resume.

## Task 1: probe the unconfirmed seams

Write a throwaway SDK probe with a scripted model. Confirm each item before building on it:

1. `sendCustomMessage(..., { triggerTurn: true })` on an idle child session starts a run, and `agent_end` fires when it ends.
2. A steer sent during a long tool call arrives after that call. The timeout grace period depends on this.
3. A child's `tool_call` hook sees `edit` and `write` calls made inside codemode.
4. An unknown `agents` key in `settings.json` survives `SettingsManager.getSettings()`. If it doesn't, read the JSON files directly.
5. Two `ask` calls in one assistant message execute in parallel by default, so the second can be rejected while the first is open.

Fix the design if any of these fails, and tell the user before continuing. Delete the probe; the durable checks move into the SDK-gated tests in Task 3.

## Task 2: storage, `extensions/agents/store.ts`

**Commit:** `feat(agents): store child transcripts per main session`

1. **Folder:** `~/.pi/agent/subagents/<main-session-id>/`.
2. **Child sessions:** create one with `{ id: agentId }`; open one by ID; fork one into a folder with `forkFrom` (used by forked-parent resumes).
3. **Entries:**
   - an `agent-start` custom entry: ID, parent agent ID or none, group ID, task options;
   - an `agent-end` entry: state, reason.
4. **`readFolder(dir)`** returns one record per child. Each record has:
   - state, from the last end entry: an open `ask` call with no result means asking, and no end entry means interrupted;
   - parent, group, and last assistant text;
   - usage summed from assistant messages;
   - transcript path.
5. **`findInForkHistory(id, sessionManager)`** follows `parentSession` headers to earlier main sessions' folders.
6. **`spawnedIds(entries)`** reads `agent_spawn` tool results from a session's entries, so queued children can be recovered. **`deliveredIds(entries)`** reads `agent-result` messages, so undelivered results can be found.

**Tests:** use fixture folders written with real `SessionManager` calls and cover every state above, the fork-history lookup and copy, the spawned and delivered ID scans, and a file not existing before the task message.

## Task 3: child runner, `extensions/agents/child.ts`

**Commit:** `feat(agents): run child sessions in process`

1. **`runChild(spec, hooks)` returns a handle:**
   - `run(text)` prompts the child and resolves at `agent_end`;
   - `steer(text)`;
   - `deliver(message, wake)` uses `sendCustomMessage` to add a message to this child's own session;
   - `abort()`, `lastText()`, `dispose()`.

   The hooks report activity (tool name or last text line), usage, idle (every `agent_end`, with its stop reason), and `ask(question)`, which returns a promise of the answer.
2. **Session setup:** copy `btw/worker.ts`, but drop the approval prompts, `FileGuard`, and redactor. Retries and compaction stay off, as in `btw`.
   - **Extensions:** load the parent's extensions, excluding any extension that registers `agent_spawn`.
   - **System prompt:** append the child preamble from the design. A child with `spawn` gets the orchestrator lines too.
   - **`fresh`:** Pi's normal system prompt.
   - **`fork`:** copy the spawning session's branch into the child file with `snapshot()`, and reuse its system prompt.
3. **Tools:** a `tools` allowlist is applied with `setActiveToolsByName`. `ask` is always added; the four `agent_*` tools are added when the spec includes them.
4. **`ask`:** 4 KB limit, and a second open call is rejected with the design's text. The call resolves through `hooks.ask`.
5. **`files`:** add a pure helper `ownsPath(files, cwd, path)` that canonicalizes existing parents and treats directory entries as prefixes. The child's `tool_call` hook blocks `edit` and `write` outside the list, naming the owned paths.

**Tests:**

- **Offline:** `ownsPath` with inside, outside, `../`, symlinked, and directory-prefix paths.
- **SDK-gated (scripted model):**
  - the transcript file has the start entry and the task;
  - an allowlist hides other tools;
  - `ask` round-trips through `hooks.ask`, and a parallel second `ask` is rejected;
  - `files` blocks an `edit` outside the list, both directly and through codemode;
  - a `fork` child sees the parent's branch;
  - `deliver(..., true)` on an idle child starts a run.

## Task 4: registry, tools, and delivery, `extensions/agents/index.ts`

**Commit:** `feat(agents): add agent_spawn, agent_send, agent_stop and agent_status`

1. **Records:** `registerAgents(pi, startChild)` keeps a record for each child: state, parent node, group, handle, open question, usage, activity, timestamps. The main session is the root node.
2. **`agentTools(node)`** builds the four tool definitions for one node. The main session registers them with `pi.registerTool`; Task 5 passes them to children that can spawn.
3. **`agent_spawn`:**
   - validate every task first (`provider/id` model via `find`, thinking level, tool names from `pi.getAllTools()`), then start or queue each;
   - IDs are 6 hex characters, unique within the folder;
   - return IDs, states, and `groupId`.
4. **Queue:** at most 20 `running` agents; queued agents start in FIFO order.
5. **Delivery:** to the parent node only.
   - **Main parent:** `pi.sendMessage({ customType, content, display: true, details }, { deliverAs: "steer", triggerTurn: true })`.
   - **Child parent:** `handle.deliver`.
   - **Message types:** `agent-ask` for questions and `agent-result` for results. `details` carries IDs and states for renderers and reconciling.
6. **Groups:** report once when no member is active. Stopped members are listed as stopped, and an all-stopped group sends nothing. A member resumed after its group reported sends its own result.
7. **`agent_send`:** follow the design's state table, including the forked-parent copy.
8. **`agent_stop`:** abort the child, refuse its open `ask`, write an `agent-end` entry with state `stopped`, and send no message.
9. **`agent_status`:** the list form, and the detail form with the last ~10 messages compacted to one line each.
10. **Tool descriptions:** spawn rules, the brief checklist, the transcript folder, and the same-files warning. Keep them short.

**Tests** (offline, with a fake `startChild`):

- a single result and its delivery options;
- a group delivered once, with mixed states;
- silence for an all-stopped group and for a stopped child;
- each `agent_send` row;
- `ask` delivery and answer;
- the queue at 21 tasks;
- validation rejecting the whole call;
- unknown IDs.

## Task 5: nesting, run caps, and timeouts

**Commit:** `feat(agents): add nested agents, run caps and timeouts`

1. **Nesting:**
   - `spawn: true` and `maxRuns` are accepted only from the main node;
   - a child with `spawn` gets `agentTools(childNode)`, scoped to its own children;
   - its own children never get the `agent_*` tools.
2. **Done rule:** on the idle hook, a child with active children becomes `waiting` and its text is not sent. Otherwise it becomes done, failed, or timed out by stop reason, and its result goes to its parent.
3. **Waking:** delivery to a waiting or asking agent never goes through the queue. Asking and waiting agents don't count toward 20.
4. **Stopping cascades:** stop descendants first, then the agent.
5. **`maxRuns`:** count spawns plus resumes for each node. At the cap, return "finish and report". The default is 30.
6. **Status:** `agent_status` lists a node's children's children, indented.
7. **Timeout:**
   - read the default from settings, with the per-task value and `0` overriding it;
   - count only `running` time;
   - at expiry, steer "time's up" and arm a 2-minute grace period;
   - after the grace period, abort and end as `timed out` with the last text;
   - a resume starts a fresh window.

**Tests** (offline; timers via `node:test` `mock.timers`):

- grandchildren get no tools;
- waiting versus done;
- a result goes to the orchestrator and not to main;
- a cascading stop;
- the `maxRuns` refusal;
- a wake succeeding with 20 agents already running;
- the timeout steer, grace period, and abort;
- the clock pausing while asking or waiting.

## Task 6: quitting, switching, and recovery

**Commit:** `feat(agents): recover interrupted agents on reopen`

1. **On `session_shutdown` (any reason):** for every active child, write `agent-end` with state `interrupted`, abort it, refuse its open `ask` without delivering anything, and dispose it.
2. **On `session_start` with reason `startup`, `resume`, or `reload`:**
   - read the folder;
   - find queued children with `spawnedIds` on the main session and on each spawning child's transcript;
   - find undelivered results with `deliveredIds`.
3. **Undelivered results:** send them with `deliverAs: "nextTurn"` and no wake.
4. **Interrupted children:** ask once with `ctx.ui.select` ("Resume all" / "Leave stopped").
   - **Resume all:** prompt running children with "You were interrupted; continue your task", queue queued ones again, and send open questions to their parents again.
   - **Leave stopped:** add a note to each affected parent at its next turn.
   - **Without an interface:** treat it as "Leave stopped".
5. **Forks:** `session_start` with reason `fork` needs nothing; the forked-parent lookup from Task 4 covers it.

**Tests:**

- every row of the design's reconcile table, built from fixture folders;
- both choices, and the path with no interface;
- undelivered results sent once, without a wake;
- shutdown leaving no live sessions and writing `interrupted`, not `stopped`.

## Task 7: interface, `extensions/agents/ui.ts`

**Commit:** `feat(agents): add status lines, /agents picker and viewer`

1. **Status lines:** a widget built from the records. Use the tree layout, at most 6 lines then "+N more", a 1-second refresh while anything is active, and a 4-second linger after an agent finishes. Use `truncateToWidth`, as in `btw`.
2. **`/agents`:** a picker over every record, current and from disk, as a tree. Selecting an agent opens the viewer.
3. **Viewer:** an overlay through `ctx.ui.custom({ overlay: true })`.
   - **Header and body:** as the design describes, with tool calls on one line, results folded, and markdown text.
   - **Live updates:** follow a running agent; scrolling up pauses following, and `G` or `End` resumes it.
   - **Keys:** `x` stops, `r` resumes, `Esc` closes.
   - **Finished agents** render from their transcript file.
4. **Renderers:** message renderers for `agent-result` and `agent-ask`, where the result is collapsed by default and Ctrl+O shows it in full. Each tool gets a one-line `renderCall` and `renderResult`.

**Tests:** formatting helpers only: line widths at narrow sizes, tree indentation, "+N more", compact result lines, and one-line tool rendering. Check the widget, picker, and viewer by hand in the TUI.

## Task 8: switch over

**Commit:** `feat(agents): load agents extension` (the move), then `docs: document agents extension`

1. `git mv extensions/agents/index.ts extensions/agents.ts` and fix the imports.
2. Add a README section covering usage, tools, the `timeoutMinutes` setting, the transcript folder, and the security note: children run with your permissions, and `files` doesn't cover `bash`.
3. **Outside the repo:** remove `pi-subagents` from `~/.pi/agent/settings.json`, delete `~/.pi/agent/extensions/subagent/config.json`, and restart Pi.
4. **End-to-end check** with a real model:
   - a single spawn;
   - a group of 3;
   - an `ask` answered by the parent;
   - stop and resume;
   - an orchestrator running two workers with `files`;
   - quitting mid-run, then **Resume all**;
   - a timeout with a short `timeout`.
5. Ask the user whether to delete `~/.agents/gold-auditor.md` or turn it into a skill.

## Task 9: share session setup with `btw`

**Commit:** `refactor: share in-process session setup between btw and agents`

Move the duplicated parts of `btw/worker.ts` and `agents/child.ts` into one helper: model runtime and auth, settings overrides, extension paths, and MCP servers. Keep `btw`'s approval and file-guard behaviour unchanged. All `btw` tests, including the SDK-gated ones, must still pass.

## Not in this plan

The `orchestrate` skill is written after Task 8, once the extension has been used. Everything under "Out of scope for v1" in the design stays out.
