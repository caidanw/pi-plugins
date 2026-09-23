import assert from "node:assert/strict";
import test from "node:test";
import sessionTitleExtension, { titleModelCandidates } from "../extensions/session-title.ts";

const preferred = { provider: "openai-codex", id: "gpt-6-luna" };
const second = { provider: "openai-codex", id: "gpt-5.6-luna" };
const haiku = { provider: "anthropic", id: "claude-haiku-4-5" };

test("session titles consider only the ordered, OAuth-authenticated small models", () => {
	const active = { provider: "anthropic", id: "claude-opus-5" };
	const apiMini = { provider: "openai", id: "gpt-5.4-mini" };
	const spark = { provider: "openai-codex", id: "gpt-5.3-codex-spark" };
	const available = [active, haiku, spark, apiMini, second, preferred];
	const oauth = new Set([active, spark, haiku, second, preferred]);

	assert.deepEqual(titleModelCandidates(available, (model) => oauth.has(model)), [preferred, second, haiku]);
	assert.deepEqual(titleModelCandidates(available, () => false), []);
});

test("failed preferred model falls back and warns about the selected model", async () => {
	let command;
	let title;
	const notifications = [];
	const attempts = [];
	const pi = {
		registerCommand: (_name, options) => { command = options.handler; },
		on: () => {},
		setSessionName: (name) => { title = name; },
	};
	sessionTitleExtension(pi);
	const ctx = {
		waitForIdle: async () => {},
		sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "Name this session" } }] },
		model: preferred,
		modelRegistry: {
			getAvailable: () => [preferred, second, haiku],
			isUsingOAuth: () => true,
			complete: async (model) => {
				attempts.push(model.id);
				return model === preferred
					? { stopReason: "error", errorMessage: "model is not supported" }
					: { stopReason: "stop", content: [{ type: "text", text: "A useful title" }] };
			},
		},
		ui: { notify: (message, level) => notifications.push([message, level]) },
	};

	await command("", ctx);
	assert.equal(title, "A useful title");
	assert.deepEqual(attempts, ["gpt-6-luna", "gpt-5.6-luna"]);
	assert.deepEqual(notifications, [["Preferred title model openai-codex/gpt-6-luna unavailable; used openai-codex/gpt-5.6-luna instead", "warning"]]);
});
