import * as path from "node:path";
import type { TextContent } from "@earendil-works/pi-ai";
import {
	generateDiffString,
	getLanguageFromPath,
	highlightCode,
	renderDiff,
	type AgentToolResult,
	type Theme,
	type ToolRendererResolver,
	type ToolRenderers,
	type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { singleLine } from "../background/format-helpers.ts";
import { shellPreview } from "./shell-preview.ts";
import { formatAgyModel } from "../ui/background-activity.ts";

export const AGY_MIRROR_TOOL_NAMES = [
	"agy_read",
	"agy_edit",
	"agy_write",
	"agy_bash",
	"agy_search",
	"agy_subagent",
	"agy_tool",
] as const;

export type AgyMirrorToolName = (typeof AGY_MIRROR_TOOL_NAMES)[number];

export interface AgyDiffPayload {
	path: string;
	oldText: string;
	newText: string;
}

export interface AgyQuestionAnswer {
	question: string;
	answers: string[];
	status?: "answered" | "skipped" | "cancelled" | "declined";
}

export interface AgyMirrorToolDetails {
	kind?: string;
	title?: string;
	path?: string;
	line?: number;
	limit?: number;
	command?: string;
	query?: string;
	agentRole?: string;
	diffs?: AgyDiffPayload[];
	questions?: AgyQuestionAnswer[];
	status?: string;
}

const COLLAPSED_PREVIEW_LINES = 10;
const BASH_STREAMING_TAIL_LINES = 8;
const MAX_PROGRESS_WIDGET_ENTRIES = 4;

export const QUESTION_PROGRESS_WIDGET_KEY = "antigravity-question-progress";

const SWARM_TOOL_DEFAULT_TITLES: Readonly<Record<string, string>> = {
	swarm: "Manage swarm",
	post_message: "Post to swarm board",
	read_board: "Read swarm board",
	swarm_wait: "Wait for swarm board",
};

const RAW_SWARM_TITLE_PATTERN =
	/^(?:run|running)\s+(?:swarm|post_message|read_board|swarm_wait)\??$/i;
const RAW_UPDATE_STEPS_TITLE_PATTERN = /^(?:run|running)\s+update_steps\??$/i;

function formatDisplayPath(rawPath: string | undefined, cwd: string): string {
	if (!rawPath) return "";
	try {
		if (!path.isAbsolute(rawPath)) return rawPath;
		const rel = path.relative(cwd, rawPath);
		if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
			return rel || ".";
		}
		return rawPath;
	} catch {
		return rawPath;
	}
}

function normalizeQaLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function formatQuestionAnswerValue(entry: AgyQuestionAnswer): string {
	if (entry.status === "cancelled") return "(cancelled)";
	if (entry.status === "declined") return "(declined)";
	if (entry.status === "skipped") return "(skipped)";
	const answers = entry.answers.map(normalizeQaLine).filter((item) => item.length > 0);
	if (answers.length === 0) return "(no answer)";
	return answers.join(", ");
}

export function formatQuestionAnswersText(questions: readonly AgyQuestionAnswer[]): string {
	const numbered = questions.length > 1;
	return questions
		.map((entry, idx) => {
			const qLabel = numbered ? `Q${idx + 1}:` : "Q:";
			const aLabel = numbered ? `A${idx + 1}:` : "A:";
			const question = normalizeQaLine(entry.question);
			return `${qLabel} ${question}\n${aLabel} ${formatQuestionAnswerValue(entry)}`;
		})
		.join("\n");
}

