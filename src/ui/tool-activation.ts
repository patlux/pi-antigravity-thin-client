import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { ANTIGRAVITY_PROVIDER_ID } from "../catalog/catalog-cache.ts";
import { type BridgeConfig, resolveEffectiveFlags, type ToolMode } from "../config.ts";
import { AGY_MIRROR_TOOL_NAMES } from "../tools/agy-renderers.ts";

const OVERLAPPING_PI_BASE_TOOLS = new Set<string>([
	"read",
	"edit",
	"write",
	"bash",
	"powershell",
	"grep",
	"find",
	"ls",
]);

const PI_MCP_RESOURCE_TOOLS = new Set<string>([
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
]);

function isPiMcpRelatedTool(toolName: string): boolean {
	return toolName.startsWith("mcp__") || PI_MCP_RESOURCE_TOOLS.has(toolName);
}

/** `/agy mode` and `/agy bridge` of upstream: switching away from agy-tools does not exist here. */
export const THIN_CLIENT_FIXED_MODE =
	"There is no /agy mode or /agy bridge in this thin client: Antigravity always works with its own tools, and Pi's MCP servers, skills and AGENTS.md are never passed to it.";

export const ANTIGRAVITY_COMMAND_DESCRIPTION =
	"Antigravity: status, diagnostics, tasks, agy execution mode, model refresh, network recovery, shell output, sessions, login";

const SUBCOMMANDS: AutocompleteItem[] = [
	{ value: "status", label: "status", description: "Connection, current turn, background work and recovery" },
	{ value: "tasks", label: "tasks", description: "Browse active and recent tasks and inspect local command logs" },
	{ value: "diagnostics", label: "diagnostics", description: "Recent local ACP timings and failure categories (no message content)" },
	{ value: "agent-mode", label: "agent-mode", description: "Switch agy's own execution mode (default | accept-edits | plan | auto)" },
	{ value: "refresh", label: "refresh", description: "Reload the models and thinking levels of this account" },
	{ value: "output", label: "output", description: "Open the local shell log for a truncated step (<step>)" },
	{ value: "recover", label: "recover", description: "Queue a one-time follow-up on reconnect (<new message> | --cancel)" },
	{ value: "sessions", label: "sessions", description: "Browse local agy sessions and import one into Pi" },
	{ value: "login", label: "login", description: "Sign in with the official agy CLI" },
	{ value: "logout", label: "logout", description: "Sign out of the agy account" },
];

export function buildAntigravityCommandCompletions(prefix: string): AutocompleteItem[] | null {
	const trimmed = prefix.trimStart();
	const parts = trimmed.split(/\s+/);

	if (parts.length <= 1) {
		const q = (parts[0] ?? "").toLowerCase();
		const matches = SUBCOMMANDS.filter((c) => c.value.startsWith(q));
		return matches.length > 0 ? matches : null;
	}

	const sub = parts[0].toLowerCase();
	const arg1 = (parts[1] ?? "").toLowerCase();

	if (sub === "agent-mode" && parts.length === 2) {
		return [
			{ value: "agent-mode default", label: "default", description: "Ask before edits and commands, as the permission rules say" },
			{ value: "agent-mode accept-edits", label: "accept-edits", description: "Approve file edits in the workspace automatically" },
			{ value: "agent-mode plan", label: "plan", description: "Plan first, then act" },
			{ value: "agent-mode auto", label: "auto", description: "Let Antigravity auto-approve safe actions when supported" },
		].filter((i) => i.value.startsWith(`agent-mode ${arg1}`));
	}

	return null;
}

/**
 * Manages the active Pi tool set snapshot when entering or leaving Antigravity tool modes.
 */
