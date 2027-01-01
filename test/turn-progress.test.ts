import * as assert from "node:assert/strict";
import { it } from "node:test";
import { TurnProgress } from "../src/ui/turn-progress.ts";
import { interactiveContext } from "./human-input.ts";

it("summarizes only the interrupted session once, after settlement, and drops superseded failures", () => {
	const progress = new TurnProgress();
	progress.start("pi", undefined, "model");
	progress.update("pi", { sessionUpdate: "tool_call", title: "sensitive", kind: "execute", status: "completed", toolCallId: "one" });
	progress.finish("pi");
	progress.noteInterruption("pi", true);
	assert.equal(progress.takeInterruption("other", false), undefined);
	const summary = progress.takeInterruption("pi", false);
	assert.equal(summary?.turn.completed, 1);
	assert.equal(summary?.turn.lastAction, "shell");
	assert.equal(summary?.checkpoint, true);
	assert.equal(progress.takeInterruption("pi", true), undefined);

	progress.start("pi", undefined, "model");
	progress.finish("pi");
	progress.noteInterruption("pi", false);
	progress.start("pi", undefined, "model");
	progress.finish("pi");
	assert.equal(progress.takeInterruption("pi", false), undefined);
	progress.start("pi", undefined, "model");
	progress.finish("pi");
	assert.equal(progress.takeInterruption("pi", true)?.checkpoint, false);
});

it("waits for a long TUI turn and removes its widget exactly once", (t) => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 100 });
	const changes: boolean[] = [];
	const ctx = interactiveContext("/tmp", { mode: "tui" });
	ctx.ui.setWidget = (_key: string, value: unknown) => { changes.push(value !== undefined); };
	const progress = new TurnProgress();
	progress.start("pi", ctx, "model");
	t.mock.timers.tick(14_000);
	assert.deepEqual(changes, []);
	t.mock.timers.tick(2_000);
	progress.stop("other");
	assert.deepEqual(changes, [true]);
	progress.stop("pi");
	progress.stop();
	t.mock.timers.tick(20_000);
	assert.deepEqual(changes, [true, false]);
});

it("uses ACP plan and update_steps, counts unique calls and only confirmed diff paths", () => {
	const progress = new TurnProgress();
	progress.start("pi", undefined, "model");
	progress.update("pi", { sessionUpdate: "plan", entries: [{ content: "Analyze", status: "in_progress" }] });
	assert.match(progress.rows("model").join(""), /0\/1 done · ◉ Analyze/);
	progress.update("pi", { sessionUpdate: "tool_call", title: "Run update_steps", toolCallId: "plan", rawInput: {
		steps: [{ status: "done" }, { title: "Run\ntests", status: "running" }, { status: "pending" }],
	} });
	for (const id of ["a", "a", "b", "failed"]) {
		progress.update("pi", { sessionUpdate: "tool_call", kind: "edit", toolCallId: id,
			content: [{ type: "diff", path: id === "failed" ? "other" : "one", newText: "private" }] });
		progress.update("pi", { sessionUpdate: "tool_call_update", toolCallId: id, status: id === "failed" ? "failed" : "completed" });
	}
	progress.update("other", { sessionUpdate: "plan", entries: [] });
	progress.update("pi", { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "private" } });
	const rows = progress.rows("model").join(" ");
	assert.match(rows, /1\/3 done · ◉ Run tests/);
	assert.doesNotMatch(rows, /private/);
	assert.equal(progress.snapshot("pi")?.calls, 4);
	assert.equal(progress.snapshot("pi")?.completed, 2);
	assert.equal(progress.snapshot("pi")?.files, 1);
	assert.equal(progress.snapshot("other"), undefined);
	progress.stop();
	assert.deepEqual(progress.rows("model"), []);
});