export function renderQuestionProgressLines(
	answered: readonly AgyQuestionAnswer[],
	totalQuestions: number,
	theme: Theme,
): string[] {
	if (answered.length === 0) return [];
	const total = Math.max(totalQuestions, answered.length);
	const lines: string[] = [
		` ${theme.fg("muted", theme.bold(`Answered (${answered.length}/${total})`))}`,
	];
	let startIndex = 0;
	if (answered.length > MAX_PROGRESS_WIDGET_ENTRIES) {
		const visibleCount = MAX_PROGRESS_WIDGET_ENTRIES - 1;
		startIndex = answered.length - visibleCount;
		lines.push(` ${theme.fg("dim", `... (${startIndex} earlier answered)`)}`);
	}
	for (let idx = startIndex; idx < answered.length; idx++) {
		const entry = answered[idx];
		const number = idx + 1;
		const question = normalizeQaLine(entry.question);
		const value = formatQuestionAnswerValue(entry);
		const isSkipped = entry.status === "skipped" || value === "(no answer)";
		const mark = isSkipped ? theme.fg("dim", "⊘") : theme.fg("success", "✓");
		const styledValue = isSkipped ? theme.fg("dim", value) : theme.fg("accent", value);
		lines.push(` ${mark} ${theme.fg("muted", `Q${number}:`)} ${theme.fg("toolOutput", question)}`);
		lines.push(`   ${theme.fg("muted", `A${number}:`)} ${styledValue}`);
	}
	return lines;
}

export function createQuestionProgressWidgetComponent(
	answered: readonly AgyQuestionAnswer[],
	totalQuestions: number,
	theme: Theme,
): Component {
	const renderedLines = renderQuestionProgressLines(answered, totalQuestions, theme);
	return {
		render(width: number): string[] {
			return renderedLines.map((line) => truncateToWidth(line, width));
		},
		invalidate(): void {},
	};
}

function extractResultText(result: AgentToolResult<AgyMirrorToolDetails>): string {
	return result.content
		.filter((c): c is TextContent => c.type === "text")
		.map((c) => c.text)
		.join("\n")
		.trimEnd();
}

/**
 * agy starts a command's result with `Created At:` / `Completed At:` lines; the card
 * shows the run time in its header already. Display only: the tool result itself
 * stays unchanged.
 */
export function withoutTimestampHeader(text: string): string {
	const lines = text.split("\n");
	let start = 0;
	while (start < lines.length && /^(?:Created|Completed) At:\s*\S/.test(lines[start].trim())) start++;
	if (start === 0) return text;
	const rest = lines.slice(start).join("\n").replace(/^\s*\n/, "");
	return rest.trim().length === 0 ? "" : rest;
}

function formatDurationSuffix(durationMs: number | undefined, theme: Theme): string {
	if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 100) {
		return "";
	}
	const secs = (durationMs / 1000).toFixed(durationMs >= 10_000 ? 0 : 1);
	return theme.fg("dim", ` (${secs}s)`);
}

