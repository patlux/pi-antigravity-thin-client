import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

type NodeSqliteModule = typeof import("node:sqlite");
type NodeDatabaseSync = import("node:sqlite").DatabaseSync;

const SQLITE_HEADER_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const SQLITE_HEADER_BYTES = 20;
const SQLITE_WAL_FORMAT_VERSION = 2;

/**
 * True when `dbPath` is a SQLite database in WAL journal mode (`header[18..19] == 2`)
 * with no active `-wal` file next to it — the state left behind after a writer closes
 * the database cleanly and checkpoints/unlinks the WAL.
 */
export function isWalDatabaseWithoutWalFile(dbPath: string): boolean {
	if (fs.existsSync(`${dbPath}-wal`)) {
		return false;
	}
	let fd: number | undefined;
	try {
		fd = fs.openSync(dbPath, "r");
		const header = Buffer.alloc(SQLITE_HEADER_BYTES);
		const bytesRead = fs.readSync(fd, header, 0, SQLITE_HEADER_BYTES, 0);
		if (bytesRead < SQLITE_HEADER_BYTES) {
			return false;
		}
		if (!header.subarray(0, SQLITE_HEADER_MAGIC.length).equals(SQLITE_HEADER_MAGIC)) {
			return false;
		}
		return header[18] === SQLITE_WAL_FORMAT_VERSION || header[19] === SQLITE_WAL_FORMAT_VERSION;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close errors after reading the header probe.
			}
		}
	}
}

/**
 * Builds a SQLite `file:` URI for strictly read-only immutable reads of a WAL database
 * that has no `-wal` file on disk.
 */
export function toImmutableReadOnlySqliteUri(dbPath: string): string {
	const uri = pathToFileURL(path.resolve(dbPath));
	uri.searchParams.set("mode", "ro");
	uri.searchParams.set("immutable", "1");
	return uri.href;
}

/**
 * Opens an existing SQLite database read-only across Node and Bun.
 *
 * When a WAL-mode database was closed cleanly (for example after idle release or a Pi
 * restart), SQLite unlinks `-wal` and `-shm` while leaving WAL format version `2` in the
 * database header. Under Bun, `new DatabaseSync(dbPath, { readOnly: true })` then fails
 * on the first query with `SQLITE_CANTOPEN` (14) because SQLite cannot open the missing
 * `-wal` file; under Node it creates empty `-wal`/`-shm` sidecars on disk. Opening with
 * `mode=ro&immutable=1` only when no `-wal` file exists reads the closed WAL database
 * cleanly on both runtimes without touching disk, while active WAL databases keep normal
 * live WAL visibility.
 */
export function openSqliteReadOnly(
	sqlite: Pick<NodeSqliteModule, "DatabaseSync">,
	dbPath: string,
	busyTimeoutMs = 1_500,
): NodeDatabaseSync {
	const target = isWalDatabaseWithoutWalFile(dbPath)
		? toImmutableReadOnlySqliteUri(dbPath)
		: dbPath;
	const db = new sqlite.DatabaseSync(target, { readOnly: true });
	try {
		db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}`);
	} catch {
		// Ignore when PRAGMA busy_timeout is unavailable on a read-only handle.
	}
	return db;
}
