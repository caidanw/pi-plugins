import assert from "node:assert/strict";
import test from "node:test";
import computerUseGate from "../extensions/computer-use-gate.ts";

function fakePi(withComputerUse = true) {
	const tools = new Map(), handlers = new Map();
	let active = ["read", "bash", ...(withComputerUse ? ["observe_ui", "act_ui"] : [])];
	const pi = {
		registerTool: (tool) => tools.set(tool.name, tool),
		on: (name, handler) => handlers.set(name, handler),
		getAllTools: () => [
			...["read", "bash", "computer_use_enable"].map((name) => ({ name, sourceInfo: { path: "/elsewhere/extension.ts" } })),
			...(withComputerUse ? ["observe_ui", "act_ui"].map((name) => ({ name, sourceInfo: { path: "/npm/node_modules/@injaneity/pi-computer-use/extensions/computer-use.ts" } })) : []),
		],
		getActiveTools: () => active,
		setActiveTools: (names) => { active = names; },
	};
	computerUseGate(pi);
	return { pi, tools, handlers, active: () => active };
}

test("computer-use tools start inactive and load when the model asks", async () => {
	const g = fakePi();
	await g.handlers.get("session_start")({ reason: "startup" }, {});
	assert.deepEqual(g.active(), ["read", "bash"]);
	const result = await g.tools.get("computer_use_enable").execute("c", {}, undefined, undefined, {});
	assert.equal(result.content[0].text, "Enabled: observe_ui, act_ui.");
	assert.deepEqual(g.active(), ["read", "bash", "observe_ui", "act_ui"]);
});

test("without computer use installed, the loader says so and changes nothing", async () => {
	const g = fakePi(false);
	await g.handlers.get("session_start")({ reason: "startup" }, {});
	assert.deepEqual(g.active(), ["read", "bash"]);
	assert.equal((await g.tools.get("computer_use_enable").execute("c", {}, undefined, undefined, {})).content[0].text, "Computer use isn't installed.");
});
