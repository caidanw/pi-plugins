import { isAbsolute, resolve, sep } from "node:path";
import type { AgentSession, ExtensionAPI, ExtensionContext, SessionProjection, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { canonicalPath, messageText } from "../btw/core.ts";
import { createChild, END, type EndState, type StartData } from "./store.ts";

type Message = SessionProjection["messages"][number];
type Model = NonNullable<ExtensionContext["model"]>;

export const ASK_LIMIT = 4096;

const PREAMBLE = `You are a subagent working on one task for a parent agent. Your final message is returned to the parent as your result: end with a concise summary of what you did and found, including file paths and commands where relevant. Put large output in files instead of your final message.
Use the ask tool only when you are blocked and need your parent's decision.`;
const ORCHESTRATOR = `You can launch your own agents with agent_spawn and answer their questions with agent_send. Their results and questions come back to you. If you end your turn while your agents are still active, you are woken when they report; your final message goes to your parent only once none of your agents are active.`;

/** The main session's environment. Children of children use it too. */
export type ChildEnv = { pi: ExtensionAPI; ctx: ExtensionContext };
export type ChildHooks = {
	ask(question: string): Promise<string>;
	onStart(): void;
	onSettled(): void;
	onTool(name: string, args: unknown): void;
	onMessage(text: string, tokens: number, cost: number): void;
};
export type ChildOptions = {
	env: ChildEnv;
	dir: string;
	/** Reopen this transcript instead of creating one. */
	path?: string;
	start: StartData;
	model: Model;
	thinking: NonNullable<ExtensionContext["thinkingLevel"]>;
	cwd: string;
	fork?: { messages: readonly Message[]; systemPrompt: string };
	/** The `agent_*` tools, for a child that may spawn. */
	agentTools?: ToolDefinition<any, any>[];
	hooks: ChildHooks;
};
export type ChildHandle = {
	session: AgentSession;
	run(text: string): Promise<void>;
	steer(text: string): Promise<void>;
	deliver(message: { customType: string; content: string; details?: unknown }, wake: boolean): void;
	abort(): Promise<void>;
	/** Appends an end entry; call only after the session settled so no later message follows it. */
	end(state: EndState, reason: string): string;
	last(): { stopReason?: string; error?: string; text: string };
	dispose(): Promise<void>;
};

const PROMPTS = new Set(["select", "confirm", "input", "editor", "custom"]);

/** Children may ask the user, for example for a permission, but their notices and widgets would clutter the main screen. */
function promptsOnly(ui: ExtensionContext["ui"]): ExtensionContext["ui"] {
	return new Proxy(ui, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (typeof value !== "function") return value;
			return PROMPTS.has(String(property)) ? value.bind(target) : () => undefined;
		},
	});
}

export class Interrupted extends Error {
	interrupted = true;
}

/** True when `path` is one of `files`, or inside one of them, after resolving symlinks. */
export async function ownsPath(files: readonly string[], cwd: string, path: string): Promise<boolean> {
	try {
		const target = await canonicalPath(resolve(cwd, path));
		for (const file of files) {
			const owned = await canonicalPath(resolve(cwd, file));
			if (target === owned || target.startsWith(owned + sep)) return true;
		}
	} catch { /* unreadable paths are not owned */ }
	return false;
}

