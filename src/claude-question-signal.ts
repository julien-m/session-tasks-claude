/** Sends one-way validation signals to the Claude Code session that launched this MCP connection. */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { startQuestionSignals } from "../vendor/codex/src/question-signal.ts";
import { questionSignalReview } from "../vendor/codex/src/questions-contract.ts";
import { claudeThreadId } from "./claude-projects.ts";
import type { ClaudeRuntime } from "./claude-runtime.ts";
import { TOOL_PREFIX } from "./claude-surface.ts";

export function nativeClaudeScope(runtime: ClaudeRuntime): string | undefined {
	// Claude supplies this identifier separately to each session's stdio server.
	const session = z.uuid().safeParse(process.env.CLAUDE_CODE_SESSION_ID);
	return session.success ? runtime.service.bind(claudeThreadId(session.data)) : undefined;
}

export function registerQuestionChannel(server: McpServer, runtime: ClaudeRuntime, scope?: string): void {
	if (!scope || process.env.SESSION_TASKS_CLAUDE_CHANNEL !== "1") return;
	server.server.registerCapabilities({ experimental: { "claude/channel": {} } });
	const content = questionSignalReview(scope).replace(
		/session_tasks_question_(pending|ack)/g,
		(name) => `${TOOL_PREFIX}${name}`,
	);
	const stop = startQuestionSignals(runtime.database, { host: "claude", scope }, async () => {
		await server.server.notification({ method: "notifications/claude/channel", params: { content } });
		return true;
	});
	server.server.onclose = stop;
}
