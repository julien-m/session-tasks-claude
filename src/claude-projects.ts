/** Resolves Claude sessions through registered project roots and revalidated local links. */
import type { CodexProjects, LocalCodexProjects } from "../vendor/codex/src/codex-projects.ts";
import type { HostStore } from "./host-store.ts";

export const CLAUDE_THREAD_PREFIX = "claude:";

/** Boards created by Claude use a prefixed thread identity so they never collide with Codex chat IDs. */
export function claudeThreadId(sessionId: string): string {
	return `${CLAUDE_THREAD_PREFIX}${sessionId}`;
}

/** Uses the registered root first and a live manual link for ambiguous or unregistered folders. */
export function projectForClaudeRoot(
	codex: LocalCodexProjects,
	store: HostStore,
	root: string,
): string | undefined {
	const candidates = codex.projectsForRoot(root);
	if (!candidates) return undefined;
	if (candidates.length === 1) return candidates[0]?.id;
	const linked = store.linkedProject(root);
	if (!linked) return undefined;
	const allowed = candidates.length ? candidates : codex.list();
	return allowed.some(({ id }) => id === linked) ? linked : undefined;
}

/** Resolves recorded Claude folders and delegates native Codex identities to the shared registry. */
export function claudeProjects(codex: LocalCodexProjects, store: HostStore): CodexProjects {
	return {
		list: () => codex.list(),
		forThread(thread) {
			if (!thread.startsWith(CLAUDE_THREAD_PREFIX)) return codex.forThread(thread);
			const root = store.rootForThread(thread);
			return root ? projectForClaudeRoot(codex, store, root) : undefined;
		},
	};
}
