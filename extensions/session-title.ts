import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const SUBSCRIPTION_MODEL_KEYS = [
	"openai-codex/gpt-6-luna",
	"openai-codex/gpt-5.6-luna",
	"anthropic/claude-haiku-4-5",
];
const MAX_CONTEXT_CHARS = 24_000;

type NamedModel = { provider: string; id: string };
type MessageEntry = {
	type: string;
	message?: { role?: string; content?: unknown };
};

export function titleModelCandidates<T extends NamedModel>(
	available: readonly T[],
	isUsingOAuth: (model: T) => boolean,
): T[] {
	return SUBSCRIPTION_MODEL_KEYS.flatMap((key) =>
		available.find((candidate) => `${candidate.provider}/${candidate.id}` === key) ?? []
	).filter(isUsingOAuth);
}

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is { type: "text"; text: string } =>
			typeof block === "object" && block !== null && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

function conversation(entries: MessageEntry[]): string {
	const transcript = entries.flatMap((entry) => {
		const message = entry.message;
		const role = message?.role;
		if (entry.type !== "message" || !message || (role !== "user" && role !== "assistant")) return [];
		const content = text(message.content).trim();
		return content ? [`${role}: ${content}`] : [];
	}).join("\n");

	if (transcript.length <= MAX_CONTEXT_CHARS) return transcript;
	return `${transcript.slice(0, MAX_CONTEXT_CHARS / 2)}\n[…]\n${transcript.slice(-MAX_CONTEXT_CHARS / 2)}`;
}

function cleanTitle(value: string): string {
	return value
		.replace(/^[\s#*`"']+|[\s#*`"']+$/g, "")
		.replace(/\s+/g, " ")
		.slice(0, 80)
		.trim();
}

async function generateTitle(ctx: ExtensionContext, transcript: string): Promise<{ title: string; model: string }> {
	const models = titleModelCandidates(
		ctx.modelRegistry.getAvailable(),
		(candidate) => ctx.modelRegistry.isUsingOAuth(candidate),
	);
	if (!models.length) throw new Error("No OAuth-authenticated small model available for session naming");

	const failures: string[] = [];
	for (const model of models) {
		const key = `${model.provider}/${model.id}`;
		try {
			const response = await ctx.modelRegistry.complete(model, {
				systemPrompt: "Create stable, concise coding-session titles. Output only the title.",
				messages: [{
					role: "user",
					content: [{
						type: "text",
						text: `Name this coding session in 3-7 words. Describe the overall task, not recent progress, status, or next steps.\n\n<conversation>\n${transcript}\n</conversation>`,
					}],
					timestamp: Date.now(),
				}],
			}, {
				maxTokens: 40,
				cacheRetention: "none",
				signal: AbortSignal.timeout(15_000),
			});

			if (response.stopReason === "error") throw new Error(response.errorMessage ?? "Title generation failed");
			const title = cleanTitle(response.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map((block) => block.text)
				.join(" "));
			if (!title) throw new Error("Title model returned an empty response");
			return { title, model: key };
		} catch (error) {
			failures.push(`${key}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	throw new Error(`All title models failed: ${failures.join("; ")}`);
}

export default function sessionTitleExtension(pi: ExtensionAPI) {
	let shouldAutoName = false;

	async function nameSession(ctx: ExtensionContext, transcript: string) {
		try {
			const { title, model } = await generateTitle(ctx, transcript);
			pi.setSessionName(title);
			if (model !== SUBSCRIPTION_MODEL_KEYS[0]) {
				ctx.ui.notify(`Preferred title model ${SUBSCRIPTION_MODEL_KEYS[0]} unavailable; used ${model} instead`, "warning");
			}
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`Could not name session: ${message}`, "warning");
		}
	}

	pi.on("session_start", (_event, ctx) => {
		const hasAssistantReply = ctx.sessionManager.getBranch().some(
			(entry) => entry.type === "message" && entry.message?.role === "assistant",
		);
		shouldAutoName = !pi.getSessionName() && !hasAssistantReply;
	});

	pi.on("agent_settled", async (_event, ctx) => {
		if (!shouldAutoName || pi.getSessionName()) return;
		shouldAutoName = false;
		await nameSession(ctx, conversation(ctx.sessionManager.getBranch()));
	});

	pi.registerCommand("rename-session", {
		description: "Regenerate the session title from the conversation",
		handler: async (_args, ctx) => {
			await ctx.waitForIdle();
			const transcript = conversation(ctx.sessionManager.getBranch());
			if (!transcript) {
				ctx.ui.notify("Nothing to name yet", "info");
				return;
			}
			await nameSession(ctx, transcript);
		},
	});
}
