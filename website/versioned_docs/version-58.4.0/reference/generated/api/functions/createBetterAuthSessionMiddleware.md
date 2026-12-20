> **createBetterAuthSessionMiddleware**(`auth`, `userModel?`): (`req`, `_res`, `next`) => `Promise`\<`void`\>

Creates Express middleware that extracts the Better Auth session
and populates req.user with the application User model.

## Parameters

### auth

`Auth`

### userModel?

[`TerrenoUserModel`](../type-aliases/TerrenoUserModel.md)

## Returns

(`req`, `_res`, `next`) => `Promise`\<`void`\>
