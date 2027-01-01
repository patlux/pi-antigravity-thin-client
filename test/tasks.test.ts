import * as assert from "node:assert/strict";
import { it } from "node:test";
import type { BackgroundTask } from "../src/background/agy-activity.ts";
import { DEFAULT_BRIDGE_CONFIG } from "../src/config.ts";
import { showTasks } from "../src/ui/tasks.ts";
import { interactiveContext } from "./human-input.ts";

it("groups commands, timers and finished tasks; a selection cannot follow a conversation switch", async () => {
	const session = "pi";
	let current = "one";
	const ctx = interactiveContext("/tmp", { mode: "tui", sessionManager: { getSessionId: () => session } });
	const base: BackgroundTask = { taskId: "task-1", stepIndex: 1, kind: "command", description: "build", startedAtMs: 1000 };
	const tasks: BackgroundTask[] = [
		{ ...base, finished: { outcome: "failed", exitCode: 2, atMs: 4000 } },
		{ ...base, taskId: "task-2", stepIndex: 2, kind: "timer", startedAtMs: Date.now(), timerSeconds: 240 },
		{ ...base, taskId: "task-3", stepIndex: 3, summary: "\x1b[34mtest\nrun" },
	];
	let picked = false;
	ctx.ui.select = async (_title, rows) => {
		assert.match(rows[0], /^Running · task-3 .*test run$/);
		assert.match(rows[1], /^Scheduled · task-2 · in 4m/);
		assert.match(rows[2], /^Finished · task-1 · exit 2 · 3 s/);
		current = "two";
		picked = true;
		return rows[0];
	};
	ctx.ui.notify = () => assert.fail("must not show a stale selection");
	await showTasks(ctx, { config: DEFAULT_BRIDGE_CONFIG, getTelemetrySnapshot: () => ({ agySessionId: current }) }, current, tasks);
	assert.ok(picked);
});
