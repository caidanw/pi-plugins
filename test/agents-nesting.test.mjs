import assert from "node:assert/strict";
import test from "node:test";
import { GRACE_MS, MAX_RUNNING } from "../extensions/agents/index.ts";
import { harness, ids, text, tick } from "./agents-harness.mjs";

/** Spawns an orchestrator and returns a caller for its own agent tools. */
async function orchestrator(h, extra = {}) {
	const [id] = ids(await h.call("agent_spawn", { tasks: [{ task: "Orchestrate the build", spawn: true, ...extra }] }));
	const child = h.children.get(id);
	const tools = new Map(child.options.agentTools.map((tool) => [tool.name, tool]));
	const call = async (name, params) => {
		const result = await tools.get(name).execute("call", params, undefined, undefined, { cwd: "/elsewhere" });
		await tick();
		return result;
	};
	return { id, child, tools, call };
}

test("an agent allowed to spawn gets scoped tools, and its agents cannot spawn", async () => {
	const h = harness();
	const orch = await orchestrator(h, { maxRuns: 5 });
	assert.deepEqual([...orch.tools.keys()], ["agent_spawn", "agent_send", "agent_stop", "agent_status"]);
	assert.equal(orch.tools.get("agent_spawn").parameters.properties.tasks.items.properties.spawn, undefined);
	assert.ok(h.tools.get("agent_spawn").parameters.properties.tasks.items.properties.spawn);
	const workers = ids(await orch.call("agent_spawn", { tasks: [{ task: "engine.js", model: "test/cheap", files: ["engine.js"] }, { task: "app.js" }] }));
	for (const id of workers) {
		const { options } = h.children.get(id);
		assert.equal(options.agentTools, undefined);
		assert.equal(options.start.parentId, orch.id);
	}
	assert.equal(h.children.get(workers[1]).options.thinking, "high");
	await assert.rejects(orch.call("agent_spawn", { tasks: [{ task: "x", spawn: true }] }), /only the main session can create agents that spawn/);
	const listing = text(await h.call("agent_status", {}));
	assert.match(listing, new RegExp(`^${orch.id} running.*\\n  ${workers[0]} running.*engine\\.js\\n  ${workers[1]} running`));
	await assert.rejects(h.call("agent_send", { id: workers[0], message: "hi" }), new RegExp(`Unknown agent "${workers[0]}". Your agents: ${orch.id}`));
	assert.match(text(await orch.call("agent_status", {})), new RegExp(`^${workers[0]} running`));
});

test("an orchestrator waits for its agents, and their results reach it, not the main session", async () => {
	const h = harness();
	const orch = await orchestrator(h);
	const workers = ids(await orch.call("agent_spawn", { tasks: [{ task: "a" }, { task: "b" }] }));
	await orch.child.finish("Launched two builders");
	assert.match(text(await h.call("agent_status", {})), new RegExp(`^${orch.id} waiting`));
	const question = h.children.get(workers[0]).options.hooks.ask("Which DOM id?");
	await tick();
	assert.equal(orch.child.delivered.at(-1).message.customType, "agent-ask");
	assert.equal(orch.child.delivered.at(-1).wake, true);
	await orch.call("agent_send", { id: workers[0], message: "#display" });
	assert.equal(await question, "#display");
	await h.children.get(workers[0]).finish("engine done");
	await h.children.get(workers[1]).finish("app done");
	const report = orch.child.delivered.at(-1);
	assert.equal(report.message.customType, "agent-result");
	assert.match(report.message.content, /^2 agents finished \(2 done\)/);
	assert.equal(report.wake, true);
	assert.equal(h.messages.length, 0, "nothing reaches the main session yet");
	orch.child.options.hooks.onStart();
	await orch.child.finish("Final report: all pieces verified");
	assert.equal(h.messages.length, 1);
	assert.match(h.messages[0].message.content, /Final report: all pieces verified/);
});

