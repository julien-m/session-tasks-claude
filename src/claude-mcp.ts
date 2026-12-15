/** Builds the Claude MCP catalog from the vendored Codex adapter, keeping only host-independent agent tools. */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { id } from "../vendor/codex/src/contract.ts";
import { createTaskMcp } from "../vendor/codex/src/mcp-tools.ts";
import { questionAuthoring, questionAutoAuthoring } from "../vendor/codex/src/questions-contract.ts";
import { nativeClaudeScope, registerQuestionChannel } from "./claude-question-signal.ts";
import { registerQuestions } from "./claude-questions.ts";
import type { ClaudeRuntime } from "./claude-runtime.ts";
import { ALWAYS_LOADED_TOOLS, SHARED_AGENT_TOOLS } from "./claude-surface.ts";

interface Removable {
	remove(): void;
	update(updates: { _meta?: Record<string, unknown>; description?: string }): void;
	_meta?: Record<string, unknown>;
}
/** The SDK keeps registrations in these maps; each entry exposes remove(). */
interface Registrations {
	_registeredTools: Record<string, Removable>;
	_registeredResources: Record<string, Removable>;
	_registeredResourceTemplates: Record<string, Removable>;
}

function prune(server: McpServer): void {
	const registry = server as unknown as Registrations;
	const kept = new Set<string>(SHARED_AGENT_TOOLS);
	const registered = Object.keys(registry._registeredTools);
	const missing = SHARED_AGENT_TOOLS.filter((name) => !registered.includes(name));
	// A missing shared tool means the vendored core drifted from this catalog; fail loudly instead of shrinking it.
	if (missing.length) throw new Error(`missing_shared_tools:${missing.join(",")}`);
	for (const name of registered) if (!kept.has(name)) registry._registeredTools[name]?.remove();
	// Claude Code defers MCP tools behind tool search; the per-turn workflow tools opt out (documented _meta key).
	for (const name of ALWAYS_LOADED_TOOLS) {
		const tool = registry._registeredTools[name];
		tool?.update({ _meta: { ...tool._meta, "anthropic/alwaysLoad": true } });
	}
	registry._registeredTools.session_tasks_question_add?.update({
		description: `Before asking any question that needs a user answer, save it in this chat. Reuse its UUID on retry. Options can be empty for free text. Otherwise include a one-based recommended option and why. Present it in chat or open its native form with session_tasks_questions. Tell the user they can reopen it with /session-tasks:questions. ${questionAuthoring} ${questionAutoAuthoring}`,
	});
	for (const entry of Object.values(registry._registeredResources)) entry.remove();
	for (const entry of Object.values(registry._registeredResourceTemplates)) entry.remove();
}

export function createClaudeMcp(runtime: ClaudeRuntime, version: string): McpServer {
	const owner = nativeClaudeScope(runtime);
	const server = createTaskMcp(runtime.service, "", version, runtime.actions, {
		...(owner ? { boundScope: owner } : {}),
	});
	prune(server);
	registerQuestions(server, runtime.service.questions);
	registerQuestionChannel(server, runtime, owner);
	server.registerTool(
		"session_tasks_actions",
		{
			description:
				"List the saved Session Tasks quick actions for this exact chat: ID, title, revision, color, audience and availability. Text is not returned. Listing never runs an action; a saved action runs only when the user types /session-tasks:action.",
			inputSchema: z.object({ scope: id }),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		},
		({ scope }) => {
			try {
				const actions = runtime.actions.list(scope).map(({ body: _body, ...action }) => action);
				return {
					content: [{ type: "text", text: JSON.stringify({ actions }) }],
					structuredContent: { actions },
				};
			} catch (error) {
				const code = error instanceof Error ? error.message : "internal_error";
				return { content: [{ type: "text", text: JSON.stringify({ error: code }) }], isError: true };
			}
		},
	);
	return server;
}
