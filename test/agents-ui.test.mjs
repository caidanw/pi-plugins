import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { callLine, MAX_WIDGET_ROWS, registerAgentsUi, resultSummary, toolLine, transcriptLines, widgetLines } from "../extensions/agents/ui.ts";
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
		"# orch01  Build the calculator · waiting on 3 · 2m05s · 1.5k",
		"  # wrk001  task wrk001 · $ npm test · 2m05s · 1.5k",
		"  # wrk002  task wrk002 · \"Which DOM id?\" · 2m05s · 1.5k",
		"# don001  task don001 · done · 2m04s · 1.5k",
		"# 1 queued",
	]);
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
		"Task: Fix the login bug", "",
		"Looking at the auth code.", "",
		"  read src/login.ts",
		"    → export function login() {",
		"  $ npm test",
		"    → 1 failing",
		"◆ Agent abc123 done", "",
		"› Also add a test", "",
	]);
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

test("Down on an empty, focused prompt opens the agents picker while the session has agents", async () => {
	const handlers = new Map(), selects = [];
	let inputHandler, focused = { getText: () => "" }, editorText = "";
	const pi = { registerMessageRenderer() {}, registerCommand() {}, on: (name, handler) => handlers.set(name, handler) };
	const ctx = {
		mode: "tui",
		ui: {
			setWidget: (_key, factory) => { if (typeof factory === "function") factory({ getFocusedComponent: () => focused }, theme); },
			onTerminalInput: (handler) => { inputHandler = handler; return () => {}; },
			getEditorText: () => editorText,
			select: async (title, items) => { selects.push([title, items]); return undefined; },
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
	editorText = "draft";
	assert.equal(inputHandler(down), undefined, "a prompt with text keeps Down");
	editorText = "";
	focused = { handleInput() {} };
	assert.equal(inputHandler(down), undefined, "a focused dialog keeps Down");
	focused = { getText: () => "" };
	assert.deepEqual(inputHandler(down), { consume: true });
	await tick();
	assert.equal(selects.length, 1);
	assert.match(selects[0][1][0], /abc123 running · task abc123/);
});
