---
category: Added
---

`@terreno/api`: `forceSyncSeqOnUpdate(request)`, called from a synced model's `preUpdate`, makes that update's own save claim a sync seq and emit a delta even when the written body changes nothing (for example when the hook dropped every field the client pushed). The pushing client then gets the server's document back in the delta its ack arms, in the same commit as the update: a failed save fails the update, and its retry corrects again.
