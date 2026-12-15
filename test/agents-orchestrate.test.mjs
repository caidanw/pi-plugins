import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import test from "node:test";
import { orchestrateMessage } from "../extensions/agents/orchestrate.ts";
import { registerAgentsUi } from "../extensions/agents/ui.ts";
import { harness, ids, text, tick } from "./agents-harness.mjs";

function setup() {
	const commands = new Map(), sent = [], notices = [];
	const pi = {
		registerMessageRenderer() {}, on() {},
		registerCommand: (name, options) => commands.set(name, options),
		getCommands: () => { throw new Error("Action methods cannot be called during extension loading."); },
		sendMessage: (message, options) => sent.push({ message, options }),
	};
	const ctx = { mode: "tui", isIdle: () => true, ui: { notify: (...args) => notices.push(args) } };
	registerAgentsUi(pi, { main: { children: [] }, agents: new Map(), listeners: new Set(), context: () => ctx });
	return { commands, sent, notices, ctx };
}

test("/orchestrate <goal> posts one compact message asking the main session to brief and start an orchestrator", async () => {
	const s = setup();
	assert.ok(s.commands.has("agents") && s.commands.has("orchestrate"), "registered by the agents extension, next to /agents");
	assert.equal(s.commands.get("orchestrate").description, "Hand a multi-part job to an orchestrator agent");
	await s.commands.get("orchestrate").handler("  build a tiny calculator in /tmp/calc  ", s.ctx);
	assert.equal(s.sent.length, 1);
	const [{ message, options }] = s.sent;
	assert.equal(message.customType, "agent-orchestrate");
	assert.deepEqual(message.details, { goal: "build a tiny calculator in /tmp/calc" });
	assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" }, "starts a turn when idle, queues behind work when busy");
	assert.match(message.content, /Goal: build a tiny calculator in \/tmp\/calc/);
	assert.match(message.content, /Call `agent_orchestrate` with that brief/);
	assert.doesNotMatch(message.content, /\{\{|orchestrator\.md/, "placeholders filled; the playbook stays out of the main session");
});

test("/orchestrate with no goal shows usage and sends nothing", async () => {
	const s = setup();
	await s.commands.get("orchestrate").handler("   ", s.ctx);
	assert.equal(s.sent.length, 0);
	assert.match(s.notices[0][0], /^Usage: \/orchestrate <goal>/);
});

test("/agents orchestrate <goal> reaches the same handler, for when another extension owns /orchestrate", async () => {
	const s = setup();
	await s.commands.get("agents").handler("orchestrate build it", s.ctx);
	assert.match(s.sent[0].message.content, /Goal: build it/);
});

test("edits to the command text apply on the next run, without a restart", async () => {
	const dir = `${await mkdtemp(join(tmpdir(), "orchestrate-"))}/`;
	try {
		await writeFile(`${dir}command.md`, "v1 {{goal}} {{tool}}");
		assert.equal(await orchestrateMessage("g", dir), "v1 g agent_orchestrate");
		await writeFile(`${dir}command.md`, "v2 {{goal}}");
		assert.equal(await orchestrateMessage("g", dir), "v2 g");
	} finally { await rm(dir, { recursive: true, force: true }); }
});

test("agent_orchestrate starts an orchestrator on the main model with the playbook, the model list, and no limits", async () => {
	const h = harness();
	const result = await h.tools.get("agent_orchestrate").execute("c", { brief: "Build add.js and mul.js in /tmp/calc. Done when node test.js passes." }, undefined, undefined, h.ctx);
	await tick();
	const [id] = ids(result);
	assert.match(text(result), new RegExp(`^Started orchestrator ${id}\\. Its contract, if the job needs one, will be at `));
	assert.match(text(result), /final report is the only result that wakes you/);
	const { options } = h.children.get(id);
	const { spec } = options.start;
	assert.equal(spec.spawn, true);
	assert.equal(spec.maxRuns, 0);
	assert.equal(spec.timeout, 0);
	assert.equal(spec.model, "test/main");
	assert.equal(spec.thinking, "high");
	assert.equal(spec.noSkills, true, "a manager doesn't need the skills list");
	assert.deepEqual(spec.tools, ["read", "bash", "write"], "the orchestrator's tool set, limited to tools that exist (the fake Pi has no web tools yet)");
	const contract = spec.task.match(/^If the job needs a contract, write it to (\S+)\.$/m)?.[1];
	assert.match(contract, /^\/tmp\/agents-test\/subagents\/main-1\/contracts\/.+\.md$/, "contracts live beside the transcripts");
	assert.ok(existsSync(dirname(contract)));
	assert.match(text(result), new RegExp(`Its contract, if the job needs one, will be at ${contract.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
	const playbook = spec.task.match(/^Read and follow the playbook at (\S+) first\./)?.[1];
	assert.ok(playbook && isAbsolute(playbook) && existsSync(playbook), `playbook path ${playbook}`);
	assert.match(await readFile(playbook, "utf8"), /^# Orchestrator playbook/);
	assert.match(spec.task, /Build add\.js and mul\.js/);
	assert.match(spec.task, /Models you can give your agents \(pass as provider\/model-id\):\n- test: main, cheap$/, "only authenticated models are listed");
	assert.ok(!options.agentTools.some((tool) => tool.name === "agent_orchestrate"), "an orchestrator can't start another orchestrator");

	const orch = Object.fromEntries(options.agentTools.map((tool) => [tool.name, tool]));
	for (let i = 0; i < 4; i++) await orch.agent_spawn.execute("c", { tasks: Array.from({ length: 10 }, (_, j) => ({ task: `w${i}-${j}` })) }, undefined, undefined, {});
	assert.match(text(await orch.agent_status.execute("c", {}, undefined, undefined, {})).split("\n").length.toString(), /^40$/, "no run limit by default");
	assert.equal(h.messages.length, 0, "starting one wakes nobody");
	await rm("/tmp/agents-test", { recursive: true, force: true });
});

test("agent_orchestrate passes the main session's overrides through", async () => {
	const h = harness();
	const [id] = ids(await h.tools.get("agent_orchestrate").execute("c", { brief: "b", model: "test/cheap", thinking: "low", maxRuns: 5, timeout: 240 }, undefined, undefined, h.ctx));
	await tick();
	const { spec } = h.children.get(id).options.start;
	assert.deepEqual([spec.model, spec.thinking, spec.maxRuns, spec.timeout], ["test/cheap", "low", 5, 240]);
});

test("the real extension loads in Pi with /agents, /orchestrate, and agent_orchestrate", { skip: !process.env.PI_BTW_TEST_SDK }, async () => {
	const sdk = await import(process.env.PI_BTW_TEST_SDK);
	const cwd = await mkdtemp(join(tmpdir(), "agents-load-"));
	try {
		const settingsManager = sdk.SettingsManager.create(cwd, cwd);
		const extension = new URL("../extensions/agents.ts", import.meta.url).pathname;
		const loader = new sdk.DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, additionalExtensionPaths: [extension], noContextFiles: true });
		await loader.reload();
		const { extensions, errors } = loader.getExtensions();
		assert.deepEqual(errors, []);
		const agents = extensions.find((candidate) => candidate.path === extension);
		assert.ok(agents.commands.has("agents") && agents.commands.has("orchestrate"));
		assert.ok(agents.tools.has("agent_orchestrate") && agents.tools.has("agent_spawn"));
	} finally { await rm(cwd, { recursive: true, force: true }); }
});
