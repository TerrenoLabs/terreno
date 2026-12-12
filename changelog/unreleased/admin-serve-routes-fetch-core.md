---
category: Changed
---

`DocumentStorageApp`, the AdminApp config, background-task, version-config, search, bulk-patch and script routes, and `AdminSpaServeApp` now run on the fetch core, so `toFetch(app)` serves them as well as Express. A document download is sent whole with an exact `Content-Length`. An upload that is not `multipart/form-data` answers 400 "Expected a multipart upload". `toExpress` accepts a trailing `*` path segment and `file()` takes optional `headers`.
