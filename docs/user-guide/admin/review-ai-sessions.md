---
title: Read a user's AI conversation
area: admin
audience: admin
platforms: [web]
questions:
  - How do I find a user's AI conversation?
  - How do I read all the AI answers in one conversation in order?
  - Why is an older chat missing from Sessions?
screens:
  - "admin-frontend/src/widgets/aiObservability/sessions/AiSessionsListView.tsx"
  - "admin-frontend/src/widgets/aiObservability/sessions/AiSessionDetailView.tsx"
  - "admin-frontend/src/widgets/aiObservability/traces/AiTraceDetailView.tsx"
added: ai-observability-sessions
---

# Read a user's AI conversation

## What it does

A session is one conversation: every AI answer that belongs together, in the order it happened.
Each chat thread is its own session. You can find one, read its timeline, and open any answer in it.

## How to use it

1. In the admin panel, open **AI Observability** and choose **Traces**, then switch to **Sessions**.
2. The list shows sessions from the last 7 days, newest first. Each row shows the session, who
   took part, when it started, how many answers it has, how long it ran, and its cost. When any
   answer has no price, the row shows tokens and **tokens only** instead of a cost.
3. To narrow the list, filter by **User id** or **Session id**, or set **From** and **To** (at most
   90 days apart).
4. Select a row to open the timeline. The header shows the totals. Answers run oldest first, each
   with its time, name, cost, and speed. A marker shows a pause of more than 5 minutes between
   answers.
5. Select **Open trace** on an answer to see its spans. Input and output on an answer marked
   sensitive stay hidden until you open them.
6. From a trace, select **Session** in its header to return to the timeline.

## Intended use

Use this to follow what a person asked and what the AI replied across a whole conversation.
Conversations can contain personal details, so treat them like the answers themselves. The
timeline lists the oldest 500 answers and says so when a session has more.

Chats from before sessions shipped have no session, so they do not appear here. Find them under
**Traces**.

## Related

- [Find what users said about AI answers](review-ai-feedback.md)
