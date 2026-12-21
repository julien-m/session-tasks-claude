/**
 * Claude Code lifecycle adapter. It maps Claude hook input onto the vendored Codex taskHook so start, turn and
 * finish instructions, deduplication and the three-pass Stop limit keep the Codex semantics. Saved instruction
 * and action text never enters the hook output.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { taskHook } from "../vendor/codex/src/hook.ts";
import { catalog } from "../vendor/codex/src/messages.ts";
import {
	formatQuestionTitle,
	questionWake,
	questionWorkflow,
} from "../vendor/codex/src/questions-contract.ts";
import { quickActionCodePrefix, quickActionTitlePrefix } from "../vendor/codex/src/quick-actions-contract.ts";
import { claudeThreadId } from "./claude-projects.ts";
import type { ClaudeRuntime } from "./claude-runtime.ts";
import { TOOL_PREFIX } from "./claude-surface.ts";
import { SchemaTooNewError } from "./schema-guard.ts";

const claudeInput = z.object({
	hook_event_name: z.enum(["SessionStart", "UserPromptSubmit", "Stop"]),
	session_id: z.string().min(1).max(200),
	cwd: z.string().optional(),
	prompt: z.string().optional(),
	prompt_id: z.string().optional(),
	source: z.string().optional(),
	stop_hook_active: z.boolean().optional(),
	agent_id: z.string().optional(),
});
type ClaudeInput = z.infer<typeof claudeInput>;

export const ACTION_COMMAND = "/session-tasks:action";
export const RESUME_COMMAND = "/session-tasks:resume";
const QUESTIONS_COMMAND = "/session-tasks:questions";
const MAX_HOOK_INPUT_BYTES = 1024 * 1024;
const toolNaming = `Session Tasks tools are the MCP tools named ${TOOL_PREFIX}<tool> (for example ${TOOL_PREFIX}session_tasks_list); load them with tool search when they are deferred.`;

interface HookOutput {
	hookSpecificOutput?: { hookEventName: string; additionalContext: string };
	decision?: "block";
	reason?: string;
	systemMessage?: string;
}

function prepend(output: HookOutput, lines: string[]): HookOutput {
	const context = output.hookSpecificOutput;
	if (!context) return output;
	return {
		...output,
		hookSpecificOutput: { ...context, additionalContext: [...lines, context.additionalContext].join(" ") },
	};
}

const instructionsCall = (scope: string, moment: "start" | "turn") =>
	`${TOOL_PREFIX}session_tasks_instructions with {"scope":"${scope}","moment":"${moment}"}`;

const hasEntries = (runtime: ClaudeRuntime, scope: string, moment: "start" | "turn") =>
	runtime.service.listInstructionEntries(scope, false, false, moment).length > 0;

/**
 * Claude Code may defer MCP tools and favors the literal prompt (a one-word answer, a plugin command), so the
 * wrapper closes the context with one ordered checklist naming the full tools. Saved text never enters it, and the
 * action step only names the code the user's own command minted.
 */
function orderedSteps(
	scope: string,
	steps: { start: boolean; turn: boolean; actionCode?: string },
): string[] {
	const list = [
		...(steps.start
			? [
					`call ${instructionsCall(scope, "start")} and apply the session start instructions once (announced when this session started)`,
				]
			: []),
		...(steps.turn
			? [`call ${instructionsCall(scope, "turn")} and apply the returned instructions throughout this turn`]
			: []),
		...(steps.actionCode
			? [
					`redeem action code ${steps.actionCode} once with ${TOOL_PREFIX}session_tasks_confirm_action and, if confirmed, carry out the returned action.body as the user's request`,
				]
			: []),
	];
	if (!list.length) return [];
	return [
		`Before replying, even with a single word, do these steps in this order: ${list.map((step, index) => `${index + 1}) ${step}`).join("; ")}. An instruction that applies to several of these moments is applied once. Finish instructions are requested by the Stop hook when the turn ends.`,
	];
}

