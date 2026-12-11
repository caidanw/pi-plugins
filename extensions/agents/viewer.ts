/** The conversation viewer: one agent's run, drawn with the same components as Pi's own chat. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Agent } from "../agents.ts";
import { readMessages } from "./store.ts";
import { COLORS, firstLine, formatDuration, formatTokens, icon, oneLine, type Registry, type Theme, type ThinkingState, type ThinkingZone, toolLine, transcript } from "./ui.ts";

type Component = { render(width: number): readonly string[]; invalidate(): void; handleMouse?(event: any): any };
type Keybindings = { matches(data: string, id: string): boolean; getKeys(id: string): string[] };
type PiTheme = Theme & { bold(text: string): string; italic(text: string): string };

/** Pi's chat components and settings, from the running Pi. Missing only outside Pi, where the viewer falls back to plain lines. */
type ChatParts = Awaited<ReturnType<typeof loadChatParts>>;

async function loadChatParts(cwd: string) {
	try {
		const [host, tui] = await Promise.all([import("@earendil-works/pi-coding-agent"), import("@earendil-works/pi-tui")]);
		const settings = host.SettingsManager.create(cwd, host.getAgentDir());
		return {
			host, tui, markdownTheme: host.getMarkdownTheme(),
			outputPad: settings.getOutputPad(), hideThinking: settings.getHideThinkingBlock(),
		};
	} catch { return undefined; }
}

const HEADER_LINES = 4;

/** Seconds of working time left, or undefined when the agent has no limit or isn't counting. */
function timeLeft(agent: Agent, at: number): number | undefined {
	const clock = agent.clock;
	if (!clock?.limit || !["running", "asking", "waiting", "queued"].includes(agent.state)) return undefined;
	const used = clock.used + (clock.timer && clock.since !== undefined ? at - clock.since : 0);
	return Math.max(0, clock.limit - used);
}

/**
 * A tinted band that says this is a subagent, what it's doing now, and its budget:
 *   ◆ SUBAGENT  bb3806  ✓ done                          from main · group 3f2a1c
 *   Run the demo steps in order…
 *   now: $ sleep 20  ·  haiku-4-5 · thinking low · 42s · 103k tokens · $0.04 · ~/demo · writes notes.txt
 */
export function headerLines(agent: Agent, width: number, theme: Theme & { bold?(text: string): string }, at = Date.now()): string[] {
	const bold = (text: string) => theme.bold?.(text) ?? text;
	const band = (left: string, right = "") => {
		const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right) - 2);
		const line = truncateToWidth(` ${left}${" ".repeat(gap)}${right} `, width, "…", true);
		return theme.bg("customMessageBg", line);
	};
	const state = `${theme.fg(COLORS[agent.state] ?? "dim", `${icon(agent.state, at)} ${agent.state}`)}`;
	const parent = agent.parent.agent ? `from ${agent.parent.agent.id}` : "from main";
	const origin = theme.fg("dim", [parent, agent.groupId && `group ${agent.groupId}`].filter(Boolean).join(" · "));
	const now = agent.state === "running" ? `now: ${agent.activity || "starting"}`
		: agent.state === "asking" ? `asks: "${oneLine(agent.question?.text ?? agent.openAsk ?? "", 60)}"`
		: agent.state === "waiting" ? `waiting on ${agent.node?.children.filter((child) => ["queued", "running", "asking", "waiting"].includes(child.state)).length ?? 0} agents`
		: agent.error ? `error: ${oneLine(agent.error, 60)}` : undefined;
	const left = timeLeft(agent, at);
	const cwd = agent.spec.cwd.startsWith(homedir()) ? `~${agent.spec.cwd.slice(homedir().length)}` : agent.spec.cwd;
	const facts = [
		agent.spec.model.split("/").pop(), `thinking ${agent.spec.thinking}`, formatDuration((agent.ended ?? at) - agent.created),
		`${formatTokens(agent.tokens)} tokens`, agent.cost ? `$${agent.cost.toFixed(2)}` : undefined, cwd,
		agent.spec.files?.length ? `writes ${agent.spec.files.join(", ")}` : undefined,
		left !== undefined ? `${formatDuration(left)} left` : undefined,
	].filter(Boolean).join(" · ");
	return [
		band(`${theme.fg("accent", bold("◆ SUBAGENT"))}  ${theme.fg("accent", agent.id)}  ${state}`, origin),
		band(bold(firstLine(agent.spec.task, Math.max(20, width - 4)))),
		band(theme.fg("muted", [now, facts].filter(Boolean).join("  ·  "))),
		"",
	];
}
const COLLAPSED_OUTPUT_LINES = 5;

/**
 * Tool renderers for tools Pi's packaging keeps private (the built-ins) and for agents whose session has ended:
 * the call on one line, the output's last lines, all of it when expanded.
 */
