import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { AcpSessionNewResult } from "../acp/protocol.ts";
import { ANTIGRAVITY_PROVIDER_ID } from "../catalog/catalog-cache.ts";
import { type BridgeConfig, resolvePiAgentDir } from "../config.ts";
import type { RuntimeTelemetrySnapshot } from "./status-bar.ts";

const reserved = new Set(["status", "agent-mode", "sessions", "import", "refresh", "login", "logout", "mode", "bridge", "commands"]);

export function commandItems(raw: unknown): AutocompleteItem[] {
	const items = new Map<string, AutocompleteItem>();
	if (!Array.isArray(raw)) return [];
	for (const entry of raw) {
		if (typeof entry?.name !== "string") continue;
		const name = entry.name.replace(/^\//, "");
		if (!/^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,127}$/u.test(name) || reserved.has(name.toLowerCase())) continue;
		const description = typeof entry.description === "string"
			? entry.description.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 300) : "";
		items.set(name, { value: name, label: name, description });
	}
	return [...items.values()];
}

// A cold menu needs only session/new, never a model turn. Keep this short-lived
// connection separate so a late notification cannot replace the live session's list.
async function discover(config: BridgeConfig, cwd: string, signal: AbortSignal) {
	const [{ AcpProcessManager }, { removeEmptyProbeSessionFiles }] = await Promise.all([
		import("../acp/process-manager.ts"), import("../catalog/model-discovery.ts"),
	]);
	signal.throwIfAborted();
	const manager = new AcpProcessManager();
	let id: string | undefined;
	let publish: (items: AutocompleteItem[]) => void;
	const result = new Promise<AutocompleteItem[]>((resolve) => { publish = resolve; });
	const early = new Map<string, AutocompleteItem[]>();
	manager.setHandlers({ onSessionUpdate({ sessionId, update }) {
		if (update.sessionUpdate !== "available_commands_update" || !Array.isArray(update.availableCommands)) return;
		const items = commandItems(update.availableCommands);
		if (!id) early.set(sessionId, items);
		else if (sessionId === id) publish(items);
	} });
	const close = () => { manager.disposeAll().catch(() => {}); };
	signal.addEventListener("abort", close, { once: true });
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const conn = await manager.acquire(config, undefined);
		try {
			id = (await conn.request<AcpSessionNewResult>("session/new", { cwd, mcpServers: [] }, { timeoutMs: 10000 })).sessionId;
			return early.get(id) ?? await Promise.race([result, new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), 2000);
			})]);
		} finally {
			if (id) await conn.closeSessionSafe(id);
		}
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", close);
		await manager.disposeAll();
		if (id) removeEmptyProbeSessionFiles(config, id);
	}
}

export class NativeCommands {
	private items?: AutocompleteItem[];
	private live = false;
	private pending?: Promise<void>;
	private retryAt = 0;
	private readonly controller = new AbortController();
	private readonly file: string;
	private readonly config: BridgeConfig;
	private readonly cwd: string;

	constructor(config: BridgeConfig, cwd: string) {
		this.config = config;
		this.cwd = cwd;
		const key = createHash("sha256").update(JSON.stringify([cwd, config.agyBin, config.geminiDir, config.appDataDirName])).digest("hex");
		this.file = join(resolvePiAgentDir(), "cache", "antigravity-commands", `${key}.json`);
		try {
			const data = JSON.parse(readFileSync(this.file, "utf8"));
			if (Date.now() - data.time < 86400000 && Array.isArray(data.commands)) this.items = commandItems(data.commands);
		} catch { /* Missing or invalid cache: discover on demand. */ }
	}

	dispose() { this.controller.abort(); }

	clearCache() {
		this.items = undefined;
		this.live = false;
		try { rmSync(this.file, { force: true }); } catch { /* best effort */ }
	}

