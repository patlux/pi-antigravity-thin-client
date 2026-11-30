import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

/**
 * The Node.js minimum the package declares has to be one it can run on:
 * - `src/session/agy-turn-outcome.ts` imports `node:sqlite` when the extension loads, and
 *   Node.js offers that module without a flag from 22.13.0 on.
 * - The package runs inside Pi, so it cannot support an older Node.js than Pi does.
 * `package.json`, `package-lock.json`, README.md and CONTRIBUTING.md must name the same minimum.
 */
type Version = readonly [number, number, number];

const ROOT = path.join(import.meta.dirname, "..");
const SQLITE_WITHOUT_FLAG: Version = [22, 13, 0];

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJson(...segments: string[]): unknown {
	return JSON.parse(fs.readFileSync(path.join(ROOT, ...segments), "utf8"));
}

function nodeRange(manifest: unknown, label: string): string {
	const engines = isRecord(manifest) ? manifest.engines : undefined;
	const range = isRecord(engines) ? engines.node : undefined;
	assert.equal(typeof range, "string", `${label} declares engines.node`);
	return String(range);
}

function minimumOf(range: string, label: string): Version {
	const match = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(range.trim());
	assert.ok(match, `${label}: engines.node "${range}" has the form >=X.Y.Z`);
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isBelow(version: Version, other: Version): boolean {
	for (let i = 0; i < 3; i++) {
		if (version[i] !== other[i]) return version[i] < other[i];
	}
	return false;
}

describe("declared Node.js minimum", () => {
	const declaredRange = nodeRange(readJson("package.json"), "package.json");
	const declared = minimumOf(declaredRange, "package.json");

	it("has node:sqlite without a flag", () => {
		assert.equal(
			isBelow(declared, SQLITE_WITHOUT_FLAG),
			false,
			`engines.node ${declaredRange} is below ${SQLITE_WITHOUT_FLAG.join(".")}; the extension does not load there`,
		);
	});

	it("is not below the minimum of the Pi version the package is built against", () => {
		const piRange = nodeRange(
			readJson("node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
			"@earendil-works/pi-coding-agent",
		);
		const pi = minimumOf(piRange, "@earendil-works/pi-coding-agent");
		assert.equal(isBelow(declared, pi), false, `engines.node ${declaredRange} is below Pi's ${piRange}`);
	});

	it("is the same in package-lock.json, README.md and CONTRIBUTING.md", () => {
		const lock = readJson("package-lock.json");
		const packages = isRecord(lock) ? lock.packages : undefined;
		const rootPackage = isRecord(packages) ? packages[""] : undefined;
		assert.equal(nodeRange(rootPackage, "package-lock.json"), declaredRange);

		assert.equal(declared[2], 0, "the documents name the minimum as X.Y");
		const short = `${declared[0]}.${declared[1]}`;
		const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
		assert.ok(readme.includes(`Node.js ${short} or newer`), `README.md names Node.js ${short} or newer`);
		const contributing = fs.readFileSync(path.join(ROOT, "CONTRIBUTING.md"), "utf8");
		assert.ok(contributing.includes(`Node.js ${short}+`), `CONTRIBUTING.md names Node.js ${short}+`);
	});
});