export class ToolActivationController {
	private readonly pi: ExtensionAPI;
	private savedUserActiveTools?: string[];
	private readonly temporarilyInjectedTools = new Set<string>();
	private lastAppliedMode?: ToolMode;

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
	}

	syncForContext(ctx: ExtensionContext | undefined, config: BridgeConfig): void {
		const isAgyModel = ctx?.model?.provider === ANTIGRAVITY_PROVIDER_ID;

		if (!isAgyModel || config.toolMode === "pi-tools") {
			this.restoreUserTools();
			this.lastAppliedMode = isAgyModel ? "pi-tools" : undefined;
			return;
		}

		let current: string[];
		try {
			current = this.pi.getActiveTools();
		} catch {
			return;
		}

		const mirrorSet = new Set<string>(AGY_MIRROR_TOOL_NAMES);
		const hasAnyMirror = current.some((t) => mirrorSet.has(t));
		const nonMirrorCurrent = current.filter((t) => !mirrorSet.has(t));

		if (!this.savedUserActiveTools && nonMirrorCurrent.length > 0) {
			this.savedUserActiveTools = nonMirrorCurrent;
		} else if (this.savedUserActiveTools && hasAnyMirror && nonMirrorCurrent.length > 0) {
			const merged = new Set(this.savedUserActiveTools);
			for (const name of nonMirrorCurrent) {
				if (!OVERLAPPING_PI_BASE_TOOLS.has(name) && !this.temporarilyInjectedTools.has(name)) {
					merged.add(name);
				}
			}
			this.savedUserActiveTools = Array.from(merged);
		}

		const activePool = hasAnyMirror
			? Array.from(
					new Set([
						...(this.savedUserActiveTools ?? []),
						...nonMirrorCurrent.filter((name) => !this.temporarilyInjectedTools.has(name)),
					]),
				)
			: (this.savedUserActiveTools ?? nonMirrorCurrent);

		const flags = resolveEffectiveFlags(config);

		if (config.toolMode === "agy-tools") {
			if (flags.bridgePiMcp && config.piMcpBridgeStrategy === "via-host") {
				let registeredToolSearch: string[] = [];
				try {
					registeredToolSearch = this.pi
						.getAllTools()
						.map((t) => t.name)
						.filter((name) => name === "tool_search");
				} catch {
					// Ignore uninitialized runtime
				}
				const activeSet = new Set(activePool);
				this.temporarilyInjectedTools.clear();
				for (const name of registeredToolSearch) {
					if (!activeSet.has(name)) {
						this.temporarilyInjectedTools.add(name);
					}
				}
				const mcpBridgedTools = Array.from(
					new Set([
						...activePool.filter(
							(name) =>
								isPiMcpRelatedTool(name) || name === "codemode" || name === "tool_search",
						),
						...registeredToolSearch,
					]),
				);
				this.pi.setActiveTools([...AGY_MIRROR_TOOL_NAMES, ...mcpBridgedTools]);
			} else {
				this.temporarilyInjectedTools.clear();
				this.pi.setActiveTools([...AGY_MIRROR_TOOL_NAMES]);
			}
		} else {
			const userNonMirrorCurrent = nonMirrorCurrent.filter(
				(name) => !this.temporarilyInjectedTools.has(name),
			);
			const sourceForHybrid =
				this.lastAppliedMode === "hybrid" && hasAnyMirror ? userNonMirrorCurrent : activePool;
			const extraTools = sourceForHybrid.filter((name) => !OVERLAPPING_PI_BASE_TOOLS.has(name));
			this.temporarilyInjectedTools.clear();
			this.pi.setActiveTools([...AGY_MIRROR_TOOL_NAMES, ...extraTools]);
		}

		this.lastAppliedMode = config.toolMode;
	}

	private restoreUserTools(): void {
		let current: string[];
		try {
			current = this.pi.getActiveTools();
		} catch {
			return;
		}

		const mirrorSet = new Set<string>(AGY_MIRROR_TOOL_NAMES);
		const hasAnyMirror = current.some((t) => mirrorSet.has(t));
		const nonMirrorCurrent = current.filter(
			(t) => !mirrorSet.has(t) && !this.temporarilyInjectedTools.has(t),
		);
		this.temporarilyInjectedTools.clear();

		if (this.savedUserActiveTools) {
			const dynamicAdditions = nonMirrorCurrent.filter((t) => !OVERLAPPING_PI_BASE_TOOLS.has(t));
			const restored = Array.from(new Set([...this.savedUserActiveTools, ...dynamicAdditions]));
			this.savedUserActiveTools = undefined;
			this.pi.setActiveTools(restored);
		} else if (hasAnyMirror) {
			this.pi.setActiveTools(
				nonMirrorCurrent.length > 0 ? nonMirrorCurrent : ["read", "bash", "edit", "write"],
			);
		}
	}
}
