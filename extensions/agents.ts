import { randomBytes } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { snapshot } from "./btw/core.ts";
import { ENABLE_TOOL, isComputerUse } from "./lib/computer-use.ts";
import { ORCHESTRATE_TOOL, orchestrateGuidance, orchestratorBrief, ORCHESTRATOR_TOOLS } from "./agents/orchestrate.ts";
import { type ChildEnv, type ChildHandle, type ChildOptions, runChild } from "./agents/child.ts";
import { agentsDir, ASK, type ChildRecord, deliveredEnds, type EndState, findInForkHistory, NOTE, readChild, readEntries, readFolder, readMessages, RESULT, type ResultDetails, type SpawnDetails, spawned, STOPPED, type TaskSpec } from "./agents/store.ts";
import { firstLine, formatDuration, formatTokens, oneLine, registerAgentsUi, renderers, toolLine } from "./agents/ui.ts";

export const MAX_RUNNING = 20;
export const GRACE_MS = 2 * 60_000;
const INTERRUPTED = "You were interrupted when Pi stopped. Continue your task.";
const REPORTED = "Your agents have reported. Continue.";
const TIMES_UP = "Time's up: stop working now and reply with your final summary: what you did, what is unfinished, and where things are.";
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type Thinking = typeof THINKING[number];
type Model = NonNullable<ExtensionContext["model"]>;
export type State = "queued" | "running" | "asking" | "waiting" | EndState;
const ACTIVE = new Set<State>(["queued", "running", "asking", "waiting"]);
export const isActive = (agent: Agent) => ACTIVE.has(agent.state);

type Message = { customType: string; content: string; details?: unknown };
/** Something that spawns agents: the main session, or an agent allowed to spawn. */
export type Node = { agent?: Agent; children: Agent[]; runs: number; maxRuns: number; deliver(message: Message, wake: boolean): void };
type Clock = { limit: number; used: number; since?: number; timer?: ReturnType<typeof setTimeout>; grace?: ReturnType<typeof setTimeout>; expired?: boolean };
export type Agent = {
	id: string;
	/** Fully resolved: model, thinking, and cwd are explicit so a resume uses the same settings. */
	spec: TaskSpec & { model: string; thinking: Thinking; cwd: string; timeout: number };
	parent: Node;
	/** Present when the agent may spawn its own agents. */
	node?: Node;
	/** Messages for an agent that may spawn, held while it has no live session. */
	pending: Message[];
	clock: Clock;
	groupId?: string;
	state: State;
	model: Model;
	path?: string;
	handle?: ChildHandle;
	starting?: Promise<void>;
	fork?: ChildOptions["fork"];
	/** Text the agent runs when it next starts: its task, or a resume message. */
	next?: string;
	question?: { text: string; answer(text: string): void };
	/** A question the agent was waiting on when Pi stopped, from its transcript. */
	openAsk?: string;
	/** Its turn had ended when Pi stopped, from its transcript. */
	idle?: boolean;
	activity: string;
	text: string;
	error?: string;
	tokens: number;
	cost: number;
	created: number;
	ended?: number;
	endId?: string;
	stopping?: boolean;
};

export type AgentsDeps = {
	startChild(options: ChildOptions): Promise<ChildHandle>;
	agentDir(): Promise<string>;
	/** Copies a transcript from a forked parent's folder into `dir`, returning the new path. */
	copy(path: string, dir: string, cwd: string, id: string): Promise<string>;
	/** Default working-time limit in minutes, from the `agents.timeoutMinutes` setting. */
	timeoutMinutes(cwd: string): Promise<number>;
};

const sdk = () => import("@earendil-works/pi-coding-agent");
const defaultDeps: AgentsDeps = {
	startChild: (options) => runChild(options),
	agentDir: async () => (await sdk()).getAgentDir(),
	copy: async (path, dir, cwd, id) => (await sdk()).SessionManager.forkFrom(path, cwd, dir, { id }).getSessionFile()!,
	timeoutMinutes: async (cwd) => {
		const host = await sdk();
		const settings = host.SettingsManager.create(cwd, host.getAgentDir()).getSettings() as { agents?: { timeoutMinutes?: unknown } };
		const minutes = settings.agents?.timeoutMinutes;
		return typeof minutes === "number" && minutes >= 0 ? minutes : 30;
	},
};

const stringEnum = <T extends readonly string[]>(values: T, description: string) =>
	Type.Unsafe<T[number]>({ type: "string", enum: [...values], description });

