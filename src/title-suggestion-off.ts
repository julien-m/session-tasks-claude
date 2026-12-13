/**
 * Claude build replacement for the Codex reformulation module. Codex polishes titles and text with its own CLI;
 * the Claude plugin never launches Codex in the background, so nothing is scheduled and originals stay as saved.
 * The exports mirror vendor/codex/src/title-suggestion.ts so the vendored MCP adapter links unchanged.
 */
import type { Reformulation } from "../vendor/codex/src/contract.ts";
import type { QuickAction, QuickActionSuggestion } from "../vendor/codex/src/quick-actions-contract.ts";

// The shared panel adapter uses the current host for explicit clarification requests.
export { claudeClarification as codexClarification } from "./claude-clarification.ts";

export const isTitlePending = (_taskId: string): boolean => false;
export function scheduleTaskTitle(
	_taskId: string,
	_description: string,
	_locale: "en" | "fr",
	_save: (title: string) => void,
	_purpose: "title" | "split" = "title",
): void {}
export const isInstructionReformulationFailed = (_id: string, _revision: number): boolean => false;
export const isReformulationPending = (_id: string, _revision: number, _kind?: string): boolean => false;
/** Returns false: nothing was queued, which the adapter reports as a deferred reformulation. */
export function scheduleReformulation(
	_source: { id: string; revision: number; title?: string; body: string },
	_locale: "en" | "fr",
	_save: (result: Reformulation) => void,
	_kind: "task" | "instruction" = "task",
): boolean {
	return false;
}
export const isCommentFormatPending = (_taskId: string, _commentId: string): boolean => false;
export function scheduleCommentFormat(
	_taskId: string,
	_commentId: string,
	_body: string,
	_save: (formatted: string) => void,
): boolean {
	return false;
}
export function scheduleNoteFormat(
	_scope: string,
	_revision: number,
	_body: string,
	_save: (formatted: string) => void,
): void {}
export async function suggestTitle(_description: string, _locale: "en" | "fr"): Promise<string | null> {
	return null;
}
export function scheduleActionSuggestion(
	_action: QuickAction,
	_locale: "en" | "fr",
	_suggestColor: boolean,
	_save: (suggestion: QuickActionSuggestion) => void,
): void {}
export async function suggestQuickAction(
	_body: string,
	_locale: "en" | "fr",
	_title?: string,
	_suggestColor = false,
): Promise<QuickActionSuggestion | null> {
	return null;
}
