/** Resolves a Claude session to a Codex project only through an explicit, revalidated local link. */
import type { CodexProjects } from "../vendor/codex/src/codex-projects.ts";
import type { HostStore } from "./host-store.ts";

export const CLAUDE_THREAD_PREFIX = "claude:";

/** Boards created by Claude use a prefixed thread identity so they never collide with Codex chat IDs. */
export function claudeThreadId(sessionId: string): string {
	return `${CLAUDE_THREAD_PREFIX}${sessionId}`;
}

/**
 * Codex projects stay the only project identities. A Claude board belongs to a project only when its
 * recorded root has an explicit link whose project still exists in the Codex registry; otherwise it has none,
 * so project and "all projects except" instructions never widen to it implicitly.
 */
export function claudeProjects(codex: CodexProjects, store: HostStore): CodexProjects {
	return {
		list: () => codex.list(),
		forThread(thread) {
			if (!thread.startsWith(CLAUDE_THREAD_PREFIX)) return codex.forThread(thread);
			const root = store.rootForThread(thread);
			const linked = root ? store.linkedProject(root) : undefined;
			if (!linked) return undefined;
			return codex.list().some(({ id }) => id === linked) ? linked : undefined;
		},
	};
}
