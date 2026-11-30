import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { DEFAULT_BRIDGE_CONFIG, type BridgeConfig } from "../src/config.ts";
import { checkAgyConversationSinceAnchor } from "../src/session/agy-resume.ts";
import {
	inspectAntigravityTurnOutcome,
	snapshotTurnStepWatermark,
} from "../src/session/agy-turn-outcome.ts";
import { captureSqliteCheckpoint } from "../src/session/checkpoint-sync.ts";
import {
	isWalDatabaseWithoutWalFile,
	openSqliteReadOnly,
	toImmutableReadOnlySqliteUri,
} from "../src/session/sqlite-read-only.ts";

const SCHEMA_SQL = `
	CREATE TABLE trajectory_meta (
		trajectory_id text PRIMARY KEY,
		cascade_id text,
		trajectory_type integer,
		source integer
	);
	CREATE TABLE steps (
		idx integer PRIMARY KEY,
		step_type integer NOT NULL DEFAULT 0,
		status integer NOT NULL DEFAULT 0,
		has_subtrajectory numeric NOT NULL DEFAULT false,
		metadata blob,
		error_details blob,
		permissions blob,
		task_details blob,
		render_info blob,
		step_payload blob,
		step_format integer NOT NULL DEFAULT 0
	);
	CREATE TABLE gen_metadata (
		idx integer PRIMARY KEY,
		data blob,
		size integer NOT NULL DEFAULT 0
	);
	CREATE TABLE executor_metadata (
		idx integer PRIMARY KEY,
		data blob
	);
	CREATE TABLE parent_references (
		idx integer PRIMARY KEY,
		data blob
	);
	CREATE TABLE trajectory_metadata_blob (
		id text PRIMARY KEY DEFAULT "main",
		data blob
	);
`;

function withTempWorkspace(
	run: (ctx: { dir: string; config: BridgeConfig; convDir: string }) => Promise<void> | void,
): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-sqlite-ro-"));
	const geminiDir = path.join(dir, ".gemini");
	const convDir = path.join(geminiDir, DEFAULT_BRIDGE_CONFIG.appDataDirName, "conversations");
	fs.mkdirSync(convDir, { recursive: true });
	const config: BridgeConfig = {
		...DEFAULT_BRIDGE_CONFIG,
		geminiDir,
	};
	return Promise.resolve(run({ dir, config, convDir })).finally(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});
}

function createConversationDb(
	dbPath: string,
	options: { wal: boolean; keepOpen?: boolean },
): DatabaseSync | undefined {
	const db = new DatabaseSync(dbPath);
	db.exec(options.wal ? `PRAGMA journal_mode = WAL; ${SCHEMA_SQL}` : SCHEMA_SQL);
	db.prepare("INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)").run("conv", "conv");
	db.prepare("INSERT INTO steps (idx, step_type, status) VALUES (0, 14, 3), (1, 15, 3)").run();
	db.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (0, X'01', 1)").run();
	db.prepare("INSERT INTO executor_metadata (idx, data) VALUES (0, X'01')").run();
	db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(
		Buffer.from("agent-meta"),
	);
	if (options.keepOpen) {
		return db;
	}
	db.close();
	return undefined;
}

