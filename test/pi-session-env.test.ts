import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	normalizeContext,
	type AssistantMessage,
	type Model,
	type UserMessage,
} from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ProviderConfig,
	RegisteredCommand,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { AcpProcessManager, buildAgyChildEnv } from "../src/acp/process-manager.ts";
import { ANTIGRAVITY_PROVIDER_ID } from "../src/catalog/model-discovery.ts";
import { DEFAULT_BRIDGE_CONFIG, type BridgeConfig } from "../src/config.ts";
import antigravityBridgeExtension from "../src/index.ts";
import {
	applyPiSessionEnv,
	isSamePiSessionEnv,
	resolvePiSessionEnv,
} from "../src/session/pi-session-env.ts";
import { TurnCoordinator } from "../src/session/turn-coordinator.ts";
import {
	AgyTurnMirrorBroker,
	createAgyMirrorToolDefinitions,
} from "../src/tools/agy-mirror-tools.ts";

type CommandOptions = Omit<RegisteredCommand, "name" | "sourceInfo">;
type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;

const TEST_MODEL_NEON: Model<"antigravity-acp"> = {
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	api: "antigravity-acp",
	provider: ANTIGRAVITY_PROVIDER_ID,
	baseUrl: "acp://antigravity-cli",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 512_000,
	maxTokens: 65_536,
};

const TEST_MODEL_OPUS: Model<"antigravity-acp"> = {
	...TEST_MODEL_NEON,
	id: "claude-opus-5-5",
	name: "Claude Opus 5.5",
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isExtensionApi(value: object): value is ExtensionAPI {
	return "registerCommand" in value && "on" in value && "appendEntry" in value;
}

function isCommandContext(value: object): value is ExtensionCommandContext {
	return "hasUI" in value && "cwd" in value && "ui" in value && "sessionManager" in value;
}

function writeExecutableScript(dir: string, name: string, source: string): string {
	if (process.platform === "win32") {
		const script = path.join(dir, `${name}.mjs`);
		fs.writeFileSync(script, source);
		const wrapper = path.join(dir, `${name}.cmd`);
		fs.writeFileSync(wrapper, `@node "${script}" %*\r\n`);
		return wrapper;
	}
	const script = path.join(dir, name);
	fs.writeFileSync(script, `#!/usr/bin/env node\n${source}`, { mode: 0o755 });
	return script;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitUntilExited(pid: number, timeoutMs = 4_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isProcessAlive(pid)) return true;
		await sleep(25);
	}
	return !isProcessAlive(pid);
}

interface EnvLogEntry {
	pid: number;
	method: string;
	sessionId?: string;
	env: {
		PI_SESSION_ID?: string;
		PI_SESSION_FILE?: string;
		PI_PROVIDER?: string;
		PI_MODEL?: string;
		PI_REASONING_LEVEL?: string;
		PI_CODING_AGENT?: string;
		TMUX?: string;
		TMUX_PANE?: string;
	};
	childShellEnv?: {
		PI_SESSION_ID?: string;
		PI_SESSION_FILE?: string;
		PI_PROVIDER?: string;
		PI_MODEL?: string;
		PI_REASONING_LEVEL?: string;
		PI_CODING_AGENT?: string;
		TMUX?: string;
		TMUX_PANE?: string;
	};
}

