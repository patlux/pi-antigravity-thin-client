import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { resolveAgyAppDataDir, type BridgeConfig } from "../config.ts";
import { shellPreview } from "../tools/shell-preview.ts";

const MAX_BYTES = 1024 * 1024;

/** Never open a path from tool output. Only accept a known file below the live conversation. */
export function readConversationLog(config: BridgeConfig, id: string, log: { step: string; url: string } | { task: string }): string | undefined {
	if (!/^[a-zA-Z0-9_-]+$/.test(id)) return;
	const parts = ["brain", id, ".system_generated"];
	if ("step" in log) {
		if (!/^\d+$/.test(log.step)) return;
		parts.push("steps", log.step, "output.txt");
	} else {
		if (!/^task-\d+$/.test(log.task)) return;
		parts.push("tasks", log.task + ".log");
	}
	const root = path.resolve(resolveAgyAppDataDir(config));
	const target = path.join(root, ...parts);
	try {
		if ("step" in log && fileURLToPath(log.url) !== target) return;
		const expected = path.join(fs.realpathSync(root), ...parts);
		if (fs.realpathSync(target) !== expected || !fs.lstatSync(target).isFile()) return;
		const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		try {
			const stat = fs.fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(target) !== expected) return;
			const offset = Math.max(0, stat.size - MAX_BYTES);
			const buf = Buffer.alloc(stat.size - offset);
			const bytes = fs.readSync(fd, buf, 0, buf.length, offset);
			const plain = stripVTControlCharacters(buf.toString("utf8", 0, bytes))
				.replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");
			return (offset ? "[Showing the last 1 MiB]\n" : "") + plain;
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

export async function showLog(ctx: ExtensionContext, title: string, body: string | undefined): Promise<void> {
	if (body === undefined || !ctx.hasUI || ctx.mode !== "tui") {
		ctx.ui.notify("No local log available for this conversation in the interactive terminal.", "warning");
		return;
	}
	await ctx.ui.custom<void>((tui, theme, _keys, done) => {
		let top = 0;
		let width = 0;
		let rows: string[] = [];
		const height = () => Math.max(1, tui.terminal.rows - 5);
		return {
			invalidate() { width = 0; },
			render(columns) {
				if (width !== columns) {
					width = columns;
					rows = wrapTextWithAnsi(body || "(empty)", Math.max(2, width));
				}
				top = Math.max(0, Math.min(top, rows.length - height()));
				return [theme.fg("accent", title), ...rows.slice(top, top + height()),
					theme.fg("dim", `${top + 1}/${rows.length} · ↑↓ PgUp/PgDn Home/End · Esc to close`)]
					.map((line) => truncateToWidth(line, columns));
			},
			handleInput(data) {
				if (matchesKey(data, Key.escape) || data === "q") return done();
				if (matchesKey(data, Key.up)) top--;
				if (matchesKey(data, Key.down)) top++;
				if (matchesKey(data, Key.pageUp)) top -= height();
				if (matchesKey(data, Key.pageDown)) top += height();
				if (matchesKey(data, Key.home)) top = 0;
				if (matchesKey(data, Key.end)) top = rows.length;
				tui.requestRender();
			},
		};
	});
}

export async function showShellOutput(ctx: ExtensionContext, config: BridgeConfig, id: string | undefined, step?: string): Promise<void> {
	if (!id || !step || !/^\d+$/.test(step) || ctx.mode !== "tui") {
		ctx.ui.notify("Use /agy output <step> in an active Antigravity conversation.", "warning");
		return;
	}
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "agy_bash") continue;
		for (const block of entry.message.content) {
			if (block.type !== "text") continue;
			const preview = shellPreview(block.text);
			if (preview?.step !== step) continue;
			const body = readConversationLog(config, id, preview);
			if (body !== undefined) return showLog(ctx, `Antigravity · step ${step}`, body);
		}
	}
	ctx.ui.notify("No matching shell output available in this conversation.", "warning");
}
