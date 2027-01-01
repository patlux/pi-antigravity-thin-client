/**
 * Fork: Pi session environment metadata forwarded into `agy acp`.
 *
 * Pi's built-in `bash` tool strips inherited `PI_SESSION_ID`, `PI_SESSION_FILE`,
 * `PI_PROVIDER`, `PI_MODEL`, and `PI_REASONING_LEVEL` before injecting current
 * session metadata per command. Antigravity runs shell commands inside its own
 * `agy acp` / `--worker` process tree (inheriting `syscall.Environ()`) and ACP
 * has no parameter for per-session or per-command environment variables.
 *
 * We therefore:
 * - Always strip all five inherited `PI_*` session variables so nested Pi
 *   sessions never leak a parent session's metadata into `agy acp`.
 * - Forward the session-invariant variables (`PI_SESSION_ID`, optional
 *   `PI_SESSION_FILE`, and `PI_PROVIDER`) in `agy acp`'s spawn environment and
 *   include them in the process-pool key so `/new`, `/resume`, `/fork`, and
 *   `/agy sessions` never reuse a process carrying a stale `PI_SESSION_ID`.
 * - Deliberately leave `PI_MODEL` and `PI_REASONING_LEVEL` unset rather than
 *   freezing stale spawn-time values or restarting `agy acp` (and killing
 *   background tasks, subagents, and MCP servers) on every `/model` or
 *   thinking-level switch.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Pi shell-tool session variables stripped before applying current session metadata. */
export const PI_SHELL_SESSION_ENV_KEYS = [
	"PI_SESSION_ID",
	"PI_SESSION_FILE",
	"PI_PROVIDER",
	"PI_MODEL",
	"PI_REASONING_LEVEL",
] as const;

const STRIPPED_KEYS_UPPER = new Set<string>(PI_SHELL_SESSION_ENV_KEYS);
const DEFAULT_PROVIDER_ID = "antigravity";

/** Session-invariant Pi metadata forwarded into `agy acp`'s spawn environment. */
export interface PiSessionEnv {
	sessionId?: string;
	sessionFile?: string;
	provider?: string;
}

function normalizeNonEmpty(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolves the session-invariant Pi metadata (`PI_SESSION_ID`, optional
 * `PI_SESSION_FILE`, `PI_PROVIDER`) from the active `ExtensionContext` and/or an
 * explicit Pi session ID.
 */
export function resolvePiSessionEnv(options: {
	ctx?: ExtensionContext;
	explicitSessionId?: string;
	provider?: string;
}): PiSessionEnv {
	let ctxSessionId: string | undefined;
	let ctxSessionFile: string | undefined;
	const sm = options.ctx?.sessionManager;
	if (sm) {
		try {
			ctxSessionId =
				typeof sm.getSessionId === "function"
					? normalizeNonEmpty(sm.getSessionId())
					: undefined;
		} catch {
			ctxSessionId = undefined;
		}
		try {
			ctxSessionFile =
				typeof sm.getSessionFile === "function"
					? normalizeNonEmpty(sm.getSessionFile())
					: undefined;
		} catch {
			ctxSessionFile = undefined;
		}
	}

	const explicitSessionId = normalizeNonEmpty(options.explicitSessionId);
	const sessionId = explicitSessionId ?? ctxSessionId;
	// Only attach ctx's session file when it matches the resolved session ID.
	const sessionFile =
		sessionId && (!ctxSessionId || ctxSessionId === sessionId)
			? ctxSessionFile
			: undefined;
	const provider = sessionId
		? (normalizeNonEmpty(options.provider) ?? DEFAULT_PROVIDER_ID)
		: undefined;

	return {
		...(sessionId ? { sessionId } : {}),
		...(sessionFile ? { sessionFile } : {}),
		...(provider ? { provider } : {}),
	};
}

/** Stable tuple for process-pool keying. */
export function piSessionEnvKey(
	sessionEnv: PiSessionEnv | undefined,
): readonly [string, string, string] {
	return [
		sessionEnv?.sessionId ?? "",
		sessionEnv?.sessionFile ?? "",
		sessionEnv?.provider ?? "",
	];
}

/** True when two `PiSessionEnv` snapshots represent the exact same spawn environment. */
export function isSamePiSessionEnv(
	a: PiSessionEnv | undefined,
	b: PiSessionEnv | undefined,
): boolean {
	return (
		(a?.sessionId ?? "") === (b?.sessionId ?? "") &&
		(a?.sessionFile ?? "") === (b?.sessionFile ?? "") &&
		(a?.provider ?? "") === (b?.provider ?? "")
	);
}

/**
 * Strips any inherited Pi shell-session variables (case-insensitively for Windows)
 * and writes the current session-invariant Pi metadata onto `targetEnv`.
 */
export function applyPiSessionEnv(
	targetEnv: NodeJS.ProcessEnv,
	sessionEnv: PiSessionEnv | undefined,
): void {
	for (const key of Object.keys(targetEnv)) {
		if (STRIPPED_KEYS_UPPER.has(key.toUpperCase())) {
			delete targetEnv[key];
		}
	}
	if (sessionEnv?.sessionId) {
		targetEnv.PI_SESSION_ID = sessionEnv.sessionId;
	}
	if (sessionEnv?.sessionFile) {
		targetEnv.PI_SESSION_FILE = sessionEnv.sessionFile;
	}
	if (sessionEnv?.provider) {
		targetEnv.PI_PROVIDER = sessionEnv.provider;
	}
}
