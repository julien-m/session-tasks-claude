import { randomUUID } from "node:crypto";
import { afterEach, expect, inject, it } from "vitest";
import { call, contextOf, createSandbox, type Sandbox, scopeOf } from "./support/sandbox.ts";

let sandbox: Sandbox;
afterEach(async () => sandbox?.dispose());

it.each(["legacy", "modern"] as const)(
	"should persist Questions through Claude's %s native form workflow",
	async (era) => {
		sandbox = createSandbox(inject("codexDist"));
		const session_id = randomUUID();
		const hook = (prompt: string) =>
			sandbox.hook("claude", { hook_event_name: "UserPromptSubmit", session_id, prompt });
		const opened = hook("/session-tasks:questions");
		const scope = scopeOf(opened);
		expect(contextOf(opened)).toContain("The user opened saved Questions");
		expect(contextOf(opened)).toContain("This message requests a review of saved Questions");
		expect(contextOf(opened)).not.toContain("receipt for turn");
		const claude = await sandbox.connect("claude", {
			capabilities: { elicitation: { form: {} } },
			versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" },
		});
		const codex = await sandbox.connect("codex");
		const questionId = randomUUID();
		const otherId = randomUUID();
		const name = "session_tasks_questions";
		const base = { scope, locale: "fr" };
		const title = "Quel type de pagination ?";
		const reason = "Un curseur reste stable si la liste change.";
		await call(claude, "session_tasks_question_add", {
			scope,
			questionId,
			input: {
				title,
				options: [{ label: "Curseur" }, { label: "Numéro de page" }],
				recommendation: { option: 1, reason },
			},
		});
		await call(claude, "session_tasks_question_add", {
			scope,
			questionId: otherId,
			input: { title: "Lancer une migration ?", options: [] },
		});
		let dialog = "";
		let choices: unknown;
		let response: { action: "accept"; content: Record<string, string | boolean> } | { action: "cancel" };
		claude.setRequestHandler("elicitation/create", async ({ params }) => {
			if (params.mode === "url") throw new Error("unexpected_url");
			dialog = params.message;
			choices = params.requestedSchema.properties.choice;
			return response;
		});
		response = { action: "accept", content: { choice: "pending" } };
		expect(await call(claude, name, base)).toMatchObject({ filter: "pending" });
		expect(dialog).toContain("2 à renseigner");
		expect(choices).toMatchObject({ oneOf: expect.arrayContaining([{ const: "all", title: "✓ Toutes" }]) });
		expect(await call(codex, "task_panel_question_filter", { scope })).toEqual({ filter: "pending" });
		response = { action: "accept", content: { choice: questionId } };
		expect(await call(claude, name, base)).toEqual({ questionId });
		response = { action: "accept", content: { choice: "custom", body: " " } };
		expect(await call(claude, name, { ...base, questionId })).toEqual({
			error: "answer_required",
			questionId,
		});
		expect(await call(claude, "session_tasks_question_get", { scope, questionId })).toMatchObject({
			status: "pending",
			events: [],
		});
		response = { action: "accept", content: { choice: "follow_up", body: "Comment reprendre une page ?" } };
		expect(await call(claude, name, { ...base, questionId })).toMatchObject({
			saved: "follow_up",
			questionTitle: title,
		});
		expect(dialog).toContain(reason);
		expect(choices).toMatchObject({
			oneOf: expect.arrayContaining([{ const: "1", title: "Curseur · Recommandé" }]),
		});
		const pending = await call<{ pending: Array<{ event: { id: string } }> }>(
			claude,
			"session_tasks_question_pending",
			{ scope },
		);
		await call(claude, "session_tasks_question_reply", {
			scope,
			questionId,
			eventId: randomUUID(),
			replyTo: pending.pending[0]?.event.id,
			body: `${"Avec le curseur renvoyé. ".repeat(20)}Détail en fin de message.`,
		});
		response = { action: "accept", content: { choice: "1", next: true } };
		expect(await call(claude, name, { ...base, questionId })).toMatchObject({
			saved: "validate",
			questionTitle: title,
			questionId: otherId,
		});
		expect(dialog).toContain("Détail en fin de message.");
		expect(await call(codex, "task_panel_question", { scope, questionId })).toMatchObject({
			status: "validated",
			decision: { option: 1 },
		});
		response = { action: "cancel" };
		expect(await call(claude, name, { ...base, questionId })).toEqual({ closed: true });
		expect(dialog).toContain("Réponse validée · Curseur");
		expect(await call(claude, name, { ...base, questionId: otherId })).toEqual({ closed: true });
		response = { action: "accept", content: { choice: "skip" } };
		expect(await call(claude, name, { ...base, questionId: otherId })).toMatchObject({ skipped: true });
		response = { action: "accept", content: { choice: "cancel" } };
		expect(await call(claude, name, { ...base, questionId: otherId })).toMatchObject({ saved: "cancel" });
		response = { action: "accept", content: { choice: "reopen" } };
		expect(await call(claude, name, { ...base, questionId: otherId })).toMatchObject({ saved: "reopen" });

		const prompt = "Oui, je valide cette migration.";
		const receiptContext = contextOf(hook(prompt));
		const quotedId = /receipt for turn "([^"]+)"/u.exec(receiptContext)?.[1];
		expect(quotedId).toBeTruthy();
		const question = await call<{ lifecycle: number }>(claude, "session_tasks_question_get", {
			scope,
			questionId: otherId,
		});
		await call(claude, "session_tasks_question_record_chat", {
			scope,
			questionId: otherId,
			input: { turnId: quotedId, prompt, quote: prompt, kind: "validate", lifecycle: question.lifecycle },
		});
		expect(await call(codex, "task_panel_question", { scope, questionId: otherId })).toMatchObject({
			status: "validated",
			decision: { body: prompt },
		});
		const otherScope = scopeOf(
			sandbox.hook("claude", {
				hook_event_name: "UserPromptSubmit",
				session_id: randomUUID(),
				prompt: "hello",
			}),
		);
		expect(await call(codex, "task_panel_question_filter", { scope: otherScope })).toEqual({ filter: "all" });
		expect((await claude.callTool({ name, arguments: { scope: otherScope, questionId } })).isError).toBe(
			true,
		);
	},
);
