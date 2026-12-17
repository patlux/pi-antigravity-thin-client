import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { AGY_SESSION_ANCHOR_CUSTOM_TYPE, type AgySessionAnchor } from "../src/session/checkpoint-sync.ts";
import { treeForkPoint, withAssistantAnchor } from "../src/session/tree-fork.ts";

const anchor: AgySessionAnchor = {
	version: 1, agySessionId: "origin", toolMode: "agy-tools", transcriptDigest: "d", messageCount: 2,
	mountDigest: "m", toolsDigest: "t", forkMessageId: "step-7", assistantEntryId: "reply",
	dbCheckpoint: { steps: 8, generations: 1, executions: 0, fingerprint: "f" },
};
const reply: SessionEntry = {
	type: "message", id: "reply", parentId: null, timestamp: "", message: {
		role: "assistant", content: [], api: "antigravity-acp", provider: "antigravity", model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop", timestamp: 1,
	},
};
const entry = (id: string, data: AgySessionAnchor): SessionEntry => ({
	type: "custom", customType: AGY_SESSION_ANCHOR_CUSTOM_TYPE, id, data, parentId: data.assistantEntryId ?? null, timestamp: "",
});
const first = entry("first", anchor);
const later = entry("second", { ...anchor, assistantEntryId: "reply2", dbCheckpoint: { ...anchor.dbCheckpoint!, steps: 15 } });

test("tree restores only the exact assistant's detached metadata, not another identical reply", () => {
	assert.deepEqual(withAssistantAnchor([reply], [first, later]), [reply, first]);
	assert.deepEqual(withAssistantAnchor([reply], [later]), [reply]);
	assert.deepEqual(withAssistantAnchor([reply], [first, entry("duplicate", anchor)]), [reply]);
	assert.deepEqual(withAssistantAnchor([reply, first], [first, later]), [reply, first]);
});

test("native fork requires a recorded message ID and evidence of a later turn outside this branch", () => {
	const branch = [reply, first];
	const entries = [...branch, later];
	assert.equal(treeForkPoint(anchor, branch, entries), "step-7");
	assert.equal(treeForkPoint(anchor, branch, branch), undefined);
	assert.equal(treeForkPoint(anchor, entries, entries), undefined);
	for (const patch of [{ forkMessageId: undefined }, { forkMessageId: "7" }, { assistantEntryId: "wrong" },
		{ agySessionId: "other" }, { importedRaw: true }, { dbCheckpoint: undefined }]) {
		assert.equal(treeForkPoint({ ...anchor, ...patch }, branch, entries), undefined);
	}
});
