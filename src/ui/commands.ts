import { spawnSync } from "node:child_process";
import type {
	AssistantMessage,
	ImageContent,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
	UserMessage,
} from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
	buildAgySpawnSpec,
	configuredAgyBinaryPath,
	describeMissingAgyBinary,
	probeAgyVersion,
	resolveAgyBinary,
} from "../acp/binary-resolver.ts";
import { type AcpProcessManager, AcpRpcError } from "../acp/process-manager.ts";
import type { BackgroundActivityController } from "../background/background-controller.ts";
import { formatDuration } from "../background/format-helpers.ts";
import { formatAgyModel } from "./background-activity.ts";
import type { NetworkRecovery } from "../background/network-recovery.ts";
import type {
	AcpSessionListResult,
	AcpSessionLoadResult,
	AcpSessionSummary,
	AcpToolCallContentItem,
} from "../acp/protocol.ts";
import {
	ANTIGRAVITY_API_ID,
	ANTIGRAVITY_PROVIDER_ID,
} from "../catalog/model-discovery.ts";
import {
	type AgyExecutionMode,
	type BridgeConfig,
	describeBridgeConfigFileProblem,
	findBridgeConfigFileProblems,
	resolveEffectiveFlags,
	saveGlobalBridgeConfigPatch,
	type ToolMode,
} from "../config.ts";
import { isPiMcpRelatedTool } from "../mcp/pi-mcp-forwarder.ts";
import {
	AGY_SESSION_ANCHOR_CUSTOM_TYPE,
	type AgySessionAnchor,
	captureSqliteCheckpoint,
} from "../session/checkpoint-sync.ts";
import { resolvePiSessionEnv } from "../session/pi-session-env.ts";
import { computeTranscriptDigest } from "../session/reconcile.ts";
import type { TurnCoordinator } from "../session/turn-coordinator.ts";
import { createZeroUsage } from "../stream/event-mapper.ts";
import { classifyAgyToolCall } from "../tools/agy-mirror-tools.ts";
import { AGY_MIRROR_TOOL_NAMES } from "../tools/agy-renderers.ts";
import { showTasks } from "./tasks.ts";
import { showShellOutput } from "./log-viewer.ts";
import { updateAntigravityStatusBar } from "./status-bar.ts";
import {
	ANTIGRAVITY_COMMAND_DESCRIPTION,
	buildAntigravityCommandCompletions,
	THIN_CLIENT_FIXED_MODE,
	ToolActivationController,
} from "./tool-activation.ts";

export { THIN_CLIENT_FIXED_MODE, ToolActivationController };

export interface CommandDependencies {
	recovery?: Pick<NetworkRecovery, "command" | "cancel" | "status">;
	background?: Pick<BackgroundActivityController, "currentActivity" | "taskHistory">;
	pi: ExtensionAPI;
	processManager: AcpProcessManager;
	coordinator: TurnCoordinator;
	onRefreshProviderModels: (ctx: ExtensionContext) => Promise<number>;
	onLogout?: () => void;
}

const VALID_EXECUTION_MODES: readonly AgyExecutionMode[] = [
	"default",
	"accept-edits",
	"plan",
	"auto",
];

const MIN_RECOMMENDED_AGY_VERSION: readonly [number, number, number] = [1, 5, 1];

function parseExecutionMode(raw: string | undefined): AgyExecutionMode | undefined {
	if (!raw) return undefined;
	const normalized = raw.trim().toLowerCase();
	return VALID_EXECUTION_MODES.find((mode) => mode === normalized);
}

function isAgyVersionOlderThan(
	version: string | undefined,
	minimum: readonly [number, number, number] = MIN_RECOMMENDED_AGY_VERSION,
): boolean {
	if (!version) return false;
	const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
	if (!match) return false;
	const parsed: readonly [number, number, number] = [
		Number(match[1]),
		Number(match[2]),
		Number(match[3]),
	];
	for (let i = 0; i < 3; i++) {
		if (parsed[i] !== minimum[i]) {
			return parsed[i] < minimum[i];
		}
	}
	return false;
}

