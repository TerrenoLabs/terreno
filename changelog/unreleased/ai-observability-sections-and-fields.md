---
category: Changed
---

- Admin AI observability: the prompt hub's **Traces** tab lists traces from every prompt version. It was filtered to the latest version, so it showed zero traces whenever production still ran an older version.
- Trace detail and review item accordions start open and remember which sections you closed, per device, for the next trace or review item. Sensitive trace I/O still starts collapsed.
- Trace Input, Output, Model parameters and Metadata show JSON objects and arrays as bold `key:` fields with nested values indented, and fall back to pretty-printed JSON for plain text or very deep or large values.
