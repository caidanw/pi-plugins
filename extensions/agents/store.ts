import { open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { messageText } from "../btw/core.ts";

/** Custom entry and message types this extension writes. */
export const START = "agent-start", END = "agent-end", RESULT = "agent-result", ASK = "agent-ask", NOTE = "agent-note";
/** Marks a queued child that was stopped before it started, so it has no transcript to say so. */
export const STOPPED = "agent-stopped";

export type EndState = "done" | "failed" | "timeout" | "stopped" | "interrupted";
export type TaskSpec = {
	task: string; context?: "fresh" | "fork"; model?: string; thinking?: string; tools?: string[];
	cwd?: string; timeout?: number; files?: string[]; spawn?: boolean; maxRuns?: number;
	/** Leave the skills list out of the agent's prompt. Set for orchestrators, which manage rather than write code. */
	noSkills?: boolean;
};
export type StartData = { id: string; parentId?: string; groupId?: string; spec: TaskSpec };
export type ChildRecord = StartData & {
	path: string;
	/** "interrupted" when no end entry follows the child's last message: it was active when Pi stopped. */
	state: EndState;
	endId?: string;
	/** The last message is a finished assistant turn, so the child was idle, not mid-run. */
	turnEnded: boolean;
	openAsk?: { toolCallId: string; question: string };
	text: string;
	tokens: number;
	cost: number;
};
/** Details stored on `agent_spawn` tool results and `agent-result` messages. */
export type SpawnDetails = { groupId?: string; agents: { id: string; state: string; spec: TaskSpec }[] };
export type ResultDetails = { agents: { id: string; endId: string; state: EndState; summary?: string; elapsed?: number; tokens?: number }[] };
type Entry = { type: string; id?: string; customType?: string; data?: any; details?: any; message?: any };

export const agentsDir = (agentDir: string, mainSessionId: string) => join(agentDir, "subagents", mainSessionId);

/** Pi names session files `<timestamp>_<id>.jsonl`. */
export async function findChildFile(dir: string, id: string): Promise<string | undefined> {
	const name = (await readdir(dir).catch(() => [])).find((name) => name.endsWith(`_${id}.jsonl`));
	return name && join(dir, name);
}

export function createChild(sdk: { SessionManager: typeof SessionManager }, dir: string, cwd: string, start: StartData): SessionManager {
	const manager = sdk.SessionManager.create(cwd, dir, { id: start.id });
	// Pi buffers this until the task message is appended, then writes both.
	manager.appendCustomEntry(START, start);
	return manager;
}

export async function readEntries(path: string): Promise<Entry[]> {
	const entries: Entry[] = [];
	for (const line of (await readFile(path, "utf8")).split("\n")) {
		if (!line.trim()) continue;
		try { entries.push(JSON.parse(line)); } catch { /* a crash can leave a partial last line */ }
	}
	return entries;
}

/** The conversation in a transcript, without system messages. */
export async function readMessages(path: string): Promise<any[]> {
	return (await readEntries(path)).flatMap((entry) => entry.type === "message" && entry.message.role !== "system" ? [entry.message] : []);
}

export async function readChild(path: string): Promise<ChildRecord | undefined> {
	const entries = await readEntries(path);
	const start: StartData | undefined = entries.find((entry) => entry.type === "custom" && entry.customType === START)?.data;
	if (!start) return undefined;
	const record: ChildRecord = { ...start, path, state: "interrupted", turnEnded: false, text: "", tokens: 0, cost: 0 };
	let asks = new Map<string, string>();
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === END) {
			record.state = entry.data.state;
			record.endId = entry.id;
			continue;
		}
		const message = entry.type === "message" ? entry.message : undefined;
		if (!message || message.role === "system") continue;
		// Aborting mid-tool leaves an empty aborted reply; it is not part of the conversation.
		if (message.role === "assistant" && message.stopReason === "aborted" && !message.content?.length) continue;
		// Any conversation after an end entry means the child was resumed.
		record.state = "interrupted";
		record.endId = undefined;
		record.turnEnded = message.role === "assistant" && message.stopReason !== "toolUse";
		if (message.role !== "toolResult") asks = new Map();
		if (message.role === "assistant") {
			record.text = messageText(message.content) || record.text;
			record.tokens += message.usage?.totalTokens ?? 0;
			record.cost += message.usage?.cost?.total ?? 0;
			for (const block of message.content ?? []) {
				if (block?.type === "toolCall" && block.name === "ask") asks.set(block.id, String(block.arguments?.question ?? ""));
			}
		}
		// An ask cut off by quitting stays open so its question can be sent again.
		if (message.role === "toolResult" && !message.details?.interrupted) asks.delete(message.toolCallId);
	}
	const [pending] = asks;
	if (pending) record.openAsk = { toolCallId: pending[0], question: pending[1] };
	return record;
}

export async function readFolder(dir: string): Promise<ChildRecord[]> {
	// File names start with a timestamp, so sorting gives spawn order.
	const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".jsonl")).sort();
	const records = await Promise.all(names.map((name) => readChild(join(dir, name))));
	return records.filter((record) => record !== undefined);
}

/** Children a session spawned, from its `agent_spawn` tool results, minus queued ones it stopped. Finds children that were still queued. */
export function spawned(entries: readonly Entry[]): { id: string; groupId?: string; spec: TaskSpec }[] {
	const stopped = new Set(entries.flatMap((entry) => entry.type === "custom" && entry.customType === STOPPED ? [entry.data?.id] : []));
	return entries.flatMap((entry) => {
		const message = entry.type === "message" ? entry.message : undefined;
		if (message?.role !== "toolResult" || message.toolName !== "agent_spawn") return [];
		const details = message.details as SpawnDetails | undefined;
		return (details?.agents ?? []).filter(({ id }) => !stopped.has(id)).map(({ id, spec }) => ({ id, groupId: details?.groupId, spec }));
	});
}

/** End entry IDs whose results reached this session. A resumed child ends again with a new end ID. */
export function deliveredEnds(entries: readonly Entry[]): Set<string> {
	const ends = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== RESULT) continue;
		for (const agent of (entry.details as ResultDetails | undefined)?.agents ?? []) ends.add(agent.endId);
	}
	return ends;
}

async function readHeader(path: string): Promise<{ id: string; parentSession?: string } | undefined> {
	const handle = await open(path, "r").catch(() => undefined);
	if (!handle) return undefined;
	try {
		const { buffer, bytesRead } = await handle.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, 0);
		const header = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8").split("\n")[0]);
		return header?.type === "session" && typeof header.id === "string" ? header : undefined;
	} catch { return undefined; }
	finally { await handle.close(); }
}

/** Looks for a child in the folders of the sessions this one was forked from, nearest first. */
export async function findInForkHistory(agentDir: string, parentSession: string | undefined, id: string): Promise<string | undefined> {
	const seen = new Set<string>();
	for (let path = parentSession; path && !seen.has(path);) {
		seen.add(path);
		const header = await readHeader(path);
		if (!header) return undefined;
		const found = await findChildFile(agentsDir(agentDir, header.id), id);
		if (found) return found;
		path = header.parentSession;
	}
	return undefined;
}
