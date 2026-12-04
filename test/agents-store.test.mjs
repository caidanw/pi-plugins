import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentsDir, createChild, deliveredEnds, END, findChildFile, findInForkHistory, readChild, readFolder, RESULT, spawned, START } from "../extensions/agents/store.ts";

const usage = (tokens) => ({ totalTokens: tokens, cost: { total: tokens / 1000 } });
const user = (text) => ({ type: "message", message: { role: "user", content: text } });
const say = (text, tokens = 10) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage: usage(tokens) } });
const call = (id, name, args, tokens = 10) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse", usage: usage(tokens) } });
const result = (id, name, details) => ({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: "ok" }], details } });
const start = (id, extra = {}) => ({ type: "custom", customType: START, data: { id, spec: { task: `task ${id}` }, ...extra } });
const end = (id, state) => ({ type: "custom", id, customType: END, data: { state, reason: "test" } });
const header = (id, parentSession) => ({ type: "session", version: 3, id, timestamp: "2026-12-02T00:00:00.000Z", cwd: "/tmp", parentSession });

async function writeSession(path, entries, tail = "") {
	await writeFile(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n" + tail);
}

async function withDir(fn) {
	const dir = await mkdtemp(join(tmpdir(), "agents-store-"));
	try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("child records reflect end entries, resumes, crashes, and usage", () => withDir(async (dir) => {
	await writeSession(join(dir, "1_done01.jsonl"), [header("done01"), start("done01", { parentId: "orch01", groupId: "g1" }), user("go"), say("Result A", 5), end("e1", "done")]);
	await writeSession(join(dir, "2_resum1.jsonl"), [header("resum1"), start("resum1"), user("go"), say("first", 5), end("e2", "done"), user("follow up"), call("c1", "bash", { command: "ls" }, 7)]);
	await writeSession(join(dir, "3_stop01.jsonl"), [header("stop01"), start("stop01"), user("go"), say("partial"), end("e3", "stopped")]);
	await writeSession(join(dir, "4_idle01.jsonl"), [header("idle01"), start("idle01"), user("go"), say("waiting on workers")], '{"type":"message","mess');
	await writeSession(join(dir, "5_nostrt.jsonl"), [header("nostrt"), user("not ours")]);
	const records = await readFolder(dir);
	assert.deepEqual(records.map((record) => [record.id, record.state, record.endId, record.turnEnded]), [
		["done01", "done", "e1", true],
		["resum1", "interrupted", undefined, false],
		["stop01", "stopped", "e3", true],
		["idle01", "interrupted", undefined, true],
	]);
	const [done] = records;
	assert.equal(done.parentId, "orch01");
	assert.equal(done.groupId, "g1");
	assert.equal(done.spec.task, "task done01");
	assert.equal(done.text, "Result A");
	assert.equal(records[1].tokens, 12);
	assert.equal(records[1].text, "first");
	assert.equal(await findChildFile(dir, "stop01"), join(dir, "3_stop01.jsonl"));
	assert.equal(await findChildFile(dir, "missing"), undefined);
	assert.deepEqual(await readFolder(join(dir, "missing")), []);
}));

test("an unanswered ask stays open after a crash or quit, but not once answered", () => withDir(async (dir) => {
	const asking = [header("ask001"), start("ask001"), user("go"), call("q1", "ask", { question: "Which DOM id?" })];
	await writeSession(join(dir, "crash.jsonl"), asking);
	const aborted = { type: "message", message: { role: "assistant", content: [], stopReason: "aborted" } };
	await writeSession(join(dir, "quit.jsonl"), [...asking, result("q1", "ask", { interrupted: true }), aborted, end("e1", "interrupted")]);
	await writeSession(join(dir, "answered.jsonl"), [...asking, result("q1", "ask")]);
	await writeSession(join(dir, "redelivered.jsonl"), [...asking, result("q1", "ask", { interrupted: true }), end("e1", "interrupted"), user("The parent answered: #display")]);
	const open = { toolCallId: "q1", question: "Which DOM id?" };
	assert.deepEqual((await readChild(join(dir, "crash.jsonl"))).openAsk, open);
	const quit = await readChild(join(dir, "quit.jsonl"));
	assert.deepEqual(quit.openAsk, open);
	assert.equal(quit.state, "interrupted");
	assert.equal(quit.turnEnded, false);
	assert.equal((await readChild(join(dir, "answered.jsonl"))).openAsk, undefined);
	assert.equal((await readChild(join(dir, "redelivered.jsonl"))).openAsk, undefined);
}));

test("spawned and delivered scans read tool results and result messages", () => {
	const entries = [
		result("s1", "agent_spawn", { groupId: "g1", agents: [{ id: "aaa111", state: "running", spec: { task: "a" } }, { id: "bbb222", state: "queued", spec: { task: "b" } }] }),
		result("s2", "agent_spawn", { agents: [{ id: "ccc333", state: "running", spec: { task: "c" } }] }),
		result("x", "read"),
		{ type: "custom_message", customType: RESULT, details: { agents: [{ id: "aaa111", endId: "e1", state: "done" }, { id: "bbb222", endId: "e2", state: "failed" }] } },
		{ type: "custom_message", customType: "other", details: { agents: [{ endId: "nope" }] } },
	];
	assert.deepEqual(spawned(entries), [
		{ id: "aaa111", groupId: "g1", spec: { task: "a" } },
		{ id: "bbb222", groupId: "g1", spec: { task: "b" } },
		{ id: "ccc333", groupId: undefined, spec: { task: "c" } },
	]);
	assert.deepEqual([...deliveredEnds(entries)], ["e1", "e2"]);
});

test("fork history finds children of earlier main sessions and stops on cycles", () => withDir(async (agentDir) => {
	const sessions = join(agentDir, "sessions");
	await mkdir(sessions);
	const first = join(sessions, "first.jsonl"), second = join(sessions, "second.jsonl");
	await writeSession(first, [header("main-1")]);
	await writeSession(second, [header("main-2", first)]);
	await mkdir(agentsDir(agentDir, "main-1"), { recursive: true });
	const child = join(agentsDir(agentDir, "main-1"), "2026_abc123.jsonl");
	await writeSession(child, [header("abc123"), start("abc123")]);
	assert.equal(await findInForkHistory(agentDir, second, "abc123"), child);
	assert.equal(await findInForkHistory(agentDir, first, "abc123"), child);
	assert.equal(await findInForkHistory(agentDir, second, "zzz999"), undefined);
	assert.equal(await findInForkHistory(agentDir, undefined, "abc123"), undefined);
	const a = join(sessions, "a.jsonl"), b = join(sessions, "b.jsonl");
	await writeSession(a, [header("loop-a", b)]);
	await writeSession(b, [header("loop-b", a)]);
	assert.equal(await findInForkHistory(agentDir, a, "abc123"), undefined);
}));

test("real Pi session files round-trip through the store", { skip: !process.env.PI_BTW_TEST_SDK }, () => withDir(async (root) => {
	const sdk = await import(process.env.PI_BTW_TEST_SDK);
	const dir = join(root, "main-1");
	const manager = createChild(sdk, dir, root, { id: "abc123", groupId: "g1", spec: { task: "Build it", model: "test/model" } });
	assert.deepEqual(await readdir(dir).catch(() => []), [], "nothing is written before the task message");
	manager.appendMessage({ role: "user", content: "Build it", timestamp: 1 });
	manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "q1", name: "ask", arguments: { question: "Which file?" } }], api: "openai-responses", provider: "test", model: "model", stopReason: "toolUse", timestamp: 2, usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } } });
	const path = await findChildFile(dir, "abc123");
	let record = await readChild(path);
	assert.equal(record.state, "interrupted");
	assert.equal(record.groupId, "g1");
	assert.equal(record.tokens, 3);
	assert.deepEqual(record.openAsk, { toolCallId: "q1", question: "Which file?" });
	const endId = manager.appendCustomEntry(END, { state: "stopped", reason: "agent_stop" });
	record = await readChild(path);
	assert.equal(record.state, "stopped");
	assert.equal(record.endId, endId);
	const copyDir = join(root, "main-2");
	sdk.SessionManager.forkFrom(path, root, copyDir, { id: "abc123" });
	const copy = await readChild(await findChildFile(copyDir, "abc123"));
	assert.equal(copy.spec.task, "Build it");
	assert.equal(copy.state, "stopped");
}));
