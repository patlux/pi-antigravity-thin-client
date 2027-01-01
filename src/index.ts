import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	createAssistantMessageEventStream,
	type OAuthCredentials,
	type OAuthLoginCallbacks,
} from "@earendil-works/pi-ai";
import {
	getMarkdownTheme,
	type ExtensionAPI,
	type ExtensionContext,
	type ProviderConfig,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import type { AcpTierInfo } from "./acp/protocol.ts";
import type { AcpProcessManager } from "./acp/process-manager.ts";
import type { BackgroundActivityController } from "./background/background-controller.ts";
import type { NetworkRecovery } from "./background/network-recovery.ts";
import {
	ANTIGRAVITY_API_ID,
	ANTIGRAVITY_BASE_URL,
	ANTIGRAVITY_PROVIDER_ID,
	type ChatModelConfig,
	type DiscoveredCatalogSnapshot,
	getFallbackSeedModels,
	readCachedCatalogFast,
} from "./catalog/catalog-cache.ts";
import { tryAcquireCatalogProbeLock } from "./catalog/probe-lock.ts";
import {
	type BridgeConfig,
	describeBridgeConfigFileProblem,
	findBridgeConfigFileProblems,
	loadBridgeConfig,
	resolveModelCachePath,
	resolvePiAgentDir,
} from "./config.ts";
import { isSamePiSessionEnv, resolvePiSessionEnv, type PiSessionEnv } from "./session/pi-session-env.ts";
import type { IdleAgyReleaser } from "./session/idle-release.ts";
import type { TurnCoordinator } from "./session/turn-coordinator.ts";
import { createLazyAgyMirrorToolDefinitions } from "./tools/agy-mirror-defs.ts";
import type { AgyTurnMirrorBroker } from "./tools/agy-mirror-tools.ts";
import { createAgyToolRendererResolver } from "./tools/agy-renderers.ts";
import {
	AUTONOMOUS_ENTRY_TYPE,
	isAutonomousEntryData,
	renderAutonomousEntry,
	setAgyModelNames,
} from "./ui/background-activity.ts";
import { updateAntigravityStatusBar } from "./ui/status-bar.ts";
import {
	ANTIGRAVITY_COMMAND_DESCRIPTION,
	buildAntigravityCommandCompletions,
	ToolActivationController,
} from "./ui/tool-activation.ts";

const SENTINEL_API_KEY = "agy-managed";
const TEN_YEARS_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const MODEL_CACHE_STALE_MS = 6 * 60 * 60 * 1000;

interface AgyRuntime {
	processManager: AcpProcessManager;
	mirrorBroker: AgyTurnMirrorBroker;
	coordinator: TurnCoordinator;
	background: BackgroundActivityController;
	recovery: NetworkRecovery;
	idleReleaser: IdleAgyReleaser;
}

function checkProjectTrustedFromStore(cwd: string): boolean {
	try {
		const trustFile = path.join(resolvePiAgentDir(), "trust.json");
		if (!fs.existsSync(trustFile)) return false;
		const parsed: unknown = JSON.parse(fs.readFileSync(trustFile, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
		const store = parsed as Record<string, unknown>;
		const isWin = process.platform === "win32";
		const norm = (p: string) => {
			let resolved = p;
			try {
				resolved = fs.realpathSync(p);
			} catch {
				resolved = path.resolve(p);
			}
			return isWin ? resolved.toLowerCase() : resolved;
		};

		const normalizedStore = new Map<string, boolean>();
		for (const [k, v] of Object.entries(store)) {
			if (typeof v === "boolean") {
				normalizedStore.set(norm(k), v);
			}
		}

		let current = norm(cwd);
		while (true) {
			const decision = normalizedStore.get(current);
			if (typeof decision === "boolean") {
				return decision;
			}
			const parent = path.dirname(current);
			if (parent === current) return false;
			current = parent;
		}
	} catch {
		return false;
	}
}

function discoverAgySkillDirectoriesForPi(config: BridgeConfig, cwd: string): string[] {
	if (!config.shareAgySkillsToPi) {
		return [];
	}
	const candidates = [
		path.join(config.geminiDir, "config", "skills"),
		path.join(config.geminiDir, "skills"),
		path.join(cwd, ".agents", "skills"),
		path.join(cwd, ".agent", "skills"),
	];
	return candidates.filter((dir) => {
		try {
			return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
		} catch {
			return false;
		}
	});
}

/**
 * Pi x Antigravity ACP bridge extension entrypoint.
 * Heavy ACP/turn/command/catalog-discovery modules stay deferred until an Antigravity
 * model is selected, a turn runs, a live catalog probe is needed, or `/agy` is invoked.
 */
export default function antigravityBridgeExtension(pi: ExtensionAPI): void {
	let currentConfig = loadBridgeConfig();
	let latestContext: ExtensionContext | undefined;
	let latestTier: AcpTierInfo | undefined;
	const toolActivation = new ToolActivationController(pi);

	let runtime: AgyRuntime | undefined;
	let runtimePromise: Promise<AgyRuntime> | undefined;

	const getRuntime = (): Promise<AgyRuntime> => {
		if (runtime) return Promise.resolve(runtime);
		if (!runtimePromise) {
			runtimePromise = (async () => {
				const [
					{ AcpProcessManager },
					{ AgyTurnMirrorBroker },
					{ TurnCoordinator },
					{ BackgroundActivityController },
					{ NetworkRecovery },
					{ IdleAgyReleaser },
				] = await Promise.all([
					import("./acp/process-manager.ts"),
					import("./tools/agy-mirror-tools.ts"),
					import("./session/turn-coordinator.ts"),
					import("./background/background-controller.ts"),
					import("./background/network-recovery.ts"),
					import("./session/idle-release.ts"),
				]);
				const processManager = new AcpProcessManager();
				const mirrorBroker = new AgyTurnMirrorBroker();
				const coordinator = new TurnCoordinator(pi, processManager, mirrorBroker, currentConfig);
				if (latestTier) {
					coordinator.setLatestTier(latestTier);
				}
				if (latestContext) {
					coordinator.setActiveContext(latestContext);
				}
				const idleReleaser = new IdleAgyReleaser(
					coordinator,
					() => coordinator.config.idleReleaseMinutes,
					() => processManager.hasLiveProcesses,
				);
				processManager.setOnProcessAcquired(() => {
					idleReleaser.ensureRunning();
				});
				const background = new BackgroundActivityController(pi, coordinator);
				mirrorBroker.setEmptyResultNote((context) => background.emptyResultNote(context));
				coordinator.setOutOfTurnListener((agySessionId, update) =>
					background.onOutOfTurnUpdate(agySessionId, update),
				);
				coordinator.setTurnBlockingWorkChecker((agySessionId) =>
					background.hasTurnBlockingWork(agySessionId),
				);
				coordinator.setTurnEndedListener((agySessionId) => background.noteTurnEnded(agySessionId));
				runtime = {
					processManager,
					mirrorBroker,
					coordinator,
					background,
					recovery: new NetworkRecovery(pi, coordinator),
					idleReleaser,
				};
				return runtime;
			})();
		}
		return runtimePromise;
	};

	const isCatalogCacheFresh = (
		disk: DiscoveredCatalogSnapshot | undefined,
	): disk is DiscoveredCatalogSnapshot =>
		Boolean(
			disk &&
				typeof disk.updatedAt === "number" &&
				Date.now() - disk.updatedAt <= MODEL_CACHE_STALE_MS &&
				disk.models.length > 0,
		);

	const applyCachedSnapshot = (disk: DiscoveredCatalogSnapshot | undefined): ChatModelConfig[] => {
		if (disk?.tier) {
			latestTier = disk.tier;
			runtime?.coordinator.setLatestTier(disk.tier);
		}
		if (disk?.models && disk.models.length > 0) {
			currentModels = disk.models;
		}
		return currentModels;
	};

	const cachedFast = readCachedCatalogFast();
	if (cachedFast?.snapshot.tier) {
		latestTier = cachedFast.snapshot.tier;
	}
	let currentModels: ChatModelConfig[] = cachedFast?.snapshot.models ?? getFallbackSeedModels();
	setAgyModelNames((baseId) => currentModels.find((model) => model.id === baseId)?.name);

	const readCachedCatalogAsync = async (): Promise<DiscoveredCatalogSnapshot | undefined> => {
		const fast = readCachedCatalogFast();
		if (!fast) return undefined;
		if (!fast.needsCostBackfill) return fast.snapshot;
		const { readCachedCatalog } = await import("./catalog/model-discovery.ts");
		return readCachedCatalog();
	};

	const buildProviderConfig = (models: ChatModelConfig[]): ProviderConfig => ({
		name: "Google Antigravity (ACP)",
		baseUrl: ANTIGRAVITY_BASE_URL,
		apiKey: SENTINEL_API_KEY,
		api: ANTIGRAVITY_API_ID,
		models,
		streamSimple: (model, context, options) => {
			if (runtime) {
				return runtime.coordinator.streamSimple(model, context, options);
			}
			const out = createAssistantMessageEventStream();
			getRuntime()
				.then(async (rt) => {
					const inner = rt.coordinator.streamSimple(model, context, options);
					for await (const event of inner) {
						out.push(event);
					}
					out.end();
				})
				.catch((error: unknown) => {
					const msg = error instanceof Error ? error.message : String(error);
					const reason = options?.signal?.aborted ? "aborted" : "error";
					out.push({
						type: "error",
						reason,
						error: {
							role: "assistant",
							content: [],
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: reason,
							errorMessage: msg,
							timestamp: Date.now(),
						},
					});
					out.end();
				});
			return out;
		},
		async refreshModels(refreshCtx) {
			if (!refreshCtx.allowNetwork) {
				return applyCachedSnapshot(await readCachedCatalogAsync());
			}
			if (!refreshCtx.force) {
				const disk = await readCachedCatalogAsync();
				if (isCatalogCacheFresh(disk)) {
					return applyCachedSnapshot(disk);
				}
				const releaseLock = tryAcquireCatalogProbeLock(resolveModelCachePath());
				if (!releaseLock) {
					return applyCachedSnapshot(await readCachedCatalogAsync());
				}
				try {
					const rechecked = await readCachedCatalogAsync();
					if (isCatalogCacheFresh(rechecked)) {
						return applyCachedSnapshot(rechecked);
					}
					const [rt, { probeLiveAntigravityCatalog }] = await Promise.all([
						getRuntime(),
						import("./catalog/model-discovery.ts"),
					]);
					const snapshot = await probeLiveAntigravityCatalog(
						rt.processManager,
						rt.coordinator.config,
						process.cwd(),
						{ signal: refreshCtx.signal, force: false },
					);
					if (snapshot.tier) {
						latestTier = snapshot.tier;
						rt.coordinator.setLatestTier(snapshot.tier);
					}
					currentModels = snapshot.models;
					return snapshot.models;
				} finally {
					releaseLock();
				}
			}
			const [rt, { probeLiveAntigravityCatalog }] = await Promise.all([
				getRuntime(),
				import("./catalog/model-discovery.ts"),
			]);
			const snapshot = await probeLiveAntigravityCatalog(
				rt.processManager,
				rt.coordinator.config,
				process.cwd(),
				{ signal: refreshCtx.signal, force: refreshCtx.force },
			);
			if (snapshot.tier) {
				latestTier = snapshot.tier;
				rt.coordinator.setLatestTier(snapshot.tier);
			}
			currentModels = snapshot.models;
			return snapshot.models;
		},
		oauth: {
			name: "Google Antigravity CLI (agy)",
			isSubscription: true,
			async login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
				callbacks.onProgress?.(
					"The official agy CLI manages the sign-in locally; this extension never reads or stores OAuth tokens.",
				);
				const [rt, { buildAgySpawnSpec, describeMissingAgyBinary, resolveAgyBinary }, { probeLiveAntigravityCatalog }] =
					await Promise.all([
						getRuntime(),
						import("./acp/binary-resolver.ts"),
						import("./catalog/model-discovery.ts"),
					]);
				const binOptions = {
					configuredBin: rt.coordinator.config.agyBin,
					geminiDir: rt.coordinator.config.geminiDir,
				};
				const bin = resolveAgyBinary(binOptions);
				if (!bin) {
					throw new Error(describeMissingAgyBinary(binOptions));
				}

				try {
					const snapshot = await probeLiveAntigravityCatalog(
						rt.processManager,
						rt.coordinator.config,
						process.cwd(),
						callbacks.signal,
					);
					if (snapshot.models.length > 0) {
						currentModels = snapshot.models;
						if (snapshot.tier) {
							latestTier = snapshot.tier;
							rt.coordinator.setLatestTier(snapshot.tier);
						}
						return {
							access: SENTINEL_API_KEY,
							refresh: SENTINEL_API_KEY,
							expires: Date.now() + TEN_YEARS_MS,
						};
					}
				} catch {
					// Not logged in or probe failed; fall through to interactive guidance.
				}

				const activeCtx = rt.coordinator.getActiveContext() ?? latestContext;
				if (activeCtx?.mode === "tui") {
					throw new Error(
						"Inside the interactive TUI, press Esc and run `/agy login` (it hands the terminal to agy for the sign-in and takes it back), or run `agy acp --login` in a separate terminal.",
					);
				}

				const loginSpec = buildAgySpawnSpec(bin, [
					"acp",
					"--login",
					"--gemini-dir",
					rt.coordinator.config.geminiDir,
				]);
				const res = spawnSync(loginSpec.command, loginSpec.args, {
					stdio: "inherit",
					windowsVerbatimArguments: loginSpec.windowsVerbatimArguments,
				});
				if (res.status !== 0) {
					throw new Error(
						"The agy sign-in did not complete. Run `agy acp --login` in a separate terminal and try again.",
					);
				}

				return {
					access: SENTINEL_API_KEY,
					refresh: SENTINEL_API_KEY,
					expires: Date.now() + TEN_YEARS_MS,
				};
			},
			async refreshToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
				return {
					...credentials,
					access: SENTINEL_API_KEY,
					expires: Date.now() + TEN_YEARS_MS,
				};
			},
			getApiKey(): string {
				return SENTINEL_API_KEY;
			},
		},
	});

	// 1. Register the Antigravity custom provider
	pi.registerProvider(ANTIGRAVITY_PROVIDER_ID, buildProviderConfig(currentModels));

	// 2. Register mode-A mirror tool definitions and global renderers
	const mirrorTools = createLazyAgyMirrorToolDefinitions(
		async () => (await getRuntime()).mirrorBroker,
		(agySessionId) => {
			runtime?.coordinator.cancelAgySessionById(agySessionId);
		},
	);
	for (const tool of mirrorTools) {
		pi.registerTool(tool);
	}
	pi.registerToolRenderer(createAgyToolRendererResolver());

	// 2b. Render autonomous agy turns stored in the session history
	pi.registerEntryRenderer(AUTONOMOUS_ENTRY_TYPE, (entry, options, theme) => {
		if (!isAutonomousEntryData(entry.data)) return undefined;
		return renderAutonomousEntry(
			entry.data,
			options.expanded,
			theme,
			(text) => new Markdown(text, 1, 0, getMarkdownTheme()),
			options.keyHint("app.tools.expand", "to expand"),
		);
	});

	// 3. Register `/agy` commands (handler loads commands/runtime lazily on demand)
	let backgroundRefreshController: AbortController | undefined;
	const refreshAndReRegisterModels = async (
		ctx: ExtensionContext,
		overrideSignal?: AbortSignal,
	): Promise<number> => {
		const signal = overrideSignal ?? ctx.signal;
		const [rt, { probeLiveAntigravityCatalog }] = await Promise.all([
			getRuntime(),
			import("./catalog/model-discovery.ts"),
		]);
		const snapshot = await probeLiveAntigravityCatalog(
			rt.processManager,
			rt.coordinator.config,
			ctx.cwd,
			{ signal, force: true },
		);
		if (signal?.aborted) {
			return currentModels.length;
		}
		if (snapshot.tier) {
			latestTier = snapshot.tier;
			rt.coordinator.setLatestTier(snapshot.tier);
		}
		currentModels = snapshot.models;
		pi.registerProvider(ANTIGRAVITY_PROVIDER_ID, buildProviderConfig(currentModels));
		updateAntigravityStatusBar(ctx, rt.coordinator.config, rt.coordinator.getTelemetrySnapshot());
		return currentModels.length;
	};

	pi.registerCommand("agy", {
		description: ANTIGRAVITY_COMMAND_DESCRIPTION,
		getArgumentCompletions: (prefix) => buildAntigravityCommandCompletions(prefix),
		handler: async (rawArgs, ctx) => {
			const [rt, { executeAntigravityCommand }] = await Promise.all([
				getRuntime(),
				import("./ui/commands.ts"),
			]);
			await executeAntigravityCommand(rawArgs, ctx, {
				pi,
				processManager: rt.processManager,
				coordinator: rt.coordinator,
				onRefreshProviderModels: refreshAndReRegisterModels,
				recovery: rt.recovery,
				background: rt.background,
				onLogout: () => {
					rt.background.stop();
				},
			});
		},
	});

	// 4. Optional reverse AGY skills discovery hook
	pi.on("resources_discover", (event) => {
		const activeCtx = runtime?.coordinator.getActiveContext() ?? latestContext;
		const isTrusted =
			activeCtx?.cwd === event.cwd
				? activeCtx.isProjectTrusted()
				: checkProjectTrustedFromStore(event.cwd);
		const cfg = loadBridgeConfig({ cwd: event.cwd, isProjectTrusted: isTrusted });
		const skillDirs = discoverAgySkillDirectoriesForPi(cfg, event.cwd);
		if (skillDirs.length === 0) {
			return undefined;
		}
		return { skillPaths: skillDirs };
	});

	// 5. Session lifecycle and status-bar sync hooks
	let activeSession: PiSessionEnv | undefined;

	pi.on("session_start", async (_event, ctx) => {
		runtime?.recovery.cancel();
		const nextSession = resolvePiSessionEnv({ ctx });
		const previousPiSessionId = isSamePiSessionEnv(activeSession, nextSession) ? undefined : activeSession?.sessionId;
		activeSession = nextSession;

		let invalidatePrevious: Promise<void> | undefined;
		if (previousPiSessionId && runtime) {
			backgroundRefreshController?.abort();
			backgroundRefreshController = undefined;
			runtime.background.stop();
			invalidatePrevious = runtime.coordinator.invalidatePiSession(previousPiSessionId).catch(() => {});
		}

		const configSource = { cwd: ctx.cwd, isProjectTrusted: ctx.isProjectTrusted() };
		currentConfig = loadBridgeConfig(configSource);
		latestContext = ctx;
		if (ctx.hasUI) {
			for (const problem of findBridgeConfigFileProblems(configSource)) {
				ctx.ui.notify(describeBridgeConfigFileProblem(problem), "warning");
			}
		}
		toolActivation.syncForContext(ctx, currentConfig);

		if (runtime) {
			runtime.coordinator.setConfig(currentConfig);
			runtime.coordinator.setActiveContext(ctx);
			runtime.background.sync(ctx);
			runtime.idleReleaser.ensureRunning();
		} else if (ctx.model?.provider === ANTIGRAVITY_PROVIDER_ID) {
			const rt = await getRuntime();
			rt.coordinator.setConfig(currentConfig);
			rt.coordinator.setActiveContext(ctx);
			rt.background.sync(ctx);
			rt.idleReleaser.ensureRunning();
		}

		if (invalidatePrevious) {
			await invalidatePrevious;
			await runtime?.coordinator.evictStaleSessionProcesses(nextSession);
		}

		// Only refresh a stale catalog in interactive UI sessions; headless runs should not spawn agy acp on startup unless an Antigravity turn actually runs.
		if (ctx.hasUI) {
			const diskCache = readCachedCatalogFast()?.snapshot;
			const shouldBackgroundProbe =
				!diskCache ||
				(!isCatalogCacheFresh(diskCache) && ctx.model?.provider === ANTIGRAVITY_PROVIDER_ID);
			if (shouldBackgroundProbe) {
				const releaseLock = tryAcquireCatalogProbeLock(resolveModelCachePath());
				if (releaseLock) {
					backgroundRefreshController?.abort();
					backgroundRefreshController = new AbortController();
					refreshAndReRegisterModels(ctx, backgroundRefreshController.signal)
						.catch(() => {})
						.finally(() => {
							releaseLock();
						});
				}
			}
		}
	});

	pi.on("model_select", (_event, ctx) => {
		runtime?.recovery.cancel();
		latestContext = ctx;
		toolActivation.syncForContext(ctx, runtime?.coordinator.config ?? currentConfig);
		if (runtime) {
			runtime.coordinator.setActiveContext(ctx);
			runtime.background.sync(ctx);
			updateAntigravityStatusBar(ctx, runtime.coordinator.config, runtime.coordinator.getTelemetrySnapshot());
		} else if (ctx.model?.provider === ANTIGRAVITY_PROVIDER_ID) {
			getRuntime()
				.then((rt) => {
					rt.coordinator.setConfig(currentConfig);
					rt.coordinator.setActiveContext(ctx);
					rt.background.sync(ctx);
					updateAntigravityStatusBar(ctx, rt.coordinator.config, rt.coordinator.getTelemetrySnapshot());
				})
				.catch(() => {});
		}
		if (
			ctx.hasUI &&
			ctx.model?.provider === ANTIGRAVITY_PROVIDER_ID &&
			!isCatalogCacheFresh(readCachedCatalogFast()?.snapshot)
		) {
			const releaseLock = tryAcquireCatalogProbeLock(resolveModelCachePath());
			if (releaseLock) {
				backgroundRefreshController?.abort();
				backgroundRefreshController = new AbortController();
				refreshAndReRegisterModels(ctx, backgroundRefreshController.signal)
					.catch(() => {})
					.finally(() => {
						releaseLock();
					});
			}
		}
	});

	pi.on("before_agent_start", (_event, ctx) => {
		runtime?.recovery.cancel();
		latestContext = ctx;
		toolActivation.syncForContext(ctx, runtime?.coordinator.config ?? currentConfig);
		if (runtime) {
			runtime.coordinator.setActiveContext(ctx);
			runtime.background.clearLive();
		}
	});

	pi.on("input", (event, ctx) => {
		runtime?.recovery.cancel();
		if (
			runtime &&
			ctx.model?.provider === ANTIGRAVITY_PROVIDER_ID &&
			event.streamingBehavior === "steer" &&
			typeof ctx.isIdle === "function" &&
			!ctx.isIdle()
		) {
			runtime.coordinator.notifySteerInputQueued(ctx.sessionManager.getSessionId(), () =>
				typeof ctx.hasPendingMessages === "function" ? ctx.hasPendingMessages() : false,
			);
		}
		return { action: "continue" };
	});

	pi.on("turn_end", async (event: TurnEndEvent, ctx) => {
		if (ctx.model?.provider !== ANTIGRAVITY_PROVIDER_ID) return;
		const [rt, { extractVisibleMessages }] = await Promise.all([
			getRuntime(),
			import("./session/reconcile.ts"),
		]);
		rt.background.sync(ctx);
		const stopReason = event.message.role === "assistant" ? event.message.stopReason : undefined;
		if (stopReason === "toolUse") {
			updateAntigravityStatusBar(ctx, rt.coordinator.config, rt.coordinator.getTelemetrySnapshot());
			return;
		}
		if (
			stopReason === "aborted" ||
			stopReason === "error" ||
			event.outcome !== "completed"
		) {
			if (stopReason === "aborted" || event.outcome === "aborted") {
				rt.coordinator.cancelActiveTurnForPiSession(ctx.sessionManager.getSessionId());
			}
			if (stopReason === "aborted" || stopReason === "error") {
				const visible = extractVisibleMessages(event.context.llmMessages);
				const anchor = await rt.coordinator.persistTurnAnchor(visible, ctx.sessionManager.getSessionId());
				rt.coordinator.progress.noteInterruption(ctx.sessionManager.getSessionId(), Boolean(anchor?.dbCheckpoint));
				rt.recovery.noteFailure(ctx, event, anchor);
			}
			updateAntigravityStatusBar(ctx, rt.coordinator.config, rt.coordinator.getTelemetrySnapshot());
			return;
		}
		const visible = extractVisibleMessages(event.context.llmMessages);
		await rt.coordinator.persistTurnAnchor(visible, ctx.sessionManager.getSessionId());
		updateAntigravityStatusBar(ctx, rt.coordinator.config, rt.coordinator.getTelemetrySnapshot());
	});

	pi.on("agent_settled", (event, ctx) => {
		if (!runtime) return;
		runtime.recovery.settled(ctx, event.aborted);
		const summary = runtime.coordinator.progress.takeInterruption(ctx.sessionManager.getSessionId(), event.aborted);
		if (summary) runtime.background.showInterruption(ctx, summary);
	});

	pi.on("agent_end", (_event, ctx) => {
		if (!runtime) return;
		runtime.coordinator.cancelActiveTurnForPiSession(ctx.sessionManager.getSessionId());
		updateAntigravityStatusBar(ctx, runtime.coordinator.config, runtime.coordinator.getTelemetrySnapshot());
	});

	pi.on("session_compact", async (_event, ctx) => {
		runtime?.recovery.cancel();
		if (!runtime) return;
		runtime.background.stop();
		await runtime.coordinator.invalidatePiSession(ctx.sessionManager.getSessionId());
		updateAntigravityStatusBar(ctx, runtime.coordinator.config, runtime.coordinator.getTelemetrySnapshot());
	});

	pi.on("session_tree", (_event, ctx) => {
		runtime?.recovery.cancel();
		latestContext = ctx;
		if (!runtime) return;
		runtime.coordinator.setActiveContext(ctx);
		runtime.background.sync(ctx);
		updateAntigravityStatusBar(ctx, runtime.coordinator.config, runtime.coordinator.getTelemetrySnapshot());
	});

	pi.on("session_shutdown", async () => {
		activeSession = undefined;
		backgroundRefreshController?.abort();
		backgroundRefreshController = undefined;
		const rt = runtime ?? (runtimePromise ? await runtimePromise.catch(() => undefined) : undefined);
		if (!rt) return;
		rt.recovery.cancel();
		rt.idleReleaser.stop();
		rt.background.stop();
		await rt.coordinator.dispose();
	});
}
