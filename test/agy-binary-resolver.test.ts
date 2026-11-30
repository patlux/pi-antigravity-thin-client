import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	configuredAgyBinaryPath,
	describeMissingAgyBinary,
	resolveAgyBinary,
} from "../src/acp/binary-resolver.ts";
import { AcpProcessManager } from "../src/acp/process-manager.ts";
import { DEFAULT_BRIDGE_CONFIG } from "../src/config.ts";

/**
 * A configured `agy` path (`agyBin`, `PI_AGY_BIN`) is a decision. When it does not point to
 * an executable file, the resolver must not start another `agy` instead: a test whose stub
 * path is wrong would otherwise send its prompts to the real Antigravity.
 */
function withFakeAgyOnPath<T>(fn: (dirs: { root: string; pathDir: string; onPath: string }) => T): T {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-resolver-"));
	try {
		const pathDir = path.join(root, "bin");
		fs.mkdirSync(pathDir, { recursive: true });
		// Never started; the resolver only looks at the file.
		const onPath = path.join(pathDir, "agy");
		fs.writeFileSync(onPath, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		return fn({ root, pathDir, onPath });
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

describe("configured agy path", () => {
	it("finds agy on PATH when no path is configured", () => {
		withFakeAgyOnPath(({ root, pathDir, onPath }) => {
			const found = resolveAgyBinary({ env: { PATH: pathDir }, homeDir: root });
			assert.equal(found?.binPath, onPath);
			assert.equal(found?.source, "path");
		});
	});

	it("uses the configured path when it is an executable file", () => {
		withFakeAgyOnPath(({ root, pathDir }) => {
			const stub = path.join(root, "stub-agy");
			fs.writeFileSync(stub, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
			const fromConfig = resolveAgyBinary({ configuredBin: stub, env: { PATH: pathDir }, homeDir: root });
			assert.equal(fromConfig?.binPath, stub);
			assert.equal(fromConfig?.source, "config");
			const fromEnv = resolveAgyBinary({ env: { PI_AGY_BIN: stub, PATH: pathDir }, homeDir: root });
			assert.equal(fromEnv?.binPath, stub);
			assert.equal(fromEnv?.source, "config");
		});
	});

	it("does not fall back to the agy on PATH when the configured path does not exist", () => {
		withFakeAgyOnPath(({ root, pathDir }) => {
			const missing = path.join(root, "no-such-dir", "stub-agy");
			assert.equal(
				resolveAgyBinary({ configuredBin: missing, env: { PATH: pathDir }, homeDir: root }),
				undefined,
			);
			assert.equal(
				resolveAgyBinary({ env: { PI_AGY_BIN: missing, PATH: pathDir }, homeDir: root }),
				undefined,
			);
		});
	});

	it(
		"does not fall back when the configured file is not executable",
		{ skip: process.platform === "win32" ? "Windows has no executable bit" : false },
		() => {
			withFakeAgyOnPath(({ root, pathDir }) => {
				const notExecutable = path.join(root, "stub-agy");
				fs.writeFileSync(notExecutable, "#!/bin/sh\nexit 1\n", { mode: 0o644 });
				assert.equal(
					resolveAgyBinary({ configuredBin: notExecutable, env: { PATH: pathDir }, homeDir: root }),
					undefined,
				);
			});
		},
	);

	it("names the configured path in the error, and PATH when none is configured", () => {
		const configured = path.join(os.tmpdir(), "no-such-dir", "stub-agy");
		assert.equal(configuredAgyBinaryPath({ configuredBin: `  ${configured} `, env: {} }), configured);
		assert.equal(configuredAgyBinaryPath({ env: { PI_AGY_BIN: configured } }), configured);
		assert.equal(configuredAgyBinaryPath({ env: {} }), undefined);

		const withPath = describeMissingAgyBinary({ configuredBin: configured, env: {} });
		assert.ok(withPath.includes(configured), withPath);
		assert.ok(withPath.includes("PI_AGY_BIN"), withPath);
		assert.equal(
			describeMissingAgyBinary({ env: {} }),
			"Antigravity CLI (agy) not found. Install agy and put it on PATH, or set PI_AGY_BIN.",
		);
	});

	it("fails to start a process for a wrong agyBin instead of using another agy", () => {
		const missing = path.join(os.tmpdir(), "pi-agy-resolver-no-such-dir", "stub-agy");
		const manager = new AcpProcessManager();
		assert.throws(
			() => manager.resolveBinary({ ...DEFAULT_BRIDGE_CONFIG, agyBin: missing }),
			(error: unknown) => error instanceof Error && error.message.includes(missing),
		);
	});
});
