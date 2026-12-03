---
category: Added
---

List routes no longer pay for `total` when they do not need to. When the first page holds the whole result, `total` is its row count and no `countDocuments` runs; on later pages the count runs beside the find. New `modelRouter` options `total: "exact" | "capped" | "none"` (default `"exact"`, so responses are unchanged) and `totalCap` (default 10000), and a `totalMode` query parameter that can lower the router's mode but never raise it. Capped mode reports `total: totalCap` with `totalCapped: true` when the result is larger; `none` omits `total`. The OpenAPI list schema documents `totalMode` and `totalCapped`. `totalMode` is now a reserved query parameter and can no longer be used as a field filter.