	update(items: AutocompleteItem[]) {
		if (this.controller.signal.aborted) return;
		this.live = true;
		this.items = items;
		const tmp = `${this.file}.${randomUUID()}`;
		try {
			mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
			const commands = items.map(({ value, description }) => ({ name: value, description }));
			writeFileSync(tmp, JSON.stringify({ time: Date.now(), commands }), { mode: 0o600 });
			renameSync(tmp, this.file);
		} catch { /* Discovery still works with a read-only Pi directory. */ }
		finally { try { rmSync(tmp, { force: true }); } catch { /* best effort */ } }
	}

	async list(refresh = false) {
		if (!this.live && (refresh || (!this.items && Date.now() >= this.retryAt))) {
			this.pending ??= discover(this.config, this.cwd, this.controller.signal)
				.then((items) => { if (items && !this.live) this.update(items); })
				.catch(() => {})
				.finally(() => {
					this.pending = undefined;
					this.retryAt = Date.now() + 10000;
				});
			await this.pending;
		}
		return this.items ?? [];
	}

	async run(args: string, ctx: ExtensionContext, pi: ExtensionAPI) {
		if (ctx.model?.provider !== ANTIGRAVITY_PROVIDER_ID) {
			ctx.ui.notify("Select an Antigravity model first with /model.", "warning");
			return;
		}
		const typed = args.trim();
		const [name] = typed.split(/\s+/, 1);
		const listing = name === "commands";
		const session = ctx.sessionManager.getSessionId();
		const items = await this.list(listing);
		if (this.controller.signal.aborted) return;
		if (!items.length) {
			ctx.ui.notify("No agy commands found. Check /agy status or retry /agy commands after a turn.", "warning");
		} else if (listing) {
			ctx.ui.notify(items.map((item) => `/agy ${item.value}  ${item.description ?? ""}`).join("\n"), "info");
		} else if (!items.some((item) => item.value === name)) {
			ctx.ui.notify("Unknown agy command. See /agy commands.", "warning");
		} else if (!ctx.isIdle() || ctx.sessionManager.getSessionId() !== session || ctx.model?.provider !== ANTIGRAVITY_PROVIDER_ID) {
			ctx.ui.notify("Run this command in an idle Antigravity session.", "warning");
		} else {
			// Pi does not dispatch extension commands/templates for sendUserMessage by default.
			pi.sendUserMessage(`/${typed}`);
		}
	}
}

export function compactReduction(before: RuntimeTelemetrySnapshot, after: RuntimeTelemetrySnapshot): string | undefined {
	const a = before.usedTokens, b = after.usedTokens;
	if (!before.agySessionId || before.agySessionId !== after.agySessionId || a === undefined || b === undefined ||
		!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a <= 0 || b <= 0 || a <= b) {
		return undefined;
	}
	const window = before.windowSize;
	const levels = window && window === after.windowSize && window >= a && Number.isSafeInteger(window)
		? ` ${(100 * a / window).toFixed(1)}% → ${(100 * b / window).toFixed(1)}%.` : "";
	return `Antigravity /compact: ${a.toLocaleString("en-US")} → ${b.toLocaleString("en-US")} tokens (${(((a - b) * 100) / a).toFixed(1)}% less).${levels}`;
}

export function compactReport(before: RuntimeTelemetrySnapshot, after: RuntimeTelemetrySnapshot): string {
	return compactReduction(before, after) ?? "Antigravity /compact returned. No context reduction confirmed by ACP.";
}

type Meter = { percent: number | null; contextWindow: number } | undefined;

// Pi's estimate is not ACP evidence. Never mix the two sources or compare an empty compact reply.
export function compactMeterReport(before: Meter, after: Meter): string | undefined {
	const a = before?.percent, b = after?.percent;
	if (!before || !after || before.contextWindow !== after.contextWindow || !(before.contextWindow > 0) ||
		!a || !b || !(a <= 100 && a > b && b > 0) || a.toFixed(1) === b.toFixed(1)) return;
	return `After /compact, Pi context estimate: ${a.toFixed(1)}% → ${b.toFixed(1)}% (not confirmed by ACP).`;
}
