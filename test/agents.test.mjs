import assert from "node:assert/strict";
import test from "node:test";
import { MAX_RUNNING } from "../extensions/agents.ts";
import { harness, ids, text, tick } from "./agents-harness.mjs";

test("an agent runs in the background and its result wakes the parent", async () => {
	const h = harness();
	const result = await h.call("agent_spawn", { tasks: [{ task: "Find the auth code" }] });
	const [id] = ids(result);
	assert.equal(result.details.agents[0].state, "running");
	assert.equal(result.details.groupId, undefined);
	const child = h.children.get(id);
	assert.deepEqual(child.runs, ["Find the auth code"]);
	assert.deepEqual(child.options.model, { provider: "test", id: "main" });
	assert.equal(child.options.thinking, "high");
	assert.deepEqual(child.options.start.spec, { task: "Find the auth code", model: "test/main", thinking: "high", cwd: process.cwd(), timeout: 30 });
	assert.equal(h.messages.length, 0);
	await child.finish("Found it in src/auth.ts");
	assert.equal(h.messages.length, 1);
	const [{ message, options }] = h.messages;
	assert.equal(message.customType, "agent-result");
	assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
	assert.match(message.content, new RegExp(`Agent ${id} done`));
	assert.match(message.content, /Found it in src\/auth\.ts/);
	assert.match(message.content, /Transcript: \/tmp\/agents-test\/main-1\//);
	assert.equal(message.details.agents[0].endId, `end-${id}-1`);
	assert.deepEqual(child.ends, ["done"]);
	assert.ok(child.disposed);
});

test("a group reports once with every member; all-stopped groups and stopped agents stay silent", async () => {
	const h = harness();
	const result = await h.call("agent_spawn", { tasks: [{ task: "a" }, { task: "b" }, { task: "c" }] });
	assert.ok(result.details.groupId);
	const [a, b, c] = ids(result);
	await h.children.get(a).finish("A done");
	await h.children.get(b).finish("", "error", "provider exploded");
	assert.equal(h.messages.length, 0);
	assert.match(text(await h.call("agent_stop", { ids: [c] })), new RegExp(`Stopped ${c}`));
	assert.equal(h.messages.length, 1);
	const { content, details } = h.messages[0].message;
	assert.match(content, /^3 agents finished \(1 done, 1 failed, 1 stopped\)/);
	assert.match(content, /Error: provider exploded/);
	assert.deepEqual(details.agents.map((agent) => agent.state), ["done", "failed", "stopped"]);
	assert.ok(h.children.get(c).aborted);

	await h.call("agent_spawn", { tasks: [{ task: "d" }, { task: "e" }] });
	await h.call("agent_spawn", { tasks: [{ task: "f" }] });
	assert.match(text(await h.call("agent_stop", {})), /Stopped .*\nStopped .*\nStopped /);
	assert.equal(h.messages.length, 1);
	assert.match(text(await h.call("agent_stop", { ids: [a] })), /had already finished \(done\)/);
	assert.equal(text(await h.call("agent_stop", {})), "No agents are running.");
});

test("agent_send answers questions, redirects, and resumes finished agents", async () => {
	const h = harness();
	const [id] = ids(await h.call("agent_spawn", { tasks: [{ task: "Build it" }] }));
	const child = h.children.get(id);
	const answer = child.options.hooks.ask("Which file should I edit?");
	await tick();
	const [{ message, options }] = h.messages;
	assert.equal(message.customType, "agent-ask");
	assert.match(message.content, /Which file should I edit\?/);
	assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
	assert.match(text(await h.call("agent_status", {})), /asking .*asks: "Which file should I edit\?"/);
	assert.match(text(await h.call("agent_send", { id, message: "Edit a.txt" })), /Answered/);
	assert.equal(await answer, "Edit a.txt");
	assert.match(text(await h.call("agent_send", { id, message: "Also check b.txt" })), /after its current step/);
	assert.deepEqual(child.steers, ["Also check b.txt"]);
	await child.finish("Done");
	assert.match(text(await h.call("agent_send", { id, message: "Now add tests" })), new RegExp(`Resumed ${id}`));
	const resumed = h.children.get(id);
	assert.notEqual(resumed, child);
	assert.equal(resumed.options.path, `/tmp/agents-test/main-1/${id}.jsonl`);
	assert.deepEqual(resumed.runs, ["Now add tests"]);
	await resumed.finish("Tests added");
	assert.equal(h.messages.at(-1).message.details.agents[0].endId, `end-${id}-1`);
	await assert.rejects(h.call("agent_send", { id: "nope", message: "hi" }), new RegExp(`Unknown agent "nope". Your agents: ${id}`));
});

test(`at most ${MAX_RUNNING} agents run; queued agents start as slots free up`, async () => {
	const h = harness();
	const result = await h.call("agent_spawn", { tasks: Array.from({ length: MAX_RUNNING + 1 }, (_, i) => ({ task: `task ${i}` })) });
	const states = result.details.agents.map((agent) => agent.state);
	assert.equal(states.filter((state) => state === "running").length, MAX_RUNNING);
	const last = ids(result).at(-1);
	assert.equal(states.at(-1), "queued");
	assert.match(text(await h.call("agent_send", { id: last, message: "Use the fast path" })), /has not started yet/);
	assert.equal(h.children.has(last), false);
	await h.children.get(ids(result)[0]).finish("first");
	assert.deepEqual(h.children.get(last).runs, [`task ${MAX_RUNNING}\n\nUse the fast path`]);
});

test("spawn validation rejects the whole call; overrides and forks are applied", async () => {
	const h = harness();
	await assert.rejects(h.call("agent_spawn", { tasks: [
		{ task: "a", model: "test/cheap" }, { task: "b", model: "nope" }, { task: "c", model: "other/noauth" },
		{ task: "d", tools: ["read", "teleport"] }, { task: "e", thinking: "huge" }, { task: "f", cwd: "/does/not/exist" },
		{ task: "g", tools: ["agent_spawn"] }, { task: "h", tools: ["read", "observe_ui", "computer_use_enable"] },
	] }), (error) => {
		assert.match(error.message, /Task 2: unknown model "nope"; use provider\/model-id, for example test\/main/);
		assert.match(error.message, /Task 3: no authentication configured for other\/noauth/);
		assert.match(error.message, /Task 4: unknown tools: teleport/);
		assert.match(error.message, /Task 5: thinking must be one of/);
		assert.match(error.message, /Task 6: cwd is not a directory/);
		assert.match(error.message, /Task 7: unknown tools: agent_spawn/);
		assert.match(error.message, /Task 8: agents can't use computer-use tools: observe_ui, computer_use_enable/);
		return true;
	});
	assert.equal(h.children.size, 0);
	const [cheap] = ids(await h.call("agent_spawn", { tasks: [{ task: "a", model: "test/cheap", thinking: "low", tools: ["read"] }] }));
	const options = h.children.get(cheap).options;
	assert.deepEqual(options.model, { provider: "test", id: "cheap" });
	assert.equal(options.thinking, "low");
	assert.equal(options.fork, undefined);
	const [forked] = ids(await h.call("agent_spawn", { tasks: [{ task: "b", context: "fork" }] }));
	assert.deepEqual(h.children.get(forked).options.fork, { messages: [{ role: "user", content: "main context", timestamp: 1 }], systemPrompt: "Main prompt" });
});

test("agent_status lists agents and shows one agent's details", async () => {
	const h = harness();
	const [id] = ids(await h.call("agent_spawn", { tasks: [{ task: "Map the API\nwith details" }] }));
	h.children.get(id).options.hooks.onTool("read", { path: "src/api.ts" });
	assert.match(text(await h.call("agent_status", {})), new RegExp(`^${id} running · \\d+s · 0 tokens — Map the API$`));
	const detail = text(await h.call("agent_status", { id }));
	assert.match(detail, /Model: test\/main · thinking high/);
	assert.match(detail, /Transcript: \/tmp\/agents-test\/main-1\//);
	assert.match(detail, /Activity: read src\/api\.ts/);
	await assert.rejects(h.call("agent_status", { id: "zzz" }), /Unknown agent "zzz"/);
});
