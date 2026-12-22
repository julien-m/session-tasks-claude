# Session Tasks for Claude Code

Claude Code port of the Codex Session Tasks plugin. Version 0.12.0 resolves project folders automatically. See [the vendor lock](vendor/codex-lock.json) for the corresponding Codex version and commit.

Claude Code and Codex share one task store: the per-chat queue, Notes, comments, verification evidence, saved instructions and quick actions and questions. An instruction or action saved in one host is visible in the other with the same ID and the same original text. Nothing is copied or synchronized: both hosts open the same local SQLite database.

On startup, Session Tasks repairs an existing schema v4 database if its question receipt table is missing the `legacy` column. Existing chat receipts and question decisions are preserved.

Timed and cross-chat validations stay unread for the owning session until Claude acknowledges them. Claude reviews unread decisions on resume and during its next turn, even when channel delivery is unavailable. To test immediate delivery in an open Claude Code session during the Channels preview, launch it with `MCP_PROTOCOL_NEGOTIATION=legacy SESSION_TASKS_CLAUDE_CHANNEL=1 claude --dangerously-load-development-channels plugin:session-tasks@session-tasks-local` and accept Claude Code's prompt for this local plugin. The signal asks Claude to read its own saved decisions. It carries no answer text and does not acknowledge the decision.

Requirements: macOS, Node.js 22.18 or later on `PATH`, Claude Code 2.1.337 or later (tested version), and the same user account as Codex.

## How it works

- **Shared storage.** The plugin uses the database Codex uses: `~/Library/Application Support/Session Tasks/tasks.sqlite3`, or `SESSION_TASKS_DB` when set. The task, instruction, note, comment and action logic is the Codex code, vendored byte for byte in `vendor/codex/` and pinned in `vendor/codex-lock.json`.
- **Host metadata.** `claude-host.sqlite3`, next to the shared database (or `SESSION_TASKS_CLAUDE_HOST_DB`), records only Claude session roots and explicit project links. It holds no tasks, instructions or actions.
- **Chat isolation.** Each Claude session gets its own board, keyed `claude:<session_id>`. A resumed session (`claude --resume`) keeps its board. Chat-scoped instructions, actions, tasks and Notes of one chat never appear in another chat, in either host.
- **Scope rules.** **Everywhere** instructions and global actions apply in every Claude session. **Selected projects** and **All projects except…** instructions, and project-restricted actions, use the session's resolved project.

Notes support up to 500 KiB per chat and retain their previous revisions. Use the note tool’s summary when only the revision and size are needed, or read a long note one page at a time.

## Automatic project recognition

Open Claude Code in a folder registered in Codex. Both hosts use the closest registered root, including subdirectories and symlinks. When multiple projects name the same folder, its primary registration takes precedence over additional roots. Existing and newly registered projects are recognized without a link or a previous chat. Codex honors the project explicitly assigned to a chat.

A manual link can resolve a tie or assign a folder with no matching registered root to an existing project:

```sh
node <plugin>/dist/session-tasks.mjs suggest --root /path/to/repo           # shows candidates and the resolved project
node <plugin>/dist/session-tasks.mjs link --root /path/to/repo --project <codex-project-id>
node <plugin>/dist/session-tasks.mjs links                                  # lists the links
node <plugin>/dist/session-tasks.mjs unlink --root /path/to/repo
node <plugin>/dist/session-tasks.mjs doctor --root /path/to/repo            # database, schema, registry and link status
```

`<plugin>` is this checkout. The root is the Claude project directory (`CLAUDE_PROJECT_DIR`). A link is checked against the current Codex registry when it is used. A unique registered project takes precedence over an old manual link. If several projects share the best matching root, only a link to one of those projects resolves the tie.

## Lifecycle hooks

The hooks call the vendored Codex `taskHook`. Start, each-turn and finish instructions, their deduplication and the Stop limit therefore keep the Codex rules.

| Claude event | Behavior |
|---|---|
| `SessionStart` (`startup`, `resume`) | Supplies the board scope. When start instructions apply, asks Claude to read them with `moment="start"` and apply them once. If the same instruction also applies to the turn, it is applied once. |
| `SessionStart` (`clear`) | Treated as a new chat start (`startup`). |
| `SessionStart` (`compact`) | Supplies the board scope again, without reapplying start instructions. |
| `UserPromptSubmit` | Supplies the board, the task workflow and pending comments or edits. When each-turn instructions apply, asks Claude to read them fresh. Claude's `prompt_id` is the Codex `turn_id`. |
| `Stop` | Asks Claude to review the board silently and resume authorized work, at most 3 passes per turn while the board changes. Otherwise applies finish instructions once per turn. Claude reports a result or blocker when the user still needs one. |

Hook output never contains saved instruction, action or task text. Claude reads the original text through `session_tasks_instructions`.

