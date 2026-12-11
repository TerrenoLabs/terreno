---
category: Changed
---

`@terreno/ai`: every span and trace write goes through one writer (`observability/spanContent.ts`) that redacts a sensitive call's input, output and error text, and lint refuses direct span writes, `@opentelemetry/api` and any `experimental_telemetry` not built by `telemetryOf`. A sensitive model call now turns AI SDK telemetry off, so an OpenTelemetry exporter receives no span with its error message or stack. A sensitive resume's approval and ask spans no longer keep the approval title, denial reason or the call's arguments. `aiLog` contexts also refuse `fileName`, `filename`, `gcsKey`, `url` and `urlPrefix`.