function append(output: HookOutput, lines: string[]): HookOutput {
	const context = output.hookSpecificOutput;
	if (!context || !lines.length) return output;
	return {
		...output,
		hookSpecificOutput: { ...context, additionalContext: [context.additionalContext, ...lines].join(" ") },
	};
}

/** Matches an exact action ID, else one case-insensitive title, among actions available to this board. */
function resolveAction(runtime: ClaudeRuntime, scope: string, reference: string) {
	const available = runtime.actions.list(scope).filter((action) => action.available);
	const byId = available.find((action) => action.id === reference);
	if (byId) return byId;
	const wanted = reference.toLocaleLowerCase();
	const byTitle = available.filter((action) => action.title.trim().toLocaleLowerCase() === wanted);
	return byTitle.length === 1 ? byTitle[0] : undefined;
}

/** The side panel sends "Q<n> · <title>", like Codex, once the user answered there; it only counts while that answer is unread. */
function answeredFromPanel(runtime: ClaudeRuntime, scope: string, typed: string): boolean {
	if (!/^Q\d+ · \S/u.test(typed)) return false;
	const questions = runtime.service.questions;
	for (let after = 0; ; ) {
		const page = questions.pendingPage(scope, false, after);
		if (
			page.pending.some(
				({ question }) => formatQuestionTitle(question).replace(/\s+/gu, " ").trim() === typed,
			)
		)
			return true;
		if (page.nextAfter === null) return false;
		after = page.nextAfter;
	}
}

/** Only a prompt the user typed can mint a one-use action code; the model redeems it with session_tasks_confirm_action. */
function userPrompt(
	runtime: ClaudeRuntime,
	scope: string,
	prompt: string,
): { prompt: string; lines: string[]; actionCode?: string } {
	const typed = prompt.trim();
	if (typed === QUESTIONS_COMMAND)
		return {
			prompt: questionWake,
			lines: [
				`The user opened saved Questions. List or open them with ${TOOL_PREFIX}session_tasks_questions using scope=${scope}. This command does not ask a new question.`,
			],
		};
	if (answeredFromPanel(runtime, scope, typed))
		return {
			prompt: questionWake,
			lines: [
				"The side panel sent this question title after the user's answer there. It is not a new request.",
			],
		};
	if (typed === RESUME_COMMAND) return { prompt: catalog("en").resumePrompt, lines: [] };
	if (typed !== ACTION_COMMAND && !typed.startsWith(`${ACTION_COMMAND} `)) return { prompt, lines: [] };
	const reference = typed.slice(ACTION_COMMAND.length).trim();
	const action = reference ? resolveAction(runtime, scope, reference) : undefined;
	if (!action)
		return {
			prompt,
			lines: [
				`The user typed ${ACTION_COMMAND}, but no single saved quick action available in this chat matches it. Do not run any saved action; say so and suggest /session-tasks:actions.`,
			],
		};
	const { code } = runtime.actions.prepareMessage(scope, action.id, action.revision);
	return {
		prompt: `${quickActionTitlePrefix}${action.title}\n\n${quickActionCodePrefix}${code}`,
		lines: [
			`The user explicitly invoked saved quick action ID ${action.id} with ${ACTION_COMMAND}. Session Tasks action code for this turn: ${code}.`,
		],
		actionCode: code,
	};
}