Claude may answer a prompt literally, whether it is one word or a plugin command, so the Claude wrapper ends the context with an ordered checklist that names the full tools. `SessionStart` records a pending start in `claude-host.sqlite3` when start instructions apply. The first `UserPromptSubmit` of the session consumes it and lists the steps in this order: 1) start instructions, 2) each-turn instructions, 3) the action code the user's own `/session-tasks:action` minted. Finish stays with the `Stop` hook. `resume` and `clear` set the pending start again, while `compact` does not. Codex deduplication still applies: an instruction that covers several moments is applied once. The workflow tools the hooks need upfront, including question registration and pending updates, carry the documented `_meta["anthropic/alwaysLoad"]`. Claude Code then loads them upfront instead of deferring them behind tool search.

## Claude surfaces

| Codex surface | Claude Code equivalent |
|---|---|
| Agent MCP tools (`session_tasks_*`) | Shared tools keep their names and input schemas, exposed as `mcp__plugin_session-tasks_session-tasks__<tool>`. |
| Chat edit of an instruction (`session_tasks_get_instruction`, then `session_tasks_edit_instruction`) | Identical: explicit request, ID, text and audience revisions, in-place update that keeps assignments and moments, conflict on stale revisions, no duplicate. |
| Quick action shortcut click | `/session-tasks:action <title or ID>`, typed by the user. Only that prompt mints a one-use code. Claude redeems it with `session_tasks_confirm_action`, which returns the saved text unchanged. Listing or saving an action never runs it. |
| Action list in the panel | `/session-tasks:actions`, through the read-only `session_tasks_actions` tool (no text returned). |
| **Resume** button | `/session-tasks:resume`. |
| Native panel (`task_panel_*`), side-panel tab, `open_session_tasks`, MCP app message confirmations | The Codex panel endpoints stay private. Saved questions open via `/session-tasks:questions` in Claude Code’s native forms. |
| Background reformulation through the Codex CLI | Not run from Claude. Original text is saved and used unchanged. Codex shows the original until it reformulates. |

## Install

1. Build the plugin from this checkout:
   ```sh
   npm ci && npm run build
   ```
2. Add the local marketplace and install the plugin in Claude Code:
   ```sh
   claude plugin marketplace add /path/to/session-tasks
   claude plugin install session-tasks@session-tasks-local
   ```
   Claude Code copies the plugin, including `dist/`, into its plugin cache. Rebuild and reinstall (`claude plugin update session-tasks@session-tasks-local`) after changes. Restart Claude Code, then check the hooks with `/hooks` and the tools with `/mcp`.
3. Use `suggest` or `doctor` to check a folder's project.

For a single session without installing: `claude --plugin-dir /path/to/session-tasks`.

Once installed at user scope, the hooks run in every Claude Code session and use the shared personal database.

## Uninstall

```sh
claude plugin uninstall session-tasks@session-tasks-local
claude plugin marketplace remove session-tasks-local
```

Uninstalling leaves the shared database untouched; Codex keeps using it. `claude-host.sqlite3` (links and session roots) can be deleted afterwards.

## Verification

| Command (cwd: this checkout) | What it proves |
|---|---|
| `npm run check` | Formatting, types, build, and tests against a temporary shared database. The tests use the real entry points of both hosts: Codex `hook.mjs` and `stdio-server.mjs`, rebuilt from the pinned commit and any lock overrides, and Claude `dist/*.mjs`. |
| `npm run vendor:check` | The vendored files match `vendor/codex-lock.json`. |
| `npm run verify-live` | Seeds start, turn and finish instructions and a canary action through the Codex entry points into a temporary database, then runs an ephemeral `claude -p` session with `--plugin-dir`. It checks each moment's read (ID and exact text), the Notes witnesses, that `Stop` produces no second reply in the default case, that the canary did not run, and that the personal database did not change. Costs one model run. |
| `npm run verify-live -- --action` | Same setup; the prompt is `/session-tasks:action Witness action`. Checks the confirmed action and its witness. |
| `npm run verify-live -- --installed --action` | Exercises the same first-prompt action with the plugin loaded from the active Claude installation, using a temporary Session Tasks database. |

The tests need the Codex checkout named in `vendor/codex-lock.json` (override: `SESSION_TASKS_CODEX_REPO`), with its `node_modules` installed. They never write to it. The test and live environments set `SESSION_TASKS_CODEX_CLI=/usr/bin/false`, so the pinned Codex server never starts background Codex CLI reformulations.

## Instruction cadence

Set a cadence when creating an instruction with the Claude plugin, or ask Claude to change the cadence of a saved instruction. For example, “Apply my documentation reminder every three turns.” Omit the cadence for the existing behavior, or set it to 1 to restore every turn.

A cadence of 3 uses user turns 1, 4, 7 and so on. The counter belongs to the current chat, starts at its first user turn after upgrading, and survives resuming the session. Replaying a hook with the same turn ID does not advance it. The startup and end-of-turn moments are independent.

