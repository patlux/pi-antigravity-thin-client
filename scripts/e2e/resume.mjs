#!/usr/bin/env node
/**
 * End-to-end check for continuing Antigravity conversations in the real Pi.
 *
 * Runs Pi with this extension against `mock-agy.mjs` in a detached tmux server of its
 * own and a temporary home, types the scripted prompts and checks Pi's screen and the
 * ACP requests the mock received. Nothing reaches Antigravity: the mock is
 * PI_AGY_BIN and the only `agy` on PATH (PATH holds just the mock and links to
 * `pi`, `node` and `tmux`), and Pi runs with `--offline` and without user extensions.
 *
 *   node scripts/e2e/resume.mjs [--extension <path to src/index.ts>] [--keep]
 *
 * `--extension` runs an older checkout, e.g. to show a regression. Needs `pi`, `node`
 * and `tmux` on PATH.
 *
 * Scenario: a first prompt; Pi quits; Antigravity works on its own (a background step
 * ends, a message wakes it, it answers); `pi --continue` and the next prompt must
 * reattach with `session/resume` and send only the typed text. Then a forked Pi
 * session must refuse after the original went on, and `/agy sessions` must import
 * the conversation and continue it. Last, a new Pi session stops a turn after agy
 * ran a tool; the next prompt must go on in the same agy conversation.
 */
import { execFileSync, spawnSync } from "node:child_process";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const SOCKET = "pi-agy-resume-e2e";

const args = process.argv.slice(2);
const option = (name) => {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : undefined;
};
const extension = path.resolve(option("--extension") ?? path.join(repo, "src", "index.ts"));
const keep = args.includes("--keep");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tmux = (...rest) => execFileSync("tmux", ["-L", SOCKET, "-f", "/dev/null", ...rest], { encoding: "utf8" });
const hasSession = (target) => spawnSync("tmux", ["-L", SOCKET, "has-session", "-t", target], { stdio: "ignore" }).status === 0;
const which = (command, PATH) => {
	const result = spawnSync("/usr/bin/which", [command], { encoding: "utf8", env: { PATH } });
	return result.status === 0 ? result.stdout.trim() : undefined;
};

/** Temporary home whose PATH has only the mock as `agy` and links to the real tools. */
function makeHome() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-resume-e2e-")));
	const env = {
		root,
		home: path.join(root, "home"),
		agentDir: path.join(root, "home", ".pi", "agent"),
		work: path.join(root, "home", "projects", "demo"),
		bin: path.join(root, "bin"),
		gemini: path.join(root, "gemini"),
	};
	for (const dir of [env.agentDir, env.work, env.bin, env.gemini]) fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(env.agentDir, "settings.json"), JSON.stringify({ theme: "dark", quietStartup: true }));
	fs.symlinkSync(path.join(here, "mock-agy.mjs"), path.join(env.bin, "agy"));
	for (const tool of ["pi", "node", "tmux"]) {
		const found = which(tool, process.env.PATH);
		if (!found) throw new Error(`${tool} not found on PATH`);
		fs.symlinkSync(found, path.join(env.bin, tool));
	}
	env.PATH = [env.bin, "/usr/bin", "/bin"].join(path.delimiter);
	assert.equal(which("agy", env.PATH), path.join(env.bin, "agy"), "only the mock may be agy");
	return env;
}

