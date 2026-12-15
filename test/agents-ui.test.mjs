import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { agentPicker, callLine, MAX_WIDGET_ROWS, PICKER_ROWS, registerAgentsUi, resultSummary, tildify, toolLine, transcript, transcriptLines, widgetLines } from "../extensions/agents/ui.ts";
import { harness, ids, tick } from "./agents-harness.mjs";

const theme = { fg: (_color, text) => text, bg: (_color, text) => text };
const agent = (id, state, extra = {}) => ({ id, state, spec: { task: `task ${id}`, model: "test/main" }, activity: "", tokens: 1500, created: 0, ...extra });

test("status lines show active agents as a tree, recent results briefly, and queued ones as a count", () => {
	const at = 125_000;
	const orch = agent("orch01", "waiting", { spec: { task: "Build the calculator" } });
	orch.node = { children: [
		agent("wrk001", "running", { activity: "$ npm test" }),
		agent("wrk002", "asking", { question: { text: "Which DOM id?" } }),
		agent("wrk003", "queued"),
	] };
	const root = { children: [orch, agent("don001", "done", { ended: at - 1000 }), agent("old001", "done", { ended: at - 60_000 })] };
	const lines = widgetLines(root, at, theme, 200);
	assert.deepEqual(lines.map((line) => line.replace(/^(\s*)\S/, "$1#")), [
		"# don001  2m04s · done · task don001",
		"# orch01  2m05s · waiting on 3 · Build the calculator",
		"  # wrk002  2m05s · \"Which DOM id?\" · task wrk002",
		"  # wrk001  2m05s · $ npm test · task wrk001",
		"# 1 queued",
	]);
	const long = widgetLines({ children: [agent("lng001", "running", { spec: { task: "word ".repeat(100) } })] }, at, theme, 120);
	assert.equal(visibleWidth(long[0]), 120, "the task fills the rest of the line");
	assert.ok(long[0].includes("…") && !long[0].includes("..."), "cut with one ellipsis character, not three dots");
	assert.ok(widgetLines(root, at, theme, 20).every((line) => visibleWidth(line) <= 20));
	const crowd = { children: Array.from({ length: 9 }, (_, i) => agent(`a${i}`, "running")) };
	const crowded = widgetLines(crowd, at, theme, 200);
	assert.equal(crowded.length, MAX_WIDGET_ROWS);
	assert.equal(crowded.at(-1), "+4 more");
});

test("the viewer shows the conversation with one-line tool calls and folded results", () => {
	const lines = transcriptLines("Fix the login bug", [
		{ role: "user", content: [{ type: "text", text: "Fix the login bug" }] },
		{ role: "assistant", content: [{ type: "text", text: "Looking at the auth code." }, { type: "toolCall", name: "read", arguments: { path: "src/login.ts" } }] },
		{ role: "toolResult", content: [{ type: "text", text: "export function login() {\n  ...\n}" }] },
		{ role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command: "npm test" } }] },
		{ role: "toolResult", isError: true, content: [{ type: "text", text: "1 failing" }] },
		{ role: "custom", content: "Agent abc123 done" },
		{ role: "user", content: "Also add a test" },
	], 60, theme);
	assert.deepEqual(lines, [
		"Task", "Fix the login bug", "",
		"Looking at the auth code.", "",
		"  read src/login.ts",
		"    → export function login() {",
		"  $ npm test",
		"    → 1 failing",
		"◆ Agent abc123 done", "",
		"› You", "Also add a test", "",
	]);
	const marked = transcriptLines("**Bold** task", [{ role: "assistant", content: [{ type: "text", text: "# Heading" }] }], 60, theme, (text) => [`md:${text}`]);
	assert.deepEqual(marked, ["Task", "md:**Bold** task", "", "md:# Heading", ""]);
});

test("tool calls and results render on one line", () => {
	assert.equal(callLine("agent_spawn", { tasks: [{ task: "Build engine.js\nwith tests" }, { task: "b" }, { task: "c" }] }), "spawn 3 · Build engine.js +2 more");
	assert.equal(callLine("agent_send", { id: "abc123", message: "Use #display" }), "send → abc123: Use #display");
	assert.equal(callLine("agent_stop", {}), "stop all");
	assert.equal(callLine("agent_stop", { ids: ["a", "b"] }), "stop a, b");
	assert.equal(callLine("agent_status", { id: "abc123" }), "status abc123");
	assert.equal(toolLine("edit", { path: "src/a.ts" }), "edit src/a.ts");
	assert.deepEqual(resultSummary({ agents: [{ id: "a1", state: "done", elapsed: 134_000, tokens: 31_000, summary: "Built it" }] }, theme), ["✓ a1 done · 2m14s · 31k — Built it"]);
	assert.deepEqual(resultSummary({ agents: [{ id: "a1", state: "done" }, { id: "a2", state: "failed", summary: "boom" }] }, theme), [
		"2 agents finished (1 ✓, 1 ✗)", "  ✓ a1 done", "  ✗ a2 failed — boom",
	]);
});

