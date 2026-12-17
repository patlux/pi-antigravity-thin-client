#!/usr/bin/env node
/**
 * Stand-in for `agy acp` for `resume.mjs`. It never talks to Antigravity or Google:
 * it answers ACP over stdio and keeps each conversation as an agy-shaped SQLite
 * database (`USER_INPUT` steps are type 14) plus a JSON history next to it, so a
 * conversation survives a Pi and mock restart. Every request goes to
 * `<PI_AGY_GEMINI_DIR>/calls.log` for the checks.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { DatabaseSync } from "node:sqlite";

const geminiDir = process.env.PI_AGY_GEMINI_DIR;
if (!geminiDir) throw new Error("PI_AGY_GEMINI_DIR missing");
const convDir = path.join(geminiDir, "antigravity-cli", "conversations");
fs.mkdirSync(convDir, { recursive: true });
const callsLog = path.join(geminiDir, "calls.log");

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const log = (entry) => fs.appendFileSync(callsLog, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
const dbPath = (id) => path.join(convDir, `${id}.db`);
const historyPath = (id) => path.join(convDir, `${id}.history.json`);
const readHistory = (id) => (fs.existsSync(historyPath(id)) ? JSON.parse(fs.readFileSync(historyPath(id), "utf8")) : { cwd: "", items: [] });
const writeHistory = (id, h) => fs.writeFileSync(historyPath(id), JSON.stringify(h));

const openDbs = new Map();

function getConversationDb(id) {
	let db = openDbs.get(id);
	if (!db) {
		db = new DatabaseSync(dbPath(id));
		db.exec("PRAGMA busy_timeout = 1500");
		openDbs.set(id, db);
	}
	return db;
}

function closeConversationDb(id) {
	const db = openDbs.get(id);
	if (!db) return;
	openDbs.delete(id);
	try {
		db.close();
	} catch {
		// Ignore close errors during shutdown.
	}
}

function closeAllConversationDbs() {
	for (const id of Array.from(openDbs.keys())) {
		closeConversationDb(id);
	}
}

function createConversation(id) {
	const db = getConversationDb(id);
	db.exec(`
		PRAGMA journal_mode = WAL;
		CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
		CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
		CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
		CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
		CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
		CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY DEFAULT "main", data blob);
	`);
	db.prepare("INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)").run(id, id);
	db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.from(`mock-meta:default-agy-agent:${id}`));
}

function appendSteps(id, types) {
	const db = getConversationDb(id);
	const next = db.prepare("SELECT COALESCE(MAX(idx) + 1, 0) AS idx FROM steps").get().idx;
	types.forEach((entry, i) => {
		const type = typeof entry === "number" ? entry : entry.type;
		const payload = typeof entry === "number" || !entry.payload ? null : Buffer.from(entry.payload, "utf8");
		db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, 3, ?)").run(next + i, type, payload);
	});
	const prompts = db.prepare("SELECT COUNT(*) AS n FROM steps WHERE step_type = 14").get().n;
	return prompts;
}

function latestStepIndex(id) {
	return getConversationDb(id).prepare("SELECT MAX(idx) AS idx FROM steps").get().idx;
}

function copyStepsThrough(sourceId, targetId, maxStepIndex) {
	const source = getConversationDb(sourceId);
	const target = getConversationDb(targetId);
	const rows = source
		.prepare("SELECT idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format FROM steps WHERE idx <= ? ORDER BY idx")
		.all(maxStepIndex);
	const insert = target.prepare(
		"INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	for (const row of rows) {
		insert.run(
			row.idx,
			row.step_type,
			row.status,
			row.has_subtrajectory,
			row.metadata,
			row.error_details,
			row.permissions,
			row.task_details,
			row.render_info,
			row.step_payload,
			row.step_format,
		);
	}
}

const CONFIG_OPTIONS = [
	{ id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
	{ id: "thought_level", name: "Thinking", type: "select", currentValue: "high", options: ["low", "medium", "high"].map((value) => ({ value, name: value })) },
	{ id: "mode", name: "Mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
];
const sessionResult = (sessionId) => ({ sessionId, configOptions: CONFIG_OPTIONS, _meta: { antigravity: { tier: { id: "ultra", name: "Google AI Ultra" } } } });
const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
/** Prompts agy is still working on, by conversation; `session/cancel` ends them. */
const runningPrompts = new Map();
const delayedCompact = new Set();