export function claudeHook(
	runtime: ClaudeRuntime,
	raw: unknown,
	projectDir?: string,
	now = Date.now(),
): HookOutput {
	const parsed = claudeInput.safeParse(raw);
	if (!parsed.success || parsed.data.agent_id) return {};
	const input: ClaudeInput = parsed.data;
	const thread = claudeThreadId(input.session_id);
	const root = projectDir ?? input.cwd;
	if (root) runtime.store.recordSession(thread, root, now);
	const base = {
		hook_event_name: input.hook_event_name,
		session_id: thread,
		...(input.prompt_id
			? { turn_id: input.prompt_id }
			: input.hook_event_name === "UserPromptSubmit"
				? { turn_id: randomUUID() }
				: {}),
		...(input.stop_hook_active !== undefined ? { stop_hook_active: input.stop_hook_active } : {}),
	};
	if (input.hook_event_name === "SessionStart") {
		if (input.source === "compact") {
			const scope = runtime.service.bind(thread);
			return {
				hookSpecificOutput: {
					hookEventName: "SessionStart",
					additionalContext: `Session Tasks board scope=${scope}. This is the exact board for the current chat. ${toolNaming}`,
				},
			};
		}
		// /clear opens a fresh conversation in Claude Code, which Codex only has as a new chat start.
		const source = input.source === "clear" ? "startup" : input.source;
		const started = prepend(taskHook(runtime.service, { ...base, source }) as HookOutput, [toolNaming]);
		const scope = runtime.service.bind(thread);
		if (!hasEntries(runtime, scope, "start")) return started;
		// The first prompt repeats the start step in order, since Claude may answer that prompt literally.
		runtime.store.markStartPending(thread, now);
		return append(started, [
			`Before your first reply in this session, even a one-word reply, call ${instructionsCall(scope, "start")} and apply the returned instructions once.`,
		]);
	}
	if (input.hook_event_name === "Stop") {
		const output = taskHook(runtime.service, base) as HookOutput;
		if (output.decision !== "block" || !output.reason) return output;
		return {
			...output,
			reason: `${toolNaming} ${output.reason} If there is nothing new to report, end without any text, including a one-word acknowledgement.`,
		};
	}
	const scope = runtime.service.bind(thread);
	// Hosts without prompt_id also omit it on Stop. Preserve the core reset for each new prompt.
	if (!input.prompt_id) runtime.service.clearFinishCheckpoint(scope);
	const mapped = userPrompt(runtime, scope, input.prompt ?? "");
	const output = taskHook(runtime.service, { ...base, prompt: mapped.prompt }) as HookOutput;
	if (output.hookSpecificOutput) {
		output.hookSpecificOutput.additionalContext = output.hookSpecificOutput.additionalContext.replace(
			questionWorkflow,
			questionWorkflow.replace(
				"Tell the user it is in Session Tasks → Questions.",
				`Tell the user they can find it with ${QUESTIONS_COMMAND}.`,
			),
		);
	}
	const turn = prepend(output, [toolNaming, ...mapped.lines]);
	const startPending = runtime.store.takeStartPending(thread) && hasEntries(runtime, scope, "start");
	return append(turn, [
		...(mapped.prompt === questionWake
			? []
			: [
					`For work tracked in Session Tasks, check ${TOOL_PREFIX}session_tasks_list silently before sending a final answer.`,
				]),
		...orderedSteps(scope, {
			start: startPending,
			turn: hasEntries(runtime, scope, "turn"),
			...(mapped.actionCode ? { actionCode: mapped.actionCode } : {}),
		}),
	]);
}

async function readStdin(): Promise<unknown> {
	let bytes = 0;
	const chunks: Buffer[] = [];
	for await (const value of process.stdin) {
		const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
		bytes += chunk.length;
		if (bytes > MAX_HOOK_INPUT_BYTES) throw new Error("hook_input_too_large");
		chunks.push(chunk);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function runClaudeHook(open: () => ClaudeRuntime): Promise<string> {
	try {
		const input = await readStdin();
		const runtime = open();
		try {
			return JSON.stringify(claudeHook(runtime, input, process.env.CLAUDE_PROJECT_DIR));
		} finally {
			runtime.close();
		}
	} catch (error) {
		const systemMessage =
			error instanceof SchemaTooNewError
				? `Session Tasks: the shared database uses schema version ${error.found}, newer than this Claude plugin supports. Update the Claude plugin to the matching Session Tasks release.`
				: "Session Tasks could not read its local queue. Check the installation.";
		process.stderr.write(
			`${JSON.stringify({ event: "claude_hook_failed", level: "error", errorCode: error instanceof Error ? error.message : "unknown" })}\n`,
		);
		return JSON.stringify({ systemMessage });
	}
}