To inspect the cadence before requesting a change, run /session-tasks:instruction-cadence. The command can list the instructions that apply to the current chat, including those which are between scheduled turns, and change a cadence when you identify the instruction and give a number.

## Questions

Run `/session-tasks:questions` to open the saved questions for the current Claude Code session. The list shows the number awaiting an answer and keeps the selected **All**, **To answer**, or **Answered** filter when reopened. Cancelled questions remain visible in **All**.

Each title starts with its stable question number, for example **Q85 · Export label**. Open a question to see a short paragraph describing the situation, what you need to decide, and why Claude recommends a choice. The paragraph explains what that choice lets proceed or leaves blocked. The choices explain their practical consequences. A simple question says what information is missing and what it unlocks. The same form has the most recent exchanges and access to older history. Submit a proposed choice to validate it. Choose **Validate my own answer** for a written response, or **Ask a follow-up** to continue the discussion without validating. A separate Claude turn saves the clarification in the question. The form reopens so you can read the reply in its history. Choose **Continue to the next question** to advance after a validation or skip. A skip leaves the question open. A cancellation removes it from the pending count and can be reopened from its history.

Every new or edited decision, including a request for permission, needs at least one selectable choice and a recommendation with its reason. Claude cannot save a decision whose recommendation appears only in prose. When only you can supply a fact, the question names it in `missingInformation`, has no choices and stays manual. Existing questions and answers are preserved.

In the Questions list, check **Answer automatically with the recommendations** and choose **Save setting**. Session Tasks saves the recommended choice after 60 seconds on eligible pending and new questions. Editing or reopening a question leaves it for manual review, even if a recommendation is added later. The owning chat can then read the recorded decision. The setting is off by default and belongs to the current session. The deadline runs when the form is closed and protects a manual answer started before the deadline. Answering, discussing a question, or choosing **Keep open for a manual answer** stops its automatic validation. Turning the setting off cancels the outstanding deadlines. Find the saved choices in **To review**, where they remain after the owning chat acknowledges them. Reopen a question to choose differently.

The Claude hook asks the assistant to save every question that expects your answer before asking it. A clear answer sent in chat validates the original question in the same turn and lowers the pending count. You can give your choice while asking Claude to update the question. A clear decision submitted as a follow-up also validates it when Claude reviews the message. A content edit alone or a request for clarification leaves it pending. A decision submitted in the dialog is reviewed and acknowledged after it is taken into account. Each host keeps its own chat identity. Several human messages delivered in the same turn keep their individual verification fingerprints. Upgrade Codex and Claude together when they share the database, since this release migrates the Questions receipts to schema version 4.

Claude Code uses its native MCP forms for Questions. The Codex graphical side panel is specific to Codex Desktop. A Claude client without form support can still list and answer the saved questions in chat.

In the chat where the questions were saved, say “Answer these questions with your recommendations” to apply each saved recommendation and validate its question in **Questions**. Questions without a saved recommendation stay pending. Approval requirements for specific decisions still apply. From a side chat, you can validate an already identified card in the owning chat. The owning chat reads that saved decision when its hook reviews pending updates.

Say “Choose A for every pending question” to save the first displayed choice across the entire pending set on the same board. Missing choices and stale targets stop the whole batch. In chat, you can edit a pending question, remove or restore a question, and inspect its revision history.

You can also ask to edit or remove a specific passage in Notes, clear the whole note, or restore a saved version. Tasks can be edited, cancelled and restored from chat. Archived questions and cancelled tasks keep their history.

## Updating the vendored core

The lock keeps the project-root resolver at its published recognition commit until it is part of the shared core release. The other files use the core release commit. Set the new commit in `vendor/codex-lock.json`, run `npm run vendor:sync`, then `npm run check`. `schema-guard.ts` refuses a shared database whose `user_version` is newer than the vendored schema, and the hook reports it in a system message. The surface test fails if a shared tool disappears or changes its schema.

## Limitations

- **Live application** of start and turn instructions still depends on the model following the hook context; only finish is enforced, by the `Stop` hook. Observed with Sonnet on 2026-12-07, with the final adapter (ordered checklist and tools loaded upfront):
  - 3 of 3 runs with `/session-tasks:action` as the first prompt applied start, turn, action and finish once each, in that order, with no tool error.
  - 1 of 1 run with a one-word prompt applied all three moments.

  Before the fix, 1 of 2 runs with an action as the first prompt skipped the start instruction.
- **Isolated Claude config.** Installation, hook dispatch and the MCP catalog can be tested in a disposable `CLAUDE_CONFIG_DIR`. Model runs also require a signed-in Claude profile. The `--installed` check uses the active profile and keeps the Session Tasks witnesses in a temporary database.
- **Task panel controls.** Task validation, unblocking, claim release, restore and panel task creation remain in Codex. Question decisions can be submitted in Claude Code or Codex.
- **Concurrent note appends.** If Claude appends twice to the same Notes revision, the second call gets `conflict` and must reread, as in Codex.
