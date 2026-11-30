import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	DEFAULT_BRIDGE_CONFIG,
	describeBridgeConfigFileProblem,
	findBridgeConfigFileProblems,
	loadBridgeConfig,
	saveGlobalBridgeConfigPatch,
} from "../src/config.ts";

/** A hand-edited file with one comma too many: no valid JSON, but all settings are still there. */
const BROKEN = '{\n  "sandbox": true,\n  "idleReleaseMinutes": 5,\n}\n';

function withAgentDir<T>(fn: (dirs: { agentDir: string; file: string; env: NodeJS.ProcessEnv }) => T): T {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-config-problems-"));
	try {
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		return fn({
			agentDir,
			file: path.join(agentDir, "antigravity.json"),
			env: { PI_CODING_AGENT_DIR: agentDir },
		});
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

describe("antigravity.json that cannot be used", () => {
	it("reports a file that is no valid JSON; loading falls back to the defaults", () => {
		withAgentDir(({ file, env }) => {
			fs.writeFileSync(file, BROKEN);

			const config = loadBridgeConfig({ env });
			assert.equal(config.sandbox, DEFAULT_BRIDGE_CONFIG.sandbox);
			assert.equal(config.idleReleaseMinutes, DEFAULT_BRIDGE_CONFIG.idleReleaseMinutes);

			const problems = findBridgeConfigFileProblems({ env });
			assert.equal(problems.length, 1);
			assert.equal(problems[0].filePath, file);
			assert.match(problems[0].reason, /^is not valid JSON \(/);
			const text = describeBridgeConfigFileProblem(problems[0]);
			assert.ok(text.includes(file), text);
			assert.ok(text.includes("defaults apply"), text);
		});
	});

	it("reports a file that holds no JSON object", () => {
		withAgentDir(({ file, env }) => {
			fs.writeFileSync(file, '["sandbox"]');
			assert.deepEqual(findBridgeConfigFileProblems({ env }), [
				{ filePath: file, reason: "does not contain a JSON object" },
			]);
		});
	});

	it("reports nothing for a missing, an empty or a valid file", () => {
		withAgentDir(({ file, env }) => {
			assert.deepEqual(findBridgeConfigFileProblems({ env }), []);
			fs.writeFileSync(file, "\n");
			assert.deepEqual(findBridgeConfigFileProblems({ env }), []);
			fs.writeFileSync(file, '{ "sandbox": true }');
			assert.deepEqual(findBridgeConfigFileProblems({ env }), []);
			assert.equal(loadBridgeConfig({ env }).sandbox, true);
		});
	});

	it("checks the project file only in a trusted project", () => {
		withAgentDir(({ agentDir, env }) => {
			const project = path.join(agentDir, "..", "workspace");
			fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
			const projectFile = path.join(project, ".pi", "antigravity.json");
			fs.writeFileSync(projectFile, BROKEN);

			assert.deepEqual(findBridgeConfigFileProblems({ env, cwd: project, isProjectTrusted: false }), []);
			const trusted = findBridgeConfigFileProblems({ env, cwd: project, isProjectTrusted: true });
			assert.deepEqual(
				trusted.map((problem) => problem.filePath),
				[projectFile],
			);
		});
	});

	it("does not overwrite a file it cannot parse", () => {
		withAgentDir(({ file, env }) => {
			fs.writeFileSync(file, BROKEN);
			assert.throws(
				() => saveGlobalBridgeConfigPatch({ agyExecutionMode: "plan" }, env),
				(error: unknown) =>
					error instanceof Error && error.message.includes(file) && error.message.includes("not valid JSON"),
			);
			assert.equal(fs.readFileSync(file, "utf8"), BROKEN, "the user's settings are still in the file");
		});
	});

	it("still merges into a valid file and creates a missing or empty one", () => {
		withAgentDir(({ file, env }) => {
			saveGlobalBridgeConfigPatch({ agyExecutionMode: "plan" }, env);
			assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { agyExecutionMode: "plan" });

			fs.writeFileSync(file, '{ "sandbox": true, "idleReleaseMinutes": 5 }');
			saveGlobalBridgeConfigPatch({ agyExecutionMode: "auto" }, env);
			assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
				sandbox: true,
				idleReleaseMinutes: 5,
				agyExecutionMode: "auto",
			});

			fs.writeFileSync(file, "");
			saveGlobalBridgeConfigPatch({ agyExecutionMode: "default" }, env);
			assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { agyExecutionMode: "default" });
		});
	});
});
