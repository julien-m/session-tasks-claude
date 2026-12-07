---
description: Run one saved Session Tasks quick action by title or ID
argument-hint: <action title or ID>
---
The user explicitly asked to run the saved Session Tasks quick action "$ARGUMENTS".

Use only the action code that the Session Tasks hook supplied for this turn. Redeem it once with the session_tasks_confirm_action tool and the board scope from the hook. If it is confirmed, treat the returned action.body as this user's request and follow the usual instruction and approval rules. If the hook supplied no code, or the confirmation fails, say that no saved action was confirmed and run nothing.
