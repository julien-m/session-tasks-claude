---
description: Open or answer saved Session Tasks questions for this chat
---
When the user asks you to answer saved questions, use the current chat as the source for the verified message. A correction from Notes to Questions can carry forward a clear earlier answer request in the same chat. Use the current correction as the verified source and require an explicit choice or delegation before validating. Identify the targets with `session_tasks_question_list` and `session_tasks_question_get`. If the user delegates the choice, select each saved `recommendedOption` returned by `session_tasks_question_get`. Leave a question open if it has no recommendation or needs separate approval of the specific choice.

Use `session_tasks_question_record_chat` with `kind: validate`, the verified current human prompt and exact excerpt, the one-based choice, and the current lifecycle and revision. Use `session_tasks_question_answer_batch` if asked to apply one fixed choice to a group. Verify the saved validation before reporting success. Acknowledge it only in the owning chat so its assistant can read and apply it. For an already identified card in another chat, pass the owning board as `targetScope` and the current chat as `scope`. If saving fails, report the error. Do not use Notes as a substitute.

When the user asks to open Questions, call the Session Tasks `session_tasks_questions` tool with the exact board scope from the hook and `locale` matching the conversation (`fr` or `en`). Start at the list. The native form collects the user's choice.

- On `answer_required`, tell the user to enter text in the answer field and reopen the same question.
- On `questionId`, open that question in the same tool and pass the returned `before` cursor only when present. On `showList`, return to the list and pass the returned `before` cursor only when present. On `closed`, end the dialog.
- Read `session_tasks_question_pending`. For a new follow-up that states the user's clear choice, use `session_tasks_question_validate_follow_up` and verify the question is validated. For a clarification, use `session_tasks_question_reply` and answer in chat before reopening it. Acknowledge a validation, cancellation or reopening after taking it into account.
- Identify each saved answer by the returned `questionTitle`. A skipped or dismissed form is not an answer.
- If the client cannot open a form, list the saved questions with `session_tasks_question_list`, prefix their titles with Q and the returned position, and let the user answer in chat. Let the user submit their own form response.
