# Background agents

## Goal

Replace the `pi-subagents` package with a small extension of our own. The parent agent launches child agents in the background, keeps working or chatting, and is woken when they finish or need an answer. The user can see every agent and read its run. One level of nesting lets a child act as an orchestrator for its own workers.

Children run inside the Pi process with `createAgentSession`, like `/btw`. That makes two-way messages between parent and child simple. A separate `pi -p` process per child would need a messaging layer before a child could wait for its parent's answer.

## Agents are defined per task, not by role files

There are no agent definition files and no named roles. The parent chooses everything for each task: the instructions, model, thinking level, tools, and context. Reusable instructions belong in skills. Children load the user's skills, so a task can say "follow the X skill".

The research behind this choice:

- Anthropic's multi-agent research system uses no roles. The lead agent writes each subagent "an objective, an output format, guidance on the tools and sources to use, and clear task boundaries". The `agent_spawn` description includes this checklist.
- The strongest argument for role files is a fixed tool limit that a spawning model cannot widen. Here a child never gets a tool that the main session lacks, so that argument does not apply.
- The other argument is reusing a long, tuned prompt. Skills already cover that.

## Parent tools

Every agent that can spawn gets these four tools. Each tool only addresses that agent's own children.

### `agent_spawn`

```ts
agent_spawn({ tasks: [{
  task: string,                  // first user message: objective, output format, tools/sources, boundaries
  context?: "fresh" | "fork",    // default "fresh"
  model?: string,                // default: the spawning agent's model
  thinking?: string,             // default: the spawning agent's thinking level
  tools?: string[],              // allowlist of tools the main session loaded; default: all
  cwd?: string,                  // default: the spawning agent's cwd
  timeout?: number,              // minutes; 0 = none; default from settings (30)
  files?: string[],              // write allowlist, see "File ownership"
  spawn?: boolean,               // only the main session may set this
  maxRuns?: number,              // only with spawn; default 30
}] })
// → [{ id, state: "running" | "queued" }], plus groupId when there are several tasks
```

The call returns at once. Several tasks in one call form a group. The whole call is rejected before anything starts if any task names an unknown model or tool, or sets `spawn` or `maxRuns` from a child.

