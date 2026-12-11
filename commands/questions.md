---
description: Open saved Session Tasks questions for this chat
---
Call the Session Tasks `session_tasks_questions` tool with the exact board scope from the hook and `locale` matching the conversation (`fr` or `en`). Start at the list. The native form collects the user's choice.

- On `answer_required`, tell the user to enter text in the answer field and reopen the same question.
- On `questionId`, open that question in the same tool and pass the returned `before` cursor only when present. On `showList`, return to the list and pass the returned `before` cursor only when present. On `closed`, end the dialog.
- Process a saved validation, cancellation or reopening with `session_tasks_question_pending` and acknowledge it after taking it into account. For a saved follow-up, reply in the question with `session_tasks_question_reply` and answer in chat before reopening it.
- Identify each saved answer by the returned `questionTitle`. A skipped or dismissed form is not an answer.
- If the client cannot open a form, list the saved questions with `session_tasks_question_list` and let the user answer in chat. Never submit the form's response or invent an answer for them.
