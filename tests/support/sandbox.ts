/** Disposable shared database, Codex registry fixture and real entry points for both hosts. */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { DEFAULT_DB_PATH } from "../../vendor/codex/src/runtime.ts";

export const pluginRoot = new URL("../..", import.meta.url).pathname;
export const claudeEntry = {
	hook: join(pluginRoot, "dist", "claude-hook.mjs"),
	mcp: join(pluginRoot, "dist", "claude-mcp.mjs"),
	cli: join(pluginRoot, "dist", "session-tasks.mjs"),
};
export type Host = "codex" | "claude";

export interface Sandbox {
	dir: string;
	env: Record<string, string>;
	database: string;
	addProject(name: string): string;
	declareRoot(projectId: string, root: string, position?: number): void;
	addCodexChat(projectId: string | null, cwd: string): string;
	root(name: string): string;
	hook(host: Host, input: object, extra?: Record<string, string>): Record<string, unknown>;
	cli(args: string[]): { exitCode: number; output: Record<string, unknown> };
	connect(host: Host, options?: ConstructorParameters<typeof Client>[1]): Promise<Client>;
	query<T>(sql: string, ...params: (string | number)[]): T[];
	dispose(): Promise<void>;
}

/** Every writing test runs here; the production database path is refused outright. */
export function createSandbox(codexDist: string): Sandbox {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "session-tasks-claude-")));
	const database = join(dir, "shared", "tasks.sqlite3");
	if (database === DEFAULT_DB_PATH) throw new Error("refusing_production_database");
	const codexHome = join(dir, "codex-home");
	mkdirSync(codexHome, { recursive: true });
	const registry = new DatabaseSync(join(codexHome, "state_5.sqlite"));
	registry.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}', position INTEGER NOT NULL);
		CREATE TABLE project_roots (project_id TEXT NOT NULL REFERENCES projects(id), path TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(project_id, position));
		CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT NOT NULL, project_id TEXT REFERENCES projects(id));`);
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: process.env.HOME ?? dir,
		SESSION_TASKS_DB: database,
		CODEX_HOME: codexHome,
		// The pinned Codex server reformulates text with the Codex CLI in the background; keep tests offline.
		SESSION_TASKS_CODEX_CLI: "/usr/bin/false",
	};
	const clients: Client[] = [];
	let position = 0;
	return {
		dir,
		env,
		database,
		addProject(name) {
			const id = randomUUID();
			registry.prepare("INSERT INTO projects(id,name,position) VALUES (?,?,?)").run(id, name, ++position);
			return id;
		},
		declareRoot(projectId, root, position = 0) {
			registry.prepare("INSERT INTO project_roots VALUES (?, ?, ?)").run(projectId, root, position);
		},
		addCodexChat(projectId, cwd) {
			const id = randomUUID();
			registry.prepare("INSERT INTO threads(id,cwd,project_id) VALUES (?,?,?)").run(id, cwd, projectId);
			return id;
		},
		root(name) {
			const path = join(dir, "roots", name);
			mkdirSync(path, { recursive: true });
			return path;
		},
		hook(host, input, extra = {}) {
			const entry = host === "codex" ? join(codexDist, "hook.mjs") : claudeEntry.hook;
			const output = execFileSync(process.execPath, [entry], {
				input: JSON.stringify(input),
				env: { ...env, ...extra },
				encoding: "utf8",
				timeout: 10000,
			});
			return JSON.parse(output) as Record<string, unknown>;
		},
		cli(args) {
			try {
				const output = execFileSync(process.execPath, [claudeEntry.cli, ...args], { env, encoding: "utf8" });
				return { exitCode: 0, output: JSON.parse(output) };
			} catch (error) {
				const failed = error as { status: number; stdout: string };
				return { exitCode: failed.status, output: JSON.parse(failed.stdout) };
			}
		},
		async connect(host, options) {
			const entry = host === "codex" ? join(codexDist, "stdio-server.mjs") : claudeEntry.mcp;
			const client = new Client({ name: `session-tasks-${host}-test`, version: "0.0.0" }, options);
			await client.connect(
				new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "pipe" }),
			);
			clients.push(client);
			return client;
		},
		query<T>(sql: string, ...params: (string | number)[]): T[] {
			const db = new DatabaseSync(database, { readOnly: true });
			try {
				return db.prepare(sql).all(...params) as T[];
			} finally {
				db.close();
			}
		},
		async dispose() {
			await Promise.all(clients.map((client) => client.close()));
			registry.close();
			// MCP children may still be closing their WAL files; retry instead of leaking the directory.
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		},
	};
}

/** Calls a tool and returns its structured result, failing on tool errors. */
export async function call<T = Record<string, unknown>>(
	client: Client,
	name: string,
	args: object,
): Promise<T> {
	const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
	if (result.isError)
		throw new Error(`${name}: ${JSON.stringify(result.structuredContent ?? result.content)}`);
	return result.structuredContent as T;
}

export function contextOf(output: Record<string, unknown>): string {
	const specific = output.hookSpecificOutput as { additionalContext?: string } | undefined;
	return specific?.additionalContext ?? "";
}

export function scopeOf(output: Record<string, unknown>): string {
	const scope = contextOf(output).match(/scope=([0-9a-f-]{36})/u)?.[1];
	if (!scope) throw new Error("hook_returned_no_scope");
	return scope;
}

/** Builds the pinned Codex commit's real entry points with its own build script, outside the Codex checkout. */
export function buildPinnedCodex(
	repository: string,
	commit: string,
	overrides: Record<string, string> = {},
): string {
	const dir = mkdtempSync(join(tmpdir(), "session-tasks-codex-"));
	execFileSync("sh", ["-c", 'git -C "$1" archive "$2" | tar -x -C "$3"', "sh", repository, commit, dir]);
	for (const [path, revision] of Object.entries(overrides)) {
		writeFileSync(join(dir, path), execFileSync("git", ["-C", repository, "show", `${revision}:${path}`]));
	}
	const dependencies = process.env.SESSION_TASKS_CODEX_TEST_DEPS ?? join(repository, "node_modules");
	execFileSync("ln", ["-s", dependencies, join(dir, "node_modules")]);
	execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: dir });
	return join(dir, "dist");
}
