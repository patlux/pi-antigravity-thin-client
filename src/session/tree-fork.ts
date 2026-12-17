import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { BridgeConfig } from "../config.ts";
import { AGY_SESSION_ANCHOR_CUSTOM_TYPE, type AgySessionAnchor, captureSqliteCheckpoint } from "./checkpoint-sync.ts";
import { countUserInputStepsSince } from "./agy-resume.ts";

function anchorOf(entry: SessionEntry): AgySessionAnchor | undefined {
	if (entry.type !== "custom" || entry.customType !== AGY_SESSION_ANCHOR_CUSTOM_TYPE) return;
	const anchor = entry.data as AgySessionAnchor | undefined;
	return anchor?.version === 1 ? anchor : undefined;
}

export function assistantId(branch: readonly SessionEntry[]): string | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "message") continue;
		if (entry.message.role === "assistant") return entry.id;
		if (entry.message.role === "toolResult") return;
	}
}

// Selecting the assistant itself excludes the custom entry appended *after* it.
// Only restore metadata tied to that exact Pi node; the transcript digest is still checked separately.
export function withAssistantAnchor(branch: readonly SessionEntry[], entries: readonly SessionEntry[]): readonly SessionEntry[] {
	const id = assistantId(branch);
	if (!id || branch.some(e => anchorOf(e)?.assistantEntryId === id)) return branch;
	const matches = entries.filter(e => anchorOf(e)?.assistantEntryId === id);
	return matches.length === 1 ? [...branch, matches[0]] : branch;
}

// A divergent external client or `pi --fork` is NOT a request to fork. Require a later
// saved turn in this very Pi tree, outside the selected branch, for the same backend.
export function treeForkPoint(anchor: AgySessionAnchor, branch: readonly SessionEntry[], entries: readonly SessionEntry[]): string | undefined {
	const { forkMessageId, assistantEntryId, dbCheckpoint } = anchor;
	if (!forkMessageId || !/^step-\d+$/.test(forkMessageId) || !dbCheckpoint || anchor.importedRaw ||
		!assistantEntryId || assistantId(branch) !== assistantEntryId) return;
	const current = new Set(branch.map(e => e.id));
	const later = entries.some(entry => {
		const other = anchorOf(entry);
		return other?.agySessionId === anchor.agySessionId && !current.has(entry.id) &&
			(other.dbCheckpoint?.steps ?? 0) > dbCheckpoint.steps;
	});
	return later ? forkMessageId : undefined;
}

// Servers can silently ignore optional _meta and copy the entire conversation.
// Verify the cut before sending any user text. Never modify either database.
export async function verifyFork(config: BridgeConfig, anchor: AgySessionAnchor, child: string): Promise<boolean> {
	const saved = anchor.dbCheckpoint;
	if (!saved || !child || child === anchor.agySessionId || !/^[\w-]+$/.test(child)) return false;
	const copy = await captureSqliteCheckpoint(config, child);
	if (!copy || copy.steps < saved.steps) return false;
	const [source, later, inherited, extra] = await Promise.all([
		countUserInputStepsSince(config, anchor.agySessionId, 0),
		countUserInputStepsSince(config, anchor.agySessionId, saved.steps),
		countUserInputStepsSince(config, child, 0),
		countUserInputStepsSince(config, child, saved.steps),
	]);
	return source !== undefined && later !== undefined && later > 0 && inherited !== undefined &&
		inherited > 0 && inherited === source - later && extra === 0;
}
