/** Claude host metadata kept beside the shared Session Tasks database: session roots and explicit project links. */
import { mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface ProjectLink {
	root: string;
	projectId: string;
	linkedAt: number;
}

/** Narrow contract used by the project resolver, the hook and the CLI. */
export interface HostStore {
	recordSession(threadId: string, root: string, now: number): void;
	rootForThread(threadId: string): string | undefined;
	link(root: string, projectId: string, now: number): ProjectLink;
	unlink(root: string): boolean;
	linkedProject(root: string): string | undefined;
	links(): ProjectLink[];
	/** Remembers that SessionStart announced start instructions until the first prompt of the session consumes it. */
	markStartPending(threadId: string, now: number): void;
	takeStartPending(threadId: string): boolean;
	close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS claude_session (
  thread_id TEXT NOT NULL PRIMARY KEY CHECK(length(CAST(thread_id AS BLOB)) BETWEEN 1 AND 256),
  root TEXT NOT NULL CHECK(length(root) BETWEEN 1 AND 4096),
  seen_at INTEGER NOT NULL CHECK(seen_at >= 0)
) STRICT;
CREATE TABLE IF NOT EXISTS project_link (
  root TEXT NOT NULL PRIMARY KEY CHECK(length(root) BETWEEN 1 AND 4096),
  project_id TEXT NOT NULL CHECK(length(project_id)=36),
  linked_at INTEGER NOT NULL CHECK(linked_at >= 0)
) STRICT;
CREATE TABLE IF NOT EXISTS start_pending (
  thread_id TEXT NOT NULL PRIMARY KEY CHECK(length(CAST(thread_id AS BLOB)) BETWEEN 1 AND 256),
  marked_at INTEGER NOT NULL CHECK(marked_at >= 0)
) STRICT;`;

/** The sidecar lives next to the shared database unless SESSION_TASKS_CLAUDE_HOST_DB names another absolute path. */
export function hostStorePath(
	databasePath: string,
	override = process.env.SESSION_TASKS_CLAUDE_HOST_DB,
): string {
	const path = override ?? join(dirname(databasePath), "claude-host.sqlite3");
	if (!isAbsolute(path)) throw new Error("invalid_host_store_path");
	return path;
}

/** Resolves symlinks so /tmp and /private/tmp, or a linked checkout, name the same root. */
export function normalizeRoot(path: string): string {
	const absolute = resolve(path);
	try {
		return realpathSync(absolute);
	} catch {
		return absolute;
	}
}

export function openHostStore(path: string): HostStore {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const db = new DatabaseSync(path);
	db.exec("PRAGMA busy_timeout=2500; PRAGMA journal_mode=WAL;");
	db.exec(SCHEMA);
	return {
		recordSession(threadId, root, now) {
			db.prepare(`INSERT INTO claude_session VALUES (?,?,?)
				ON CONFLICT(thread_id) DO UPDATE SET root=excluded.root, seen_at=excluded.seen_at`).run(
				threadId,
				normalizeRoot(root),
				now,
			);
		},
		rootForThread(threadId) {
			const row = db.prepare("SELECT root FROM claude_session WHERE thread_id=?").get(threadId);
			return typeof row?.root === "string" ? row.root : undefined;
		},
		link(root, projectId, now) {
			const normalized = normalizeRoot(root);
			db.prepare(`INSERT INTO project_link VALUES (?,?,?)
				ON CONFLICT(root) DO UPDATE SET project_id=excluded.project_id, linked_at=excluded.linked_at`).run(
				normalized,
				projectId,
				now,
			);
			return { root: normalized, projectId, linkedAt: now };
		},
		unlink(root) {
			return db.prepare("DELETE FROM project_link WHERE root=?").run(normalizeRoot(root)).changes === 1;
		},
		linkedProject(root) {
			const row = db.prepare("SELECT project_id FROM project_link WHERE root=?").get(normalizeRoot(root));
			return typeof row?.project_id === "string" ? row.project_id : undefined;
		},
		links() {
			return db
				.prepare(
					"SELECT root, project_id AS projectId, linked_at AS linkedAt FROM project_link ORDER BY root",
				)
				.all() as unknown as ProjectLink[];
		},
		markStartPending(threadId, now) {
			db.prepare(`INSERT INTO start_pending VALUES (?,?)
				ON CONFLICT(thread_id) DO UPDATE SET marked_at=excluded.marked_at`).run(threadId, now);
		},
		takeStartPending(threadId) {
			return db.prepare("DELETE FROM start_pending WHERE thread_id=?").run(threadId).changes === 1;
		},
		close() {
			db.close();
		},
	};
}
