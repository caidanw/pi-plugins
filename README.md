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

This is a trusted side agent, not a sandbox: approved shell commands and MCP tools can modify files or Git state. Loaded permission plugins still apply alongside `/btw`'s confirmation gate. Programmatically injected, inline-only extensions without a loadable file cannot be inherited. Known secrets are redacted from results; do not ask it to display credentials.

### Plan execution

Turn a Markdown implementation plan into an approved task DAG, then run each task with a fresh worker:

```text
/execute-plan docs/plans/feature.md
```

The planner submits tasks through a validated structured-output tool. Review every generated task and verification command before choosing **Approve and run**. In the TUI, a focused dashboard shows planning, tool activity, task progress, verification output, repairs, and the final audit. Press `Esc` twice within two seconds to pause or stop and exit.

Execution is sequential. For new graphs, the controller requires a clean implementation tree, verifies each task, and creates a `plan(<task-id>): <title>` commit before advancing. It allows one repair attempt, preserves resumable state in a sibling `.tasks.json` file, and writes an advisory final audit to `.audit.md`. Use `/plan-resume` to find unfinished plans in the current repository; `/plan-status` and `/plan-stop` remain available from non-TUI clients. Do not edit the checkout from another process while workers are active.

## Security

Pi extensions run with your full system permissions. Review extension source before installing. Plan execution runs approved, model-generated verification commands through your shell with your permissions. Workers are not OS-sandboxed, so do not execute untrusted plans.

## License

MIT
