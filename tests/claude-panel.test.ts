import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, inject, it } from "vitest";
import { call, createSandbox, pluginRoot, type Sandbox, scopeOf } from "./support/sandbox.ts";

let sandbox: Sandbox;
afterEach(async () => sandbox?.dispose());

const panel = join(pluginRoot, "dist", "session-tasks-panel.mjs");
const snapshot = (env: Record<string, string>, ...args: string[]) =>
	JSON.parse(execFileSync(process.execPath, [panel, "snapshot", ...args], { env, encoding: "utf8" }));
const panelCall = (env: Record<string, string>, sessionId: string, tool: string, args: object) =>
	JSON.parse(
		execFileSync(process.execPath, [panel, "call", sessionId, tool], {
			env,
			encoding: "utf8",
			input: JSON.stringify(args),
		}),
	);

it("should read the chat's tasks and questions for the side pane", async () => {
	sandbox = createSandbox(inject("codexDist"));
	const session_id = randomUUID();
	const scope = scopeOf(
		sandbox.hook("claude", { hook_event_name: "SessionStart", session_id, source: "startup" }),
	);
	const claude = await sandbox.connect("claude");
	await call(claude, "session_tasks_add", {
		scope,
		taskId: randomUUID(),
		input: { title: "Afficher le panneau", mode: "thread" },
	});
	const questionId = randomUUID();
	await call(claude, "session_tasks_question_add", {
		scope,
		questionId,
		input: {
			title: "Où afficher le panneau ?",
			context: "Le panneau doit apparaître à droite.",
			options: [{ label: "Onglet", description: "À côté du fil." }, { label: "Fil" }],
			recommendation: { option: 1, reason: "Il reste visible." },
		},
	});

	const first = snapshot(sandbox.env, session_id);
	expect(first.scope).toBe(scope);
	expect(first.tasks.map((task: { title: string }) => task.title)).toEqual(["Afficher le panneau"]);
	expect(first.pendingQuestions).toBe(1);
	expect(first.question).toMatchObject({
		id: questionId,
		status: "pending",
		recommendedOption: 1,
		options: [{ label: "Onglet" }, { label: "Fil" }],
	});
	expect(snapshot(sandbox.env, session_id, questionId).question.status).toBe("pending");
	expect(() => snapshot(sandbox.env)).toThrow();
});

it("should run the Codex panel operations on this chat's board from the side pane", async () => {
	sandbox = createSandbox(inject("codexDist"));
	const session_id = randomUUID();
	const scope = scopeOf(
		sandbox.hook("claude", { hook_event_name: "SessionStart", session_id, source: "startup" }),
	);
	const claude = await sandbox.connect("claude");
	const questionId = randomUUID();
	await call(claude, "session_tasks_question_add", {
		scope,
		questionId,
		input: {
			title: "Quel onglet ?",
			options: [{ label: "Tâches" }, { label: "Questions" }],
			recommendation: { option: 1, reason: "Il est ouvert par défaut." },
		},
	});
	const question = snapshot(sandbox.env, session_id).question;
	panelCall(sandbox.env, session_id, "task_panel_question_write", {
		scope: "ignored-scope",
		questionId,
		eventId: randomUUID(),
		lifecycle: question.lifecycle,
		input: { kind: "validate", option: 2 },
	});
	const answered = snapshot(sandbox.env, session_id, questionId);
	expect(answered.pendingQuestions).toBe(0);
	expect(answered.question).toMatchObject({ status: "validated", decision: { option: 2 } });

	const entryId = randomUUID();
	panelCall(sandbox.env, session_id, "task_panel_save_instruction_entry", {
		entry: {
			entryId,
			expectedRevision: 0,
			body: "Réponds en français.",
			permanent: false,
			targets: [{ kind: "chat" }],
			moments: ["start", "finish"],
			turnInterval: 1,
		},
		manageProjects: true,
	});
	const saved = snapshot(sandbox.env, session_id).instructions.find(
		(entry: { id: string }) => entry.id === entryId,
	);
	expect(saved).toMatchObject({
		body: "Réponds en français.",
		moments: ["start", "finish"],
		bindings: [{ kind: "chat" }],
	});

	const actionId = randomUUID();
	panelCall(sandbox.env, session_id, "task_panel_save_action", {
		actionId,
		expectedRevision: 0,
		input: { title: "Tester", body: "Lance les tests.", audience: { kind: "chat" }, color: "#3577C5" },
	});
	const action = snapshot(sandbox.env, session_id).actions.find(
		(item: { id: string }) => item.id === actionId,
	);
	expect(action).toMatchObject({ title: "Tester", color: "#3577C5", available: true });
	panelCall(sandbox.env, session_id, "task_panel_remove_action", { actionId, revision: action.revision });
	expect(snapshot(sandbox.env, session_id).actions.some((item: { id: string }) => item.id === actionId)).toBe(
		false,
	);

	expect(() => panelCall(sandbox.env, session_id, "session_tasks_add", {})).toThrow();
});

