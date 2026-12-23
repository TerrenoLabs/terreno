> **createRouterWithAuth**(`rootPath`, `addRoutes`, `middleware?`): (`string` \| `Router` \| `RequestHandler`\<`ParamsDictionary`, `any`, `any`, `ParsedQs`, `Record`\<`string`, `any`\>\>)[]

## Parameters

### rootPath

`string`

### addRoutes

(`router`) => `void`

### middleware?

`RequestHandler`\<`ParamsDictionary`, `any`, `any`, `ParsedQs`, `Record`\<`string`, `any`\>\>[] = `[]`

## Returns

(`string` \| `Router` \| `RequestHandler`\<`ParamsDictionary`, `any`, `any`, `ParsedQs`, `Record`\<`string`, `any`\>\>)[]

## Deprecated

Removed in 59.0.0. It authenticates with the `firebase-jwt` strategy, which
`TerrenoApp` does not set up. Use `createRouter` with `authenticateMiddleware()` instead.