function fallbackRenderers(parts: NonNullable<ChatParts>, name: string) {
	return {
		renderCall: (args: unknown, theme: PiTheme) => new parts.tui.Text(theme.fg("toolTitle", theme.bold(toolLine(name, args, 200))), 0, 0),
		renderResult: (result: { content?: { type: string; text?: string }[] }, options: { expanded?: boolean }, theme: PiTheme) => {
			const lines = (result.content ?? []).map((block) => block.text ?? "").join("\n").trimEnd().split("\n");
			const shown = options.expanded || lines.length <= COLLAPSED_OUTPUT_LINES ? lines : [`… ${lines.length - COLLAPSED_OUTPUT_LINES} more lines`, ...lines.slice(-COLLAPSED_OUTPUT_LINES)];
			return new parts.tui.Text(theme.fg("toolOutput", shown.join("\n")), 0, 0);
		},
	};
}

/** The agent's messages as Pi chat components, built incrementally so clicked-open blocks stay open. */
function chatBody(parts: NonNullable<ChatParts>, agent: Agent, tui: unknown, state: { hideThinking: boolean; expanded: boolean }) {
	const { host, tui: pitui, markdownTheme, outputPad } = parts;
	const container = new pitui.Container();
	const assistants: { setHideThinkingBlock(hide: boolean): void }[] = [];
	const tools: { setExpanded(expanded: boolean): void }[] = [];
	const pending = new Map<string, { updateResult(result: any): void }>();
	let built = 0;

	const definition = (name: string) => {
		const session = agent.handle?.session as any;
		const own = session?.extensionRunner?.resolveToolRenderers?.(name, () => session.getToolDefinition(name)) ?? session?.getToolDefinition?.(name);
		return own?.renderCall ? own : { ...own, ...fallbackRenderers(parts, name) };
	};
	const textOf = (content: unknown) => typeof content === "string" ? content
		: Array.isArray(content) ? content.map((block: any) => block?.type === "text" ? block.text : "").filter(Boolean).join("\n") : "";

	function add(message: any) {
		if (message.role === "user") {
			const text = textOf(message.content);
			if (!text) return;
			if (container.children.length) container.addChild(new pitui.Spacer(1));
			container.addChild(new host.UserMessageComponent(text, markdownTheme, outputPad));
		} else if (message.role === "assistant") {
			const assistant = new host.AssistantMessageComponent(message, state.hideThinking, markdownTheme, "Thinking...", outputPad);
			assistants.push(assistant);
			container.addChild(assistant);
			for (const block of message.content ?? []) {
				if (block.type !== "toolCall") continue;
				const tool = new host.ToolExecutionComponent(block.name, block.id, block.arguments, { showImages: false, outputPad }, definition(block.name) as any, tui as any, agent.spec.cwd);
				tool.setExpanded(state.expanded);
				tools.push(tool);
				container.addChild(tool);
				if (message.stopReason === "aborted" || message.stopReason === "error") {
					tool.updateResult({ content: [{ type: "text", text: message.stopReason === "aborted" ? "Operation aborted" : message.errorMessage || "Error" }], isError: true });
				} else pending.set(block.id, tool);
			}
		} else if (message.role === "toolResult") {
			pending.get(message.toolCallId)?.updateResult({ content: message.content, details: message.details, isError: Boolean(message.isError) });
			pending.delete(message.toolCallId);
		} else if (message.role === "custom" && message.display !== false) {
			container.addChild(new host.CustomMessageComponent(message, undefined, markdownTheme, outputPad));
		}
	}

	return {
		container,
		sync(messages: readonly any[]) {
			if (messages.length < built) {
				container.clear();
				assistants.length = tools.length = built = 0;
				pending.clear();
			}
			for (; built < messages.length; built++) add(messages[built]);
		},
		setHideThinking(hide: boolean) { for (const assistant of assistants) assistant.setHideThinkingBlock(hide); },
		setExpanded(expanded: boolean) { for (const tool of tools) tool.setExpanded(expanded); },
	};
}