function appendExpandHint(
	renderedLines: string[],
	totalLines: number,
	shownLines: number,
	theme: Theme,
	keyHintFn: (kb: "app.tools.expand", desc: string) => string,
): string {
	let output = renderedLines.join("\n");
	const remaining = totalLines - shownLines;
	if (remaining > 0) {
		output += `${theme.fg("muted", `\n... (${remaining} more lines, `)}${keyHintFn("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
	}
	return output;
}

export function getMirrorToolRenderers(toolName: AgyMirrorToolName): ToolRenderers {
	return {
		renderShell: "default",
		renderCall(rawArgs: unknown, theme: Theme, context) {
			const args = (
				rawArgs && typeof rawArgs === "object" ? rawArgs : {}
			) as Record<string, unknown>;
			const duration = formatDurationSuffix(context.durationMs, theme);
			const rawPath = typeof args?.path === "string" ? args.path : undefined;
			const displayPath = formatDisplayPath(rawPath, context.cwd);
			const title = typeof args?.title === "string" ? args.title : "";

			switch (toolName) {
				case "agy_read": {
					const label = displayPath || title || "file";
					const lineInfo =
						typeof args?.line === "number" ? theme.fg("muted", `:${args.line}`) : "";
					return new Text(
						`${theme.fg("toolTitle", theme.bold("read"))} ${theme.fg("accent", label)}${lineInfo}${duration}`,
						0,
						0,
					);
				}
				case "agy_edit": {
					const label = displayPath || title || "file";
					return new Text(
						`${theme.fg("toolTitle", theme.bold("edit"))} ${theme.fg("accent", label)}${duration}`,
						0,
						0,
					);
				}
				case "agy_write": {
					const label = displayPath || title || "file";
					return new Text(
						`${theme.fg("toolTitle", theme.bold("write"))} ${theme.fg("accent", label)}${duration}`,
						0,
						0,
					);
				}
				case "agy_bash": {
					const cmd =
						(typeof args?.command === "string" && args.command.trim()) ||
						title ||
						"command";
					return new Text(
						`${theme.fg("toolTitle", theme.bold("$"))} ${theme.fg("toolTitle", cmd)}${duration}`,
						0,
						0,
					);
				}
				case "agy_search": {
					const query =
						(typeof args?.query === "string" && args.query.trim()) || title || "workspace";
					return new Text(
						`${theme.fg("toolTitle", theme.bold("search"))} ${theme.fg("accent", query)}${duration}`,
						0,
						0,
					);
				}
				case "agy_subagent": {
					const role =
						(typeof args?.agentRole === "string" && args.agentRole.trim()) ||
						title ||
						"subagent";
					const count =
						typeof args?.agentCount === "number" && args.agentCount > 1 ? `${args.agentCount}× ` : "";
					const model =
						(typeof args?.model === "string" && `${args.model} (requested)`) ||
						(typeof args?.parentModel === "string" && formatAgyModel(args.parentModel)) ||
						(args?.agentType === "self" ? "same model as the main agent" : typeof args?.agentType === "string" ? args.agentType : "");
					return new Text(
						`${theme.fg("toolTitle", theme.bold("subagent"))} ${count}${theme.fg("accent", role)}${model ? theme.fg("muted", ` · ${model}`) : ""}${duration}`,
						0,
						0,
					);
				}
				default: {
					const internalTool = typeof args?.tool === "string" ? args.tool : undefined;
					if (internalTool === "schedule" || internalTool === "manage_task") {
						const label = internalTool === "schedule" ? "⏰ timer" : "task";
						const summary = title && !/^run (schedule|manage_task)$/i.test(title) ? " " + theme.fg("accent", title) : "";
						return new Text(theme.fg("toolTitle", theme.bold(label)) + summary + duration, 0, 0);
					}
					if (internalTool && /^mcp_fff_(grep|multi_grep|find_files)$/.test(internalTool) && typeof args.query === "string" && args.query.trim()) {
						const label = internalTool === "mcp_fff_find_files" ? "find" : "search";
						const query = truncateToWidth(singleLine(args.query), 160);
						return new Text(theme.fg("toolTitle", theme.bold(label)) + " " + theme.fg("accent", query) + duration, 0, 0);
					}
					if (internalTool && Object.hasOwn(SWARM_TOOL_DEFAULT_TITLES, internalTool)) {
						const cleanTitle = title.trim();
						const summary =
							cleanTitle && !RAW_SWARM_TITLE_PATTERN.test(cleanTitle)
								? cleanTitle
								: SWARM_TOOL_DEFAULT_TITLES[internalTool];
						return new Text(
							`${theme.fg("toolTitle", theme.bold("swarm"))} ${theme.fg("accent", summary)}${duration}`,
							0,
							0,
						);
					}
					if (internalTool === "update_steps") {
						const cleanTitle = title.trim();
						const summary =
							cleanTitle && !RAW_UPDATE_STEPS_TITLE_PATTERN.test(cleanTitle)
								? cleanTitle.replace(/^Update plan \((\d+\/\d+)(?: done)?\)(?:: )?/, (_full, count: string) =>
									cleanTitle.includes("): ") ? count + " · " : count + " done")
								: "Update plan";
						return new Text(
							`${theme.fg("toolTitle", theme.bold("plan"))} ${theme.fg("accent", summary)}${duration}`,
							0,
							0,
						);
					}
					if (internalTool === "ask_question") {
						return new Text(`${theme.fg("toolTitle", theme.bold("question"))}${duration}`, 0, 0);
					}
					if (internalTool) {
						return new Text(`${theme.fg("toolTitle", theme.bold(internalTool))}${duration}`, 0, 0);
					}
					const fallbackName = title || "tool";
					return new Text(
						`${theme.fg("toolTitle", theme.bold(fallbackName))}${duration}`,
						0,
						0,
					);
				}
			}
		},

		renderResult(
			result: AgentToolResult<AgyMirrorToolDetails>,
			options: ToolRenderResultOptions,
			theme: Theme,
			context,
		): Component {
			const details = (result.details ?? {}) as AgyMirrorToolDetails;
			const rawText = extractResultText(result);

			// 1. 编辑工具优先渲染红绿行内对比 Diff
			if (details.diffs && details.diffs.length > 0) {
				const renderedDiffBlocks: string[] = [];
				for (const diffItem of details.diffs) {
					const generated = generateDiffString(diffItem.oldText ?? "", diffItem.newText ?? "");
					if (generated.diff.trim().length > 0) {
						renderedDiffBlocks.push(renderDiff(generated.diff, { filePath: diffItem.path }));
					}
				}
				if (renderedDiffBlocks.length > 0) {
					const combined = renderedDiffBlocks.join("\n\n");
					const allLines = combined.split("\n");
					const limit = options.expanded ? allLines.length : Math.min(allLines.length, 24);
					const text = appendExpandHint(
						allLines.slice(0, limit),
						allLines.length,
						limit,
						theme,
						context.keyHint.bind(context),
					);
					return new Text(text, 0, 0);
				}
			}

			if (details.questions && details.questions.length > 0) {
				const numbered = details.questions.length > 1;
				const qaLines: string[] = [];
				for (let idx = 0; idx < details.questions.length; idx++) {
					const entry = details.questions[idx];
					const qLabel = numbered ? `Q${idx + 1}:` : "Q:";
					const aLabel = numbered ? `A${idx + 1}:` : "A:";
					const question = normalizeQaLine(entry.question);
					const value = formatQuestionAnswerValue(entry);
					const isNegative = entry.status === "cancelled" || entry.status === "declined";
					const isMuted = entry.status === "skipped" || (!isNegative && value === "(no answer)");
					const styledValue = isNegative
						? theme.fg("warning", value)
						: isMuted
							? theme.fg("dim", value)
							: theme.fg("accent", value);
					qaLines.push(`${theme.fg("muted", qLabel)} ${theme.fg("toolOutput", question)}`);
					qaLines.push(`${theme.fg("muted", aLabel)} ${styledValue}`);
				}
				const shownCount = options.expanded
					? qaLines.length
					: Math.min(qaLines.length, COLLAPSED_PREVIEW_LINES);
				return new Text(
					appendExpandHint(
						qaLines.slice(0, shownCount),
						qaLines.length,
						shownCount,
						theme,
						context.keyHint.bind(context),
					),
					0,
					0,
				);
			}

			if (!rawText) {
				if (options.isPartial) {
					return new Text(theme.fg("muted", "Running..."), 0, 0);
				}
				return new Text("", 0, 0);
			}

			// 2. 终端执行工具：流式阶段滚动展示尾部输出，报错时高亮
			if (toolName === "agy_bash") {
				const preview = shellPreview(rawText);
				const bodyText = withoutTimestampHeader(preview?.body ?? rawText);
				if (!bodyText) {
					if (options.isPartial) {
						return new Text(theme.fg("muted", "Running..."), 0, 0);
					}
					return new Text("", 0, 0);
				}
				const lines = bodyText.split("\n");
				if (!options.isPartial) {
					const match = /^Command exited with code (-?\d+)\.\r?$/.exec(lines[0]);
					if (match) {
						const code = match[1];
						lines[0] = theme.fg(code === "0" && !context.isError ? "success" : "error",
							code === "0" ? "✓ exit 0" : `✗ exit ${code}`);
						if (lines[1]?.trim() === "" && lines[2]?.trim() === "Command output:") lines.splice(1, 2);
					}
				}
				if (!options.expanded && options.isPartial && lines.length > BASH_STREAMING_TAIL_LINES) {
					const tail = lines.slice(-BASH_STREAMING_TAIL_LINES);
					const skipped = lines.length - tail.length;
					const body = tail
						.map((l) => theme.fg(context.isError ? "error" : "toolOutput", l))
						.join("\n");
					return new Text(
						`${theme.fg("muted", `... (${skipped} earlier lines)\n`)}${body}`,
						0,
						0,
					);
				}

				const shownCount = options.expanded
					? lines.length
					: Math.min(lines.length, COLLAPSED_PREVIEW_LINES);
				const color = (line: string) => theme.fg(context.isError ? "error" : "toolOutput", line);
				const head = Math.floor(shownCount / 2);
				const colored = lines.length > shownCount
					? [
						...lines.slice(0, head).map(color),
						theme.fg("muted", `… ${lines.length - shownCount} lines hidden · ${context.keyHint("app.tools.expand", "to expand")}`),
						...lines.slice(head - shownCount).map(color),
					]
					: lines.map(color);
				if (preview) colored.push(theme.fg("muted", `Output truncated by agy · /agy output ${preview.step}`));
				return new Text(colored.join("\n"), 0, 0);
			}

			// 3. 文件读取与写入：按文件后缀启用原生语法高亮
			if (toolName === "agy_read" || toolName === "agy_write") {
				let renderedLines: string[];
				if (context.isError) {
					renderedLines = rawText.split("\n").map((l) => theme.fg("error", l));
				} else {
					const ctxPath =
						context.args &&
						typeof context.args === "object" &&
						"path" in context.args &&
						typeof context.args.path === "string"
							? context.args.path
							: undefined;
					const targetPath = details.path || ctxPath;
					const lang = targetPath ? getLanguageFromPath(targetPath) : undefined;
					renderedLines = lang
						? highlightCode(rawText, lang)
						: rawText.split("\n").map((l) => theme.fg("toolOutput", l));
				}
				const shownCount = options.expanded
					? renderedLines.length
					: Math.min(renderedLines.length, COLLAPSED_PREVIEW_LINES);
				return new Text(
					appendExpandHint(
						renderedLines.slice(0, shownCount),
						renderedLines.length,
						shownCount,
						theme,
						context.keyHint.bind(context),
					),
					0,
					0,
				);
			}

			// 4. 通用工具 / 搜索 / 子代理输出
			const bodyText = withoutTimestampHeader(rawText);
			if (!bodyText) {
				if (options.isPartial) {
					return new Text(theme.fg("muted", "Running..."), 0, 0);
				}
				return new Text("", 0, 0);
			}
			const lines = bodyText.split("\n");
			const shownCount = options.expanded
				? lines.length
				: Math.min(lines.length, COLLAPSED_PREVIEW_LINES);
			const styled = lines
				.slice(0, shownCount)
				.map((l) => theme.fg(context.isError ? "error" : "toolOutput", l));
			return new Text(
				appendExpandHint(
					styled,
					lines.length,
					shownCount,
					theme,
					context.keyHint.bind(context),
				),
				0,
				0,
			);
		},
	};
}

/**
 * 全局工具渲染解析器：即使当前处于 `pi-tools` 模式或回放 `/resume` 历史记录，
 * 也能拦截所有 `agy_*` 镜像工具调用并提供与内置工具一致的主题渲染。
 */
export function createAgyToolRendererResolver(): ToolRendererResolver {
	const nameSet = new Set<string>(AGY_MIRROR_TOOL_NAMES);
	return (toolName, next) => {
		if (nameSet.has(toolName)) {
			return getMirrorToolRenderers(toolName as AgyMirrorToolName);
		}
		return next();
	};
}
