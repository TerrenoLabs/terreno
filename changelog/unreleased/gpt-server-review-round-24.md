---
category: Fixed
---

`@terreno/ai`: an instance without a harness finishes a chat delete only when the chat has no unfinished task, whichever runner (in-process or `JobsRunner`) the fleet uses, and otherwise leaves it to a harness instance, which now finishes abandoned deletes from its runner's heartbeat (`Harness.addRecoverySweep`) instead of only when another delete arrives. Sweeps no longer renew a held delete's token, take the oldest delete first by the database's clock, and an instance without a harness no longer fills its sweep with deletes it cannot finish. A prompt that reopens a chat whose delete looked abandoned no longer undoes a delete that passed its fence in the meantime. After a full rollback to instances without a harness, run `finishChatDeletesWithoutHarness()` once to fence the held chats' tasks and finish their deletes, dropping their kept files.