function writeEnvInspectingMockAgy(
	root: string,
	geminiDir: string,
	logFile: string,
	options?: { initDelayMs?: number },
): string {
	const initDelayMs = options?.initDelayMs ?? 0;
	const source = `
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { DatabaseSync } from "node:sqlite";

const geminiDir = ${JSON.stringify(geminiDir)};
const logFile = ${JSON.stringify(logFile)};
const initDelayMs = ${initDelayMs};
const convDir = path.join(geminiDir, "antigravity-cli", "conversations");
fs.mkdirSync(convDir, { recursive: true });

function snapshotEnv(sourceEnv) {
	const out = {};
	for (const key of [
		"PI_SESSION_ID",
		"PI_SESSION_FILE",
		"PI_PROVIDER",
		"PI_MODEL",
		"PI_REASONING_LEVEL",
		"PI_CODING_AGENT",
		"TMUX",
		"TMUX_PANE",
	]) {
		if (Object.prototype.hasOwnProperty.call(sourceEnv, key) && sourceEnv[key] !== undefined) {
			out[key] = sourceEnv[key];
		}
	}
	return out;
}

function captureChildShellEnv() {
	// Simulates agy's run_command spawning a child process that inherits syscall.Environ().
	const raw = execFileSync(
		process.execPath,
		[
			"-e",
			"process.stdout.write(JSON.stringify((" + snapshotEnv.toString() + ")(process.env)))",
		],
		{ encoding: "utf8" },
	);
	return snapshotEnv(JSON.parse(raw));
}

function ensureDb(id) {
	const dbPath = path.join(convDir, id + ".db");
	if (fs.existsSync(dbPath)) return;
	const db = new DatabaseSync(dbPath);
	db.exec(\`
		CREATE TABLE IF NOT EXISTS trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
		CREATE TABLE IF NOT EXISTS steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
		CREATE TABLE IF NOT EXISTS gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
		CREATE TABLE IF NOT EXISTS executor_metadata (idx integer PRIMARY KEY, data blob);
		CREATE TABLE IF NOT EXISTS parent_references (idx integer PRIMARY KEY, data blob);
		CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id text PRIMARY KEY DEFAULT "main", data blob);
	\`);
	db.prepare("INSERT OR REPLACE INTO trajectory_meta VALUES (?, ?, 4, 17)").run(id, id);
	db.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob VALUES ('main', ?)").run(
		Buffer.from("mock-meta:default-agy-agent:" + id),
	);
	db.prepare("INSERT OR REPLACE INTO steps (idx, step_type, status) VALUES (0, 14, 3), (1, 15, 3)").run();
	db.close();
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const log = (entry) => fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, env: snapshotEnv(process.env), ...entry }) + "\\n");

const CONFIG_OPTIONS = [
	{
		id: "model",
		name: "Model",
		category: "model",
		type: "select",
		currentValue: "gemini-4-neon",
		options: [
			{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
			{ value: "claude-opus-5-5", name: "Claude Opus 5.5" },
		],
	},
	{
		id: "thought_level",
		name: "Thinking",
		category: "thought_level",
		type: "select",
		currentValue: "high",
		options: [
			{ value: "low", name: "low" },
			{ value: "high", name: "high" },
		],
	},
	{
		id: "mode",
		name: "Mode",
		category: "mode",
		type: "select",
		currentValue: "default",
		options: [{ value: "default", name: "Default" }],
	},
];

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	if (!msg.method) return;
	const p = msg.params ?? {};
	const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });

	if (msg.method === "initialize") {
		log({ method: msg.method });
		const respond = () =>
			reply({
				protocolVersion: 1,
				agentCapabilities: {
					loadSession: true,
					sessionCapabilities: { resume: {}, close: {}, list: {}, load: {} },
					_meta: { antigravity: { tier: true } },
				},
				agentInfo: { name: "Mock Env AGY", version: "1.5.20" },
			});
		if (initDelayMs > 0) {
			setTimeout(respond, initDelayMs);
		} else {
			respond();
		}
		return;
	}
	if (msg.method === "session/new") {
		const sessionId = crypto.randomUUID();
		ensureDb(sessionId);
		log({ method: msg.method, sessionId });
		reply({
			sessionId,
			configOptions: CONFIG_OPTIONS,
			_meta: { antigravity: { tier: { id: "ultra", name: "Ultra" } } },
		});
		return;
	}
	if (msg.method === "session/resume") {
		log({ method: msg.method, sessionId: p.sessionId });
		reply({
			sessionId: p.sessionId,
			configOptions: CONFIG_OPTIONS,
			_meta: { antigravity: { tier: { id: "ultra", name: "Ultra" } } },
		});
		return;
	}
	if (msg.method === "session/prompt") {
		const childShellEnv = captureChildShellEnv();
		log({ method: msg.method, sessionId: p.sessionId, childShellEnv });
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: p.sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "ok" },
				},
			},
		});
		reply({ stopReason: "end_turn", usage: { inputTokens: 4, outputTokens: 2 } });
		return;
	}
	if (msg.method === "session/set_config_option") {
		log({ method: msg.method, sessionId: p.sessionId });
		reply({ configOptions: CONFIG_OPTIONS });
		return;
	}
	if (msg.method === "session/close") {
		log({ method: msg.method, sessionId: p.sessionId });
		reply({});
		return;
	}
	if (msg.id !== undefined) {
		log({ method: msg.method, sessionId: p.sessionId });
		reply({});
	}
});
`;
	return writeExecutableScript(root, "mock-env-agy", source);
}