test("stopping an orchestrator stops its agents silently", async () => {
	const h = harness();
	const orch = await orchestrator(h);
	const workers = ids(await orch.call("agent_spawn", { tasks: [{ task: "a" }, { task: "b" }] }));
	await h.call("agent_stop", { ids: [orch.id] });
	for (const id of workers) {
		assert.ok(h.children.get(id).aborted);
		assert.deepEqual(h.children.get(id).ends, ["stopped"]);
	}
	assert.deepEqual(orch.child.ends, ["stopped"]);
	assert.equal(orch.child.delivered.length, 0);
	assert.equal(h.messages.length, 0);
});

test("maxRuns caps an orchestrator's launches and resumes", async () => {
	const h = harness();
	const orch = await orchestrator(h, { maxRuns: 2 });
	const [a] = ids(await orch.call("agent_spawn", { tasks: [{ task: "a" }] }));
	await assert.rejects(orch.call("agent_spawn", { tasks: [{ task: "b" }, { task: "c" }] }), /Run limit of 2 reached; finish your work and report/);
	await orch.call("agent_spawn", { tasks: [{ task: "b" }] });
	await h.children.get(a).finish("a done");
	await assert.rejects(orch.call("agent_send", { id: a, message: "fix it" }), /Run limit of 2 reached/);
});

test("waking a waiting orchestrator doesn't wait for a free slot", async () => {
	const h = harness();
	const orch = await orchestrator(h);
	const [worker] = ids(await orch.call("agent_spawn", { tasks: [{ task: "a" }] }));
	await orch.child.finish("waiting");
	const rest = await h.call("agent_spawn", { tasks: Array.from({ length: MAX_RUNNING - 1 }, (_, i) => ({ task: `t${i}` })) });
	assert.ok(rest.details.agents.every((agent) => agent.state === "running"), "a waiting agent doesn't hold a slot");
	await h.children.get(worker).finish("a done");
	assert.equal(orch.child.delivered.length, 1);
	assert.equal(orch.child.delivered[0].wake, true);
});

test("a timeout steers the agent to wrap up, then stops it after the grace period", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
	const h = harness();
	const [id] = ids(await h.call("agent_spawn", { tasks: [{ task: "slow", timeout: 1 }] }));
	const child = h.children.get(id);
	t.mock.timers.tick(30_000);
	const question = child.options.hooks.ask("Continue?");
	await tick();
	t.mock.timers.tick(10 * 60_000);
	assert.deepEqual(child.steers, [], "time spent asking doesn't count");
	await h.call("agent_send", { id, message: "yes" });
	await question;
	t.mock.timers.tick(29_000);
	assert.deepEqual(child.steers, []);
	t.mock.timers.tick(1_000);
	assert.match(child.steers[0], /^Time's up/);
	t.mock.timers.tick(GRACE_MS);
	await tick();
	assert.ok(child.aborted);
	assert.deepEqual(child.ends, ["timeout"]);
	assert.match(h.messages.at(-1).message.content, new RegExp(`Agent ${id} timeout`));
});

test("an agent that wraps up during the grace period ends as timed out with its summary", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
	const h = harness();
	const result = await h.call("agent_spawn", { tasks: [{ task: "slow", timeout: 1 }, { task: "unlimited", timeout: 0 }, { task: "default" }] });
	const [id, unlimited, fallback] = ids(result);
	assert.equal(result.details.agents[2].spec.timeout, 30);
	t.mock.timers.tick(60_000);
	assert.equal(h.children.get(id).steers.length, 1);
	await h.children.get(id).finish("Partial summary: engine done, UI not started");
	assert.deepEqual(h.children.get(id).ends, ["timeout"]);
	t.mock.timers.tick(GRACE_MS);
	await tick();
	assert.deepEqual(h.children.get(id).ends, ["timeout"], "the grace timer doesn't stop it twice");
	t.mock.timers.tick(60 * 60_000);
	assert.deepEqual(h.children.get(unlimited).steers, []);
	assert.equal(h.children.get(fallback).steers.length, 1);
	await h.children.get(unlimited).finish("u");
	await h.children.get(fallback).finish("f");
	assert.match(h.messages[0].message.content, /Partial summary: engine done/);
	assert.deepEqual(h.messages[0].message.details.agents.map((agent) => agent.state), ["timeout", "done", "timeout"]);
});