const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => {
	closeAllConversationDbs();
	process.exit(0);
});
rl.on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	if (!msg.method) return;
	const p = msg.params ?? {};
	const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
	const fail = (message) => send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message } });

	switch (msg.method) {
		case "initialize":
			log({ method: msg.method, clientInfo: p.clientInfo });
			return reply({
				protocolVersion: 1,
				agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, load: {}, resume: {}, list: {}, fork: {} }, _meta: { antigravity: { tier: true } } },
				agentInfo: { name: "agy (resume e2e stand-in)", version: "1.5.13" },
			});
		case "session/new": {
			const id = crypto.randomUUID();
			createConversation(id);
			writeHistory(id, { cwd: p.cwd ?? "", items: [] });
			log({ method: msg.method, sessionId: id });
			update(id, { sessionUpdate: "available_commands_update", availableCommands: [
				{ name: "goal", description: "Mock goal mode" }, { name: "compact", description: "Mock compression" },
			] });
			return reply(sessionResult(id));
		}
		case "session/resume":
			log({ method: msg.method, sessionId: p.sessionId });
			if (!fs.existsSync(dbPath(p.sessionId))) return fail("no such conversation");
			return reply(sessionResult(p.sessionId));
		case "session/load": {
			log({ method: msg.method, sessionId: p.sessionId });
			if (!fs.existsSync(dbPath(p.sessionId))) return fail("no such conversation");
			for (const item of readHistory(p.sessionId).items) {
				update(p.sessionId, {
					sessionUpdate: item.role === "user" ? "user_message_chunk" : "agent_message_chunk",
					content: { type: "text", text: item.text },
					...(item.messageId ? { messageId: item.messageId } : {}),
				});
			}
			return reply(sessionResult(p.sessionId));
		}
		case "session/fork": {
			const fork = p._meta?.jetbrains?.air?.fork;
			const messageId = typeof fork?.messageId === "string" ? fork.messageId : undefined;
			const failFork = (message) => {
				log({ method: msg.method, sessionId: p.sessionId, fork, error: message });
				return fail(message);
			};
			if (!fs.existsSync(dbPath(p.sessionId))) return failFork("no such conversation");
			if (!fork || fork.version !== 1 || !messageId) return failFork("missing or unsupported fork metadata");
			const sourceHistory = readHistory(p.sessionId);
			// Simulate an older server accepting session/fork but ignoring the optional target.
			const itemIndex = fs.existsSync(path.join(sourceHistory.cwd, "ignore-fork-point"))
				? sourceHistory.items.length - 1
				: sourceHistory.items.findIndex((item) => item.role === "agent" && item.messageId === messageId);
			const item = itemIndex >= 0 ? sourceHistory.items[itemIndex] : undefined;
			if (!item || typeof item.stepIndex !== "number") return failFork(`fork point not found: ${messageId}`);
			const newId = crypto.randomUUID();
			createConversation(newId);
			copyStepsThrough(p.sessionId, newId, item.stepIndex);
			writeHistory(newId, { cwd: sourceHistory.cwd, items: sourceHistory.items.slice(0, itemIndex + 1) });
			log({ method: msg.method, sessionId: p.sessionId, fork, newSessionId: newId, stepIndex: item.stepIndex });
			return reply(sessionResult(newId));
		}
		case "session/list": {
			log({ method: msg.method });
			const sessions = fs.readdirSync(convDir)
				.filter((f) => f.endsWith(".history.json"))
				.map((f) => f.slice(0, -".history.json".length))
				.filter((id) => fs.existsSync(dbPath(id)) && readHistory(id).items.length > 0)
				.map((id) => ({ sessionId: id, cwd: readHistory(id).cwd, title: `mock conversation ${id.slice(0, 8)}`, updatedAt: new Date(fs.statSync(historyPath(id)).mtimeMs).toISOString() }));
			return reply({ sessions });
		}
		case "session/prompt": {
			const text = (p.prompt ?? []).map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join("\n");
			log({ method: msg.method, sessionId: p.sessionId, prompt: p.prompt });
			if (!fs.existsSync(dbPath(p.sessionId))) return fail("no such conversation");
			if (text.startsWith("run a tool and keep working")) {
				// agy runs one shell command, then keeps working until the client cancels.
				appendSteps(p.sessionId, [14, 21]);
				const h = readHistory(p.sessionId);
				h.items.push({ role: "user", text });
				writeHistory(p.sessionId, h);
				update(p.sessionId, { sessionUpdate: "tool_call", toolCallId: "mock-tool-1", title: "echo mock tool", kind: "execute", status: "pending", rawInput: { CommandLine: "echo mock tool" } });
				update(p.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "mock-tool-1", status: "completed", rawOutput: "MOCK TOOL OUTPUT" });
				runningPrompts.set(p.sessionId, msg.id);
				return;
			}
			if (text.startsWith("fail after a tool")) {
				appendSteps(p.sessionId, [
					14,
					21,
					{ type: 17, payload: "INVALID_ARGUMENT (code 400): Request contains an invalid argument." },
				]);
				const h = readHistory(p.sessionId);
				h.items.push({ role: "user", text });
				writeHistory(p.sessionId, h);
				update(p.sessionId, { sessionUpdate: "tool_call", toolCallId: "mock-tool-err-1", title: "echo before error", kind: "execute", status: "pending", rawInput: { CommandLine: "echo before error" } });
				update(p.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "mock-tool-err-1", status: "completed", rawOutput: "MOCK TOOL BEFORE ERROR" });
				setTimeout(() => {
					update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n" } });
					reply({ stopReason: "end_turn" });
				}, 50);
				return;
			}
			if (text.startsWith("run a slow tool")) {
				appendSteps(p.sessionId, [14, 21]);
				const h = readHistory(p.sessionId);
				h.items.push({ role: "user", text });
				writeHistory(p.sessionId, h);
				runningPrompts.set(p.sessionId, msg.id);
				update(p.sessionId, { sessionUpdate: "tool_call", toolCallId: "mock-slow-tool-1", title: "sleep 2 && echo slow", kind: "execute", status: "in_progress", rawInput: { CommandLine: "sleep 2 && echo slow" } });
				setTimeout(() => {
					if (runningPrompts.get(p.sessionId) !== msg.id) return;
					update(p.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "mock-slow-tool-1", status: "completed", rawOutput: "SLOW TOOL DONE" });
				}, 1800);
				return;
			}
			if (text.startsWith("run a background task")) {
				appendSteps(p.sessionId, [14, 21, 15]);
				const h = readHistory(p.sessionId);
				h.items.push({ role: "user", text });
				writeHistory(p.sessionId, h);
				const sysDir = path.join(geminiDir, "antigravity-cli", "brain", p.sessionId, ".system_generated");
				fs.mkdirSync(path.join(sysDir, "logs"), { recursive: true });
				fs.mkdirSync(path.join(sysDir, "tasks"), { recursive: true });
				fs.writeFileSync(path.join(sysDir, "tasks", "task-1.log"), "building...\n");
				const nowIso = new Date().toISOString().replace(/\.\d+Z$/, "Z");
				fs.appendFileSync(
					path.join(sysDir, "logs", "transcript.jsonl"),
					`${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: nowIso, content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` })}\n` +
						`${JSON.stringify({ step_index: 1, source: "MODEL", type: "GENERIC", status: "RUNNING", created_at: nowIso, content: `Tool is running as a background task with task id: ${p.sessionId}/task-1\nTask Description: make deploy\nTask logs are available at: file://${sysDir}/tasks/task-1.log` })}\n`,
				);
				runningPrompts.set(p.sessionId, msg.id);
				update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Background deploy started." } });
				return;
			}
			if (text === "/goal test") {
				update(p.sessionId, { sessionUpdate: "usage_update", used: 80000, size: 1000000 });
				update(p.sessionId, { sessionUpdate: "available_commands_update", availableCommands: [
					{ name: "compact" }, { name: "mock-skill", description: "New skill" },
				] });
			}
			if (text === "prepare delayed compact") {
				delayedCompact.add(p.sessionId);
				update(p.sessionId, { sessionUpdate: "usage_update", used: 266000, size: 1000000 });
			}
			if (text === "check delayed compact" && delayedCompact.delete(p.sessionId)) {
				update(p.sessionId, { sessionUpdate: "usage_update", used: 22000, size: 1000000 });
			}
			if (text === "/compact") {
				appendSteps(p.sessionId, [14]);
				if (delayedCompact.has(p.sessionId)) return reply({ stopReason: "end_turn" });
				update(p.sessionId, { sessionUpdate: "usage_update", used: 20000, size: 1000000 });
				return reply({ stopReason: "end_turn" });
			}
			const superseded = runningPrompts.get(p.sessionId);
			if (superseded !== undefined) {
				runningPrompts.delete(p.sessionId);
				send({ jsonrpc: "2.0", id: superseded, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
			}
			const hasTool = text === "tree alpha";
			const turn = appendSteps(p.sessionId, hasTool ? [14, 21, 15] : [14, 15]);
			if (hasTool) {
				update(p.sessionId, { sessionUpdate: "tool_call", toolCallId: "tree-tool", title: "mock read", kind: "read", status: "pending" });
				update(p.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tree-tool", status: "completed", rawOutput: "TREE TOOL OUTPUT" });
			}
			const stepIndex = latestStepIndex(p.sessionId);
			const messageId = `step-${stepIndex}`;
			const answer = `MOCK conv=${p.sessionId.slice(0, 8)} turn=${turn} ${superseded !== undefined ? "steered" : "heard"}: ${text}`;
			const h = readHistory(p.sessionId);
			h.items.push({ role: "user", text }, { role: "agent", text: answer, messageId, stepIndex });
			writeHistory(p.sessionId, h);
			update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer }, messageId });
			return reply({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } });
		}
		case "session/cancel": {
			log({ method: msg.method, sessionId: p.sessionId });
			const running = runningPrompts.get(p.sessionId);
			if (running !== undefined) {
				runningPrompts.delete(p.sessionId);
				send({ jsonrpc: "2.0", id: running, result: { stopReason: "cancelled" } });
			}
			return;
		}
		case "session/close":
			log({ method: msg.method, sessionId: p.sessionId });
			if (p.sessionId) closeConversationDb(p.sessionId);
			return reply({});
		default:
			log({ method: msg.method, sessionId: p.sessionId });
			if (msg.id !== undefined) reply({});
	}
});