test("stopping an agent from /agents tells its parent, waking a waiting orchestrator", async () => {
	const h = harness();
	const [orch] = ids(await h.call("agent_spawn", { tasks: [{ task: "orchestrate", spawn: true }] }));
	const spawnWorker = h.children.get(orch).options.agentTools.find((tool) => tool.name === "agent_spawn");
	const [worker] = ids(await spawnWorker.execute("c", { tasks: [{ task: "build" }] }, undefined, undefined, {}));
	await tick();
	await h.children.get(orch).finish("waiting on the builder");
	await h.api.stopFromUser(h.api.agents.get(worker));
	assert.deepEqual(h.children.get(orch).delivered.map(({ message, wake }) => [message.customType, message.content, wake]), [["agent-note", `Agent ${worker} was stopped by the user.`, true]]);
	const [solo] = ids(await h.call("agent_spawn", { tasks: [{ task: "solo" }] }));
	await h.api.stopFromUser(h.api.agents.get(solo));
	assert.deepEqual(h.messages.at(-1).options, { deliverAs: "nextTurn" });
	h.api.resumeFromUser(h.api.agents.get(solo));
	await tick();
	assert.deepEqual(h.children.get(solo).runs, ["Continue your task."]);
});

const KEYS = { "tui.select.up": "\x1b[A", "tui.select.down": "\x1b[B", "tui.select.confirm": "\r", "tui.select.cancel": "\x1b" };
const NAMES = { "tui.select.up": ["up"], "tui.select.down": ["down"], "tui.select.confirm": ["enter"], "tui.select.cancel": ["escape", "ctrl+c"] };
const keybindings = { matches: (data, id) => KEYS[id] === data, getKeys: (id) => NAMES[id] };

test("Down opens the agents picker only when the prompt editor itself has focus and is empty", async () => {
	const handlers = new Map(), pickers = [];
	let inputHandler, text = "";
	const promptEditor = { getText: () => text };
	let focused = promptEditor;
	const pi = { registerMessageRenderer() {}, registerCommand() {}, getCommands: () => [], on: (name, handler) => handlers.set(name, handler) };
	const ctx = {
		mode: "tui",
		ui: {
			setWidget: (_key, factory) => { if (typeof factory === "function") factory({ getFocusedComponent: () => focused }, theme); },
			onTerminalInput: (handler) => { inputHandler = handler; return () => {}; },
			getEditorText: () => text,
			custom: (factory) => new Promise((resolve) => pickers.push(factory({ requestRender() {} }, theme, keybindings, resolve))),
			notify() {},
		},
	};
	const registry = { main: { children: [] }, agents: new Map(), listeners: new Set(), context: () => ctx, stopFromUser() {}, resumeFromUser() {} };
	registerAgentsUi(pi, registry);
	await handlers.get("session_start")({ reason: "startup" }, ctx);
	const down = "\x1b[B";
	assert.equal(inputHandler(down), undefined, "no agents: Down keeps its normal job");
	registry.main.children.push(agent("abc123", "running"));
	assert.equal(inputHandler("x"), undefined);
	text = "draft";
	assert.equal(inputHandler(down), undefined, "a prompt with text keeps Down");
	text = "";
	focused = { getText: () => "" };
	assert.equal(inputHandler(down), undefined, "an empty editor in some other screen keeps Down");
	focused = { handleInput() {} };
	assert.equal(inputHandler(down), undefined, "a focused dialog keeps Down");
	focused = promptEditor;
	assert.deepEqual(inputHandler(down), { consume: true });
	await tick();
	assert.equal(pickers.length, 1);
	assert.match(pickers[0].render(120).join("\n"), /→ \S abc123 running · task abc123/);

	// Newest first, with each orchestrator's own agents under it, also newest first.
	const orch = agent("orc001", "waiting");
	orch.node = { children: [agent("wrk001", "done"), agent("wrk002", "running")] };
	registry.main.children.push(orch);
	pickers.length = 0;
	assert.deepEqual(inputHandler(down), { consume: true });
	await tick();
	const order = pickers[0].render(120).filter((line) => /[0-9a-z]{6} (running|done|waiting)/.test(line)).map((line) => line.match(/([0-9a-z]{6}) (running|done|waiting)/)[1]);
	assert.deepEqual(order, ["orc001", "wrk002", "wrk001", "abc123"]);

	// The task fills the picker's width, cut only at the edge.
	registry.main.children.push(agent("lng001", "running", { spec: { task: "word ".repeat(100) } }));
	pickers.length = 0;
	inputHandler(down);
	await tick();
	assert.equal(visibleWidth(pickers[0].render(120).find((line) => line.includes("lng001"))), 120);

	// A dialog had focus when the session started; the next submitted prompt teaches it the prompt editor.
	focused = { handleInput() {} };
	await handlers.get("session_start")({ reason: "resume" }, ctx);
	focused = promptEditor;
	assert.equal(inputHandler(down), undefined, "unknown prompt editor: Down is left alone");
	handlers.get("input")({ type: "input", text: "hi", source: "interactive" }, ctx);
	assert.deepEqual(inputHandler(down), { consume: true });
});

