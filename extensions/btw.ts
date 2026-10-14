import { resolve } from "node:path";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { canonicalPath, messageText, Redactor, snapshot, type MainActivity } from "./btw/core.ts";
import { runWorker, type WorkerOptions } from "./btw/worker.ts";

const READ_ONLY = new Set(["read", "grep", "find", "ls", "ffgrep", "fffind", "tool_search", "codemode"]);

type Job = {
	ctx: ExtensionCommandContext;
	sessionId: string;
	leaf: string | null;
	abort: AbortController;
	redactor: Redactor;
	activity: string;
	started: number;
	evidence: string[];
	done: Promise<void>;
	timer?: ReturnType<typeof setInterval>;
};

/** Worker injection keeps lifecycle checks offline without a model or MCP connection. */
export function registerBtw(pi: ExtensionAPI, worker: (options: WorkerOptions) => Promise<string> = runWorker) {
	let active: Job | undefined;
	const main: MainActivity = { touched: new Set(), opaque: new Set(), epoch: 0 };
	const paths = new Map<string, string>();

	function preview(job: Job, status = "Running") {
		if (active !== job || job.ctx.mode !== "tui") return;
		job.ctx.ui.setWidget("btw", (_tui, theme) => ({
			render: (width) => [
				truncateToWidth(theme.fg("accent", `btw · ${status} · ${Math.floor((Date.now() - job.started) / 1_000)}s`), width),
				truncateToWidth(theme.fg("muted", `  ${job.redactor.clean(job.activity).replace(/\s+/g, " ")}`), width),
			],
			invalidate() {},
		}));
	}

	function sameBranch(job: Job): boolean {
		return job.ctx.sessionManager.getSessionId() === job.sessionId
			&& (job.leaf === null || job.ctx.sessionManager.getBranch().some((entry) => entry.id === job.leaf));
	}

	async function stop() {
		const job = active;
		if (!job) return;
		job.abort.abort();
		await job.done;
	}

	pi.on("tool_call", async (event, ctx) => {
		if ((event.toolName === "edit" || event.toolName === "write") && typeof event.input.path === "string") {
			const path = await canonicalPath(resolve(ctx.cwd, event.input.path));
			paths.set(event.toolCallId, path);
			main.touched.add(path);
		}
	});
	pi.on("tool_execution_start", (event) => {
		const readOnly = pi.getAllTools().find((tool) => tool.name === event.toolName)?.annotations?.readOnlyHint;
		if (!READ_ONLY.has(event.toolName) && !readOnly && event.toolName !== "edit" && event.toolName !== "write") {
			main.opaque.add(event.toolCallId);
			main.epoch++;
		}
	});
	pi.on("tool_execution_end", (event) => {
		paths.delete(event.toolCallId);
		if (main.opaque.delete(event.toolCallId)) main.epoch++;
	});
	pi.on("user_bash", () => { main.opaque.add("user-bash"); main.epoch++; });
	pi.on("message_end", (event) => {
		if (event.message.role === "bashExecution" && main.opaque.delete("user-bash")) main.epoch++;
	});
	pi.on("session_before_switch", stop);
	pi.on("session_before_fork", stop);
	pi.on("session_before_tree", stop);
	pi.on("session_shutdown", stop);
	pi.on("session_start", async (_event, ctx) => {
		await stop();
		paths.clear(); main.touched.clear(); main.opaque.clear(); main.epoch++;
		ctx.ui.setWidget("btw", undefined);
	});

	pi.registerCommand("btw", {
		description: "Run a one-off side task in the background; /btw cancel stops it",
		handler: async (args, ctx) => {
			const request = args.trim();
			if (request === "cancel") {
				if (!active) ctx.ui.notify("No /btw task is running", "info");
				else { active.abort.abort(); active.activity = "Cancelling; completed actions will be reported"; preview(active, "Cancelling"); }
				return;
			}
			if (!request) { ctx.ui.notify("Usage: /btw <question or task> · /btw cancel", "info"); return; }
			if (active) { ctx.ui.notify("A /btw task is already running. Use /btw cancel first.", "warning"); return; }
			if (!ctx.model) { ctx.ui.notify("Select a model before starting /btw", "warning"); return; }
			let messages;
			try { messages = snapshot(ctx.sessionManager.buildSessionProjection().messages); }
			catch { ctx.ui.notify("Cannot safely snapshot the current conversation yet", "warning"); return; }
			const redactor = new Redactor();
			redactor.observe(request);
			for (const message of messages) if ("content" in message) redactor.observe(messageText(message.content));
			main.touched = new Set(paths.values());
			const job: Job = {
				ctx, sessionId: ctx.sessionManager.getSessionId(), leaf: ctx.sessionManager.getLeafId(),
				abort: new AbortController(), redactor, started: Date.now(),
				// Avoid displaying the request itself: it may contain a credential to write.
				activity: "Starting side agent", evidence: [], done: Promise.resolve(),
			};
			active = job;
			preview(job);
			if (ctx.mode === "tui") { job.timer = setInterval(() => preview(job), 1_000); job.timer.unref(); }
			const systemPrompt = ctx.getSystemPrompt();
			const workerCtx = { ...ctx }; // Capture model/thinking getters at invocation, not after async setup.
			job.done = (async () => {
				let status = "Completed";
				let answer: string;
				try {
					answer = await worker({
						pi, ctx: workerCtx, request, messages, systemPrompt, signal: job.abort.signal, main, redactor,
						onActivity: (text) => { job.activity = text; preview(job); },
						onEvidence: (text) => { job.evidence.push(text); },
					});
				} catch (error) {
					status = job.abort.signal.aborted ? "Cancelled" : "Failed";
					answer = status === "Cancelled" ? "Side task cancelled. Completed actions were not undone."
						: `Side task failed: ${redactor.clean(error instanceof Error ? error.message : String(error)).slice(0, 500)}. Check recorded actions before retrying.`;
				} finally {
					if (job.timer) clearInterval(job.timer);
				}
				if (job.abort.signal.aborted) status = "Cancelled";
				try {
					if (sameBranch(job)) {
						const content = redactor.clean(`[btw ${status.toLowerCase()}]\n${answer.slice(0, 4_000)}\n${job.evidence.join("\n")}`);
						pi.sendMessage({ customType: "btw-result", content, display: true }, { triggerTurn: false });
					}
				} finally {
					if (active === job) {
						active = undefined;
						if (ctx.mode === "tui") ctx.ui.setWidget("btw", undefined);
					}
				}
			})().catch(() => { if (active === job) active = undefined; });
		},
	});
}

export default function btwExtension(pi: ExtensionAPI) { registerBtw(pi); }