it("should schedule every recommended question when the side pane turns on automatic answers", async () => {
	sandbox = createSandbox(inject("codexDist"));
	const session_id = randomUUID();
	const scope = scopeOf(
		sandbox.hook("claude", { hook_event_name: "SessionStart", session_id, source: "startup" }),
	);
	const claude = await sandbox.connect("claude");
	const recommended = [randomUUID(), randomUUID()];
	await call(claude, "session_tasks_question_add", {
		scope,
		questionId: recommended[0],
		input: {
			title: "Quelle base de données pour les notes ?",
			context: "Le choix touche au stockage.",
			options: [{ label: "SQLite" }, { label: "Fichiers" }],
			recommendation: { option: 1, reason: "Elle est déjà partagée avec Codex." },
		},
	});
	await call(claude, "session_tasks_question_add", {
		scope,
		questionId: recommended[1],
		input: {
			title: "Quel onglet ouvrir ?",
			options: [{ label: "Tâches" }, { label: "Questions" }],
			recommendation: { option: 2, reason: "Les questions attendent une réponse." },
		},
	});
	const freeText = randomUUID();
	await call(claude, "session_tasks_question_add", {
		scope,
		questionId: freeText,
		input: {
			title: "Quel nom donner au panneau ?",
			options: [],
			missingInformation: "Nom choisi par l’utilisateur",
		},
	});
	const dueOf = (id: string) =>
		snapshot(sandbox.env, session_id).questions.find((q: { id: string }) => q.id === id)?.autoValidationDueAt;
	expect(recommended.map(dueOf)).toEqual([undefined, undefined]);

	panelCall(sandbox.env, session_id, "task_panel_set_question_auto_validation", { enabled: true });
	const enabled = snapshot(sandbox.env, session_id);
	expect(enabled.autoValidation).toBe(true);
	for (const id of recommended) expect(dueOf(id)).toBeGreaterThan(Date.now());
	expect(dueOf(freeText)).toBeUndefined();

	const later = randomUUID();
	await call(claude, "session_tasks_question_add", {
		scope,
		questionId: later,
		input: {
			title: "Quelle couleur pour l'action ?",
			options: [{ label: "Bleu" }, { label: "Vert" }],
			recommendation: { option: 1, reason: "Elle suit Codex." },
		},
	});
	expect(dueOf(later)).toBeGreaterThan(Date.now());

	panelCall(sandbox.env, session_id, "task_panel_set_question_auto_validation", { enabled: false });
	expect(snapshot(sandbox.env, session_id).autoValidation).toBe(false);
	expect([...recommended, later].map(dueOf)).toEqual([undefined, undefined, undefined]);
});

it("should read the side pane's question title after an answer as a Questions review, not a new request", async () => {
	sandbox = createSandbox(inject("codexDist"));
	const session_id = randomUUID();
	const scope = scopeOf(
		sandbox.hook("claude", { hook_event_name: "SessionStart", session_id, source: "startup" }),
	);
	const claude = await sandbox.connect("claude");
	const questionId = randomUUID();
	await call(claude, "session_tasks_question_add", {
		scope,
		questionId,
		input: {
			title: "Quel onglet ?",
			options: [{ label: "Tâches" }, { label: "Questions" }],
			recommendation: { option: 1, reason: "Il est ouvert par défaut." },
		},
	});
	const question = snapshot(sandbox.env, session_id).question;
	const message = `Q${question.position} · Quel onglet ?`;
	const prompt = (text: string) =>
		JSON.stringify(
			sandbox.hook("claude", {
				hook_event_name: "UserPromptSubmit",
				session_id,
				prompt_id: randomUUID(),
				turn_id: randomUUID(),
				prompt: text,
			}),
		);
	const review = "This message requests a review of saved Questions.";
	expect(prompt(message)).not.toContain(review);

	panelCall(sandbox.env, session_id, "task_panel_question_write", {
		questionId,
		eventId: randomUUID(),
		lifecycle: question.lifecycle,
		input: { kind: "validate", option: 1 },
	});
	const answered = prompt(message);
	expect(answered).toContain(review);
	expect(answered).toContain("It is not a new request.");
	expect(answered).not.toContain("register each distinct requested outcome");
});
