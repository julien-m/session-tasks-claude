import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, inject, it } from "vitest";
import { call, contextOf, createSandbox, type Sandbox, scopeOf } from "./support/sandbox.ts";

interface Instruction {
	id: string;
	revision: number;
	body: string;
	audienceRevision: string;
	bindings: unknown[];
	moments?: string[];
}

let sandbox: Sandbox;
afterEach(async () => sandbox?.dispose());

/** A Codex chat in a project and its board scope, obtained through the real Codex prompt hook. */
function codexChat(projectId: string | null, cwd: string) {
	const thread = sandbox.addCodexChat(projectId, cwd);
	const scope = scopeOf(
		sandbox.hook("codex", {
			hook_event_name: "UserPromptSubmit",
			session_id: thread,
			turn_id: randomUUID(),
			prompt: "hello",
		}),
	);
	return { thread, scope };
}

function claudeStart(sessionId: string, root: string, source = "startup") {
	return sandbox.hook(
		"claude",
		{ hook_event_name: "SessionStart", session_id: sessionId, cwd: root, source },
		{ CLAUDE_PROJECT_DIR: root },
	);
}
function claudePrompt(
	sessionId: string,
	root: string,
	promptId: string,
	prompt = "Please continue the work.",
) {
	return sandbox.hook(
		"claude",
		{ hook_event_name: "UserPromptSubmit", session_id: sessionId, cwd: root, prompt_id: promptId, prompt },
		{ CLAUDE_PROJECT_DIR: root },
	);
}
function claudeStop(sessionId: string, root: string, promptId: string, active = false) {
	return sandbox.hook(
		"claude",
		{
			hook_event_name: "Stop",
			session_id: sessionId,
			cwd: root,
			prompt_id: promptId,
			stop_hook_active: active,
		},
		{ CLAUDE_PROJECT_DIR: root },
	);
}

