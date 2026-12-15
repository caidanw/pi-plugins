import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { Box, Key, matchesKey, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Agent, Node } from "../agents.ts";
import { ASK, NOTE, RESULT, type ResultDetails } from "./store.ts";
import { ORCHESTRATE_MESSAGE, ORCHESTRATE_TOOL, orchestrateMessage } from "./orchestrate.ts";
import { openViewer } from "./viewer.ts";

/** Text formatting shared by tool results, status lines, and the viewer. */

export function formatTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** One line of text, at most `max` characters. */
const HOME = new RegExp(`${homedir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.-])`, "g");

/** Paths in the home folder as `~/…`, for display. */
export function tildify(text: string): string {
	return text.replace(HOME, "~");
}

export function oneLine(text: string, max = 80): string {
	const line = tildify(text).replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function firstLine(text: string, max = 80): string {
	return oneLine(text.split("\n").find((line) => line.trim()) ?? "", max);
}

/** A tool call as one short line, like Pi's own tool rendering. */
export function toolLine(name: string, args: unknown, max = 60): string {
	const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
	const value = (key: string) => (typeof input[key] === "string" ? input[key] as string : "");
	switch (name) {
		case "bash": return oneLine(`$ ${value("command")}`, max);
		case "read": case "edit": case "write": case "ls": return oneLine(`${name} ${value("path") || value("file_path")}`, max);
		case "grep": case "ffgrep": return oneLine(`${name} /${value("pattern")}/`, max);
		case "find": case "fffind": return oneLine(`${name} ${value("pattern")}`, max);
		case "ask": return oneLine(`ask "${value("question")}"`, max);
		default: return oneLine(`${name} ${JSON.stringify(input)}`, max);
	}
}

// --- shared styling ----------------------------------------------------------------------------

export type Theme = { fg(color: string, text: string): string; bg(color: string, text: string): string };
const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const ICONS: Record<string, string> = { queued: "◦", asking: "?", waiting: "◷", done: "✓", failed: "✗", timeout: "⏱", stopped: "■", interrupted: "‖" };
export const COLORS: Record<string, string> = { running: "accent", asking: "warning", waiting: "muted", queued: "dim", done: "success", failed: "error", timeout: "warning", stopped: "muted", interrupted: "warning" };
const ACTIVE = new Set(["queued", "running", "asking", "waiting"]);
export const LINGER_MS = 4000;
export const MAX_WIDGET_ROWS = 6;

export function icon(state: string, at = Date.now()): string {
	return state === "running" ? SPINNER[Math.floor(at / 1000) % SPINNER.length] : ICONS[state] ?? "·";
}

function detail(agent: Agent): string {
	if (agent.state === "running") return agent.activity || "starting";
	if (agent.state === "asking") return `"${oneLine(agent.question?.text ?? agent.openAsk ?? "", 40)}"`;
	if (agent.state === "waiting") return `waiting on ${agent.node?.children.filter((child) => ACTIVE.has(child.state)).length ?? 0}`;
	return agent.state;
}

/** Most important first: state, id, time, what it's doing now. The task goes last and fills the rest of the line. */
function agentRow(agent: Agent, depth: number, at: number, theme: Theme): string {
	const parts = [formatDuration((agent.ended ?? at) - agent.created), oneLine(detail(agent), 40), firstLine(agent.spec.task, Infinity)];
	return `${"  ".repeat(depth)}${theme.fg(COLORS[agent.state] ?? "dim", icon(agent.state, at))} ${theme.fg("accent", agent.id)}  ${parts.join(theme.fg("dim", " · "))}`;
}

/**
 * Rows for the status widget: active agents as a tree, recently finished ones briefly, queued ones as a count.
 * Each agent's row carries the agent, so a click can open it; the queued and "+N more" rows have none.
 */
export function widgetRows(root: Node, at: number, theme: Theme, width: number): { line: string; agent?: Agent }[] {
	const rows: { line: string; agent?: Agent }[] = [];
	let queued = 0;
	// Newest first, like /agents.
	const visit = (node: Node, depth: number) => {
		for (const agent of [...node.children].reverse()) {
			if (agent.state === "queued") queued++;
			else if (ACTIVE.has(agent.state) || (agent.ended !== undefined && at - agent.ended < LINGER_MS)) rows.push({ line: agentRow(agent, depth, at, theme), agent });
			if (agent.node) visit(agent.node, depth + 1);
		}
	};
	visit(root, 0);
	if (queued) rows.push({ line: theme.fg("dim", `${ICONS.queued} ${queued} queued`) });
	const shown = rows.length > MAX_WIDGET_ROWS ? [...rows.slice(0, MAX_WIDGET_ROWS - 1), { line: theme.fg("dim", `+${rows.length - MAX_WIDGET_ROWS + 1} more`) }] : rows;
	return shown.map((row) => ({ ...row, line: truncateToWidth(row.line, width, "…") }));
}

export function widgetLines(root: Node, at: number, theme: Theme, width: number): string[] {
	return widgetRows(root, at, theme, width).map((row) => row.line);
}

const italic = (theme: Theme, text: string) => (theme as Theme & { italic?(text: string): string }).italic?.(text) ?? text;

/** Renders Markdown the way Pi's chat does; `thinking` uses Pi's thinking style. */
export type MarkdownRenderer = (text: string, width: number, thinking?: boolean) => string[];
/** Which thinking runs are collapsed, keyed by `<message index>:<run index>`. */
export type ThinkingState = { hidden(key: string): boolean; label: string };
/** A collapsible thinking run and the body lines it covers, end exclusive. */
export type ThinkingZone = { key: string; start: number; end: number };

/** The conversation as viewer lines: Markdown text, thinking like Pi's chat, tool calls on one line with results folded. */
export function transcript(task: string, messages: readonly any[], width: number, theme: Theme, markdown?: MarkdownRenderer, thinking?: ThinkingState): { lines: string[]; zones: ThinkingZone[] } {
	const inner = Math.max(10, width);
	const prose = (text: string, asThinking = false) => markdown ? markdown(text, inner, asThinking)
		: wrapTextWithAnsi(asThinking ? theme.fg("thinkingText", text) : text, inner);
	const textOf = (content: unknown) => typeof content === "string" ? content : Array.isArray(content) ? content.map((block: any) => block?.type === "text" ? block.text : "").filter(Boolean).join("\n") : "";
	const lines = [theme.fg("muted", "Task"), ...prose(task), ""];
	const zones: ThinkingZone[] = [];
	let skippedTask = false;
	for (const [index, message] of messages.entries()) {
		if (message.role === "user") {
			const text = textOf(message.content);
			// The first user message is the task, already shown above.
			if (!skippedTask && text === task) { skippedTask = true; continue; }
			lines.push(theme.fg("accent", "› You"), ...prose(text), "");
		} else if (message.role === "assistant") {
			const blocks: any[] = message.content ?? [];
			let run = 0;
			for (let i = 0; i < blocks.length; i++) {
				const block = blocks[i];
				if (block.type === "thinking") {
					// Like Pi, consecutive thinking blocks form one run that collapses together.
					const parts: string[] = [];
					for (; i < blocks.length && blocks[i].type === "thinking"; i++) if (blocks[i].thinking?.trim()) parts.push(blocks[i].thinking);
					i--;
					if (!parts.length) continue;
					const key = `${index}:${run++}`;
					const start = lines.length;
					if (thinking?.hidden(key)) lines.push(italic(theme, theme.fg("thinkingText", thinking.label)));
					else lines.push(...prose(parts.join("\n\n"), true));
					zones.push({ key, start, end: lines.length });
					lines.push("");
				} else if (block.type === "text" && block.text.trim()) lines.push(...prose(block.text), "");
				else if (block.type === "toolCall") lines.push(`  ${theme.fg("accent", toolLine(block.name, block.arguments, Math.max(10, width - 2)))}`);
			}
			if (message.stopReason === "error" && message.errorMessage) lines.push(theme.fg("error", oneLine(`Error: ${message.errorMessage}`, width)));
		} else if (message.role === "toolResult") {
			const text = firstLine(textOf(message.content), Math.max(10, width - 6)) || "(no output)";
			lines.push(`    ${theme.fg(message.isError ? "error" : "dim", `→ ${text}`)}`);
		} else if (message.role === "custom") {
			lines.push(theme.fg("muted", `◆ ${firstLine(textOf(message.content), width - 2)}`), "");
		}
	}
	return { lines, zones };
}

export function transcriptLines(task: string, messages: readonly any[], width: number, theme: Theme, markdown?: MarkdownRenderer, thinking?: ThinkingState): string[] {
	return transcript(task, messages, width, theme, markdown, thinking).lines;
}

// --- tool and message rendering ----------------------------------------------------------------

export function callLine(name: string, args: any): string {
	switch (name) {
		case "agent_spawn": {
			const tasks: { task?: string }[] = Array.isArray(args?.tasks) ? args.tasks : [];
			const more = tasks.length > 1 ? ` +${tasks.length - 1} more` : "";
			return `spawn ${tasks.length} · ${firstLine(tasks[0]?.task ?? "", 50)}${more}`;
		}
		case "agent_send": return `send → ${args?.id ?? "?"}: ${firstLine(args?.message ?? "", 50)}`;
		case "agent_stop": return `stop ${Array.isArray(args?.ids) ? args.ids.join(", ") : "all"}`;
		case ORCHESTRATE_TOOL: return `orchestrate · ${firstLine(args?.brief ?? "", 60)}`;
		default: return `status${args?.id ? ` ${args.id}` : ""}`;
	}
}

export function renderers(name: string) {
	return {
		renderCall: (args: unknown, theme: Theme) => new Text(theme.fg("accent", callLine(name, args)), 0, 0),
		renderResult: (result: { content?: { type: string; text?: string }[] }, options: { expanded?: boolean }, theme: Theme) => {
			const text = result.content?.map((block) => block.text ?? "").join("\n") ?? "";
			return new Text(theme.fg("dim", options.expanded ? tildify(text) : firstLine(text, 100)), 0, 0);
		},
	};
}

export function resultSummary(details: ResultDetails | undefined, theme: Theme): string[] {
	const agents = details?.agents ?? [];
	const rows = agents.map((agent) => `${theme.fg(COLORS[agent.state] ?? "dim", ICONS[agent.state] ?? "·")} ${theme.fg("accent", agent.id)} ${agent.state}${agent.elapsed !== undefined ? ` · ${formatDuration(agent.elapsed)}` : ""}${agent.tokens !== undefined ? ` · ${formatTokens(agent.tokens)}` : ""}${agent.summary ? ` — ${agent.summary}` : ""}`);
	if (agents.length < 2) return rows;
	const counts = new Map<string, number>();
	for (const agent of agents) counts.set(agent.state, (counts.get(agent.state) ?? 0) + 1);
	return [`${agents.length} agents finished (${[...counts].map(([state, count]) => `${count} ${ICONS[state] ?? state}`).join(", ")})`, ...rows.map((row) => `  ${row}`)];
}

export type Registry = {
	main: Node;
	agents: Map<string, Agent>;
	listeners: Set<() => void>;
	context(): ExtensionContext | undefined;
	stopFromUser(agent: Agent): Promise<void>;
	resumeFromUser(agent: Agent): void;
};

export function registerAgentsUi(pi: ExtensionAPI, registry: Registry) {
	pi.registerMessageRenderer(RESULT, (message, { expanded, outputPad }, theme) => {
		const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
		const summary = resultSummary(message.details as ResultDetails | undefined, theme);
		box.addChild(new Text(expanded ? `${summary[0]}\n\n${tildify(String(message.content))}` : summary.join("\n"), 0, 0));
		return box;
	});
	pi.registerMessageRenderer(ASK, (message, { outputPad }, theme) => {
		const details = message.details as { id: string; question: string } | undefined;
		const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(`${theme.fg("warning", "?")} ${theme.fg("accent", details?.id ?? "agent")} asks: ${tildify(String(details?.question ?? message.content))}`, 0, 0));
		return box;
	});
	pi.registerMessageRenderer(ORCHESTRATE_MESSAGE, (message, { expanded, outputPad }, theme) => {
		const goal = (message.details as { goal?: string } | undefined)?.goal ?? "";
		const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(`${theme.fg("accent", "◆ Orchestrate:")} ${tildify(goal)}${expanded ? `\n\n${tildify(String(message.content))}` : ""}`, 0, 0));
		return box;
	});
	pi.registerMessageRenderer(NOTE, (message, { outputPad }, theme) => new Text(theme.fg("muted", String(message.content)), outputPad, 0));

	// --- status lines above the editor ---
	let timer: ReturnType<typeof setInterval> | undefined;
	function refresh() {
		const ctx = registry.context();
		if (!ctx || ctx.mode !== "tui") return;
		const at = Date.now();
		const visible = [...registry.agents.values()].some((agent) => ACTIVE.has(agent.state) || (agent.ended !== undefined && at - agent.ended < LINGER_MS));
		try {
			if (!visible) {
				ctx.ui.setWidget("agents", undefined);
				clearInterval(timer);
				timer = undefined;
				return;
			}
			ctx.ui.setWidget("agents", (_tui, theme) => {
				let rows: { line: string; agent?: Agent }[] = [];
				return {
					render: (width: number) => (rows = widgetRows(registry.main, Date.now(), theme, width)).map((row) => row.line),
					// A click on an agent's row opens it; on the queued or "+N more" row, the /agents picker.
					handleMouse: (event: { type: string; button: string; y: number }) => {
						const row = rows[event.y];
						if (!row || event.button !== "left") return undefined;
						if (event.type === "click") {
							const current = registry.context();
							if (current) void (row.agent ? openViewer(current, registry, row.agent) : openAgents(current));
						}
						// Claiming the press keeps Pi from starting a text selection on these lines.
						return event.type === "press" || event.type === "click" ? { handled: true } : undefined;
					},
					invalidate() {},
				};
			});
		} catch { return; /* a replaced session's context can no longer draw */ }
		if (!timer) {
			timer = setInterval(refresh, 1000);
			timer.unref?.();
		}
	}
	registry.listeners.add(refresh);

	// --- /agents picker and viewer ---
	async function openAgents(ctx: ExtensionContext) {
		const items: { label: string; agent: Agent }[] = [];
		// Newest first at every level, so the agent you just started is at the top.
		const visit = (node: Node, depth: number) => {
			for (const agent of [...node.children].reverse()) {
				items.push({ label: `${"  ".repeat(depth)}${icon(agent.state)} ${agent.id} ${agent.state} · ${firstLine(agent.spec.task, Infinity)}`, agent });
				if (agent.node) visit(agent.node, depth + 1);
			}
		};
		visit(registry.main, 0);
		if (!items.length) return ctx.ui.notify("No agents in this session", "info");
		if (ctx.mode !== "tui") return ctx.ui.notify(items.map((item) => item.label).join("\n"), "info");
		const agent = await ctx.ui.custom<Agent | undefined>((tui, theme, keybindings, done) =>
			agentPicker(items, tui, theme, keybindings, done));
		if (agent) await openViewer(ctx, registry, agent);
	}

	/** Asks the main session to brief and start an orchestrator. Shown compactly; the model gets the full text. */
	async function orchestrate(goal: string, ctx: ExtensionCommandContext) {
		if (!goal) return ctx.ui.notify("Usage: /orchestrate <goal>. Or describe the job in chat and ask me to orchestrate it.", "info");
		const content = await orchestrateMessage(goal);
		// Starts a turn when idle; a busy session gets it after its current work, uninterrupted.
		pi.sendMessage({ customType: ORCHESTRATE_MESSAGE, content, display: true, details: { goal } }, { triggerTurn: true, deliverAs: "followUp" });
	}

	pi.registerCommand("agents", {
		description: "Browse this session's agents and open one's conversation",
		handler: (args, ctx) => {
			const [sub, ...rest] = args.trim().split(/\s+/);
			return sub === "orchestrate" ? orchestrate(rest.join(" "), ctx) : openAgents(ctx);
		},
	});
	// Pi can't list commands while extensions load, so a name clash can't be checked here.
	// `/agents orchestrate <goal>` reaches the same handler if another extension owns /orchestrate.
	pi.registerCommand("orchestrate", {
		description: "Hand a multi-part job to an orchestrator agent",
		handler: (args, ctx) => orchestrate(args.trim(), ctx),
	});

	// Down on an empty prompt opens the same picker, while this session has agents.
	// Pi can't say whether the prompt has focus, so remember the prompt editor itself and act only when that
	// exact object has focus. Dialogs and screens get focus while they are open, so they keep their Down.
	let tui: { getFocusedComponent(): unknown } | undefined;
	let prompt: { getText(): string } | undefined;
	const rememberPrompt = () => {
		const focused = tui?.getFocusedComponent() as { getText?(): string } | null | undefined;
		if (typeof focused?.getText === "function") prompt = focused as { getText(): string };
	};
	pi.on("session_start", (_event, ctx) => {
		tui = undefined;
		prompt = undefined;
		if (ctx.mode !== "tui") return;
		// Only widget factories receive the TUI, which knows what has focus.
		ctx.ui.setWidget("agents-focus", (instance) => { tui = instance; return { render: () => [], invalidate() {} }; });
		ctx.ui.setWidget("agents-focus", undefined);
		// Pi focuses the prompt before extensions start, but during /reload it hands focus back a moment
		// later, so look again shortly. Submitting a prompt also refreshes it, in case another extension
		// replaced the editor.
		rememberPrompt();
		for (const delay of [0, 100, 500]) setTimeout(() => { if (!prompt) rememberPrompt(); }, delay).unref?.();
		ctx.ui.onTerminalInput((data) => {
			if (!matchesKey(data, Key.down) || !registry.main.children.length) return undefined;
			if (!prompt || tui?.getFocusedComponent() !== prompt || prompt.getText() !== "") return undefined;
			void openAgents(ctx);
			return { consume: true };
		});
	});
	pi.on("input", (event) => { if (event.source === "interactive") rememberPrompt(); });
}

