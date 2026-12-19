---
category: Changed
---

`DocumentStorageApp` uploads, and uploads to a request link, now check the file's bytes against its declared type and answer 400 `File content does not match its type` on a mismatch. Request links never accept SVG, HTML, or a type with no byte check.
