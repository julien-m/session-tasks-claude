/**
 * User-run command line for the explicit Claude root -> Codex project association.
 * Usage: node dist/session-tasks.mjs <links|link --project <id>|unlink|suggest|doctor> [--root <dir>]
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { localCodexProjects } from "../vendor/codex/src/codex-projects.ts";
import { instructionProjectId } from "../vendor/codex/src/contract.ts";
import { databasePath } from "../vendor/codex/src/runtime.ts";
import { projectForClaudeRoot } from "./claude-projects.ts";
import { hostStorePath, normalizeRoot, openHostStore } from "./host-store.ts";
import { SUPPORTED_SCHEMA_VERSION } from "./schema-guard.ts";

function option(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : undefined;
}

const codexState = () => join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "state_5.sqlite");

/** Projects whose Codex chats ran in exactly this root; a proposal only, never applied automatically. */
function suggestions(root: string): { id: string; name: string; chats: number }[] {
	if (!existsSync(codexState())) return [];
	const db = new DatabaseSync(codexState(), { readOnly: true });
	try {
		const rows = db
			.prepare(`SELECT p.id AS id, p.name AS name, t.cwd AS cwd, COUNT(*) AS chats
				FROM threads t JOIN projects p ON p.id=t.project_id GROUP BY p.id, t.cwd`)
			.all() as { id: string; name: string; cwd: string; chats: number }[];
		return rows
			.filter((row) => normalizeRoot(row.cwd) === root)
			.map(({ id, name, chats }) => ({ id, name, chats: Number(chats) }));
	} finally {
		db.close();
	}
}

export function runCli(args: string[], now = Date.now()): { exitCode: number; output: object } {
	const [command = "doctor"] = args;
	const root = normalizeRoot(option(args, "--root") ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
	const database = databasePath();
	const store = openHostStore(hostStorePath(database));
	const codex = localCodexProjects();
	try {
		switch (command) {
			case "links":
				return { exitCode: 0, output: { links: store.links() } };
			case "link": {
				const parsed = instructionProjectId.safeParse(option(args, "--project"));
				if (!parsed.success) return { exitCode: 2, output: { error: "invalid_project_id" } };
				const project = codex.list().find(({ id }) => id === parsed.data);
				if (!project)
					return { exitCode: 3, output: { error: "unknown_codex_project", projectId: parsed.data } };
				return {
					exitCode: 0,
					output: { linked: store.link(root, project.id, now), projectName: project.name },
				};
			}
			case "unlink":
				return { exitCode: 0, output: { root, unlinked: store.unlink(root) } };
			case "suggest": {
				const registered = codex.projectsForRoot(root);
				const counts = new Map(
					registered?.length ? codex.list().map(({ id, chatCount }) => [id, chatCount]) : [],
				);
				return {
					exitCode: 0,
					output: {
						root,
						candidates: registered?.length
							? registered.map(({ id, name }) => ({ id, name, chats: counts.get(id) ?? 0 }))
							: registered
								? suggestions(root)
								: [],
						linked: store.linkedProject(root) ?? null,
						resolvedProject: projectForClaudeRoot(codex, store, root) ?? null,
					},
				};
			}
			case "doctor": {
				let schemaVersion: number | null = null;
				if (existsSync(database)) {
					const db = new DatabaseSync(database, { readOnly: true });
					try {
						schemaVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version);
					} finally {
						db.close();
					}
				}
				const linked = store.linkedProject(root);
				const projects = codex.list();
				return {
					exitCode: 0,
					output: {
						database,
						databaseExists: existsSync(database),
						schemaVersion,
						supportedSchemaVersion: SUPPORTED_SCHEMA_VERSION,
						hostStore: hostStorePath(database),
						codexState: codexState(),
						codexProjects: projects.length,
						root,
						linkedProject: linked ?? null,
						linkValid: linked ? projects.some(({ id }) => id === linked) : null,
						resolvedProject: projectForClaudeRoot(codex, store, root) ?? null,
					},
				};
			}
			default:
				return { exitCode: 2, output: { error: "unknown_command", command } };
		}
	} finally {
		store.close();
	}
}

if (process.argv[1]?.endsWith("/session-tasks.mjs")) {
	const { exitCode, output } = runCli(process.argv.slice(2));
	process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
	process.exitCode = exitCode;
}