test("the agents picker moves with the select keys, and Up on the first agent closes it", () => {
	const items = ["a1", "a2", "a3"].map((id) => ({ label: `${id} running · task ${id}`, agent: agent(id, "running") }));
	const results = [];
	const open = () => agentPicker(items, { requestRender() {} }, theme, keybindings, (value) => results.push(value));
	const selected = (picker) => picker.render(120).find((line) => line.includes("→"));
	const picker = open();
	assert.match(picker.render(120).join("\n"), /Agents[\s\S]*↑↓ navigate · enter open · esc\/ctrl\+c or ↑ on the first agent closes/);
	picker.handleInput("\x1b[B");
	picker.handleInput("j");
	picker.handleInput("j");
	assert.match(selected(picker), /a3/, "the selection stops at the last agent");
	picker.handleInput("\x1b[A");
	picker.handleInput("k");
	assert.match(selected(picker), /a1/);
	assert.deepEqual(results, []);
	picker.handleInput("\x1b[A");
	assert.deepEqual(results, [undefined], "Up on the first agent closes the picker");
	const second = open();
	second.handleInput("\x1b[B");
	second.handleInput("\r");
	assert.equal(results[1].id, "a2");
	open().handleInput("\x1b");
	assert.deepEqual(results.slice(2), [undefined]);
	const many = Array.from({ length: 25 }, (_, i) => ({ label: `agent ${i}`, agent: agent(`b${i}`, "done") }));
	const long = agentPicker(many, { requestRender() {} }, theme, keybindings, () => {});
	for (let i = 0; i < 15; i++) long.handleInput("\x1b[B");
	const lines = long.render(120);
	assert.equal(lines.filter((line) => /agent \d+/.test(line)).length, PICKER_ROWS);
	assert.ok(lines.some((line) => line.includes("(16/25)")));
	assert.match(selected(long), /agent 15/);
});

test("thinking shows like Pi's chat and collapses per run or all at once", () => {
	const messages = [
		{ role: "user", content: "Plan it" },
		{ role: "assistant", content: [{ type: "thinking", thinking: "First idea" }, { type: "thinking", thinking: "Second idea" }, { type: "text", text: "Here is the plan" }, { type: "thinking", thinking: "Check later" }] },
	];
	const md = (text, _width, thinking) => [thinking ? `thinking:${text}` : text];
	const shown = transcript("Plan it", messages, 60, theme, md, { label: "Thinking...", hidden: () => false });
	assert.deepEqual(shown.lines, ["Task", "Plan it", "", "thinking:First idea\n\nSecond idea", "", "Here is the plan", "", "thinking:Check later", ""]);
	assert.deepEqual(shown.zones, [{ key: "1:0", start: 3, end: 4 }, { key: "1:1", start: 7, end: 8 }]);
	const oneHidden = transcript("Plan it", messages, 60, theme, md, { label: "Thinking...", hidden: (key) => key === "1:0" });
	assert.deepEqual(oneHidden.lines.slice(3, 8), ["Thinking...", "", "Here is the plan", "", "thinking:Check later"]);
	const plain = transcript("Plan it", messages, 60, theme);
	assert.ok(plain.lines.includes("First idea"), "without Pi's renderer, thinking still shows as text");
});