function readEnvLog(logFile: string): EnvLogEntry[] {
	if (!fs.existsSync(logFile)) return [];
	return fs
		.readFileSync(logFile, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const parsed: unknown = JSON.parse(line);
			if (!isRecord(parsed) || typeof parsed.pid !== "number" || typeof parsed.method !== "string") {
				throw new Error(`Malformed log line: ${line}`);
			}
			const rawEnv = isRecord(parsed.env) ? parsed.env : {};
			const rawChildEnv = isRecord(parsed.childShellEnv) ? parsed.childShellEnv : undefined;
			const toStringMap = (src: Record<string, unknown>): EnvLogEntry["env"] => ({
				...(typeof src.PI_SESSION_ID === "string" ? { PI_SESSION_ID: src.PI_SESSION_ID } : {}),
				...(typeof src.PI_SESSION_FILE === "string" ? { PI_SESSION_FILE: src.PI_SESSION_FILE } : {}),
				...(typeof src.PI_PROVIDER === "string" ? { PI_PROVIDER: src.PI_PROVIDER } : {}),
				...(typeof src.PI_MODEL === "string" ? { PI_MODEL: src.PI_MODEL } : {}),
				...(typeof src.PI_REASONING_LEVEL === "string"
					? { PI_REASONING_LEVEL: src.PI_REASONING_LEVEL }
					: {}),
				...(typeof src.PI_CODING_AGENT === "string"
					? { PI_CODING_AGENT: src.PI_CODING_AGENT }
					: {}),
				...(typeof src.TMUX === "string" ? { TMUX: src.TMUX } : {}),
				...(typeof src.TMUX_PANE === "string" ? { TMUX_PANE: src.TMUX_PANE } : {}),
			});
			return {
				pid: parsed.pid,
				method: parsed.method,
				sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : undefined,
				env: toStringMap(rawEnv),
				...(rawChildEnv ? { childShellEnv: toStringMap(rawChildEnv) } : {}),
			};
		});
}

