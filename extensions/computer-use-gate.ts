import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ENABLE_TOOL, isComputerUse } from "./lib/computer-use.ts";

/** Keeps the computer-use tools out of the model's context until it asks for them. */
export default function computerUseGate(pi: ExtensionAPI) {
	const tools = () => pi.getAllTools().filter((tool) => isComputerUse(tool.sourceInfo.path)).map((tool) => tool.name);

	pi.on("session_start", () => {
		const gated = new Set(tools());
		if (gated.size) pi.setActiveTools(pi.getActiveTools().filter((name) => !gated.has(name)));
	});

	pi.registerTool({
		name: ENABLE_TOOL, label: "Enable computer use",
		description: "Load the computer-use tools, which see and operate desktop apps and browsers: find windows, read their UI, click, type, and take screenshots. Call this only when the task needs to see or control the screen. The tools are available from your next step.",
		promptSnippet: "Load desktop and browser control tools when a task needs to see or operate apps on screen.",
		parameters: Type.Object({}),
		execute: async () => {
			const names = tools();
			if (!names.length) return { content: [{ type: "text", text: "Computer use isn't installed." }], details: undefined };
			pi.setActiveTools([...new Set([...pi.getActiveTools(), ...names])]);
			return { content: [{ type: "text", text: `Enabled: ${names.join(", ")}.` }], details: undefined };
		},
	});
}
