---
category: Fixed
---

Generated resource form screens mint the record's `_id` on the device as a 24-hex ObjectId (accepted by both String-`_id` and `idFormats: "objectId"` collections), so a new row opens its detail screen at once instead of `/<resource>/undefined`. The detail screen's waiting state now has its own test id (`<resource>-detail-loading`), so `<resource>-detail-screen` marks only the edit form.
