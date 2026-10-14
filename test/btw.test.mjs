import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { registerBtw } from "../extensions/btw.ts";
import { FileGuard, needsApproval, Redactor, snapshot } from "../extensions/btw/core.ts";
import { runWorker } from "../extensions/btw/worker.ts";

const user = (text) => ({ role: "user", content: text, timestamp: 1 });
const turn = (id) => ({ role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: {} }], timestamp: 2 });
const result = (id) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "ok" }] });
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function harness(worker) {
	const handlers = new Map();
	const notices = [], messages = [], widgets = [];
	let command;
	let entries = [{ id: "origin", type: "message", message: user("Original context") }];
	let sessionId = "session";
	const ctx = {
		cwd: process.cwd(), mode: "tui", hasUI: true, model: { provider: "test", id: "test" },
		getSystemPrompt: () => "Main instructions",
		sessionManager: {
			getSessionId: () => sessionId, getLeafId: () => entries.at(-1)?.id ?? null,
			getBranch: () => entries, buildSessionProjection: () => ({ messages: entries.map((entry) => entry.message) }),
		},
		ui: { notify: (...args) => notices.push(args), setWidget: (...args) => widgets.push(args) },
	};
	const pi = {
		on: (name, handler) => handlers.set(name, handler),
		registerCommand: (_name, options) => { command = options.handler; },
		sendMessage: (...args) => messages.push(args),
		getAllTools: () => [],
	};
	registerBtw(pi, worker);
	return { ctx, notices, messages, widgets, handlers, command: (args) => command(args, ctx), setBranch: (branch) => { entries = branch; }, setSession: (id) => { sessionId = id; } };
}

test("snapshot is detached, strips old tool declarations, and excludes incomplete tool batches", () => {
	const history = [{ role: "system", toolsAdded: [{ name: "bash" }] }, user("context"), turn("a"), result("a"), turn("b")];
	const copy = snapshot(history);
	assert.equal(copy.length, 3);
	copy[0].content = "changed";
	assert.equal(history[1].content, "context");
	assert.equal(snapshot([user("context"), turn("a"), result("a"), turn("b"), result("b")]).length, 5);
	assert.throws(() => snapshot([result("orphan")]), /orphaned/);
});

test("/btw returns before work finishes, has one job, and reports without waking the main agent", async () => {
	const pending = deferred();
	let options;
	const h = harness(async (value) => { options = value; value.onActivity("read"); return pending.promise; });
	await h.command("Explain this decision");
	assert.equal(h.messages.length, 0);
	assert.equal(options.messages[0].content, "Original context");
	await h.command("Second job");
	assert.match(h.notices.at(-1)[0], /already running/);
	h.setBranch([{ id: "origin", message: user("new value") }, { id: "later", message: user("later") }]);
	assert.equal(options.messages[0].content, "Original context");
	const component = h.widgets.at(-1)[1](null, { fg: (_color, text) => text });
	assert.equal(component.render(8).length, 2);
	assert.ok(component.render(8).every((line) => visibleWidth(line) <= 8));
	pending.resolve("Here is the answer");
	await tick();
	assert.equal(h.messages.length, 1);
	assert.match(h.messages[0][0].content, /Here is the answer/);
	assert.deepEqual(h.messages[0][1], { triggerTurn: false });
	assert.deepEqual(h.widgets.at(-1), ["btw", undefined]);
	const widgetCount = h.widgets.length;
	options.onActivity("Late progress");
	assert.equal(h.widgets.length, widgetCount);
});

test("cancellation reports completed actions and lifecycle changes do not leak to a new branch", async () => {
	const h = harness(async (options) => {
		options.onEvidence("Completed: Linear update");
		await new Promise((done) => options.signal.addEventListener("abort", done, { once: true }));
		throw new Error("Aborted");
	});
	await h.command("Update Linear");
	await h.command("cancel");
	await tick();
	assert.match(h.messages[0][0].content, /cancelled/);
	assert.match(h.messages[0][0].content, /Completed: Linear update/);
	assert.deepEqual(h.widgets.at(-1), ["btw", undefined]);

	const pending = deferred();
	const other = harness(async () => pending.promise);
	await other.command("Question");
	other.setSession("different");
	pending.resolve("Not for this session");
	await tick();
	assert.equal(other.messages.length, 0);

	const switching = harness(async (options) => {
		await new Promise((done) => options.signal.addEventListener("abort", done, { once: true }));
		return "Stopped";
	});
	await switching.command("Question");
	await switching.handlers.get("session_before_tree")();
	assert.match(switching.messages[0][0].content, /cancelled/);
});

test("failed side jobs clear their preview too", async () => {
	const h = harness(async () => { throw new Error("Synthetic failure"); });
	await h.command("Question");
	await tick();
	assert.match(h.messages[0][0].content, /failed/);
	assert.deepEqual(h.widgets.at(-1), ["btw", undefined]);
});