test("the viewer header says it's a subagent and shows what it's doing and its budget", async () => {
	const { headerLines } = await import("../extensions/agents/viewer.ts");
	const { homedir } = await import("node:os");
	const parent = { agent: { id: "orch01" } };
	const running = {
		...agent("bb3806", "running", { activity: "$ sleep 20", tokens: 103_000, cost: 0.0412, created: 0 }),
		spec: { task: "Run the demo steps in order\nthen summarize", model: "anthropic/claude-haiku-4-5", thinking: "low", cwd: `${homedir()}/demo`, files: ["notes.txt"] },
		parent, groupId: "3f2a1c", clock: { limit: 600_000, used: 60_000, since: 0, timer: {} },
	};
	const lines = headerLines(running, 160, theme, 42_000);
	assert.match(lines[0], /◆ SUBAGENT {2}bb3806 {2}\S running\s+from orch01 · group 3f2a1c $/);
	assert.match(lines[1], /^ Run the demo steps in order\s+$/);
	assert.match(lines[2], /now: \$ sleep 20 {2}· {2}claude-haiku-4-5 · thinking low · 42s · 103k tokens · \$0\.04 · ~\/demo · writes notes\.txt · 8m18s left/);
	assert.equal(lines.length, 4);
	assert.ok(lines.slice(0, 3).every((line) => line.length === 160), "the band spans the full width");
	const done = { ...running, state: "done", ended: 42_000, parent: { children: [] }, groupId: undefined };
	const doneLines = headerLines(done, 120, theme, 99_000);
	assert.match(doneLines[0], /from main $/);
	assert.doesNotMatch(doneLines[2], /now:|left/);
});

test("paths in the home folder show as ~", () => {
	const home = homedir();
	assert.equal(tildify(`In ${home}/Projects/x, read ${home}/a.md and ${home}`), "In ~/Projects/x, read ~/a.md and ~");
	assert.equal(tildify(`${home}x/y`), `${home}x/y`, "a sibling folder with a longer name stays as it is");
	const lines = widgetLines({ children: [agent("hom001", "running", { activity: `read ${home}/Projects/a.ts`, spec: { task: `Fix ${home}/Projects/b.ts` } })] }, 1000, theme, 200);
	assert.match(lines[0], /read ~\/Projects\/a\.ts · Fix ~\/Projects\/b\.ts$/);
});

test("clicking an agent's status line opens it; clicking the queued line opens the picker", async () => {
	const handlers = new Map(), widgets = new Map(), opened = [];
	const pi = { registerMessageRenderer() {}, registerCommand() {}, getCommands: () => [], on: (name, handler) => handlers.set(name, handler) };
	const ctx = {
		mode: "tui",
		ui: {
			setWidget: (key, factory) => widgets.set(key, typeof factory === "function" ? factory({ getFocusedComponent: () => undefined, requestRender() {} }, theme) : undefined),
			onTerminalInput: () => () => {},
			custom: (_factory, options) => { opened.push(options?.overlay ? "viewer" : "picker"); return new Promise(() => {}); },
			notify() {},
		},
	};
	const registry = { main: { children: [agent("old001", "running"), agent("new001", "running"), agent("que001", "queued")] }, agents: new Map(), listeners: new Set(), context: () => ctx, stopFromUser() {}, resumeFromUser() {} };
	for (const a of registry.main.children) registry.agents.set(a.id, a);
	registerAgentsUi(pi, registry);
	await handlers.get("session_start")({ reason: "startup" }, ctx);
	for (const listener of registry.listeners) listener();
	const widget = widgets.get("agents");
	assert.deepEqual(widget.render(120).map((line) => line.match(/\w{3}\d{3}|queued/)[0]), ["new001", "old001", "queued"]);
	assert.deepEqual(widget.handleMouse({ type: "press", button: "left", y: 1 }), { handled: true }, "the press is claimed so no text selection starts");
	assert.deepEqual(widget.handleMouse({ type: "click", button: "left", y: 1 }), { handled: true });
	assert.equal(widget.handleMouse({ type: "click", button: "right", y: 1 }), undefined);
	assert.equal(widget.handleMouse({ type: "click", button: "left", y: 5 }), undefined, "below the rows");
	widget.handleMouse({ type: "click", button: "left", y: 2 });
	await tick();
	assert.deepEqual(opened.sort(), ["picker", "viewer"], "one viewer for the agent row, one picker for the queued row");
});
