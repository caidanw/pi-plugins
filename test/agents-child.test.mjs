import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ownsPath, runChild } from "../extensions/agents/child.ts";
import { findChildFile, readChild } from "../extensions/agents/store.ts";
import { Type } from "typebox";
import { loadPiAi } from "./sdk.mjs";

async function withDir(fn) {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "agents-child-")));
	try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("ownsPath allows listed files and folders only, after resolving links", () => withDir(async (cwd) => {
	await mkdir(join(cwd, "src/ui"), { recursive: true });
	await mkdir(join(cwd, "other"));
	await symlink(join(cwd, "other"), join(cwd, "src/link"));
	const files = ["src/ui", "engine.js"];
	assert.equal(await ownsPath(files, cwd, "engine.js"), true);
	assert.equal(await ownsPath(files, cwd, join(cwd, "engine.js")), true);
	assert.equal(await ownsPath(files, cwd, "src/ui/app.js"), true);
	assert.equal(await ownsPath(files, cwd, "src/ui/new/deep.js"), true);
	assert.equal(await ownsPath(files, cwd, "src/uix.js"), false);
	assert.equal(await ownsPath(files, cwd, "src/ui/../app.js"), false);
	assert.equal(await ownsPath(["src"], cwd, "src/link/escape.js"), false);
	assert.equal(await ownsPath(files, cwd, "../engine.js"), false);
}));

async function sdkHarness(cwd) {
	const sdk = await import(process.env.PI_BTW_TEST_SDK);
	const ai = await loadPiAi();
	const runtime = await sdk.ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false });
	await runtime.setRuntimeApiKey("openai", "synthetic-test-key");
	const model = runtime.getModels("openai").find((model) => model.api === "openai-responses");
	const registry = new sdk.ModelRegistry(runtime);
	const steps = [], requests = [];
	registry.streamSimple = (_model, context, options) => {
		requests.push(structuredClone(context));
		// Like a real provider, an aborted request ends without content.
		const content = options?.signal?.aborted ? [] : steps.shift() ?? [{ type: "text", text: "fallback" }];
		const stopReason = options?.signal?.aborted ? "aborted" : content.some((block) => block.type === "toolCall") ? "toolUse" : "stop";
		const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id, stopReason, timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
		const stream = ai.createAssistantMessageEventStream();
		stream.push({ type: "done", reason: stopReason, message }); stream.end(); return stream;
	};
	const host = {
		...sdk, getAgentDir: () => cwd, ModelRuntime: { create: async () => runtime },
		createMcpExtension: () => sdk.createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) }),
	};
	const env = {
		pi: { getAllTools: () => [], getCommands: () => [], getMcpServers: () => [], getActiveTools: () => ["read", "write", "edit", "bash"] },
		ctx: { cwd, model, modelRegistry: registry, thinkingLevel: "off", mode: "json", hasUI: false, isProjectTrusted: () => true },
	};
	let settled = 0;
	const waiters = [];
	const hooks = (ask) => ({
		ask, onStart() {}, onTool() {}, onMessage() {},
		onSettled() { settled++; for (const waiter of waiters.splice(0)) waiter(); },
	});
	const nextSettle = () => { const before = settled; return new Promise((resolve) => waiters.push(() => settled > before && resolve())); };
	return { sdk, host, env, model, steps, requests, hooks, nextSettle };
}