export async function openViewer(ctx: ExtensionContext, registry: Registry, agent: Agent) {
	const parts = await loadChatParts(ctx.cwd);
	await ctx.ui.custom<void>((tui, rawTheme, rawKeybindings, done) => {
		const theme = rawTheme as unknown as PiTheme;
		const keybindings = rawKeybindings as unknown as Keybindings;
		const state = { hideThinking: parts?.hideThinking ?? false, expanded: false };
		const body = parts ? chatBody(parts, agent, tui, state) : undefined;
		let offset = 0, follow = true, bodyHeight = 10, bodyStart = 0, lastWidth = 80;
		let fileMessages: any[] | undefined;
		// Plain-lines fallback, used only when Pi's chat components can't be loaded.
		const overrides = new Map<string, boolean>();
		const thinking: ThinkingState = { label: "Thinking...", hidden: (key) => overrides.get(key) ?? state.hideThinking };
		let fallback: { lines: string[]; zones: ThinkingZone[] } | undefined;

		const load = () => {
			if (agent.handle || !agent.path) return;
			readMessages(agent.path).then((messages) => { fileMessages = messages; fallback = undefined; tui.requestRender(); }, () => {});
		};
		const listener = () => { fallback = undefined; load(); tui.requestRender(); };
		registry.listeners.add(listener);
		load();
		// Keep the spinner, elapsed time and time left moving while the agent works.
		const ticker = setInterval(() => { if (["running", "asking", "waiting"].includes(agent.state)) tui.requestRender(); }, 1000);
		ticker.unref?.();
		const close = () => { clearInterval(ticker); registry.listeners.delete(listener); done(); };
		const messages = () => agent.handle?.session.messages ?? fileMessages ?? [];

		function bodyLines(width: number): string[] {
			if (body) {
				body.sync(messages());
				return [...body.container.render(width)];
			}
			fallback ??= transcript(agent.spec.task, messages(), width - 2, theme, undefined, thinking);
			return fallback.lines.map((line) => ` ${line}`);
		}

		return {
			render(width: number): string[] {
				lastWidth = width;
				// Fill the whole screen so nothing underneath shows through.
				const height = Math.max(10, tui.terminal.rows);
				bodyHeight = height - HEADER_LINES - 1;
				const lines = bodyLines(width);
				if (follow) offset = 0;
				offset = Math.min(offset, Math.max(0, lines.length - bodyHeight));
				const start = Math.max(0, lines.length - bodyHeight - offset);
				bodyStart = start;
				const visible = lines.slice(start, start + bodyHeight);
				while (visible.length < bodyHeight) visible.push("");
				const key = (id: string, fallbackKey: string) => keybindings.getKeys(id).join("/") || fallbackKey;
				const hint = `↑↓ PgUp PgDn scroll · G end${follow ? " (following)" : ""} · ${key("app.thinking.toggle", "ctrl+t")} thinking · ${key("app.tools.expand", "ctrl+o")} tool output · x stop · r resume · Esc close`;
				// Padding covers whatever the overlay is drawn over.
				return [...headerLines(agent, width, theme), ...visible, theme.fg("dim", ` ${hint}`)].map((line) => truncateToWidth(line, width, "…", true));
			},
			handleInput(data: string) {
				if (matchesKey(data, Key.escape) || data === "q") return close();
				if (keybindings.matches(data, "app.thinking.toggle")) {
					state.hideThinking = !state.hideThinking;
					overrides.clear();
					body?.setHideThinking(state.hideThinking);
					fallback = undefined;
				} else if (keybindings.matches(data, "app.tools.expand")) {
					state.expanded = !state.expanded;
					body?.setExpanded(state.expanded);
				} else if (matchesKey(data, Key.up) || data === "k") { offset++; follow = false; }
				else if (matchesKey(data, Key.down) || data === "j") offset = Math.max(0, offset - 1);
				else if (matchesKey(data, Key.pageUp)) { offset += bodyHeight; follow = false; }
				else if (matchesKey(data, Key.pageDown)) offset = Math.max(0, offset - bodyHeight);
				else if (matchesKey(data, Key.home) || data === "g") { offset = Number.MAX_SAFE_INTEGER; follow = false; }
				else if (matchesKey(data, Key.end) || data === "G") offset = 0;
				else if (data === "x") void registry.stopFromUser(agent);
				else if (data === "r") registry.resumeFromUser(agent);
				else return;
				if (offset === 0) follow = true;
				tui.requestRender();
			},
			handleMouse(event: { type: string; button: string; y: number; wheelDelta?: number }) {
				if (event.type === "wheel" && event.wheelDelta) {
					offset = Math.max(0, offset - event.wheelDelta);
					follow = offset === 0;
					return { handled: true };
				}
				const row = event.y - HEADER_LINES;
				if (row < 0 || row >= bodyHeight) return undefined;
				const y = bodyStart + row;
				// Clicks reach Pi's components, which toggle thinking and tool output themselves.
				if (body) return body.container.handleMouse?.({ ...event, y, height: body.container.render(lastWidth).length }) ?? undefined;
				if (event.type !== "click" || event.button !== "left") return undefined;
				const zone = fallback?.zones.find((candidate) => y >= candidate.start && y < candidate.end);
				if (!zone) return undefined;
				overrides.set(zone.key, !thinking.hidden(zone.key));
				fallback = undefined;
				return { handled: true };
			},
			invalidate() { fallback = undefined; body?.container.invalidate(); },
		};
	}, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "center" } });
}
