/** Opens the shared Session Tasks database with Claude host adapters; one instance per hook run or MCP process. */
import type { DatabaseSync } from "node:sqlite";
import {
	type CodexProjects,
	type LocalCodexProjects,
	localCodexProjects,
} from "../vendor/codex/src/codex-projects.ts";
import { QuickActions } from "../vendor/codex/src/quick-actions.ts";
import { openDatabase, TaskRepository } from "../vendor/codex/src/repository.ts";
import { databasePath } from "../vendor/codex/src/runtime.ts";
import { TaskService } from "../vendor/codex/src/task-service.ts";
import { claudeProjects } from "./claude-projects.ts";
import { type HostStore, hostStorePath, openHostStore } from "./host-store.ts";
import { assertSupportedSchema } from "./schema-guard.ts";

export interface ClaudeRuntime {
	readonly database: DatabaseSync;
	readonly service: TaskService;
	readonly actions: QuickActions;
	readonly store: HostStore;
	readonly projects: CodexProjects;
	readonly codexProjects: LocalCodexProjects;
	close(): void;
}

/** Uses the same database path rules as Codex (SESSION_TASKS_DB or the Application Support default). */
export function openClaudeRuntime(now: () => number = Date.now): ClaudeRuntime {
	const path = databasePath();
	assertSupportedSchema(path);
	const database = openDatabase(path);
	const store = openHostStore(hostStorePath(path));
	const codexProjects = localCodexProjects();
	const projects = claudeProjects(codexProjects, store);
	const tasks = new TaskRepository(database);
	return {
		database,
		service: new TaskService(tasks, now, projects),
		actions: new QuickActions(database, tasks, projects, now),
		store,
		projects,
		codexProjects,
		close() {
			store.close();
			database.close();
		},
	};
}
