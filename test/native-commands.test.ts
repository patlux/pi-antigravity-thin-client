import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_BRIDGE_CONFIG } from "../src/config.ts";
import { commandItems, compactMeterReport, compactReport, NativeCommands } from "../src/ui/native-commands.ts";
import { buildAntigravityCommandCompletions } from "../src/ui/tool-activation.ts";

test("ACP items preserve skill names but cannot shadow management commands or inject terminal controls", () => {
	const items = commandItems([null, {}, { name: "/goal" }, { name: "goal", description: "work\nnow\x1b" },
		{ name: "skill:测试" }, { name: "status" }, { name: "LOGIN" }, { name: "mode" }, { name: "commands" },
		{ name: "goal evil" }, { name: "compact" }]);
	assert.deepEqual(items.map(i => i.value), ["goal", "skill:测试", "compact"]);
	assert.equal(items[0].description, "work now ");
	assert.deepEqual(buildAntigravityCommandCompletions("go", items), [items[0]]);
	assert.equal(buildAntigravityCommandCompletions("goal task", items), null);
	assert.equal(buildAntigravityCommandCompletions("compact", items), null);
	assert.deepEqual(buildAntigravityCommandCompletions("com", items)?.map(i => i.value), ["commands", "compact"]);
	assert.equal(buildAntigravityCommandCompletions("agent-mode au", items)?.[0].value, "agent-mode auto");
});

test("cache survives a restart and an empty live update clears prior suggestions", async () => {
	const root = mkdtempSync(join(tmpdir(), "agy-commands-"));
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		const config = { ...DEFAULT_BRIDGE_CONFIG, agyBin: process.execPath, geminiDir: root };
		const items = commandItems([{ name: "goal" }]);
		const cold = new NativeCommands(config, root);
		cold.update(items);
		cold.dispose();
		const warm = new NativeCommands(config, root);
		assert.deepEqual(await warm.list(), items);
		warm.update([]);
		assert.deepEqual(await warm.list(), []);
		warm.dispose();
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		rmSync(root, { recursive: true, force: true });
	}
});

test("compact never claims savings for missing, stale, invalid or cross-session telemetry", () => {
	const start = { agySessionId: "a", usedTokens: 10000 };
	for (const usedTokens of [undefined, 0, -1, 10000, 19000, NaN]) {
		assert.match(compactReport(start, { ...start, usedTokens }), /No context reduction confirmed/);
	}
	assert.match(compactReport(start, { agySessionId: "b", usedTokens: 3000 }), /No context reduction confirmed/);
	assert.match(compactReport(start, { ...start, usedTokens: 3000 }), /10,000 → 3,000 tokens \(70.0% less\)/);
});

test("labels Pi estimates separately and only compares matching context windows", () => {
	const meter = { percent: 26.6, contextWindow: 1_000_000 };
	assert.match(compactMeterReport(meter, { ...meter, percent: 2.2 }) ?? "", /26.6% → 2.2% \(not confirmed by ACP\)/);
	for (const percent of [null, 0, 26.59, 26.6, 27, NaN]) {
		assert.equal(compactMeterReport(meter, { ...meter, percent }), undefined);
	}
	assert.equal(compactMeterReport(meter, { percent: 2.2, contextWindow: 200_000 }), undefined);
});
