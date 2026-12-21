/**
 * Bridge for the Session Tasks side pane of Claude Desktop.
 * Usage:
 *   node dist/session-tasks-panel.mjs snapshot <session-id> [question-id]
 *   node dist/session-tasks-panel.mjs call <session-id> <task_panel_tool>   (JSON arguments on stdin)
 * `call` runs the Codex panel's own operations (the vendored task_panel_* tools) against
 * this Claude chat's board, so a click does exactly what the same click does in Codex.
 * Prints one JSON object.
 */
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createTaskMcp } from "../vendor/codex/src/mcp-tools.ts";
import type { QuestionDetail, QuestionSummary } from "../vendor/codex/src/questions-contract.ts";
import type { BoardList } from "../vendor/codex/src/repository.ts";
import { claudeThreadId } from "./claude-projects.ts";
import type { ClaudeRuntime } from "./claude-runtime.ts";

export interface PanelSnapshot {
	scope: string;
	tasks: BoardList["tasks"];
	counts: BoardList["counts"];
	questions: QuestionSummary[];
	pendingQuestions: number;
	question: QuestionDetail | null;
	instructions: ReturnType<ClaudeRuntime["service"]["listInstructionLibrary"]>;
	instructionProject: string | null;
	projects: ReturnType<ClaudeRuntime["service"]["listInstructionProjects"]>;
	actions: ReturnType<ClaudeRuntime["actions"]["list"]>;
	note: { revision: number; body: string };
	autoValidation: boolean;
	version?: string;
}

/** Reads the chat's board: tasks, questions, one question's detail, instructions, actions and note. */
export function panelSnapshot(runtime: ClaudeRuntime, sessionId: string, questionId?: string): PanelSnapshot {
	const scope = runtime.service.bind(claudeThreadId(sessionId));
	const board = runtime.service.list(scope, 0, "all");
	const questions = runtime.service.questions;
	const page = questions.list(scope, "pending", Number.MAX_SAFE_INTEGER);
	const answered = questions.list(scope, "validated", Number.MAX_SAFE_INTEGER);
	const selected = questionId ?? page.items.at(-1)?.id;
	return {
		scope,
		tasks: board.tasks,
		counts: board.counts,
		questions: [...page.items, ...answered.items].sort((a, b) => b.position - a.position),
		pendingQuestions: page.pending,
		question: selected ? questions.get(scope, selected) : null,
		instructions: runtime.service.listInstructionLibrary(scope),
		instructionProject: runtime.service.instructionProjectForScope(scope) ?? null,
		projects: runtime.service.listInstructionProjects(scope),
		actions: runtime.actions.list(scope),
		note: runtime.service.readNote(scope),
		autoValidation: questions.autoValidationEnabled(scope),
	};
}

function errorCode(content: Record<string, unknown> | undefined, text: string | undefined): string {
	if (typeof content?.error === "string") return content.error;
	try {
		const parsed = JSON.parse(text ?? "") as { error?: unknown };
		if (typeof parsed.error === "string") return parsed.error;
	} catch {}
	return text?.slice(0, 200) || "panel_call_failed";
}

/** Runs one Codex panel operation on this chat's board; the scope always comes from the session. */
export async function panelCall(
	runtime: ClaudeRuntime,
	sessionId: string,
	tool: string,
	args: Record<string, unknown>,
	version: string,
): Promise<object> {
	if (!/^task_panel_[a-z_]+$/u.test(tool)) throw new Error("unknown_panel_tool");
	const scope = runtime.service.bind(claudeThreadId(sessionId));
	const server = createTaskMcp(runtime.service, "", version, runtime.actions, { boundScope: scope });
	const client = new Client({ name: "session-tasks-claude-panel", version });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try {
		const result = await client.callTool({ name: tool, arguments: { ...args, scope } });
		const content = result.structuredContent as Record<string, unknown> | undefined;
		if (result.isError) {
			const text = (result.content as Array<{ type: string; text?: string }> | undefined)?.find(
				(item) => item.type === "text",
			)?.text;
			throw new Error(errorCode(content, text));
		}
		return content ?? {};
	} finally {
		await client.close();
		await server.close();
	}
}

export async function runPanelCli(
	args: string[],
	open: () => ClaudeRuntime,
	input: string,
	version: string,
): Promise<{ exitCode: number; output: object }> {
	const [command, sessionId, extra] = args;
	if (!sessionId || (command !== "snapshot" && (command !== "call" || !extra)))
		return { exitCode: 2, output: { error: "usage" } };
	const runtime = open();
	try {
		if (command === "snapshot")
			return { exitCode: 0, output: { ...panelSnapshot(runtime, sessionId, extra), version } };
		const parsed = input.trim() ? (JSON.parse(input) as unknown) : {};
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			return { exitCode: 2, output: { error: "invalid_arguments" } };
		return {
			exitCode: 0,
			output: await panelCall(
				runtime,
				sessionId,
				extra as string,
				parsed as Record<string, unknown>,
				version,
			),
		};
	} catch (error) {
		return { exitCode: 1, output: { error: error instanceof Error ? error.message : String(error) } };
	} finally {
		runtime.close();
	}
}
