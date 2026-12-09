---
category: Fixed
---

Sync batch updates and deletes over HTTP `/sync/mutate` give each mutation its own request with its own `params.id`, so a `preUpdate` or `preDelete` hook no longer sees the first mutation's id in later mutations of the same batch. `preUpdate` and the other hooks get the entity id as `req.params.id` on HTTP `/sync/mutate`, as the REST routes do; MCP requests keep their empty `params`. REST update and delete routes still pass hooks the real request, so what a hook sets on it reaches the audit record and `responseHandler`.
