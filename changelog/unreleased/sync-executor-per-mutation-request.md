---
category: Fixed
---

Sync batch updates and deletes over HTTP `/sync/mutate` give each mutation its own request with its own `params.id`, so a `preUpdate` or `preDelete` hook no longer sees the first mutation's id in later mutations of the same batch.
