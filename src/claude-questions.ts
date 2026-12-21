/** Native Claude Code forms over the shared Session Tasks Questions store. */
import { randomUUID } from "node:crypto";
import {
	acceptedContent,
	type ElicitRequestFormParams,
	inputRequired,
	type McpServer,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { id } from "../vendor/codex/src/contract.ts";
import { clarifyQuestion } from "../vendor/codex/src/question-clarification.ts";
import {
	formatQuestionTitle,
	type QuestionDetail,
	type QuestionListStatus,
	questionFilter,
	questionPosition,
	questionText,
} from "../vendor/codex/src/questions-contract.ts";
import { claudeClarification } from "./claude-clarification.ts";
import type { ClaudeRuntime } from "./claude-runtime.ts";

const args = z.object({
	scope: id,
	questionId: id.optional(),
	before: questionPosition.optional(),
	locale: z.enum(["en", "fr"]).default("en"),
});
type Args = z.output<typeof args>;
type Questions = ClaudeRuntime["service"]["questions"];
const submission = z.object({
	choice: z.string(),
	body: z.string().optional(),
	next: z.boolean().optional(),
	autoValidation: z.boolean().optional(),
});
type Submission = z.output<typeof submission>;
type Choice = { const: string; title: string };
type Form = {
	params: ElicitRequestFormParams;
	apply: (answer: Submission) => Record<string, unknown> | Promise<Record<string, unknown>>;
};
const allStates = ["pending", "validated", "cancelled"] as const;
const pageSize = 12;
const historyPageSize = 5;
const dialogLifetime = 5 * 60 * 1000;

const copy = {
	en: {
		heading: "Session Tasks · Questions",
		filter: { all: "All", pending: "To answer", validated: "Answered", automatic: "To review" },
		autoStatus: "Auto-validated",
		autoToggle: "Answer automatically with the recommendations",
		autoHelp:
			"Session Tasks saves each recommended choice after 60 seconds. Find the answers under To review.",
		autoSave: "Save setting",
		autoAt: "Automatic validation at",
		autoSkip: "Keep open for a manual answer",
		status: { pending: "To answer", validated: "Answered", cancelled: "Cancelled" },
		pending: "awaiting an answer",
		choose: "Choose an action",
		done: "Close",
		nextPage: "Older questions",
		recommended: "Recommended",
		reason: "Why",
		skip: "Skip for now",
		cancel: "Cancel question",
		reopen: "Reopen question",
		back: "Back to questions",
		followUp: "Ask a follow-up",
		custom: "Validate my own answer",
		body: "Your answer or follow-up",
		next: "Continue to the next question",
		history: "History",
		decision: "Validated answer",
		olderHistory: "Older exchanges",
		user: "You",
		assistant: "Assistant",
	},
	fr: {
		heading: "Session Tasks · Questions",
		filter: { all: "Toutes", pending: "À renseigner", validated: "Renseignées", automatic: "À vérifier" },
		autoStatus: "Auto-validée",
		autoToggle: "Répondre automatiquement avec les recommandations",
		autoHelp:
			"Session Tasks enregistre chaque choix recommandé après 60 secondes. Retrouve les réponses dans À vérifier.",
		autoSave: "Enregistrer le réglage",
		autoAt: "Validation automatique à",
		autoSkip: "Garder pour une réponse manuelle",
		status: { pending: "À renseigner", validated: "Renseignée", cancelled: "Annulée" },
		pending: "à renseigner",
		choose: "Choisir une action",
		done: "Fermer",
		nextPage: "Questions précédentes",
		recommended: "Recommandé",
		reason: "Pourquoi",
		skip: "Passer pour l’instant",
		cancel: "Annuler la question",
		reopen: "Rouvrir la question",
		back: "Revenir aux questions",
		followUp: "Demander une précision",
		custom: "Valider ma réponse libre",
		body: "Votre réponse ou votre demande de précision",
		next: "Enchaîner sur la question suivante",
		history: "Historique",
		decision: "Réponse validée",
		olderHistory: "Échanges précédents",
		user: "Vous",
		assistant: "Assistant",
	},
} as const;
type Copy = (typeof copy)[keyof typeof copy];

function browse(questions: Questions, input: Args, t: Copy): Form {
	const filter = questions.readPanelFilter(input.scope);
	const enabled = questions.autoValidationEnabled(input.scope);
	const statuses: readonly QuestionListStatus[] =
		filter === "all" ? allStates : [filter === "validated" ? "manual" : filter];
	const pages = statuses.map((status) =>
		questions.list(input.scope, status, input.before ?? Number.MAX_SAFE_INTEGER),
	);
	const items = pages.flatMap(({ items }) => items).sort((a, b) => b.position - a.position);
	const displayed = items.slice(0, pageSize);
	const choices: Choice[] = displayed.map((question) => ({
		const: question.id,
		title: `${formatQuestionTitle(question)} · ${question.automatic ? t.autoStatus : t.status[question.status]}`,
	}));
	const last = displayed.at(-1);
	if (last && (items.length > pageSize || pages.some(({ more }) => more))) {
		choices.push({ const: "older", title: t.nextPage });
	}
	for (const [key, title] of Object.entries(t.filter)) {
		choices.push({ const: key, title: key === filter ? `✓ ${title}` : title });
	}
	choices.push({ const: "settings", title: t.autoSave });
	choices.push({ const: "close", title: t.done });
	const params = formParams(
		`${t.heading}\n${pages[0]?.pending ?? 0} ${t.pending}\n${t.autoHelp}`,
		t,
		choices,
	);
	params.requestedSchema.properties = {
		autoValidation: { type: "boolean", title: t.autoToggle, default: enabled },
		...params.requestedSchema.properties,
	};
	return {
		params,
		apply({ choice, autoValidation }) {
			if (choice === "close") return { closed: true };
			if (autoValidation !== undefined && autoValidation !== enabled) {
				questions.setAutoValidation(input.scope, autoValidation);
			}
			const question = displayed.find(({ id }) => id === choice);
			if (question) return { questionId: question.id };
			if (choice === "older" && last) return { showList: true, before: last.position };
			if (choice === "settings") return { showList: true };
			const selected = questionFilter.safeParse(choice);
			if (selected.success) {
				questions.savePanelFilter(input.scope, selected.data);
				return { showList: true, filter: selected.data };
			}
			return { closed: true };
		},
	};
}

function formParams(message: string, t: Copy, choices: Choice[], detail = false): ElicitRequestFormParams {
	return {
		mode: "form",
		message,
		requestedSchema: {
			type: "object",
			properties: {
				choice: { type: "string", title: t.choose, oneOf: choices },
				...(detail
					? {
							body: { type: "string" as const, title: t.body, maxLength: 4000 },
							next: { type: "boolean" as const, title: t.next, default: false },
						}
					: {}),
			},
			required: ["choice"],
		},
	};
}

function questionMessage(question: QuestionDetail, t: Copy, locale: Args["locale"]): string {
	const options = question.options.map(
		({ position, label, description }) => `${position}. ${label}${description ? `\n${description}` : ""}`,
	);
	const recommended = question.options.find(({ position }) => position === question.recommendedOption);
	const eventValue = (event: QuestionDetail["events"][number]) =>
		[question.options.find(({ position }) => position === event.option)?.label, event.body]
			.filter(Boolean)
			.join(" · ");
	const recent = question.events.slice(-historyPageSize).map((event) => {
		const value = eventValue(event);
		if (event.kind === "reply" || event.kind === "follow_up") {
			return `${event.kind === "reply" ? t.assistant : t.user} · ${value}`;
		}
		const status = event.kind === "cancel" ? "cancelled" : event.kind === "reopen" ? "pending" : "validated";
		return `${event.automatic ? t.autoStatus : t.status[status]}${value ? ` · ${value}` : ""}`;
	});
	return [
		`${t.heading} · ${question.automatic ? t.autoStatus : t.status[question.status]}`,
		formatQuestionTitle(question),
		question.context,
		question.decision &&
			`${question.decision.automatic ? t.autoStatus : t.decision} · ${eventValue(question.decision)}`,
		question.autoValidationDueAt !== undefined &&
			`${t.autoAt} ${new Intl.DateTimeFormat(locale, { timeStyle: "medium" }).format(question.autoValidationDueAt)}`,
		question.autoValidationReason,
		...options,
		recommended &&
			question.reason &&
			`${t.recommended} · ${recommended.label}\n${t.reason} · ${question.reason}`,
		recent.length ? `${t.history}\n${recent.join("\n")}` : undefined,
	]
		.filter(Boolean)
		.join("\n\n");
}

function detail(
	questions: Questions,
	scope: string,
	question: QuestionDetail,
	t: Copy,
	locale: Args["locale"],
	eventId: string,
): Form {
	const open = question.status === "pending";
	const choices: Choice[] = open
		? [
				...question.options.map(({ position, label }) => ({
					const: String(position),
					title: position === question.recommendedOption ? `${label} · ${t.recommended}` : label,
				})),
				{ const: "custom", title: t.custom },
				{ const: "follow_up", title: t.followUp },
				{ const: "skip", title: question.autoValidationDueAt === undefined ? t.skip : t.autoSkip },
				{ const: "cancel", title: t.cancel },
			]
		: [{ const: "reopen", title: t.reopen }];
	const oldest = question.events.at(-historyPageSize)?.position;
	if (oldest !== undefined && (question.more || question.events.length > historyPageSize)) {
		choices.push({ const: "history", title: t.olderHistory });
	}
	choices.push({ const: "back", title: t.back }, { const: "close", title: t.done });
	return {
		params: formParams(questionMessage(question, t, locale), t, choices, open),
		async apply({ choice, body, next }) {
			const goNext = () => {
				if (!next) return { showList: true };
				const older = questions.list(scope, "pending", question.position);
				const nextQuestion =
					older.items[0] ??
					(older.pending > 0
						? questions
								.list(scope, "pending", Number.MAX_SAFE_INTEGER)
								.items.find(({ id }) => id !== question.id)
						: undefined);
				return nextQuestion ? { questionId: nextQuestion.id } : { showList: true };
			};
			if (choice === "history") return { questionId: question.id, before: oldest };
			if (choice === "back") return { showList: true };
			if (choice === "close") return { closed: true };
			if (choice === "skip") {
				if (question.autoValidationDueAt !== undefined) {
					questions.deferAutoValidation(scope, question.id, question.lifecycle, question.revision);
				}
				return { skipped: true, ...goNext() };
			}
			const selected = question.options.find(({ position }) => String(position) === choice);
			let mutation: Parameters<Questions["userEvent"]>[4];
			if (choice === "cancel" || choice === "reopen") mutation = { kind: choice };
			else if (selected) mutation = { kind: "validate", option: selected.position };
			else {
				const text = questionText.safeParse(body);
				if (!text.success) return { error: "answer_required", questionId: question.id };
				if (choice === "follow_up") {
					const saved = await clarifyQuestion(
						questions,
						{
							scope,
							questionId: question.id,
							eventId,
							lifecycle: question.lifecycle,
							revision: question.revision,
							body: text.data,
						},
						claudeClarification,
					);
					return {
						saved: "follow_up",
						questionId: question.id,
						...(saved.followUpReview
							? { followUpReview: true, questionTitle: formatQuestionTitle(question) }
							: {}),
					};
				}
				mutation = { kind: "validate", body: text.data };
			}
			questions.userEvent(scope, question.id, eventId, question.lifecycle, mutation, question.revision);
			return {
				saved: mutation.kind,
				questionTitle: formatQuestionTitle(question),
				...goNext(),
			};
		},
	};
}

export const questionsTool = "session_tasks_questions";

export function registerQuestions(server: McpServer, questions: Questions): void {
	const forms = new Map<string, { key: string; expires: number; form: Form }>();
	const result = (data: Record<string, unknown>, isError = false) => ({
		content: [{ type: "text" as const, text: JSON.stringify(data) }],
		structuredContent: data,
		...(isError ? { isError: true } : {}),
	});
	server.registerTool(
		questionsTool,
		{
			description:
				"Open the saved Questions list or an individual question in a native Claude dialog when requested by the user. The dialog's actual submitted choice is the only value that can record a decision, follow-up, cancellation or reopening.",
			inputSchema: args,
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		},
		async (input, context) => {
			const key = JSON.stringify(input);
			const submit = async (form: Form, content: unknown) => {
				const parsed = submission.safeParse(content);
				const field = form.params.requestedSchema.properties.choice;
				if (
					!parsed.success ||
					!field ||
					!("oneOf" in field) ||
					!field.oneOf.some((option) => option.const === parsed.data.choice)
				)
					return result({ error: "invalid_choice" }, true);
				return result(await form.apply(parsed.data));
			};
			try {
				const token = context.mcpReq.requestState<string>();
				if (token || context.mcpReq.inputResponses) {
					const pending = token ? forms.get(token) : undefined;
					if (!token || !pending || pending.key !== key || pending.expires <= Date.now()) {
						return result({ error: "question_dialog_expired" }, true);
					}
					forms.delete(token);
					const accepted = acceptedContent(context.mcpReq.inputResponses, "question");
					return accepted ? await submit(pending.form, accepted) : result({ closed: true });
				}
				const t = copy[input.locale];
				const eventId = randomUUID();
				const question = input.questionId
					? questions.get(input.scope, input.questionId, input.before)
					: undefined;
				if (question?.archived) return result({ error: "question_archived" }, true);
				const form = question
					? detail(questions, input.scope, question, t, input.locale, eventId)
					: browse(questions, input, t);
				if (context.mcpReq.envelope) {
					const now = Date.now();
					for (const [stored, value] of forms) if (value.expires <= now) forms.delete(stored);
					if (forms.size >= 128) return result({ error: "too_many_question_dialogs" }, true);
					forms.set(eventId, { key, expires: now + dialogLifetime, form });
					return inputRequired({
						inputRequests: { question: inputRequired.elicit(form.params) },
						requestState: eventId,
					});
				}
				const response = await context.mcpReq.elicitInput(form.params, { timeout: dialogLifetime });
				return response.action === "accept" ? await submit(form, response.content) : result({ closed: true });
			} catch (error) {
				return result({ error: error instanceof Error ? error.message : "question_dialog_failed" }, true);
			}
		},
	);
}
