import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { SessionProjection } from "@earendil-works/pi-coding-agent";

type Message = SessionProjection["messages"][number];
export const LOCAL_TOOLS = new Set(["read", "grep", "find", "ls", "edit", "write"]);
export const WRAPPERS = new Set(["codemode", "tool_search"]);

export function needsApproval(name: string, readOnlyHint?: boolean): boolean {
	return name === "bash" || name === "powershell" || (!LOCAL_TOOLS.has(name) && !WRAPPERS.has(name) && readOnlyHint !== true);
}

export function snapshot(messages: readonly Message[]): Message[] {
	const copy = structuredClone(messages.filter((message) => message.role !== "system"));
	let batchStart = -1;
	const pending = new Set<string>();
	for (let i = 0; i < copy.length; i++) {
		const message = copy[i];
		if (message.role === "assistant") {
			if (pending.size) return copy.slice(0, batchStart);
			const calls = message.content.filter((block) => block.type === "toolCall");
			if (calls.length) {
				batchStart = i;
				for (const call of calls) pending.add(call.id);
			}
		} else if (message.role === "toolResult" && !pending.delete(message.toolCallId)) {
			throw new Error("Cannot fork context with an orphaned tool result");
		}
	}
	return pending.size ? copy.slice(0, batchStart) : copy;
}

export function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap((block) => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");
}

export class Redactor {
	private values = new Set<string>();

	observe(text: string): void {
		for (const match of text.matchAll(/(?:^|\n)\s*(?:export\s+)?[\w.-]+\s*=\s*(.*)/g)) {
			const value = match[1].trim().replace(/^(["'])(.*)\1$/, "$2");
			if (value) this.values.add(value);
		}
		for (const match of text.matchAll(/\b(?:sk-[\w-]+|gh[pousr]_[\w]+|Bearer\s+[\w.+/=-]+)/g)) this.values.add(match[0]);
		for (const match of text.matchAll(/"[\w.-]*(?:token|secret|password|api_key)[\w.-]*"\s*:\s*"([^"\n]+)"/gi)) this.values.add(match[1]);
	}

	clean(text: string): string {
		let result = stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
		for (const value of [...this.values].sort((a, b) => b.length - a.length)) result = result.replaceAll(value, "[redacted]");
		return result.replace(/\b([\w.-]*(?:TOKEN|SECRET|PASSWORD|API_KEY)[\w.-]*)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
	}
}

export async function canonicalPath(path: string): Promise<string> {
	const absolute = resolve(path);
	try { return await realpath(absolute); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(absolute) === absolute) throw error;
		return resolve(await canonicalPath(dirname(absolute)), basename(absolute));
	}
}

export type MainActivity = { touched: Set<string>; opaque: Set<string>; epoch: number };

/** Native edit/write already hold Pi's shared file queue when calling these operations. */
export class FileGuard {
	readonly changed = new Set<string>();
	private versions = new Map<string, { content: Buffer; epoch: number }>();

	private signal: AbortSignal;
	private main: MainActivity;
	private redactor: Redactor;
	private approveGitFile: (path: string) => Promise<boolean>;

	constructor(signal: AbortSignal, main: MainActivity, redactor: Redactor, approveGitFile: (path: string) => Promise<boolean>) {
		this.signal = signal;
		this.main = main;
		this.redactor = redactor;
		this.approveGitFile = approveGitFile;
	}

	async read(path: string): Promise<Buffer> {
		const target = await canonicalPath(path);
		const epoch = this.main.epoch;
		const content = await readFile(target);
		if (!this.versions.has(target)) this.versions.set(target, { content: Buffer.from(content), epoch });
		this.redactor.observe(content.toString("utf8"));
		return content;
	}

	async write(path: string, content: string): Promise<void> {
		const target = await canonicalPath(path);
		this.signal.throwIfAborted();
		if ((target.split(sep).includes(".git") || resolve(path).split(sep).includes(".git")) && !(await this.approveGitFile(target))) {
			throw new Error("Git metadata edits require approval");
		}
		const epoch = this.main.epoch;
		const current = await readFile(target).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return undefined;
		});
		const version = this.versions.get(target);
		if (current && (!version || !current.equals(version.content) || version.epoch !== epoch)) throw new Error("Stale or unread file; refusing side edit");
		if (!current && version) throw new Error("File was removed after it was read");
		if (await canonicalPath(path) !== target) throw new Error("File target changed during side edit");
		this.signal.throwIfAborted();
		if (this.main.opaque.size || this.main.touched.has(target) || this.main.epoch !== epoch) throw new Error("Main-agent activity conflicts with this side edit");
		// ponytail: native queue protects participating edits, not external processes; this is not a filesystem sandbox.
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, content, { encoding: "utf8", mode: 0o600 });
		this.changed.add(target);
		this.versions.set(target, { content: Buffer.from(content), epoch });
		if (/(?:^|\.)env(?:\.|$)/i.test(basename(target))) this.redactor.observe(content);
	}
}
