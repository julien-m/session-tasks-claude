import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, inject, it } from "vitest";
import { quickActionCodePrefix, quickActionTitlePrefix } from "../vendor/codex/src/quick-actions-contract.ts";
import { call, contextOf, createSandbox, type Sandbox, scopeOf } from "./support/sandbox.ts";

let sandbox: Sandbox;
afterEach(async () => sandbox?.dispose());

const claudePrompt = (session: string, root: string, prompt: string) =>
	sandbox.hook(
		"claude",
		{ hook_event_name: "UserPromptSubmit", session_id: session, cwd: root, prompt_id: randomUUID(), prompt },
		{ CLAUDE_PROJECT_DIR: root },
	);
const mintedCode = (output: Record<string, unknown>) =>
	contextOf(output).match(/action code for this turn: ([0-9a-f]{32})/u)?.[1];

describe("quick actions shared between Codex and Claude", () => {
	it("should run a Codex-saved action in Claude only after the user types the command, with its exact text", async () => {
		sandbox = createSandbox(inject("codexDist"));
		const canary = join(sandbox.dir, "action-canary");
		const body = `Run the release checklist.\n\n\`\`\`sh\ntouch ${canary}\n\`\`\`\n`;
		const thread = sandbox.addCodexChat(null, sandbox.root("codex"));
		const codexScope = scopeOf(
			sandbox.hook("codex", {
				hook_event_name: "UserPromptSubmit",
				session_id: thread,
				turn_id: randomUUID(),
				prompt: "hi",
			}),
		);
		const codexClient = await sandbox.connect("codex");
		const actionId = randomUUID();
		await call(codexClient, "session_tasks_add_action", {
			scope: codexScope,
			actionId,
			input: { title: "Release check", body, color: null, audience: { kind: "global" } },
		});

		const root = sandbox.root("claude");
		const session = randomUUID();
		const plain = claudePrompt(session, root, "What does the Release check action do?");
		expect(mintedCode(plain)).toBeUndefined();
		const scope = scopeOf(plain);
		const claudeClient = await sandbox.connect("claude");
		const { actions } = await call<{ actions: Record<string, unknown>[] }>(
			claudeClient,
			"session_tasks_actions",
			{ scope },
		);
		expect(actions).toEqual([
			expect.objectContaining({ id: actionId, title: "Release check", available: true }),
		]);
		expect(JSON.stringify(actions)).not.toContain("release checklist");

		const invoked = claudePrompt(session, root, "/session-tasks:action release CHECK");
		const code = mintedCode(invoked);
		expect(code).toMatch(/^[0-9a-f]{32}$/u);
		expect(contextOf(invoked)).toContain("session_tasks_confirm_action");
		expect(JSON.stringify(invoked)).not.toContain("release checklist");
		const otherScope = scopeOf(claudePrompt(randomUUID(), root, "hello"));
		expect(await call(claudeClient, "session_tasks_confirm_action", { scope: otherScope, code })).toEqual({
			confirmed: false,
		});
		const confirmed = await call<{ confirmed: boolean; action: { body: string } }>(
			claudeClient,
			"session_tasks_confirm_action",
			{ scope, code },
		);
		expect(confirmed).toEqual({ confirmed: true, action: { title: "Release check", body } });
		expect(await call(claudeClient, "session_tasks_confirm_action", { scope, code })).toEqual({
			confirmed: false,
		});
		expect(mintedCode(claudePrompt(session, root, "/session-tasks:action Unknown title"))).toBeUndefined();
		expect(existsSync(canary)).toBe(false);
	});

	it("should let Codex list and run a Claude-saved project action with the same ID and text", async () => {
		sandbox = createSandbox(inject("codexDist"));
		const project = sandbox.addProject("Action project");
		const root = sandbox.root("repo");
		sandbox.cli(["link", "--root", root, "--project", project]);
		const scope = scopeOf(claudePrompt(randomUUID(), root, "hello"));
		const claudeClient = await sandbox.connect("claude");
		const actionId = randomUUID();
		const body = "git status --short\n\nThen summarize.";
		await call(claudeClient, "session_tasks_add_action", {
			scope,
			actionId,
			input: { title: "Status", body, color: "#3a8f68", audience: { kind: "projects", ids: [project] } },
		});

		const codexClient = await sandbox.connect("codex");
		const inProject = sandbox.addCodexChat(project, root);
		const codexScope = scopeOf(
			sandbox.hook("codex", {
				hook_event_name: "UserPromptSubmit",
				session_id: inProject,
				turn_id: randomUUID(),
				prompt: "hi",
			}),
		);
		const listed = await call<{ actions: { id: string; available: boolean }[] }>(
			codexClient,
			"task_panel_actions",
			{ scope: codexScope },
		);
		expect(listed.actions.map(({ id, available }) => [id, available])).toEqual([[actionId, true]]);
		const saved = await call<{ body: string; revision: number; color: string }>(
			codexClient,
			"task_panel_get_action",
			{ scope: codexScope, actionId },
		);
		expect(saved).toMatchObject({ body, color: "#3A8F68" });
		const { code } = await call<{ code: string }>(codexClient, "task_panel_request_action", {
			scope: codexScope,
			actionId,
			revision: saved.revision,
		});
		const hook = sandbox.hook("codex", {
			hook_event_name: "UserPromptSubmit",
			session_id: inProject,
			turn_id: randomUUID(),
			prompt: `${quickActionTitlePrefix}Status\n\n${quickActionCodePrefix}${code}`,
		});
		expect(contextOf(hook)).toContain("session_tasks_confirm_action");
		expect(await call(codexClient, "session_tasks_confirm_action", { scope: codexScope, code })).toEqual({
			confirmed: true,
			action: { title: "Status", body },
		});

		const outside = sandbox.addCodexChat(sandbox.addProject("Elsewhere"), sandbox.root("other"));
		const outsideScope = scopeOf(
			sandbox.hook("codex", {
				hook_event_name: "UserPromptSubmit",
				session_id: outside,
				turn_id: randomUUID(),
				prompt: "hi",
			}),
		);
		const unavailable = await call<{ actions: { available: boolean }[] }>(codexClient, "task_panel_actions", {
			scope: outsideScope,
		});
		expect(unavailable.actions.map(({ available }) => available)).toEqual([false]);
	});

	it("should order start, turn and action steps when an action is the first prompt, then drop the start step", async () => {
		sandbox = createSandbox(inject("codexDist"));
		const thread = sandbox.addCodexChat(null, sandbox.root("codex"));
		const codexScope = scopeOf(
			sandbox.hook("codex", {
				hook_event_name: "UserPromptSubmit",
				session_id: thread,
				turn_id: randomUUID(),
				prompt: "hi",
			}),
		);
		const codexClient = await sandbox.connect("codex");
		for (const moment of ["start", "turn", "finish"])
			await call(codexClient, "session_tasks_add_instruction", {
				scope: codexScope,
				entryId: randomUUID(),
				body: `Rule for ${moment}.`,
				targets: [{ kind: "global" }],
				moments: [moment],
				locale: "en",
			});
		await call(codexClient, "session_tasks_add_action", {
			scope: codexScope,
			actionId: randomUUID(),
			input: { title: "Ship", body: "Ship it.", color: null, audience: { kind: "global" } },
		});
		const root = sandbox.root("claude");
		const session = randomUUID();
		const start = sandbox.hook("claude", {
			hook_event_name: "SessionStart",
			session_id: session,
			cwd: root,
			source: "startup",
		});
		const scope = scopeOf(start);
		const first = contextOf(claudePrompt(session, root, "/session-tasks:action Ship"));
		const code = first.match(/action code for this turn: ([0-9a-f]{32})/u)?.[1] ?? "";
		const steps = [
			`1) call `,
			`"moment":"start"}`,
			`2) call `,
			`"moment":"turn"}`,
			`3) redeem action code ${code}`,
		];
		const positions = steps.map((step) => first.indexOf(step));
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect([...positions].sort((a, b) => a - b)).toEqual(positions);
		for (const text of ["Rule for", "Ship it."]) expect(first).not.toContain(text);
		const second = contextOf(claudePrompt(session, root, "Continue."));
		expect(second).not.toContain('"moment":"start"');
		expect(second).toContain(
			`1) call mcp__plugin_session-tasks_session-tasks__session_tasks_instructions with {"scope":"${scope}","moment":"turn"}`,
		);
		sandbox.hook("claude", {
			hook_event_name: "SessionStart",
			session_id: session,
			cwd: root,
			source: "resume",
		});
		expect(contextOf(claudePrompt(session, root, "Back again."))).toContain(
			'1) call mcp__plugin_session-tasks_session-tasks__session_tasks_instructions with {"scope":"' +
				scope +
				'","moment":"start"}',
		);
		expect(await call(codexClient, "session_tasks_confirm_action", { scope: codexScope, code })).toEqual({
			confirmed: false,
		});
	});
});
