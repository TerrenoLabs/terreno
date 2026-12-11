> **createMethodsPlugin**(`isSignUpOpen?`): `BetterAuthPlugin`

The Better Auth plugin `createBetterAuth` always adds for `GET {basePath}/terreno/methods`.
The endpoint is public: it needs no session and reveals only what the login screen shows.

## Parameters

### isSignUpOpen?

() => `boolean` \| `Promise`\<`boolean`\>

## Returns

`BetterAuthPlugin`
