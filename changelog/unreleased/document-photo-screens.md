---
category: Changed
---

Document upload screens take photos: the request-link upload page and `DocumentStorageBrowser` use `FilePickerButton` with **Take Photo**, shrink photos to 2560 px, and offer only the document types the server accepts. The request page shows the link's size limit (`Up to 25 MB per file`) from the verify response and marks an oversized file **This file is too large** without sending it. Owner uploads now work on iOS and Android, and a 413 shows **File too large**.