describe("read-only SQLite access on WAL databases", () => {
	it("detects cleanly closed WAL databases and leaves active or rollback DBs alone", async () => {
		await withTempWorkspace(({ dir }) => {
			const closedWal = path.join(dir, "closed wal #1.db");
			createConversationDb(closedWal, { wal: true });
			assert.equal(fs.existsSync(`${closedWal}-wal`), false);
			assert.equal(fs.existsSync(`${closedWal}-shm`), false);
			assert.equal(isWalDatabaseWithoutWalFile(closedWal), true);

			// Stale -shm without -wal also fails read-only open under Bun and must use immutable mode.
			fs.writeFileSync(`${closedWal}-shm`, Buffer.alloc(16));
			assert.equal(isWalDatabaseWithoutWalFile(closedWal), true);
			fs.unlinkSync(`${closedWal}-shm`);

			const activeWal = path.join(dir, "active.db");
			const writer = createConversationDb(activeWal, { wal: true, keepOpen: true });
			try {
				assert.equal(fs.existsSync(`${activeWal}-wal`), true);
				assert.equal(isWalDatabaseWithoutWalFile(activeWal), false);
			} finally {
				writer?.close();
			}

			const rollbackDb = path.join(dir, "rollback.db");
			createConversationDb(rollbackDb, { wal: false });
			assert.equal(isWalDatabaseWithoutWalFile(rollbackDb), false);

			const nonSqlite = path.join(dir, "plain.db");
			fs.writeFileSync(nonSqlite, "not a sqlite database file");
			assert.equal(isWalDatabaseWithoutWalFile(nonSqlite), false);
			assert.equal(isWalDatabaseWithoutWalFile(path.join(dir, "missing.db")), false);
		});
	});

	it("opens a cleanly closed WAL database with special characters without creating sidecars", async () => {
		await withTempWorkspace(({ dir }) => {
			// "#", "%" and spaces need escaping in the file URI everywhere; Windows allows no "?" in a file name.
			const questionMark = process.platform === "win32" ? "" : "?";
			const dbPath = path.join(dir, `conv #1 with 100% spaces${questionMark}.db`);
			createConversationDb(dbPath, { wal: true });
			assert.match(toImmutableReadOnlySqliteUri(dbPath), /\?mode=ro&immutable=1$/);

			const db = openSqliteReadOnly({ DatabaseSync }, dbPath, 200);
			try {
				const row = db.prepare("SELECT COUNT(*) AS total FROM steps").get();
				assert.equal(row?.total, 2);
			} finally {
				db.close();
			}

			assert.equal(fs.existsSync(`${dbPath}-wal`), false);
			assert.equal(fs.existsSync(`${dbPath}-shm`), false);
		});
	});

	it("keeps live WAL visibility when a writer holds uncheckpointed changes", async () => {
		await withTempWorkspace(({ dir }) => {
			const dbPath = path.join(dir, "live.db");
			const writer = createConversationDb(dbPath, { wal: true, keepOpen: true });
			assert.ok(writer);
			try {
				writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
				writer.prepare("INSERT INTO steps (idx, step_type, status) VALUES (2, 101, 3)").run();

				const reader = openSqliteReadOnly({ DatabaseSync }, dbPath, 200);
				try {
					const row = reader.prepare("SELECT MAX(idx) AS maxIdx FROM steps").get();
					assert.equal(row?.maxIdx, 2);
				} finally {
					reader.close();
				}
			} finally {
				writer.close();
			}
		});
	});

	it("captures checkpoints, checks resume state, and inspects outcomes on closed WAL DBs", async () => {
		await withTempWorkspace(async ({ config, convDir }) => {
			const sessionId = "11111111-2222-3333-4444-555555555555";
			const dbPath = path.join(convDir, `${sessionId}.db`);
			createConversationDb(dbPath, { wal: true });

			const saved = await captureSqliteCheckpoint(config, sessionId);
			assert.ok(saved);
			assert.equal(saved.steps, 2);
			assert.equal(saved.generations, 1);
			assert.equal(saved.executions, 1);
			assert.equal(fs.existsSync(`${dbPath}-wal`), false);
			assert.equal(fs.existsSync(`${dbPath}-shm`), false);

			// Background wake-up (SYSTEM_MESSAGE 101 + PLANNER_RESPONSE 15), then clean close.
			const writer1 = new DatabaseSync(dbPath);
			writer1
				.prepare("INSERT INTO steps (idx, step_type, status) VALUES (2, 101, 3), (3, 15, 3)")
				.run();
			writer1.close();
			assert.equal(fs.existsSync(`${dbPath}-wal`), false);

			const afterBg = await captureSqliteCheckpoint(config, sessionId);
			assert.ok(afterBg);
			assert.equal(afterBg.steps, 4);
			assert.equal(
				await checkAgyConversationSinceAnchor(config, sessionId, saved, afterBg),
				"continued",
			);
			assert.equal(snapshotTurnStepWatermark(config, sessionId), 3);
			assert.equal(fs.existsSync(`${dbPath}-wal`), false);
			assert.equal(fs.existsSync(`${dbPath}-shm`), false);

			// Additional client prompt (USER_INPUT 14) + error step (17), then clean close.
			const writer2 = new DatabaseSync(dbPath);
			writer2
				.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (4, 14, 3, NULL), (5, 17, 3, ?)")
				.run(Buffer.from("RESOURCE_EXHAUSTED (code 429): quota exhausted"));
			writer2.close();
			assert.equal(fs.existsSync(`${dbPath}-wal`), false);

			const afterPrompt = await captureSqliteCheckpoint(config, sessionId);
			assert.ok(afterPrompt);
			assert.equal(
				await checkAgyConversationSinceAnchor(config, sessionId, saved, afterPrompt),
				"prompted",
			);
			const outcome = inspectAntigravityTurnOutcome({
				config,
				sessionId,
				startStepIdx: 3,
				stopReason: "end_turn",
			});
			assert.equal(outcome?.kind, "quota");
			assert.equal(fs.existsSync(`${dbPath}-wal`), false);
			assert.equal(fs.existsSync(`${dbPath}-shm`), false);
		});
	});
});
