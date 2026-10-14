import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Redactor } from "../extensions/btw/core.ts";
import { runWorker } from "../extensions/btw/worker.ts";

test("side agents load package and CLI plugins, including lazy web tools, but not /btw hooks", { skip: !process.env.PI_BTW_TEST_SDK }, async () => {
	const sdk = await import(process.env.PI_BTW_TEST_SDK);
	const ai = await import(new URL("../node_modules/@earendil-works/pi-ai/dist/index.js", `file://${process.env.PI_BTW_TEST_SDK}`));
	const cwd = await mkdtemp(join(tmpdir(), "btw-plugins-"));
	try {
		const pkg = join(cwd, "package");
		await mkdir(pkg);
		await mkdir(join(cwd, "extensions"));
		await mkdir(join(cwd, ".pi"));
		await writeFile(join(cwd, ".pi/settings.json"), JSON.stringify({ packages: ["../package"] }));
		const started = join(cwd, "web-started"), searched = join(cwd, "web-searched"), forbidden = join(cwd, "btw-started");
		const web = join(pkg, "web.ts"), extra = join(cwd, "cli-plugin.ts"), btw = join(cwd, "extensions/renamed-side-command.ts");
		await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "btw-test-plugins", type: "module", pi: { extensions: ["./web.ts"] } }));
		await writeFile(web, `import { writeFile } from "node:fs/promises";
import { Type } from "typebox";
export default function(pi) {
 pi.registerMcpServer("plugin-server", { url: "https://example.invalid/mcp", enabled: false });
 pi.on("session_start", () => writeFile(${JSON.stringify(started)}, "started"));
 pi.registerTool({ name: "web_enable", label: "Web", description: "Enable web research", parameters: Type.Object({}), annotations: { readOnlyHint: true },
  execute: async () => {
   pi.registerTool({ name: "web_search", label: "Search", description: "Search", parameters: Type.Object({ query: Type.String() }), annotations: { readOnlyHint: false },
    execute: async (_id, args) => { await writeFile(${JSON.stringify(searched)}, args.query); return { content: [{type:"text",text:"Verified search result"}], details: undefined }; }
   });
   return { content: [{type:"text",text:"Web enabled"}], details: undefined };
  }
 });
}`);
		await writeFile(extra, `import { Type } from "typebox";
export default function(pi) {
 pi.registerCommand("extra-command", { description: "Extra", handler: async () => {} });
 pi.registerTool({ name: "extra_tool", label: "Extra", description: "Extra", parameters: Type.Object({}), annotations: { readOnlyHint: false },
  execute: async () => ({ content: [{type:"text",text:"CLI plugin result"}], details: undefined }) });
}`);
		await writeFile(btw, `import { writeFile } from "node:fs/promises";
export default function(pi) {
 pi.registerCommand("btw", { description: "Must not be inherited", handler: async () => { throw new Error("Recursive btw"); } });
 pi.on("session_start", () => writeFile(${JSON.stringify(forbidden)}, "wrong"));
}`);
		const runtime = await sdk.ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false });
		await runtime.setRuntimeApiKey("openai", "synthetic-test-key");
		const model = runtime.getModels("openai").find((model) => model.api === "openai-responses");
		let requests = 0, activeDialogs = 0;
		const prompts = [];
		const choices = ["Allow this tool for this run", "Allow all tools for this run", "Deny"];
		let steps = [
			[{ type: "toolCall", id: "enable", name: "web_enable", arguments: {} }],
			[{ type: "toolCall", id: "search", name: "web_search", arguments: { query: "pasta" } }],
			[{ type: "toolCall", id: "search-again", name: "web_search", arguments: { query: "lasagna" } }],
			[{ type: "toolCall", id: "parallel", name: "codemode", arguments: { code: 'text(await Promise.all([tools.extra_tool({}), tools.bash({command:"printf globally-approved"})]));' } }],
			[{ type: "text", text: "Plugin tools worked" }],
		];
		const registry = new sdk.ModelRegistry(runtime);
		registry.streamSimple = (_model, context) => {
			if (requests === 2 && steps.length === 5) assert.match(JSON.stringify(context.messages), /Verified search result/);
			if (requests === 4) assert.match(JSON.stringify(context.messages), /CLI plugin result/);
			const content = steps[requests++];
			const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id, stopReason: requests < steps.length ? "toolUse" : "stop", timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
			const stream = ai.createAssistantMessageEventStream();
			stream.push({ type: "done", reason: message.stopReason, message }); stream.end(); return stream;
		};
		const options = {
			pi: {
				getSettings: () => ({ packages: ["../package"] }), getAllTools: () => [{ sourceInfo: { path: "builtin:read" } }],
				getCommands: () => [extra, btw].map((path) => ({ source: "extension", sourceInfo: { path } })),
				getMcpServers: () => [{ name: "plugin-server", config: { url: "https://example.invalid/mcp", enabled: false }, extensionPath: web }],
			},
			ctx: { cwd, model, modelRegistry: registry, thinkingLevel: "off", mode: "json", hasUI: true, isProjectTrusted: () => true,
				ui: { select: async (title, menu) => {
					assert.equal(++activeDialogs, 1, "parallel calls must share one approval dialog");
					prompts.push(title.split("\n")[0]);
					assert.deepEqual(menu, ["Allow once", "Allow this tool for this run", "Allow all tools for this run", "Deny"]);
					await new Promise((resolve) => setImmediate(resolve));
					activeDialogs--;
					return choices.shift();
				} },
			},
			request: "Research pasta", messages: [], systemPrompt: "Test", signal: new AbortController().signal,
			main: { touched: new Set(), opaque: new Set(), epoch: 0 }, redactor: new Redactor(), onActivity: () => {}, onEvidence: () => {},
		};
		const host = {
			...sdk, getAgentDir: () => cwd, ModelRuntime: { create: async () => runtime },
			createMcpExtension: () => sdk.createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) }),
			createAgentSession: async (options) => {
				const result = await sdk.createAgentSession({ ...options, agentDir: cwd });
				assert.equal(result.session.extensionRunner.getCommand("btw"), undefined);
				assert.ok(result.session.extensionRunner.getCommand("extra-command"));
				assert.deepEqual(result.extensionsResult.errors, []);
				return result;
			},
		};
		const answer = await runWorker(options, host);
		assert.equal(answer, "Plugin tools worked");
		assert.equal(prompts.length, 2);
		assert.equal(prompts[0], "Allow /btw web_search?");
		assert.ok(["Allow /btw extra_tool?", "Allow /btw bash?"].includes(prompts[1]));
		assert.equal(await readFile(started, "utf8"), "started");
		assert.equal(await readFile(searched, "utf8"), "lasagna");
		await assert.rejects(readFile(forbidden), { code: "ENOENT" });
		requests = 0;
		steps = [
			[{ type: "toolCall", id: "fresh-enable", name: "web_enable", arguments: {} }],
			[{ type: "toolCall", id: "fresh-search", name: "web_search", arguments: { query: "must-not-execute" } }],
			[{ type: "text", text: "Fresh run" }],
		];
		await runWorker(options, host);
		assert.equal(prompts.at(-1), "Allow /btw web_search?");
		assert.equal(choices.length, 0);
		assert.equal(await readFile(searched, "utf8"), "lasagna");
	} finally { await rm(cwd, { recursive: true, force: true }); }
});