const env = makeHome();
const callsLog = path.join(env.gemini, "calls.log");
const calls = () =>
	fs.existsSync(callsLog)
		? fs.readFileSync(callsLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
		: [];
const prompts = (since) => calls().slice(since).filter((call) => call.method === "session/prompt");
const conversationDb = (id) => path.join(env.gemini, "antigravity-cli", "conversations", `${id}.db`);

let piCount = 0;
async function startPi(extraArgs) {
	const target = `pi${++piCount}`;
	tmux(
		"new-session", "-d", "-s", target, "-x", "120", "-y", "40", "-c", env.work,
		"env", "-i", `PATH=${env.PATH}`, `HOME=${env.home}`, "TERM=xterm-256color", "LANG=en_US.UTF-8",
		`PI_CODING_AGENT_DIR=${env.agentDir}`, "PI_SKIP_VERSION_CHECK=1", "PI_TELEMETRY=0",
		`PI_AGY_BIN=${path.join(env.bin, "agy")}`, `PI_AGY_GEMINI_DIR=${env.gemini}`,
		"pi", "--offline", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp",
		"-e", extension, "--model", "antigravity/gemini-4-neon:high", ...extraArgs,
	);
	// Ready once the footer names the model.
	await waitFor(target, /gemini-4-neon/, 30_000);
	await sleep(800);
	return target;
}

const pane = (target) => tmux("capture-pane", "-p", "-J", "-S", "-200", "-t", target);
async function waitFor(target, pattern, timeout = 20_000) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		if (pattern.test(pane(target))) return;
		await sleep(200);
	}
	throw new Error(`timed out after ${timeout} ms waiting for ${pattern} in ${target}:\n${pane(target)}`);
}
async function type(target, text) {
	tmux("send-keys", "-t", target, "-l", text);
	await sleep(200);
	tmux("send-keys", "-t", target, "Enter");
}
async function quit(target) {
	// Ctrl+D exits Pi when the editor is empty; Pi's exit ends the tmux session.
	for (let attempt = 0; attempt < 20 && hasSession(target); attempt++) {
		tmux("send-keys", "-t", target, attempt % 2 === 0 ? "C-d" : "C-c");
		await sleep(500);
	}
	assert.ok(!hasSession(target), `${target} did not exit`);
	await sleep(500);
}
function sessionFiles() {
	const dir = path.join(env.agentDir, "sessions");
	if (!fs.existsSync(dir)) return [];
	return fs
		.readdirSync(dir, { recursive: true })
		.map(String)
		.filter((file) => file.endsWith(".jsonl"))
		.map((file) => path.join(dir, file));
}
function sessionIdFromFile(file) {
	const firstLine = fs.readFileSync(file, "utf8").split("\n").find((line) => line.trim());
	if (!firstLine) return undefined;
	const header = JSON.parse(firstLine);
	return typeof header.id === "string" ? header.id : undefined;
}
function show(label, target) {
	const lines = pane(target).split("\n").filter((line) => line.trim());
	console.log(`\n----- ${label} -----\n${lines.slice(-14).join("\n")}`);
}

const results = [];
function check(name, fn) {
	try {
		fn();
		results.push(`PASS ${name}`);
	} catch (error) {
		results.push(`FAIL ${name}: ${error instanceof Error ? error.message : error}`);
	}
}
const typedPrompt = (text) => [[{ type: "text", text }]];
const promptsSent = (since) => prompts(since).map((call) => call.prompt);

