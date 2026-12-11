# Pi Plugins

Small, reusable extensions for the [pi coding agent](https://pi.dev).

## Install

```bash
pi install git:github.com/caidanw/pi-plugins
```

Restart pi after installation. Update later with:

```bash
pi update --extensions
```

## Extensions

### Automatic session titles

Names a new session once its first request settles. It tries OAuth-authenticated GPT-6 Luna, GPT-5.6 Luna, then Claude Haiku 4.5, warning if it uses a fallback. It never uses API-key billing or overwrites an existing name.

Use `/rename-session` to regenerate the title from the current conversation.

### `/undo`

Moves the active session to immediately before the latest user turn and restores that prompt for editing. Session history remains available in `/tree`. Files changed during the turn are not reverted.

### `/btw`

Run a one-off question or task in the background, using a snapshot of the current conversation:

```text
/btw explain why we chose this approach
/btw update the project tracker with our decision
/btw update the environment file to enable debug logging
/btw cancel
```

One side task runs at a time. A small preview shows its current activity without taking over the editor and disappears when the task ends. Its answer and action summary enter the main conversation at the next natural model turn, without waking or interrupting the main agent.

The side agent loads the configured Pi plugins and MCP integrations, including file-based plugins identified from the main session's tools and commands. Extensions registering `/btw` are excluded to prevent recursive side jobs. Other plugins' normal hooks run, and their tools retain their existing exposure settings. Shell commands and external tools not marked read-only require confirmation, including nested calls from codemode. Every approval prompt offers **Allow once**, **Allow this tool for this run**, **Allow all tools for this run**, or **Deny**. Both bulk approvals expire with the current `/btw` task; nothing carries over to the next run. Approving all tools includes file changes, Git commands, Git metadata edits, and external actions. Parallel calls share one approval dialog. File edits reject detected main-agent conflicts and stale contents. Cancellation does not undo completed actions.

This is a trusted side agent, not a sandbox: approved shell commands and MCP tools can modify files or Git state. Loaded permission plugins still apply alongside `/btw`'s confirmation gate. Programmatically injected, inline-only extensions without a loadable file cannot be inherited.

### Background agents

Lets the model run child agents in the background while you keep working. Ask for it in plain language, for example "have two agents review the auth and billing modules in parallel". Each child runs inside Pi with its own conversation and reports its final message back to the agent that started it.

The model gets four tools:

- `agent_spawn` starts one or more agents and returns at once. Several tasks in one call form a group that reports once, when all have finished. Each task can set its model, thinking level, tools, working directory, timeout, and `context: "fork"` to start from a copy of the conversation instead of only its brief.
- `agent_send` messages an agent: it redirects a running agent, answers an agent's question, or resumes a finished, stopped, or interrupted one.
- `agent_stop` stops agents and anything they started. Stopped agents send no result and can be resumed.
- `agent_status` lists agents, or shows one agent's activity, recent messages, and transcript path.

A child can ask its parent a question with `ask` and waits for the answer. Results and questions wake an idle parent; a busy parent sees them after its current tool call.

The main session can let an agent start its own agents with `spawn: true`, for example an orchestrator that briefs workers and reviewers. Its agents report to it, not to you, and it reports only once all of them have finished. Its agents cannot spawn further. `maxRuns` (default 30) caps how many launches and resumes it can make.

#### Orchestrating a job

`/orchestrate <goal>` hands a multi-part job to an orchestrator agent, so you can walk away while it runs:

```text
/orchestrate build a tiny Node calculator (add.js, mul.js) in /tmp/calc, done when node test.js passes
```

The main agent asks you first only if the goal is unclear, writes a brief, and starts the orchestrator with `agent_orchestrate`. You can also skip the command: work out the goal with the main agent in chat, then ask it to orchestrate the job, and it calls the same tool.

The orchestrator follows a playbook that ships with the extension: it writes a contract that gives every file one owner, launches builders as one group, checks their work, launches read-only reviewers, sends fixes back for up to two rounds, and reports in a fixed format. It picks each agent's model and thinking level from the models you're logged in to. It runs on the main agent's model with no run or time limit unless the main agent sets them.

The orchestrator's final report is the only thing that wakes the main session, apart from a question it can't answer itself. The main agent then runs the report's check and summarizes the result. Builders are limited to their own files with `files`, but `files` doesn't restrict `bash`, so a builder could still change other files through the shell.

At most 20 agents run at once; the rest queue. Each agent has 30 minutes of working time by default, not counting time spent queued, waiting for an answer, or waiting on its own agents. When time runs out it is told to wrap up, and stopped 2 minutes later. Change the default in `~/.pi/agent/settings.json`; `0` means no limit:

```json
{ "agents": { "timeoutMinutes": 30 } }
```

`files` limits which files or folders an agent may change with `edit` and `write`. It does not restrict `bash`.

A status line above the editor shows active agents. `/agents`, or ↓ on an empty prompt, lists every agent in the session; select one to watch its conversation live, stop it with `x`, or resume it with `r`.

Each agent's conversation is a normal Pi session file in `~/.pi/agent/subagents/<session-id>/`, kept apart from your sessions. Quitting, switching sessions, or a crash interrupts running agents; when you open the session again, Pi asks whether to resume them. After `/reload` they resume without asking, from their last saved message. Results that never arrived are added to the conversation.

Children load your extensions, skills, and MCP servers, and run with your permissions. Permission prompts from your extensions still appear. Children never get computer use: the `pi-computer-use` extension and its loader stay out of them, and `agent_spawn` rejects its tools.

### Computer use on demand

If [`pi-computer-use`](https://www.npmjs.com/package/@injaneity/pi-computer-use) is installed, its desktop and browser tools start switched off, which keeps about 2.8k tokens out of every request. The model loads them with `computer_use_enable` when a task needs to see or control the screen.

### Plan execution

Turn a Markdown implementation plan into an approved task DAG, then run each task with a fresh worker:

```text
/execute-plan docs/plans/feature.md
```

The planner submits tasks through a validated structured-output tool. Review every generated task and verification command before choosing **Approve and run**. In the TUI, a focused dashboard shows planning, tool activity, task progress, verification output, repairs, and the final audit. Press `Esc` twice within two seconds to pause or stop and exit.

Execution is sequential. For new graphs, the controller requires a clean implementation tree, verifies each task, and creates a `plan(<task-id>): <title>` commit before advancing. It allows one repair attempt, preserves resumable state in a sibling `.tasks.json` file, and writes an advisory final audit to `.audit.md`. Use `/plan-resume` to find unfinished plans in the current repository; `/plan-status` and `/plan-stop` remain available from non-TUI clients. Do not edit the checkout from another process while workers are active.

## Security

Pi extensions run with your full system permissions. Review extension source before installing. Plan execution runs approved, model-generated verification commands through your shell with your permissions. Workers are not OS-sandboxed, so do not execute untrusted plans.

Background agents act on their own with your permissions, including shell commands. Parallel agents can overwrite each other's files unless each one is limited with `files`, and `files` does not cover `bash`.

## License

MIT
