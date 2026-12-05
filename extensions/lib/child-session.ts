/** Setup shared by extensions that run a second agent session inside Pi, such as /btw and background agents. */
import { isAbsolute } from "node:path";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Sdk = typeof import("@earendil-works/pi-coding-agent");
type Model = NonNullable<ExtensionContext["model"]>;

/** A model runtime that knows the main session's provider and credentials for `model`. */
export async function childModelRuntime(sdk: Sdk, ctx: ExtensionContext, model: Model, signal?: AbortSignal) {
	const modelRuntime = await sdk.ModelRuntime.create({ signal });
	const provider = ctx.modelRegistry.getProvider(model.provider);
	if (provider) modelRuntime.registerNativeProvider(provider);
	// OAuth access tokens are not API-key credentials; keep the stored subscription login intact.
	if (!ctx.modelRegistry.isUsingOAuth(model)) {
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok) throw new Error(`Could not resolve authentication for ${model.provider}/${model.id}`);
		if (auth.apiKey) await modelRuntime.setRuntimeApiKey(model.provider, auth.apiKey, { signal });
	}
	await modelRuntime.refresh({ allowNetwork: false, providers: [model.provider], signal });
	return modelRuntime;
}

/** Files of the extensions the main session loaded, including ones passed with `-e`. */
export function extensionPaths(pi: ExtensionAPI): string[] {
	return [...new Set([
		...pi.getAllTools().map((tool) => tool.sourceInfo.path),
		...pi.getCommands().filter((command) => command.source === "extension").map((command) => command.sourceInfo.path),
	])].filter(isAbsolute);
}

/** Pi's built-in extensions, which an SDK session doesn't load on its own. */
export function builtinExtensions(sdk: Sdk) {
	return [
		{ name: "codemode", factory: sdk.createCodemodeExtension({ mode: "on" }), builtin: true, replaceable: true },
		{ name: "tool-search", factory: sdk.createToolSearchExtension(), builtin: true, replaceable: true },
		{ name: "mcp", factory: sdk.createMcpExtension(), builtin: true, replaceable: true },
	];
}

/** Registers MCP servers that extensions added to the main session at runtime. */
export function copyMcpServers(from: ExtensionAPI, to: ExtensionAPI) {
	const registered = new Set(to.getMcpServers().map((server) => server.name));
	for (const server of from.getMcpServers()) if (!registered.has(server.name)) to.registerMcpServer(server.name, server.config);
}

/** Sends the child's model requests through the main session's registry, which handles request-time auth and OAuth refresh. */
export function useMainStreaming(session: AgentSession, ctx: ExtensionContext) {
	session.agent.streamFunction = (model, context, options) => ctx.modelRegistry.streamSimple(model, context, options);
}

/** Lets the child's extensions clean up, then frees the session. */
export async function disposeSession(session: AgentSession) {
	try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
	finally { session.dispose(); }
}