async function main() {
	if (spawnSync("tmux", ["-L", SOCKET, "list-sessions"], { stdio: "ignore" }).status === 0) {
		throw new Error(`tmux server ${SOCKET} still has sessions from an earlier run`);
	}

	// 1. A new Pi session and its first prompt.
	let target = await startPi([]);
	let mark = calls().length;
	await type(target, "first question alpha");
	await waitFor(target, /turn=1 heard: first question alpha/);
	show("1: first prompt", target);
	const conversationId = prompts(mark)[0]?.sessionId;
	assert.ok(conversationId, "the first prompt reached the mock");
	check("1 sends only the typed prompt", () => assert.deepEqual(promptsSent(mark), typedPrompt("first question alpha")));
	await quit(target);
	const [originalFile] = sessionFiles();
	check("1 stores the anchor in the Pi session", () => {
		const raw = fs.readFileSync(originalFile, "utf8");
		assert.match(raw, /antigravity-acp-state/);
		assert.match(raw, /"dbCheckpoint":\{"steps":/);
	});
	check("1 forwards PI_SESSION_ID, PI_SESSION_FILE, and PI_PROVIDER to agy acp", () => {
		const firstPrompt = prompts(mark)[0];
		assert.equal(firstPrompt?.piEnv?.sessionId, sessionIdFromFile(originalFile));
		assert.equal(firstPrompt?.piEnv?.sessionFile, originalFile);
		assert.equal(firstPrompt?.piEnv?.provider, "antigravity");
		assert.equal(firstPrompt?.piEnv?.model, undefined);
		assert.equal(firstPrompt?.piEnv?.reasoning, undefined);
	});

	// 2. Pi is closed; Antigravity goes on by itself: a background step ends, its
	//    message wakes agy (SYSTEM_MESSAGE, 101) and agy answers (PLANNER_RESPONSE, 15).
	const db = new DatabaseSync(conversationDb(conversationId));
	try {
		db.exec("UPDATE steps SET status = 2 WHERE idx = 1");
		const next = db.prepare("SELECT MAX(idx) + 1 AS next FROM steps").get().next;
		db.prepare("INSERT INTO steps (idx, step_type, status) VALUES (?, 101, 3), (?, 15, 3)").run(next, next + 1);
	} finally {
		db.close();
	}
	assert.ok(
		!fs.existsSync(`${conversationDb(conversationId)}-wal`) &&
			!fs.existsSync(`${conversationDb(conversationId)}-shm`),
		"cleanly closed WAL conversation leaves no -wal/-shm sidecars",
	);

	// 3. `pi --continue`: nothing goes out until the user types; then the same conversation.
	target = await startPi(["--continue"]);
	mark = calls().length;
	await sleep(1500);
	check("3 sends nothing before the user types", () => assert.equal(prompts(mark).length, 0));
	await type(target, "second question beta");
	await waitFor(target, /turn=2 heard: second question beta|refusing/);
	show("3: pi --continue", target);
	check("3 reattaches to the same agy conversation", () => {
		assert.ok(
			calls().slice(mark).some((call) => call.method === "session/resume" && call.sessionId === conversationId),
			"session/resume on the conversation",
		);
		assert.equal(prompts(mark)[0]?.sessionId, conversationId);
	});
	check("3 sends only the typed prompt", () => assert.deepEqual(promptsSent(mark), typedPrompt("second question beta")));
	check("3 keeps PI_SESSION_ID and PI_SESSION_FILE on pi --continue", () => {
		const resumedPrompt = prompts(mark)[0];
		assert.equal(resumedPrompt?.piEnv?.sessionId, sessionIdFromFile(originalFile));
		assert.equal(resumedPrompt?.piEnv?.sessionFile, originalFile);
		assert.equal(resumedPrompt?.piEnv?.provider, "antigravity");
	});
	await quit(target);

	// 4. Fork the Pi session, go on in the original, then try the fork.
	target = await startPi(["--fork", originalFile]);
	await quit(target);
	const forkFile = sessionFiles().find((file) => file !== originalFile);
	assert.ok(forkFile, "pi --fork wrote a session file");
	target = await startPi(["--session", originalFile]);
	mark = calls().length;
	await type(target, "third question gamma");
	await waitFor(target, /turn=3 heard: third question gamma|refusing/);
	show("4: the original goes on", target);
	check("4 the original continues the conversation", () => assert.equal(prompts(mark)[0]?.sessionId, conversationId));
	await quit(target);
	target = await startPi(["--session", forkFile]);
	mark = calls().length;
	await type(target, "fork question delta");
	await waitFor(target, /refusing|heard: fork question delta/);
	await sleep(1500);
	show("4: the fork after the original went on", target);
	check("4 the fork refuses with the divergence message", () =>
		assert.match(pane(target), /refusing to continue from this point/));
	check("4 the fork sends nothing to agy", () => assert.equal(prompts(mark).length, 0));
	check("4 Pi does not retry the refusal", () => assert.doesNotMatch(pane(target), /retrying/i));
	await quit(target);

	// 5. `/agy sessions`: import the conversation into a new Pi session and continue it.
	const filesBeforeImport = new Set(sessionFiles());
	const markBeforeList = calls().length;
	target = await startPi([]);
	await type(target, "/agy sessions");
	await sleep(1000);
	// The first Enter may only accept the command autocomplete.
	if (!/mock conversation/.test(pane(target))) tmux("send-keys", "-t", target, "Enter");
	await waitFor(target, /mock conversation/);
	show("5: /agy sessions", target);
	tmux("send-keys", "-t", target, "Enter");
	await waitFor(target, /Imported session/);
	const listCall = calls().slice(markBeforeList).find((call) => call.method === "session/list");
	mark = calls().length;
	await type(target, "imported question epsilon");
	await waitFor(target, /heard: imported question epsilon|refusing/);
	show("5: the imported conversation goes on", target);
	check("5 the imported conversation continues in agy", () => {
		assert.ok(calls().slice(mark).some((call) => call.method === "session/resume" && call.sessionId === conversationId));
		assert.equal(prompts(mark)[0]?.sessionId, conversationId);
		assert.match(pane(target), /turn=4 heard: imported question epsilon/);
	});
	check("5 sends only the typed prompt", () => assert.deepEqual(promptsSent(mark), typedPrompt("imported question epsilon")));
	await quit(target);
	check("5 restarts agy acp with the imported Pi session's PI_SESSION_ID and PI_SESSION_FILE", () => {
		const importedPrompt = prompts(mark)[0];
		const newFiles = sessionFiles().filter((file) => !filesBeforeImport.has(file));
		const importedFile = newFiles.find((file) =>
			fs.readFileSync(file, "utf8").includes("imported question epsilon"),
		);
		assert.ok(listCall, "session/list ran before import");
		assert.ok(importedFile, "import created a new Pi session file");
		assert.notEqual(importedPrompt?.pid, listCall.pid, "imported Pi session spawns a fresh agy acp process");
		assert.notEqual(importedPrompt?.piEnv?.sessionId, listCall.piEnv?.sessionId);
		assert.equal(importedPrompt?.piEnv?.sessionId, sessionIdFromFile(importedFile));
		assert.equal(importedPrompt?.piEnv?.sessionFile, importedFile);
		assert.equal(importedPrompt?.piEnv?.provider, "antigravity");
	});

	// 6. Stop a turn after agy ran a tool (Esc), then send the next prompt.
	target = await startPi([]);
	mark = calls().length;
	await type(target, "run a tool and keep working zeta");
	await waitFor(target, /MOCK TOOL OUTPUT/);
	await waitFor(target, /exit 2/);
	await waitFor(target, /Output truncated by agy · \/agy output 1/);
	assert.doesNotMatch(pane(target), /MOCK FULL STEP LOG/);
	await type(target, "/agy output 1");
	await waitFor(target, /MOCK FULL STEP LOG/);
	tmux("send-keys", "-t", target, "Escape");
	await waitFor(target, /Plan · 1\/2 done · ◉ Verify mock tool/, 25_000);
	check("6 local viewer and long-turn progress send no prompts", () => {
		assert.deepEqual(promptsSent(mark), typedPrompt("run a tool and keep working zeta"));
		assert.ok(sessionFiles().every((file) => !fs.readFileSync(file, "utf8").includes("MOCK FULL STEP LOG")));
	});
	await sleep(800);
	tmux("send-keys", "-t", target, "Escape");
	const stoppedConversation = prompts(mark)[0]?.sessionId;
	assert.ok(stoppedConversation, "the stopped prompt reached the mock");
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline && !calls().slice(mark).some((call) => call.method === "session/cancel")) await sleep(200);
	await sleep(1000);
	show("6: the stopped turn", target);
	check("6 shows the interruption summary with completed tools", () => {
		assert.match(pane(target), /Antigravity · interrupted/);
		assert.match(pane(target), /Tools completed: 1\/1/);
	});
	const afterStop = calls().length;
	await type(target, "after stop eta");
	await waitFor(target, /heard: after stop eta|refusing/);
	show("6: the prompt after the stop", target);
	check("6 the stop cancels the agy turn", () =>
		assert.ok(calls().slice(mark, afterStop).some((call) => call.method === "session/cancel" && call.sessionId === stoppedConversation)));
	check("6 the next prompt continues the same agy conversation", () => {
		assert.doesNotMatch(pane(target), /refusing/);
		assert.ok(!calls().slice(afterStop).some((call) => call.method === "session/new"), "no new agy conversation");
		assert.equal(prompts(afterStop)[0]?.sessionId, stoppedConversation);
		assert.match(pane(target), /turn=2 heard: after stop eta/);
	});
	check("6 sends only the typed prompt", () => assert.deepEqual(promptsSent(afterStop), typedPrompt("after stop eta")));
	await quit(target);

	// 7. A turn runs a tool and ends with an upstream 400 error; Pi quits and `pi --continue` resumes it.
	target = await startPi([]);
	mark = calls().length;
	await type(target, "fail after a tool theta");
	await waitFor(target, /Request contains an invalid argument/);
	await sleep(600);
	show("7: the failed turn", target);
	check("7 shows the interruption checkpoint after the error", () => {
		assert.match(pane(target), /Checkpoint recorded for this turn/);
	});
	const failedConversation = prompts(mark)[0]?.sessionId;
	assert.ok(failedConversation, "the failing prompt reached the mock");
	await quit(target);
	target = await startPi(["--continue"]);
	const afterError = calls().length;
	await type(target, "after error restart iota");
	await waitFor(target, /heard: after error restart iota|refusing/);
	show("7: pi --continue after failed turn", target);
	check("7 reattaches to the same agy conversation after error and restart", () => {
		assert.doesNotMatch(pane(target), /refusing/);
		assert.ok(
			calls().slice(afterError).some((call) => call.method === "session/resume" && call.sessionId === failedConversation),
			"session/resume on the failed conversation",
		);
		assert.ok(!calls().slice(afterError).some((call) => call.method === "session/new"), "no new agy conversation");
		assert.equal(prompts(afterError)[0]?.sessionId, failedConversation);
		assert.match(pane(target), /turn=2 heard: after error restart iota/);
	});
	check("7 sends only the typed prompt", () => assert.deepEqual(promptsSent(afterError), typedPrompt("after error restart iota")));
	await quit(target);

	// 8. Headless print mode (`pi -p`): works end-to-end and sends only the prompt text.
	mark = calls().length;
	const headless = spawnSync(
		"pi",
		[
			"--offline", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp",
			"-e", extension, "--model", "antigravity/gemini-4-neon:high",
			"-p", "headless question kappa",
		],
		{
			cwd: env.work,
			encoding: "utf8",
			timeout: 30_000,
			env: {
				PATH: env.PATH,
				HOME: env.home,
				TERM: "dumb",
				LANG: "en_US.UTF-8",
				PI_CODING_AGENT_DIR: env.agentDir,
				PI_SKIP_VERSION_CHECK: "1",
				PI_TELEMETRY: "0",
				PI_AGY_BIN: path.join(env.bin, "agy"),
				PI_AGY_GEMINI_DIR: env.gemini,
				PI_SESSION_ID: "stale-parent-session-id",
				PI_SESSION_FILE: "/stale/parent.jsonl",
				PI_MODEL: "stale-parent-model",
				PI_REASONING_LEVEL: "max",
			},
		},
	);
	check("8 pi -p succeeds headlessly and prints the answer", () => {
		assert.ifError(headless.error);
		assert.equal(headless.status, 0, `stderr:\n${headless.stderr}\nstdout:\n${headless.stdout}`);
		assert.match(headless.stdout, /turn=1 heard: headless question kappa/);
	});
	check("8 pi -p sends only the prompt text", () =>
		assert.deepEqual(promptsSent(mark), typedPrompt("headless question kappa")));
	check("8 pi -p replaces inherited parent PI_* vars with its own PI_SESSION_ID", () => {
		const headlessPrompt = prompts(mark)[0];
		assert.ok(headlessPrompt?.piEnv?.sessionId, "pi -p sets PI_SESSION_ID");
		assert.notEqual(headlessPrompt?.piEnv?.sessionId, "stale-parent-session-id");
		assert.notEqual(headlessPrompt?.piEnv?.sessionFile, "/stale/parent.jsonl");
		assert.equal(headlessPrompt?.piEnv?.provider, "antigravity");
		assert.equal(headlessPrompt?.piEnv?.model, undefined);
		assert.equal(headlessPrompt?.piEnv?.reasoning, undefined);
	});

	// 9. Native Pi steering (Enter during a running tool) sends a second session/prompt without session/cancel or toast.
	target = await startPi([]);
	mark = calls().length;
	await type(target, "run a slow tool lambda");
	await waitFor(target, /sleep 2 && echo slow/);
	await sleep(300);
	await type(target, "steer mid tool mu");
	await waitFor(target, /turn=2 steered: steer mid tool mu/);
	await sleep(400);
	show("9: native steering at tool boundary", target);
	check("9 steers natively at tool boundary without session/cancel or deferred toast", () => {
		const screen = pane(target);
		assert.match(screen, /SLOW TOOL DONE/);
		assert.match(screen, /turn=2 steered: steer mid tool mu/);
		assert.doesNotMatch(screen, /Antigravity is still working/);
		assert.equal(calls().slice(mark).some((call) => call.method === "session/cancel"), false);
		assert.deepEqual(promptsSent(mark), [
			...typedPrompt("run a slow tool lambda"),
			...typedPrompt("steer mid tool mu"),
		]);
	});
	await quit(target);

	// 10. Native Pi steering (Enter while agy >= 1.5.20 holds session/prompt open for a background task).
	target = await startPi([]);
	mark = calls().length;
	await type(target, "run a background task nu");
	await waitFor(target, /Background deploy started\./);
	await sleep(700);
	await type(target, "/agy tasks");
	await sleep(800);
	// The first Enter may only accept the command autocomplete, as in case 5.
	if (!/Antigravity tasks · Enter/.test(pane(target))) tmux("send-keys", "-t", target, "Enter");
	await waitFor(target, /Running · task-1 .*make deploy/);
	tmux("send-keys", "-t", target, "Enter");
	await waitFor(target, /Home\/End · Esc to close/);
	check("10 opens the running task log without sending a prompt", () => {
		assert.match(pane(target), /Antigravity · task-1/);
		assert.match(pane(target), /building\.\.\./);
		assert.deepEqual(promptsSent(mark), typedPrompt("run a background task nu"));
	});
	tmux("send-keys", "-t", target, "Escape");
	await sleep(500);
	await type(target, "steer during bg xi");
	await waitFor(target, /turn=2 steered: steer during bg xi/);
	await sleep(400);
	show("10: native steering during background wait", target);
	check("10 yields background-waiting turn cleanly and steers without session/cancel", () => {
		const screen = pane(target);
		assert.match(screen, /Background deploy started\./);
		assert.match(screen, /turn=2 steered: steer during bg xi/);
		assert.doesNotMatch(screen, /Antigravity is still working/);
		assert.equal(calls().slice(mark).some((call) => call.method === "session/cancel"), false);
		assert.deepEqual(promptsSent(mark), [
			...typedPrompt("run a background task nu"),
			...typedPrompt("steer during bg xi"),
		]);
	});
	await quit(target);

	// 11. Only this disposable Pi process sees a fake TLS handshake. Require the stub
	// to have loaded before triggering the failure so no real connection is attempted.
	const mockNetwork = path.join(env.root, "mock-network.mjs");
	fs.writeFileSync(mockNetwork, `
		import tls from "node:tls";
		import { EventEmitter } from "node:events";
		export default function (pi) {
			tls.connect = () => {
				const socket = Object.assign(new EventEmitter(), { authorized: true, unref() {}, destroy() {} });
				setImmediate(() => socket.emit("secureConnect"));
				return socket;
			};
			pi.on("session_start", (_, ctx) => ctx.ui.notify("Mock TLS ready", "info"));
		}
	`);
	target = await startPi(["-e", mockNetwork]);
	await waitFor(target, /Mock TLS ready/);
	mark = calls().length;
	await type(target, "lose connectivity omicron");
	await waitFor(target, /echo saved/);
	await type(target, "/agy recover finish remaining work pi");
	await waitFor(target, /turn=2 heard: finish remaining work pi/);
	show("11: one-shot recovery after a tool", target);
	check("11 sends the queued user message once on the same conversation", () => {
		assert.deepEqual(promptsSent(mark), [
			...typedPrompt("lose connectivity omicron"),
			...typedPrompt("finish remaining work pi"),
		]);
		assert.equal(prompts(mark)[0].sessionId, prompts(mark)[1].sessionId);
	});
	await quit(target);

	check("only the expected prompts reached agy", () =>
		assert.deepEqual(promptsSent(0), [
			...typedPrompt("first question alpha"),
			...typedPrompt("second question beta"),
			...typedPrompt("third question gamma"),
			...typedPrompt("imported question epsilon"),
			...typedPrompt("run a tool and keep working zeta"),
			...typedPrompt("after stop eta"),
			...typedPrompt("fail after a tool theta"),
			...typedPrompt("after error restart iota"),
			...typedPrompt("headless question kappa"),
			...typedPrompt("run a slow tool lambda"),
			...typedPrompt("steer mid tool mu"),
			...typedPrompt("run a background task nu"),
			...typedPrompt("steer during bg xi"),
			...typedPrompt("lose connectivity omicron"),
			...typedPrompt("finish remaining work pi"),
		]));
}

try {
	await main();
} catch (error) {
	results.push(`FAIL run: ${error instanceof Error ? error.message : error}`);
} finally {
	const left = spawnSync("tmux", ["-L", SOCKET, "list-sessions", "-F", "#{session_name}"], { encoding: "utf8" });
	for (const target of (left.stdout ?? "").split("\n").filter(Boolean)) await quit(target).catch(() => {});
	const lines = calls().map((call) =>
		[call.pid, call.method, call.sessionId?.slice(0, 8), call.prompt ? JSON.stringify(call.prompt) : undefined]
			.filter((part) => part !== undefined)
			.join(" "));
	console.log(`\n===== ACP requests =====\n${lines.join("\n")}`);
	console.log(`\n===== results =====\n${results.join("\n")}`);
	if (keep) console.log(`kept ${env.root}`);
	else fs.rmSync(env.root, { recursive: true, force: true });
	if (results.some((line) => line.startsWith("FAIL"))) process.exitCode = 1;
}
