/**
 * Fork: cross-process lock for background Antigravity catalog probes.
 *
 * When many Pi sessions start or resume at once (for example after tmux restore or a bulk
 * restart) while the disk cache is missing or stale, only one process should spawn an `agy acp`
 * probe at a time instead of stampeding one launcher per pane.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const DEFAULT_PROBE_LOCK_STALE_MS = 90_000;

interface ProbeLockPayload {
	pid: number;
	startedAt: number;
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function isLockStale(lockPath: string, staleMs: number, nowMs: number): boolean {
	try {
		const stat = fs.statSync(lockPath);
		if (nowMs - stat.mtimeMs >= staleMs) {
			return true;
		}
		const raw = fs.readFileSync(lockPath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"pid" in parsed &&
			typeof parsed.pid === "number"
		) {
			return !isPidAlive(parsed.pid);
		}
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

export function resolveCatalogProbeLockPath(cachePath: string): string {
	return `${cachePath}.probe.lock`;
}

/**
 * Attempts a non-blocking exclusive lock next to `cachePath`.
 * Returns a release function when acquired, or `undefined` if another live process holds it.
 */
export function tryAcquireCatalogProbeLock(
	cachePath: string,
	options: { staleMs?: number; nowMs?: number } = {},
): (() => void) | undefined {
	const staleMs = options.staleMs ?? DEFAULT_PROBE_LOCK_STALE_MS;
	const nowMs = options.nowMs ?? Date.now();
	const lockPath = resolveCatalogProbeLockPath(cachePath);
	const payload: ProbeLockPayload = { pid: process.pid, startedAt: nowMs };

	try {
		fs.mkdirSync(path.dirname(lockPath), { recursive: true });
	} catch {
		return undefined;
	}

	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fd = fs.openSync(lockPath, "wx", 0o600);
			try {
				fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
			} finally {
				fs.closeSync(fd);
			}
			let released = false;
			return () => {
				if (released) return;
				released = true;
				try {
					fs.unlinkSync(lockPath);
				} catch {
					// Ignore already removed lock file.
				}
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				return undefined;
			}
			if (attempt === 0 && isLockStale(lockPath, staleMs, nowMs)) {
				try {
					fs.unlinkSync(lockPath);
				} catch {
					// Another process may have already removed or replaced it.
				}
				continue;
			}
			return undefined;
		}
	}

	return undefined;
}
