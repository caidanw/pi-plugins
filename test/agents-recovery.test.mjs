import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { harness, ids, text, tick } from "./agents-harness.mjs";

const spec = (task, extra = {}) => ({ task, model: "test/main", thinking: "high", cwd: process.cwd(), timeout: 30, ...extra });
const header = (id) => ({ type: "session", version: 3, id, timestamp: "2026-12-02T00:00:00.000Z", cwd: process.cwd() });
const start = (id, extra = {}) => ({ type: "custom", customType: "agent-start", data: { id, spec: spec(`task ${id}`), ...extra } });
const end = (id, state) => ({ type: "custom", id, customType: "agent-end", data: { state, reason: "test" } });
const user = (text) => ({ type: "message", message: { role: "user", content: text } });
const say = (text) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage: { totalTokens: 5, cost: { total: 0 } } } });
const call = (id, name, args) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse" } });
const spawnResult = (agents) => ({ type: "message", message: { role: "toolResult", toolCallId: "s", toolName: "agent_spawn", content: [], details: { agents } } });

async function withAgentDir(files, fn) {
	const agentDir = await mkdtemp(join(tmpdir(), "agents-recovery-"));
	const dir = join(agentDir, "subagents/main-1");
	await mkdir(dir, { recursive: true });
	const paths = {};
	for (const [name, entries] of Object.entries(files)) {
		paths[name] = join(dir, `${Object.keys(paths).length + 1}_${name}.jsonl`);
		await writeFile(paths[name], entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
	}
	try { await fn(agentDir, paths); } finally { await rm(agentDir, { recursive: true, force: true }); }
}

// The resume question waits one timer tick so it can't take focus during startup.
const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); for (let i = 0; i < 5; i++) await tick(); };

test("quitting interrupts every active agent, including queued and nested ones, without reporting", async () => {
	const h = harness();
	const [orch] = ids(await h.call("agent_spawn", { tasks: [{ task: "orchestrate", spawn: true }] }));
	const spawnWorker = h.children.get(orch).options.agentTools.find((tool) => tool.name === "agent_spawn");
	const [worker] = ids(await spawnWorker.execute("c", { tasks: [{ task: "build" }] }, undefined, undefined, {}));
	await tick();
	const many = ids(await h.call("agent_spawn", { tasks: Array.from({ length: 19 }, (_, i) => ({ task: `t${i}` })) }));
	assert.equal(h.children.has(many.at(-1)), false, "the last one is queued");
	await h.handlers.get("session_shutdown")({ reason: "quit" }, h.ctx);
	for (const id of [orch, worker, ...many.slice(0, -1)]) assert.deepEqual(h.children.get(id).ends, ["interrupted"], id);
	assert.equal(h.children.has(many.at(-1)), false);
	assert.equal(h.messages.length, 0);
	assert.equal(h.appended.length, 0, "only deliberate stops of queued agents are recorded");
	assert.equal(text(await h.call("agent_status", {})), "You have no agents.");
});

const fixture = {
	run01: [header("run01"), start("run01"), user("task run01"), call("b1", "bash", { command: "npm test" })],
	ask01: [header("ask01"), start("ask01"), user("task ask01"), call("q1", "ask", { question: "Which DOM id?" })],
	don01: [header("don01"), start("don01"), user("task don01"), say("Result D"), end("e1", "done")],
	don02: [header("don02"), start("don02"), user("task don02"), say("Result E"), end("e2", "done")],
	stp01: [header("stp01"), start("stp01"), user("task stp01"), say("partial"), end("e3", "stopped")],
};
const mainEntries = [
	spawnResult(["run01", "ask01", "don01", "don02", "stp01"].map((id) => ({ id, state: "running", spec: spec(`task ${id}`) }))),
	spawnResult([{ id: "que01", state: "queued", spec: spec("queued task") }, { id: "que02", state: "queued", spec: spec("stopped while queued") }]),
	{ type: "custom", customType: "agent-stopped", data: { id: "que02" } },
	{ type: "custom_message", customType: "agent-result", details: { agents: [{ id: "don02", endId: "e2", state: "done" }] } },
];

test("reopening offers to resume interrupted agents and delivers missed results", () => withAgentDir(fixture, async (agentDir, paths) => {
	const titles = [];
	const h = harness({ entries: mainEntries, hasUI: true, deps: { agentDir: async () => agentDir }, select: async (title, options) => { titles.push([title, options]); return "Resume all"; } });
	await h.handlers.get("session_start")({ reason: "startup" }, h.ctx);
	await settle();
	assert.deepEqual(titles, [["3 agents were interrupted: 1 running, 1 waiting on a question, 1 queued.", ["Resume all", "Leave stopped"]]]);
	const [missed, question] = h.messages;
	assert.equal(missed.message.customType, "agent-result");
	assert.match(missed.message.content, /Result D/);
	assert.deepEqual(missed.options, { deliverAs: "nextTurn" });
	assert.equal(question.message.customType, "agent-ask");
	assert.match(question.message.content, /Which DOM id\?/);
	assert.deepEqual(question.options, { deliverAs: "steer", triggerTurn: true });
	assert.equal(h.messages.length, 2, "an already delivered result isn't sent again");
	assert.deepEqual(h.started.sort(), ["que01", "run01"]);
	assert.equal(h.children.get("run01").options.path, paths.run01);
	assert.deepEqual(h.children.get("run01").runs, ["You were interrupted when Pi stopped. Continue your task."]);
	assert.equal(h.children.get("que01").options.path, undefined);
	assert.deepEqual(h.children.get("que01").runs, ["queued task"]);
	assert.match(text(await h.call("agent_send", { id: "ask01", message: "Use #display" })), /Answered ask01/);
	assert.equal(h.children.get("ask01").options.path, paths.ask01);
	assert.deepEqual(h.children.get("ask01").runs, ["Your parent answered your question: Use #display"]);
	const status = text(await h.call("agent_status", {}));
	assert.match(status, /stp01 stopped/);
	assert.doesNotMatch(status, /que02/);
}));

