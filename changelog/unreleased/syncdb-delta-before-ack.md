---
category: Fixed
---

`@terreno/syncdb`: a server update that arrives before the ack of the row's own pending write is no longer lost. The row is read back once the ack lands, and a newer update that arrives during that read is kept.
