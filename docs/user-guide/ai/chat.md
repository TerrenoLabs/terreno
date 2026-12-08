---
title: Chat with the AI assistant
area: ai
audience: user
platforms: [web, ios, android]
questions:
  - How do I ask the AI a question?
  - How do I start, rename, or delete a chat, or attach a file?
  - How do I rate an answer?
  - What happens to an answer if I refresh the page or lose my connection?
  - Can I open the same chat on two devices, or type while the assistant is answering?
  - Can I stop an answer and send something new while the assistant is answering?
screens: [example-frontend/app/(tabs)/ai.tsx]
added: user-guide-backfill
updated: durable-gpt-chat
---

# Chat with the AI assistant

## What it does

The **AI** tab is a chat with an AI assistant. It keeps each conversation under **Chats**
so you can come back to it later.

## How to use it

1. Open the **AI** tab.
2. Type in **Type a message...** and tap **Send**. The answer appears as it is written.
3. To start a fresh conversation, tap **New chat** (the plus button next to **Chats**).
4. To return to an earlier conversation, tap it under **Chats**.

To rename a chat, edit its title in the list and save it. To delete one, use its delete
button in the list. To rate an answer, tap **Thumbs up** or **Thumbs down** under it. A box
then appears under the rating: type what was good or wrong and tap **Send**; **Thanks for the
feedback** confirms it. If you reopen the chat later, the box shows again; sending a new comment
replaces your earlier one. Tap **Copy message** to copy an answer's text. When the attach button shows next to the message
box, use it to add files to your message.

### Typing while an answer is written

You can keep typing while the assistant answers. During an answer the **Send** button reads
**Queue**:

1. Type a message and tap **Queue**. It waits in a box above the message box under
   **Queued — sends when the reply finishes**. Queue as many messages as you like; tap the
   **x** next to one to remove it.
2. When the answer finishes, everything queued goes out together as one message.

The queue waits instead of sending when the answer ends on a question card or with an error.
A line under the queue says why, for example **Waiting for your answer above. Send now to send
anyway.** Answering the card does not send the queue; tap **Send** or **Send now** when you are
ready. The queue is cleared when you open another chat or tap **New chat**.

To change course right away, type your message and tap **Send now** (next to **Queue**). The
answer stops, the assistant keeps what it had written with **Stopped** under it, and your
message (plus anything queued) goes out at once as the next turn. The assistant sees the
stopped answer, so you can say what to change. If the message before it is still attaching a
file, **Send now** waits until that message has gone out. Opening another chat during that wait
cancels the **Send now** message, so nothing lands in the chat you opened.

### Refreshing and other devices

If you refresh the page, close the tab, or lose your connection while the assistant is
answering, the answer keeps being written. Reopen the chat and the rest of the answer appears
where it left off, with nothing repeated.

You can open the same chat on a second device or browser window. Both show the same answer as
it is written, and a message sent from one appears on the other.

## Intended use

Use the assistant for questions, drafting, and working with your todos and files. When it
needs a choice or confirmation from you, it shows a card in the chat; answer it to let the
assistant continue. Answers can be wrong, so check anything important. Do not share
passwords or other secrets in a chat.
