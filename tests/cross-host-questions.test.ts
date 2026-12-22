import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, inject, it } from "vitest";
import { call, contextOf, createSandbox, type Sandbox, scopeOf } from "./support/sandbox.ts";

let sandbox: Sandbox;
afterEach(async () => sandbox?.dispose());

it.each(["legacy", "modern"] as const)(
	"should persist Questions through Claude's %s native form workflow",
	async (era) => {
		sandbox = createSandbox(inject("codexDist"));
		const clarification = `${"Avec le curseur renvoyé. ".repeat(20)}Détail en fin de message.`;
		const modelCli = join(sandbox.dir, "clarification-model");
		writeFileSync(
			modelCli,
			`#!${process.execPath}
const prompt = require("node:fs").readFileSync(0, "utf8");
const input = JSON.parse(prompt.slice(prompt.lastIndexOf("\\n") + 1));
const answer = input.latestUserMessage.startsWith("Je choisis")
  ? { kind: "decision" }
  : { kind: "reply", body: ${JSON.stringify(clarification)} };
const text = JSON.stringify(answer);
console.log(JSON.stringify(process.argv.includes("--json")
  ? { type: "item.completed", item: { type: "agent_message", text } }
  : { is_error: false, result: text }));
`,
			{ mode: 0o700 },
		);
		sandbox.env.SESSION_TASKS_CLAUDE_CLI = modelCli;
		sandbox.env.SESSION_TASKS_CODEX_CLI = modelCli;
		const session_id = randomUUID();
		const hook = (prompt: string) =>
			sandbox.hook("claude", { hook_event_name: "UserPromptSubmit", session_id, prompt });
		const opened = hook("/session-tasks:questions");
		const scope = scopeOf(opened);
		expect(contextOf(opened)).toContain("The user opened saved Questions");
		expect(contextOf(opened)).toContain("what remains uncertain");
		expect(contextOf(opened)).toContain("what it unlocks");
		expect(contextOf(opened)).toContain("write one short narrative paragraph");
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
		const title = "Comment charger la liste des clients ?";
		const context =
			"L’équipe doit choisir comment charger la liste avant de tester les exports.\n\nExemple illustratif · Alice charge une deuxième page après l’ajout d’un client. Son écran ne doit pas répéter une ligne. La fréquence des ajouts reste à mesurer.";
		const reason = "Le curseur maintient un ordre stable si la liste change.";
		const cursorImpact =
			"L’intégrateur conserve la liste actuelle et envoie un jeton de reprise.\n\nL’export avance et la navigation impose un jeton.";
		const numberedImpact =
			"L’utilisateur saute directement à une page. Les ajouts en cours de navigation peuvent décaler les résultats.";
		const simpleContext = "Le fuseau sert à afficher l’heure exacte sur les reçus de test.";
		const { position } = await call<{ position: number }>(claude, "session_tasks_question_add", {
			scope,
			questionId,
			input: {
				title,
				context,
				options: [
					{ label: "Curseur", description: cursorImpact },
					{ label: "Numéro de page", description: numberedImpact },
				],
				recommendation: { option: 1, reason },
			},
		});
		await call(claude, "session_tasks_question_add", {
			scope,
			questionId: otherId,
			input: {
				title: "Quel fuseau utiliser pour les reçus de test ?",
				context: simpleContext,
				options: [],
				missingInformation: "Fuseau du client",
			},
		});
		const displayTitle = `Q${position} · ${title}`;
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
		expect(choices).toMatchObject({
			oneOf: expect.arrayContaining([
				{ const: "all", title: "✓ Toutes" },
				{ const: questionId, title: `${displayTitle} · À renseigner` },
			]),
		});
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
			questionId,
		});
		expect(dialog).toContain(`${displayTitle}\n\n${context}`);
		expect(dialog).toContain(`Curseur\n${cursorImpact}\n\n2. Numéro de page\n${numberedImpact}`);
		const chatContext = contextOf(hook("Recette des précisions dans les fiches"));
		expect(chatContext).not.toContain("Save the clarification only in the question");
		expect(chatContext).toContain(
			"If the current human chat prompt asks for a clarification, answer that prompt in chat",
		);
		expect(dialog).toContain(`Recommandé · Curseur\nPourquoi · ${reason}`);
		expect(choices).toMatchObject({
			oneOf: expect.arrayContaining([{ const: "1", title: "Curseur · Recommandé" }]),
		});
		expect(await call(claude, "session_tasks_question_pending", { scope })).toMatchObject({ pending: [] });
		const card = await call<{ events: Array<{ id: string }> }>(codex, "task_panel_question", {
			scope,
			questionId,
		});
		expect(card).toMatchObject({
			status: "pending",
			events: [{ kind: "follow_up" }, { kind: "reply", replyTo: card.events[0]?.id, body: clarification }],
		});
		const request = {
			scope,
			questionId,
			eventId: randomUUID(),
			lifecycle: 0,
			body: "Le numéro peut-il changer ?",
		};
		const panelResult = await codex.callTool({ name: "task_panel_question_follow_up", arguments: request });
		expect(panelResult.isError).toBeFalsy();
		expect(panelResult.content).toEqual([]);
		expect(panelResult.structuredContent).toMatchObject({ status: "pending" });
		expect(panelResult.structuredContent).not.toHaveProperty("followUpReview");
		expect(await call(codex, "task_panel_question_follow_up", request)).toEqual(
			panelResult.structuredContent,
		);
		expect(panelResult.structuredContent).toMatchObject({
			events: [
				{ kind: "follow_up" },
				{ kind: "reply" },
				{ id: request.eventId, kind: "follow_up", body: request.body },
				{ kind: "reply", replyTo: request.eventId, body: clarification },
			],
		});
		response = { action: "accept", content: { choice: "1", next: true } };
		expect(await call(claude, name, { ...base, questionId })).toMatchObject({
			saved: "validate",
			questionTitle: displayTitle,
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
		expect(dialog).toContain(simpleContext);
		expect(dialog).not.toContain("Recommandé");
		expect(choices).toMatchObject({
			oneOf: expect.arrayContaining([{ const: "custom", title: "Valider ma réponse libre" }]),
		});
		response = { action: "accept", content: { choice: "skip" } };
		expect(await call(claude, name, { ...base, questionId: otherId })).toMatchObject({ skipped: true });
		response = { action: "accept", content: { choice: "cancel" } };
		expect(await call(claude, name, { ...base, questionId: otherId })).toMatchObject({ saved: "cancel" });
		response = { action: "accept", content: { choice: "reopen" } };
		expect(await call(claude, name, { ...base, questionId: otherId })).toMatchObject({ saved: "reopen" });

		const prompt = "Utilise Europe/Paris pour les reçus de test.";
		const receiptContext = contextOf(hook(prompt));
		expect(receiptContext).toContain("before replying in chat or acting on the decision");
		expect(receiptContext).toContain("check that each targeted answer was saved");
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
		expect(await call(codex, "task_panel_questions", { scope, status: "pending" })).toMatchObject({
			items: [],
			pending: 0,
		});
		const discussionId = randomUUID();
		await call(claude, "session_tasks_question_add", {
			scope,
			questionId: discussionId,
			input: {
				title: "Quel fuseau pour les exports ?",
				options: [],
				missingInformation: "Fuseau des exports",
			},
		});
		const choice = "Je choisis Europe/Paris pour les exports.";
		response = { action: "accept", content: { choice: "follow_up", body: choice } };
		expect(await call(claude, name, { ...base, questionId: discussionId })).toMatchObject({
			saved: "follow_up",
			followUpReview: true,
		});
		const updates = await call<{
			pending: Array<{ event: { id: string }; question: { id: string; lifecycle: number } }>;
		}>(claude, "session_tasks_question_pending", { scope });
		const update = updates.pending.find(({ question }) => question.id === discussionId);
		expect(update).toBeDefined();
		await call(claude, "session_tasks_question_validate_follow_up", {
			scope,
			questionId: discussionId,
			input: { followUpId: update?.event.id, lifecycle: update?.question.lifecycle, quote: choice },
		});
		expect(await call(codex, "task_panel_question", { scope, questionId: discussionId })).toMatchObject({
			status: "validated",
			decision: { body: choice },
		});
		expect(await call(codex, "task_panel_questions", { scope, status: "pending" })).toMatchObject({
			items: [],
			pending: 0,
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

it("should require a recommended choice for decisions and accept a named missing fact in Claude", async () => {
	sandbox = createSandbox(inject("codexDist"));
	const scope = scopeOf(
		sandbox.hook("claude", { hook_event_name: "SessionStart", session_id: randomUUID(), source: "startup" }),
	);
	const claude = await sandbox.connect("claude");
	const questionId = randomUUID();
	const title = "Quelle référence utiliser ?";
	const withoutChoice = { title, options: [] };
	const refused = await claude.callTool({
		name: "session_tasks_question_add",
		arguments: { scope, questionId, input: withoutChoice },
	});
	expect(refused.isError).toBe(true);
	expect(JSON.stringify(refused.content)).toContain("missingInformation");
	expect(sandbox.query("SELECT id FROM question")).toEqual([]);

	const missingFact = { ...withoutChoice, missingInformation: "Référence attribuée par le client" };
	expect(
		await call(claude, "session_tasks_question_add", { scope, questionId, input: missingFact }),
	).toMatchObject({ id: questionId, status: "pending" });

	const target = { scope, questionId, revision: 0, lifecycle: 0 };
	const refusedEdit = await claude.callTool({
		name: "session_tasks_question_manage",
		arguments: { ...target, input: { kind: "edit", question: withoutChoice } },
	});
	expect(refusedEdit.isError).toBe(true);
	expect(sandbox.query("SELECT revision FROM question_change")).toEqual([]);

	const { tools } = await claude.listTools();
	const description = tools.find(({ name }) => name === "session_tasks_question_add")?.description;
	expect(description).toContain("missingInformation");
	expect(description).not.toContain("Options can be empty for free text");
});

it("should keep the saved revision when Claude resubmits an identical question", async () => {
	sandbox = createSandbox(inject("codexDist"));
	const scope = scopeOf(
		sandbox.hook("claude", { hook_event_name: "SessionStart", session_id: randomUUID(), source: "startup" }),
	);
	const claude = await sandbox.connect("claude");
	const decision = {
		title: "Quel libellé afficher ?",
		options: [{ label: "Exporter" }],
		recommendation: { option: 1, reason: "Il décrit l’action." },
		autoValidation: { category: "label", reason: "Libellé réversible" },
	};
	const missingFact = {
		title: "Quelle référence utiliser ?",
		options: [],
		missingInformation: "Référence attribuée par le client",
	};
	for (const question of [decision, missingFact]) {
		const questionId = randomUUID();
		await call(claude, "session_tasks_question_add", { scope, questionId, input: question });
		await call(claude, "session_tasks_question_manage", {
			scope,
			questionId,
			revision: 0,
			lifecycle: 0,
			input: { kind: "edit", question },
		});
	}
	expect(sandbox.query("SELECT revision FROM question_change")).toEqual([]);
});

it("should manage saved items and record an all-or-nothing batch through Claude's chat tools", async () => {
	sandbox = createSandbox(inject("codexDist"));
	const session_id = randomUUID();
	const start = sandbox.hook("claude", { hook_event_name: "SessionStart", session_id, source: "startup" });
	const scope = scopeOf(start);
	const claude = await sandbox.connect("claude");
	const codex = await sandbox.connect("codex");
	const firstId = randomUUID();
	const secondId = randomUUID();
	const question = {
		title: "Lancer le test ?",
		options: [{ label: "Oui" }],
		recommendation: { option: 1, reason: "Il couvre la régression." },
	};
	await call(claude, "session_tasks_question_add", { scope, questionId: firstId, input: question });
	await call(claude, "session_tasks_question_add", {
		scope,
		questionId: secondId,
		input: { title: "Quel fuseau ?", options: [], missingInformation: "Fuseau du client" },
	});
	const turnId = randomUUID();
	const prompt = "Mets A pour chaque question en attente.";
	const submitted = sandbox.hook("claude", {
		hook_event_name: "UserPromptSubmit",
		session_id,
		prompt_id: turnId,
		prompt,
	});
	expect(contextOf(submitted)).toContain("session_tasks_question_answer_batch");
	const input = {
		turnId,
		prompt,
		quote: prompt,
		option: 1,
		allPending: true,
		targets: [firstId, secondId].map((questionId) => ({ questionId, lifecycle: 0, revision: 0 })),
	};
	expect(await call(claude, "session_tasks_question_answer_batch", { scope, input })).toMatchObject({
		applied: false,
		conflicts: [{ questionId: secondId, reason: "missing_choice" }],
	});
	expect(await call(codex, "task_panel_question", { scope, questionId: firstId })).toMatchObject({
		status: "pending",
	});
	const managed = await call<{ revision: number }>(claude, "session_tasks_question_manage", {
		scope,
		questionId: secondId,
		revision: 0,
		lifecycle: 0,
		input: { kind: "edit", question: { ...question, title: "Utiliser Europe/Paris ?" } },
	});
	input.targets[1] = { questionId: secondId, lifecycle: 0, revision: managed.revision };
	expect(await call(claude, "session_tasks_question_answer_batch", { scope, input })).toMatchObject({
		applied: true,
		questions: [{ questionId: firstId }, { questionId: secondId }],
	});
	const decided = await call<{ lifecycle: number; revision: number }>(codex, "task_panel_question", {
		scope,
		questionId: secondId,
	});
	const removed = await call<{ revision: number }>(claude, "session_tasks_question_manage", {
		scope,
		questionId: secondId,
		revision: decided.revision,
		lifecycle: decided.lifecycle,
		input: { kind: "archive" },
	});
	expect(await call(claude, "session_tasks_question_list", { scope, archived: true })).toMatchObject({
		items: [{ id: secondId, archived: true }],
	});
	expect(
		await call(claude, "session_tasks_question_manage", {
			scope,
			questionId: secondId,
			revision: removed.revision,
			lifecycle: decided.lifecycle,
			input: { kind: "restore" },
		}),
	).toMatchObject({ status: "validated", decision: { option: 1 } });

	const added = await call<{ revision: number }>(claude, "session_tasks_add_note", {
		scope,
		expectedRevision: 0,
		body: "Conserver. Retirer.",
	});
	const edited = await call<{ revision: number }>(claude, "session_tasks_note_change", {
		scope,
		expectedRevision: added.revision,
		input: { kind: "replace", exact: " Retirer.", replacement: "" },
	});
	expect(await call(codex, "session_tasks_note", { scope })).toMatchObject({ body: "Conserver." });
	const cleared = await call<{ revision: number }>(claude, "session_tasks_note_change", {
		scope,
		expectedRevision: edited.revision,
		input: { kind: "clear" },
	});
	expect(
		await call(claude, "session_tasks_note_change", {
			scope,
			expectedRevision: cleared.revision,
			input: { kind: "restore", fromRevision: added.revision },
		}),
	).toMatchObject({ body: "Conserver. Retirer." });

	const taskId = randomUUID();
	const task = await call<{ revision: number; serial: number }>(claude, "session_tasks_add", {
		scope,
		taskId,
		input: { title: "Tâche de recette" },
	});
	const updated = await call<{ serial: number }>(claude, "session_tasks_edit", {
		scope,
		taskId,
		expectedRevision: task.revision,
		input: { title: "Tâche modifiée" },
	});
	const cancelled = await call<{ serial: number }>(claude, "session_tasks_cancel", {
		scope,
		taskId,
		expectedSerial: updated.serial,
	});
	expect(
		await call(claude, "session_tasks_restore", {
			scope,
			taskId,
			expectedSerial: cancelled.serial,
		}),
	).toMatchObject({ title: "Tâche modifiée", state: "queued" });
});

it("should scope automatic validation settings to the user’s native Questions form and their session", async () => {
	sandbox = createSandbox(inject("codexDist"));
	const scope = scopeOf(
		sandbox.hook("claude", { hook_event_name: "SessionStart", session_id: randomUUID(), source: "startup" }),
	);
	const other = scopeOf(
		sandbox.hook("claude", { hook_event_name: "SessionStart", session_id: randomUUID(), source: "startup" }),
	);
	const claude = await sandbox.connect("claude", { capabilities: { elicitation: { form: {} } } });
	const codex = await sandbox.connect("codex");
	const name = "session_tasks_questions";
	let enabled = false;
	claude.setRequestHandler("elicitation/create", async ({ params }) => {
		if (params.mode === "url") throw new Error("unexpected_url");
		expect(params.requestedSchema.properties.autoValidation).toMatchObject({
			type: "boolean",
			default: enabled,
		});
		expect(params.requestedSchema.properties.choice).toMatchObject({
			oneOf: expect.arrayContaining([{ const: "automatic", title: "À vérifier" }]),
		});
		return { action: "accept", content: { choice: "settings", autoValidation: true } };
	});
	expect(await call(claude, name, { scope, locale: "fr" })).toEqual({ showList: true });
	enabled = true;
	expect(await call(claude, name, { scope, locale: "fr" })).toEqual({ showList: true });
	expect(await call(codex, "task_panel_question_auto_validation", { scope })).toEqual({ enabled: true });
	expect(await call(codex, "task_panel_question_auto_validation", { scope: other })).toEqual({
		enabled: false,
	});
	expect((await claude.listTools()).tools.map(({ name }) => name)).not.toContain(
		"task_panel_set_question_auto_validation",
	);
	const questionId = randomUUID();
	expect(
		await call(claude, "session_tasks_question_add", {
			scope,
			questionId,
			input: {
				title: "Quels rôles peuvent exporter les documents ?",
				options: [{ label: "Tous les rôles" }, { label: "Administrateurs" }],
				recommendation: { option: 2, reason: "Les exports contiennent des données confidentielles." },
			},
		}),
	).toMatchObject({ autoValidationDueAt: expect.any(Number) });
	const database = new DatabaseSync(sandbox.database);
	try {
		database
			.prepare("UPDATE question_auto_validation SET due_at=? WHERE question_id=?")
			.run(Date.now(), questionId);
	} finally {
		database.close();
	}
	await expect
		.poll(() => call(claude, "session_tasks_question_get", { scope, questionId }), { timeout: 5000 })
		.toMatchObject({ status: "validated", decision: { automatic: true, option: 2 } });
	claude.setRequestHandler("elicitation/create", async () => ({
		action: "accept",
		content: { choice: "automatic" },
	}));
	expect(await call(claude, name, { scope, locale: "fr" })).toEqual({ showList: true, filter: "automatic" });
	claude.setRequestHandler("elicitation/create", async ({ params }) => {
		if (params.mode === "url") throw new Error("unexpected_url");
		expect(params.requestedSchema.properties.choice).toMatchObject({
			oneOf: expect.arrayContaining([
				expect.objectContaining({ const: questionId }),
				{ const: "automatic", title: "✓ À vérifier" },
			]),
		});
		return { action: "accept", content: { choice: "close" } };
	});
	expect(await call(claude, name, { scope, locale: "fr" })).toEqual({ closed: true });
});

it("shares a 500 KiB note across the installed protocol surfaces and keeps its previous revision", async () => {
	sandbox = createSandbox(inject("codexDist"));
	const scope = scopeOf(
		sandbox.hook("claude", { hook_event_name: "UserPromptSubmit", session_id: randomUUID() }),
	);
	const claude = await sandbox.connect("claude");
	const codex = await sandbox.connect("codex");
	const base = `${"a".repeat(3999)}📄`;
	const summary = await call<{ revision: number; bytes: number; maxBytes: number }>(
		claude,
		"session_tasks_add_note",
		{ scope, expectedRevision: 0, body: base, summary: true },
	);
	expect(summary).toEqual({ revision: 1, bytes: Buffer.byteLength(base), maxBytes: 500 * 1024 });
	const tail = "z".repeat(summary.maxBytes - summary.bytes - 2);
	const full = await call<{ revision: number; bytes: number }>(codex, "session_tasks_add_note", {
		scope,
		expectedRevision: summary.revision,
		body: tail,
		summary: true,
	});
	expect(full).toMatchObject({ revision: 2, bytes: summary.maxBytes });
	expect(await call(claude, "session_tasks_note_history", { scope, revision: 1 })).toEqual({
		revision: 1,
		body: base,
	});
	const first = await call<{ revision: number; body: string; nextOffset: number }>(
		claude,
		"session_tasks_note",
		{ scope, offset: 0, expectedRevision: full.revision },
	);
	expect(first).toEqual({ revision: full.revision, body: base.slice(0, -2), nextOffset: base.length - 2 });
	const next = await call<{ body: string }>(claude, "session_tasks_note", {
		scope,
		offset: first.nextOffset,
		expectedRevision: first.revision,
	});
	expect(next.body.startsWith("📄\n\n")).toBe(true);
	const over = await codex.callTool({
		name: "session_tasks_add_note",
		arguments: { scope, expectedRevision: full.revision, body: "1", summary: true },
	});
	expect(over).toMatchObject({ isError: true, structuredContent: { error: "note_too_large" } });
	expect(await call(claude, "session_tasks_note", { scope, summary: true })).toMatchObject(full);
});