export async function runChild(options: ChildOptions, host?: typeof import("@earendil-works/pi-coding-agent")): Promise<ChildHandle> {
	const sdk = host ?? await import("@earendil-works/pi-coding-agent");
	const { env: { pi, ctx }, model, cwd, hooks, start } = options;
	const { spec } = start;
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error(`No authentication configured for ${model.provider}/${model.id}`);
	const modelRuntime = await sdk.ModelRuntime.create({});
	const provider = ctx.modelRegistry.getProvider(model.provider);
	if (provider) modelRuntime.registerNativeProvider(provider);
	// OAuth access tokens are not API-key credentials; keep the stored subscription login intact.
	if (!ctx.modelRegistry.isUsingOAuth(model)) {
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok) throw new Error(`Could not resolve authentication for ${model.provider}/${model.id}`);
		if (auth.apiKey) await modelRuntime.setRuntimeApiKey(model.provider, auth.apiKey);
	}
	await modelRuntime.refresh({ allowNetwork: false, providers: [model.provider] });

	const settingsManager = sdk.SettingsManager.create(cwd, sdk.getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
	settingsManager.applyOverrides({ cacheWarming: "off" });
	const extensionPaths = [...new Set([
		...pi.getAllTools().map((tool) => tool.sourceInfo.path),
		...pi.getCommands().filter((command) => command.source === "extension").map((command) => command.sourceInfo.path),
	])].filter(isAbsolute);
	let asking = false;
	const resourceLoader = new sdk.DefaultResourceLoader({
		cwd, agentDir: sdk.getAgentDir(), settingsManager, additionalExtensionPaths: extensionPaths,
		// A fork reuses the parent's prompt, which already contains the context files.
		noContextFiles: Boolean(options.fork),
		systemPrompt: options.fork?.systemPrompt.replace(/<tools>[\s\S]*?<\/tools>/g, ""),
		appendSystemPrompt: [options.agentTools ? `${PREAMBLE}\n${ORCHESTRATOR}` : PREAMBLE],
		// The main extension (it owns /agents) stays out; a child's own agent tools are registered below.
		extensionsOverride: (result) => ({ ...result, extensions: result.extensions.filter((extension) => !extension.commands.has("agents")) }),
		extensionFactories: [
			{ name: "codemode", factory: sdk.createCodemodeExtension({ mode: "on" }), builtin: true, replaceable: true },
			{ name: "tool-search", factory: sdk.createToolSearchExtension(), builtin: true, replaceable: true },
			{ name: "mcp", factory: sdk.createMcpExtension(), builtin: true, replaceable: true },
			(child) => {
				child.registerTool({
					name: "ask", label: "Ask",
					description: `Ask your parent agent a question and wait for its answer. Use only when blocked. At most one call per turn: combine all your questions into one call. Questions over ${ASK_LIMIT / 1024} KB are rejected.`,
					parameters: Type.Object({ question: Type.String({ description: "The question, with the context your parent needs to answer it" }) }),
					execute: async (_id, { question }, signal) => {
						if (asking) throw new Error("A question is already pending; combine your questions into one ask.");
						if (Buffer.byteLength(question) > ASK_LIMIT) throw new Error(`Question is over ${ASK_LIMIT / 1024} KB; shorten your question.`);
						asking = true;
						try {
							const answer = await new Promise<string>((resolve, reject) => {
								hooks.ask(question).then(resolve, reject);
								signal?.addEventListener("abort", () => reject(new Interrupted("Interrupted")), { once: true });
							});
							return { content: [{ type: "text", text: answer }], details: undefined };
						} catch (error) {
							// The store keeps an interrupted ask open so its question can be sent again.
							if (error instanceof Interrupted) return { content: [{ type: "text", text: "Interrupted before your parent answered." }], details: { interrupted: true } };
							throw error;
						} finally { asking = false; }
					},
				});
				for (const tool of options.agentTools ?? []) child.registerTool(tool);
				const registered = new Set(child.getMcpServers().map((server) => server.name));
				for (const server of pi.getMcpServers()) if (!registered.has(server.name)) child.registerMcpServer(server.name, server.config);
				if (spec.files) {
					const files = spec.files;
					child.on("tool_call", async (event) => {
						const path = (event.input as { path?: unknown }).path;
						if ((event.toolName !== "edit" && event.toolName !== "write") || typeof path !== "string") return;
						if (!(await ownsPath(files, cwd, path))) return { block: true, reason: `You may only write these paths: ${files.join(", ")}` };
					});
				}
			},
		],
	});
	await resourceLoader.reload();

	let sessionManager;
	if (options.path) sessionManager = sdk.SessionManager.open(options.path, options.dir);
	else {
		sessionManager = createChild(sdk, options.dir, cwd, start);
		for (const message of options.fork?.messages ?? []) {
			if (message.role === "compactionSummary" || message.role === "branchSummary") sessionManager.appendCustomMessageEntry("agent-context", message.summary, false);
			else sessionManager.appendMessage(message);
		}
	}
	const { session } = await sdk.createAgentSession({ cwd, agentDir: sdk.getAgentDir(), model, modelRuntime, thinkingLevel: options.thinking, settingsManager, resourceLoader, sessionManager });
	// Reuse the main session's request-time auth and provider handling, including OAuth refresh.
	session.agent.streamFunction = (model, context, streamOptions) => ctx.modelRegistry.streamSimple(model, context, streamOptions);
	await session.bindExtensions({ mode: ctx.mode, uiContext: ctx.hasUI ? promptsOnly(ctx.ui) : undefined });
	const available = new Set(session.getAllTools().map((tool) => tool.name));
	const wanted = spec.tools ?? pi.getActiveTools();
	session.setActiveToolsByName([...wanted, "ask", ...(options.agentTools ?? []).map((tool) => tool.name)].filter((name) => available.has(name)));
	session.subscribe((event) => {
		if (event.type === "agent_start") hooks.onStart();
		else if (event.type === "agent_settled") hooks.onSettled();
		else if (event.type === "tool_execution_start" && !event.parentToolCallId) hooks.onTool(event.toolName, event.args);
		else if (event.type === "message_end" && event.message.role === "assistant") {
			const usage = event.message.usage;
			hooks.onMessage(messageText(event.message.content), usage?.totalTokens ?? 0, usage?.cost?.total ?? 0);
		}
	});

	return {
		session,
		run: (text) => session.prompt(text, { expandPromptTemplates: false }),
		steer: (text) => session.steer(text),
		deliver: (message, wake) => session.sendCustomMessage({ ...message, display: true }, { triggerTurn: wake, deliverAs: "steer" }),
		abort: () => session.abort(),
		end: (state, reason) => session.sessionManager.appendCustomEntry(END, { state, reason }),
		last() {
			const assistants = session.messages.filter((message) => message.role === "assistant");
			const final = assistants.at(-1);
			const text = assistants.map((message) => messageText(message.content)).filter(Boolean).at(-1) ?? "";
			return { stopReason: final?.stopReason, error: final?.errorMessage, text };
		},
		async dispose() {
			try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
			finally { session.dispose(); }
		},
	};
}
