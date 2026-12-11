import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Key, matchesKey, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Agent, Node } from "../agents.ts";
import { ASK, NOTE, readMessages, RESULT, type ResultDetails } from "./store.ts";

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
export function oneLine(text: string, max = 80): string {
	const line = text.replace(/\s+/g, " ").trim();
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

type Theme = { fg(color: string, text: string): string; bg(color: string, text: string): string };
const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const ICONS: Record<string, string> = { queued: "◦", asking: "?", waiting: "◷", done: "✓", failed: "✗", timeout: "⏱", stopped: "■", interrupted: "‖" };
const COLORS: Record<string, string> = { running: "accent", asking: "warning", waiting: "muted", queued: "dim", done: "success", failed: "error", timeout: "warning", stopped: "muted", interrupted: "warning" };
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

function agentRow(agent: Agent, depth: number, at: number, theme: Theme): string {
	const parts = [firstLine(agent.spec.task, 32), detail(agent), formatDuration((agent.ended ?? at) - agent.created), formatTokens(agent.tokens)];
	return `${"  ".repeat(depth)}${theme.fg(COLORS[agent.state] ?? "dim", icon(agent.state, at))} ${theme.fg("accent", agent.id)}  ${parts.join(theme.fg("dim", " · "))}`;
}

/** Lines for the status widget: active agents as a tree, recently finished ones briefly, queued ones as a count. */
export function widgetLines(root: Node, at: number, theme: Theme, width: number): string[] {
	const rows: string[] = [];
	let queued = 0;
	const visit = (node: Node, depth: number) => {
		for (const agent of node.children) {
			if (agent.state === "queued") queued++;
			else if (ACTIVE.has(agent.state) || (agent.ended !== undefined && at - agent.ended < LINGER_MS)) rows.push(agentRow(agent, depth, at, theme));
			if (agent.node) visit(agent.node, depth + 1);
		}
	};
	visit(root, 0);
	if (queued) rows.push(theme.fg("dim", `${ICONS.queued} ${queued} queued`));
	const shown = rows.length > MAX_WIDGET_ROWS ? [...rows.slice(0, MAX_WIDGET_ROWS - 1), theme.fg("dim", `+${rows.length - MAX_WIDGET_ROWS + 1} more`)] : rows;
	return shown.map((line) => truncateToWidth(line, width));
}

/** The conversation as viewer lines: tool calls on one line, results folded to their first line. */
export type MarkdownRenderer = (text: string, width: number) => string[];

/** `markdown` renders message text the way Pi's own chat does; without it, text is wrapped as is. */
export function transcriptLines(task: string, messages: readonly any[], width: number, theme: Theme, markdown?: MarkdownRenderer): string[] {
	const wrap = (text: string) => wrapTextWithAnsi(text, Math.max(10, width));
	const prose = (text: string) => markdown ? markdown(text, Math.max(10, width)) : wrap(text);
	const textOf = (content: unknown) => typeof content === "string" ? content : Array.isArray(content) ? content.map((block: any) => block?.type === "text" ? block.text : "").filter(Boolean).join("\n") : "";
	const lines = [theme.fg("muted", "Task"), ...prose(task), ""];
	let skippedTask = false;
	for (const message of messages) {
		if (message.role === "user") {
			const text = textOf(message.content);
			// The first user message is the task, already shown above.
			if (!skippedTask && text === task) { skippedTask = true; continue; }
			lines.push(theme.fg("accent", "› You"), ...prose(text), "");
		} else if (message.role === "assistant") {
			for (const block of message.content ?? []) {
				if (block.type === "text" && block.text.trim()) lines.push(...prose(block.text), "");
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
	return lines;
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
		default: return `status${args?.id ? ` ${args.id}` : ""}`;
	}
}

export function renderers(name: string) {
	return {
		renderCall: (args: unknown, theme: Theme) => new Text(theme.fg("accent", callLine(name, args)), 0, 0),
		renderResult: (result: { content?: { type: string; text?: string }[] }, options: { expanded?: boolean }, theme: Theme) => {
			const text = result.content?.map((block) => block.text ?? "").join("\n") ?? "";
			return new Text(theme.fg("dim", options.expanded ? text : firstLine(text, 100)), 0, 0);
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

type Registry = {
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
		box.addChild(new Text(expanded ? `${summary[0]}\n\n${message.content}` : summary.join("\n"), 0, 0));
		return box;
	});
	pi.registerMessageRenderer(ASK, (message, { outputPad }, theme) => {
		const details = message.details as { id: string; question: string } | undefined;
		const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(`${theme.fg("warning", "?")} ${theme.fg("accent", details?.id ?? "agent")} asks: ${details?.question ?? message.content}`, 0, 0));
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
			ctx.ui.setWidget("agents", (_tui, theme) => ({ render: (width: number) => widgetLines(registry.main, Date.now(), theme, width), invalidate() {} }));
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
		const visit = (node: Node, depth: number) => {
			for (const agent of node.children) {
				items.push({ label: `${"  ".repeat(depth)}${icon(agent.state)} ${agent.id} ${agent.state} · ${firstLine(agent.spec.task, 60)}`, agent });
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

	pi.registerCommand("agents", {
		description: "Browse this session's agents and open one's conversation",
		handler: (_args, ctx) => openAgents(ctx),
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
		// Pi focuses the prompt before extensions start. Submitting a prompt refreshes it, in case another
		// extension replaced the editor.
		rememberPrompt();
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
				.map((line) => truncateToWidth(line, width));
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

/** Pi's own Markdown rendering and theme, loaded from the running Pi. */
async function loadMarkdown(): Promise<MarkdownRenderer | undefined> {
	try {
		const [{ getMarkdownTheme }, { Markdown }] = await Promise.all([import("@earendil-works/pi-coding-agent"), import("@earendil-works/pi-tui")]);
		const theme = getMarkdownTheme();
		return (text, width) => new Markdown(text, 0, 0, theme).render(width);
	} catch { return undefined; }
}

async function openViewer(ctx: ExtensionContext, registry: Registry, agent: Agent) {
	const markdown = await loadMarkdown();
	await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
		let offset = 0, follow = true, bodyHeight = 10;
		let fileMessages: any[] | undefined;
		let cache: { key: string; lines: string[] } | undefined;
		const load = () => {
			if (agent.handle || !agent.path) return;
			readMessages(agent.path).then((messages) => { fileMessages = messages; cache = undefined; tui.requestRender(); }, () => {});
		};
		const listener = () => { cache = undefined; load(); tui.requestRender(); };
		registry.listeners.add(listener);
		load();
		const close = () => { registry.listeners.delete(listener); done(); };
		return {
			render(width: number): string[] {
				const height = Math.max(10, Math.floor(tui.terminal.rows * 0.85));
				bodyHeight = height - 4;
				const messages = agent.handle?.session.messages ?? fileMessages ?? [];
				const key = `${width}:${messages.length}:${agent.state}`;
				if (cache?.key !== key) cache = { key, lines: transcriptLines(agent.spec.task, messages, width - 2, theme, markdown).map((line) => ` ${line}`) };
				const body = cache.lines;
				if (follow) offset = 0;
				offset = Math.min(offset, Math.max(0, body.length - bodyHeight));
				const start = Math.max(0, body.length - bodyHeight - offset);
				const visible = body.slice(start, start + bodyHeight);
				while (visible.length < bodyHeight) visible.push("");
				const status = `${theme.fg(COLORS[agent.state] ?? "dim", icon(agent.state))} ${theme.fg("accent", agent.id)} ${agent.state} · ${agent.spec.model} · ${formatDuration((agent.ended ?? Date.now()) - agent.created)} · ${formatTokens(agent.tokens)} tokens`;
				const keys = `↑↓ PgUp PgDn scroll · G end${follow ? " (following)" : ""} · x stop · r resume · Esc close`;
				return [status, theme.fg("dim", agent.path ?? "(no transcript yet)"), theme.fg("dim", "─".repeat(width)), ...visible, theme.fg("dim", keys)]
					// Padding covers whatever the overlay is drawn over.
					.map((line) => truncateToWidth(line, width, "…", true));
			},
			handleInput(data: string) {
				if (matchesKey(data, Key.escape) || data === "q") return close();
				if (matchesKey(data, Key.up) || data === "k") offset++;
				else if (matchesKey(data, Key.down) || data === "j") offset = Math.max(0, offset - 1);
				else if (matchesKey(data, Key.pageUp)) offset += bodyHeight;
				else if (matchesKey(data, Key.pageDown)) offset = Math.max(0, offset - bodyHeight);
				else if (matchesKey(data, Key.home) || data === "g") offset = Number.MAX_SAFE_INTEGER;
				else if (matchesKey(data, Key.end) || data === "G") offset = 0;
				else if (data === "x") void registry.stopFromUser(agent);
				else if (data === "r") registry.resumeFromUser(agent);
				else return;
				follow = offset === 0;
				tui.requestRender();
			},
			invalidate() { cache = undefined; },
		};
	}, { overlay: true, overlayOptions: { width: "100%", maxHeight: "85%", anchor: "center" } });
}
