import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Redactor } from "../extensions/btw/core.ts";
import { runWorker } from "../extensions/btw/worker.ts";

test("OAuth-only Codex stays OAuth in the side SDK preflight", { skip: !process.env.PI_BTW_TEST_SDK }, async () => {
	const sdk = await import(process.env.PI_BTW_TEST_SDK);
	const ai = await import(new URL("../node_modules/@earendil-works/pi-ai/dist/index.js", `file://${process.env.PI_BTW_TEST_SDK}`));
	const cwd = await mkdtemp(join(tmpdir(), "btw-oauth-"));
	try {
		const authPath = join(cwd, "auth.json");
		const stored = { "openai-codex": { type: "oauth", access: "synthetic-oauth-access", refresh: "synthetic-refresh", expires: Date.now() + 3_600_000 } };
		await writeFile(authPath, JSON.stringify(stored));
		const parent = await sdk.ModelRuntime.create({ authPath, modelsPath: null });
		const child = await sdk.ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
		const model = parent.getModels("openai-codex")[0];
		assert.ok(model);
		const registry = new sdk.ModelRegistry(parent);
		assert.equal(registry.isUsingOAuth(model), true);
		let requests = 0;
		registry.streamSimple = (selected) => {
			requests++;
			assert.equal(selected.provider, "openai-codex");
			const stream = ai.createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: {
				role: "assistant", content: [{ type: "text", text: "OAuth side answer" }],
				api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			} });
			stream.end();
			return stream;
		};
		const answer = await runWorker({
			pi: { getMcpServers: () => [], getSettings: () => ({}), getAllTools: () => [], getCommands: () => [] },
			ctx: { cwd, model, modelRegistry: registry, thinkingLevel: "off", hasUI: false, isProjectTrusted: () => false },
			request: "One-off question", messages: [], systemPrompt: "Test instructions", signal: new AbortController().signal,
			main: { touched: new Set(), opaque: new Set(), epoch: 0 }, redactor: new Redactor(), onActivity: () => {}, onEvidence: () => {},
		}, {
			...sdk, getAgentDir: () => cwd, ModelRuntime: { create: async () => child },
			createMcpExtension: () => sdk.createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) }),
			createAgentSession: (options) => sdk.createAgentSession({ ...options, agentDir: cwd }),
		});
		assert.equal(answer, "OAuth side answer");
		assert.equal(requests, 1);
		assert.equal(child.isUsingOAuth("openai-codex"), true);
		assert.equal(parent.isUsingOAuth("openai-codex"), true);
		assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), stored);
	} finally { await rm(cwd, { recursive: true, force: true }); }
});
