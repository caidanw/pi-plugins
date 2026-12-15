import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/** The workflow text ships with the extension, so it matches the agent tools of this version. */
export const ORCHESTRATE_DIR = fileURLToPath(new URL("./orchestrate/", import.meta.url));
export const ORCHESTRATE_TOOL = "agent_orchestrate";
export const ORCHESTRATE_MESSAGE = "agent-orchestrate";

/**
 * What an orchestrator needs to manage: files and shell for checks and small fixes, codemode to batch steps,
 * and the web to answer its agents' questions. Its `agent_*` tools and `ask` are always added.
 * `web_enable` loads the web tools when the main session hasn't yet.
 */
export const ORCHESTRATOR_TOOLS = ["read", "bash", "edit", "write", "codemode", "web_enable", "web_search", "fetch_content", "get_search_content"];

/** What `/orchestrate <goal>` asks the main session to do. Read on every run, so edits apply after `/reload`. */
export async function orchestrateMessage(goal: string, dir = ORCHESTRATE_DIR): Promise<string> {
	const template = await readFile(`${dir}command.md`, "utf8");
	return template.replaceAll("{{goal}}", goal).replaceAll("{{tool}}", ORCHESTRATE_TOOL).trim();
}

/**
 * The orchestrator's task: the main session's brief, plus what code supplies so nobody has to copy it:
 * the playbook's path (the main session never reads the playbook) and the models it may hand out.
 */
export function orchestratorBrief(brief: string, models: readonly { provider: string; id: string }[], contract: string, dir = ORCHESTRATE_DIR): string {
	const byProvider = new Map<string, string[]>();
	for (const model of models) byProvider.set(model.provider, [...byProvider.get(model.provider) ?? [], model.id]);
	const list = [...byProvider].map(([provider, ids]) => `- ${provider}: ${ids.join(", ")}`).join("\n");
	return [
		`Read and follow the playbook at ${dir}orchestrator.md first.`,
		`If the job needs a contract, write it to ${contract}.`,
		"",
		brief.trim(),
		"",
		"Models you can give your agents (pass as provider/model-id):",
		list || "- only your own model",
	].join("\n");
}

/** The tool's result: what the main session does while the orchestrator runs. */
export function orchestrateGuidance(id: string, contract: string): string {
	return `Started orchestrator ${id}. Its contract, if the job needs one, will be at ${contract}. Tell the user in one line that it started, then end your turn.
- Its final report is the only result that wakes you; check agent_status only when the user asks.
- Keep answering the user's other messages normally.
- If it asks a question, answer from this conversation when the answer is here; otherwise ask the user and send their answer with agent_send.
- When the final report arrives, verify before you answer: run its acceptance or "How to check it" command and spot-read the files it names. Then tell the user in plain words what was built, what you verified, and what is still open.`;
}
