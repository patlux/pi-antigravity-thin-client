import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { AcpSessionUpdatePayload } from "../acp/protocol.ts";
import { formatDuration, singleLine } from "../background/format-helpers.ts";
import { formatAgyModel } from "./background-activity.ts";

const KEY = "antigravity-turn";
const SHOW_AFTER_MS = 15_000;
type ToolUpdate = Extract<AcpSessionUpdatePayload, { toolCallId: string }>;

function planRows(input: unknown): string[] {
	if (!Array.isArray(input)) return [];
	let done = 0;
	let total = 0;
	let current: string | undefined;
	for (const item of input) {
		const step: unknown = item;
		if (!step || typeof step !== "object") continue;
		total++;
		const status = "status" in step && typeof step.status === "string" ? step.status.toLowerCase() : "";
		if (status === "done" || status === "completed") done++;
		if (!current && (status === "running" || status === "in_progress")) {
			const title = "title" in step ? step.title : "content" in step ? step.content : "step" in step ? step.step : undefined;
			if (typeof title === "string") current = singleLine(stripVTControlCharacters(title.slice(0, 240))).trim();
		}
	}
	return total ? [`Plan · ${done}/${total} done${current ? " · ◉ " + current : ""}`] : [];
}

function toolLabel(update: ToolUpdate): string {
	switch (update.kind) {
		case "edit": return "edit";
		case "read": return "read";
		case "execute": return "shell";
		case "search": return "search";
		case "fetch": return "fetch";
	}
	switch (update.title?.toLowerCase()) {
		case "run manage_task": return "background task";
		case "run schedule": return "timer";
		case "running update_steps":
		case "run update_steps": return update._meta?.is_mcp_tool_call ? "tool" : "plan";
		case "run invoke_subagent": return "subagent";
		default: return "tool";
	}
}

export interface TurnCounts {
	started: number;
	lastAt: number;
	lastAction?: string;
	calls: number;
	completed: number;
	files: number;
}

/** One ACP prompt spans many Pi tool boundaries. Never retain prompts, commands, output or thought text. */
export class TurnProgress {
	private owner?: string;
	private timer?: NodeJS.Timeout;
	private hide?: () => void;
	private current?: TurnCounts;
	private ended?: { session: string; turn: TurnCounts; checkpoint?: boolean };
	private plan: string[] = [];
	private readonly tools = new Map<string, { label: string; finished: boolean; paths: Set<string> }>();
	private readonly files = new Set<string>();

	start(session: string, ctx: ExtensionContext | undefined, model: string): void {
		this.stop();
		this.ended = undefined;
		this.owner = session;
		const now = Date.now();
		this.current = { started: now, lastAt: now, calls: 0, completed: 0, files: 0 };
		if (!ctx?.hasUI || ctx.mode !== "tui") return;
		let repaint: (() => void) | undefined;
		this.timer = setInterval(() => {
			if (!this.current || Date.now() - now < SHOW_AFTER_MS) return;
			try {
				if (!this.hide) {
					this.hide = () => ctx.ui.setWidget(KEY, undefined);
					ctx.ui.setWidget(KEY, (tui, theme) => {
						repaint = () => tui.requestRender();
						return {
							invalidate() {},
							render: (width) => this.rows(model).map((line, i) =>
								truncateToWidth(theme.fg(i === 0 ? "accent" : "muted", line), width)),
						};
					});
				}
				repaint?.();
			} catch {
				this.stop();
			}
		}, 1000);
		this.timer.unref();
	}

	rows(model: string): string[] {
		const turn = this.current;
		if (!turn) return [];
		const now = Date.now();
		return [
			`Antigravity · ${formatAgyModel(model) ?? model} · ${formatDuration((now - turn.started) / 1000)}`,
			...this.plan,
			`${turn.calls} tools${turn.files ? " · " + turn.files + " files with diffs" : ""} · Last activity: ${turn.lastAction ?? "prompt"} · ${formatDuration((now - turn.lastAt) / 1000)} ago`,
		];
	}

	snapshot(session: string): TurnCounts | undefined {
		return this.owner === session && this.current ? { ...this.current } : undefined;
	}

	update(session: string, update: AcpSessionUpdatePayload): void {
		const turn = this.current;
		if (!turn || this.owner !== session) return;
		if (update.sessionUpdate === "tool_call_update" && !this.tools.has(update.toolCallId)) return;
		if (update.sessionUpdate === "usage_update") return;
		turn.lastAt = Date.now();
		switch (update.sessionUpdate) {
			case "plan":
				this.plan = planRows(update.entries);
				turn.lastAction = "plan";
				return;
			case "agent_message_chunk": turn.lastAction = "response"; return;
			case "agent_thought_chunk": turn.lastAction = "thinking"; return;
			case "tool_call":
			case "tool_call_update": break;
			default: return;
		}
		let call = this.tools.get(update.toolCallId);
		if (!call) {
			if (update.sessionUpdate !== "tool_call") return;
			call = { label: toolLabel(update), finished: false, paths: new Set() };
			this.tools.set(update.toolCallId, call);
			turn.calls++;
		}
		if (call.finished) return;
		turn.lastAction = call.label;
		const input = update.rawInput ?? update.args;
		if (call.label === "plan" && update.status !== "failed" && input && typeof input === "object" && "steps" in input) {
			this.plan = planRows(input.steps);
		}
		for (const block of update.content ?? []) {
			if (block.type === "diff" && block.path) call.paths.add(block.path);
		}
		if (update.status === "completed") {
			turn.completed++;
			for (const file of call.paths) this.files.add(file);
			turn.files = this.files.size;
		}
		call.finished = update.status === "completed" || update.status === "failed";
		if (call.finished) call.paths.clear();
	}

	/** Keep only content-free counts until Pi settles, not at every intermediate tool boundary. */
	finish(session: string): void {
		const turn = this.snapshot(session);
		if (turn) this.ended = { session, turn };
		this.stop(session);
	}

	noteInterruption(session: string, checkpoint: boolean): void {
		if (this.ended?.session === session) this.ended.checkpoint = checkpoint;
	}

	takeInterruption(session: string, aborted: boolean): { turn: TurnCounts; checkpoint: boolean } | undefined {
		const ended = this.ended;
		if (!ended || ended.session !== session) return;
		this.ended = undefined;
		if (!aborted && ended.checkpoint === undefined) return;
		return { turn: ended.turn, checkpoint: ended.checkpoint === true };
	}

	stop(session?: string): void {
		if (session !== undefined && session !== this.owner) return;
		clearInterval(this.timer);
		this.timer = undefined;
		try { this.hide?.(); } catch { /* The previous terminal can be gone already. */ }
		this.hide = undefined;
		this.owner = undefined;
		this.current = undefined;
		this.plan = [];
		this.tools.clear();
		this.files.clear();
	}
}