describe("instructions shared between Codex and Claude", () => {
	it("should resolve a newly registered project in both hosts before any chat is assigned", async () => {
		sandbox = createSandbox(inject("codexDist"));
		const root = sandbox.root("new-project");
		const claudeSession = randomUUID();
		const scope = scopeOf(claudePrompt(claudeSession, root, randomUUID()));
		const claudeClient = await sandbox.connect("claude");
		const codexClient = await sandbox.connect("codex");
		const codex = codexChat(null, root);
		const primary = sandbox.addProject("Primary project");
		const other = sandbox.addProject("Additional project");
		sandbox.declareRoot(primary, root);
		sandbox.declareRoot(other, sandbox.root("other-project"));
		sandbox.declareRoot(other, root, 1);
		const body = "A shared instruction saved in Claude after opening the project.";
		const entryId = randomUUID();
		await call(claudeClient, "session_tasks_add_instruction", {
			scope,
			entryId,
			body,
			targets: [{ kind: "project", projectId: primary }],
			locale: "en",
		});
		const read = async (client: typeof claudeClient, board: string) =>
			(await call<{ instructions: Instruction[] }>(client, "session_tasks_instructions", { scope: board }))
				.instructions;
		expect(await read(claudeClient, scope)).toMatchObject([{ id: entryId, body }]);
		expect(await read(codexClient, codex.scope)).toMatchObject([{ id: entryId, body }]);
		expect(sandbox.cli(["links"]).output).toEqual({ links: [] });
		const competing = sandbox.addProject("Competing primary");
		sandbox.declareRoot(competing, root);
		expect(await read(claudeClient, scope)).toEqual([]);
		expect(await read(codexClient, codex.scope)).toEqual([]);
		expect(sandbox.cli(["link", "--root", root, "--project", primary]).exitCode).toBe(0);
		expect(await read(claudeClient, scope)).toMatchObject([{ id: entryId, body }]);
		const registry = new DatabaseSync(join(sandbox.env.CODEX_HOME ?? sandbox.dir, "state_5.sqlite"));
		try {
			registry.exec("ALTER TABLE project_roots RENAME COLUMN path TO unavailable_path");
		} finally {
			registry.close();
		}
		expect(await read(claudeClient, scope)).toEqual([]);
	});

	it("should apply a Codex project instruction in a linked Claude session at start, each turn and once at finish", async () => {
		sandbox = createSandbox(inject("codexDist"));
		const project = sandbox.addProject("Fixture project");
		const root = sandbox.root("linked-repo");
		const codex = codexChat(project, root);
		const canary = join(sandbox.dir, "instruction-canary");
		const body = `Keep answers short.\n\n\`\`\`sh\ntouch ${canary}\n\`\`\`\n`;
		const entryId = randomUUID();
		const codexClient = await sandbox.connect("codex");
		await call(codexClient, "session_tasks_add_instruction", {
			scope: codex.scope,
			entryId,
			body,
			targets: [{ kind: "project", projectId: project }],
			moments: ["start", "turn", "finish"],
			locale: "en",
		});
		expect(sandbox.cli(["link", "--root", root, "--project", project]).exitCode).toBe(0);

		const session = randomUUID();
		const start = claudeStart(session, root);
		const scope = scopeOf(start);
		expect(contextOf(start)).toContain(
			`session_tasks_instructions with {"scope":"${scope}","moment":"start"}`,
		);
		expect(contextOf(start)).toContain(
			`read session_tasks_instructions with scope=${scope} and moment="start"`,
		);
		const turnId = randomUUID();
		const turn = claudePrompt(session, root, turnId);
		expect(contextOf(turn)).toContain(`session_tasks_instructions with {"scope":"${scope}","moment":"turn"}`);
		expect(contextOf(turn)).toContain(
			"Read session_tasks_instructions for the exact scope above at the start of this turn",
		);

		const claudeClient = await sandbox.connect("claude");
		for (const moment of ["start", "turn", "finish"]) {
			const { instructions } = await call<{ instructions: Instruction[] }>(
				claudeClient,
				"session_tasks_instructions",
				{ scope, moment },
			);
			expect(instructions.map(({ id, body: text }) => [id, text])).toEqual([[entryId, body]]);
		}

		const finish = claudeStop(session, root, turnId);
		expect(finish.decision).toBe("block");
		expect(String(finish.reason)).toContain(`moment="finish"`);
		expect(String(finish.reason)).toContain("Do not send a chat message about this check");
		expect(claudeStop(session, root, turnId, true)).toEqual({});
		expect(claudeStop(session, root, turnId, false)).toEqual({});
		const nextTurn = randomUUID();
		claudePrompt(session, root, nextTurn);
		expect(claudeStop(session, root, nextTurn).decision).toBe("block");

		// Native client events can omit prompt_id on both lifecycle hooks.
		for (const prompt of ["First native prompt", "Second native prompt"]) {
			sandbox.hook("claude", { hook_event_name: "UserPromptSubmit", session_id: session, cwd: root, prompt });
			const stop = { hook_event_name: "Stop", session_id: session, cwd: root };
			expect(String(sandbox.hook("claude", stop).reason)).toContain('moment="finish"');
			expect(sandbox.hook("claude", stop)).toEqual({});
		}

		const resumed = claudeStart(session, root, "resume");
		expect(scopeOf(resumed)).toBe(scope);
		expect(contextOf(resumed)).toContain('moment="start"');
		for (const output of [start, turn, finish, resumed])
			expect(JSON.stringify(output)).not.toContain("Keep answers short");
		expect(existsSync(canary)).toBe(false);
	});

	it("should apply the same persisted cadence in Claude and Codex and leave finish independent", async () => {
		sandbox = createSandbox(inject("codexDist"));
		const session = randomUUID();
		const root = sandbox.root("cadence");
		const scope = scopeOf(claudeStart(session, root));
		let claude = await sandbox.connect("claude");
		const codex = await sandbox.connect("codex");
		const entryId = randomUUID();
		const body = "Review documentation periodically.";
		await call(claude, "session_tasks_add_instruction", {
			scope,
			entryId,
			body,
			targets: [{ kind: "chat" }],
			moments: ["turn", "finish"],
			locale: "en",
		});
		const { instruction } = await call<{ instruction: { revision: number; audienceRevision: string } }>(
			claude,
			"session_tasks_get_instruction",
			{ scope, entryId },
		);
		await call(claude, "session_tasks_set_instruction_cadence", {
			scope,
			entryId,
			turnInterval: 3,
			expectedRevision: instruction.revision,
			expectedAudienceRevision: instruction.audienceRevision,
		});
		const read = async (client: typeof claude, includeDeferred = false) =>
			(
				await call<{ instructions: { id: string; turnInterval?: number }[] }>(
					client,
					"session_tasks_instructions",
					{ scope, moment: "turn", includeDeferred },
				)
			).instructions;
		expect(await read(claude)).toEqual([]);
		expect(await read(claude, true)).toMatchObject([{ id: entryId, turnInterval: 3 }]);
		for (let index = 0; index < 7; index++) {
			if (index === 2) {
				await claude.close();
				claude = await sandbox.connect("claude");
				expect(scopeOf(claudeStart(session, root, "resume"))).toBe(scope);
			}
			const turnId = randomUUID();
			const context = contextOf(claudePrompt(session, root, turnId));
			const due = index % 3 === 0;
			expect(context.includes(`session_tasks_instructions with {"scope":"${scope}","moment":"turn"}`)).toBe(
				due,
			);
			expect(await read(claude)).toEqual(await read(codex));
			expect((await read(claude)).map(({ id }) => id)).toEqual(due ? [entryId] : []);
			claudePrompt(session, root, turnId);
			expect((await read(claude)).map(({ id }) => id)).toEqual(due ? [entryId] : []);
			expect(String(claudeStop(session, root, turnId).reason)).toContain('moment="finish"');
		}
	});

	it("should keep project and all-except instructions away from an unlinked Claude session while global ones apply", async () => {
		sandbox = createSandbox(inject("codexDist"));
		const project = sandbox.addProject("Included project");
		const other = sandbox.addProject("Excluded project");
		const linkedRoot = sandbox.root("linked");
		const codex = codexChat(project, linkedRoot);
		const codexClient = await sandbox.connect("codex");
		const projectEntry = randomUUID();
		const exceptEntry = randomUUID();
		const globalEntry = randomUUID();
		await call(codexClient, "session_tasks_add_instruction", {
			scope: codex.scope,
			entryId: projectEntry,
			body: "Project rule.",
			targets: [{ kind: "project", projectId: project }],
			locale: "en",
		});
		await call(codexClient, "session_tasks_add_instruction", {
			scope: codex.scope,
			entryId: exceptEntry,
			body: "All projects except one.",
			targets: [{ kind: "projects_except", projectIds: [other] }],
			locale: "en",
		});
		await call(codexClient, "session_tasks_add_instruction", {
			scope: codex.scope,
			entryId: globalEntry,
			body: "Everywhere rule.",
			targets: [{ kind: "global" }],
			locale: "en",
		});
		sandbox.cli(["link", "--root", linkedRoot, "--project", project]);
		const claudeClient = await sandbox.connect("claude");
		const ids = async (root: string) => {
			const scope = scopeOf(claudePrompt(randomUUID(), root, randomUUID()));
			const { instructions } = await call<{ instructions: Instruction[] }>(
				claudeClient,
				"session_tasks_instructions",
				{ scope },
			);
			return instructions.map(({ id }) => id).sort();
		};
		expect(await ids(linkedRoot)).toEqual([projectEntry, exceptEntry, globalEntry].sort());
		expect(await ids(sandbox.root("unlinked"))).toEqual([globalEntry]);
		const bare = sandbox.hook("claude", {
			hook_event_name: "SessionStart",
			session_id: randomUUID(),
			cwd: sandbox.root("unlinked"),
			source: "startup",
		});
		expect(contextOf(bare)).not.toContain('"moment":"start"');
		sandbox.cli(["link", "--root", linkedRoot, "--project", other]);
		expect(await ids(linkedRoot)).toEqual([globalEntry]);
	});

	it("should show Claude-created instructions to Codex chats with the same ID, text and audience", async () => {
		sandbox = createSandbox(inject("codexDist"));
		const project = sandbox.addProject("Shared project");
		const otherProject = sandbox.addProject("Other project");
		const root = sandbox.root("repo");
		sandbox.cli(["link", "--root", root, "--project", project]);
		const scope = scopeOf(claudePrompt(randomUUID(), root, randomUUID()));
		const claudeClient = await sandbox.connect("claude");
		const projectEntry = randomUUID();
		const body = "Run the linter before committing.\n\tIndented line stays.";
		const saved = await call<{ entryId: string; bindings: unknown[] }>(
			claudeClient,
			"session_tasks_add_instruction",
			{
				scope,
				entryId: projectEntry,
				body,
				targets: [{ kind: "project", projectId: project }],
				moments: ["turn", "finish"],
				locale: "fr",
			},
		);
		expect(saved.entryId).toBe(projectEntry);
		const codexClient = await sandbox.connect("codex");
		const inProject = codexChat(project, root);
		const outside = codexChat(otherProject, sandbox.root("elsewhere"));
		const read = async (codexScope: string, moment: string) =>
			(
				await call<{ instructions: Instruction[] }>(codexClient, "session_tasks_instructions", {
					scope: codexScope,
					moment,
				})
			).instructions;
		expect((await read(inProject.scope, "turn")).map(({ id, body: text }) => [id, text])).toEqual([
			[projectEntry, body],
		]);
		expect((await read(inProject.scope, "finish")).map(({ id }) => id)).toEqual([projectEntry]);
		expect(await read(inProject.scope, "start")).toEqual([]);
		expect(await read(outside.scope, "turn")).toEqual([]);
		const codexStop = sandbox.hook("codex", {
			hook_event_name: "Stop",
			session_id: inProject.thread,
			turn_id: randomUUID(),
			stop_hook_active: false,
		});
		expect(String(codexStop.reason)).toContain('moment="finish"');
	});

	it("should edit one instruction in place from either host, preserving assignments and moments and rejecting stale revisions", async () => {
		sandbox = createSandbox(inject("codexDist"));
		const project = sandbox.addProject("Edited project");
		const root = sandbox.root("repo");
		const codex = codexChat(project, root);
		const codexClient = await sandbox.connect("codex");
		const entryId = randomUUID();
		await call(codexClient, "session_tasks_add_instruction", {
			scope: codex.scope,
			entryId,
			body: "Original wording.",
			targets: [{ kind: "project", projectId: project }],
			moments: ["start", "finish"],
			locale: "en",
		});
		sandbox.cli(["link", "--root", root, "--project", project]);
		const scope = scopeOf(claudePrompt(randomUUID(), root, randomUUID()));
		const claudeClient = await sandbox.connect("claude");
		const before = (
			await call<{ instruction: Instruction }>(claudeClient, "session_tasks_get_instruction", {
				scope,
				entryId,
			})
		).instruction;
		expect(before.body).toBe("Original wording.");
		const edited = (
			await call<{ instruction: Instruction }>(claudeClient, "session_tasks_edit_instruction", {
				scope,
				entryId,
				expectedRevision: before.revision,
				expectedAudienceRevision: before.audienceRevision,
				body: "Edited from Claude.",
				locale: "en",
			})
		).instruction;
		expect(edited.revision).toBe(before.revision + 1);
		const seenByCodex = (
			await call<{ instruction: Instruction }>(codexClient, "session_tasks_get_instruction", {
				scope: codex.scope,
				entryId,
			})
		).instruction;
		expect(seenByCodex).toMatchObject({
			id: entryId,
			body: "Edited from Claude.",
			revision: edited.revision,
			bindings: before.bindings,
			moments: before.moments,
		});
		expect(seenByCodex.moments).toEqual(["start", "finish"]);

		const stale = await claudeClient.callTool({
			name: "session_tasks_edit_instruction",
			arguments: {
				scope,
				entryId,
				expectedRevision: before.revision,
				expectedAudienceRevision: before.audienceRevision,
				body: "Stale overwrite.",
				locale: "en",
			},
		});
		expect(stale.isError).toBe(true);
		expect(stale.structuredContent).toEqual({ error: "conflict" });
		const audience = await claudeClient.callTool({
			name: "session_tasks_edit_instruction",
			arguments: {
				scope,
				entryId,
				expectedRevision: edited.revision,
				expectedAudienceRevision: "0".repeat(64),
				body: "Wrong audience.",
				locale: "en",
			},
		});
		expect(audience.structuredContent).toEqual({ error: "conflict" });

		const codexEdit = (
			await call<{ instruction: Instruction }>(codexClient, "session_tasks_edit_instruction", {
				scope: codex.scope,
				entryId,
				expectedRevision: seenByCodex.revision,
				expectedAudienceRevision: seenByCodex.audienceRevision,
				body: "Edited from Codex.",
				locale: "en",
			})
		).instruction;
		const seenByClaude = (
			await call<{ instruction: Instruction }>(claudeClient, "session_tasks_get_instruction", {
				scope,
				entryId,
			})
		).instruction;
		expect(seenByClaude).toMatchObject({
			body: "Edited from Codex.",
			revision: codexEdit.revision,
			moments: ["start", "finish"],
			bindings: before.bindings,
		});
		expect(sandbox.query("SELECT COUNT(*) AS n FROM instruction_entry WHERE removed=0")).toEqual([{ n: 1 }]);
	});

	it("should refuse an edit from a Claude session the instruction does not apply to", async () => {
		sandbox = createSandbox(inject("codexDist"));
		const project = sandbox.addProject("Private project");
		const codex = codexChat(project, sandbox.root("repo"));
		const codexClient = await sandbox.connect("codex");
		const entryId = randomUUID();
		await call(codexClient, "session_tasks_add_instruction", {
			scope: codex.scope,
			entryId,
			body: "Private.",
			targets: [{ kind: "project", projectId: project }],
			locale: "en",
		});
		const scope = scopeOf(claudePrompt(randomUUID(), sandbox.root("unlinked"), randomUUID()));
		const claudeClient = await sandbox.connect("claude");
		const read = await claudeClient.callTool({
			name: "session_tasks_get_instruction",
			arguments: { scope, entryId },
		});
		expect(read.isError).toBe(true);
	});
});
