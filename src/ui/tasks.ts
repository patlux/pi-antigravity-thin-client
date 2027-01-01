import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { BackgroundTask } from "../background/agy-activity.ts";
import { formatDuration, singleLine } from "../background/format-helpers.ts";
import type { TurnCoordinator } from "../session/turn-coordinator.ts";
import { taskLabel } from "./background-activity.ts";
import { readConversationLog, showLog } from "./log-viewer.ts";

function group(task: BackgroundTask): number {
	if (task.finished) return 2;
	return task.kind === "command" ? 0 : 1;
}

export function taskRow(task: BackgroundTask, now: number): string {
	const { finished, startedAtMs, timerSeconds } = task;
	const parts = [["Running", "Scheduled", "Finished"][group(task)], task.taskId];
	if (finished) parts.push(finished.exitCode === undefined ? finished.outcome : `exit ${finished.exitCode}`);
	if (startedAtMs !== undefined) {
		if (!finished && task.kind === "timer" && timerSeconds !== undefined) {
			const left = Math.ceil((startedAtMs - now) / 1000 + timerSeconds);
			parts.push(left > 0 ? "in " + formatDuration(left) : "due");
		} else if (!finished || finished.atMs !== undefined) {
			parts.push(formatDuration(((finished?.atMs ?? now) - startedAtMs) / 1000));
		}
	}
	const label = singleLine(stripVTControlCharacters(taskLabel(task))).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
	if (label) parts.push(truncateToWidth(label, 100));
	return parts.join(" · ");
}

export async function showTasks(
	ctx: ExtensionContext,
	coordinator: Pick<TurnCoordinator, "config" | "getTelemetrySnapshot">,
	id: string | undefined,
	tasks: readonly BackgroundTask[],
): Promise<void> {
	if (!id || !tasks.length || !ctx.hasUI || ctx.mode !== "tui") {
		ctx.ui.notify("No background tasks available in the active terminal conversation.", "info");
		return;
	}
	const session = ctx.sessionManager.getSessionId();
	const now = Date.now();
	const sorted = [...tasks].sort((a, b) => group(a) - group(b));
	const rows = sorted.map((task) => taskRow(task, now));
	const selection = await ctx.ui.select("Antigravity tasks · Enter to view command log · Esc to close", rows);
	if (!selection || ctx.sessionManager.getSessionId() !== session || coordinator.getTelemetrySnapshot().agySessionId !== id) return;
	const task = sorted[rows.indexOf(selection)];
	if (!task) return;
	if (task.kind !== "command") {
		ctx.ui.notify("Timers and cron schedules have no command log.", "info");
		return;
	}
	const body = readConversationLog(coordinator.config, id, { task: task.taskId });
	await showLog(ctx, "Antigravity · " + task.taskId, body);
}