export function registerAgents(pi: ExtensionAPI, deps: AgentsDeps = defaultDeps) {
	const agents = new Map<string, Agent>();
	const groups = new Map<string, { ids: string[]; reported: boolean }>();
	const listeners = new Set<() => void>();
	let env: ChildEnv | undefined;
	/** Set while the session closes, so freed slots don't start queued agents. */
	let closing = false;
	const main: Node = {
		children: [], runs: 0, maxRuns: Infinity,
		deliver: (message, wake) => pi.sendMessage({ ...message, display: true }, wake ? { deliverAs: "steer", triggerTurn: true } : { deliverAs: "nextTurn" }),
	};

	const changed = () => { for (const listener of listeners) listener(); };
	const now = () => Date.now();
	const dir = async () => agentsDir(await deps.agentDir(), env!.ctx.sessionManager.getSessionId());

	function newId(): string {
		for (;;) {
			const id = randomBytes(3).toString("hex");
			if (!agents.has(id)) return id;
		}
	}

	/** Working time counts only while an agent is running. */
	function setState(agent: Agent, state: State) {
		const clock = agent.clock;
		if (clock.timer) {
			clearTimeout(clock.timer);
			clock.used += now() - clock.since!;
			clock.timer = undefined;
		}
		agent.state = state;
		if (state === "running" && clock.limit && !clock.expired) {
			clock.since = now();
			clock.timer = setTimeout(() => expire(agent), Math.max(0, clock.limit - clock.used));
			clock.timer.unref?.();
		}
		changed();
	}

	function expire(agent: Agent) {
		const clock = agent.clock;
		clock.timer = undefined;
		clock.used = clock.limit;
		clock.expired = true;
		void agent.handle?.steer(TIMES_UP).catch(() => {});
		clock.grace = setTimeout(() => void stopAgent(agent, "timeout", "time limit"), GRACE_MS);
		clock.grace.unref?.();
	}

	/** `maxRuns` of 0 or less means no limit, for long unattended orchestrator runs. */
	function newNode(agent: Agent, maxRuns: number): Node {
		return {
			agent, children: [], runs: 0, maxRuns: maxRuns > 0 ? maxRuns : Infinity,
			deliver: (message, wake) => {
				if (agent.handle) return agent.handle.deliver(message, wake);
				agent.pending.push(message);
				// After a restart a waiting agent has no session until a report wakes it.
				if (wake && agent.state === "waiting") resume(agent, REPORTED);
			},
		};
	}

	function lookup(node: Node, id: string): Agent | undefined {
		return node.children.find((agent) => agent.id === id);
	}

	function unknown(node: Node, id: string): Error {
		const known = node.children.map((agent) => agent.id).join(", ") || "none";
		return new Error(`Unknown agent "${id}". Your agents: ${known}.`);
	}

	// --- starting and finishing ---------------------------------------------------------------

	function resume(agent: Agent, text: string | undefined) {
		agent.next = text;
		agent.error = undefined;
		agent.ended = undefined;
		agent.clock = { limit: agent.clock.limit, used: 0 };
		setState(agent, "queued");
		schedule();
	}

	function schedule() {
		if (closing) return;
		let running = [...agents.values()].filter((agent) => agent.state === "running").length;
		for (const agent of agents.values()) {
			if (running >= MAX_RUNNING) break;
			if (agent.state !== "queued") continue;
			running++;
			agent.starting = start(agent);
		}
	}

	async function start(agent: Agent) {
		setState(agent, "running");
		const text = agent.next ?? agent.spec.task;
		agent.next = undefined;
		try {
			agent.handle = await deps.startChild({
				env: env!, dir: await dir(), path: agent.path,
				start: { id: agent.id, parentId: agent.parent.agent?.id, groupId: agent.groupId, spec: agent.spec },
				model: agent.model, thinking: agent.spec.thinking, cwd: agent.spec.cwd,
				fork: agent.path ? undefined : agent.fork, agentTools: agent.node && agentTools(agent.node), hooks: hooks(agent),
			});
			agent.fork = undefined;
			for (const message of agent.pending.splice(0)) agent.handle.deliver(message, false);
			agent.handle.run(text).catch((error) => { if (!agent.stopping) void finish(agent, "failed", errorText(error)); });
			agent.path = agent.handle.session.sessionManager.getSessionFile() ?? agent.path;
		} catch (error) {
			await finish(agent, "failed", errorText(error));
		}
	}

	function hooks(agent: Agent): ChildOptions["hooks"] {
		return {
			ask: (question) => new Promise((answer) => {
				agent.question = { text: question, answer };
				setState(agent, "asking");
				agent.parent.deliver({ customType: ASK, details: { id: agent.id, question }, content: askText(agent.id, question) }, true);
			}),
			onStart: () => { if (agent.state === "waiting") setState(agent, "running"); },
			onSettled: () => void settle(agent),
			onTool: (name, args) => { agent.activity = toolLine(name, args); changed(); },
			onMessage: (text, tokens, cost) => {
				agent.tokens += tokens;
				agent.cost += cost;
				if (text) agent.activity = firstLine(text);
				changed();
			},
		};
	}

	async function settle(agent: Agent) {
		if (agent.stopping || !agent.handle || (agent.state !== "running" && agent.state !== "waiting")) return;
		if (agent.clock.expired) return void stopAgent(agent, "timeout", "time limit");
		const last = agent.handle.last();
		if (last.stopReason === "error" || last.stopReason === "aborted") return finish(agent, "failed", last.error ?? "The model request failed");
		// An agent with active agents of its own isn't done; their reports wake it.
		if (agent.node?.children.some(isActive)) return setState(agent, "waiting");
		return finish(agent, "done", "finished");
	}

	async function finish(agent: Agent, state: EndState, reason: string) {
		clearTimeout(agent.clock.grace);
		agent.clock.grace = undefined;
		const handle = agent.handle;
		agent.handle = undefined;
		if (handle) {
			agent.text = handle.last().text || agent.text;
			agent.endId = handle.end(state, reason);
			agent.path = handle.session.sessionManager.getSessionFile() ?? agent.path;
			await handle.dispose().catch(() => {});
		}
		agent.question = undefined;
		agent.error = state === "failed" ? reason : undefined;
		agent.ended = now();
		setState(agent, state);
		report(agent);
		schedule();
	}

	function report(agent: Agent) {
		// Interrupted agents report when they are resumed; their finished siblings report on reopen.
		if (agent.state === "interrupted") return;
		const group = agent.groupId ? groups.get(agent.groupId) : undefined;
		if (group && !group.reported) {
			const members = group.ids.map((id) => agents.get(id)!);
			if (members.some(isActive)) return;
			group.reported = true;
			if (members.every((member) => member.state === "stopped")) return;
			deliverResults(agent.parent, members);
		} else if (agent.state !== "stopped") deliverResults(agent.parent, [agent]);
	}

	function deliverResults(node: Node, members: Agent[], wake = true) {
		const counts = new Map<string, number>();
		for (const member of members) counts.set(member.state, (counts.get(member.state) ?? 0) + 1);
		const heading = members.length === 1 ? "" : `${members.length} agents finished (${[...counts].map(([state, count]) => `${count} ${state}`).join(", ")})\n\n`;
		const details: ResultDetails = {
			agents: members.map((member) => ({
				id: member.id, endId: member.endId ?? `none-${member.id}`, state: member.state as EndState,
				summary: firstLine(member.error ?? member.text), elapsed: (member.ended ?? now()) - member.created, tokens: member.tokens,
			})),
		};
		node.deliver({ customType: RESULT, details, content: heading + members.map(resultText).join("\n\n") }, wake);
	}

	function resultText(agent: Agent): string {
		const head = `Agent ${agent.id} ${agent.state} · ${formatDuration((agent.ended ?? now()) - agent.created)} · ${formatTokens(agent.tokens)} tokens`;
		const body = agent.state === "stopped" ? "(stopped)" : agent.text || "(no final message)";
		return [head, agent.path && `Transcript: ${agent.path}`, agent.error && `Error: ${agent.error}`, body].filter(Boolean).join("\n");
	}

	async function stopAgent(agent: Agent, state: "stopped" | "interrupted" | "timeout", reason: string): Promise<boolean> {
		if (!isActive(agent) || agent.stopping) return false;
		agent.stopping = true;
		try {
			for (const child of agent.node?.children ?? []) await stopAgent(child, state === "timeout" ? "stopped" : state, reason);
			await agent.starting;
			if (!isActive(agent)) return false;
			// Aborting fires the open ask's signal, which leaves the question open in the transcript.
			if (agent.handle) await agent.handle.abort();
			else if (state === "stopped" && !agent.path) markStopped(agent);
			await finish(agent, state, reason);
		} finally { agent.stopping = false; }
		return true;
	}

	/** A queued agent stopped before it started has no transcript, so its parent's session records the stop. */
	function markStopped(agent: Agent) {
		if (agent.parent === main) pi.appendEntry(STOPPED, { id: agent.id });
		else agent.parent.agent?.handle?.session.sessionManager.appendCustomEntry(STOPPED, { id: agent.id });
	}

	// --- spawning ----------------------------------------------------------------------------

	async function validate(node: Node, tasks: TaskSpec[], ctx: ExtensionContext): Promise<{ errors: string[]; models: Model[] }> {
		const errors: string[] = [];
		const models: Model[] = [];
		const all = pi.getAllTools();
		const computerUse = new Set(all.filter((tool) => tool.name === ENABLE_TOOL || isComputerUse(tool.sourceInfo?.path ?? "")).map((tool) => tool.name));
		const tools = new Set(all.map((tool) => tool.name).filter((name) => !name.startsWith("agent_") && !computerUse.has(name)));
		const parentModel = node.agent?.model ?? ctx.model;
		for (const [index, task] of tasks.entries()) {
			const label = tasks.length > 1 ? `Task ${index + 1}: ` : "";
			if ((task.spawn || task.maxRuns !== undefined) && node !== main) errors.push(`${label}only the main session can create agents that spawn`);
			let model = parentModel;
			if (task.model) {
				const slash = task.model.indexOf("/");
				model = slash > 0 ? ctx.modelRegistry.find(task.model.slice(0, slash), task.model.slice(slash + 1)) : undefined;
				if (!model) {
					const examples = ctx.modelRegistry.getAvailable().slice(0, 8).map((m) => `${m.provider}/${m.id}`).join(", ");
					errors.push(`${label}unknown model "${task.model}"; use provider/model-id, for example ${examples}`);
				}
			}
			if (!model) errors.push(`${label}no model selected`);
			else if (!ctx.modelRegistry.hasConfiguredAuth(model)) errors.push(`${label}no authentication configured for ${model.provider}/${model.id}`);
			if (model) models.push(model);
			if (task.thinking && !THINKING.includes(task.thinking as Thinking)) errors.push(`${label}thinking must be one of ${THINKING.join(", ")}`);
			const denied = (task.tools ?? []).filter((name) => computerUse.has(name));
			if (denied.length) errors.push(`${label}agents can't use computer-use tools: ${denied.join(", ")}`);
			const unknownTools = (task.tools ?? []).filter((name) => !tools.has(name) && !computerUse.has(name));
			if (unknownTools.length) errors.push(`${label}unknown tools: ${unknownTools.join(", ")}`);
			if (task.cwd && !(await stat(resolve(node.agent?.spec.cwd ?? ctx.cwd, task.cwd)).then((s) => s.isDirectory(), () => false))) errors.push(`${label}cwd is not a directory: ${task.cwd}`);
		}
		if (node.runs + tasks.length > node.maxRuns) errors.push(`Run limit of ${node.maxRuns} reached; finish your work and report.`);
		return { errors, models };
	}

	function forkContext(node: Node, ctx: ExtensionContext): ChildOptions["fork"] {
		const session = node.agent?.handle?.session;
		const messages = session ? session.sessionManager.buildSessionProjection().messages : ctx.sessionManager.buildSessionProjection().messages;
		return { messages: snapshot(messages), systemPrompt: session ? session.systemPrompt : ctx.getSystemPrompt() };
	}

	async function spawn(node: Node, tasks: TaskSpec[], ctx: ExtensionContext) {
		const { errors, models } = await validate(node, tasks, ctx);
		if (errors.length) throw new Error(errors.join("\n"));
		const timeout = await deps.timeoutMinutes(node.agent?.spec.cwd ?? ctx.cwd);
		const groupId = tasks.length > 1 ? newId() : undefined;
		const thinking = (node.agent?.spec.thinking ?? ctx.thinkingLevel ?? "off") as Thinking;
		const created: Agent[] = [];
		for (const [index, task] of tasks.entries()) {
			const model = models[index];
			const spec = {
				...task, model: `${model.provider}/${model.id}`, thinking: (task.thinking ?? thinking) as Thinking,
				cwd: resolve(node.agent?.spec.cwd ?? ctx.cwd, task.cwd ?? "."), timeout: task.timeout ?? timeout,
			};
			const agent: Agent = {
				id: newId(), spec, parent: node, groupId, state: "queued", model, pending: [], clock: { limit: spec.timeout * 60_000, used: 0 },
				fork: task.context === "fork" ? forkContext(node, ctx) : undefined,
				activity: "queued", text: "", tokens: 0, cost: 0, created: now(),
			};
			if (task.spawn) agent.node = newNode(agent, task.maxRuns ?? 30);
			agents.set(agent.id, agent);
			node.children.push(agent);
			node.runs++;
			created.push(agent);
		}
		if (groupId) groups.set(groupId, { ids: created.map((agent) => agent.id), reported: false });
		schedule();
		const details: SpawnDetails = { groupId, agents: created.map((agent) => ({ id: agent.id, state: agent.state, spec: agent.spec })) };
		const lines = created.map((agent) => `${agent.id} ${agent.state}: ${firstLine(agent.spec.task, 60)}`);
		const text = `${groupId ? `Started group ${groupId}; it reports once all its agents finish.` : "Started 1 agent."}\n${lines.join("\n")}\nResults arrive as messages and wake you. Do not wait or poll: end your turn when you have nothing else to do.`;
		return { content: [{ type: "text" as const, text }], details };
	}

	// --- sending and stopping ----------------------------------------------------------------

	/** Recreates an agent from its transcript, or from its parent's spawn record if it never started. */
	function restore(record: ChildRecord | { id: string; groupId?: string; spec: TaskSpec }, parent: Node, ctx: ExtensionContext): Agent {
		const spec = record.spec as Agent["spec"];
		const slash = spec.model?.indexOf("/") ?? -1;
		const model = (slash > 0 && ctx.modelRegistry.find(spec.model.slice(0, slash), spec.model.slice(slash + 1))) || ctx.model!;
		const agent: Agent = {
			id: record.id, spec, parent, groupId: record.groupId, state: "interrupted", model, pending: [],
			clock: { limit: (spec.timeout ?? 0) * 60_000, used: 0 }, activity: "", text: "", tokens: 0, cost: 0, created: now(), ended: now(),
		};
		if ("path" in record) {
			Object.assign(agent, { state: record.state, path: record.path, text: record.text, tokens: record.tokens, cost: record.cost, endId: record.endId });
			agent.openAsk = record.state === "interrupted" ? record.openAsk?.question : undefined;
			agent.idle = record.turnEnded;
		}
		agent.activity = agent.state;
		if (spec.spawn) agent.node = newNode(agent, spec.maxRuns ?? 30);
		agents.set(agent.id, agent);
		parent.children.push(agent);
		parent.runs++;
		return agent;
	}

	/** Finds a child of `node` in the folders of sessions this one was forked from, and copies it here. */
	async function adopt(node: Node, id: string): Promise<Agent | undefined> {
		const ctx = env!.ctx;
		const path = await findInForkHistory(await deps.agentDir(), ctx.sessionManager.getHeader()?.parentSession, id);
		const record = path && await readChild(path);
		if (!record || record.parentId !== node.agent?.id) return undefined;
		const copy = await deps.copy(path, await dir(), record.spec.cwd ?? ctx.cwd, id);
		const agent = restore({ ...record, path: copy }, node, ctx);
		agent.openAsk = undefined;
		node.runs--;
		return agent;
	}

	async function send(node: Node, id: string, message: string): Promise<string> {
		const agent = lookup(node, id) ?? await adopt(node, id);
		if (!agent) throw unknown(node, id);
		await agent.starting;
		switch (agent.state) {
			case "running":
				await agent.handle!.steer(message);
				return `Sent to ${id}; it sees the message after its current step.`;
			case "asking": {
				const question = agent.question!;
				agent.question = undefined;
				// A live agent continues its tool call; one restored after a restart resumes with the answer.
				if (agent.handle) setState(agent, "running");
				question.answer(message);
				return `Answered ${id}.`;
			}
			case "waiting":
				setState(agent, "running");
				agent.handle!.run(message).catch((error) => { if (!agent.stopping) void finish(agent, "failed", errorText(error)); });
				return `Sent to ${id}.`;
			case "queued":
				agent.next = `${agent.next ?? agent.spec.task}\n\n${message}`;
				return `Added to ${id}'s task; it has not started yet.`;
			default: {
				if (node.runs >= node.maxRuns) throw new Error(`Run limit of ${node.maxRuns} reached; finish your work and report.`);
				node.runs++;
				resume(agent, message);
				return agent.state === "queued" ? `Queued ${id} to resume; ${MAX_RUNNING} agents are already running.` : `Resumed ${id}.`;
			}
		}
	}

	async function stop(node: Node, ids: string[] | undefined): Promise<string> {
		const targets = ids ? ids.map((id) => { const agent = lookup(node, id); if (!agent) throw unknown(node, id); return agent; }) : node.children.filter(isActive);
		const lines: string[] = [];
		for (const agent of targets) lines.push(await stopAgent(agent, "stopped", "agent_stop") ? `Stopped ${agent.id}.` : `${agent.id} had already ${agent.state === "stopped" ? "stopped" : `finished (${agent.state})`}.`);
		return lines.join("\n") || "No agents are running.";
	}

	// --- status ------------------------------------------------------------------------------

	function statusLine(agent: Agent): string {
		const parts = [`${agent.id} ${agent.state}`, formatDuration((agent.ended ?? now()) - agent.created), `${formatTokens(agent.tokens)} tokens`];
		const question = agent.question ? ` · asks: "${oneLine(agent.question.text, 60)}"` : "";
		return `${parts.join(" · ")} — ${firstLine(agent.spec.task, 60)}${question}`;
	}

	function statusLines(node: Node, depth = 0): string[] {
		return node.children.flatMap((agent) => [`${"  ".repeat(depth)}${statusLine(agent)}`, ...(agent.node ? statusLines(agent.node, depth + 1) : [])]);
	}

	async function status(node: Node, id: string | undefined): Promise<string> {
		if (!id) return statusLines(node).join("\n") || "You have no agents.";
		const agent = lookup(node, id);
		if (!agent) throw unknown(node, id);
		const messages = agent.handle ? agent.handle.session.messages : agent.path ? await readMessages(agent.path).catch(() => []) : [];
		const recent = messages.filter((message: any) => message.role !== "system").slice(-10).map(describeMessage);
		return [
			statusLine(agent),
			`Model: ${agent.spec.model} · thinking ${agent.spec.thinking} · cwd ${agent.spec.cwd}`,
			agent.path && `Transcript: ${agent.path}`,
			isActive(agent) && `Activity: ${agent.activity}`,
			agent.error && `Error: ${agent.error}`,
			recent.length && `Recent messages:\n${recent.join("\n")}`,
			!isActive(agent) && agent.text && `Final message:\n${agent.text}`,
		].filter(Boolean).join("\n");
	}

	// --- tools -------------------------------------------------------------------------------

	function agentTools(node: Node): ToolDefinition<any, any>[] {
		const isMain = node === main;
		// A child's own context only knows its own model; spawning uses the main session's.
		const useCtx = (ctx: ExtensionContext) => {
			if (!isMain) return env!.ctx;
			env = { pi, ctx };
			return ctx;
		};
		const task = Type.Object({
			task: Type.String({ description: "A complete brief: the objective, what to return, which tools and sources to use, and boundaries such as files it owns" }),
			context: Type.Optional(stringEnum(["fresh", "fork"] as const, "fresh (default): only the brief. fork: a copy of your conversation, then the brief")),
			model: Type.Optional(Type.String({ description: "provider/model-id; default: your model" })),
			thinking: Type.Optional(stringEnum(THINKING, "Thinking level; default: yours")),
			tools: Type.Optional(Type.Array(Type.String(), { description: "Only these tools; default: all of yours" })),
			cwd: Type.Optional(Type.String({ description: "Working directory; default: yours" })),
			timeout: Type.Optional(Type.Number({ minimum: 0, description: "Minutes of working time before it must wrap up; 0 for none" })),
			files: Type.Optional(Type.Array(Type.String(), { description: "The only files or folders it may edit or write. Does not restrict bash." })),
			...(isMain ? {
				spawn: Type.Optional(Type.Boolean({ description: "Let this agent launch and manage its own agents (one level only)" })),
				maxRuns: Type.Optional(Type.Number({ minimum: 1, description: "With spawn: most launches plus resumes it may make; default 30" })),
			} : {}),
		});
		return [
			{
				...renderers("agent_spawn"),
				name: "agent_spawn", label: "Spawn agents",
				description: "Start background agents and return at once. Each agent's final message arrives later as a message that wakes you. Several tasks in one call form a group that reports once, when all have finished. Agents can't see each other or your conversation unless context is fork, so write each task as a complete brief. Never give two agents the same files to write; use files to enforce ownership. Don't wait or poll: end your turn and you will be woken.",
				parameters: Type.Object({ tasks: Type.Array(task, { minItems: 1 }) }),
				execute: async (_id, params: { tasks: TaskSpec[] }, _signal, _update, ctx) => spawn(node, params.tasks, useCtx(ctx)),
			},
			{
				...renderers("agent_send"),
				name: "agent_send", label: "Message agent",
				description: "Send a message to one of your agents. A running agent sees it after its current step; an agent waiting on ask gets it as the answer; a finished, stopped, or interrupted agent resumes with it.",
				parameters: Type.Object({ id: Type.String(), message: Type.String() }),
				execute: async (_id, params: { id: string; message: string }, _signal, _update, ctx) => {
					useCtx(ctx);
					return { content: [{ type: "text", text: await send(node, params.id, params.message) }], details: undefined };
				},
			},
			{
				...renderers("agent_stop"),
				name: "agent_stop", label: "Stop agents",
				description: "Stop agents, and any agents they started. Stopped agents send no result and can be resumed later with agent_send. Omit ids to stop all of your agents.",
				parameters: Type.Object({ ids: Type.Optional(Type.Array(Type.String())) }),
				execute: async (_id, params: { ids?: string[] }, _signal, _update, ctx) => {
					useCtx(ctx);
					return { content: [{ type: "text", text: await stop(node, params.ids) }], details: undefined };
				},
			},
			{
				...renderers("agent_status"),
				name: "agent_status", label: "Agent status",
				description: "List your agents, or with an id, show one agent's activity, recent messages, result, and transcript path. Results arrive on their own; don't use this to poll.",
				parameters: Type.Object({ id: Type.Optional(Type.String()) }),
				execute: async (_id, params: { id?: string }, _signal, _update, ctx) => {
					useCtx(ctx);
					return { content: [{ type: "text", text: await status(node, params.id) }], details: undefined };
				},
			},
		];
	}

	// --- quitting and reopening ----------------------------------------------------------------

	async function shutdown() {
		closing = true;
		try {
			for (const agent of main.children) await stopAgent(agent, "interrupted", "session closed");
		} finally {
			agents.clear();
			groups.clear();
			main.children = [];
			main.runs = 0;
			closing = false;
			changed();
		}
	}

	/** `auto` skips the question, for a deliberate /reload. */
	async function reconcile(ctx: ExtensionContext, auto = false) {
		const records = await readFolder(await dir());
		const mainEntries = ctx.sessionManager.getEntries() as Parameters<typeof spawned>[0];
		for (const record of records) {
			const parent = record.parentId ? agents.get(record.parentId)?.node : main;
			if (parent) restore(record, parent, ctx);
		}
		// Children that were still queued have no transcript; their parent's spawn record has the task.
		const spawners: [Node, Parameters<typeof spawned>[0]][] = [[main, mainEntries]];
		for (const agent of agents.values()) if (agent.node && agent.path) spawners.push([agent.node, await readEntries(agent.path).catch(() => [])]);
		for (const [node, entries] of spawners) {
			for (const record of spawned(entries)) if (!agents.has(record.id)) restore(record, node, ctx);
			const delivered = deliveredEnds(entries);
			const undelivered = node.children.filter((agent) => ["done", "failed", "timeout"].includes(agent.state) && agent.endId && !delivered.has(agent.endId));
			// shortcut: groups aren't rebuilt after a restart, so results report one agent at a time; rebuild them from the start entries' groupId if that gets noisy.
			for (const agent of undelivered) deliverResults(node, [agent], false);
		}
		const interrupted = [...agents.values()].filter((agent) => agent.state === "interrupted");
		changed();
		// Next tick, so the question doesn't take focus before other session_start handlers run.
		if (interrupted.length) setTimeout(() => void askToResume(ctx, interrupted, auto), 0);
	}

	async function askToResume(ctx: ExtensionContext, interrupted: Agent[], auto: boolean) {
		const asking = interrupted.filter((agent) => agent.openAsk).length;
		const queued = interrupted.filter((agent) => !agent.path).length;
		const parts = [[interrupted.length - asking - queued, "running"], [asking, "waiting on a question"], [queued, "queued"]].filter(([count]) => count).map(([count, label]) => `${count} ${label}`);
		const title = `${interrupted.length} agent${interrupted.length === 1 ? " was" : "s were"} interrupted: ${parts.join(", ")}.`;
		const choice = auto ? "Resume all" : ctx.hasUI ? await ctx.ui.select(title, ["Resume all", "Leave stopped"]) : undefined;
		if (auto) ctx.ui.notify(`Resumed ${interrupted.length} agent${interrupted.length === 1 ? "" : "s"} after reload.`, "info");
		if (choice !== "Resume all") {
			const ids = main.children.filter((agent) => agent.state === "interrupted").map((agent) => agent.id);
			if (ids.length) main.deliver({ customType: NOTE, details: { ids }, content: `Agents ${ids.join(", ")} were interrupted when Pi stopped and were left stopped. Resume one with agent_send.` }, false);
			return;
		}
		for (const agent of interrupted) {
			if (agent.state !== "interrupted") continue;
			if (agent.openAsk) {
				const text = agent.openAsk;
				agent.openAsk = undefined;
				agent.question = { text, answer: (answer) => resume(agent, `Your parent answered your question: ${answer}`) };
				setState(agent, "asking");
				agent.parent.deliver({ customType: ASK, details: { id: agent.id, question: text }, content: askText(agent.id, text) }, true);
			} else if (agent.idle && agent.node?.children.some((child) => child.state === "interrupted")) {
				// It had ended its turn and was waiting on its agents; their reports wake it.
				setState(agent, "waiting");
			} else {
				if (!agent.path && agent.spec.context === "fork" && agent.parent === main) agent.fork = forkContext(main, ctx);
				resume(agent, agent.path ? INTERRUPTED : undefined);
			}
		}
	}

	pi.on("session_shutdown", async () => { await shutdown(); });
	pi.on("session_start", async (event, ctx) => {
		env = { pi, ctx };
		await reconcile(ctx, event.reason === "reload");
	});

	for (const tool of agentTools(main)) pi.registerTool(tool);

	// Only the main session can start an orchestrator; it is the one agent allowed to spawn.
	pi.registerTool({
		...renderers(ORCHESTRATE_TOOL),
		name: ORCHESTRATE_TOOL, label: "Orchestrate",
		description: "Hand a multi-part job to an orchestrator agent that plans it, runs builder and reviewer agents, checks their work, and reports back once. Use only when the user asks to orchestrate or hand off a job. Write the brief first: the goal, constraints, the definition of done with an acceptance command if one exists, decisions the user has made, and the working directory. The orchestrator runs on your model with no run or time limit unless you set them, and chooses its own agents' models.",
		parameters: Type.Object({
			brief: Type.String({ description: "The complete brief for the orchestrator" }),
			cwd: Type.Optional(Type.String({ description: "Working directory; default: yours" })),
			model: Type.Optional(Type.String({ description: "provider/model-id for the orchestrator; default: your model" })),
			thinking: Type.Optional(stringEnum(THINKING, "Orchestrator thinking level; default: yours")),
			maxRuns: Type.Optional(Type.Number({ minimum: 0, description: "Most launches plus resumes it may make; default 0, no limit" })),
			timeout: Type.Optional(Type.Number({ minimum: 0, description: "Minutes of its own working time, not counting waiting; default 0, no limit" })),
		}),
		execute: async (_id, params: { brief: string; cwd?: string; model?: string; thinking?: Thinking; maxRuns?: number; timeout?: number }, _signal, _update, ctx) => {
			env = { pi, ctx };
			const models = ctx.modelRegistry.getAvailable().filter((model) => ctx.modelRegistry.hasConfiguredAuth(model));
			// Contracts live beside the transcripts, so they never clutter the project.
			const contract = join(await dir(), "contracts", `${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
			await mkdir(dirname(contract), { recursive: true });
			const registered = new Set(pi.getAllTools().map((tool) => tool.name));
			const task: TaskSpec = {
				task: orchestratorBrief(params.brief, models, contract), spawn: true, noSkills: true,
				// Web tools register only after web_enable, so ask only for tools that exist now.
				tools: ORCHESTRATOR_TOOLS.filter((name) => registered.has(name)),
				maxRuns: params.maxRuns ?? 0, timeout: params.timeout ?? 0,
				...(params.cwd && { cwd: params.cwd }), ...(params.model && { model: params.model }), ...(params.thinking && { thinking: params.thinking }),
			};
			const result = await spawn(main, [task], ctx);
			const id = result.details.agents[0].id;
			return { content: [{ type: "text" as const, text: orchestrateGuidance(id, contract) }], details: result.details };
		},
	});

	return {
		agents, main, listeners,
		context: () => env?.ctx,
		/** A stop from /agents: the parent is told, and woken if it was waiting on this agent. */
		async stopFromUser(agent: Agent) {
			if (!(await stopAgent(agent, "stopped", "stopped by the user"))) return;
			const parent = agent.parent.agent;
			const wake = parent?.state === "waiting" && !parent.node!.children.some(isActive);
			agent.parent.deliver({ customType: NOTE, details: { ids: [agent.id] }, content: `Agent ${agent.id} was stopped by the user.` }, wake);
		},
		resumeFromUser(agent: Agent) {
			if (!isActive(agent)) resume(agent, agent.path ? "Continue your task." : undefined);
		},
	};
}

function describeMessage(message: any): string {
	if (message.role === "user") return `user: ${firstLine(typeof message.content === "string" ? message.content : message.content.map((block: any) => block.text ?? "").join(" "))}`;
	if (message.role === "toolResult") return `  → ${message.isError ? "error: " : ""}${firstLine(message.content.map((block: any) => block.text ?? "").join(" "), 70)}`;
	if (message.role === "assistant") {
		return message.content.map((block: any) => block.type === "toolCall" ? `tool: ${toolLine(block.name, block.arguments)}` : block.type === "text" ? `assistant: ${firstLine(block.text)}` : "").filter(Boolean).join("\n");
	}
	return `${message.role}: ${firstLine(typeof message.content === "string" ? message.content : "")}`;
}

function askText(id: string, question: string): string {
	return `Agent ${id} asks:\n${question}\n\nAnswer with agent_send({ id: "${id}", message }).`;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export default function agentsExtension(pi: ExtensionAPI) {
	registerAgentsUi(pi, registerAgents(pi));
}
