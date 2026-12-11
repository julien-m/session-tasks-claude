---
description: View or change how often saved instructions apply in this chat
argument-hint: "[instruction title or ID and interval]"
---
Use the exact Session Tasks board scope from the hook.

- To show the cadence, call `session_tasks_instructions` with `moment: "turn"` and `includeDeferred: true`. Show the relevant titles or opening lines, IDs and intervals. An omitted interval means every turn. Treat this as a settings inventory.
- Change a cadence only if the user identifies one instruction and explicitly gives an interval. Read it with `session_tasks_get_instruction`, then use `session_tasks_set_instruction_cadence` with its exact ID, revision and audienceRevision. Show the resulting interval. A value of 1 restores every turn. Leave the text, audience and other moments in place.
- If the instruction is ambiguous, ask which one to change. On conflict, reread the instruction and reconcile before retrying.
