import * as assert from "node:assert/strict";
import { it } from "node:test";
import { SessionDiagnostics } from "../src/session/diagnostics.ts";

it("retains only bounded, session-local event categories, not arbitrary server data", async () => {
	const log = new SessionDiagnostics();
	const failure = new Error("private server response");
	failure.name = "sensitive name";
	await assert.rejects(log.measure("one", "session/new", undefined, async () => { throw failure; }), failure);
	assert.match(log.lastError("one") ?? "", /session\/new · request error/);
	assert.doesNotMatch(log.lines("one").join(""), /private|sensitive|one/);
	assert.deepEqual(log.lines("two"), []);
	for (let n = 0; n < 34; n++) log.record("two", "session/resume", "ok", n);
	assert.equal(log.lines("two").length, 32);
	assert.match(log.lines("two")[0], /33 ms$/);
	assert.equal(log.lastError("two"), undefined);
	log.record("two", "connection", "disconnected");
	assert.match(log.lastError("two") ?? "", /connection · disconnected/);
});
