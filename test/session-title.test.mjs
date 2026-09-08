import assert from "node:assert/strict";
import test from "node:test";
import { titleModelCandidates } from "../extensions/session-title.ts";

test("session titles use only subscription-authenticated models", () => {
	const active = { provider: "openai-codex", id: "gpt-5.4" };
	const apiMini = { provider: "openai", id: "gpt-5.4-mini" };
	const spark = { provider: "openai-codex", id: "gpt-5.3-codex-spark" };
	const subscriptionModels = new Set([active, spark]);
	const isUsingOAuth = (model) => subscriptionModels.has(model);

	assert.deepEqual(titleModelCandidates([active, apiMini, spark], active, isUsingOAuth), [spark, active]);
	assert.deepEqual(titleModelCandidates([active, apiMini], active, () => false), []);
});
