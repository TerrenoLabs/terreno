# Paginate large lists

Use cursor pagination when a list is too long to page with `page`: `skip` reads and throws
away every row before the page, and the default `total` counts the whole filter on each
request. A cursor walk starts each page from the last row of the one before.

## 1. Request the first page

```text
GET /events?pagination=cursor&limit=50&sort=-created
```

The response adds `nextCursor`:

```json
{"data": [/* 50 rows */], "limit": 50, "more": true, "nextCursor": "eyJpZCI6IjY1…"}
```

## 2. Follow `nextCursor`

```text
GET /events?limit=50&sort=-created&after=eyJpZCI6IjY1…
```

Keep the same `sort`, filters and `limit`. Stop when `nextCursor` is `null` (`more` is then
`false`).

Inserts are safe: a row inserted before the cursor while you walk never appears, and no row
repeats. Updates are not: a row whose sort value changes mid-walk can appear twice or not at
all, because the cursor holds only a row id and pages after that row's current value.

## 3. Add the index the walk uses

Each page is a range query on the sort field with `_id` as a tie-break. Give the collection a
compound index in that order:

```typescript
eventSchema.index({created: -1, _id: -1});
```

Without it, every page scans and sorts the filtered collection.

## Rules

- **One sort field.** `sort=-created` works; `sort=name -created` is a 400
  `cursor-sort-unsupported`. With no sort anywhere, the walk orders by `_id`.
- **One type per sort field.** MongoDB range comparisons do not cross BSON types, so a field
  holding strings in some documents and numbers in others pages incorrectly. Null or missing
  values are the one supported mix: they come first ascending and last descending.
- **No array sort fields.** A row whose sort field is an array can match the range on any
  element while it sorts by one, so it can repeat or be skipped.
- **Not with `page`.** `page` plus cursor mode is a 400 `cursor-with-page`.
- **Cursors are per caller and per filter.** The server looks the cursor's row up under the
  request's own permissions, query filter and filter parameters. Another user's cursor, a row
  deleted since, or a row that no longer matches the filters (a todo completed while you page
  `?completed=false`) is a 400 `invalid-cursor`. Handle it by starting again from the first
  page.

## Totals

Cursor mode omits `total` unless you ask, because counting is the cost cursor mode avoids.
Send `totalMode=capped` for a bounded count or `totalMode=exact` for the full one. The router's
`total` option still caps what a request may ask for. See
[List totals](../reference/api.md#list-totals).