function createSessionContext(options: {
	cwd: string;
	piSessionId: string;
	sessionFile?: string;
	hasUI?: boolean;
	mode?: "tui" | "rpc" | "json" | "print";
	branch?: SessionEntry[];
}): ExtensionCommandContext {
	const stub = {
		hasUI: options.hasUI ?? true,
		mode: options.mode ?? "tui",
		cwd: options.cwd,
		model: { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-4-neon" },
		isProjectTrusted: () => false,
		sessionManager: {
			getSessionId: () => options.piSessionId,
			getSessionFile: () => options.sessionFile,
			getEntries: () => options.branch ?? [],
			getBranch: () => options.branch ?? [],
		},
		ui: {
			notify() {},
			setStatus() {},
			setWidget() {},
			async select(_title: string, items: string[]) {
				return items[0];
			},
		},
	};
	if (!isCommandContext(stub)) {
		throw new Error("Incomplete ExtensionCommandContext stub");
	}
	return stub;
}

function createExtensionHarness(): {
	pi: ExtensionAPI;
	providers: Map<string, ProviderConfig>;
	commands: Map<string, CommandOptions>;
	appendedEntries: Array<{ customType: string; data: unknown }>;
	emit: (eventName: string, event: unknown, ctx: ExtensionContext) => Promise<void>;
} {
	const providers = new Map<string, ProviderConfig>();
	const commands = new Map<string, CommandOptions>();
	const handlers = new Map<string, EventHandler[]>();
	const appendedEntries: Array<{ customType: string; data: unknown }> = [];
	let activeTools = ["read", "edit", "write", "bash"];

	const stub = {
		registerProvider(name: string, config: ProviderConfig) {
			providers.set(name, config);
		},
		registerTool() {},
		registerToolRenderer() {},
		registerEntryRenderer() {},
		registerCommand(name: string, options: CommandOptions) {
			commands.set(name, options);
		},
		on(eventName: string, handler: EventHandler) {
			const list = handlers.get(eventName) ?? [];
			list.push(handler);
			handlers.set(eventName, list);
		},
		appendEntry(customType: string, data: unknown) {
			appendedEntries.push({ customType, data });
		},
		getSessionName() {
			return undefined;
		},
		setSessionName() {},
		getActiveTools() {
			return [...activeTools];
		},
		getAllTools() {
			return [];
		},
		setActiveTools(names: string[]) {
			activeTools = [...names];
		},
	};
	if (!isExtensionApi(stub)) {
		throw new Error("Incomplete ExtensionAPI stub");
	}
	return {
		pi: stub,
		providers,
		commands,
		appendedEntries,
		async emit(eventName: string, event: unknown, ctx: ExtensionContext): Promise<void> {
			for (const handler of handlers.get(eventName) ?? []) {
				await handler(event, ctx);
			}
		},
	};
}

function withRestoredProcessEnv<T>(
	overrides: Record<string, string | undefined>,
	fn: () => Promise<T>,
): Promise<T> {
	const previous = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(overrides)) {
		previous.set(key, process.env[key]);
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
	return fn().finally(() => {
		for (const [key, value] of previous.entries()) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	});
}

describe("Pi session environment forwarding (src/session/pi-session-env.ts)", () => {
	it("strips all five inherited PI_* session variables (case-insensitively) and injects only session-invariant metadata", () => {
		const baseEnv: NodeJS.ProcessEnv = {
			PATH: "/usr/bin",
			PI_CODING_AGENT: "true",
			TMUX: "/tmp/tmux-1000/default,123,0",
			TMUX_PANE: "%17",
			PI_SESSION_ID: "parent-session",
			pi_session_file: "/tmp/parent.jsonl",
			PI_PROVIDER: "openai",
			Pi_Model: "gpt-5",
			PI_REASONING_LEVEL: "xhigh",
		};

		const strippedOnly = buildAgyChildEnv(baseEnv);
		assert.equal(strippedOnly.PI_SESSION_ID, undefined);
		assert.equal(strippedOnly.PI_SESSION_FILE, undefined);
		assert.equal(strippedOnly.pi_session_file, undefined);
		assert.equal(strippedOnly.PI_PROVIDER, undefined);
		assert.equal(strippedOnly.PI_MODEL, undefined);
		assert.equal(strippedOnly.Pi_Model, undefined);
		assert.equal(strippedOnly.PI_REASONING_LEVEL, undefined);
		assert.equal(strippedOnly.PI_CODING_AGENT, "true");
		assert.equal(strippedOnly.TMUX, "/tmp/tmux-1000/default,123,0");
		assert.equal(strippedOnly.TMUX_PANE, "%17");

		const persistent = buildAgyChildEnv(baseEnv, {
			sessionId: "child-session",
			sessionFile: "/tmp/sessions/child-session.jsonl",
			provider: ANTIGRAVITY_PROVIDER_ID,
		});
		assert.equal(persistent.PI_SESSION_ID, "child-session");
		assert.equal(persistent.PI_SESSION_FILE, "/tmp/sessions/child-session.jsonl");
		assert.equal(persistent.PI_PROVIDER, ANTIGRAVITY_PROVIDER_ID);
		assert.equal(persistent.PI_MODEL, undefined);
		assert.equal(persistent.PI_REASONING_LEVEL, undefined);
		assert.equal(persistent.PI_CODING_AGENT, "true");
		assert.equal(persistent.TMUX_PANE, "%17");

		const ephemeral = buildAgyChildEnv(baseEnv, {
			sessionId: "ephemeral-session",
			provider: ANTIGRAVITY_PROVIDER_ID,
		});
		assert.equal(ephemeral.PI_SESSION_ID, "ephemeral-session");
		assert.equal(ephemeral.PI_SESSION_FILE, undefined);
		assert.equal("PI_SESSION_FILE" in ephemeral, false);
		assert.equal(ephemeral.PI_PROVIDER, ANTIGRAVITY_PROVIDER_ID);
		assert.equal(ephemeral.PI_MODEL, undefined);
		assert.equal(ephemeral.PI_REASONING_LEVEL, undefined);
	});

	it("resolves session metadata safely without pairing mismatched context files or empty IDs", () => {
		const ctx = createSessionContext({
			cwd: "/tmp/work",
			piSessionId: "pi-ctx-1",
			sessionFile: "/tmp/sessions/pi-ctx-1.jsonl",
		});

		assert.deepEqual(resolvePiSessionEnv({ ctx }), {
			sessionId: "pi-ctx-1",
			sessionFile: "/tmp/sessions/pi-ctx-1.jsonl",
			provider: ANTIGRAVITY_PROVIDER_ID,
		});
		assert.deepEqual(
			resolvePiSessionEnv({ ctx, explicitSessionId: "pi-other-2" }),
			{
				sessionId: "pi-other-2",
				provider: ANTIGRAVITY_PROVIDER_ID,
			},
			"explicitSessionId differing from ctx must not inherit ctx's session file",
		);
		assert.deepEqual(resolvePiSessionEnv({}), {});

		const ephemeralCtx = createSessionContext({
			cwd: "/tmp/work",
			piSessionId: "pi-ephemeral",
			sessionFile: undefined,
		});
		assert.deepEqual(resolvePiSessionEnv({ ctx: ephemeralCtx }), {
			sessionId: "pi-ephemeral",
			provider: ANTIGRAVITY_PROVIDER_ID,
		});

		assert.equal(
			isSamePiSessionEnv(
				{ sessionId: "a", sessionFile: undefined, provider: "antigravity" },
				{ sessionId: "a", provider: "antigravity" },
			),
			true,
		);
		assert.equal(
			isSamePiSessionEnv(
				{ sessionId: "a", sessionFile: "/f1.jsonl", provider: "antigravity" },
				{ sessionId: "a", sessionFile: "/f2.jsonl", provider: "antigravity" },
			),
			false,
		);

		const target: NodeJS.ProcessEnv = { PI_SESSION_ID: "old", KEEP: "1" };
		applyPiSessionEnv(target, undefined);
		assert.deepEqual(target, { KEEP: "1" });
	});

	it("forwards PI_SESSION_ID, PI_SESSION_FILE, and PI_PROVIDER into spawned agy acp and its child shell processes while stripping parent PI_* values and keeping process warm across model/thinking changes", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-session-env-turn-"));
		const geminiDir = path.join(root, ".gemini");
		const logFile = path.join(root, "env.log");
		const mockAgy = writeEnvInspectingMockAgy(root, geminiDir, logFile);
		const harness = createExtensionHarness();
		const broker = new AgyTurnMirrorBroker();
		const config: BridgeConfig = { ...DEFAULT_BRIDGE_CONFIG, agyBin: mockAgy, geminiDir };
		const coordinator = new TurnCoordinator(harness.pi, new AcpProcessManager(), broker, config);
		const tools = createAgyMirrorToolDefinitions(broker).map((t) => ({
			name: t.name,
			description: t.description,
			parameters: t.parameters,
		}));

		try {
			await withRestoredProcessEnv(
				{
					PI_CODING_AGENT: "true",
					TMUX: "/tmp/tmux-mock/default,999,0",
					TMUX_PANE: "%42",
					PI_SESSION_ID: "stale-parent-session",
					PI_SESSION_FILE: "/stale/parent.jsonl",
					PI_PROVIDER: "openai",
					PI_MODEL: "gpt-5",
					PI_REASONING_LEVEL: "max",
				},
				async () => {
					const sessionFile = path.join(root, "sessions", "pi-env-1.jsonl");
					const ctx1 = createSessionContext({
						cwd: root,
						piSessionId: "pi-env-1",
						sessionFile,
					});
					coordinator.setActiveContext(ctx1);

					const u1: UserMessage = { role: "user", content: "turn one", timestamp: 1 };
					const r1 = await coordinator
						.streamSimple(TEST_MODEL_NEON, normalizeContext({ messages: [u1], tools }), {
							sessionId: "pi-env-1",
							reasoning: "high",
						})
						.result();
					assert.equal(r1.stopReason, "stop", r1.errorMessage);

					// Follow-up turn on the SAME Pi session with a different model and reasoning level
					// reuses the warm agy acp process instead of restarting it.
					const u2: UserMessage = { role: "user", content: "turn two", timestamp: 2 };
					const r2 = await coordinator
						.streamSimple(
							TEST_MODEL_OPUS,
							normalizeContext({ messages: [u1, r1, u2], tools }),
							{
								sessionId: "pi-env-1",
								reasoning: "low",
							},
						)
						.result();
					assert.equal(r2.stopReason, "stop", r2.errorMessage);

					const prompts1 = readEnvLog(logFile).filter((e) => e.method === "session/prompt");
					assert.equal(prompts1.length, 2);
					assert.equal(
						prompts1[0].pid,
						prompts1[1].pid,
						"model and thinking switch within one Pi session must reuse the warm agy process",
					);
					for (const entry of prompts1) {
						for (const observed of [entry.env, entry.childShellEnv]) {
							assert.ok(observed);
							assert.equal(observed.PI_SESSION_ID, "pi-env-1");
							assert.equal(observed.PI_SESSION_FILE, sessionFile);
							assert.equal(observed.PI_PROVIDER, ANTIGRAVITY_PROVIDER_ID);
							assert.equal(observed.PI_MODEL, undefined);
							assert.equal(observed.PI_REASONING_LEVEL, undefined);
							assert.equal(observed.PI_CODING_AGENT, "true");
							assert.equal(observed.TMUX, "/tmp/tmux-mock/default,999,0");
							assert.equal(observed.TMUX_PANE, "%42");
						}
					}

					// Ephemeral Pi session: PI_SESSION_ID and PI_PROVIDER are set, inherited PI_SESSION_FILE is stripped.
					const ephemeralCtx = createSessionContext({
						cwd: root,
						piSessionId: "pi-ephemeral-1",
						sessionFile: undefined,
					});
					coordinator.setActiveContext(ephemeralCtx);
					const uEph: UserMessage = { role: "user", content: "ephemeral turn", timestamp: 3 };
					const rEph = await coordinator
						.streamSimple(TEST_MODEL_NEON, normalizeContext({ messages: [uEph], tools }), {
							sessionId: "pi-ephemeral-1",
						})
						.result();
					assert.equal(rEph.stopReason, "stop", rEph.errorMessage);

					const promptsAfterEph = readEnvLog(logFile).filter((e) => e.method === "session/prompt");
					const ephEntry = promptsAfterEph.at(-1);
					assert.ok(ephEntry);
					assert.notEqual(
						ephEntry.pid,
						prompts1[0].pid,
						"different Pi session must never reuse the previous session's agy process",
					);
					for (const observed of [ephEntry.env, ephEntry.childShellEnv]) {
						assert.ok(observed);
						assert.equal(observed.PI_SESSION_ID, "pi-ephemeral-1");
						assert.equal(observed.PI_SESSION_FILE, undefined);
						assert.equal(observed.PI_PROVIDER, ANTIGRAVITY_PROVIDER_ID);
						assert.equal(observed.PI_MODEL, undefined);
						assert.equal(observed.PI_REASONING_LEVEL, undefined);
					}
				},
			);
		} finally {
			await coordinator.dispose();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("restarts agy acp with updated PI_SESSION_ID/PI_SESSION_FILE across /new, /fork, /resume, and stale startup probes", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-session-env-life-"));
		const agentDir = path.join(root, "agent");
		const geminiDir = path.join(root, ".gemini");
		fs.mkdirSync(agentDir, { recursive: true });
		const logFile = path.join(root, "env.log");
		const mockAgy = writeEnvInspectingMockAgy(root, geminiDir, logFile);

		const harness = createExtensionHarness();
		const runProviderTurn = async (
			ctx: ExtensionCommandContext,
			piSessionId: string,
			messages: Array<UserMessage | AssistantMessage>,
		): Promise<AssistantMessage> => {
			const provider = harness.providers.get(ANTIGRAVITY_PROVIDER_ID);
			assert.ok(provider?.streamSimple);
			await harness.emit("before_agent_start", {}, ctx);
			const tools = createAgyMirrorToolDefinitions(new AgyTurnMirrorBroker()).map((t) => ({
				name: t.name,
				description: t.description,
				parameters: t.parameters,
			}));
			const stream = provider.streamSimple(
				TEST_MODEL_NEON,
				normalizeContext({ messages, tools }),
				{ sessionId: piSessionId },
			);
			const assistant = await stream.result();
			assert.equal(assistant.stopReason, "stop", assistant.errorMessage);
			await harness.emit(
				"turn_end",
				{
					message: assistant,
					outcome: "completed",
					context: { llmMessages: [...messages, assistant] },
				},
				ctx,
			);
			return assistant;
		};

		try {
			await withRestoredProcessEnv(
				{
					PI_CODING_AGENT_DIR: agentDir,
					PI_AGY_BIN: mockAgy,
					PI_AGY_GEMINI_DIR: geminiDir,
					PI_SESSION_ID: "outer-parent-session",
					PI_SESSION_FILE: "/outer/parent.jsonl",
					PI_MODEL: "outer-model",
					PI_REASONING_LEVEL: "high",
				},
				async () => {
					antigravityBridgeExtension(harness.pi);

					// Standalone catalog probes are anonymous and evicted before the first turn.
					const file1 = path.join(root, "sessions", "s1.jsonl");
					const s1Branch: SessionEntry[] = [];
					const s1 = createSessionContext({
						cwd: root,
						piSessionId: "pi-s1",
						sessionFile: file1,
						branch: s1Branch,
					});
					await harness.emit("session_start", { type: "session_start", reason: "startup" }, s1);

					// Wait for background catalog probe to complete session/new + session/close.
					for (let i = 0; i < 60; i++) {
						if (readEnvLog(logFile).some((e) => e.method === "session/close")) break;
						await sleep(25);
					}
					const probeInit = readEnvLog(logFile).find((e) => e.method === "initialize");
					assert.ok(probeInit, "startup probe spawned agy");
					assert.equal(probeInit.env.PI_SESSION_ID, undefined);
					assert.equal(probeInit.env.PI_SESSION_FILE, undefined);
					assert.ok(await waitUntilExited(probeInit.pid));

					const s1u1: UserMessage = { role: "user", content: "hello s1", timestamp: 1 };
					const s1a1 = await runProviderTurn(s1, "pi-s1", [s1u1]);
					const s1Anchor = harness.appendedEntries.at(-1);
					assert.ok(s1Anchor);
					s1Branch.push({
						type: "custom",
						id: "anchor-1",
						parentId: null,
						timestamp: new Date().toISOString(),
						customType: s1Anchor.customType,
						data: s1Anchor.data,
					});

					const s1Prompt = readEnvLog(logFile).filter((e) => e.method === "session/prompt").at(-1);
					assert.ok(s1Prompt);
					assert.notEqual(s1Prompt.pid, probeInit.pid);
					assert.equal(s1Prompt.childShellEnv?.PI_SESSION_ID, "pi-s1");
					assert.equal(s1Prompt.childShellEnv?.PI_SESSION_FILE, file1);

					// 2. /new -> pi-s2: old process (pi-s1) is evicted & exited; pi-s2 gets a fresh process.
					const file2 = path.join(root, "sessions", "s2.jsonl");
					const s2 = createSessionContext({
						cwd: root,
						piSessionId: "pi-s2",
						sessionFile: file2,
					});
					await harness.emit("session_start", { type: "session_start", reason: "new" }, s2);
					assert.equal(
						await waitUntilExited(s1Prompt.pid),
						true,
						"switching via /new stops the old agy acp process carrying pi-s1",
					);

					await runProviderTurn(s2, "pi-s2", [{ role: "user", content: "hello s2", timestamp: 2 }]);
					const s2Prompt = readEnvLog(logFile).filter((e) => e.method === "session/prompt").at(-1);
					assert.ok(s2Prompt);
					assert.notEqual(s2Prompt.pid, s1Prompt.pid);
					assert.equal(s2Prompt.childShellEnv?.PI_SESSION_ID, "pi-s2");
					assert.equal(s2Prompt.childShellEnv?.PI_SESSION_FILE, file2);

					// 3. /fork -> pi-s3: old process (pi-s2) is evicted & exited; pi-s3 gets its own env.
					const file3 = path.join(root, "sessions", "s3.jsonl");
					const s3 = createSessionContext({
						cwd: root,
						piSessionId: "pi-s3",
						sessionFile: file3,
					});
					await harness.emit("session_start", { type: "session_start", reason: "fork" }, s3);
					assert.equal(
						await waitUntilExited(s2Prompt.pid),
						true,
						"switching via /fork stops the old agy acp process carrying pi-s2",
					);

					await runProviderTurn(s3, "pi-s3", [{ role: "user", content: "hello s3", timestamp: 3 }]);
					const s3Prompt = readEnvLog(logFile).filter((e) => e.method === "session/prompt").at(-1);
					assert.ok(s3Prompt);
					assert.notEqual(s3Prompt.pid, s2Prompt.pid);
					assert.equal(s3Prompt.childShellEnv?.PI_SESSION_ID, "pi-s3");
					assert.equal(s3Prompt.childShellEnv?.PI_SESSION_FILE, file3);

					// 4. /resume back to pi-s1: stops pi-s3's process, spawns fresh process with pi-s1's env,
					//    and reattaches via session/resume on pi-s1's anchor.
					await harness.emit("session_start", { type: "session_start", reason: "resume" }, s1);
					assert.equal(
						await waitUntilExited(s3Prompt.pid),
						true,
						"switching via /resume stops the old agy acp process carrying pi-s3",
					);

					const markBeforeResume = readEnvLog(logFile).length;
					await runProviderTurn(s1, "pi-s1", [
						s1u1,
						s1a1,
						{ role: "user", content: "back in s1", timestamp: 4 },
					]);
					const afterResume = readEnvLog(logFile).slice(markBeforeResume);
					assert.ok(
						afterResume.some((e) => e.method === "session/resume" && e.sessionId === s1Prompt.sessionId),
						"resumed pi-s1 reattaches to its original agy session",
					);
					const s1ResumedPrompt = afterResume.find((e) => e.method === "session/prompt");
					assert.ok(s1ResumedPrompt);
					assert.notEqual(s1ResumedPrompt.pid, s3Prompt.pid);
					assert.equal(s1ResumedPrompt.childShellEnv?.PI_SESSION_ID, "pi-s1");
					assert.equal(s1ResumedPrompt.childShellEnv?.PI_SESSION_FILE, file1);

					// 5. Switch from a session that only ran a probe (no active ledger) via /new:
					//    refresh models in pi-s4 without running any turn, then switch to pi-s5.
					const file4 = path.join(root, "sessions", "s4.jsonl");
					const s4 = createSessionContext({
						cwd: root,
						piSessionId: "pi-s4",
						sessionFile: file4,
					});
					await harness.emit("session_start", { type: "session_start", reason: "new" }, s4);
					assert.equal(await waitUntilExited(s1ResumedPrompt.pid), true);
					const markBeforeS4Probe = readEnvLog(logFile).length;
					const agyCmd = harness.commands.get("agy");
					assert.ok(agyCmd);
					await agyCmd.handler("refresh", s4);
					const s4Probe = readEnvLog(logFile)
						.slice(markBeforeS4Probe)
						.find((e) => e.method === "initialize");
					assert.ok(s4Probe, "refresh in pi-s4 spawned a process without a ledger");
					assert.equal(s4Probe.env.PI_SESSION_ID, undefined);

					const file5 = path.join(root, "sessions", "s5.jsonl");
					const s5 = createSessionContext({
						cwd: root,
						piSessionId: "pi-s5",
						sessionFile: file5,
					});
					await harness.emit("session_start", { type: "session_start", reason: "new" }, s5);
					assert.equal(
						await waitUntilExited(s4Probe.pid),
						true,
						"unused probe process from pi-s4 is evicted on /new even without a ledger",
					);
					await runProviderTurn(s5, "pi-s5", [{ role: "user", content: "hello s5", timestamp: 5 }]);
					const s5Prompt = readEnvLog(logFile).filter((e) => e.method === "session/prompt").at(-1);
					assert.ok(s5Prompt);
					assert.notEqual(s5Prompt.pid, s4Probe.pid);
					assert.equal(s5Prompt.childShellEnv?.PI_SESSION_ID, "pi-s5");
					assert.equal(s5Prompt.childShellEnv?.PI_SESSION_FILE, file5);

					await harness.emit("session_shutdown", {}, s5);
				},
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("evicts an initializing connection when evictMatching fires before initialize completes", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-session-env-race-"));
		const geminiDir = path.join(root, ".gemini");
		const logFile = path.join(root, "env.log");
		const mockAgy = writeEnvInspectingMockAgy(root, geminiDir, logFile, { initDelayMs: 400 });
		const processManager = new AcpProcessManager();
		const config: BridgeConfig = { ...DEFAULT_BRIDGE_CONFIG, agyBin: mockAgy, geminiDir };

		try {
			const acquirePromise = processManager.acquire(config, {
				piSessionEnv: { sessionId: "pi-slow-1", provider: ANTIGRAVITY_PROVIDER_ID },
			});
			for (let i = 0; i < 40 && readEnvLog(logFile).length === 0; i++) {
				await sleep(15);
			}
			const initEntry = readEnvLog(logFile)[0];
			assert.ok(initEntry, "slow mock process received initialize");

			const evicted = await processManager.evictMatching(
				(conn) => conn.profile.piSessionEnv?.sessionId === "pi-slow-1",
			);
			assert.equal(evicted, 1);
			await assert.rejects(acquirePromise);
			assert.equal(await waitUntilExited(initEntry.pid), true, "evicted initializing process exited");
		} finally {
			await processManager.disposeAll();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
