---
description: Open or answer saved Session Tasks questions for this chat
---
When the user asks you to answer saved questions, use the exact scope of the chat that owns them. A correction from Notes to Questions can carry forward a clear earlier answer request in the same chat. Use the current correction as the verified source and require an explicit choice or delegation before validating. Identify the targets with `session_tasks_question_list` and `session_tasks_question_get`. If the user delegates the choice, select each saved `recommendedOption` returned by `session_tasks_question_get`. Leave a question open if it has no recommendation or needs separate approval of the specific choice.

Use `session_tasks_question_record_chat` with `kind: validate`, the verified current human prompt and exact excerpt, the one-based choice, and the current lifecycle and revision. Use `session_tasks_question_answer_batch` if asked to apply one fixed choice to a group. Verify the saved validation and acknowledge it before reporting success. If the cards belong to another chat or the current message has no matching receipt, direct the user to repeat the request in the chat that owns them. Do not use Notes as a substitute.

When the user asks to open Questions, call the Session Tasks `session_tasks_questions` tool with the exact board scope from the hook and `locale` matching the conversation (`fr` or `en`). Start at the list. The native form collects the user's choice.

- On `answer_required`, tell the user to enter text in the answer field and reopen the same question.
- On `questionId`, open that question in the same tool and pass the returned `before` cursor only when present. On `showList`, return to the list and pass the returned `before` cursor only when present. On `closed`, end the dialog.
- Read `session_tasks_question_pending`. For a new follow-up that states the user's clear choice, use `session_tasks_question_validate_follow_up` and verify the question is validated. For a clarification, use `session_tasks_question_reply` and answer in chat before reopening it. Acknowledge a validation, cancellation or reopening after taking it into account.
- Identify each saved answer by the returned `questionTitle`. A skipped or dismissed form is not an answer.
- If the client cannot open a form, list the saved questions with `session_tasks_question_list` and let the user answer in chat. Let the user submit their own form response.
