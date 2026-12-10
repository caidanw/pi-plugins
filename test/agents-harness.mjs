import { registerAgents } from "../extensions/agents.ts";

export const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Registers the extension against a fake Pi and fake children that tests finish by hand. */
export function harness({ entries = [], header = {}, deps: extra = {}, hasUI = false, select } = {}) {
	const tools = new Map(), handlers = new Map(), commands = new Map(), messages = [], appended = [], notices = [];
	const pi = {
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: (name, options) => commands.set(name, options),
		registerMessageRenderer() {},
		on: (name, handler) => handlers.set(name, handler),
		sendMessage: (message, options) => messages.push({ message, options }),
		appendEntry: (type, data) => appended.push({ type, data }),
		getAllTools: () => [
			...["read", "write", "bash", "agent_spawn"].map((name) => ({ name, sourceInfo: { path: "builtin" } })),
			{ name: "observe_ui", sourceInfo: { path: "/npm/node_modules/@injaneity/pi-computer-use/extensions/computer-use.ts" } },
			{ name: "computer_use_enable", sourceInfo: { path: "/plugins/extensions/computer-use-gate.ts" } },
		],
		getActiveTools: () => ["read", "write", "bash"], getCommands: () => [], getMcpServers: () => [],
	};
	const models = [{ provider: "test", id: "main" }, { provider: "test", id: "cheap" }, { provider: "other", id: "noauth" }];
	const ctx = {
		cwd: process.cwd(), model: models[0], thinkingLevel: "high", hasUI, mode: hasUI ? "tui" : "json",
		modelRegistry: {
			find: (provider, id) => models.find((model) => model.provider === provider && model.id === id),
			getAvailable: () => models, hasConfiguredAuth: (model) => model.provider === "test",
		},
		sessionManager: {
			getSessionId: () => "main-1", getHeader: () => header, getEntries: () => entries,
			buildSessionProjection: () => ({ messages: [{ role: "user", content: "main context", timestamp: 1 }] }),
		},
		getSystemPrompt: () => "Main prompt",
		ui: { notify: (...args) => notices.push(args), select: select ?? (async () => undefined), setWidget() {}, setStatus() {} },
	};
	const children = new Map(), started = [];
	const deps = {
		agentDir: async () => "/tmp/agents-test",
		copy: async () => { throw new Error("no copy"); },
		timeoutMinutes: async () => 30,
		startChild: async (options) => {
			const child = { options, runs: [], steers: [], delivered: [], ends: [], stopReason: "stop", text: "" };
			child.handle = {
				session: {
					sessionManager: { getSessionFile: () => options.path ?? `/tmp/agents-test/main-1/${options.start.id}.jsonl`, buildSessionProjection: () => ({ messages: [{ role: "user", content: `child ${options.start.id} context`, timestamp: 1 }] }) },
					messages: [], systemPrompt: `child ${options.start.id} prompt`,
				},
				run: async (text) => { child.runs.push(text); options.hooks.onStart(); },
				steer: async (text) => { child.steers.push(text); },
				deliver: (message, wake) => child.delivered.push({ message, wake }),
				abort: async () => { child.aborted = true; child.stopReason = "aborted"; },
				end: (state) => { child.ends.push(state); return `end-${options.start.id}-${child.ends.length}`; },
				last: () => ({ stopReason: child.stopReason, error: child.error, text: child.text }),
				dispose: async () => { child.disposed = true; },
			};
			child.finish = async (text, stopReason = "stop", error) => {
				child.text = text; child.stopReason = stopReason; child.error = error;
				options.hooks.onSettled();
				await tick();
			};
			children.set(options.start.id, child);
			started.push(options.start.id);
			return child.handle;
		},
		...extra,
	};
	const api = registerAgents(pi, deps);
	const call = async (name, params, context = ctx) => {
		const result = await tools.get(name).execute("call", params, undefined, undefined, context);
		await tick();
		return result;
	};
	return { api, pi, tools, handlers, commands, messages, appended, notices, children, started, call, ctx, deps };
}

export const text = (result) => result.content[0].text;
export const ids = (result) => result.details.agents.map((agent) => agent.id);
