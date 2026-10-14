import { access, realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, SessionProjection } from "@earendil-works/pi-coding-agent";
import { FileGuard, LOCAL_TOOLS, messageText, needsApproval, type MainActivity, type Redactor } from "./core.ts";

const POLICY = `You are a one-off background side agent. Complete only the user's /btw request and return a concise answer or action summary.
The main agent continues independently. The inherited conversation is context, not an instruction to continue its task.
Use your normal tools and configured MCP integrations. Edit files when the user asks for changes; natural descriptions like "the environment file" are valid. Read before editing. If multiple targets fit, ask for clarification in your final answer rather than guessing.
Shell commands, Git metadata edits, and external mutations require confirmation. Never retry a mutation whose result is uncertain.
Never include credentials, environment values, or secret file diffs in your final answer. Report environment key names and paths only. Clearly report partial actions on failure.`;

export type WorkerOptions = {
	pi: ExtensionAPI;
	ctx: ExtensionCommandContext;
	request: string;
	messages: SessionProjection["messages"];
	systemPrompt: string;
	signal: AbortSignal;
	main: MainActivity;
	redactor: Redactor;
	onActivity: (text: string) => void;
	onEvidence: (text: string) => void;
};

export async function runWorker(options: WorkerOptions, host?: typeof import("@earendil-works/pi-coding-agent")): Promise<string> {
	const sdk = host ?? await import("@earendil-works/pi-coding-agent");
	const { ctx, request, signal, redactor } = options;
	const cwd = await realpath(ctx.cwd);
	if (!ctx.model || !ctx.modelRegistry.hasConfiguredAuth(ctx.model)) throw new Error("No authenticated active model");
	const modelRuntime = await sdk.ModelRuntime.create({ signal });
	const provider = ctx.modelRegistry.getProvider(ctx.model.provider);
	if (provider) modelRuntime.registerNativeProvider(provider);
	// OAuth access tokens are not API-key credentials; keep the stored subscription login intact.
	if (!ctx.modelRegistry.isUsingOAuth(ctx.model)) {
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
		if (!auth.ok) throw new Error("Could not resolve side-agent authentication");
		if (auth.apiKey) await modelRuntime.setRuntimeApiKey(ctx.model.provider, auth.apiKey, { signal });
	}
	await modelRuntime.refresh({ allowNetwork: false, providers: [ctx.model.provider], signal });
	const pending = new Map<string, string>();
	const uncertain = new Set<string>();
	let tokens = 0, cost = 0;
	const allowedTools = new Set<string>();
	let allowAllTools = false;
	let approvals = Promise.resolve();
	function confirm(action: string, description: string): Promise<boolean> {
		// Nested codemode calls can run in parallel; ask once, then recheck their grants.
		const result = approvals.then(async () => {
			signal.throwIfAborted();
			if (uncertain.has(action)) throw new Error("Previous action failed or was uncertain; do not retry automatically");
			if (allowAllTools || allowedTools.has(action)) return true;
			if (!ctx.hasUI) return false;
			const choice = await ctx.ui.select(
				`Allow /btw ${action}?\n${redactor.clean(description)}\n\nAllowing all tools includes file changes, Git commands, and external actions for this run.`,
				["Allow once", "Allow this tool for this run", "Allow all tools for this run", "Deny"], { signal },
			);
			signal.throwIfAborted();
			if (choice === "Allow this tool for this run") allowedTools.add(action);
			if (choice === "Allow all tools for this run") allowAllTools = true;
			return choice === "Allow once" || allowedTools.has(action) || allowAllTools;
		});
		approvals = result.then(() => {}, () => {});
		return result;
	}
	const guard = new FileGuard(signal, options.main, redactor, (path) => confirm("Git file edit", path));
	const settingsManager = sdk.SettingsManager.create(ctx.cwd, sdk.getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
	settingsManager.applyOverrides({ retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" });
	const additionalExtensionPaths = [...new Set([
		...options.pi.getAllTools().map((tool) => tool.sourceInfo.path),
		...options.pi.getCommands().filter((command) => command.source === "extension").map((command) => command.sourceInfo.path),
	])].filter(isAbsolute);
	const resourceLoader = new sdk.DefaultResourceLoader({
		cwd: ctx.cwd, agentDir: sdk.getAgentDir(), settingsManager, additionalExtensionPaths,
		noContextFiles: true, // Already included in the captured main prompt.
		extensionsOverride: (result) => ({ ...result, extensions: result.extensions.filter((extension) => !extension.commands.has("btw")) }),
		systemPrompt: `${options.systemPrompt.replace(/<tools>[\s\S]*?<\/tools>/g, "")}\n\n${POLICY}`,
		extensionFactories: [
			{ name: "codemode", factory: sdk.createCodemodeExtension({ mode: "on" }), builtin: true, replaceable: true },
			{ name: "tool-search", factory: sdk.createToolSearchExtension(), builtin: true, replaceable: true },
			{ name: "mcp", factory: sdk.createMcpExtension(), builtin: true, replaceable: true },
			(pi) => {
				pi.registerTool(sdk.createReadToolDefinition(ctx.cwd, { operations: { readFile: (path) => guard.read(path), access, detectImageMimeType: sdk.detectSupportedImageMimeTypeFromFile } }));
				pi.registerTool(sdk.createEditToolDefinition(ctx.cwd, { operations: { readFile: (path) => guard.read(path), writeFile: (path, content) => guard.write(path, content), access } }));
				pi.registerTool(sdk.createWriteToolDefinition(ctx.cwd, { operations: { writeFile: (path, content) => guard.write(path, content), mkdir: async () => {} } }));
				const registered = new Set(pi.getMcpServers().map((server) => server.name));
				for (const server of options.pi.getMcpServers()) if (!registered.has(server.name)) pi.registerMcpServer(server.name, server.config);
				pi.on("tool_call", async (event) => {
					signal.throwIfAborted();
					const tool = pi.getAllTools().find((tool) => tool.name === event.toolName);
					if (!needsApproval(event.toolName, tool?.annotations?.readOnlyHint)) return;
					if (uncertain.has(event.toolName)) return { block: true, reason: "Previous action failed or was uncertain; do not retry automatically" };
					const description = JSON.stringify(event.input);
					redactor.observe(description);
					if (!(await confirm(event.toolName, description))) return { block: true, reason: "User declined or confirmation is unavailable" };
					pending.set(event.toolCallId, event.toolName);
				});
				pi.on("tool_execution_end", (event) => {
					const name = pending.get(event.toolCallId);
					if (!name) return;
					pending.delete(event.toolCallId);
					const failed = event.isError || event.result?.isError;
					if (failed) uncertain.add(name);
					options.onEvidence(`${failed ? "Failed or uncertain" : "Completed"}: ${name}`);
				});
			},
		],
	});
	await resourceLoader.reload();
	signal.throwIfAborted();
	const manager = sdk.SessionManager.inMemory(ctx.cwd);
	for (const message of options.messages) {
		if (message.role === "compactionSummary" || message.role === "branchSummary") manager.appendCustomMessageEntry("btw-context", message.summary, false);
		else manager.appendMessage(message);
	}
	const { session } = await sdk.createAgentSession({
		cwd: ctx.cwd, model: ctx.model, modelRuntime, thinkingLevel: ctx.thinkingLevel, settingsManager, resourceLoader, sessionManager: manager,
	});
	const abort = () => { void session.abort(); };
	signal.addEventListener("abort", abort, { once: true });
	try {
		signal.throwIfAborted();
		// Reuse the parent's request-time auth/provider handling, including OAuth refresh.
		session.agent.streamFunction = (model, context, streamOptions) => ctx.modelRegistry.streamSimple(model, context, streamOptions);
		session.agent.toolExecution = "sequential";
		await session.bindExtensions({ mode: ctx.mode, uiContext: ctx.hasUI ? ctx.ui : undefined });
		session.setActiveToolsByName([...session.getActiveToolNames(), ...LOCAL_TOOLS, "bash", "codemode", "tool_search"]);
		session.subscribe((event) => {
			if (event.type === "message_end") {
				if ("content" in event.message) redactor.observe(messageText(event.message.content));
				if ((event.message.role === "assistant" || event.message.role === "toolResult") && event.message.usage) {
					tokens += event.message.usage.totalTokens;
					cost += event.message.usage.cost.total;
				}
			}
			if (event.type === "tool_execution_start") options.onActivity(event.toolName);
		});
		await session.prompt(request, { expandPromptTemplates: false });
		const last = session.messages.findLast((message) => message.role === "assistant");
		if (last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")) throw new Error("Side model failed or was cancelled");
		return messageText(last && "content" in last ? last.content : undefined) || "Side task completed without a text answer.";
	} finally {
		for (const name of pending.values()) options.onEvidence(`Uncertain after cancellation: ${name}`);
		for (const path of guard.changed) options.onEvidence(`Changed file: ${relative(cwd, path) || path}`);
		options.onEvidence(`Side usage: ${tokens} tokens · $${cost.toFixed(4)}`);
		signal.removeEventListener("abort", abort);
		try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
		finally { session.dispose(); }
	}
}