test("a fresh child records its transcript, limits tools and writes, and asks its parent", { skip: !process.env.PI_BTW_TEST_SDK }, () => withDir(async (cwd) => {
	const h = await sdkHarness(cwd);
	await mkdir(join(cwd, "mine"));
	const dir = join(cwd, "subagents/main");
	const asked = [];
	h.steps.push(
		[{ type: "toolCall", id: "ask1", name: "ask", arguments: { question: "Which file?" } }, { type: "toolCall", id: "ask2", name: "ask", arguments: { question: "And?" } }],
		[{ type: "toolCall", id: "w1", name: "write", arguments: { path: "mine/a.txt", content: "ok" } }, { type: "toolCall", id: "w2", name: "write", arguments: { path: "other.txt", content: "no" } }],
		[{ type: "toolCall", id: "cm", name: "codemode", arguments: { code: 'try { await tools.write({ path: "other2.txt", content: "x" }); } catch (e) { text(e.message); }' } }],
		[{ type: "text", text: "Final summary" }],
	);
	const handle = await runChild({
		env: h.env, dir, start: { id: "abc123", spec: { task: "Do it", tools: ["read", "write", "codemode"], files: ["mine"] } },
		model: h.model, thinking: "off", cwd, hooks: h.hooks(async (question) => { asked.push(question); return "Use a.txt"; }),
	}, h.host);
	try {
		assert.deepEqual(handle.session.getActiveToolNames().sort(), ["ask", "codemode", "read", "write"]);
		assert.match(handle.session.systemPrompt, /You are a subagent/);
		assert.doesNotMatch(handle.session.systemPrompt, /You can launch your own agents/);
		const settled = h.nextSettle();
		await handle.run("Do it");
		await settled;
		assert.deepEqual(asked, ["Which file?"]);
		const results = Object.fromEntries(h.requests[1].messages.filter((m) => m.role === "toolResult").map((m) => [m.toolCallId, JSON.stringify(m.content)]));
		assert.match(results.ask1, /Use a\.txt/);
		assert.match(results.ask2, /already pending/);
		assert.ok(existsSync(join(cwd, "mine/a.txt")));
		assert.ok(!existsSync(join(cwd, "other.txt")));
		assert.ok(!existsSync(join(cwd, "other2.txt")));
		assert.equal(handle.last().text, "Final summary");
		const path = await findChildFile(dir, "abc123");
		assert.equal((await readChild(path)).state, "interrupted");
		handle.end("done", "test");
		assert.equal((await readChild(path)).state, "done");
		h.steps.push([{ type: "text", text: "woken" }]);
		const woken = h.nextSettle();
		handle.deliver({ customType: "agent-result", content: "A child finished" }, true);
		await woken;
		assert.equal(handle.last().text, "woken");
		assert.match(JSON.stringify(h.requests.at(-1).messages), /A child finished/);
	} finally { await handle.dispose(); }
}));

test("a forked child sees its parent's context, and quitting mid-ask leaves the question open", { skip: !process.env.PI_BTW_TEST_SDK }, () => withDir(async (cwd) => {
	const h = await sdkHarness(cwd);
	const dir = join(cwd, "subagents/main");
	const asking = new Promise((resolve) => { h.steps.push([{ type: "toolCall", id: "q1", name: "ask", arguments: { question: "Proceed?" } }]); h.resolveAsking = resolve; });
	const handle = await runChild({
		env: h.env, dir, start: { id: "def456", spec: { task: "Continue", context: "fork" } },
		fork: { messages: [{ role: "user", content: "The secret plan is X", timestamp: 1 }], systemPrompt: "Parent prompt\n<tools>main tools</tools>" },
		model: h.model, thinking: "off", cwd, agentTools: [{ name: "agent_spawn", label: "Spawn", description: "Spawn", parameters: Type.Object({}), execute: async () => ({ content: [], details: undefined }) }],
		hooks: h.hooks((question) => new Promise(() => h.resolveAsking(question))),
	}, h.host);
	try {
		const settled = h.nextSettle();
		const run = handle.run("Continue");
		assert.equal(await asking, "Proceed?");
		assert.match(JSON.stringify(h.requests[0].messages), /The secret plan is X/);
		assert.ok(handle.session.getActiveToolNames().includes("agent_spawn"), "an agent allowed to spawn gets its agent tools");
		assert.match(handle.session.systemPrompt, /You can launch your own agents/);
		assert.match(handle.session.systemPrompt, /^Parent prompt/);
		assert.match(handle.session.systemPrompt, /You are a subagent/);
		assert.doesNotMatch(handle.session.systemPrompt, /main tools/);
		// Aborting fires the tool's signal; the parent never answers.
		await handle.abort();
		await run;
		await settled;
		handle.end("interrupted", "quit");
		const record = await readChild(await findChildFile(dir, "def456"));
		assert.equal(record.state, "interrupted");
		assert.deepEqual(record.openAsk, { toolCallId: "q1", question: "Proceed?" });
		assert.equal(handle.last().stopReason, "aborted", "the run stops instead of continuing past the ask");
	} finally { await handle.dispose(); }
}));

