---
category: Fixed
---

A synced collection registered after `RealtimeApp` started now receives live deltas: the change stream closes and reopens with the wider collection list, resuming from where it stopped so no change is skipped or delivered twice. Restarts now resume from the MongoDB driver's own resume token, which advances even while the stream sees no events, so a quiet stream no longer resumes from a token that has left the oplog. A resume token MongoDB rejects is never reused.
