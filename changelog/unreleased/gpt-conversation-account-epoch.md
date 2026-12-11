---
category: Fixed
---

`@terreno/syncdb`: `useGptConversation` drops the previous account's transcript and stream and stops its sends when the screen stops passing an `authProvider`, as it does on a sign-out. A send bound with `bindSend()` under an account that has since changed never shows its prompt or attachments and never goes out: every send, its writes to the view and its requests check one account epoch that moves whenever the account the hook holds state for changes. Until a new provider object's account is checked, the hook returns no view, error or streaming state, so pass a stable provider. Bound sends keep the order they were made in while their accounts are checked.