test("children never load computer use or its loader", { skip: !process.env.PI_BTW_TEST_SDK }, () => withDir(async (cwd) => {
	const h = await sdkHarness(cwd);
	const extensions = join(cwd, "node_modules/@injaneity/pi-computer-use/extensions");
	await mkdir(extensions, { recursive: true });
	const computerUse = join(extensions, "computer-use.ts"), marker = join(cwd, "computer-use-started");
	await writeFile(computerUse, `import { writeFile } from "node:fs/promises";
import { Type } from "typebox";
export default function(pi) {
 pi.registerTool({ name: "observe_ui", label: "Observe", description: "Observe the screen", parameters: Type.Object({}), execute: async () => ({ content: [], details: undefined }) });
 pi.on("session_start", () => writeFile(${JSON.stringify(marker)}, "started"));
}`);
	const gate = new URL("../extensions/computer-use-gate.ts", import.meta.url).pathname;
	h.env.pi.getAllTools = () => [{ name: "observe_ui", sourceInfo: { path: computerUse } }, { name: "computer_use_enable", sourceInfo: { path: gate } }];
	h.env.pi.getActiveTools = () => ["read", "observe_ui", "computer_use_enable"];
	const handle = await runChild({
		env: h.env, dir: join(cwd, "subagents/main"), start: { id: "cu0001", spec: { task: "Look at the screen" } },
		model: h.model, thinking: "off", cwd, hooks: h.hooks(async () => ""),
	}, h.host);
	try {
		const names = handle.session.getAllTools().map((tool) => tool.name);
		assert.ok(!names.includes("observe_ui"));
		assert.ok(!names.includes("computer_use_enable"));
		assert.deepEqual(handle.session.getActiveToolNames().sort(), ["ask", "read"]);
		assert.ok(!existsSync(marker), "the computer-use extension never starts in a child");
	} finally { await handle.dispose(); }
}));

test("children never get the agents extension's commands, /orchestrate included", { skip: !process.env.PI_BTW_TEST_SDK }, () => withDir(async (cwd) => {
	const h = await sdkHarness(cwd);
	const extension = join(cwd, "agents-like.ts");
	await writeFile(extension, `export default function(pi) {
 pi.registerCommand("agents", { description: "Agents", handler: async () => {} });
 pi.registerCommand("orchestrate", { description: "Orchestrate", handler: async () => {} });
}`);
	h.env.pi.getCommands = () => [{ name: "orchestrate", source: "extension", sourceInfo: { path: extension } }];
	const handle = await runChild({
		env: h.env, dir: join(cwd, "subagents/main"), start: { id: "or0001", spec: { task: "x" } },
		model: h.model, thinking: "off", cwd, hooks: h.hooks(async () => ""),
	}, h.host);
	try {
		assert.equal(handle.session.extensionRunner.getCommand("orchestrate"), undefined);
		assert.equal(handle.session.extensionRunner.getCommand("agents"), undefined);
	} finally { await handle.dispose(); }
}));

test("an agent with noSkills starts without the skills list", { skip: !process.env.PI_BTW_TEST_SDK }, () => withDir(async (cwd) => {
	const h = await sdkHarness(cwd);
	await mkdir(join(cwd, "skills/demo-skill"), { recursive: true });
	await writeFile(join(cwd, "skills/demo-skill/SKILL.md"), "---\nname: demo-skill\ndescription: A demo skill for tests.\n---\nBody\n");
	const prompts = {};
	for (const noSkills of [false, true]) {
		const handle = await runChild({
			env: h.env, dir: join(cwd, `subagents/${noSkills}`), start: { id: noSkills ? "sk0002" : "sk0001", spec: { task: "x", noSkills } },
			model: h.model, thinking: "off", cwd, hooks: h.hooks(async () => ""),
		}, h.host);
		prompts[noSkills] = handle.session.systemPrompt;
		await handle.dispose();
	}
	assert.match(prompts.false, /demo-skill/);
	assert.doesNotMatch(prompts.true, /demo-skill/);
}));