export async function executeAntigravityCommand(
	rawArgs: string,
	ctx: ExtensionCommandContext,
	deps: CommandDependencies,
): Promise<void> {
	const { processManager, coordinator, onRefreshProviderModels, onLogout } = deps;
	coordinator.setActiveContext(ctx);
	const tokens = rawArgs
		.trim()
		.split(/\s+/)
		.filter((s) => s.length > 0);
	const sub = (tokens[0] ?? "status").toLowerCase();

	if (["agent-mode", "login", "logout", "sessions", "import"].includes(sub)) deps.recovery?.cancel();
	switch (sub) {
		case "tasks": {
			const id = coordinator.getTelemetrySnapshot().agySessionId;
			const tasks = id && ctx.hasUI && ctx.mode === "tui" ? deps.background?.taskHistory(ctx, id) : undefined;
			return showTasks(ctx, coordinator, id, tasks ?? []);
		}
		case "output": {
			const id = coordinator.getTelemetrySnapshot().agySessionId;
			return showShellOutput(ctx, coordinator.config, id, tokens.length === 2 ? tokens[1] : undefined);
		}
		case "recover": {
			deps.recovery?.command(ctx, rawArgs.trim().slice(sub.length).trim());
			return;
		}
		case "diagnostics": {
			const { events } = coordinator.getRunStatus();
			const lines = [checkpointStatus(ctx, coordinator.getTelemetrySnapshot().agySessionId),
				...(events.length ? events : ["No local ACP events recorded yet."])];
			if (ctx.hasUI) await ctx.ui.select("Local Antigravity diagnostics · newest first", lines);
			else ctx.ui.notify(lines.join("\n"), "info");
			return;
		}
		case "status": {
			await handleStatusSubcommand(ctx, deps);
			return;
		}
		case "mode":
		case "bridge": {
			// Thin client: there is no way to run anything but Antigravity's own tools.
			ctx.ui.notify(THIN_CLIENT_FIXED_MODE, "warning");
			return;
		}
		case "agent-mode": {
			await handleAgentModeSubcommand(tokens.slice(1), ctx, coordinator);
			return;
		}
		case "refresh": {
			ctx.ui.notify("Loading the Antigravity model catalog …", "info");
			try {
				const count = await onRefreshProviderModels(ctx);
				ctx.ui.notify(`Antigravity model catalog reloaded (${count} models).`, "info");
			} catch (error) {
				ctx.ui.notify(
					`Model reload failed: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			}
			return;
		}
		case "login": {
			await handleLoginSubcommand(ctx, coordinator, onRefreshProviderModels);
			return;
		}
		case "logout": {
			await handleLogoutSubcommand(ctx, processManager, coordinator, onLogout);
			return;
		}
		case "sessions":
		case "import": {
			await handleSessionsImportSubcommand(ctx, processManager, coordinator);
			return;
		}
		default: {
			ctx.ui.notify(
				`Unknown subcommand "${sub}". Available: status, diagnostics, tasks, agent-mode, refresh, recover, output, sessions, login, logout`,
				"warning",
			);
		}
	}
}

/** Register the `/agy` slash command entrypoint. */
export function registerAntigravityCommands(deps: CommandDependencies): void {
	deps.pi.registerCommand("agy", {
		description: ANTIGRAVITY_COMMAND_DESCRIPTION,
		getArgumentCompletions: (prefix) => buildAntigravityCommandCompletions(prefix),
		handler: (rawArgs: string, ctx: ExtensionCommandContext) =>
			executeAntigravityCommand(rawArgs, ctx, deps),
	});
}

function checkpointStatus(ctx: ExtensionContext, id: string | undefined): string {
	const entries = ctx.sessionManager?.getBranch?.() ?? [];
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== AGY_SESSION_ANCHOR_CUSTOM_TYPE) continue;
		const data: unknown = entry.data;
		if (!data || typeof data !== "object" || !("agySessionId" in data) || (id && data.agySessionId !== id)) continue;
		if (!("dbCheckpoint" in data) || !data.dbCheckpoint) return "Checkpoint: anchor only, not verified";
		const at = new Date(entry.timestamp);
		return "Checkpoint: recorded" + (Number.isFinite(at.getTime()) ? " · " + at.toLocaleString() : "");
	}
	return "Checkpoint: none on this branch";
}

async function handleStatusSubcommand(
	ctx: ExtensionCommandContext,
	{ coordinator, background, recovery }: CommandDependencies,
): Promise<void> {
	const cfg = coordinator.config;
	const telemetry = coordinator.getTelemetrySnapshot();
	const { connected, turn, model, lastError } = coordinator.getRunStatus();
	const activity = background?.currentActivity(ctx, telemetry.agySessionId);
	const backgroundSummary = activity ? [
		`${activity.tasks.filter((t) => !t.finished).length} tasks`,
		`${activity.subagents?.filter((s) => s.state === "working").length ?? 0} subagents`,
		`${activity.swarmMembers?.filter((s) => s.state === "working").length ?? 0} workers`,
	].join(" · ") : "not monitored";
	const now = Date.now();
	const binOptions = { configuredBin: cfg.agyBin, geminiDir: cfg.geminiDir };
	const bin = resolveAgyBinary(binOptions);
	const ver = bin ? probeAgyVersion(bin) : undefined;
	const configuredBin = configuredAgyBinaryPath(binOptions);
	const missingBin = configuredBin ? `not found at the configured path ${configuredBin}` : "not found";

	const lines = [
		`Antigravity CLI: ${bin ? `${bin.binPath}${ver ? ` (v${ver})` : ""}` : missingBin}`,
		...(isAgyVersionOlderThan(ver)
			? ["Note: agy 1.5.1 or newer is recommended for full model access."]
			: []),
		`Subscription: ${telemetry.tier ? `${telemetry.tier.name}` : "known after the first connection"}`,
		"Thin client: Antigravity's own tools; Pi MCP, skills and AGENTS.md are never passed on",
		`agy execution mode: ${cfg.agyExecutionMode ?? "from agy settings"}`,
		`Active session: ${telemetry.agySessionId ?? "none attached"}`,
		`Connection: ${connected ? "connected" : "not connected"}`,
		`Model: ${formatAgyModel(turn ? model : ctx.model?.id) ?? "unknown"}`,
		...(turn ? [
			`Current turn: ${formatDuration((now - turn.started) / 1000)} · ${turn.calls} tools · ${turn.completed} completed`,
			`Last activity: ${formatDuration((now - turn.lastAt) / 1000)} ago`,
		] : ["Current turn: none"]),
		`Background: ${backgroundSummary}`,
		checkpointStatus(ctx, telemetry.agySessionId),
		`Recovery: ${recovery?.status ?? "not queued"}`,
		`Last error: ${lastError ?? "none recorded"}`,
		...findBridgeConfigFileProblems({ cwd: ctx.cwd, isProjectTrusted: ctx.isProjectTrusted() }).map(
			(problem) => `Note: ${describeBridgeConfigFileProblem(problem)}`,
		),
	];

	if (typeof telemetry.usedTokens === "number") {
		const winText = telemetry.windowSize ? ` / ${telemetry.windowSize.toLocaleString()}` : "";
		lines.push(`Context used in agy: ${telemetry.usedTokens.toLocaleString()}${winText} tokens${telemetry.windowSize ? ` · ${Math.round(100 * telemetry.usedTokens / telemetry.windowSize)}%` : ""}`);
	}

	if (ctx.hasUI) {
		await ctx.ui.select("Antigravity status (Esc closes)", lines);
	} else {
		ctx.ui.notify(lines.join("\n"), "info");
	}
}

async function handleAgentModeSubcommand(
	args: string[],
	ctx: ExtensionCommandContext,
	coordinator: TurnCoordinator,
): Promise<void> {
	let chosen = parseExecutionMode(args[0]);

	if (!chosen) {
		if (!ctx.hasUI) {
			ctx.ui.notify("Usage: /agy agent-mode <default | accept-edits | plan | auto>", "warning");
			return;
		}
		const picked = await ctx.ui.select(
			`agy execution mode (current: ${coordinator.config.agyExecutionMode ?? "from agy settings"})`,
			[
				"default — ask before edits and commands, as the permission settings say",
				"accept-edits — approve file edits in the workspace automatically",
				"plan — write a plan first, then act",
				"auto — let Antigravity auto-approve safe actions when supported",
			],
		);
		if (!picked) return;
		chosen = parseExecutionMode(picked.split(" ")[0]);
		if (!chosen) return;
	}

	const nextConfig: BridgeConfig = {
		...coordinator.config,
		agyExecutionMode: chosen,
	};
	coordinator.setConfig(nextConfig);
	let saveError: string | undefined;
	try {
		saveGlobalBridgeConfigPatch({ agyExecutionMode: chosen });
	} catch (error) {
		saveError = error instanceof Error ? error.message : String(error);
	}
	await coordinator.applyExecutionModeLive(chosen);
	updateAntigravityStatusBar(ctx, nextConfig, coordinator.getTelemetrySnapshot());

	if (saveError) {
		ctx.ui.notify(
			`agy execution mode set to ${chosen} for this Pi session, but not saved: ${saveError}`,
			"warning",
		);
		return;
	}
	ctx.ui.notify(`agy execution mode set to ${chosen}.`, "info");
}

async function handleLoginSubcommand(
	ctx: ExtensionCommandContext,
	coordinator: TurnCoordinator,
	onRefreshProviderModels: (ctx: ExtensionContext) => Promise<number>,
): Promise<void> {
	const binOptions = {
		configuredBin: coordinator.config.agyBin,
		geminiDir: coordinator.config.geminiDir,
	};
	const bin = resolveAgyBinary(binOptions);
	if (!bin) {
		ctx.ui.notify(describeMissingAgyBinary(binOptions), "error");
		return;
	}

	if (ctx.mode === "tui") {
		const confirmed = await ctx.ui.confirm(
			"Antigravity sign-in",
			"The official agy CLI keeps the credentials locally; this extension never reads or stores tokens.\nStart `agy acp --login` in this terminal now?",
		);
		if (!confirmed) return;

		const loginSpec = buildAgySpawnSpec(bin, [
			"acp",
			"--login",
			"--gemini-dir",
			coordinator.config.geminiDir,
		]);

		const exitStatus = await ctx.ui.custom<number | null>((tui, _theme, _kb, done) => {
			tui.stop();
			process.stdout.write("\x1b[2J\x1b[H");
			let status: number | null = null;
			try {
				const res = spawnSync(loginSpec.command, loginSpec.args, {
					stdio: "inherit",
					windowsVerbatimArguments: loginSpec.windowsVerbatimArguments,
				});
				status = res.status;
			} finally {
				tui.start();
				tui.requestRender(true);
				done(status);
			}
			return { render: () => [], invalidate: () => {} };
		});

		if (exitStatus === 0) {
			try {
				const count = await onRefreshProviderModels(ctx);
				ctx.ui.notify(`Signed in; ${count} models loaded.`, "info");
			} catch (error) {
				ctx.ui.notify(
					`Signed in, but model reload failed: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			}
		} else {
			ctx.ui.notify("The sign-in did not complete. You can also run `agy acp --login` in a separate terminal and then `/agy refresh`.", "warning");
		}
		return;
	}

	ctx.ui.notify("Run `agy acp --login` in a terminal to sign in, then `/agy refresh` to load the models.", "info");
}

async function handleLogoutSubcommand(
	ctx: ExtensionCommandContext,
	processManager: AcpProcessManager,
	coordinator: TurnCoordinator,
	onLogout?: () => void,
): Promise<void> {
	try {
		const conn = await processManager.acquire(coordinator.config, {
			piSessionEnv: resolvePiSessionEnv({ ctx, provider: ANTIGRAVITY_PROVIDER_ID }),
		});
		try {
			await conn.request("logout", {}, { timeoutMs: 10_000 });
		} catch (error) {
			if (error instanceof AcpRpcError && error.code === -32601) {
				await conn.request("auth/logout", {}, { timeoutMs: 10_000 });
			} else {
				throw error;
			}
		}
		onLogout?.();
		await coordinator.dispose();
		ctx.ui.notify("Signed out of Antigravity.", "info");
	} catch (error) {
		ctx.ui.notify(
			`Sign-out failed: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
	}
}

function extractReplayedToolOutput(
	content: readonly AcpToolCallContentItem[] | undefined,
	rawOutput: unknown,
): Array<TextContent | ImageContent> {
	if (content && content.length > 0) {
		const blocks: Array<TextContent | ImageContent> = [];
		for (const item of content) {
			if (item.type === "content") {
				if (item.content.type === "text") {
					blocks.push({ type: "text", text: item.content.text });
				} else if (item.content.type === "image") {
					blocks.push({
						type: "image",
						data: item.content.data,
						mimeType: item.content.mimeType,
					});
				}
			} else if (item.type === "diff") {
				blocks.push({ type: "text", text: `Updated ${item.path}` });
			}
		}
		if (blocks.length > 0) {
			return blocks;
		}
	}
	if (typeof rawOutput === "string" && rawOutput.trim().length > 0) {
		return [{ type: "text", text: rawOutput }];
	}
	return [];
}

async function handleSessionsImportSubcommand(
	ctx: ExtensionCommandContext,
	processManager: AcpProcessManager,
	coordinator: TurnCoordinator,
): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify("Browsing and importing sessions needs the interactive UI.", "warning");
		return;
	}

	let conn: Awaited<ReturnType<AcpProcessManager["acquire"]>>;
	let listRes: AcpSessionListResult;
	try {
		conn = await processManager.acquire(coordinator.config, {
			piSessionEnv: resolvePiSessionEnv({ ctx, provider: ANTIGRAVITY_PROVIDER_ID }),
		});
		listRes = await conn.request<AcpSessionListResult>(
			"session/list",
			{ cwd: ctx.cwd },
			{ timeoutMs: 15_000 },
		);
	} catch (error) {
		ctx.ui.notify(
			`Failed to list Antigravity sessions: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
		return;
	}

	const sessions: AcpSessionSummary[] = listRes.sessions ?? [];
	if (sessions.length === 0) {
		ctx.ui.notify("No local Antigravity sessions to import.", "info");
		return;
	}

	const topSessions = sessions.slice(0, 30);
	const labels = topSessions.map((s) => {
		const title = s.title?.trim() || "(untitled session)";
		const time = s.updatedAt ? ` · ${s.updatedAt}` : "";
		return `${title}${time} [${s.sessionId.slice(0, 8)}]`;
	});

	const pickedLabel = await ctx.ui.select("agy session to import into a new Pi session", labels);
	if (!pickedLabel) return;

	const idx = labels.indexOf(pickedLabel);
	const target = topSessions[idx >= 0 ? idx : 0];

	// If the current Pi session already holds an active ledger for this agy session,
	// tear it down first so session/load's auxiliary listener and closeSessionSafe do
	// not hijack or close an active ledger behind its back.
	if (coordinator.getTelemetrySnapshot().agySessionId === target.sessionId) {
		try {
			await coordinator.invalidatePiSession();
		} catch (error) {
			ctx.ui.notify(
				`Failed to close active session before import: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
			return;
		}
	}

	// 通过 session/load 收集回放事件流并组装为标准 Pi 消息序列（保留文本、思考与历史工具记录）
	const replayedMessages: Array<UserMessage | AssistantMessage | ToolResultMessage> = [];
	let currentUserParts: Array<TextContent | ImageContent> = [];
	let currentAssistantBlocks: Array<ThinkingContent | TextContent | ToolCall> = [];
	const replayedToolResults = new Map<
		string,
		{ toolName: string; content: Array<TextContent | ImageContent>; isError: boolean }
	>();
	let pendingToolCallIds: string[] = [];

	const flushUser = () => {
		if (currentUserParts.length === 0) return;
		replayedMessages.push({
			role: "user",
			content: currentUserParts,
			timestamp: Date.now(),
		});
		currentUserParts = [];
	};

	const flushAssistant = (stopReason: "stop" | "toolUse" = "stop") => {
		if (currentAssistantBlocks.length === 0) return;
		replayedMessages.push({
			role: "assistant",
			content: currentAssistantBlocks,
			api: ANTIGRAVITY_API_ID,
			provider: ANTIGRAVITY_PROVIDER_ID,
			model:
				ctx.model?.provider === ANTIGRAVITY_PROVIDER_ID ? ctx.model.id : "gemini-4-neon",
			responseId: target.sessionId,
			usage: createZeroUsage(),
			stopReason,
			timestamp: Date.now(),
		});
		currentAssistantBlocks = [];

		for (const callId of pendingToolCallIds) {
			const tr = replayedToolResults.get(callId);
			replayedMessages.push({
				role: "toolResult",
				toolCallId: callId,
				toolName: tr?.toolName ?? "agy_tool",
				content:
					tr && tr.content.length > 0
						? tr.content
						: [{ type: "text", text: "(completed)" }],
				isError: tr?.isError ?? false,
				timestamp: Date.now(),
			});
		}
		pendingToolCallIds = [];
	};

	const unsubscribe = coordinator.registerAuxiliaryUpdateListener(target.sessionId, (update) => {
		if (update.sessionUpdate === "user_message_chunk") {
			flushAssistant(pendingToolCallIds.length > 0 ? "toolUse" : "stop");
			if (update.content.type === "text") {
				const prev = currentUserParts[currentUserParts.length - 1];
				if (prev?.type === "text") {
					prev.text += update.content.text;
				} else {
					currentUserParts.push({ type: "text", text: update.content.text });
				}
			} else if (update.content.type === "image") {
				currentUserParts.push({
					type: "image",
					data: update.content.data,
					mimeType: update.content.mimeType,
				});
			}
			return;
		}

		if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text") {
			flushUser();
			if (pendingToolCallIds.length > 0) {
				flushAssistant("toolUse");
			}
			const prev = currentAssistantBlocks[currentAssistantBlocks.length - 1];
			if (prev?.type === "thinking") {
				prev.thinking += update.content.text;
			} else {
				currentAssistantBlocks.push({ type: "thinking", thinking: update.content.text });
			}
			return;
		}

		if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
			flushUser();
			if (pendingToolCallIds.length > 0) {
				flushAssistant("toolUse");
			}
			const prev = currentAssistantBlocks[currentAssistantBlocks.length - 1];
			if (prev?.type === "text") {
				prev.text += update.content.text;
			} else {
				currentAssistantBlocks.push({ type: "text", text: update.content.text });
			}
			return;
		}

		if (update.sessionUpdate === "tool_call") {
			flushUser();
			const classified = classifyAgyToolCall(update);
			currentAssistantBlocks.push({
				type: "toolCall",
				id: update.toolCallId,
				name: classified.mirrorToolName,
				arguments: classified.arguments,
			});
			pendingToolCallIds.push(update.toolCallId);
			replayedToolResults.set(update.toolCallId, {
				toolName: classified.mirrorToolName,
				content: extractReplayedToolOutput(update.content, update.rawOutput),
				isError: update.status === "failed",
			});
			return;
		}

		if (update.sessionUpdate === "tool_call_update") {
			const entry = replayedToolResults.get(update.toolCallId);
			if (!entry) return;
			if (update.status === "failed") {
				entry.isError = true;
			}
			const nextContent = extractReplayedToolOutput(update.content, update.rawOutput);
			if (nextContent.length > 0) {
				entry.content = nextContent;
			}
		}
	});

	try {
		await conn.request<AcpSessionLoadResult>(
			"session/load",
			{
				sessionId: target.sessionId,
				cwd: target.cwd || ctx.cwd,
				mcpServers: [],
			},
			{ timeoutMs: 25_000 },
		);
		flushUser();
		flushAssistant(pendingToolCallIds.length > 0 ? "toolUse" : "stop");
	} catch (error) {
		ctx.ui.notify(
			`Failed to load Antigravity session: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
		return;
	} finally {
		unsubscribe();
		await conn.closeSessionSafe(target.sessionId).catch(() => {});
	}

	let droppedTrailingUsers = 0;
	while (
		replayedMessages.length > 0 &&
		replayedMessages[replayedMessages.length - 1].role === "user"
	) {
		replayedMessages.pop();
		droppedTrailingUsers++;
	}

	const sessionLabel = target.title?.trim() || target.sessionId.slice(0, 8);
	if (replayedMessages.length === 0) {
		ctx.ui.notify(
			droppedTrailingUsers > 0
				? `Cannot import session "${sessionLabel}": it contains only ${droppedTrailingUsers} unanswered user ${droppedTrailingUsers === 1 ? "message" : "messages"} and no completed turns.`
				: `Cannot import session "${sessionLabel}": it has no messages to import.`,
			"warning",
		);
		return;
	}

	const dbCheckpoint = await captureSqliteCheckpoint(coordinator.config, target.sessionId);
	const importedAnchor: AgySessionAnchor = {
		version: 1,
		agySessionId: target.sessionId,
		toolMode: coordinator.config.toolMode,
		transcriptDigest: computeTranscriptDigest(replayedMessages),
		messageCount: replayedMessages.length,
		mountDigest: "",
		toolsDigest: "",
		importedRaw: true,
		...(dbCheckpoint ? { dbCheckpoint } : {}),
	};

	try {
		await ctx.newSession({
			setup: async (sessionManager) => {
				for (const msg of replayedMessages) {
					sessionManager.appendMessage(msg);
				}
				if (target.title?.trim()) {
					sessionManager.appendSessionInfo(target.title.trim());
				}
				// 直接在 setup 阶段通过新会话自身的 sessionManager 写入恢复锚点，避免旧扩展闭包因 session 替换失效
				sessionManager.appendCustomEntry(AGY_SESSION_ANCHOR_CUSTOM_TYPE, importedAnchor);
			},
			withSession: async (replacedCtx) => {
				const modelHint =
					replacedCtx.model?.provider !== ANTIGRAVITY_PROVIDER_ID
						? " The current model is not an Antigravity model; select an `antigravity/…` model with `/model` to continue this conversation."
						: "";
				const skippedNote =
					droppedTrailingUsers > 0
						? `; skipped ${droppedTrailingUsers} unanswered trailing user ${droppedTrailingUsers === 1 ? "message" : "messages"}`
						: "";
				replacedCtx.ui.notify(
					`Imported session "${target.title || target.sessionId.slice(0, 8)}" (${replayedMessages.length} messages${skippedNote}).${modelHint}`,
					"info",
				);
			},
		});
	} catch (error) {
		ctx.ui.notify(
			`Failed to create imported Pi session: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
	}
}