test("redaction protects environment values, request credentials, and control characters", () => {
	const redactor = new Redactor();
	redactor.observe("API_KEY=synthetic-secret\nexport PASSWORD='another-secret'");
	redactor.observe("Use sk-example-credential");
	assert.equal(redactor.clean("synthetic-secret another-secret sk-example-credential\x1b[31m\x07"), "[redacted] [redacted] [redacted]");
	assert.equal(needsApproval("mcp__anything__update"), true);
	assert.equal(needsApproval("mcp__anything__read", true), false);
	assert.equal(needsApproval("bash", true), true);
	assert.equal(needsApproval("edit"), false);
	assert.equal(needsApproval("codemode"), false);
});

test("file edits reject stale content, conflicts, unapproved Git edits, and cancellation", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "btw-files-"));
	const outside = await mkdtemp(join(tmpdir(), "btw-outside-"));
	try {
		const path = join(cwd, ".env");
		await writeFile(path, "LOG_LEVEL=info\nAPI_KEY=synthetic-secret\n");
		const main = { touched: new Set(), opaque: new Set(), epoch: 0 };
		const abort = new AbortController();
		const redactor = new Redactor();
		const guard = new FileGuard(abort.signal, main, redactor, async () => false);
		await guard.read(path);
		main.opaque.add("bash");
		await assert.rejects(guard.write(path, "LOG_LEVEL=debug\n"), /conflicts/);
		main.opaque.clear(); main.epoch++;
		await assert.rejects(guard.write(path, "LOG_LEVEL=debug\n"), /stale/i);
		main.epoch = 0;
		main.touched.add(await realpath(path));
		await assert.rejects(guard.write(path, "LOG_LEVEL=debug\n"), /conflicts/);
		main.touched.clear();
		await writeFile(path, "LOG_LEVEL=warn\n");
		await guard.read(path); // rereading cannot erase a conflict baseline
		await assert.rejects(guard.write(path, "LOG_LEVEL=debug\n"), /stale/i);
		await writeFile(path, "LOG_LEVEL=info\nAPI_KEY=synthetic-secret\n");
		await guard.write(path, "LOG_LEVEL=debug\nAPI_KEY=synthetic-secret\n");
		assert.equal(guard.changed.has(await realpath(path)), true);
		assert.equal(redactor.clean("synthetic-secret"), "[redacted]");
		await symlink(outside, join(cwd, "alias"));
		await guard.write(join(cwd, "alias/new.env"), "X=1");
		assert.equal(await readFile(join(outside, "new.env"), "utf8"), "X=1");
		await guard.write(join(cwd, "new-directory/note.md"), "New note");
		await mkdir(join(cwd, ".git"));
		await assert.rejects(guard.write(join(cwd, ".git/config"), "x"), /require approval/);
		abort.abort();
		await assert.rejects(guard.write(path, "LOG_LEVEL=trace"), /abort/i);
	} finally { await rm(cwd, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

// A Pi host is an optional peer; use PI_BTW_TEST_SDK=/path/to/pi/dist/index.js to run the actual SDK integration check.
test("actual SDK worker forks context, uses parent streaming, and edits through the native queue", { skip: !process.env.PI_BTW_TEST_SDK }, async () => {
	const sdk = await import(process.env.PI_BTW_TEST_SDK);
	const ai = await import(new URL("../node_modules/@earendil-works/pi-ai/dist/index.js", process.env.PI_BTW_TEST_SDK.startsWith("file:") ? process.env.PI_BTW_TEST_SDK : `file://${process.env.PI_BTW_TEST_SDK}`));
	const cwd = await mkdtemp(join(tmpdir(), "btw-sdk-"));
	try {
		const runtime = await sdk.ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false });
		await runtime.setRuntimeApiKey("openai", "synthetic-test-key");
		const model = runtime.getModels("openai").find((model) => model.api === "openai-responses");
		assert.ok(model);
		await writeFile(join(cwd, ".env"), "LOG_LEVEL=info\nAPI_KEY=synthetic-secret\n");
		await mkdir(join(cwd, ".git"));
		await writeFile(join(cwd, ".git/config"), "Initial Git metadata");
		let calls = 0, shutdowns = 0;
		const evidence = [], previews = [], approvals = [], external = [];
		const selections = ["Allow once", "Deny", "Allow once", "Allow this tool for this run", "Allow this tool for this run", "Allow all tools for this run", "Deny", "Deny"];
		const call = (name, id, args) => [{ type: "toolCall", id, name, arguments: args }];
		let steps = [
			call("read", "read", { path: ".env" }),
			call("edit", "edit", { path: ".env", edits: [{ oldText: "LOG_LEVEL=info", newText: "LOG_LEVEL=debug" }] }),
			call("mcp__tickets__list_items", "lookup", {}),
			call("codemode", "nested", { code: 'text(await tools.mcp__tickets__save_item({body:"done"}));' }),
			call("bash", "denied", { command: "touch should-not-exist" }),
			call("bash", "once", { command: "printf once" }),
			call("bash", "all", { command: "printf all" }),
			call("bash", "automatic", { command: "printf automatic" }),
			call("codemode", "nested-shell", { code: 'text(await tools.bash({command:"printf nested"}));' }),
			call("mcp__tickets__save_item", "still-confirm", { body: "still-confirm" }),
			call("mcp__tickets__save_item", "same-tool", { body: "same-tool" }),
			call("mcp__tickets__save_other", "trust-all", { body: "trust-all" }),
			call("mcp__tickets__save_other", "all-granted", { body: "automatic-after-all" }),
			call("read", "git-read", { path: ".git/config" }),
			call("edit", "git-edit", { path: ".git/config", edits: [{ oldText: "Initial Git metadata", newText: "Edited Git metadata" }] }),
			[{ type: "text", text: "Updated LOG_LEVEL. synthetic-secret" }],
		];
		const ctx = {
			cwd, model, thinkingLevel: "off", hasUI: true, isProjectTrusted: () => false,
			ui: {
				confirm: async () => { throw new Error("All approvals should use the shared menu"); },
				select: async (title, choices, dialogOptions) => {
					approvals.push(title.split("\n")[0]);
					assert.match(title, /Git commands/);
					assert.deepEqual(choices, ["Allow once", "Allow this tool for this run", "Allow all tools for this run", "Deny"]);
					assert.equal(dialogOptions.signal, options.signal);
					return selections.shift();
				},
			},
			modelRegistry: {
				hasConfiguredAuth: () => true,
				isUsingOAuth: () => false,
				getProvider: () => runtime.getProvider(model.provider),
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "synthetic-test-key" }),
				streamSimple: (_model, context) => {
					calls++;
					assert.match(JSON.stringify(context.messages), /Inherited decision/);
					const content = steps[calls - 1];
					const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id, stopReason: calls < steps.length ? "toolUse" : "stop", timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
					const stream = ai.createAssistantMessageEventStream();
					stream.push({ type: "done", reason: message.stopReason, message }); stream.end(); return stream;
				},
			},
		};
		const redactor = new Redactor();
		const options = {
			pi: { getMcpServers: () => [], getSettings: () => ({}), getAllTools: () => [], getCommands: () => [] }, ctx, request: "Update the environment file to enable debug logging",
			messages: [user("Inherited decision")], systemPrompt: "Main instructions <tools>bash</tools>",
			signal: new AbortController().signal, main: { touched: new Set(), opaque: new Set(), epoch: 0 }, redactor,
			onActivity: (value) => previews.push(value), onEvidence: (value) => evidence.push(value),
		};
		const host = { ...sdk, getAgentDir: () => cwd, ModelRuntime: { create: async () => runtime },
			createMcpExtension: () => (pi) => {
				pi.on("session_shutdown", () => { shutdowns++; });
				for (const [name, readOnlyHint] of [["list_items", true], ["save_item", false], ["save_other", false]]) pi.registerTool({
					name: `mcp__tickets__${name}`, label: name, description: name,
					parameters: Type.Object(readOnlyHint ? {} : { body: Type.String() }),
					annotations: { readOnlyHint },
					execute: async (_id, args) => {
						if (!readOnlyHint) external.push(args.body);
						return { content: [{ type: "text", text: "ok" }], details: undefined };
					},
				});
			},
			createAgentSession: (options) => sdk.createAgentSession({ ...options, modelRuntime: runtime, agentDir: cwd }),
		};
		const answer = await runWorker(options, host);
		assert.equal(calls, steps.length);
		assert.equal(shutdowns, 1);
		assert.ok(previews.includes("mcp__tickets__save_item"));
		assert.deepEqual(external, ["done", "still-confirm", "same-tool", "trust-all", "automatic-after-all"]);
		assert.deepEqual(approvals, ["Allow /btw mcp__tickets__save_item?", "Allow /btw bash?", "Allow /btw bash?", "Allow /btw bash?", "Allow /btw mcp__tickets__save_item?", "Allow /btw mcp__tickets__save_other?"]);
		assert.equal(await readFile(join(cwd, ".git/config"), "utf8"), "Edited Git metadata");
		await assert.rejects(readFile(join(cwd, "should-not-exist")), { code: "ENOENT" });
		assert.ok(evidence.includes("Completed: mcp__tickets__save_item"));
		assert.match(await readFile(join(cwd, ".env"), "utf8"), /LOG_LEVEL=debug/);
		assert.match(redactor.clean(answer), /\[redacted\]/);
		assert.ok(evidence.includes("Changed file: .env"));
		calls = 0;
		steps = [call("bash", "fresh", { command: "touch should-not-exist" }), call("mcp__tickets__save_item", "fresh-plugin", { body: "must-not-execute" }), [{ type: "text", text: "Fresh run" }]];
		await runWorker(options, host);
		assert.equal(selections.length, 0); // The new run asks again instead of inheriting allow-all.
		assert.equal(shutdowns, 2);
		assert.ok(!external.includes("must-not-execute"));
		await assert.rejects(readFile(join(cwd, "should-not-exist")), { code: "ENOENT" });
	} finally { await rm(cwd, { recursive: true, force: true }); }
});