export const PICKER_ROWS = 10;
type Keybindings = { matches(data: string, id: string): boolean; getKeys(id: string): string[] };
const KEY_SYMBOLS: Record<string, string> = { up: "↑", down: "↓", left: "←", right: "→", escape: "esc", return: "enter" };

/** The agents list, drawn like Pi's own picker. It owns its selection, so ↑ on the first agent closes it. */
export function agentPicker(
	items: readonly { label: string; agent: Agent }[], tui: { requestRender(): void }, theme: Theme, keybindings: Keybindings,
	done: (agent: Agent | undefined) => void,
) {
	let index = 0;
	// The hint shows the user's own select keys, not the defaults.
	const keys = (...ids: string[]) => ids.map((id) => keybindings.getKeys(id).map((key) => KEY_SYMBOLS[key] ?? key).join("/")).join("");
	return {
		render(width: number): string[] {
			const start = Math.max(0, Math.min(index - Math.floor(PICKER_ROWS / 2), items.length - PICKER_ROWS));
			const rows = items.slice(start, start + PICKER_ROWS).map((item, i) =>
				start + i === index ? theme.fg("accent", `→ ${item.label}`) : `  ${item.label}`);
			const position = items.length > PICKER_ROWS ? theme.fg("muted", `  (${index + 1}/${items.length})`) : undefined;
			const hint = `${keys("tui.select.up", "tui.select.down")} navigate · ${keys("tui.select.confirm")} open · ${keys("tui.select.cancel")} or ${keys("tui.select.up")} on the first agent closes`;
			return [theme.fg("dim", "─".repeat(width)), ` ${theme.fg("accent", "Agents")}`, ...rows.map((row) => ` ${row}`), ...(position ? [position] : []), ` ${theme.fg("dim", hint)}`, theme.fg("dim", "─".repeat(width))]
				.map((line) => truncateToWidth(line, width, "…"));
		},
		handleInput(data: string) {
			if (keybindings.matches(data, "tui.select.up") || data === "k") {
				if (index === 0) return done(undefined);
				index--;
			} else if (keybindings.matches(data, "tui.select.down") || data === "j") index = Math.min(items.length - 1, index + 1);
			else if (keybindings.matches(data, "tui.select.confirm")) return done(items[index]?.agent);
			else if (keybindings.matches(data, "tui.select.cancel")) return done(undefined);
			else return;
			tui.requestRender();
		},
		invalidate() {},
	};
}