test("leaving agents stopped tells the parent, and so does reopening without an interface", () => withAgentDir(fixture, async (agentDir, paths) => {
	for (const hasUI of [true, false]) {
		let asked = false;
		const h = harness({ entries: mainEntries, hasUI, deps: { agentDir: async () => agentDir }, select: async () => { asked = true; return "Leave stopped"; } });
		await h.handlers.get("session_start")({ reason: "resume" }, h.ctx);
		await settle();
		assert.equal(asked, hasUI);
		assert.deepEqual(h.started, []);
		const note = h.messages.at(-1);
		assert.equal(note.message.customType, "agent-note");
		assert.match(note.message.content, /^Agents run01, ask01, que01 were interrupted when Pi stopped and were left stopped/);
		assert.deepEqual(note.options, { deliverAs: "nextTurn" });
		assert.match(text(await h.call("agent_send", { id: "run01", message: "Carry on" })), /Resumed run01/);
		assert.equal(h.children.get("run01").options.path, paths.run01);
	}
}));

test("an orchestrator that was waiting on its agents resumes when they report", () => withAgentDir({
	orc01: [header("orc01"), start("orc01", { spec: spec("orchestrate", { spawn: true }) }), user("orchestrate"), say("Launched the builders")],
	wrk01: [header("wrk01"), start("wrk01", { parentId: "orc01" }), user("task wrk01"), call("b1", "bash", { command: "npm run build" })],
}, async (agentDir, paths) => {
	const h = harness({ entries: [spawnResult([{ id: "orc01", state: "running", spec: spec("orchestrate", { spawn: true }) }])], hasUI: true, deps: { agentDir: async () => agentDir }, select: async () => "Resume all" });
	await h.handlers.get("session_start")({ reason: "startup" }, h.ctx);
	await settle();
	assert.deepEqual(h.started, ["wrk01"]);
	assert.match(text(await h.call("agent_status", {})), /^orc01 waiting.*\n {2}wrk01 running/);
	await h.children.get("wrk01").finish("Build passes");
	const orch = h.children.get("orc01");
	assert.equal(orch.options.path, paths.orc01);
	assert.equal(orch.delivered.length, 1);
	assert.match(orch.delivered[0].message.content, /Build passes/);
	assert.equal(orch.delivered[0].wake, false);
	assert.deepEqual(orch.runs, ["Your agents have reported. Continue."]);
	assert.equal(h.messages.length, 0);
}));

test("a queued agent stopped before it starts is recorded so it isn't resumed later", async () => {
	const h = harness();
	const result = await h.call("agent_spawn", { tasks: Array.from({ length: 21 }, (_, i) => ({ task: `t${i}` })) });
	const queued = ids(result).at(-1);
	await h.call("agent_stop", { ids: [queued] });
	assert.deepEqual(h.appended, [{ type: "agent-stopped", data: { id: queued } }]);
});

test("after a fork, agent_send finds an agent in the earlier session's folder and resumes a copy", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "agents-fork-"));
	try {
		const earlier = join(agentDir, "earlier.jsonl");
		await writeFile(earlier, JSON.stringify(header("main-0")) + "\n");
		const oldDir = join(agentDir, "subagents/main-0");
		await mkdir(oldDir, { recursive: true });
		const original = join(oldDir, "1_old001.jsonl");
		await writeFile(original, [header("old001"), start("old001"), user("task old001"), say("Old result"), end("e1", "done")].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
		const copies = [];
		const h = harness({ header: { parentSession: earlier }, deps: {
			agentDir: async () => agentDir,
			copy: async (path, dir, cwd, id) => { copies.push({ path, dir, cwd, id }); return join(dir, `2_${id}.jsonl`); },
		} });
		assert.match(text(await h.call("agent_status", {})), /no agents/);
		assert.match(text(await h.call("agent_send", { id: "old001", message: "Follow up" })), /Resumed old001/);
		assert.deepEqual(copies, [{ path: original, dir: join(agentDir, "subagents/main-1"), cwd: process.cwd(), id: "old001" }]);
		const child = h.children.get("old001");
		assert.equal(child.options.path, join(agentDir, "subagents/main-1/2_old001.jsonl"));
		assert.deepEqual(child.runs, ["Follow up"]);
		await assert.rejects(h.call("agent_send", { id: "zzz999", message: "hi" }), /Unknown agent "zzz999"/);
	} finally { await rm(agentDir, { recursive: true, force: true }); }
});

test("after /reload, interrupted agents resume without asking", () => withAgentDir(fixture, async (agentDir, paths) => {
	let asked = false;
	const h = harness({ entries: mainEntries, hasUI: true, deps: { agentDir: async () => agentDir }, select: async () => { asked = true; return "Leave stopped"; } });
	await h.handlers.get("session_start")({ reason: "reload" }, h.ctx);
	await settle();
	assert.equal(asked, false);
	assert.deepEqual(h.started.sort(), ["que01", "run01"]);
	assert.equal(h.children.get("run01").options.path, paths.run01);
	assert.ok(h.messages.some(({ message }) => message.customType === "agent-ask"), "the open question goes back to the parent");
	assert.match(h.notices.at(-1)[0], /Resumed 3 agents after reload/);
}));
