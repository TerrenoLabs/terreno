> **redactSensitiveEvent**\<`T`\>(`event`): `T`

Returns a copy of a Sentry event, log or span with credentials removed: the `Authorization`,
`Cookie` and `Set-Cookie` headers, any field whose name contains `token`, `secret`, `password`,
`api-key`, `jwt` or `credential`, and the same names as parameters inside any string. Anything
nested deeper than 12 levels is dropped.

## Type Parameters

### T

`T` *extends* `object`

## Parameters

### event

`T`

## Returns

`T`