A `fresh` child gets Pi's normal system prompt, a short child preamble, and the task. A `fork` child gets a copy of the spawning agent's current branch, its system prompt (so the provider's prompt cache is reused), the preamble, and the task. Only the current branch is copied, not abandoned `/tree` branches.

The child preamble says:

- You are a subagent, and your final message is returned to your parent.
- End with a summary, and put large output in files.
- Use `ask` only when you are blocked.

A child that can spawn is also told that its agents' results come back to it, and that its final message is sent only once its agents are finished.

The tool description lists the transcript folder. It also says not to give two agents the same files to write.

### `agent_send({ id, message })`

What it does depends on the child's state.

| State | Effect | Returns |
|---|---|---|
| running | `session.steer(message)` | "redirected" |
| asking | The message becomes the answer to the open `ask` | "answered" |
| waiting | Wakes the child with the message | "sent" |
| queued | Appended to its task | "added to task" |
| stopped, done, failed, timed out, interrupted | Reopens the transcript and prompts with the message. The child queues if 20 are already running. | "resumed" or "queued" |
| Found only in a session this one was forked from | Copied into this session's folder, then resumed | "resumed" |

### `agent_stop({ ids? })`

This stops the given children, or all of them when `ids` is omitted. It also stops each stopped child's descendants. An open `ask` is refused with "stopped by parent". The child's state becomes **stopped**, and no completion message is sent.

### `agent_status({ id? })`

Without an ID, it returns one line per child: ID, state, elapsed time, tokens, the first line of the task, and any open question. A child that can spawn lists its own children indented beneath it.

With an ID, it adds the current activity, the last ~10 messages compacted to one line each, the final result if there is one, and the transcript path.

## Child tool: `ask({ question })`

`ask` sends a question to the direct parent and waits for the reply that the parent sends with `agent_send`.

- **One at a time.** The description says "at most one per turn; combine your questions". A second call while one is open fails with that same text.
- **Size.** A question longer than 4 KB is rejected with "shorten your question".
- **Timeout.** The child's timeout clock pauses while it waits.

There is no progress-report tool. Progress is pulled with `agent_status` or watched in `/agents`. A plan-changing discovery that needs a decision is an `ask`; anything else goes in the final result.

## States and the "done" rule

```
queued ──► running ◄──► asking
              │  ▲
              │  └── woken by its children ── waiting
              ├──► waiting        (turn ended, but its own children are still active)
              ├──► done / failed / timed out    (result goes to the parent)
              ├──► stopped        (agent_stop; no message)
              └──► interrupted    (crash, quit, or session switch)

stopped / done / failed / timed out / interrupted ──agent_send──► running
```

The active states are queued, running, asking, and waiting.

A child is **done** only when its turn has ended **and** none of its own children are still active. Until then it is **waiting**. Its children's results and questions wake it the same way they wake the main session. So an orchestrator that ends its turn after launching workers sends nothing upward until it finishes with no workers left. No agent needs a wait tool.

## Delivery

Results and questions go to the **direct parent** only, which is either the main session or a child that can spawn. They are custom messages delivered as a steer: they arrive after the parent's current tool call, or start a turn if the parent is idle.

- **Questions:** `<id> asks: …`, with a reminder to reply with `agent_send`.
- **Results:** status, the full final text, and the transcript path. Results have no size limit.
- **Groups:** one message once every member is out of the active states. A member that was stopped is listed as stopped. If every member was stopped, no message is sent.
- **Resumed children:** a child resumed after its group already reported sends its own result message.

## Limits

- **Concurrency.** At most 20 agents across the whole tree are **running** at once; others wait in the queue. Asking and waiting agents do not count. Waking an asking or waiting agent never waits for a slot, because a woken orchestrator stuck behind its own asking workers would deadlock.
- **Runs.** `maxRuns` (default 30) caps the spawns plus resumes made by one agent that can spawn. At the cap, `agent_spawn` and `agent_send` return an error telling the agent to finish and report. This also bounds fix loops.
- **Depth.** The main session's direct children can be given `spawn`. Their children never get the `agent_*` tools. This enforces a depth of 2 without a setting.
- **Timeout.** The default comes from `~/.pi/agent/settings.json`:

  ```json
  { "agents": { "timeoutMinutes": 30 } }
  ```

  A task can override it, and `0` means no timeout. Only running time counts; time spent queued, asking, or waiting does not. When time runs out, the child is steered with "time's up: stop and give your final summary now" and gets 2 more minutes. After that it is aborted. That handles both looping children and hung tools. The child ends as **timed out** with its last text, counts toward its group, and gets a fresh time window if it is resumed.

## Tools and file ownership

A child's tools come from the set the main session loaded. A `tools` list narrows that set. So an orchestrator can lack `edit` and `write` while its workers have them, but no agent can get a tool the main session lacks.

Every child gets `ask`. Only children with `spawn` get the `agent_*` tools. Children load the parent's extensions the way `/btw` does, except this extension. Its child tools are registered directly instead.

`files` turns file ownership from a request into a rule. Each entry is a path relative to the child's `cwd`, and a directory entry covers everything under it. An `edit` or `write` outside the list is blocked with an error naming the owned paths. Nested calls made through codemode are covered as well, as in `/btw`. `bash` is not covered, so a worker can still change files with `sed -i`.

## Storage

Each child is one normal Pi session file:

```
~/.pi/agent/subagents/<main-session-id>/<agent-id>.jsonl
```

All children of a main session share one flat folder, nested ones included. The files live apart from `~/.pi/agent/sessions/`, so they never show up in `/resume`. Agent IDs are short random strings.

Each file contains:

- **A start entry:** agent ID, parent agent ID (or none), group ID, and the task options.
- **An end entry each time the child stops:** its state and the reason.
- **Messages:** usage and cost are already recorded on each assistant message.

No other files are kept: no event logs, output logs, or result JSON.

Pi writes a session file only once it contains a user message. Since the task is sent as soon as a child starts, the file exists from the start. Queued tasks are recovered from the spawning session's own `agent_spawn` tool results.

### Forked parents

After `/fork` or `/clone`, the new session has a new ID, and its earlier children are still in the old folder. An unknown ID is therefore looked up through the sessions this one was forked from, following the `parentSession` header in each file. `agent_status` reads the old file in place. The first `agent_send` copies the child into the current folder and resumes the copy, so the two branches never write to the same child. `/tree` navigation stays within one session, so it needs none of this.

## Crashes, quitting, and switching sessions

The parent's session can only receive messages while it is open. So on quit, on a switch to another session, and on reload, every active child is halted and becomes **interrupted**. A crash leaves the same state on disk. `/tree` navigation is not a switch, and children keep running through it.

When a session opens (at startup, through `/resume`, or by switching back), the extension compares the spawning sessions with the child files:

| Found | Meaning |
|---|---|
| Last child entry is an unanswered `ask` call | asking |
| Child file has no end entry, or ends interrupted | interrupted |
| ID in a spawn result with no child file | was queued |
| Finished child whose result message is missing from its parent's session | result not delivered |

Undelivered results are added without waking the parent; they appear at its next turn. If anything was interrupted, the user is asked once:

```
3 agents were interrupted: 2 running, 1 waiting on a question.
  Resume all    Leave stopped
```

- **Resume all:** running children continue from their last saved message, with a prompt saying they were interrupted. Queued ones are queued again, and questions are sent to their parent again. A tool call that never finished shows up in the child's transcript as failed, because Pi fills in "No result provided". The command may have partly run.
- **Leave stopped:** the children stay interrupted. They count as stopped for their group, and each parent gets a short note at its next turn so it doesn't wait for them. The user can resume them later with `r` in `/agents`, or the parent can use `agent_send`.

Without an interface (`pi -p` or RPC), the children stay stopped and each parent gets the note. Only `agent_stop` marks a child **stopped** on purpose.

## Interface

Everything is drawn with Pi's interface building blocks, with no new dependencies.

**Status lines.** These appear above the input while any child is active and refresh once a second. There is one line per agent, with nested agents indented under their parent. The list shows at most 6 lines, then "+N more". A finished agent lingers for about 4 seconds.

```
⠹ a1b2c3  Build calculator · waiting on 4 · 3m12s · 41k
  ⠹ d4e5f6  engine.js · $ npm test · 45s · 11k
  ? 0a9b8c  index.html · "Which DOM id for the display?" · 1m03s
  ◦ 1 queued
```

**`/agents`.** A picker lists every agent in this session as a tree, including finished, stopped, and interrupted ones. Selecting one opens the viewer.

**Viewer.** An overlay shows one agent's run:

- **Header:** state, model, elapsed time, tokens, transcript path.
- **Body:** the task, then markdown messages and one-line tool calls with results folded to their first line, plus questions and the answers they got.
- **Live updates:** it follows a running agent. Scrolling up pauses following; `G` or `End` resumes it. Finished agents are read from their file, so they open after a restart too.
- **Keys:** arrows and PgUp/PgDn scroll, `x` stops the agent, `r` resumes a stopped, interrupted, or timed-out agent, and `Esc` closes.

**Messages.** Results render compactly, for example `✓ a1b2c3 · 2m14s · 31k — first line` or `3 agents finished (2 ✓, 1 ✗)`. Ctrl+O shows the full text; the model always receives the full text. A question shows in full. Tool calls render on one line, for example `spawn 3`, `send → d4e5f6 (answered)`, `stop all (2)`.

In print and RPC modes all tools work, with no status lines or viewer.

## Errors and edge cases

| Situation | Behaviour |
|---|---|
| Unknown model or tool, or `spawn`/`maxRuns` set by a child | The whole `agent_spawn` call is rejected before anything starts |
| A child can't start (auth, model) or hits a provider error | It ends **failed** and is delivered like a result, with the error. `agent_send` retries it. |
| Unknown ID | An error listing this agent's children |
| `agent_stop` on an agent that already finished | Does nothing, and says so |
| The transcript can't be written | The child fails at start rather than running without a record |
| `maxRuns` reached | The spawn or resume is refused, with "finish and report" |
| Two agents writing the same file | Prevented only by `files` and the tool description; `bash` is not covered |

## Files

```
extensions/agents.ts           entry: tools, /agents, session hooks, registry of agents
extensions/agents/child.ts     creates, opens, or forks a child session; ask, files guard, timeout
extensions/agents/store.ts     folder layout, fork-history lookup, reconciling from files
extensions/agents/ui.ts        status lines, /agents picker, viewer, message and tool renderers
test/agents.test.mjs
```

`child.ts` reuses the model, auth, and extension-loading setup from `btw/worker.ts`, without its approval prompts. Once both exist, the shared code moves into a helper. `btw` is not changed up front.

## Testing

The code that runs a child can be swapped out, as `/btw`'s worker can, so tests use a fake child and make no model calls.

- **Lifecycle:** a single spawn delivers a result; a group sends one message after its last member; an all-stopped group and a stopped child send nothing.
- **`agent_send`:** the right effect for each state, including resuming from a forked parent's folder.
- **`ask`:** question and answer round trip, a second open `ask` rejected, the 4 KB limit, and stop refusing an open question.
- **Nesting:**
  - depth enforced (grandchildren get no `agent_*`);
  - a child is waiting, not done, while its children are active;
  - delivery reaches the direct parent only;
  - stopping cascades;
  - `maxRuns` is enforced.
- **Limits:** the 20-running queue; wakes bypass the queue; timeout steer, grace period, and timed-out result, with a fake clock that pauses while asking or waiting.
- **`files`:** edits inside the list are allowed, outside are blocked, and calls through codemode are covered.
- **Reopening:**
  - each row of the reconcile table;
  - **Resume all** and **Leave stopped**;
  - undelivered results;
  - the no-interface path.
- **Real model:** one smoke test, skipped unless enabled, like the existing `btw` OAuth tests.
- **Interface:** only formatting helpers are unit-tested. The status lines and viewer are checked by hand in the TUI.

## Rollout

1. Build in separate commits: storage, then the child runner, then the tools and delivery, then nesting and limits, then the interface.
2. Remove `pi-subagents` from `~/.pi/agent/settings.json` and delete `~/.pi/agent/extensions/subagent/config.json`. Both packages would otherwise give children a `subagent` tool, and their `/agents` commands may clash.
3. Decide what to do with `~/.agents/gold-auditor.md`: delete it, or turn it into a skill. `pi-subagents`' wrappers for other CLIs (Claude Code, Codex, Cursor) have no equivalent here.

## Follow-up: `orchestrate` skill

The orchestrator workflow is a skill built on this extension, not a feature of it. The main session reads the skill to write one brief and spawns the orchestrator with `spawn: true`. The brief tells the orchestrator to follow the same skill. The skill holds:

- **The brief:** goal, constraints, definition of done, decisions already made, and optionally "ask me to approve the contract first".
- **The contract:**
  - pieces, each with one owner and its exact files (passed as `files`);
  - interfaces between pieces;
  - acceptance criteria;
  - a verification command for each piece, or "none: <reason>".
- **Workers:** fresh context and a cheap model. They don't commit.
- **Reviewers:** fresh context, read-only tools, and a cheap model. The orchestrator decides which pieces need one.
- **Fix rounds:** a cap of 2, with `maxRuns` as the hard backstop.
- **The final report:** status, what was built, pieces with their files and verification results, review findings, open risks, and how to check it.
- **Commits:** the main session commits after checking the report.

## Out of scope for v1

- Progress reports
- Agent role files
- Chains
- Worktree management (an orchestrator can create worktrees with `git worktree add` and pass `cwd`)
- Separate `pi` processes and other CLIs
- Approval prompts
- Enforcing "no commit" or `bash` file ownership
- Typing to an agent from the viewer, a keyboard shortcut for `/agents`, and an arrow-key fleet list
