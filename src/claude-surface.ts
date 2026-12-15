/** Names of the Claude plugin surfaces derived from its manifests. */
export const PLUGIN_NAME = "session-tasks";
export const MCP_SERVER_NAME = "session-tasks";
export const TOOL_PREFIX = `mcp__plugin_${PLUGIN_NAME}_${MCP_SERVER_NAME}__`;

/**
 * Codex agent tools that Claude exposes unchanged. Panel tools (task_panel_*), the native tab opener and the
 * MCP-app message confirmations need the Codex desktop host and stay out of the Claude catalog.
 */
export const SHARED_AGENT_TOOLS = [
	"session_tasks_add_action",
	"session_tasks_confirm_action",
	"session_tasks_comment_notifications",
	"session_tasks_acknowledge_comment",
	"session_tasks_edit_notifications",
	"session_tasks_acknowledge_edit",
	"session_tasks_add",
	"session_tasks_note",
	"session_tasks_add_note",
	"session_tasks_note_change",
	"session_tasks_note_history",
	"session_tasks_list",
	"session_tasks_get",
	"session_tasks_instructions",
	"session_tasks_instruction_projects",
	"session_tasks_get_instruction",
	"session_tasks_edit_instruction",
	"session_tasks_set_instruction_cadence",
	"session_tasks_add_instruction",
	"session_tasks_move",
	"session_tasks_edit",
	"session_tasks_cancel",
	"session_tasks_restore",
	"session_tasks_claim",
	"session_tasks_settle",
	"session_tasks_comment",
	"session_tasks_comments",
	"session_tasks_attachment",
	"session_tasks_question_add",
	"session_tasks_question_list",
	"session_tasks_question_get",
	"session_tasks_question_record_chat",
	"session_tasks_question_answer_batch",
	"session_tasks_question_manage",
	"session_tasks_question_changes",
	"session_tasks_question_pending",
	"session_tasks_question_validate_follow_up",
	"session_tasks_question_reply",
	"session_tasks_question_ack",
] as const;

/** Claude-only access to the saved quick actions and the native Questions dialog. */
export const CLAUDE_ONLY_TOOLS = ["session_tasks_actions", "session_tasks_questions"] as const;

/** Tools the hooks name on every turn; loaded upfront so Claude does not call them before their schema is known. */
export const ALWAYS_LOADED_TOOLS = [
	"session_tasks_instructions",
	"session_tasks_list",
	"session_tasks_add",
	"session_tasks_claim",
	"session_tasks_settle",
	"session_tasks_note",
	"session_tasks_add_note",
	"session_tasks_confirm_action",
	"session_tasks_question_add",
	"session_tasks_question_list",
	"session_tasks_question_get",
	"session_tasks_question_record_chat",
	"session_tasks_question_answer_batch",
	"session_tasks_question_pending",
	"session_tasks_question_ack",
	"session_tasks_question_validate_follow_up",
] as const satisfies readonly (typeof SHARED_AGENT_TOOLS)[number][];
